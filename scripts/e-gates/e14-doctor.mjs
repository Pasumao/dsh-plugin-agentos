#!/usr/bin/env node
/**
 * e14-doctor.mjs — E14 六插件共挂自动格判定（desktop 起来后跑）。
 *
 * 对照 docs/e-series-device-checklist.md §4 的**可机判子集**（其余为人工项：
 * 启动日志无 skipping / 无 duplicate loader entry id、context-trim 门控、
 * 五插件功能冒烟——见 docs/e-gates.md 的人工清单）：
 *   D1 GET /agentos/status（带 Bearer）可达且 ok=true
 *   D1b doctor 视图工具重名检测为空（E14 判据；逻辑在 lib/doctor-core.mjs；
 *      v0.11 中批⑪起消费 status 的 doctor.toolNames 视图真核对，视图缺席判 FAIL）
 *   D2 /agentos/tasks 路由 Bearer 探活：无 token 401 / 有 token 200
 *      （taskmgr 鉴权未启用时匿名 200 → SKIP 并注明，e-gates.md §D2）
 *   D3 /scheduler/stats 可读且 upstreams.glm-main 在场（网关端口）
 *
 * 双基址（2026-10-21 真机修正）：D1/D2 的 /agentos/* 挂在宿主 webServer
 * （desktop = GUI 端口，须 --base 指过去）；D3 的 /scheduler/stats 在插件
 * 网关（恒 8391，--gateway-base 覆盖）。
 *
 * token 来源（优先级）：--token 参数 > 环境变量 AGENTOS_ADMIN_TOKEN >
 * 仓库根 gateway-token.txt（standalone 网关自动落盘件，§14.2）。
 *
 * 用法：
 *   node scripts/e-gates/e14-doctor.mjs [--base <url>] [--gateway-base <url>] [--token <t>] [--upstream <alias>]
 *
 * 退出码：有 FAIL → 1；否则 0（SKIP 不计）。判定逻辑零网络可单测
 * （lib/doctor-core.mjs runDoctor({ fetchImpl }) 注入）。
 */
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runDoctor, renderDoctorTable, DEFAULT_BASE, DEFAULT_GATEWAY_BASE } from './lib/doctor-core.mjs';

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
  console.log(`用法：node scripts/e-gates/e14-doctor.mjs [--base <url>] [--gateway-base <url>] [--token <t>] [--upstream <alias>]

  --base          宿主 webServer 基址（D1/D2 的 /agentos/* 路由挂这里；desktop = GUI 端口，如 http://127.0.0.1:56077）
  --gateway-base  网关基址（D3 的 /scheduler/stats；缺省 ${DEFAULT_GATEWAY_BASE}，即插件网关 8391）
  --token         admin token；缺省依次取 AGENTOS_ADMIN_TOKEN 环境变量、仓库根 gateway-token.txt
  --upstream      断言在场的 upstreamId（缺省 glm-main）

判定表输出；有 FAIL 退出码 1。desktop 起来后再跑（先跑 preflight.mjs）。`);
}

/** token 三级来源解析。 */
export async function resolveToken({ tokenArg, env = process.env, tokenFile = join(REPO_ROOT, 'gateway-token.txt') } = {}) {
  if (typeof tokenArg === 'string' && tokenArg.trim() !== '') return { token: tokenArg.trim(), source: '--token' };
  const envTok = env.AGENTOS_ADMIN_TOKEN;
  if (typeof envTok === 'string' && envTok.trim() !== '') return { token: envTok.trim(), source: 'AGENTOS_ADMIN_TOKEN' };
  try {
    const raw = (await readFile(tokenFile, 'utf8')).trim();
    if (raw !== '') return { token: raw, source: tokenFile };
  } catch { /* 无 token 文件 = 网关可能未启用鉴权 */ }
  return { token: '', source: '(未找到)' };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help === true || args.h === true) { usage(); return 0; }
  const { token, source } = await resolveToken({ tokenArg: typeof args.token === 'string' ? args.token : undefined });
  const base = typeof args.base === 'string' ? args.base : DEFAULT_BASE;
  const gatewayBase = typeof args['gateway-base'] === 'string' ? args['gateway-base'] : DEFAULT_GATEWAY_BASE;
  const upstream = typeof args.upstream === 'string' ? args.upstream : 'glm-main';
  console.log(`admin token 来源：${source}${token === '' ? '（鉴权判据 D2 将降级 SKIP）' : ''}`);
  const { rows, pass } = await runDoctor({ base, gatewayBase, token, upstreamAlias: upstream });
  console.log(renderDoctorTable(rows, { pass }));
  console.log('');
  console.log('人工项（机判之外，见 docs/e-gates.md §「E14 人工清单」）：');
  console.log('  - desktop 启动日志无 skipping profile bundle / 无 duplicate loader entry id');
  console.log('  - context-trim 成功门控 agentos 的 AGENTS 纪律段（enforce 态注入物可被其关闭）');
  console.log('  - 其余五插件功能冒烟（通知 / 图片工具 / 表格浮窗 / kb 检索）');
  return pass ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`e14-doctor: ${String(e?.message ?? e)}`);
    process.exit(1);
  });
}
