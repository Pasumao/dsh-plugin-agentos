#!/usr/bin/env node
/**
 * preflight.mjs — E 系真机门前置自检（只读 + 探活，不改任何东西）。
 *
 * 对照 docs/e-series-device-checklist.md §0（前置）逐项机检：
 *   P1 desktop 挂载副本四连：目录在 / package.json version = 仓库 VERSION /
 *      lib/client.js 在位（E13 阻断件）/ cordis.patch.yml 与仓库一致
 *   P2 上游 key 引用 ZAI_CODING_CN_API_KEY（env 或 ~/.dsh/.credentials.yaml ref，
 *      **不输出值**；2026-10-15 定案：cordis.patch.yml apiKeyEnv 即此 ref。
 *      缺 = 真上游格会 503 UPSTREAM_FAILED，mock 八格不受影响 → SKIP 而非 FAIL）
 *   P3 端口 8391 探活（/​__agentos/health）：desktop 未起 → SKIP + 启动顺序
 *      提示；在起且是本插件网关 → PASS；在起但应答方不是本插件 → FAIL
 *   P4 mock-upstream 在位（--mock-path 指定；agentos-sim 测试床自备，未随包分发）
 *
 * 用法：
 *   node scripts/e-gates/preflight.mjs [--profile-dir <dir>] [--mock-path <file>] [--base <url>]
 *
 * 退出码：有 FAIL → 1；否则 0（SKIP 不计）。
 * 依赖注入 seam：runPreflight(deps) 全程可注入 fs/fetch/env（单测零真机）。
 */
import { join, dirname } from 'node:path';
import { homedir as osHomedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HEALTH_PATH = '/__agentos/health'; // src/routes.ts HEALTH_PATH（§5.9 探活端点）

/** 仓库根（供单测/外部复用）。 */
export const repoRootOf = () => REPO_ROOT;

/* --------------------------- CLI --------------------------- */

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
  console.log(`用法：node scripts/e-gates/preflight.mjs [--profile-dir <dir>] [--mock-path <file>] [--base <url>]

  --profile-dir  desktop profile 根（缺省 <用户主目录>\\.dsh\\profiles\\desktop）
  --mock-path    mock-upstream.mjs 路径（agentos-sim 测试床自备，未随包分发；缺省跳过 P4）
  --base         8391 探活基址（缺省 http://127.0.0.1:8391）

逐项输出 PASS/FAIL/SKIP 清单；有 FAIL 退出码 1。只读 + 探活，不改任何东西。`);
}

/* --------------------------- 检查逻辑 --------------------------- */

/**
 * @param {object} deps 注入面
 *   profileDir / repoRoot / mockPath / base / env / fsImpl / fetchImpl
 * @returns {Promise<{rows: Array<{id,title,status,detail}>, pass: boolean}>}
 */
export async function runPreflight(deps = {}) {
  const fs = deps.fsImpl ?? await import('node:fs/promises');
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const profileDir = deps.profileDir ?? join(deps.homedir ?? osHomedir(), '.dsh', 'profiles', 'desktop');
  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  // mock-upstream 属 agentos-sim 测试床（未随包分发）——不内置任何机器特定路径；
  // 未指定时 P4 走 SKIP 并给出自备指引。
  const mockPath = typeof deps.mockPath === 'string' && deps.mockPath !== '' ? deps.mockPath : null;
  const base = (deps.base ?? 'http://127.0.0.1:8391').replace(/\/+$/, '');
  const rows = [];

  // ---- P1 desktop 挂载副本（E13 阻断件 lib/client.js 在这一组）----
  const mountDir = join(profileDir, 'node_modules', 'dsh-plugin-agentos');
  const mountPkgRaw = await readIfExists(fs, join(mountDir, 'package.json'));
  if (mountPkgRaw === null) {
    rows.push(row('P1', 'desktop 挂载副本', 'FAIL',
      `${mountDir} 不存在或缺 package.json —— 按 §0-1 刷新：rm -rf 该目录 → profile 目录重装依赖 → 重启前跑 profile 自检`));
  } else {
    const repoVersion = (await readIfExists(fs, join(repoRoot, 'VERSION')))?.trim() ?? null;
    let mountVersion = null;
    try { mountVersion = JSON.parse(mountPkgRaw)?.version ?? null; } catch { /* 形状坏 → null */ }
    const verOk = repoVersion !== null && mountVersion === repoVersion;
    rows.push(row('P1a', '挂载副本版本 = 仓库 VERSION', verOk ? 'PASS' : 'FAIL',
      `挂载副本 ${mountVersion ?? '(不可读)'} vs 仓库 ${repoVersion ?? '(VERSION 不可读)'}${verOk ? '' : ' —— 版本不齐 = 改动没进挂载，先按 §0-1 刷新'}`));

    const clientJs = await statExists(fs, join(mountDir, 'lib', 'client.js'));
    rows.push(row('P1b', 'lib/client.js 在位（E13 阻断件）', clientJs ? 'PASS' : 'FAIL',
      clientJs ? '客户端半边在位，任务管理器面板可挂' : '缺 lib/client.js —— 0.7.1-pre 白名单修复未进挂载副本，面板在 desktop 静默失效'));

    const repoPatch = await readIfExists(fs, join(repoRoot, 'cordis.patch.yml'));
    const mountPatch = await readIfExists(fs, join(mountDir, 'cordis.patch.yml'));
    const patchOk = repoPatch !== null && stripBom(mountPatch ?? '') === stripBom(repoPatch);
    rows.push(row('P1c', 'cordis.patch.yml 与仓库一致', patchOk ? 'PASS' : 'FAIL',
      patchOk ? '挂载 patch 与仓库逐字节一致（BOM/换行归一后）'
        : '不一致 —— 挂载副本的 bundle patch 旧了：upstreams/gateway 配置可能与执行单假设漂移，按 §0-1 刷新'));
  }

  // ---- P2 上游 key 引用（不输出值；env 或 .credentials.yaml ref 任一在即 PASS）----
  const keyEnvOk = typeof deps.env?.ZAI_CODING_CN_API_KEY === 'string' && deps.env.ZAI_CODING_CN_API_KEY.trim() !== '';
  let keyRefOk = keyEnvOk;
  if (!keyRefOk) {
    const home = deps.homedir ?? (await import('node:os')).homedir();
    const cred = await readIfExists(fs, join(home, '.dsh', '.credentials.yaml'));
    keyRefOk = cred !== null && cred.includes('ZAI_CODING_CN_API_KEY');
  }
  rows.push(row('P2', 'ZAI_CODING_CN_API_KEY 可解析（env 或 credentials ref）', keyRefOk ? 'PASS' : 'SKIP',
    keyRefOk ? '已存在（值不回显）'
      : 'env 与 ~/.dsh/.credentials.yaml refs 均无 —— glm-main upstream 将按 §14.2 拒绝启用（真上游请求 503 UPSTREAM_FAILED）；mock 八格（E11）不受影响'));

  // ---- P3 端口 8391 探活 ----
  const probe = await probeGateway(fetchImpl, base);
  if (probe.kind === 'down') {
    rows.push(row('P3', '端口 8391 探活', 'SKIP',
      `${base} 无应答 —— desktop 未起（正常，真机门第一步就是重启）。启动顺序：mock → 网关（standalone 或插件壳）→ desktop；起后复跑本自检`));
  } else if (probe.kind === 'ours') {
    rows.push(row('P3', '端口 8391 探活', 'PASS', `本插件网关在位：${probe.detail}`));
  } else if (probe.kind === 'foreign') {
    rows.push(row('P3', '端口 8391 探活', 'FAIL', `${base} 有应答但不是本插件网关（${probe.detail}）—— 端口被占，E 系探针会全部打错门`));
  } else {
    rows.push(row('P3', '端口 8391 探活', 'FAIL', `${base} 应答异常：${probe.detail}`));
  }

  // ---- P4 mock-upstream 在位（agentos-sim 测试床自备，未随包分发）----
  if (mockPath === null) {
    rows.push(row('P4', 'mock-upstream 在位', 'SKIP',
      '未指定 --mock-path —— E11 八格与 M 系 live 项依赖 agentos-sim 测试床的 mock-upstream.mjs（未随包分发），自备后传入复跑'));
  } else {
    const mockExists = await statExists(fs, mockPath);
    rows.push(row('P4', 'mock-upstream 在位', mockExists ? 'PASS' : 'FAIL',
      mockExists ? mockPath : `${mockPath} 不存在 —— E11 八格与 M 系 live 项都依赖它（agentos-sim 测试床）`));
  }

  const pass = rows.every((r) => r.status !== 'FAIL');
  return { rows, pass };
}

/* --------------------------- 输出 --------------------------- */

export function renderPreflightTable(rows, { pass, profileDir } = {}) {
  const lines = [];
  lines.push('=== E 系真机门前置自检（docs/e-series-device-checklist.md §0）===');
  if (profileDir !== undefined) lines.push(`    profile: ${profileDir}`);
  for (const r of rows) {
    const mark = r.status === 'PASS' ? '✅' : r.status === 'FAIL' ? '❌' : '⏭';
    lines.push(`${mark} [${r.id}] ${r.title} — ${r.status}`);
    lines.push(`    ${r.detail}`);
  }
  if (pass !== undefined) {
    lines.push('');
    lines.push(pass ? '前置自检：PASS（可继续执行单）' : '前置自检：FAIL（先修 ❌ 项再继续）');
  }
  return lines.join('\n');
}

/* --------------------------- main --------------------------- */

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help === true || args.h === true) { usage(); return 0; }
  const { rows, pass } = await runPreflight({
    profileDir: typeof args['profile-dir'] === 'string' ? args['profile-dir'] : undefined,
    mockPath: typeof args['mock-path'] === 'string' ? args['mock-path'] : undefined,
    base: typeof args.base === 'string' ? args.base : undefined,
  });
  console.log(renderPreflightTable(rows, { pass }));
  return pass ? 0 : 1;
}

/* --------------------------- 工具 --------------------------- */

async function readIfExists(fs, path) {
  try { return await fs.readFile(path, 'utf8'); } catch { return null; }
}

async function statExists(fs, path) {
  try { await fs.stat(path); return true; } catch { return false; }
}

/** 去 BOM + CRLF 归一（比较用；function 声明——提升使定义顺序无关）。 */
function stripBom(s) {
  return (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s).replaceAll('\r\n', '\n');
}

async function probeGateway(fetchImpl, base) {
  try {
    const res = await fetchImpl(`${base}${HEALTH_PATH}`, { signal: AbortSignal.timeout(3000) });
    if (res.status !== 200) return { kind: 'odd', detail: `HTTP ${res.status}` };
    const body = await res.json().catch(() => null);
    const plugin = body !== null && typeof body === 'object' ? /** @type {any} */ (body).plugin : undefined;
    const version = body !== null && typeof body === 'object' ? /** @type {any} */ (body).version : undefined;
    if (plugin === 'dsh-plugin-agentos') return { kind: 'ours', detail: `v${version ?? '?'} on ${base}` };
    return { kind: 'foreign', detail: `plugin=${String(plugin ?? '(无 plugin 字段)')}` };
  } catch {
    return { kind: 'down' };
  }
}

function row(id, title, status, detail) {
  return { id, title, status, detail };
}

/* --------------------------- CLI bootstrap（末位：先声明后执行） --------------------------- */

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`preflight: ${String(e?.message ?? e)}`);
    process.exit(1);
  });
}
