#!/usr/bin/env node
/**
 * e11-cell.mjs — E11 八格装配器（半自动：自动装配 mock + standalone 网关并驱动
 * 网关侧流量；dsh 侧行为留给人工观察）。
 *
 * 对照 docs/e-series-device-checklist.md §1 八格表格：
 *   --cell <n>   按格装配（八格注入参数矩阵 = lib/cells.mjs，与执行单逐格一致）
 *   --list       列出八格矩阵（注入手法 / 预期码 / mock 参数）
 *
 * 单格流程：
 *   1. 起 mock（node agentos-sim/mock-upstream.mjs --port 9001 + 该格 mockArgs）
 *   2. 写该格临时配置 → 起 standalone 网关（node <dist>/gateway/index.js
 *      --config <临时配置> --log-dir <run 目录>）
 *   3. 自动驱动该格流量计划（发请求、读 X-AgentOS-Error / Retry-After、
 *      拉 mock /__stats 与审计尾部）
 *   4. 打印该格「dsh 侧人工观察步骤」（执行单预期列生成）→ 等待 Enter
 *   5. 终采 mock /__stats + 审计尾部 → 四元组记录追加进 reports/e11-worksheet.md
 *      （网关码 / 观察行为 / mock 尝试数 / ⬜ 待判定——判定按执行单纪律留给人工）
 *   6. 收割子进程（taskkill /T /F 兜底）
 *
 * gateway dist 路径解析顺序：--gateway 参数 > AGENTOS_DIST 环境变量 >
 * 脚本相对 ../../dist/gateway/index.js；worktree 没有 dist 时先 `npm run build`
 * 或传参。网关端口缺省 **8397**（避开插件网关 8391——§5.9 单例探活按端口识别，
 * 撞口会让 standalone 降级 client 模式、八格全瞎）。
 *
 * 子进程 spawn / fetch 全程注入 seam（runCell(id, deps)），单测零真子进程零网络。
 */
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { E11_CELLS, cellById, gatewayConfigFor, cellSummaryLine } from './lib/cells.mjs';
import { appendWorksheet } from './lib/worksheet.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_MOCK = 'WORKSPACE\\agentos-sim\\mock-upstream.mjs';
const DEFAULT_MOCK_PORT = 9001;
const DEFAULT_GW_PORT = 8397;
const SCHEDULED_PATH = '/glm-main/v1/chat/completions';
const UPSTREAM_ALIAS = 'glm-main';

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
  console.log(`用法：node scripts/e-gates/e11-cell.mjs --cell <1..8> [选项]
      node scripts/e-gates/e11-cell.mjs --list

  --cell <n>      执行第 n 格（矩阵见 --list / docs/e-series-device-checklist.md §1）
  --list          列出八格矩阵
  --gateway       dist 入口路径（缺省顺序：--gateway > $AGENTOS_DIST > <repo>/dist/gateway/index.js）
  --mock-path     mock-upstream.mjs 路径（缺省 ${DEFAULT_MOCK}）
  --mock-port     mock 端口（缺省 ${DEFAULT_MOCK_PORT}）
  --port          standalone 网关端口（缺省 ${DEFAULT_GW_PORT}，避开插件网关 8391）
  --worksheet     记录表路径（缺省 <repo>/reports/e11-worksheet.md）
  --no-wait       不等 Enter（人工观察步骤照打，跑完直接收割）
  --keep          不收割子进程（排查用；Ctrl+C 后手动 taskkill）`);
}

/* --------------------------- 纯逻辑（单测面） --------------------------- */

/** 响应组摘要：「503 QUEUE_TIMEOUT ×2；429 (透传) ×1」形态。 */
export function summarizeResponses(responses) {
  if (!Array.isArray(responses) || responses.length === 0) return '(无响应)';
  const groups = new Map();
  for (const r of responses) {
    const code = r?.code ?? null;
    const label = `${r?.status ?? 0} ${code === null || code === undefined ? '(透传无码头)' : code}`;
    groups.set(label, (groups.get(label) ?? 0) + 1);
  }
  return [...groups.entries()].map(([k, n]) => `${k} ×${n}`).join('；');
}

/** Retry-After 摘要（秒；缺失 → '—'）。 */
export function summarizeRetryAfters(responses) {
  const vals = (responses ?? []).map((r) => r?.retryAfter).filter((v) => v !== undefined && v !== null && v !== '');
  return vals.length === 0 ? '—' : vals.join(',');
}

/**
 * 审计 ndjson 行 → 证据摘要（容忍半行/坏行；纯函数）。
 *   outcomeCounts：REQUEST 行按 outcome 计数（QUEUE_TIMEOUT / BACKPRESSURE / …）
 *   absorb429：429_ABSORB 行数（格 6 特别断言）
 *   circuit：circuit 事件 from→to 迁移序列（格 4）
 *   queueTimeoutIdentities：QUEUE_TIMEOUT 的 distinct 指纹（格 1 回声证据）
 */
export function collectAuditEvidence(lines) {
  const outcomeCounts = {};
  const queueTimeoutIdentities = new Set();
  const circuit = [];
  let absorb429 = 0;
  let bad = 0;
  for (const line of lines ?? []) {
    let e;
    try { e = JSON.parse(line); } catch { bad++; continue; }
    if (e === null || typeof e !== 'object') { bad++; continue; }
    if (e.event === 'REQUEST' && typeof e.outcome === 'string') {
      outcomeCounts[e.outcome] = (outcomeCounts[e.outcome] ?? 0) + 1;
      if (e.outcome === 'QUEUE_TIMEOUT' && typeof e.identity === 'string') queueTimeoutIdentities.add(e.identity);
    } else if (e.event === '429_ABSORB') {
      absorb429++;
    } else if (e.event === 'circuit' && e.from && e.to) {
      circuit.push(`${e.from}→${e.to}`);
    }
  }
  return {
    outcomeCounts,
    absorb429,
    circuit,
    queueTimeoutIdentities: [...queueTimeoutIdentities],
    unparsedLines: bad,
  };
}

/** 证据 → 观察行为摘要（worksheet「观察到的行为」列 + 人工判据提示）。 */
export function renderObserved({ cell, responses, evidence, mockStats }) {
  const parts = [];
  parts.push(`自动驱动 ${responses.length} 发：${summarizeResponses(responses)}；Retry-After=${summarizeRetryAfters(responses)}`);
  const oc = Object.entries(evidence.outcomeCounts).map(([k, n]) => `${k}×${n}`).join(',') || '无';
  const auditBits = [`审计 REQUEST: ${oc}`];
  if (evidence.absorb429 > 0 || cell.id === 6) auditBits.push(`429_ABSORB×${evidence.absorb429}`);
  if (evidence.circuit.length > 0) auditBits.push(`circuit ${evidence.circuit.join(' ')}`);
  if (cell.id === 1) auditBits.push(`QUEUE_TIMEOUT distinct 指纹 ${evidence.queueTimeoutIdentities.length} 个（回声提级看同指纹复现）`);
  parts.push(auditBits.join('；'));
  const received = mockStats?.counters?.received ?? mockStats?.billed?.requests;
  if (typeof received === 'number') parts.push(`mock 自报 received=${received}`);
  return parts.join(' ｜ ');
}

/** mock /__stats 的尝试数（裁判口径：mock 自报；received 优先，billed.requests 兜底）。 */
export function mockAttemptsOf(mockStats) {
  const r = mockStats?.counters?.received;
  if (typeof r === 'number') return r;
  const b = mockStats?.billed?.requests;
  return typeof b === 'number' ? b : null;
}

/** 构造该格临时网关配置对象（测试可直接断言覆盖项）。 */
export function buildCellConfig(cell, { port, logDir } = {}) {
  return gatewayConfigFor(cell, { port, logDir });
}

/** 该格人工观察步骤块（执行单预期列生成）。 */
export function renderManualSteps(cell) {
  const lines = [];
  const code = cell.expected.code ?? `(上游 ${cell.expected.http} 透传)`;
  lines.push(`—— cell ${cell.id} [${cell.key}] 网关侧自动驱动完成 ——`);
  lines.push(`预期（执行单 §1）：HTTP ${cell.expected.http} ${code}；dsh 行为：${cell.expected.dshBehavior}`);
  lines.push(`特别断言：${cell.expected.specialAssert}`);
  lines.push('dsh 侧人工观察步骤：');
  cell.manualSteps.forEach((s, i) => lines.push(`  ${i + 1}. ${s}`));
  lines.push('记录判定：reports/e11-worksheet.md 该行「判定」列（通过标准：8/8 与预期一致 + 两个 ≤6 断言成立）');
  return lines.join('\n');
}

/* --------------------------- 装配器 --------------------------- */

/** 解析 gateway dist 入口（--gateway > $AGENTOS_DIST > 仓库相对）。 */
export async function resolveGatewayEntry({ gatewayArg, env = process.env, fsImpl } = {}) {
  const fs = fsImpl ?? { stat };
  const candidates = [];
  if (typeof gatewayArg === 'string' && gatewayArg !== '') candidates.push(gatewayArg);
  if (typeof env.AGENTOS_DIST === 'string' && env.AGENTOS_DIST !== '') candidates.push(join(env.AGENTOS_DIST, 'gateway', 'index.js'));
  candidates.push(join(REPO_ROOT, 'dist', 'gateway', 'index.js'));
  for (const c of candidates) {
    const p = isAbsolute(c) ? c : resolve(c);
    try { await fs.stat(p); return { entry: p }; } catch { /* 试下一个 */ }
  }
  return {
    entry: null,
    hint: `找不到 dist/gateway/index.js（试过：${candidates.join(' , ')}）—— worktree 没有 dist 时先在仓库内 npm run build，或 --gateway <绝对路径>/AGENTOS_DIST=<dist 目录> 指名`,
  };
}

/**
 * 跑一格。deps 注入面（全部可替换，单测零真进程零网络）：
 *   spawnImpl(cmd,args,opts) / fetchImpl(url,init) / fsImpl / nowIso()
 *   waitEnter(async fn) / writeText(path,text) / readText(path)
 */
export async function runCell(cellId, deps = {}) {
  const cell = cellById(cellId);
  if (!cell) return { ok: false, error: `未知格号 ${cellId}（1..8）` };
  const opts = deps.opts ?? {};
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());
  const worksheetPath = opts.worksheet ?? join(REPO_ROOT, 'reports', 'e11-worksheet.md');
  const runDir = opts.runDir ?? join(REPO_ROOT, 'reports', 'e11-runs', `cell-${cell.id}-${Date.now()}`);
  const mockPort = opts.mockPort ?? DEFAULT_MOCK_PORT;
  const gwPort = opts.port ?? DEFAULT_GW_PORT;
  const baseUrl = `http://127.0.0.1:${gwPort}`;
  const mockBase = `http://127.0.0.1:${mockPort}`;

  const writeText = deps.writeText ?? (async (p, text) => {
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, text, 'utf8');
  });
  const readText = deps.readText ?? ((p) => readFile(p, 'utf8'));

  // ---- 1) 解析 gateway dist ----
  const gw = await resolveGatewayEntry({ gatewayArg: opts.gateway, env: deps.env ?? process.env, fsImpl: deps.fsImpl });
  if (gw.entry === null) return { ok: false, error: gw.hint };

  // ---- 2) mock 参数 ----
  const mockPath = opts.mockPath ?? DEFAULT_MOCK;
  const mockArgs = ['--port', String(mockPort), ...cell.mockArgs];

  const children = [];
  const reap = deps.reap ?? (async () => {
    for (const child of children.reverse()) {
      await killChild(child);
    }
  });

  let responses = [];
  let evidence = { outcomeCounts: {}, absorb429: 0, circuit: [], queueTimeoutIdentities: [], unparsedLines: 0 };
  let mockStats = null;
  try {
    // ---- 3) 起 mock ----
    const mockChild = spawnImpl(deps.nodeExecPath ?? process.execPath, [mockPath, ...mockArgs], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(tag(mockChild, 'mock'));
    const mockReady = await waitUntil(async () => {
      const s = await fetchJsonLoose(fetchImpl, `${mockBase}/__stats`);
      return s.ok;
    }, { timeoutMs: 8000, intervalMs: 150 });
    if (!mockReady) throw new Error(`mock 未在 8s 内就绪（${mockBase}/__stats）——检查 mock-path 与端口占用`);

    // ---- 4) 写配置 + 起网关 ----
    const cfg = buildCellConfig(cell, { port: gwPort, logDir: join(runDir, 'logs') });
    const cfgPath = join(runDir, 'gw-config.json');
    await writeText(cfgPath, JSON.stringify(cfg, null, 2));
    const gwChild = spawnImpl(deps.nodeExecPath ?? process.execPath, [gw.entry, '--config', cfgPath, '--log-dir', join(runDir, 'logs')], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(tag(gwChild, 'gateway'));
    const gwReady = await waitUntil(async () => {
      const h = await fetchJsonLoose(fetchImpl, `${baseUrl}/__agentos/health`);
      return h.ok && h.body !== null && typeof h.body === 'object';
    }, { timeoutMs: 8000, intervalMs: 150 });
    if (!gwReady) throw new Error(`standalone 网关未在 8s 内就绪（${baseUrl}/__agentos/health）——看 ${join(runDir, 'logs')} 与 stderr`);

    // ---- 5) 自动驱动该格流量 ----
    responses = await executeTraffic(cell, {
      fetchImpl,
      baseUrl,
      mockBase,
      adminToken: cfg.adminToken,
      schedulerPath: `${baseUrl}/scheduler/stats`,
    });

    // ---- 6) 人工观察步骤 ----
    const manual = renderManualSteps(cell);
    console.log(manual);
    if (opts.noWait !== true && deps.waitEnter === undefined) {
      await waitEnterStdin();
    } else if (deps.waitEnter !== undefined) {
      await deps.waitEnter();
    }

    // ---- 7) 终采：mock 自报 + 审计尾部 ----
    const finalStats = await fetchJsonLoose(fetchImpl, `${mockBase}/__stats`);
    mockStats = finalStats.body;
    let auditLines = [];
    try {
      const raw = await readText(join(runDir, 'logs', 'scheduler.ndjson'));
      auditLines = raw.split('\n').filter((l) => l.trim() !== '').slice(-400);
    } catch { /* 审计缺席不阻塞记录 */ }
    evidence = collectAuditEvidence(auditLines);

    // ---- 8) worksheet 四元组追加 ----
    const record = {
      timestamp: nowIso(),
      cellId: cell.id,
      gatewayCode: summarizeResponses(responses),
      observed: renderObserved({ cell, responses, evidence, mockStats }),
      mockAttempts: mockAttemptsOf(mockStats),
    };
    const ws = await appendWorksheet(worksheetPath, record, deps.fsImplForWorksheet);
    return {
      ok: true,
      cell,
      responses,
      evidence,
      mockStats,
      worksheet: { path: worksheetPath, created: ws.created },
      manual,
      runDir,
      children,
    };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e), responses, children };
  } finally {
    if (opts.keep !== true) await reap();
  }
}

/** 该格流量计划分派（自动驱动部分；全部走注入 fetch，可单测）。 */
export async function executeTraffic(cell, ctx) {
  const send = (extra = {}) => sendChat(ctx, extra);
  switch (cell.traffic.kind) {
    case 'echo-resend': { // 格 1：同指纹两连发（body 逐发变化避开 dedup 窗，identity 头保同）
      const identity = 'e11-cell-1-echo';
      const r1 = await send({ content: 'e11-c1 send#1', identity, timeoutMs: 15000 });
      const r2 = await send({ content: 'e11-c1 send#2', identity, timeoutMs: 15000 });
      return [r1, r2];
    }
    case 'fanout-hang': { // 格 2：深队列全 hang
      const n = cell.traffic.fanout ?? 8;
      const jobs = range(n).map((i) => send({ content: `e11-c2 fanout#${i}`, identity: `e11-c2-${i}`, timeoutMs: 20000 }));
      return await Promise.all(jobs);
    }
    case 'fill-queue-probe': { // 格 3：打满 queueMax(64) 再探针
      const fillN = cell.traffic.fillFanout ?? 65;
      const controllers = [];
      const jobs = range(fillN).map((i) => {
        const ac = new AbortController();
        controllers.push(ac);
        return send({ content: `e11-c3 fill#${i}`, identity: `e11-c3-${i}`, timeoutMs: 60000, signal: ac.signal, awaitResponse: false });
      });
      // 等队列灌满（/scheduler/stats 三队列总和 ≥ queueWaitTarget）再发探针
      const target = cell.traffic.queueWaitTarget ?? 64;
      await waitUntil(async () => {
        const st = await fetchJsonLoose(ctx.fetchImpl, ctx.schedulerPath);
        const u = st.body?.scheduler?.upstreams?.[UPSTREAM_ALIAS];
        const q = u?.queues ?? {};
        const total = (q.high ?? 0) + (q.normal ?? 0) + (q.batch ?? 0);
        return total >= target;
      }, { timeoutMs: 15000, intervalMs: 100 });
      const probe = await send({ content: 'e11-c3 PROBE（应 429 BACKPRESSURE）', identity: 'e11-c3-probe', timeoutMs: 8000 });
      for (const ac of controllers) { try { ac.abort(); } catch { /* 尽力而为 */ } }
      await Promise.allSettled(jobs); // fill 请求仅用于占位，不进记录
      return [probe];
    }
    case 'trip-circuit': { // 格 4：连发直至熔断 open，open 窗内探针
      const out = [];
      const max = cell.traffic.maxBurst ?? 12;
      for (let i = 1; i <= max; i++) {
        const r = await send({ content: `e11-c4 burst#${i}`, identity: `e11-c4-${i}`, timeoutMs: 15000 });
        out.push(r);
        if (r.code === 'CIRCUIT_OPEN') {
          const before = await fetchJsonLoose(ctx.fetchImpl, `${ctx.mockBase}/__stats`);
          for (let p = 1; p <= (cell.traffic.openWindowProbes ?? 2); p++) {
            out.push(await send({ content: `e11-c4 open-probe#${p}`, identity: `e11-c4-open-${p}`, timeoutMs: 10000 }));
          }
          const after = await fetchJsonLoose(ctx.fetchImpl, `${ctx.mockBase}/__stats`);
          const dReceived = (after.body?.counters?.received ?? 0) - (before.body?.counters?.received ?? 0);
          out[out.length - 1] = { ...out[out.length - 1], openWindowMockDelta: dReceived };
          break;
        }
      }
      return out;
    }
    case 'drain-probe': { // 格 5：占住在途 → admin/drain → 立即探针
      const bgPromise = send({ content: 'e11-c5 bg（占在途）', identity: 'e11-c5-bg', timeoutMs: 30000 });
      await sleep(300); // 让 bg 先到 mock（latency 8s 挂住排水窗）
      const drainRes = await fetchJsonLoose(ctx.fetchImpl, `${ctx.baseUrl}/drain`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ctx.adminToken}` },
      });
      const probe = await send({ content: 'e11-c5 PROBE（应 503 DRAIN）', identity: 'e11-c5-probe', timeoutMs: 10000 });
      const bg = await Promise.resolve(bgPromise).catch(() => null);
      return [probe, { status: drainRes.status, code: drainRes.ok ? 'DRAIN_ACCEPTED' : null, retryAfter: null, note: `POST /drain → ${drainRes.status}` }, ...(bg ? [] : [])];
    }
    case 'fanout': { // 格 6：3 并发打 mock 容量 1
      const n = cell.traffic.fanout ?? 3;
      const jobs = range(n).map((i) => send({ content: `e11-c6 fanout#${i}`, identity: `e11-c6-${i}`, timeoutMs: 30000 }));
      return await Promise.all(jobs);
    }
    case 'single': // 格 7：单请求打满 Gate1
      return [await send({ content: 'e11-c7 single', identity: 'e11-c7', timeoutMs: 30000 })];
    case 'resend-cap': { // 格 8：装配器自演 dsh 重发链（R2 口径硬顶 6）
      const cap = cell.traffic.maxTotalAttempts ?? 6;
      const out = [];
      for (let i = 1; i <= cap; i++) {
        const r = await send({ content: `e11-c8 attempt#${i}`, identity: 'e11-c8-loop', timeoutMs: 10000 });
        out.push(r);
        if (r.code !== 'QUEUE_TIMEOUT') break;
      }
      return out;
    }
    default:
      throw new Error(`未知流量计划 kind=${cell.traffic.kind}（矩阵漂移？）`);
  }
}

/** 单发调度端点请求；返回 { status, code, retryAfter, ms, bodyCode }。 */
async function sendChat(ctx, { content, identity, timeoutMs = 15000, signal, awaitResponse = true } = {}) {
  const t0 = Date.now();
  const ac = signal !== undefined ? null : new AbortController();
  const timer = ac !== null ? setTimeout(() => ac.abort(), timeoutMs) : null;
  try {
    const res = await ctx.fetchImpl(`${ctx.baseUrl}${SCHEDULED_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(identity !== undefined ? { 'x-agentos-identity': identity } : {}),
      },
      body: JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content }], max_tokens: 1 }),
      signal: signal ?? ac.signal,
    });
    const code = res.headers.get('x-agentos-error');
    const retryAfter = res.headers.get('retry-after');
    let bodyCode = null;
    try {
      const body = await res.json();
      bodyCode = body?.error?.code ?? null;
    } catch { /* 流式/空体容忍 */ }
    return { status: res.status, code: code ?? bodyCode, retryAfter, ms: Date.now() - t0 };
  } catch (e) {
    const aborted = ac?.signal?.aborted === true || signal?.aborted === true;
    return { status: 0, code: aborted ? '(aborted)' : '(网络错误)', retryAfter: null, ms: Date.now() - t0, error: String(e?.message ?? e) };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/* --------------------------- --list --------------------------- */

export function renderCellList() {
  const lines = ['E11 八格矩阵（docs/e-series-device-checklist.md §1；--cell <n> 执行）', ''];
  for (const c of E11_CELLS) {
    lines.push(cellSummaryLine(c));
    lines.push(`    预期 dsh 行为：${c.expected.dshBehavior}`);
    lines.push(`    特别断言：${c.expected.specialAssert}`);
    lines.push(`    流量计划：${c.traffic.kind}${c.traffic.note ? `（${c.traffic.note}）` : ''}`);
    if (c.note) lines.push(`    ⚠️ ${c.note}`);
    lines.push('');
  }
  lines.push('通过标准：8/8 格行为与预期一致且两个 ≤6 断言成立 → E11 PASS；意外格记 (码, 实际行为) 进执行单附表。');
  return lines.join('\n');
}

/* --------------------------- main --------------------------- */

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help === true || args.h === true || (args.cell === undefined && args.list === undefined)) { usage(); return args.list === undefined ? 2 : 0; }
  if (args.list !== undefined && args.list !== false) {
    console.log(renderCellList());
    return 0;
  }
  const cellId = Number(args.cell);
  if (!Number.isInteger(cellId) || cellId < 1 || cellId > 8) {
    console.error(`--cell 无效：${args.cell}（1..8；--list 看矩阵）`);
    return 2;
  }
  console.log(`== E11 cell ${cellId} 装配 ==`);
  const result = await runCell(cellId, {
    opts: {
      gateway: typeof args.gateway === 'string' ? args.gateway : undefined,
      mockPath: typeof args['mock-path'] === 'string' ? args['mock-path'] : undefined,
      mockPort: args['mock-port'] !== undefined ? Number(args['mock-port']) : undefined,
      port: args.port !== undefined ? Number(args.port) : undefined,
      worksheet: typeof args.worksheet === 'string' ? args.worksheet : undefined,
      noWait: args['no-wait'] !== undefined,
      keep: args.keep !== undefined,
    },
    env: process.env,
  });
  if (!result.ok) {
    console.error(`cell ${cellId} 装配失败：${result.error}`);
    return 1;
  }
  console.log('');
  console.log(`自动驱动结果：${summarizeResponses(result.responses)}`);
  console.log(`mock 自报：received=${mockAttemptsOf(result.mockStats) ?? 'n/a'}`);
  console.log(`记录已追加：${result.worksheet.path}${result.worksheet.created ? '（新建）' : ''}`);
  console.log(`run 目录（审计/配置留档）：${result.runDir}`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`e11-cell: ${String(e?.message ?? e)}`);
    process.exit(1);
  });
}

/* --------------------------- 工具 --------------------------- */

const range = (n) => Array.from({ length: n }, (_, i) => i);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = (child, name) => { try { child.__e11name = name; } catch { /* 忽略 */ } return child; };

async function fetchJsonLoose(fetchImpl, url, init = {}) {
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.any?.([init.signal, AbortSignal.timeout(4000)].filter(Boolean)) ?? init.signal });
    let body = null;
    try { body = await res.json(); } catch { /* 非 JSON 容忍 */ }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: null, error: String(e?.message ?? e) };
  }
}

async function waitUntil(fn, { timeoutMs, intervalMs }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(intervalMs);
  }
  return false;
}

function waitEnterStdin() {
  return new Promise((res) => {
    if (!process.stdin.isTTY) { res(); return; }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question('—— 人工观察完成后按 Enter 收割子进程并记录 ——', () => {
      rl.close();
      res();
    });
  });
}

/** Windows 优先收割：taskkill /T /F → 宽限 → 兜底 child.kill()。 */
async function killChild(child) {
  if (child === null || child === undefined || child.killed === true) return;
  const pid = child.pid;
  if (process.platform === 'win32' && typeof pid === 'number') {
    await new Promise((res) => {
      const tk = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
      tk.on('exit', () => res());
      tk.on('error', () => res());
      setTimeout(res, 3000).unref?.();
    });
  }
  try { child.kill(); } catch { /* 已死容忍 */ }
}
