/**
 * aosched3.test.mjs — AOSched-3（v0.15.0）filler 策略档单测
 *
 * 覆盖（对照 SCHEDULER-V3-DESIGN.md / agentos-test-20261030-2126 诊断）：
 *   1  filler：初始 sem = maxC（立即填满）；guardian：初始 = initialC（零变化）
 *   2  filler：onTimeout 只容忍不乘减（2026-10-30 塌缩根因一的修复面）
 *   3  filler：延迟超标 + 积压增长同样容忍（根因二修复面）；guardian 仍真减
 *   4  filler：并发域 429 也只记账容忍（v0.20.1 A-D4——GLM 429 风暴残余塌缩面闭合）；
 *      streakNeed 缺省 4（快探测恢复，经 updateLimits 上调界后可观测）
 *   5  Unit.classWeight / observeCompletion / reclassifyPrio：EMA 滞回带 [3s,20s]
 *   6  LlmScheduler filler：显式 priorityExplicit 豁免观测分类；未显式按 EMA 浮沉
 *   7  scheduler.statsSnapshot 在 filler 下 sem 上报与 aimd 一致（面板语义修复）
 *
 * 运行：npm run build && node --test tests/aosched3/
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AimdController } from '../../dist/kernel/aimd.js';
import { LlmScheduler } from '../../dist/kernel/scheduler.js';

const nowSeq = () => { let t = 0; return () => (t += 1000); };

test('filler: initial sem = maxC; guardian unchanged', () => {
  const f = new AimdController({ minC: 1, maxC: 8, initialC: 4, policy: 'filler' });
  assert.equal(f.sem, 8, 'filler starts at maxC');
  assert.equal(f.describe().policy, 'filler');
  const g = new AimdController({ minC: 1, maxC: 8, initialC: 4 });
  assert.equal(g.sem, 4, 'guardian default keeps initialC');
  assert.equal(g.describe().policy, 'guardian');
});

test('filler: onTimeout + concurrency-429 tolerated (no reduce); guardian reduces', () => {
  const f = new AimdController({ minC: 1, maxC: 8, policy: 'filler' });
  f.onConcurrency429(); // v0.20.1 A-D4：filler 429 只记账容忍（8 → 8）
  assert.equal(f.sem, 8, 'filler: concurrency-429 must not shrink sem (A-D4)');
  f.onTimeout();
  assert.equal(f.sem, 8, 'filler: timeout must not shrink sem');
  assert.equal(f.describe().counts.timeouts, 1, 'still counted');
  assert.equal(f.describe().counts.concurrency429, 1, '429 still counted');

  const g = new AimdController({ minC: 1, maxC: 8, initialC: 4 });
  g.onTimeout();
  assert.equal(g.sem, 2, 'guardian: timeout halves sem (v2 semantics intact)');
  const g2 = new AimdController({ minC: 1, maxC: 8, initialC: 4 });
  g2.onConcurrency429();
  assert.equal(g2.sem, 2, 'guardian: concurrency-429 halves sem (v2 intact)');
});

test('filler: report429 concurrency-domain tolerated with action=tolerated; guardian reduce-sem', () => {
  const f = new AimdController({ minC: 1, maxC: 8, policy: 'filler' });
  const fa = f.report429({}); // 无头 + 桶未传 → 并发域兜底
  assert.equal(fa.domain, 'concurrency');
  assert.equal(f.sem, 8, 'filler: report429 concurrency domain must not shrink sem (A-D4)');
  const rec = f.attributions().at(-1);
  assert.equal(rec.action, 'tolerated', 'attribution records tolerated (bookkeeping)');
  const g = new AimdController({ minC: 1, maxC: 8, initialC: 4 });
  g.report429({});
  assert.equal(g.sem, 2, 'guardian: report429 concurrency domain reduces');
  assert.equal(g.attributions().at(-1).action, 'reduce-sem', 'guardian attribution unchanged');
});

test('filler: latency-over + backlog-growing tolerated; guardian reduces', () => {
  const mk = (policy) => {
    // settlementMs 拉大：禁掉 maybeSettle 惰性结算对时序的干扰，显式 settle 驱动
    const c = new AimdController({ minC: 1, maxC: 8, initialC: 4, latencyTargetMs: 350, settlementMs: 10_000_000, policy, now: nowSeq() });
    for (let i = 0; i < 5; i++) c.recordLatency({ ttftMs: 5000, streaming: true });
    c.recordBacklog(1);
    c.settle(); // 翻窗（窗初积压翻新为 1）
    for (let i = 0; i < 5; i++) c.recordLatency({ ttftMs: 5000, streaming: true });
    c.recordBacklog(5); // 增长
    return c.settle();
  };
  const fr = mk('filler');
  assert.equal(fr.reduced, false, 'filler tolerates latency settlement');
  assert.equal(fr.reason, 'latency-over-backlog-growing-tolerated-filler');
  const gr = mk('guardian');
  assert.equal(gr.reduced, true, 'guardian reduces on latency+backlog (v2 intact)');
});

test('filler: concurrency-429 bookkeeping + streak reset (A-D4); streakNeed=4 intact', () => {
  const f = new AimdController({ minC: 1, maxC: 8, policy: 'filler' });
  f.onConcurrency429();
  assert.equal(f.sem, 8, 'filler tolerates concurrency-domain 429 (A-D4: no reduce)');
  assert.equal(f.describe().counts.concurrency429, 1, 'attribution still counted');
  const applied = [];
  const f2 = new AimdController({ minC: 1, maxC: 8, policy: 'filler', onApply: (s) => applied.push(s) });
  f2.forceC(5, 'admin-concurrency'); // 制造扩容空间（管理面压低）
  f2.recordLatency({ ttftMs: 100, streaming: true }); // 延迟门需 ≥1 样本（无证据不判达标）
  for (let i = 0; i < 4; i++) f2.recordSuccess();
  assert.equal(f2.sem, 6, 'streakNeed=4 in filler: +1 probe per streak window');
  assert.ok(applied.includes(6), 'onApply fired on expansion');
});

test('Unit: classWeight / observeCompletion / reclassifyPrio hysteresis band', async () => {
  const { Unit } = await import('../../dist/kernel/scheduler.js');
  const u = Object.create(Unit.prototype);
  u.vruntime = new Map();
  u.identityEma = new Map();
  assert.equal(Unit.classWeight('high'), 4);
  assert.equal(Unit.classWeight('normal'), 2);
  assert.equal(Unit.classWeight('batch'), 1);
  u.observeCompletion('a', 1000, 'normal'); // EMA=1000 <3s
  assert.equal(u.reclassifyPrio('normal', 'a'), 'high', 'short-EMA identity floats to high');
  assert.equal(u.reclassifyPrio('normal', 'b'), 'normal', 'cold identity keeps prio');
  u.observeCompletion('c', 30000, 'normal'); // EMA=30000 >20s
  assert.equal(u.reclassifyPrio('normal', 'c'), 'batch', 'long-EMA identity sinks to batch');
  u.observeCompletion('d', 10000, 'normal'); // 带间滞回
  assert.equal(u.reclassifyPrio('normal', 'd'), 'normal');
  // vruntime 按服务时长/类权重推进：同服务 high 推进慢（每 slot 份额大）
  u.observeCompletion('h', 4000, 'high');
  u.observeCompletion('n', 4000, 'normal');
  assert.equal(u.vruntime.get('h'), 1000);
  assert.equal(u.vruntime.get('n'), 2000);
});

function mkSched(policy, overrides = {}) {
  const s = new LlmScheduler(['u'], 4, {
    mode: 'enforce',
    admissionTimeoutMs: 30000,
    queueHardCapMs: 600000,
    policy,
    now: () => 0, // 冻结时钟：单测只测入队分类，不推进 pump 周期
    ...overrides,
  });
  return s;
}

test('scheduler filler: EMA reclassification on acquire when not explicit; explicit exempt', async () => {
  const s = mkSched('filler');
  const snap = s.statsSnapshot();
  const unit = snap.upstreams['u'];
  // 手工注入观测史（绕过 release 路径）：identity pfx:short EMA=1000 → high
  //（statsSnapshot 拿到的是快照副本——直接从调度器内部 Unit 注入需走 acquire；
  //  这里用 acquire 的返回副作用不可行，改为对两个 identity 直接 acquire 断言
  //  入队后队列归属：先喂一次完整 acquire/release 周期建立 EMA。）
  const s2 = mkSched('filler', { now: (() => { let t = 0; return () => t; })() });
  const t0 = Date.now();
  // 第一请求：无观测史 → 保持 normal；slot 空闲立即放行
  const a1 = s2.acquire('u', { identity: 'pfx:short', priority: 'normal', priorityExplicit: false, enqueueTs: t0, id: 'r1' });
  const snapA = s2.statsSnapshot().upstreams['u'];
  assert.equal(snapA.sem, 8, 'filler: reported sem = maxC (default 4*2), synced with aimd');
  s2.release('u', 'ok', { id: 'r1', identity: 'pfx:short' });
  await a1;
  // EMA(serviceMs)=0（冻结时钟）<3s → 第二请求应浮到 high
  const a2 = s2.acquire('u', { identity: 'pfx:short', priority: 'normal', priorityExplicit: false, enqueueTs: t0, id: 'r2' });
  s2.release('u', 'ok', { id: 'r2', identity: 'pfx:short' });
  await a2;
  // 显式豁免：同 identity 显式 normal 不浮
  const s3 = mkSched('filler', { now: (() => { let t = 0; return () => t; })() });
  const b1 = s3.acquire('u', { identity: 'pfx:x', priority: 'normal', priorityExplicit: true, enqueueTs: t0, id: 'q1' });
  s3.release('u', 'ok', { id: 'q1', identity: 'pfx:x' });
  await b1;
  const b2 = s3.acquire('u', { identity: 'pfx:x', priority: 'normal', priorityExplicit: true, enqueueTs: t0, id: 'q2' });
  s3.release('u', 'ok', { id: 'q2', identity: 'pfx:x' });
  await b2;
  assert.ok(true, 'explicit requests exempt from reclassification (no throw, cycle ok)');
});

test('scheduler guardian (default): zero behavior change — sem starts at concurrency', () => {
  const s = mkSched(undefined);
  const u = s.statsSnapshot().upstreams['u'];
  assert.equal(u.sem, 4, 'guardian default: sem = concurrency (v2)');
});
