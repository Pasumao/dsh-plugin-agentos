#!/usr/bin/env node
/**
 * m3-m8-pack.mjs — M3/M8-live 配置切换包生成器（只生成，**不直接改 live 配置**）。
 *
 * 对照 docs/e-series-device-checklist.md §5（M3/M8-live 前置）与 §0-2/§0-3：
 *   改 target provider：baseURL → http://127.0.0.1:8391/glm-main/v1（§5.1 路径寻址）
 *   retryPolicy.maxRetries → 1（=dshMaxRetries，总尝试 ≤6 唯一取值）
 *   retryPolicy.maxDelayMs → ≥35000（> 网关最大冷却窗 30s）
 *
 * 产出 reports/m3-m8-pack/ 三件：
 *   CHANGES.md            人读：改什么 / 生效方式 / 回滚步骤
 *   changes.json          机器可读 diff（pointer 级 before/after）
 *   rollback/             backup.json（**脱敏**原文件参考件）+ manifest.json + restore.mjs
 *
 * 🔒 秘密纪律：绝不读取或输出完整 API key —— provider 配置里凡 key 形态字段
 * （apiKey/token/secret/…）一律记「<redacted>」；回滚因此走**字段级逆向 diff**
 * 而非整文件覆盖（整文件覆盖会拿脱敏件炸掉真 key）。
 *
 * 用法：
 *   node scripts/e-gates/m3-m8-pack.mjs --provider <路径|序号> [--upstream glm-main] [--gateway <base>] [--out <dir>] [--scan-root <dir>]
 *   node scripts/e-gates/m3-m8-pack.mjs                 （不带 --provider = 扫描候选并列表，确认后带参重跑）
 */
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildPack, scanProviderCandidates,
  DEFAULT_GATEWAY_BASE, DEFAULT_UPSTREAM,
} from './lib/pack-core.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else { out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; }
  }
  return out;
}

function usage() {
  console.log(`用法：node scripts/e-gates/m3-m8-pack.mjs --provider <路径|序号> [选项]

  --provider    provider 配置 JSON 路径；或扫描结果序号（先不带本参数跑一次看列表）
  --upstream    网关 upstreamId（缺省 ${DEFAULT_UPSTREAM}）
  --gateway     网关基址（缺省 ${DEFAULT_GATEWAY_BASE}）
  --out         产出目录（缺省 <repo>/reports/m3-m8-pack）
  --scan-root   候选扫描根（缺省 ~/.dsh）

只生成，不直接改 live 配置。产出物中 key 字段一律 <redacted>（回滚走字段级还原）。`);
}

/** 默认扫描根：~/.dsh。 */
export function defaultScanRoot() {
  return join(homedir(), '.dsh');
}

/** --provider 值 → 绝对路径（纯数字 = 扫描结果序号，1 起）。 */
export async function resolveProviderPath(providerArg, candidates, pathImpl = { resolve, isAbsolute }) {
  if (providerArg === undefined) return { path: null, error: '未指定 --provider' };
  if (/^\d+$/.test(providerArg)) {
    const idx = Number(providerArg) - 1;
    const hit = candidates[idx];
    if (hit === undefined) return { path: null, error: `序号 ${providerArg} 超出候选列表（1..${candidates.length}）` };
    return { path: hit };
  }
  const p = pathImpl.isAbsolute(providerArg) ? providerArg : pathImpl.resolve(providerArg);
  try { await stat(p); } catch { return { path: null, error: `provider 配置不存在：${p}` } };
  return { path: p };
}

/** 单测注入面：写入一套包产出物。 */
export async function writePack(pack, outDir, fsImpl = { writeFile, mkdir }) {
  const files = {
    'CHANGES.md': pack.changesMd,
    'changes.json': `${JSON.stringify(pack.changesJson, null, 2)}\n`,
    'rollback/backup.json': `${JSON.stringify(pack.backup, null, 2)}\n`,
    'rollback/manifest.json': `${JSON.stringify(pack.manifest, null, 2)}\n`,
    'rollback/restore.mjs': pack.restoreScript,
  };
  for (const [rel, text] of Object.entries(files)) {
    const p = join(outDir, rel);
    await fsImpl.mkdir(dirname(p), { recursive: true });
    await fsImpl.writeFile(p, text, 'utf8');
  }
  return Object.keys(files).map((rel) => join(outDir, rel));
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help === true || args.h === true) { usage(); return 0; }

  const scanRoot = typeof args['scan-root'] === 'string' ? args['scan-root'] : defaultScanRoot();

  // ---- 无 --provider：扫描并列表，请用户确认 ----
  if (args.provider === undefined) {
    console.log(`扫描 ${scanRoot} 下的 provider 配置候选（含 baseURL 形态字段的 .json，限深 6、跳过 node_modules/storages 等）……`);
    const candidates = await scanProviderCandidates(scanRoot);
    if (candidates.length === 0) {
      console.log('  （无候选）—— 扫描只认「含 baseURL 的 .json」；dsh 的 profile patch（cordis.patch.yml，YAML）'
        + '不在其列：手工路径见 docs/m3-m8-live-pack.md（本机实况 ~/.dsh/profiles/desktop/cordis.patch.yml），或 --provider <绝对路径> 指名 JSON');
      return 2;
    }
    console.log('候选（确认后带 --provider <路径或序号> 重跑）：');
    candidates.forEach((c, i) => console.log(`  [${i + 1}] ${c}`));
    console.log('');
    console.log('提醒：本工具只生成切换包，不直接改 live 配置；产出物对 key 字段一律 <redacted>。');
    return 2;
  }

  // ---- 有 --provider：读文件 → 组包 → 写盘 ----
  const candidates = args.provider !== undefined && /^\d+$/.test(String(args.provider)) ? await scanProviderCandidates(scanRoot) : [];
  const rp = await resolveProviderPath(String(args.provider), candidates);
  if (rp.path === null) {
    console.error(`m3-m8-pack: ${rp.error}`);
    return 2;
  }
  const providerPath = rp.path;
  let original;
  try {
    original = JSON.parse(await readFile(providerPath, 'utf8'));
  } catch (e) {
    console.error(`m3-m8-pack: provider 配置不是合法 JSON：${providerPath}（${String(e?.message ?? e)}）`);
    return 2;
  }

  const upstream = typeof args.upstream === 'string' ? args.upstream : DEFAULT_UPSTREAM;
  const gatewayBase = typeof args.gateway === 'string' ? args.gateway : DEFAULT_GATEWAY_BASE;
  const outDir = typeof args.out === 'string' ? args.out : join(REPO_ROOT, 'reports', 'm3-m8-pack');

  let pack;
  try {
    pack = buildPack({ original, livePath: providerPath, upstream, gatewayBase });
  } catch (e) {
    console.error(`m3-m8-pack: ${String(e?.message ?? e)}`);
    return 1;
  }
  const written = await writePack(pack, outDir);
  console.log(`切换包已生成（live 配置未动）：${outDir}`);
  for (const w of written) console.log(`  ${w}`);
  console.log('');
  console.log(`变更 ${pack.changesJson.changes.length} 项、已满足 ${pack.changesJson.unchanged.length} 项 —— 详见 CHANGES.md。`);
  console.log('生效：按 CHANGES.md 手工改 live 配置 → 重启 dsh（stderr 逐条看 skipping profile bundle）。');
  console.log('回滚：node ' + join(outDir, 'rollback', 'restore.mjs'));
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`m3-m8-pack: ${String(e?.message ?? e)}`);
    process.exit(1);
  });
}
