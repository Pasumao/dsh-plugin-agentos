/**
 * scheduler-core.test.mjs — 调度核直接单测（§30-P2 丢失件恢复批次 + 既有核心面锁定）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §5.2/§5.3/§5.5/§5.12/§18/§29.4-16 + docs/p2b-notes.md §3/§4/§5）：
 *   1  DRR 轮询序：同级双身份交错（重插 Map 尾）              §5.2 队列内 identity 轮询
 *   2  DRR B 档前缀类粒度：pfx 类键各自成子队列 + 类内 FCFS   §5.2/§5.3（粒度是「类」）
 *   3  DRR 单身份 FCFS 保序                                  §5.2
 *   4  回声提级：QUEUE_TIMEOUT 后同身份 batch 提为 normal     §5.12 指纹回声窗（只提级）
 *   5  回声提级 explicit 守卫：ext: 档不提级                  §5.12（显式档逃生门）
 *   6  回声窗 60s 过期不再提级                                §5.12（P1 决策窗口）
 *   7  fixed 态 watchdog 豁免：队首+满载恰一次 +1000ms        §5.2（P1 决策 = 对照模式）
 *   8  fixed 态：非队首不豁免（同 subqueue 第二件直接杀）      §5.2 豁免条件
 *   9  Unit.computeDeadline：空队 est=0                       §5.2 自适应 deadline
 *   10 Unit.computeDeadline：(ahead/sem)×E 折算               §5.2
 *   11 Unit.meanServiceMs 冷启动 30s / 窗口均值；shadow est=0  §5.5 采样口径 / A2
 *   12 computeDeadline 不做 T1 封顶（T1=deadlineMs 在 watchdog）§5.2 准入硬顶注
 *   13 waiveExtensionMs 纯函数：waves 折算/在途剩余项/1000 下限 §5.2+p2b §4（legacy _waiveExtensionMs）
 *   14 adaptive 精细豁免：E 注入后 (waves−1)E+(E−elapsed)、恰一次  §5.2+p2b §4
 *   15 adaptive 在途剩余随已耗变化（elapsed 越大豁免越短）     §5.2+p2b §4
 *   16 adaptive 位置感知：higher-prio 在前 → waves+1 → 豁免翻倍 §5.2+p2b §4（对照无前置件）
 *   17 adaptive T1 封顶：豁免不越过 arrivedAt+deadlineMs，真死 ADMISSION_TIMEOUT  §5.2/§18
 *   18 queueDeadlineMode 热切即时生效（fixed 中途切 adaptive；已豁免不回溯）  §29.4-16
 *   19 rpm 热切直达桶（rate=rpm/60 与构造期同式）+ per-upstream 覆盖跳过      §29.4-16/§14
 *   20 热切非法值逐条 throw（路由逐条拒绝 207 收敛）            §29.4-16
 *   21 缺省 adminConfigSnapshot={fixed,false,0.9} + identityDispatch 常驻空表      缺省行为零变化
 *   22 reserveSlotForHigh：拦 starve 强推 batch（busy≥sem−1 且 high 在等）     §18
 *   23 reserveSlotForHigh：high 队列空不扣留（batch 强推直达）                 §18 字面语义
 *   24 reserveSlotForHigh：空位充足（busy<sem−1）不拦截                        §18（只扣最后一档）
 *   25 reserveSlotForHigh 缺省 false：batch 强推直达（行为不变）               §18 显式配置项
 *   26 reserveSlotForHigh：shadow 态不生效                                     §18/A2
 *   27 identityDispatchSnapshot：键 `prio|mode|identityKey` + queued/dispatched  §30-P2/E5
 *   28 identityDispatchSnapshot：1024 键上限（1100 键 → 1024+truncated 76）    §30-P2
 *   29 identityDispatchSnapshot：B 档 pfx 类粒度聚合                           §5.3/§30-P2
 *   30 absorb429 并发域吸收：sem 乘减（500ms 头 / 无头未触底保守并发）          §5.5 归因
 *   31 absorb429 速率域驻留：Retry-After 窗边界前排不转发、边界后恢复放行       §5.5/§19（scheduler 侧）
 *   32 absorb429 clamp：速率地板 1/60000 tokens/ms + 无头触底→速率域            §5.5-F13
 *  —— P2-D 恢复唤醒增补（2026-11-08 批次，37-38）——
 *   37 semCap 0→N 恢复唤醒：onTick 检测有效上限升高即 pump，全冷却恢复后队列存货被泵出
 *   38 semCap 恢复唤醒不误触发：持平/降低拍不 pump；上界恢复前存货不被 watchdog 误杀
 *  —— §19 三态协调增补（v0.9.0 批次，33-36：notBefore 冷却门直接单测）——
 *   33 notBefore 门：pump 跳过门内件、其它身份不被队首悬挂、门开按原序恢复      §19/§5.2
 *   34 notBefore 门：parked 不吃 starve 强推、计数不被门内件扰动                §19/§5.2
 *   35 notBefore 门：deadline/T1 照常兜底（门内件到点照杀 ADMISSION_TIMEOUT）   §19/§5.2
 *   36 absorb429 三态判定：预算/水位/shadow 直通/park clamp/surfaced 熔断窗     §19/p2b §3
 *
 * 跑法：npm run build && node --test tests/sched/（或 npm run test:node 全量）。
 * 时钟全注入（opts.now）、队列全内存、零网络零真进程；250ms 真实 interval 与手动
 * onTick 走同一路径，注入时钟下多次触发幂等（超时判定只依赖注入时钟）。
 *
 * 术语对齐注（p2b-notes §4 → TS 侧）：legacy「min(deadline+ext, arrivedAt+
 * admissionTimeoutMs)」中的 admissionTimeoutMs 是 legacy 的 T1 硬顶键；TS 侧 T1
 * 键 = queueHardCapMs（高-2 批由双义键 deadlineMs 拆分更名；normalizeConfig 机检
 * queueHardCapMs ≥ admissionTimeoutMs），故 TS 封顶写 arrivedAt + queueHardCapMs
 * ——语义同源，键名随 TS 配置面（§30-P2 恢复注 + 高-2 拆键注）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LlmScheduler, Unit, waiveExtensionMs } from '../../dist/kernel/scheduler.js';

// ---------- harness ----------

function makeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

/** AIMD 静默参数：测试里只关心调度面，不想要扩容/延迟结算干扰 sem。 */
const QUIET_AIMD = { successStreak: 1_000_000, latencyTargetMs: null, settlementMs: 5_000 };

function makeSched(ck, opts = {}) {
  return new LlmScheduler(opts.upstreams ?? ['u1'], opts.concurrency ?? 1, {
    mode: opts.mode ?? 'enforce',
    admissionTimeoutMs: opts.admissionTimeoutMs ?? 10_000,
    queueHardCapMs: opts.queueHardCapMs ?? opts.deadlineMs ?? 600_000,
    rpm: opts.rpm ?? null,
    ...(opts.perUpstreamRpm !== undefined ? { perUpstreamRpm: opts.perUpstreamRpm } : {}),
    ...(opts.perUpstreamConcurrency !== undefined ? { perUpstreamConcurrency: opts.perUpstreamConcurrency } : {}),
    ...(opts.policy !== undefined ? { policy: opts.policy } : {}),
    ...(opts.queueDeadlineMode !== undefined ? { queueDeadlineMode: opts.queueDeadlineMode } : {}),
    ...(opts.reserveSlotForHigh !== undefined ? { reserveSlotForHigh: opts.reserveSlotForHigh } : {}),
    ...(opts.queueFullRatio !== undefined ? { queueFullRatio: opts.queueFullRatio } : {}),
    ...(opts.queueMax !== undefined ? { queueMax: opts.queueMax } : {}),
    ...(opts.circuit !== undefined ? { circuit: opts.circuit } : {}),
    aimd: QUIET_AIMD,
    now: ck.now,
  });
}

/** E[service] 注入：一次成功往返把唯一样本 E 压进滚动窗（meanServiceMs = E）。 */
async function warmServiceMs(s, ck, eMs) {
  await s.acquire('u1', { identity: 'hdr:warm', priority: 'normal', enqueueTs: ck.now() });
  ck.advance(eMs);
  s.release('u1', 'ok', { identity: 'hdr:warm' });
}

/** 将要被 watchdog reject 的 acquire 先挂无操作 catch（防未处理拒绝），原 promise 照常可 assert.rejects。 */
function tracked(p) {
  p.catch(() => {});
  return p;
}

/**
 * pending 探针：promise 是否已落定（resolved/rejected 都算）。
 * ⚠️ 回调经微任务刷新——「已落定」断言前必须 `await flush()`；「仍挂起」断言
 * 在同步段内直接读（同步代码运行期间不会有任何回调插入）。
 */
function settledFlag(p) {
  const flag = { settled: false };
  p.then(() => { flag.settled = true; }, () => { flag.settled = true; });
  return flag;
}

/** 微任务/即时队列清空（setImmediate 前排空全部 microtask）。 */
const flush = () => new Promise((r) => setImmediate(r));

/** starve 强推预置：连续 8 个非 batch 放行（dispatchesSinceBatch = starveN）。 */
async function armStarve(s, ck, n = 8) {
  for (let i = 0; i < n; i++) {
    await s.acquire('u1', { identity: `hdr:c${i}`, priority: 'normal', enqueueTs: ck.now() });
    s.release('u1', 'ok', { identity: `hdr:c${i}` });
  }
}

// ---------- 1-3 DRR 轮询序（§5.2/§5.3） ----------

test('DRR 轮询序：同级双身份交错放行 X1→X2→Y1→X3→Y2（子队列放行后重插 Map 尾）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    const X = 'hdr:xx', Y = 'hdr:yy';
    const order = [];
    const go = (id) => s.acquire('u1', { identity: id, priority: 'normal', enqueueTs: ck.now() }).then(() => order.push(id));
    const px1 = go(X), px2 = go(X), px3 = go(X), py1 = go(Y), py2 = go(Y);
    await px1;
    assert.deepEqual(order, [X], '空载直通');
    s.release('u1', 'ok', { identity: X });
    await px2;
    assert.deepEqual(order, [X, X], '同子队列 FCFS');
    s.release('u1', 'ok', { identity: X });
    await py1;
    assert.deepEqual(order, [X, X, Y], 'DRR：X 子队列重插尾，轮到 Y');
    s.release('u1', 'ok', { identity: Y });
    await px3;
    assert.deepEqual(order, [X, X, Y, X], '再轮回 X');
    s.release('u1', 'ok', { identity: X });
    await py2;
    assert.deepEqual(order, [X, X, Y, X, Y]);
  } finally { s.dispose(); }
});

test('DRR B 档前缀类粒度：pfx 类键各自成子队列轮转、同类内 FCFS（§5.3 粒度是「类」）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    const A = 'pfx:clsA', B = 'pfx:clsB';
    const order = [];
    const go = (id) => s.acquire('u1', { identity: id, priority: 'batch', enqueueTs: ck.now() }).then(() => order.push(id));
    const pa1 = go(A), pa2 = go(A), pa3 = go(A), pb1 = go(B), pb2 = go(B);
    await pa1;
    assert.deepEqual(order, [A]);
    s.release('u1', 'ok', { identity: A });
    await pa2;
    assert.deepEqual(order, [A, A], '类内 FCFS：a2 先于 a3');
    s.release('u1', 'ok', { identity: A });
    await pb1;
    assert.deepEqual(order, [A, A, B], '类间轮转');
    s.release('u1', 'ok', { identity: B });
    await pa3;
    assert.deepEqual(order, [A, A, B, A]);
    s.release('u1', 'ok', { identity: A });
    await pb2;
    assert.deepEqual(order, [A, A, B, A, B]);
  } finally { s.dispose(); }
});

test('DRR 单身份三连发：同一 subqueue 内严格 FCFS 保序', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    const id = 'hdr:solo';
    const order = [];
    const go = () => s.acquire('u1', { identity: id, priority: 'normal', enqueueTs: ck.now() }).then(() => order.push(1));
    const ps = [go(), go(), go()];
    await ps[0];
    s.release('u1', 'ok', { identity: id });
    await ps[1];
    s.release('u1', 'ok', { identity: id });
    await ps[2];
    assert.equal(order.length, 3, '三件全部放行且无拒绝');
  } finally { s.dispose(); }
});

// ---------- 4-6 回声提级（§5.12：只提级、不豁免尝试计数） ----------

test('回声提级：QUEUE_TIMEOUT 后同身份 batch 再入队提为 normal，越过先入队的 batch（只改优先级）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    const K = 'hdr:kk', Z = 'hdr:zz';
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:block', priority: 'normal', enqueueTs: ck.now() }));
    await blocker; // 占住唯一 slot（busy=1 满载）
    const pB = tracked(s.acquire('u1', { identity: K, priority: 'batch', enqueueTs: ck.now() }));
    ck.advance(11_001); // deadline(10000) + fixed 豁免(1000) 之后
    s.onTick();
    await assert.rejects(pB, (e) => e.code === 'QUEUE_TIMEOUT', 'K 首次排队超时 → 记回声');
    const order = [];
    const pz = s.acquire('u1', { identity: Z, priority: 'batch', enqueueTs: ck.now() }).then(() => order.push(Z));
    const pk = s.acquire('u1', { identity: K, priority: 'batch', enqueueTs: ck.now() }).then(() => order.push(K));
    s.release('u1', 'ok', { identity: 'hdr:block' }); // 释放 slot → 放行
    await pk;
    s.release('u1', 'ok', { identity: K }); // K 出来后释放，Z 才有 slot
    await pz;
    assert.deepEqual(order, [K, Z], 'K（回声提级为 normal）越过先入队的 batch Z');
  } finally { s.dispose(); }
});

test('回声提级 explicit 守卫：ext: 显式档超时后再入队不提级（§5.12 逃生门）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    const K = 'ext:kk', Z = 'hdr:zz';
    const blocker = tracked(s.acquire('u1', { identity: 'ext:block', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    const pB = tracked(s.acquire('u1', { identity: K, priority: 'batch', enqueueTs: ck.now() }));
    ck.advance(11_001);
    s.onTick();
    await assert.rejects(pB, (e) => e.code === 'QUEUE_TIMEOUT');
    const order = [];
    const pz = s.acquire('u1', { identity: Z, priority: 'batch', enqueueTs: ck.now() }).then(() => order.push(Z));
    const pk = s.acquire('u1', { identity: K, priority: 'batch', enqueueTs: ck.now() }).then(() => order.push(K));
    s.release('u1', 'ok', { identity: 'ext:block' });
    await pz;
    s.release('u1', 'ok', { identity: Z });
    await pk;
    assert.deepEqual(order, [Z, K], 'ext: 不提级 → 按 batch 到达序放行');
  } finally { s.dispose(); }
});

test('回声窗 60s 过期：超时记录过窗后同身份再入队不再提级（P1 决策窗口）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    const K = 'hdr:kk', Z = 'hdr:zz';
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:block', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    const pB = tracked(s.acquire('u1', { identity: K, priority: 'batch', enqueueTs: ck.now() }));
    const t0 = 1_000_000;
    ck.advance(11_001);
    s.onTick();
    await assert.rejects(pB, (e) => e.code === 'QUEUE_TIMEOUT');
    // 回声过期点 = 超时时刻(1_011_001) + 60_000 = 1_071_001；推到过窗之后
    ck.advance(1_071_001 - 1_011_001);
    const order = [];
    const pz = s.acquire('u1', { identity: Z, priority: 'batch', enqueueTs: ck.now() }).then(() => order.push(Z));
    const pk = s.acquire('u1', { identity: K, priority: 'batch', enqueueTs: ck.now() }).then(() => order.push(K));
    s.release('u1', 'ok', { identity: 'hdr:block' });
    await pz;
    s.release('u1', 'ok', { identity: Z });
    await pk;
    assert.deepEqual(order, [Z, K], '回声过期 → K 保持 batch，按到达序放行');
    void t0;
  } finally { s.dispose(); }
});

// ---------- 7-8 fixed 态 watchdog 豁免（P1 现状 = 对照模式，行为逐位不变） ----------

test('fixed 态豁免恰一次 +1000ms：队首+满载在 deadline 豁免一次，再越 +1000 才 QUEUE_TIMEOUT', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 }); // 缺省 fixed
  try {
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    const pB = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    const flag = settledFlag(pB);
    ck.advance(10_001); // 越过 deadline(10000) → 豁免一次（deadline → 11000）
    s.onTick();
    assert.equal(flag.settled, false, '豁免窗内不杀');
    ck.advance(499); // 10500 < 11000
    s.onTick();
    assert.equal(flag.settled === false, true, '豁免量恰为 +1000（不是更多）');
    ck.advance(501); // 11001
    s.onTick();
    await flush();
    assert.equal(flag.settled, true, '豁免只此一次，不再续');
    await assert.rejects(pB, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 11_001);
  } finally { s.dispose(); }
});

test('fixed 态：非队首不豁免——同 subqueue 第二件在 deadline 即杀（豁免只给队首）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    await warmServiceMs(s, ck, 0); // E=0：两件 deadline 同为到达+10000
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    const pB1 = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    const pB2 = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    ck.advance(10_001);
    s.onTick();
    await assert.rejects(pB2, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 10_001, '非队首不豁免，即杀');
    const flag = settledFlag(pB1);
    ck.advance(499); // 10500
    s.onTick();
    assert.equal(flag.settled === false, true, '队首已豁免（+1000）仍活');
    ck.advance(501); // 11001
    s.onTick();
    await assert.rejects(pB1, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 11_001);
  } finally { s.dispose(); }
});

// ---------- 9-12 Unit.computeDeadline / meanServiceMs 边界（§5.2） ----------

function mkUnit(mode = 'enforce', concurrency = 2) {
  return new Unit('u1', mode, concurrency, 1, Math.max(2, concurrency * 2), {
    rpm: null, rpmBurst: null,
    circuit: { windowMs: 60_000, failRatio: 0.5, openMs: 30_000 },
    aimd: QUIET_AIMD,
  }, { onBucketAvailable() {}, now: () => 0 });
}

test('Unit.computeDeadline：空队 est=0 → deadline = arrivedAt + admissionTimeoutMs', () => {
  const u = mkUnit();
  const d = u.computeDeadline({ arrivedAt: 1000 }, 10_000, 30_000);
  assert.equal(d, 11_000);
});

test('Unit.computeDeadline：est = (queueLen/sem)×E——4 排队 / sem 2 / E 100 → +200', () => {
  const u = mkUnit('enforce', 2);
  for (let i = 0; i < 4; i++) {
    u.pushItem({ identity: `hdr:k${i}`, prio: 'normal', arrivedAt: 0, deadline: 0, deadlineWaived: false, agingDone: false, result: undefined, resolveGate: () => {}, rejectGate: () => {} });
  }
  u.serviceMs.push(100);
  assert.equal(u.queueLen(), 4);
  assert.equal(u.computeDeadline({ arrivedAt: 1000 }, 10_000, 30_000), 11_200);
});

test('Unit.meanServiceMs：空窗 → 冷启动 30s（P1 决策）；有样本 → 窗口均值；shadow 态 semLimit=∞ → est=0', () => {
  const u = mkUnit();
  assert.equal(u.meanServiceMs(30_000), 30_000);
  u.serviceMs.push(100, 200);
  assert.equal(u.meanServiceMs(30_000), 150);
  const sh = mkUnit('shadow');
  assert.equal(sh.semLimit(), Infinity);
  assert.equal(sh.computeDeadline({ arrivedAt: 0 }, 10_000, 30_000), 10_000, 'shadow est=0（纯代理）');
});

test('Unit.computeDeadline 不做 T1 封顶：深队可越过 admissionTimeoutMs（T1 硬顶 = deadlineMs，watchdog 兜底）', () => {
  const u = mkUnit('enforce', 1);
  for (let i = 0; i < 2; i++) {
    u.pushItem({ identity: `hdr:k${i}`, prio: 'normal', arrivedAt: 0, deadline: 0, deadlineWaived: false, agingDone: false, result: undefined, resolveGate: () => {}, rejectGate: () => {} });
  }
  u.serviceMs.push(30_000);
  // 1000 + 10000 + (2/1)×30000 = 71000 ≫ arrivedAt+admission(11000)：
  // est 项无封顶（P1 现状），最坏墙钟由 watchdog 的 arrivedAt+deadlineMs 兜底
  //（normalizeConfig 机检 deadlineMs ≥ admissionTimeoutMs，§5.2 准入硬顶注）。
  assert.equal(u.computeDeadline({ arrivedAt: 1000 }, 10_000, 30_000), 71_000);
});

// ---------- 13-17 adaptive 精细豁免（§5.2 + p2b-notes §4，legacy _waiveExtensionMs） ----------

test('waiveExtensionMs 纯函数：waves 折算、在途剩余项、1000ms 下限', () => {
  // waves = ceil((ahead+busy+1)/sem) = ceil(2/1) = 2 → (2−1)×E + max(0, E−elapsed)
  assert.equal(waiveExtensionMs({ eServiceMs: 5000, elapsedMs: 10001, ahead: 0, busy: 1, sem: 1 }), 5000);
  // elapsed < E：剩余项补 E−elapsed
  assert.equal(waiveExtensionMs({ eServiceMs: 5000, elapsedMs: 1000, ahead: 0, busy: 1, sem: 1 }), 9000);
  // ahead=2, busy=2, sem=2 → waves=3 → 2×E
  assert.equal(waiveExtensionMs({ eServiceMs: 5000, elapsedMs: 10001, ahead: 2, busy: 2, sem: 2 }), 10000);
  // 估计趋 0 → 1000ms 保底（不得立即再杀）
  assert.equal(waiveExtensionMs({ eServiceMs: 100, elapsedMs: 100000, ahead: 0, busy: 1, sem: 1 }), 1000);
  assert.equal(waiveExtensionMs({ eServiceMs: 0, elapsedMs: 0, ahead: 0, busy: 4, sem: 4 }), 1000);
});

test('adaptive 精细豁免：E=50s 注入后豁免 = (waves−1)×E + (E−elapsed) = 89999，且恰一次（T1 内）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, deadlineMs: 300_000, queueDeadlineMode: 'adaptive' });
  try {
    await warmServiceMs(s, ck, 50_000); // E = 50000
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    await blocker; // dispatched @1000000, busy=1
    const pB = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    // deadline = 1010000；@1010001 豁免：elapsed=10001 → ext = 50000 + 39999 = 89999 → 1149999
    ck.advance(10_001);
    s.onTick();
    const flag = settledFlag(pB);
    ck.advance(89_998); // 1149999：恰在新 deadline 上（now > deadline 为 false）
    s.onTick();
    assert.equal(flag.settled === false, true, '精细豁免精确到 89999（多一 ms 都不豁免）');
    ck.advance(2); // 1150001
    s.onTick();
    await assert.rejects(pB, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 100_001, '恰一次豁免（总等 = 10000+89999+1）');
  } finally { s.dispose(); }
});

test('adaptive 在途剩余随已耗变化：同参数下 A 已耗 22s → 豁免 77999（对照 10001 时 89999）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, deadlineMs: 300_000, queueDeadlineMode: 'adaptive' });
  try {
    await warmServiceMs(s, ck, 50_000);
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    await blocker; // dispatched @1000000
    ck.advance(12_000); // B 迟到 12s：A 已耗更久
    const pB = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    // deadline = 1072000；@1072001 豁免：elapsed = 22001 → ext = 50000 + 27999 = 77999
    ck.advance(10_001);
    s.onTick();
    const flag = settledFlag(pB);
    ck.advance(77_998); // 1149999：恰在新 deadline 上
    s.onTick();
    assert.equal(flag.settled === false, true, '豁免量随在途已耗收缩（77999，非 89999）');
    ck.advance(2); // 1150001
    s.onTick();
    await assert.rejects(pB, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 88_001, 'B 迟到 12s → 总等 22000+77999+1');
  } finally { s.dispose(); }
});

test('adaptive 位置感知：high 件在前（ahead=1）→ waves=3 → 豁免 10000（对照无前置件 5000）', async () => {
  // 有 H 的调度器：N 豁免时 H（更高优先级、更晚 deadline）还活着 → ahead=1
  const ck1 = makeClock();
  const s1 = makeSched(ck1, { concurrency: 1, queueDeadlineMode: 'adaptive' });
  try {
    await warmServiceMs(s1, ck1, 5_000);
    const blocker = tracked(s1.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck1.now() }));
    await blocker; // @1005000
    ck1.advance(20_000); // 1025000
    const pN = tracked(s1.acquire('u1', { identity: 'hdr:n', priority: 'normal', enqueueTs: ck1.now() })); // deadline 1035000
    ck1.advance(6_000); // 1031000
    const pH = tracked(s1.acquire('u1', { identity: 'hdr:h', priority: 'high', enqueueTs: ck1.now() })); // est(1/1)×5000 → deadline 1046000
    ck1.advance(4_001); // 1035001：N 豁免 → ahead=1（H 活着）→ waves=ceil(3/1)=3 → ext=10000 → 1045000
    s1.onTick();
    const flag = settledFlag(pN);
    ck1.advance(9_998); // 1044999：新 deadline 前
    s1.onTick();
    assert.equal(flag.settled === false, true, '位置感知豁免 10000 生效');
    ck1.advance(2); // 1045001
    s1.onTick();
    await assert.rejects(pN, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 20_001, 'N 总等 20001（10000+10000+1）');
  } finally { s1.dispose(); }

  // 对照：同参数但无 H → ahead=0 → waves=2 → ext=5000
  const ck2 = makeClock();
  const s2 = makeSched(ck2, { concurrency: 1, queueDeadlineMode: 'adaptive' });
  try {
    await warmServiceMs(s2, ck2, 5_000);
    const blocker = tracked(s2.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck2.now() }));
    await blocker;
    ck2.advance(20_000);
    const pN = tracked(s2.acquire('u1', { identity: 'hdr:n', priority: 'normal', enqueueTs: ck2.now() })); // deadline 1035000
    ck2.advance(10_001); // 1035001：豁免 5000 → 1040000
    s2.onTick();
    const flag = settledFlag(pN);
    ck2.advance(4_998); // 1039999
    s2.onTick();
    assert.equal(flag.settled === false, true);
    ck2.advance(2); // 1040001
    s2.onTick();
    await assert.rejects(pN, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 15_001, '无前置件：总等 15001');
  } finally { s2.dispose(); }
});

test('adaptive T1 封顶：豁免被 min(·, arrivedAt+deadlineMs) 截断，真死由 ADMISSION_TIMEOUT 杀得出', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, admissionTimeoutMs: 10_000, deadlineMs: 20_000, queueDeadlineMode: 'adaptive' });
  try {
    await warmServiceMs(s, ck, 50_000);
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    await blocker; // @1000000；hardDeadline = 1020000
    const pB = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() })); // deadline 1010000
    ck.advance(10_001); // 1010001：豁免 ext=89999 → 被 T1 截断为 1020000
    s.onTick();
    const flag = settledFlag(pB);
    ck.advance(4_999); // 1015000：已越过原 deadline 5000、越过 fixed +1000 —— 仍活（封顶截断生效）
    s.onTick();
    assert.equal(flag.settled === false, true, 'T1 内伸展生效');
    ck.advance(5_001); // 1020001：越过 hardDeadline
    s.onTick();
    await assert.rejects(pB, (e) => e.code === 'ADMISSION_TIMEOUT' && e.context.waitedMs === 20_001, '真死 = ADMISSION_TIMEOUT（非 QUEUE_TIMEOUT）');
  } finally { s.dispose(); }
});

// ---------- 18-21 registerAdminAppliers（§29.4-16 / §30-P2） ----------

test('queueDeadlineMode 热切即时生效：fixed 运行中切 adaptive，豁免窗改精细估计；已豁免不回溯', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 }); // 缺省 fixed
  try {
    const appliers = new Map();
    s.registerAdminAppliers(appliers);
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    const pB = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() })); // deadline 1010000
    ck.advance(9_000); // 1009000：deadline 未到，中途热切
    appliers.get('queueDeadlineMode')('adaptive');
    assert.equal(s.adminConfigSnapshot().queueDeadlineMode, 'adaptive');
    ck.advance(1_001); // 1010001：adaptive 豁免（E=冷启动 30000，elapsed=10001）→ ext=49999 → 1059999
    s.onTick();
    const flag = settledFlag(pB);
    ck.advance(1_500); // 1011501：fixed 的 +1000 窗（1011000）已过——仍活 = 热切生效
    s.onTick();
    assert.equal(flag.settled === false, true, '热切后按 adaptive 精细豁免（非 +1000）');
    ck.advance(48_500); // 1060001：已豁免件不回溯、不二次豁免
    s.onTick();
    await assert.rejects(pB, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 60_001);
  } finally { s.dispose(); }
});

test('rpm 热切直达各桶（rate=rpm/60/1000 与构造期同式——v0.20.1 BUG-1 量纲修复）；per-upstream 显式覆盖的 upstream 不被全局值冲掉', async () => {
  const ck = makeClock();
  const s = makeSched(ck, {
    concurrency: 2,
    upstreams: ['u1', 'u2'],
    rpm: 240,
    perUpstreamRpm: { u2: { rpm: 60, rpmBurst: 2 } }, // §14 显式覆盖
  });
  try {
    const appliers = new Map();
    s.registerAdminAppliers(appliers);
    // v0.20.1 BUG-1：桶量纲 tokensPerMs = rpm/60/1000（此前 /60 把「每秒请求数」当
    // tokensPerMs 喂入，等效 RPM×1000、桶形同虚设——2026-11-01 核验补丁级实证）。
    assert.equal(s.statsSnapshot().upstreams.u1.bucket.rate, 0.004, '构造期 240/60/1000');
    assert.equal(s.statsSnapshot().upstreams.u2.bucket.rate, 0.001, '覆盖期 60/60/1000');
    appliers.get('rpm')(600);
    assert.equal(s.statsSnapshot().upstreams.u1.bucket.rate, 0.01, '全局热调 600/60/1000');
    assert.equal(s.statsSnapshot().upstreams.u2.bucket.rate, 0.001, '覆盖 upstream 保持（§14 语义）');
    // 面板现值读回：adminConfigSnapshot().rpm = rate×60000 逆换算
    assert.equal(s.adminConfigSnapshot().rpm, 600, '热调现值读回 = 600 RPM');
  } finally { s.dispose(); }
});

test('热切非法值逐条 throw（rpm 非正数/非数值、queueDeadlineMode 越界枚举、reserveSlotForHigh 非布尔）', () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, rpm: 240 });
  try {
    const appliers = new Map();
    s.registerAdminAppliers(appliers);
    assert.equal(s.adminConfigSnapshot().queueDeadlineMode, 'fixed', 'throw 后开关不被误改');
    assert.throws(() => appliers.get('rpm')(0), /positive/);
    assert.throws(() => appliers.get('rpm')(-1), /positive/);
    assert.throws(() => appliers.get('rpm')('600'), /positive/);
    assert.throws(() => appliers.get('rpm')(Number.NaN), /positive/);
    assert.throws(() => appliers.get('queueDeadlineMode')('bogus'), /fixed/);
    assert.throws(() => appliers.get('queueDeadlineMode')(null), /fixed/);
    assert.throws(() => appliers.get('reserveSlotForHigh')('yes'), /boolean/);
    assert.throws(() => appliers.get('reserveSlotForHigh')(1), /boolean/);
    assert.equal(s.adminConfigSnapshot().queueDeadlineMode, 'fixed');
    assert.equal(s.adminConfigSnapshot().reserveSlotForHigh, false);
    assert.equal(s.statsSnapshot().upstreams.u1.bucket.rate, 0.004, '非法 rpm 不动桶（v0.20.1 BUG-1 量纲 240/60/1000）');
  } finally { s.dispose(); }
});

test('缺省构造：adminConfigSnapshot = {fixed,false,0.9,rpm:null}，statsSnapshot 顶层 identityDispatch 常驻空表', () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    // §19（v0.9.0）：queueFullRatio 第三键进快照（缺省 0.9 = park 水位门缺省值）。
    // v0.14.0：rpm 现值键（缺省无桶 → null；面板调参读面）。
    // v0.18.0：+ concurrency（null=未热切）/ aimdMin/aimdMax（首个未覆盖 upstream 的热界）
    assert.deepEqual(s.adminConfigSnapshot(), { queueDeadlineMode: 'fixed', reserveSlotForHigh: false, queueFullRatio: 0.9, rpm: null, concurrency: null, aimdMin: 1, aimdMax: 2 });
    const snap = s.statsSnapshot();
    assert.ok(snap.identityDispatch, 'identityDispatch 常驻（可选字段，空表形态）');
    assert.equal(snap.identityDispatch.total, 0);
    assert.equal(snap.identityDispatch.truncated, 0);
    assert.deepEqual(snap.identityDispatch.entries, {});
  } finally { s.dispose(); }
});

test('v0.14.0 adminConfigSnapshot.rpm 现值：有桶 = 配置 rpm；热调后 = 新值；per-upstream 覆盖全表 = null', () => {
  const ck = makeClock();
  // 构造即带 rpm（桶 rate = rpm/60，snapshot×60 还原）
  const s = makeSched(ck, { concurrency: 1, rpm: 120 });
  try {
    assert.equal(s.adminConfigSnapshot().rpm, 120);
    // 全局热调 240 → 现值跟手
    const map = new Map();
    s.registerAdminAppliers(map);
    map.get('rpm')(240);
    assert.equal(s.adminConfigSnapshot().rpm, 240);
  } finally { s.dispose(); }
  // per-upstream 显式覆盖（§14）：覆盖过的 upstream 桶不被全局 rpm 冲；全表覆盖 → 无全局桶可读
  const s2 = makeSched(ck, { concurrency: 1, rpm: 120, perUpstreamRpm: { u1: { rpm: 30, rpmBurst: null } } });
  try {
    assert.equal(s2.adminConfigSnapshot().rpm, null);
  } finally { s2.dispose(); }
});

// ---------- v0.18.0 concurrency 热切（admin 第五键；filler 钉核 / guardian 改界） ----------

test('v0.18.0 concurrency 热切（filler）：forceC 即时钉核（上调满填/收缩跟手），快照 concurrency/aimd 界透出', () => {
  const ck = makeClock();
  // concurrency=2 + filler：maxC 缺省 = max(2, 2×2) = 4，filler 初始钉 4
  const s = makeSched(ck, { concurrency: 2, policy: 'filler' });
  try {
    assert.equal(s.statsSnapshot().upstreams.u1.sem, 4, 'filler 初始钉 maxC');
    const map = new Map();
    s.registerAdminAppliers(map);
    assert.equal(s.adminConfigSnapshot().concurrency, null, '未热切 = null（面板回配置文件值）');
    map.get('concurrency')(8);
    assert.equal(s.statsSnapshot().upstreams.u1.sem, 8, '上调即时满填（不等 success-streak 爬格）');
    assert.equal(s.adminConfigSnapshot().concurrency, 8, '热切现值跟手');
    assert.equal(s.adminConfigSnapshot().aimdMax, 8, '热界跟手');
    map.get('concurrency')(2);
    assert.equal(s.statsSnapshot().upstreams.u1.sem, 2, '收缩立即生效（在途不中断，只停新放行）');
    assert.equal(s.adminConfigSnapshot().aimdMax, 2, '收缩后热界跟手');
  } finally { s.dispose(); }
});

test('v0.18.0 concurrency 热切（guardian）：只改 AIMD 界，current 留给探测通道；非法值拒绝不误记', () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2 }); // 缺省 guardian
  try {
    const map = new Map();
    s.registerAdminAppliers(map);
    map.get('concurrency')(8);
    assert.equal(s.adminConfigSnapshot().aimdMax, 8, '界已抬');
    assert.equal(s.statsSnapshot().upstreams.u1.sem, 2, 'guardian 不钉核：current 留在初始值（AIMD 探测语义保持）');
    assert.throws(() => map.get('concurrency')(0), /concurrency must be/);
    assert.throws(() => map.get('concurrency')(-3), /concurrency must be/);
    assert.throws(() => map.get('concurrency')(Number.NaN), /concurrency must be/);
    assert.equal(s.adminConfigSnapshot().concurrency, 8, 'throw 后热切值保持合法调用值（不被误改）');
  } finally { s.dispose(); }
});

test('v0.18.0 concurrency 热切：per-upstream baseConcurrency 覆盖者跳过（§14 覆盖语义与 rpm 同款）', () => {
  const ck = makeClock();
  // u2 显式 baseConcurrency=3：其 maxC 按自身 c0 缺省派生 = max(2, 2×3) = 6，filler 初始钉 6
  const s = makeSched(ck, { upstreams: ['u1', 'u2'], concurrency: 2, policy: 'filler', perUpstreamConcurrency: { u2: 3 } });
  try {
    const map = new Map();
    s.registerAdminAppliers(map);
    map.get('concurrency')(8);
    assert.equal(s.statsSnapshot().upstreams.u1.sem, 8, '未覆盖 upstream 跟手');
    assert.equal(s.statsSnapshot().upstreams.u2.sem, 6, '显式覆盖者保持自身容量意图（不被全局值冲掉）');
  } finally { s.dispose(); }
});

// ---------- 22-26 reserveSlotForHigh（§18） ----------

test('reserveSlotForHigh：只剩最后一档空位且 high 在等时，拦下 starve 强推的 batch、改放 high 队首', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2, reserveSlotForHigh: true });
  try {
    await armStarve(s, ck); // dispatchesSinceBatch = 8
    const order = [];
    const f1 = await s.acquire('u1', { identity: 'hdr:f1', priority: 'normal', enqueueTs: ck.now() });
    order.push('f1'); void f1;
    await s.acquire('u1', { identity: 'hdr:f2', priority: 'normal', enqueueTs: ck.now() });
    order.push('f2'); // busy=2 满载
    const pB = tracked(s.acquire('u1', { identity: 'hdr:bt', priority: 'batch', enqueueTs: ck.now() }));
    const pH = tracked(s.acquire('u1', { identity: 'hdr:hh', priority: 'high', enqueueTs: ck.now() }).then(() => order.push('H')));
    s.release('u1', 'ok', { identity: 'hdr:f1' }); // 腾出最后一档 → starve 强推 B → 扣留 → 放 H
    await pH;
    assert.deepEqual(order, ['f1', 'f2', 'H'], '扣留生效：H 先于 B 放行');
    const flag = settledFlag(pB);
    ck.advance(1);
    s.onTick();
    assert.equal(flag.settled === false, true, 'B 仍在排队（不丢不饿死）');
    s.release('u1', 'ok', { identity: 'hdr:f2' }); // 下一轮 pump：B 正常放行
    await pB;
    order.push('B');
    assert.deepEqual(order, ['f1', 'f2', 'H', 'B']);
  } finally { s.dispose(); }
});

test('reserveSlotForHigh：high 队列空时不扣留（§18「high 队列非空时」字面语义），batch 强推直达', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2, reserveSlotForHigh: true });
  try {
    await armStarve(s, ck);
    const order = [];
    await s.acquire('u1', { identity: 'hdr:f1', priority: 'normal', enqueueTs: ck.now() });
    order.push('f1');
    await s.acquire('u1', { identity: 'hdr:f2', priority: 'normal', enqueueTs: ck.now() });
    order.push('f2');
    const pB = tracked(s.acquire('u1', { identity: 'hdr:bt', priority: 'batch', enqueueTs: ck.now() }).then(() => order.push('B')));
    s.release('u1', 'ok', { identity: 'hdr:f1' });
    await pB;
    assert.deepEqual(order, ['f1', 'f2', 'B'], '无 high 在等 → 不扣留，强推直达');
  } finally { s.dispose(); }
});

test('reserveSlotForHigh：空位充足（busy < sem−1）不拦截——只扣最后一档，批量吞吐不受影响', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 3, reserveSlotForHigh: true });
  try {
    await armStarve(s, ck); // dispatchesSinceBatch = 8
    // 用 semCap（§29.4-15）临时封 0 造「B/H 已排队而 slot 空闲」的泵前态，
    // 解除后由第三个请求触发 pump：busy(0) < sem−1(2) → 扣留判定不触发。
    s.setSemCap('u1', () => 0);
    const pB = tracked(s.acquire('u1', { identity: 'hdr:bt', priority: 'batch', enqueueTs: ck.now() }));
    const pH = tracked(s.acquire('u1', { identity: 'hdr:hh', priority: 'high', enqueueTs: ck.now() }));
    const flagB = settledFlag(pB);
    s.setSemCap('u1', null); // 恢复有效上限 3
    const order = [];
    const pP = s.acquire('u1', { identity: 'hdr:probe', priority: 'normal', enqueueTs: ck.now() }).then(() => order.push('P'));
    await pP;
    assert.deepEqual(order, ['P']);
    await flush();
    assert.equal(flagB.settled, true, '空位充足 → batch 强推不被拦（先于 high 直达）');
    // 剩余两档：H（高优先）随后放行
    const order2 = [];
    s.release('u1', 'ok', { identity: 'hdr:probe' });
    await pH.then(() => order2.push('H'));
    await pB.then(() => order2.push('B'));
    assert.deepEqual(order2, ['H', 'B'], '下一轮 pump 恢复严格优先级');
  } finally { s.dispose(); }
});

test('reserveSlotForHigh 缺省 false：同场景 batch 强推直达（缺省行为零变化）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2 }); // 不传 reserveSlotForHigh
  try {
    await armStarve(s, ck);
    const order = [];
    await s.acquire('u1', { identity: 'hdr:f1', priority: 'normal', enqueueTs: ck.now() });
    order.push('f1');
    await s.acquire('u1', { identity: 'hdr:f2', priority: 'normal', enqueueTs: ck.now() });
    order.push('f2');
    const pB = tracked(s.acquire('u1', { identity: 'hdr:bt', priority: 'batch', enqueueTs: ck.now() }).then(() => order.push('B')));
    const pH = tracked(s.acquire('u1', { identity: 'hdr:hh', priority: 'high', enqueueTs: ck.now() }).then(() => order.push('H')));
    s.release('u1', 'ok', { identity: 'hdr:f1' });
    await pB;
    assert.deepEqual(order, ['f1', 'f2', 'B'], '缺省关：starve 强推不被扣留（P1 行为不变）');
    s.release('u1', 'ok', { identity: 'hdr:f2' });
    await pH;
    assert.deepEqual(order, ['f1', 'f2', 'B', 'H']);
  } finally { s.dispose(); }
});

test('reserveSlotForHigh：shadow 态不生效（纯代理直通，§18/A2）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, mode: 'shadow', reserveSlotForHigh: true });
  try {
    await armStarve(s, ck);
    // shadow：sem=∞，全部空载直通——预留位即使开着也不改变直通语义
    await s.acquire('u1', { identity: 'hdr:bt', priority: 'batch', enqueueTs: ck.now() });
    await s.acquire('u1', { identity: 'hdr:hh', priority: 'high', enqueueTs: ck.now() });
    const snap = s.statsSnapshot();
    assert.equal(snap.upstreams.u1.stats.admitted, 10, '8 预置 + 2 直通全部放行，无扣留');
  } finally { s.dispose(); }
});

// ---------- 27-29 identityDispatchSnapshot（§30-P2/E5） ----------

test('identityDispatchSnapshot：键 = prio|mode|identityKey，queued 瞬时 + dispatched 累计', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    // 两笔 hdr:normal + 一笔 ext:high 放行；再排队一笔 pfx:batch
    for (let i = 0; i < 2; i++) {
      await s.acquire('u1', { identity: 'hdr:xx', priority: 'normal', enqueueTs: ck.now() });
      s.release('u1', 'ok', { identity: 'hdr:xx' });
    }
    await s.acquire('u1', { identity: 'ext:ey', priority: 'high', enqueueTs: ck.now() });
    s.release('u1', 'ok', { identity: 'ext:ey' });
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:block', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    const pQ = tracked(s.acquire('u1', { identity: 'pfx:qq', priority: 'batch', enqueueTs: ck.now() }));
    const snap = s.identityDispatchSnapshot();
    assert.deepEqual(Object.keys(snap).sort(), ['entries', 'total', 'truncated']);
    assert.deepEqual(
      snap.entries['normal|hdr|hdr:xx'],
      { queued: 0, dispatched: 2 },
      'mode 由键前缀恢复（hdr），放行计数累计',
    );
    assert.deepEqual(snap.entries['high|ext|ext:ey'], { queued: 0, dispatched: 1 });
    assert.deepEqual(snap.entries['normal|hdr|hdr:block'], { queued: 0, dispatched: 1 }, '在途占位件也在放行计数内');
    assert.deepEqual(snap.entries['batch|pfx|pfx:qq'], { queued: 1, dispatched: 0 }, '排队件计入 queued');
    assert.equal(snap.total, 4);
    assert.equal(snap.truncated, 0);
    // statsSnapshot 同源
    assert.deepEqual(s.statsSnapshot().identityDispatch, snap);
    void pQ;
  } finally { s.dispose(); }
});

test('identityDispatchSnapshot：1024 键上限——1100 个不同身份放行后 total=1024、truncated=76', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    for (let i = 0; i < 1100; i++) {
      const id = `hdr:i${i}`;
      await s.acquire('u1', { identity: id, priority: 'normal', enqueueTs: ck.now() });
      s.release('u1', 'ok', { identity: id });
    }
    const snap = s.identityDispatchSnapshot();
    assert.equal(snap.total, 1024, '收录封顶 1024');
    assert.equal(snap.truncated, 76, '超限键进 truncated（事件口径：每键恰 1 次放行）');
    assert.equal(Object.keys(snap.entries).length, 1024);
    assert.equal(snap.entries['normal|hdr|hdr:i0'].dispatched, 1, '先到键保留');
    // 已超限后再排队的新身份：queued 键也受同一上限（合并计入 truncated）
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:block', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    tracked(s.acquire('u1', { identity: 'hdr:late-identity', priority: 'normal', enqueueTs: ck.now() }));
    const snap2 = s.identityDispatchSnapshot();
    assert.equal(snap2.total, 1024, '排队键不再挤入新条目');
    assert.ok(snap2.truncated >= 76);
  } finally { s.dispose(); }
});

test('identityDispatchSnapshot：B 档 pfx 前缀类粒度——同类多请求聚到一个类键（§5.3）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    for (let i = 0; i < 3; i++) {
      await s.acquire('u1', { identity: 'pfx:clsOne', priority: 'normal', enqueueTs: ck.now() });
      s.release('u1', 'ok', { identity: 'pfx:clsOne' });
    }
    await s.acquire('u1', { identity: 'pfx:clsTwo', priority: 'normal', enqueueTs: ck.now() });
    s.release('u1', 'ok', { identity: 'pfx:clsTwo' });
    const snap = s.identityDispatchSnapshot();
    assert.deepEqual(snap.entries['normal|pfx|pfx:clsOne'], { queued: 0, dispatched: 3 }, '类键聚合');
    assert.deepEqual(snap.entries['normal|pfx|pfx:clsTwo'], { queued: 0, dispatched: 1 });
    assert.equal(snap.total, 2);
  } finally { s.dispose(); }
});

// ---------- 30-32 absorb429 归因三态 + clamp（§5.5） ----------
//
// 说明：scheduler 侧 absorb429 的「三态」= 归因后的三种去处——并发域吸收（absorb：
// sem 乘减）、速率域驻留（park：令牌桶窗口校准，Retry-After 边界前排不转发）、
// 保守透传（passthrough：无头未触底回并发域；非法窗口参数整体忽略）。
// §19 的网关侧 Retry-After 三态协调（吸收预算/水位判定/透传 Retry-After）在
// gateway 429 处理块（不在本批文件所有权内），此处锁定调度核侧语义。

test('absorb429 并发域吸收：短 Retry-After → sem 乘减 ×0.5；无头未触底保守回并发域；未知 upstream 不抛', () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 4 });
  try {
    assert.equal(s.statsSnapshot().upstreams.u1.aimd.current, 4);
    s.absorb429('u1', 500); // ≤1500ms → 并发域
    assert.equal(s.statsSnapshot().upstreams.u1.aimd.current, 2, '并发域：sem 4→2（AIMD current）');
    s.absorb429('u1', null, { bucketBottomed: false }); // 无头启发式：未触底 → 保守并发域
    assert.equal(s.statsSnapshot().upstreams.u1.aimd.current, 1, '再次乘减 2→1（minC 封底前）');
    assert.doesNotThrow(() => s.absorb429('ghost', 500), '未注册 upstream 静默忽略');
  } finally { s.dispose(); }
});

test('absorb429 速率域驻留（park）：Retry-After 窗边界前桶空不放行、边界后恢复放行；sem 不动', async () => {
  const ck = makeClock();
  // admission 120s：让驻留观察窗（30s/60s）远短于 deadline，排除 watchdog 干扰
  const s = makeSched(ck, { concurrency: 2, rpm: 240, admissionTimeoutMs: 120_000 }); // burst=2, rate=240/60/1000=0.004 tokens/ms（v0.20.1 BUG-1 量纲）
  try {
    // 占满桶（2 币）再放掉 slot，制造「桶空 + 空闲 slot」的可观察驻留
    const p1 = tracked(s.acquire('u1', { identity: 'hdr:x1', priority: 'normal', enqueueTs: ck.now() }));
    const p2 = tracked(s.acquire('u1', { identity: 'hdr:x2', priority: 'normal', enqueueTs: ck.now() }));
    await p1; await p2;
    assert.equal(s.statsSnapshot().upstreams.u1.bucket.tokens, 0, '两连发打空桶');
    s.release('u1', 'ok', { identity: 'hdr:x1' });
    s.release('u1', 'ok', { identity: 'hdr:x2' });
    s.absorb429('u1', 60_000); // 分钟级 Retry-After → 速率域：罚速率 + 窗口校准（epoch=now+60000）
    assert.equal(s.statsSnapshot().upstreams.u1.aimd.current, 2, '速率域不动 sem（§5.5 RPM 型 429 不减并发）');
    assert.equal(s.isBucketBottomed('u1'), true, '窗口校准后桶触底');
    const p3 = tracked(s.acquire('u1', { identity: 'hdr:x3', priority: 'normal', enqueueTs: ck.now() }));
    const flag = settledFlag(p3);
    ck.advance(30_000);
    s.onTick();
    assert.equal(flag.settled === false, true, '窗边界前：桶空驻留（排队不转发）');
    // 边界后恢复：罚后速率 = 0.004×0.5 = 0.002 tokens/ms（=2 币/秒）——推进到边界
    // 后 1000ms 惰性补币 2 币 → 饥饿恢复唤醒 pump（此前只 +1ms，靠的是 1000× 错
    // 量纲下 1ms 即补满 4 币——BUG-1 修复后需真实补币时长，v0.20.1 同步修正）。
    ck.advance(31_000); // 61000 > 60000：过边界 1s
    s.onTick();
    await p3;
    assert.ok(true, '边界后恢复放行');
  } finally { s.dispose(); }
});

test('absorb429 clamp：连续速率域罚被地板钳住（rate=rpm/60 ×0.5^k → floor 1/60000 tokens/ms）；无头触底 → 速率域', () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2, rpm: 240 });
  try {
    for (let i = 0; i < 30; i++) s.absorb429('u1', 60_000);
    const rate = s.statsSnapshot().upstreams.u1.bucket.rate;
    assert.equal(rate, (1 / 60) / 1000, '地板钳制：4×0.5^30 远小于 floor → 恒为 (1/60)/1000 tokens/ms');
    const semBefore = s.statsSnapshot().upstreams.u1.aimd.current;
    s.absorb429('u1', null, { bucketBottomed: true }); // 无头 + 触底 → 速率域（不动 sem）
    assert.equal(s.statsSnapshot().upstreams.u1.aimd.current, semBefore, '速率域不乘减 sem');
    assert.ok(s.statsSnapshot().upstreams.u1.aimd.attributions >= 31, '归因决策全量留痕');
  } finally { s.dispose(); }
});

// ---------- 33-35 §19 park 冷却门（notBefore）直接单测（v0.9.0 三态协调） ----------
//
// 语义锁定（p2b-notes §3 + rt3-notes §3）：门只推迟放行——不占资源、不队首悬挂
// 其它身份（子队列队首门，popDrr 跳过门内子队列）、同身份不乱序、starve 强推与
// dispatchesSinceBatch 采样不被门内件扰动、deadline/T1 watchdog 照常兜底真死。

test('notBefore 门：pump 跳过门内件、其它身份不被队首悬挂、门开按原序恢复（同身份 FCFS 不乱序）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:block', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    // 同身份两件带门：P1 先到但门更晚（+7000），P2 后到门更早（+5000）
    const pP1 = tracked(s.acquire('u1', { identity: 'hdr:park', priority: 'normal', enqueueTs: ck.now(), notBefore: ck.now() + 7000 }));
    const pP2 = tracked(s.acquire('u1', { identity: 'hdr:park', priority: 'normal', enqueueTs: ck.now(), notBefore: ck.now() + 5000 }));
    const flag1 = settledFlag(pP1);
    const flag2 = settledFlag(pP2);
    // 还掉 blocker（busy 0 < 1 有空位）：门内件仍不放行、不占资源
    s.release('u1', 'ok', { identity: 'hdr:block' });
    await flush();
    assert.equal(flag1.settled, false, '门内件不放行（P1）');
    assert.equal(flag2.settled, false, '门内件不放行（P2）');
    // 其它身份不被队首悬挂：N 正常放行
    const order = [];
    await s.acquire('u1', { identity: 'hdr:next', priority: 'normal', enqueueTs: ck.now() }).then(() => order.push('N'));
    s.release('u1', 'ok', { identity: 'hdr:next' });
    ck.advance(5001); // P2 门开（+5000），但队首 P1（+7000）仍门内
    s.onTick();
    await flush();
    assert.equal(flag2.settled, false, '队首门语义：P2 不越过门内的 P1（同身份 FCFS 原序）');
    ck.advance(2000); // P1 门开（+7000）
    s.onTick();
    await pP1;
    order.push('P1');
    s.release('u1', 'ok', { identity: 'hdr:park' });
    await pP2;
    order.push('P2');
    assert.deepEqual(order, ['N', 'P1', 'P2'], '门开按原序恢复（P1→P2），其它身份先放行');
  } finally { s.dispose(); }
});

test('notBefore 门：parked batch 不吃 starve 强推、不挡其它身份，门开后强推兑现', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    await armStarve(s, ck); // dispatchesSinceBatch = 8 = starveN（强推已武装）
    const pB = tracked(s.acquire('u1', { identity: 'hdr:bt', priority: 'batch', enqueueTs: ck.now(), notBefore: ck.now() + 5000 }));
    await flush();
    assert.equal(settledFlag(pB).settled, false, '门内 batch 不放行');
    assert.equal(s.identityDispatchSnapshot().entries['batch|hdr|hdr:bt']?.queued, 1, '门内件在队');
    assert.equal(s.identityDispatchSnapshot().entries['batch|hdr|hdr:bt']?.dispatched, 0, 'starve 强推不被门内件消费（未被放行）');
    // 门内件不挡其它身份：normal N 正常放行（强推被跳过、计数未被清零）
    await s.acquire('u1', { identity: 'hdr:n1', priority: 'normal', enqueueTs: ck.now() });
    s.release('u1', 'ok', { identity: 'hdr:n1' });
    assert.equal(s.identityDispatchSnapshot().entries['normal|hdr|hdr:n1'].dispatched, 1, 'N 未被 parked batch 悬挂');
    ck.advance(5001); // 门开 → onTick 兜底唤醒 pump → starve 强推此刻兑现
    s.onTick();
    await pB;
    s.release('u1', 'ok', { identity: 'hdr:bt' });
    assert.equal(s.identityDispatchSnapshot().entries['batch|hdr|hdr:bt'].dispatched, 1, '门开后 batch 放行');
  } finally { s.dispose(); }
});

test('notBefore 门：deadline/T1 照常兜底——门未开仍被杀（QUEUE_TIMEOUT 豁免一次后杀 / T1 硬顶 ADMISSION_TIMEOUT）', async () => {
  // (a) deadline 到点：队首+满载豁免一次 +1000 后 QUEUE_TIMEOUT（门 60s 远未到）
  {
    const ck = makeClock();
    const s = makeSched(ck, { concurrency: 1, admissionTimeoutMs: 10_000, deadlineMs: 600_000 });
    try {
      const blocker = tracked(s.acquire('u1', { identity: 'hdr:block', priority: 'normal', enqueueTs: ck.now() }));
      await blocker;
      const pP = tracked(s.acquire('u1', { identity: 'hdr:p', priority: 'normal', enqueueTs: ck.now(), notBefore: ck.now() + 60_000 }));
      ck.advance(10_001);
      s.onTick();
      assert.equal(settledFlag(pP).settled, false, '豁免窗内不杀（门不改变豁免语义）');
      ck.advance(1_001);
      s.onTick();
      await assert.rejects(pP, (e) => e.code === 'QUEUE_TIMEOUT' && e.context.waitedMs === 11_002, '门未开（60s）仍被 deadline 杀');
    } finally { s.dispose(); }
  }
  // (b) T1 硬顶先于门到期：真死由 ADMISSION_TIMEOUT 收（门不豁免 T1）
  {
    const ck = makeClock();
    const s = makeSched(ck, { concurrency: 1, admissionTimeoutMs: 10_000, deadlineMs: 20_000 });
    try {
      const blocker = tracked(s.acquire('u1', { identity: 'hdr:block', priority: 'normal', enqueueTs: ck.now() }));
      await blocker;
      const pP = tracked(s.acquire('u1', { identity: 'hdr:p', priority: 'normal', enqueueTs: ck.now(), notBefore: ck.now() + 60_000 }));
      ck.advance(20_002);
      s.onTick();
      await assert.rejects(pP, (e) => e.code === 'ADMISSION_TIMEOUT' && e.context.waitedMs === 20_002, 'T1 硬顶先于门到期：真死照收');
    } finally { s.dispose(); }
  }
});

// ---------- 36-38 absorb429 三态裁决（§19/p2b-notes §3，v0.9.0 重写版） ----------

test('absorb429 三态①absorb：预算内（attemptsUsed<absorbMax）即吸收；hint 缺省兼容旧两参数调用；domain 随归因上交', () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 4 });
  try {
    const d1 = s.absorb429('u1', 500, { attemptsUsed: 0, absorbMax: 2 });
    assert.deepEqual(
      { action: d1.action, parkMs: d1.parkMs, surfaced: d1.surfacedRetryAfterMs, domain: d1.domain },
      { action: 'absorb', parkMs: null, surfaced: null, domain: 'concurrency' },
      '预算内 → absorb（500ms 头 ≤1500ms 阈 → 并发域归因）',
    );
    const d2 = s.absorb429('u1', 60_000); // 缺省 hint：attemptsUsed=0 < ∞ → 吸收（tests 30-32 旧调用形态兼容）
    assert.equal(d2.action, 'absorb');
    assert.equal(d2.domain, 'rate', '分钟级头 → 速率域归因（域随决策上交，gateway 事件消费）');
    const ghost = s.absorb429('ghost', 500);
    assert.equal(ghost.action, 'absorb', '未注册 upstream 沿用旧契约：静默忽略并回 absorb');
  } finally { s.dispose(); }
});

test('absorb429 三态②park：预算耗尽且水位 (queueLen+1)/queueMax<queueFullRatio → park，clamp [500,30000]；shadow 永不 park；水位门热切改判', () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, queueMax: 10 }); // 空队水位 = (0+1)/10 = 0.1
  try {
    const budget = { attemptsUsed: 2, absorbMax: 2 }; // 预算恰耗尽
    const dCeil = s.absorb429('u1', 60_000, budget);
    assert.equal(dCeil.action, 'park');
    assert.equal(dCeil.parkMs, 30_000, '超长头 clamp 上限 30s');
    assert.equal(dCeil.surfacedRetryAfterMs, 30_000, 'park 档 surfaced = parkMs');
    const dPass = s.absorb429('u1', 1000, budget);
    assert.deepEqual({ action: dPass.action, parkMs: dPass.parkMs }, { action: 'park', parkMs: 1000 }, '窗内头原样');
    const dFloor = s.absorb429('u1', 100, budget);
    assert.equal(dFloor.parkMs, 500, '过短头 clamp 地板 500ms');
    const dNone = s.absorb429('u1', null, budget);
    assert.equal(dNone.parkMs, 500, '无头取 500ms 地板（防热循环）');
    // 水位门热切：0.1 ≥ 0.05 → 改判 passthrough（同时锁定分母 = 本 scheduler 的 queueMax=10）
    const appliers = new Map();
    s.registerAdminAppliers(appliers);
    appliers.get('queueFullRatio')(0.05);
    const dHot = s.absorb429('u1', 1000, budget);
    assert.equal(dHot.action, 'passthrough', '热切后 0.1 ≥ 0.05 → 水位判满 → 透传');
    assert.throws(() => appliers.get('queueFullRatio')(1.5), /\(0,1\]/, '非法值逐条拒绝');
    assert.equal(s.adminConfigSnapshot().queueFullRatio, 0.05);
  } finally { s.dispose(); }

  // shadow（A2 纯代理）：预算耗尽直接透传、永不 park（两态行为与 v0.9.0 前一致）
  const ck2 = makeClock();
  const sh = makeSched(ck2, { concurrency: 1, mode: 'shadow' });
  try {
    const d = sh.absorb429('u1', 60_000, { attemptsUsed: 2, absorbMax: 2 });
    assert.equal(d.action, 'passthrough', 'shadow 队列无界、排队消化前提不成立 → 不 park（显式拍板，rt3-notes §2）');
  } finally { sh.dispose(); }
});

test('absorb429 三态③passthrough：surfaced = max(上游头, 熔断开闸剩余冷却)；两者皆缺 → null；三态计数快照在场', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 4, queueMax: 1 }); // 空队水位 (0+1)/1 = 1 ≥ 0.9 → 预算耗尽即透传
  try {
    // 熔断未开：surfaced = 上游头；两者皆缺 → null（不带头，与既有透传形态一致）
    const d1 = s.absorb429('u1', 2000, { attemptsUsed: 9, absorbMax: 2 });
    assert.equal(d1.action, 'passthrough');
    assert.equal(d1.surfacedRetryAfterMs, 2000, 'closed 态熔断剩余 0 → surfaced = 上游头');
    const d2 = s.absorb429('u1', null, { attemptsUsed: 9, absorbMax: 2 });
    assert.equal(d2.surfacedRetryAfterMs, null, '无头 + closed → null（不带响应头）');
    // 驱动熔断开闸（5 次 upstream-5xx 终态 ≥ minSamplesToOpen 5 → failRate 1.0 > 0.5）
    for (let i = 0; i < 5; i++) {
      const id = `hdr:f${i}`;
      await s.acquire('u1', { identity: id, priority: 'normal', enqueueTs: ck.now() });
      s.release('u1', 'upstream-5xx', { identity: id });
    }
    // 熔断窗走真实墙钟（假钟只喂调度面），开闸到断言间可滑过几 ms——容差带
    // 断言，不钉死 30_000 整（0.20.1 总校验回归时实锤的间歇 flake：29999≠30000）。
    const openRem = s.circuitRemainingMs('u1');
    assert.ok(openRem > 29_000 && openRem <= 30_000, `开闸剩余 ≈ openMs（实测 ${openRem}；closed/half-open 恒 0 的对照面）`);
    const d3 = s.absorb429('u1', null, { attemptsUsed: 9, absorbMax: 2 });
    assert.ok(
      d3.surfacedRetryAfterMs !== null && d3.surfacedRetryAfterMs > 29_000 && d3.surfacedRetryAfterMs <= 30_000,
      'surfaced ≈ 熔断剩余冷却（无头时由熔断窗供数，§19）',
    );
    assert.ok(d3.surfacedRetryAfterMs >= s.circuitRemainingMs('u1'));
    const d4 = s.absorb429('u1', 45_000, { attemptsUsed: 9, absorbMax: 2 });
    assert.equal(d4.surfacedRetryAfterMs, 45_000, 'max 语义：上游头更大时胜出');
    // 三态计数快照（本 test 内 absorb 0 / park 0 / passthrough 4）
    const st = s.statsSnapshot().upstreams.u1.stats;
    assert.deepEqual(
      { a: st.absorbed429, p: st.parked429, t: st.passthrough429 },
      { a: 0, p: 0, t: 4 },
      '三态计数：absorbed 只在 absorb、parked 只在 park、passthrough 只在 passthrough',
    );
  } finally { s.dispose(); }
});

// ---------- v0.16.0 Bug A：区间峰值采样（秒桶环形，消 1Hz 点采样混叠） ----------

test('v0.16.0 Bug A：区间峰值——队列深度/在途+等待 max-since-window，读取不消费，环形过期衰减', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    const X = 'hdr:xx';
    // 空载直通：push 瞬间 q=1（busy=0）→ 队列峰 1 / 压力峰 1；随后 pump 摘出（busy=1, q=0）
    await s.acquire('u1', { id: 'r1', identity: X, priority: 'normal', enqueueTs: ck.now() });
    // 第二/三请求排队：push 后 q=1 → q=2；busy 恒 1 → 压力峰 = 1+2 = 3
    tracked(s.acquire('u1', { id: 'r2', identity: X, priority: 'normal', enqueueTs: ck.now() }));
    tracked(s.acquire('u1', { id: 'r3', identity: X, priority: 'normal', enqueueTs: ck.now() }));
    await flush();
    let snap = s.statsSnapshot();
    assert.equal(snap.upstreams.u1.queues.normal, 2, '瞬时点采样 = 2（旧面板只看得到这个值）');
    assert.equal(snap.upstreams.u1.queuesPeak, 2, '区间峰值 = 真峰 2（1-3s 尖峰不混叠）');
    assert.equal(snap.upstreams.u1.pressurePeak, 3, '在途+等待区间峰值 = busy1+q2');
    // 读取不消费（多读者口径：/scheduler/stats、/health、memberRecords 互不偷峰值）
    snap = s.statsSnapshot();
    assert.equal(snap.upstreams.u1.queuesPeak, 2, '第二次读取峰值不衰减');
    assert.equal(snap.upstreams.u1.pressurePeak, 3);
    // 排空 + 时间推进跨出 3 桶环形 → 峰值回落（衰减靠环形过期，无重置动作）
    s.release('u1', 'ok', { id: 'r2', identity: X });
    s.release('u1', 'ok', { id: 'r3', identity: X });
    s.release('u1', 'ok', { id: 'r1', identity: X });
    ck.advance(3100);
    snap = s.statsSnapshot();
    assert.equal(snap.upstreams.u1.queuesPeak, 0, '>3s 旧桶过期 → 峰值归零');
    assert.equal(snap.upstreams.u1.pressurePeak, 0);
  } finally { s.dispose(); }
});

test('v0.16.0 Bug A：秒桶分桶——跨秒尖峰各桶独立记账，回看窗内 max 聚合', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, queueMax: 4 });
  try {
    const go = (id) => tracked(s.acquire('u1', { id, identity: id, priority: 'normal', enqueueTs: ck.now() }));
    // 秒 1：单请求排队（峰 1）后放行——实际上 acquire→pump 同步，直接断言最终聚合
    await go('hdr:a1').then(() => s.release('u1', 'ok', { id: 'hdr:a1', identity: 'hdr:a1' }));
    // 同秒第二波：b1 空载直通（busy 1），b2/b3 排队 → 同桶取 max：队列峰 2、压力峰 3
    const ps = [go('hdr:b1'), go('hdr:b2'), go('hdr:b3')];
    await flush();
    let snap = s.statsSnapshot();
    assert.equal(snap.upstreams.u1.queuesPeak, 2, '同秒多波取 max（b1 直通后 q 峰=2）');
    assert.equal(snap.upstreams.u1.pressurePeak, 3, 'busy1 + q2');
    // 跨 1 秒：旧桶仍新鲜（<3s）→ max 保留
    ck.advance(1000);
    snap = s.statsSnapshot();
    assert.equal(snap.upstreams.u1.queuesPeak, 2, '回看窗内旧桶仍计入');
    // 排空 + 推进 2s（旧桶 sec 差 = 3 → 过期边界）→ 归零
    for (const id of ['hdr:b1', 'hdr:b2', 'hdr:b3']) s.release('u1', 'ok', { id, identity: id });
    ck.advance(2000);
    snap = s.statsSnapshot();
    assert.equal(snap.upstreams.u1.queuesPeak, 0, 'sec 差 ≥3 → 桶过期');
  } finally { s.dispose(); }
});

// ---------- v0.16.0 Bug B：生成速率 EMA（output÷serviceMs，per-slot tok/s） ----------

test('v0.16.0 Bug B：生成速率 EMA——首样本直取、α=0.25 收敛、samples/at 透出', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2 });
  try {
    const X = 'hdr:xx';
    await s.acquire('u1', { id: 'r1', identity: X, priority: 'normal', enqueueTs: ck.now() });
    ck.advance(2000); // svcMs = 2000
    s.release('u1', 'ok', {
      id: 'r1', identity: X, usagePresent: true,
      usage: { input: 1000, output: 300, cacheRead: null, cacheWrite: null, total: 1300 },
    });
    let snap = s.statsSnapshot();
    assert.equal(snap.upstreams.u1.estOutputTokPerSecPerSlot, 150, '首样本直取：300tok/2000ms → 150 tok/s per slot');
    assert.equal(snap.upstreams.u1.estOutputTokSamples, 1);
    assert.equal(snap.upstreams.u1.estOutputTokSampledAt, ck.now());
    await s.acquire('u1', { id: 'r2', identity: X, priority: 'normal', enqueueTs: ck.now() });
    ck.advance(1000); // svcMs = 1000
    s.release('u1', 'ok', {
      id: 'r2', identity: X, usagePresent: true,
      usage: { input: 0, output: 600, cacheRead: null, cacheWrite: null, total: 600 },
    });
    snap = s.statsSnapshot();
    // r2 速率 600 tok/s；EMA = 0.25×600 + 0.75×150 = 262.5
    assert.ok(Math.abs(snap.upstreams.u1.estOutputTokPerSecPerSlot - 262.5) < 1e-9, 'α=0.25 指数平滑');
    assert.equal(snap.upstreams.u1.estOutputTokSamples, 2, '喂样计数累计');
  } finally { s.dispose(); }
});

test('v0.16.0 Bug B：EMA 喂样守卫——无 usage/usagePresent=false/output=0/svcMs=0 都不喂（字段缺席不污染）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2, upstreams: ['u1', 'u2'] });
  try {
    const X = 'hdr:xx';
    // ① usagePresent=false：不喂
    await s.acquire('u1', { id: 'r1', identity: X, priority: 'normal', enqueueTs: ck.now() });
    ck.advance(1000);
    s.release('u1', 'ok', { id: 'r1', identity: X });
    let snap = s.statsSnapshot();
    assert.equal('estOutputTokPerSecPerSlot' in snap.upstreams.u1, false, '无 usage → 字段缺席');
    // ② output=0：不喂（0 样本不污染 EMA）
    await s.acquire('u1', { id: 'r2', identity: X, priority: 'normal', enqueueTs: ck.now() });
    ck.advance(1000);
    s.release('u1', 'ok', {
      id: 'r2', identity: X, usagePresent: true,
      usage: { input: 500, output: 0, cacheRead: null, cacheWrite: null, total: 500 },
    });
    snap = s.statsSnapshot();
    assert.equal('estOutputTokPerSecPerSlot' in snap.upstreams.u1, false, 'output=0 → 不喂');
    // ③ svcMs=0（无任何 acquire 的 upstream：lastDispatchAt=null → base=null）：不喂
    s.release('u2', 'ok', {
      identity: X, usagePresent: true,
      usage: { input: 0, output: 300, cacheRead: null, cacheWrite: null, total: 300 },
    });
    snap = s.statsSnapshot();
    assert.equal('estOutputTokPerSecPerSlot' in snap.upstreams.u2, false, 'svcMs=0 → 不喂');
    // 对照：无 id 的 release 走 lastDispatchAt 兜底（v0.14.3 语义）→ svcMs>0 → 照喂
    await s.acquire('u1', { identity: X, priority: 'normal', enqueueTs: ck.now() });
    ck.advance(1000);
    s.release('u1', 'ok', {
      identity: X, usagePresent: true,
      usage: { input: 0, output: 300, cacheRead: null, cacheWrite: null, total: 300 },
    });
    snap = s.statsSnapshot();
    assert.ok(snap.upstreams.u1.estOutputTokPerSecPerSlot > 0, 'lastDispatchAt 兜底路径照喂（300tok/1000ms）');
    // 区间峰值字段恒挂（0 也是有效值）
    assert.equal(snap.upstreams.u2.queuesPeak, 0);
    assert.equal(snap.upstreams.u2.pressurePeak, 0);
  } finally { s.dispose(); }
});

// ---------- AG-1/AG-2 回归（全量审计 2026-11-07 调度内核批） ----------

test('AG-1 aging 提级先 removeItem 再改 prio：batch 件晋升后 item 只在单一队列、无幻影派发泄漏坑位', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    await s.acquire('u1', { identity: 'hdr:blocker', priority: 'normal', enqueueTs: ck.now() }); // 占住唯一 slot
    const pB1 = tracked(s.acquire('u1', { identity: 'pfx:b1', priority: 'batch', enqueueTs: ck.now() }));
    const pB2 = tracked(s.acquire('u1', { identity: 'pfx:b2', priority: 'batch', enqueueTs: ck.now() }));
    assert.equal(s.statsSnapshot().upstreams.u1.queues.batch, 2, '前置：两件 batch 在队');
    ck.advance(30_001); // > agingPromoteMs（30s）→ onTick 触发 aging 晋升
    s.onTick();
    let snap = s.statsSnapshot().upstreams.u1;
    assert.equal(snap.queues.batch, 0, 'batch 原件必须离队（修复前 removeItem 按新 prio 找 → 恒 miss → 原件残留）');
    assert.equal(snap.queues.normal, 2, 'normal 恰两份（修复前同一 QItem 双入队 → batch+normal 各一份）');
    // 依次放行：无幻影 → busy 逐次对账归零
    s.release('u1', 'ok', { identity: 'hdr:blocker' });
    await pB1;
    s.release('u1', 'ok', { identity: 'pfx:b1' });
    await pB2;
    s.release('u1', 'ok', { identity: 'pfx:b2' });
    snap = s.statsSnapshot().upstreams.u1;
    assert.equal(snap.busy, 0, '全部 release 后 busy 归零（修复前幻影派发 busy++ 无对应 release，坑位永漏）');
    assert.equal(snap.queues.normal + snap.queues.batch, 0, '队列清空（修复前残留幻影副本继续被 pump 弹出）');
    // 幻影坑位不阻塞新请求：第三个请求空载直通（修复前被幻影 busy 卡到 ADMISSION_TIMEOUT）
    const pC = s.acquire('u1', { identity: 'hdr:c', priority: 'normal', enqueueTs: ck.now() });
    const flag = settledFlag(pC);
    await flush();
    assert.equal(flag.settled, true, '新请求立即派发（修复前幻影坑位占满 sem 永久排队）');
    s.release('u1', 'ok', { identity: 'hdr:c' });
  } finally { s.dispose(); }
});

test('AG-2 half-open 探针吃 429（rate-limited release）必须结算探针位：后续请求可再获派发，不永久卡半开', async () => {
  // P3-13 后 Unit 的 CircuitBreaker 已接注入时钟：open→half-open 到期翻转随
  // 调度核假时钟（此前未接，本用例只能以真实短窗 openMs=50ms 绕开）。
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2 });
  try {
    // 5 连败 → open（最小样本 5）；每发空载直通（closed 态探针零消耗）
    for (let i = 0; i < 5; i++) {
      await s.acquire('u1', { identity: `hdr:f${i}`, priority: 'normal', enqueueTs: ck.now() });
      s.release('u1', 'upstream-5xx', { identity: `hdr:f${i}` });
    }
    ck.advance(30_000); // openMs 到期（假时钟）→ half-open 惰性翻转
    // 探针 1：half-open 唯一探针位放行
    await s.acquire('u1', { identity: 'hdr:p1', priority: 'normal', enqueueTs: ck.now() });
    s.release('u1', 'rate-limited', { identity: 'hdr:p1' }); // 探针在上游吃 429 → 网关 drop('rate-limited')
    // 探针位必须已归还：第二个请求立刻可再取探针派发（修复前 probeInFlight 恒 true → 该 upstream 调度全瘫至重启）
    const p2 = s.acquire('u1', { identity: 'hdr:p2', priority: 'normal', enqueueTs: ck.now() });
    const flag = settledFlag(p2);
    await flush();
    assert.equal(flag.settled, true, '429 探针结算后第二个请求可再获探针派发（修复前 probeInFlight 恒 true → 该 upstream 调度全瘫至重启）');
    s.release('u1', 'rate-limited', { identity: 'hdr:p2' });
  } finally { s.dispose(); }
});

// ---------- 37/38 P2-D（2026-11-08）：semCap 0→N 恢复唤醒 ----------

test('semCap 0→N 恢复唤醒：onTick 检测有效上限升高即 pump，多 key 全冷却恢复后队列存货被泵出（P2-D）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2 });
  try {
    // 模拟 §29.4-15 多 key 池：available=0 = 全部 key 冷却中（网关接线
    // setSemCap(alias, () => kp.activeCount()) 的读数；KeyPool 复活是惰性的，
    // 「读数升高」即容量恢复的唯一表现，无任何事件驱动 pump）。
    let available = 0;
    s.setSemCap('u1', () => available);
    // 存货两件：cap=0 → pump 的 while(busy<0) 不进循环，全部滞留队内
    const p1 = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    const p2 = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    const f1 = settledFlag(p1);
    const f2 = settledFlag(p2);
    await flush();
    assert.equal(f1.settled, false, 'cap=0：存货#1 不派发');
    assert.equal(f2.settled, false, 'cap=0：存货#2 不派发');
    // 第一拍：基线采样（cap=0 入快照，无升高、无动作）
    ck.advance(250);
    s.onTick();
    await flush();
    assert.equal(f1.settled, false, '基线拍不动存货');
    // key 复活（惰性）：activeCount() 读数 0→2 → 本拍检测升高即 pump
    available = 2;
    ck.advance(250);
    s.onTick();
    await flush();
    assert.equal(f1.settled, true, '容量恢复拍：存货#1 被泵出（修复前等到 QUEUE_TIMEOUT 全灭）');
    assert.equal(f2.settled, true, '容量恢复拍：存货#2 被泵出');
    assert.equal(s.statsSnapshot().upstreams.u1.stats.admitted, 2, 'admitted 记账恰两件（幂等 pump 不重复派发）');
    s.release('u1', 'ok', { identity: 'hdr:a' });
    s.release('u1', 'ok', { identity: 'hdr:b' });
    await p1; await p2;
  } finally { s.dispose(); }
});

test('semCap 恢复唤醒不误触发：持平/降低拍不动作、无重复派发；远未到 deadline 的存货不被误杀', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 2 });
  try {
    let available = 3;
    s.setSemCap('u1', () => available);
    const p1 = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    const f1 = settledFlag(p1);
    await flush();
    assert.equal(f1.settled, true, 'cap>0 基线：正常派发');
    s.release('u1', 'ok', { identity: 'hdr:a' });
    await p1;
    // 全冷却：存货挂起后连续多拍持平 cap=0——不派发也不被 watchdog 误杀
    available = 0;
    const p2 = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    const f2 = settledFlag(p2);
    await flush();
    assert.equal(f2.settled, false);
    for (let i = 0; i < 8; i++) { ck.advance(250); s.onTick(); } // 持平 8 拍（2s）
    await flush();
    assert.equal(f2.settled, false, '持平拍（cap=0→0）不动作；存活本身即「未被 watchdog 误杀」——QUEUE_TIMEOUT 会 reject 使 settled 翻 true');
    // 局部恢复（单 key 复活 0→1）：升高拍 pump 恰放行一件
    available = 1;
    ck.advance(250);
    s.onTick();
    await flush();
    assert.equal(f2.settled, true, '部分恢复（0→1）即唤醒：升高不要求回到满容量');
    assert.equal(s.statsSnapshot().upstreams.u1.stats.admitted, 2);
    s.release('u1', 'ok', { identity: 'hdr:b' });
    await p2;
    // 降低拍（1→0）不动作：无存货时 pump 空转无副作用
    available = 0;
    ck.advance(250);
    s.onTick();
    assert.equal(s.statsSnapshot().upstreams.u1.stats.admitted, 2, '降低拍无动作');
  } finally { s.dispose(); }
});

// ---------- P3-17 watchdog 副本迭代（同子队列 ≥2 件同拍到期齐结） ----------

test('P3-17 watchdog 同子队列双件同拍越 T1：一次 onTick 双件齐结（副本迭代，不再延后一拍）', async () => {
  const ck = makeClock();
  // queueHardCapMs=12_000（T1 硬顶 > deadline 10_000）：一跳越过 T1 后 hardDeadline
  // 分支先于豁免分支短路——双件都该 ADMISSION_TIMEOUT，豁免语义不参与本判定。
  const s = makeSched(ck, { concurrency: 1, queueHardCapMs: 12_000 });
  try {
    // admissionTimeout 计数走 admission 事件（statsSnapshot().stats 不透出该键）。
    let admissionTimeouts = 0;
    s.events.on('admission', (e) => { if (e.code === 'ADMISSION_TIMEOUT') admissionTimeouts++; });
    await warmServiceMs(s, ck, 0); // E=0：deadline 统一为到达+10_000（排除估计噪声）
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    await blocker; // 占住唯一 slot（busy=1 满载），两件同身份排队
    const pB1 = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    const pB2 = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    await flush();
    ck.advance(12_001); // 一跳越过 T1（arrivedAt+12_000）——中间不插 onTick
    s.onTick(); // 恰一次拍
    await flush();
    // 修复前：第一件 timeout → removeItem splice 数组 → for...of 第二件索引前移被
    // 跳过 → 本拍不结、延后一拍 250ms（下拍自愈）；副本迭代后同拍齐结。
    await assert.rejects(pB1, (e) => e.code === 'ADMISSION_TIMEOUT' && e.context.waitedMs === 12_001, '第一件本拍结算');
    await assert.rejects(pB2, (e) => e.code === 'ADMISSION_TIMEOUT' && e.context.waitedMs === 12_001, '第二件同拍结算（修复前延后 250ms）');
    assert.equal(admissionTimeouts, 2, '双件各计一次 ADMISSION_TIMEOUT（事件面）');
  } finally { s.dispose(); }
});

test('P3-17 快照副本幂等：已移除件不在活队列时 timeout 双守卫不重复结算', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, queueHardCapMs: 12_000 });
  try {
    let admissionTimeouts = 0;
    s.events.on('admission', (e) => { if (e.code === 'ADMISSION_TIMEOUT') admissionTimeouts++; });
    await warmServiceMs(s, ck, 0);
    const blocker = tracked(s.acquire('u1', { identity: 'hdr:a', priority: 'normal', enqueueTs: ck.now() }));
    await blocker;
    const pB1 = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    const pB2 = tracked(s.acquire('u1', { identity: 'hdr:b', priority: 'normal', enqueueTs: ck.now() }));
    await flush();
    ck.advance(12_001);
    s.onTick(); // 双件齐结（上一用例口径）
    await flush();
    s.onTick(); // 重复拍：子队列已空，副本快照无可结算件，计数不再增长
    await flush();
    assert.equal(admissionTimeouts, 2, '重复拍幂等（无重复结算）');
  } finally { s.dispose(); }
});
