/**
 * config-keys.test.mjs — v0.11 中严重度机械批专测（④⑦⑧ + ⑪ D1b 消费）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §14.1 / §5.5 / §6.3 / §13.2 / §5.2）：
 *   1  normalizeConfig 表驱动：per-upstream baseConcurrency/killAfterMs/drainMs
 *      合法收 / 形状非法响亮忽略 / 越界忽略（④）
 *   2  gateway.min/maxConcurrency 缺省 1 / max(2,2×C)（= 旧硬编码，零变化）+ 覆盖（⑧）
 *   3  min > max 拒启（§14.1 机检清单⑤；拍板：同 deadlineMs 族走拒启）
 *   4  调度核消费：perUpstreamConcurrency / minConcurrency / maxConcurrency 进 Unit
 *      （AIMD 界与初始 sem；base 高于全局 max 不钳死上界）（④⑧消费）
 *   5  killAfterMs 消费：per-upstream watchdog 硬顶回退 gateway.watchdogMs（④消费）
 *   6  排队耗时 P50/P95 入 statsSnapshot.queue（queuedSamples 接上；⑦）
 *   7  REQUEST 审计行新字段 priority / queuedMs（⑦）
 *   8  D1b：status 回显 doctor.toolNames 视图 → doctor-core 真核对消费（⑪，
 *      视图缺席判 FAIL——退化常真断言已去除；用例在 tests/e-gates/kit.test.mjs）
 *
 * 端口纪律：网关 port=0（随机）；假上游 listen(0)；时钟注入全确定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

const { normalizeConfig, startGateway } = await import('../../dist/gateway/core.js');
const { LlmScheduler } = await import('../../dist/kernel/scheduler.js');

process.env['DS_KEY'] = 'test-key';

const UP = { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'DS_KEY' };
const UPs = (extra) => ({ main: { ...UP, ...extra } });

// ---------- 1: per-upstream 三键 normalize 表驱动（④） ----------

test('④ 表驱动：baseConcurrency/killAfterMs/drainMs 合法值原样收', () => {
  const cfg = normalizeConfig({ upstreams: UPs({ baseConcurrency: 3, killAfterMs: 900_000, drainMs: 45_000 }) });
  assert.equal(cfg.upstreams.main.baseConcurrency, 3);
  assert.equal(cfg.upstreams.main.killAfterMs, 900_000);
  assert.equal(cfg.upstreams.main.drainMs, 45_000);
});

test('④ 表驱动：形状/域非法逐键响亮忽略不收（回退全局，绝不拒启）', () => {
  for (const [key, bad] of [
    ['baseConcurrency', 0], ['baseConcurrency', -2], ['baseConcurrency', 2.5],
    ['baseConcurrency', '4'], ['killAfterMs', 0], ['killAfterMs', -1], ['killAfterMs', 1.5],
    ['drainMs', 'x'], ['drainMs', -100],
  ]) {
    const cfg = normalizeConfig({ upstreams: UPs({ [key]: bad }) });
    assert.equal(cfg.upstreams.main[key], undefined, `${key}=${JSON.stringify(bad)} 应忽略`);
  }
});

test('④ 表驱动：baseConcurrency 越出 [min,max] 界忽略；killAfterMs < admissionTimeoutMs 忽略', () => {
  const cfg2 = normalizeConfig({
    gateway: { minConcurrency: 2, maxConcurrency: 4, admissionTimeoutMs: 5_000 },
    upstreams: UPs({ baseConcurrency: 9, killAfterMs: 1_000 }),
  });
  assert.equal(cfg2.upstreams.main.baseConcurrency, undefined, 'base=9 > max=4 → 忽略');
  assert.equal(cfg2.upstreams.main.killAfterMs, undefined, 'killAfter=1000 < admission=5000 → 忽略');
  // 界内值照收
  const cfg3 = normalizeConfig({
    gateway: { minConcurrency: 2, maxConcurrency: 4, admissionTimeoutMs: 5_000 },
    upstreams: UPs({ baseConcurrency: 3, killAfterMs: 600_000 }),
  });
  assert.equal(cfg3.upstreams.main.baseConcurrency, 3);
  assert.equal(cfg3.upstreams.main.killAfterMs, 600_000);
});

// ---------- 2/3: gateway.min/maxConcurrency（⑧） ----------

test('⑧ 缺省：minConcurrency=1、maxConcurrency=max(2, 2×concurrency)（旧硬编码零变化）', () => {
  assert.equal(normalizeConfig({}).gateway.minConcurrency, 1);
  assert.equal(normalizeConfig({}).gateway.maxConcurrency, 8); // 2×4
  assert.equal(normalizeConfig({ gateway: { concurrency: 2 } }).gateway.maxConcurrency, 4);
});

test('⑧ 覆盖：合法值原样收；非法值回派生缺省（响亮忽略）', () => {
  const cfg = normalizeConfig({ gateway: { minConcurrency: 2, maxConcurrency: 16 } });
  assert.equal(cfg.gateway.minConcurrency, 2);
  assert.equal(cfg.gateway.maxConcurrency, 16);
  const bad = normalizeConfig({ gateway: { maxConcurrency: 0, minConcurrency: -1 } });
  assert.equal(bad.gateway.minConcurrency, 1);
  assert.equal(bad.gateway.maxConcurrency, 8); // 派生
});

test('⑧ 拍板：min > max 拒启（同 deadlineMs 族机检；不静默交换/钳制）', () => {
  assert.throws(
    () => normalizeConfig({ gateway: { minConcurrency: 5, maxConcurrency: 2 } }),
    /concurrency bounds/,
  );
});

// ---------- 2c: audit.maxFileBytes（v0.20.1 DOC-2；null 契约=总校验 P0-2 连带修复） ----------

test('audit.maxFileBytes：正整数收/非法回缺省/undefined 缺席/null 显式关轮转（缺席与 null 两态不归一）', () => {
  assert.equal(normalizeConfig({}).audit.maxFileBytes, undefined, '键缺席 = AuditLog 内建 16MiB');
  assert.deepEqual(
    normalizeConfig({ audit: { maxFileBytes: null } }).audit,
    { maxFileBytes: null },
    '显式 null = 关闭轮转（契约值穿透，不得归一成缺席——此前不可达）',
  );
  assert.equal(normalizeConfig({ audit: { maxFileBytes: 4096 } }).audit.maxFileBytes, 4096);
  assert.equal(normalizeConfig({ audit: { maxFileBytes: 4096.9 } }).audit.maxFileBytes, 4096);
  assert.equal(normalizeConfig({ audit: { maxFileBytes: 0 } }).audit.maxFileBytes, undefined, '非法值响亮忽略回缺省');
  assert.equal(normalizeConfig({ audit: { maxFileBytes: 'x' } }).audit.maxFileBytes, undefined);
});

// ---------- 4: 调度核消费（④⑧） ----------

/** AIMD 静默参数（不扩容/不结算干扰）。 */
const QUIET_AIMD = { successStreak: 1_000_000, latencyTargetMs: null, settlementMs: 5_000 };

test('④⑧ 消费：perUpstreamConcurrency/min/max 进 Unit（AIMD 界 + 初始 sem）', () => {
  const s = new LlmScheduler(['a', 'b'], 2, {
    admissionTimeoutMs: 10_000,
    queueHardCapMs: 600_000,
    perUpstreamConcurrency: { a: 3 },
    minConcurrency: 2,
    maxConcurrency: 6,
    aimd: QUIET_AIMD,
    rpm: null,
  });
  const snap = s.statsSnapshot();
  assert.equal(snap.upstreams.a.sem, 3, 'per-upstream base 覆盖初始 sem');
  assert.equal(snap.upstreams.b.sem, 2, '未覆盖 upstream 回退全局 concurrency');
  assert.equal(snap.upstreams.a.aimd.min, 2);
  assert.equal(snap.upstreams.a.aimd.max, 6);
  assert.equal(snap.upstreams.b.aimd.min, 2);
  assert.equal(snap.upstreams.b.aimd.max, 6);
  s.dispose();
});

test('④ 消费：base 高于全局 max 时不钳死 AIMD 上界（显式覆盖容量意图优先）', () => {
  const s = new LlmScheduler(['a'], 1, {
    admissionTimeoutMs: 10_000,
    queueHardCapMs: 600_000,
    perUpstreamConcurrency: { a: 8 },
    minConcurrency: 1,
    maxConcurrency: 4,
    aimd: QUIET_AIMD,
    rpm: null,
  });
  const v = s.statsSnapshot().upstreams.a;
  assert.equal(v.sem, 8);
  assert.equal(v.aimd.max, 8, 'maxC = max(全局max, base)');
  s.dispose();
});

test('⑧ 消费缺省：不给 min/max 时行为与旧硬编码一致（1 / max(2,2×base)）', () => {
  const s = new LlmScheduler(['a'], 3, {
    admissionTimeoutMs: 10_000,
    queueHardCapMs: 600_000,
    aimd: QUIET_AIMD,
    rpm: null,
  });
  const v = s.statsSnapshot().upstreams.a;
  assert.equal(v.sem, 3);
  assert.equal(v.aimd.min, 1);
  assert.equal(v.aimd.max, 6);
  s.dispose();
});

// ---------- 6: 排队耗时 P50/P95（⑦） ----------

test('⑦ statsSnapshot.queue：P50/P95 数值（floor(n·p) 夹末位，同 SelfHealth.pct）', async () => {
  let t = 1_000_000;
  const s = new LlmScheduler(['u1'], 1, {
    admissionTimeoutMs: 10_000,
    queueHardCapMs: 600_000,
    aimd: QUIET_AIMD,
    rpm: null,
    now: () => t,
  });
  // 请求 1：空载直通（排队 0ms）→ 样本 0
  const p1 = s.acquire('u1', { identity: 'rt:x', priority: 'normal', enqueueTs: t });
  await p1;
  // 请求 2：占位排队 100ms 后放行（t 推进 100 后 release 再推进）
  const p2 = s.acquire('u1', { identity: 'rt:y', priority: 'normal', enqueueTs: t });
  t += 100;
  s.release('u1', 'ok');
  await p2;
  // 请求 3：排队 300ms
  const p3 = s.acquire('u1', { identity: 'rt:z', priority: 'normal', enqueueTs: t });
  t += 300;
  s.release('u1', 'ok');
  await p3;

  const q = s.statsSnapshot().queue;
  assert.ok(q !== undefined, '顶层 queue 段常驻');
  assert.equal(q.samples, 3);
  assert.deepEqual([q.p50Ms, q.p95Ms], [100, 300]); // sorted=[0,100,300]; p50→idx1=100; p95→idx2=300
  s.release('u1', 'ok');
  s.dispose();
});

test('⑦ 无样本：queue = { samples: 0, p50Ms: 0, p95Ms: 0 }', () => {
  const s = new LlmScheduler(['u1'], 1, {
    admissionTimeoutMs: 10_000,
    queueHardCapMs: 600_000,
    aimd: QUIET_AIMD,
    rpm: null,
  });
  assert.deepEqual(s.statsSnapshot().queue, { samples: 0, p50Ms: 0, p95Ms: 0 });
  s.dispose();
});

// ---------- 5/7: 网关消费 e2e（killAfterMs watchdog + REQUEST 审计行新字段） ----------

/** 慢上游：/v1/chat/completions 挂住不回（供 watchdog 触发）。 */
async function startHangingMock() {
  const pending = [];
  const srv = createServer((req, res) => {
    req.resume();
    pending.push(setTimeout(() => { try { res.writeHead(200); res.end('{}') } catch { /* 忽略 */ } }, 30_000));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return { srv, url: `http://127.0.0.1:${port}`, close: async () => { for (const t of pending) clearTimeout(t); srv.close(); } };
}

/** 快上游：立即回 200 JSON。 */
async function startFastMock() {
  const srv = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return { srv, url: `http://127.0.0.1:${port}`, close: async () => { srv.close(); } };
}

test('④⑦ e2e：per-upstream killAfterMs 触发 WATCHDOG + REQUEST 审计行 priority/queuedMs', async () => {
  const mock = await startHangingMock();
  const TMP = mkdtempSync(join(tmpdir(), 'agentos-midbatch-'));
  const cfg = normalizeConfig({
    port: 0,
    upstreams: { main: { baseUrl: mock.url, apiKeyEnv: 'DS_KEY', killAfterMs: 300 } },
    gateway: { concurrency: 1, admissionTimeoutMs: 100, watchdogMs: 60_000 },
    logDir: TMP,
  });
  assert.equal(cfg.upstreams.main.killAfterMs, 300, 'killAfter=300 ≥ admission=100 → 收');
  const gw = await startGateway(cfg);
  try {
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    const t0 = Date.now();
    const r = await fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    const elapsed = Date.now() - t0;
    assert.equal(r.status, 504);
    const frame = await r.json();
    assert.equal(frame.error.code, 'WATCHDOG');
    assert.match(frame.error.detail, /killAfterMs/, 'detail 注明 per-upstream killAfterMs');
    assert.ok(elapsed < 5_000, `per-upstream 300ms 生效（实际 ${elapsed}ms，非全局 watchdogMs 60s）`);
    // 审计行新字段（⑦）
    await new Promise((r2) => setTimeout(r2, 150)); // 等 flush
    const auditText = await readFile(join(TMP, 'scheduler.ndjson'), 'utf8');
    const reqLine = auditText.split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } })
      .find((x) => x !== null && x.event === 'REQUEST' && x.outcome === 'WATCHDOG');
    assert.ok(reqLine, 'WATCHDOG REQUEST 审计行存在');
    assert.equal(reqLine.priority, 'normal', 'priority 字段落行');
    assert.ok(Number.isFinite(reqLine.queuedMs) && reqLine.queuedMs >= 0, `queuedMs 字段落行（${reqLine.queuedMs}）`);
    assert.equal(reqLine.deadlineMs, 300, 'deadlineMs = per-upstream killAfterMs');
  } finally {
    await gw.close();
    await mock.close();
  }
});

test('④⑦ e2e：ok 请求审计行带 priority/queuedMs；缺省 killAfterMs 回退全局 watchdogMs', async () => {
  const mock = await startFastMock();
  const TMP = mkdtempSync(join(tmpdir(), 'agentos-midbatch-ok-'));
  const cfg = normalizeConfig({
    port: 0,
    upstreams: { main: { baseUrl: mock.url, apiKeyEnv: 'DS_KEY' } },
    gateway: { concurrency: 2, admissionTimeoutMs: 5_000, watchdogMs: 30_000 },
    logDir: TMP,
  });
  assert.equal(cfg.upstreams.main.killAfterMs, undefined);
  const gw = await startGateway(cfg);
  try {
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    const r = await fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    assert.equal(r.status, 200);
    await new Promise((r2) => setTimeout(r2, 150));
    const auditText = await readFile(join(TMP, 'scheduler.ndjson'), 'utf8');
    const okLine = auditText.split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } })
      .find((x) => x !== null && x.event === 'REQUEST' && x.outcome === 'ok');
    assert.ok(okLine, 'ok REQUEST 审计行存在');
    assert.equal(okLine.priority, 'normal');
    assert.ok(Number.isFinite(okLine.queuedMs) && okLine.queuedMs >= 0, `queuedMs 落行（${okLine.queuedMs}）`);
    // stats 顶层 queue 段贯通（网关侧消费核对）
    const stats = await (await fetch(`http://127.0.0.1:${gw.port}/scheduler/stats`)).json();
    assert.ok(stats.queue !== undefined, 'statsSnapshot.queue 贯通到 /scheduler/stats');
    assert.ok(stats.queue.samples >= 1);
  } finally {
    await gw.close();
    await mock.close();
  }
});

// ---------- v0.21.1 P1-4：per-upstream retry 覆盖域机检上移启动期 ----------

test('v0.21.1: per-upstream retry.maxRetries 越界 → normalizeConfig 启动期拒启（§5.12；修复前热路径 throw 落 fail-open 误喂 AIMD）', () => {
  // maxTotalAttempts 缺省 6 → 覆盖 maxRetries 合法域 [0,5]；6 越界。
  assert.throws(
    () => normalizeConfig({ upstreams: UPs({ retry: { maxRetries: 6 } }) }),
    (e) => /§5\.12/.test(String(e?.message ?? e)) && /out of domain/.test(String(e?.message ?? e)),
    '越界覆盖值启动即拒（错误信息含 §5.12 与域区间）',
  );
  assert.throws(
    () => normalizeConfig({
      retry: { gate1MaxAttempts: 2, maxTotalAttempts: 4 },
      upstreams: UPs({ retry: { maxRetries: 4 } }),
    }),
    /§5\.12/,
    '自定义 maxTotalAttempts 下越界同样拒启',
  );
  // 合法边界：maxRetries = maxTotalAttempts - 1 原样收（不拒启不钳制）
  const ok = normalizeConfig({
    retry: { gate1MaxAttempts: 2, maxTotalAttempts: 4 },
    upstreams: UPs({ retry: { maxRetries: 3 } }),
  });
  assert.equal(ok.upstreams.main.retry.maxRetries, 3, '域内覆盖值原样保留');
  // 无覆盖：gate1 == maxTotal 的既有配置不受影响（本块只校验带 retry 覆盖的 upstream）
  const pass = normalizeConfig({ retry: { gate1MaxAttempts: 6, maxTotalAttempts: 6 }, upstreams: UPs({}) });
  assert.ok(pass.upstreams.main.retry === undefined, '无覆盖 upstream 不进域机检块');
  // 带覆盖（含仅码集——回退值一并复核）+ gate1 == maxTotal：启动拒启。热路径对
  // 同一配置本会逐请求 throw → fail-open 静默降级（P1-4 病灶）；启动拒启与
  // normalizeConfig「绝不静默钳制」口径一致。
  assert.throws(
    () => normalizeConfig({
      retry: { gate1MaxAttempts: 6, maxTotalAttempts: 6 },
      upstreams: UPs({ retry: { retryableCodes: [500] } }),
    }),
    /§5\.12/,
    '仅码集覆盖也预演回退值校验（热路径同构预演）',
  );
});
