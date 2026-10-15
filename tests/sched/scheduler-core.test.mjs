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
 *   21 缺省 adminConfigSnapshot={fixed,false} + identityDispatch 常驻空表      缺省行为零变化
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
 *
 * 跑法：npm run build && node --test tests/sched/（或 npm run test:node 全量）。
 * 时钟全注入（opts.now）、队列全内存、零网络零真进程；250ms 真实 interval 与手动
 * onTick 走同一路径，注入时钟下多次触发幂等（超时判定只依赖注入时钟）。
 *
 * 术语对齐注（p2b-notes §4 → TS 侧）：legacy「min(deadline+ext, arrivedAt+
 * admissionTimeoutMs)」中的 admissionTimeoutMs 是 legacy 的 T1 硬顶键；TS 侧 T1
 * 键 = deadlineMs（normalizeConfig 机检 deadlineMs ≥ admissionTimeoutMs），故
 * TS 封顶写 arrivedAt + deadlineMs——语义同源，键名随 TS 配置面（§30-P2 恢复注）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LlmScheduler, Unit, waiveExtensionMs } from '../../dist/scheduler.js';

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
    deadlineMs: opts.deadlineMs ?? 600_000,
    rpm: opts.rpm ?? null,
    ...(opts.perUpstreamRpm !== undefined ? { perUpstreamRpm: opts.perUpstreamRpm } : {}),
    ...(opts.queueDeadlineMode !== undefined ? { queueDeadlineMode: opts.queueDeadlineMode } : {}),
    ...(opts.reserveSlotForHigh !== undefined ? { reserveSlotForHigh: opts.reserveSlotForHigh } : {}),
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

test('rpm 热切直达各桶（rate=rpm/60 与构造期同式）；per-upstream 显式覆盖的 upstream 不被全局值冲掉', async () => {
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
    assert.equal(s.statsSnapshot().upstreams.u1.bucket.rate, 4, '构造期 240/60');
    assert.equal(s.statsSnapshot().upstreams.u2.bucket.rate, 1, '覆盖期 60/60');
    appliers.get('rpm')(600);
    assert.equal(s.statsSnapshot().upstreams.u1.bucket.rate, 10, '全局热调 600/60');
    assert.equal(s.statsSnapshot().upstreams.u2.bucket.rate, 1, '覆盖 upstream 保持（§14 语义）');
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
    assert.equal(s.statsSnapshot().upstreams.u1.bucket.rate, 4, '非法 rpm 不动桶');
  } finally { s.dispose(); }
});

test('缺省构造：adminConfigSnapshot = {fixed,false}，statsSnapshot 顶层 identityDispatch 常驻空表', () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1 });
  try {
    assert.deepEqual(s.adminConfigSnapshot(), { queueDeadlineMode: 'fixed', reserveSlotForHigh: false });
    const snap = s.statsSnapshot();
    assert.ok(snap.identityDispatch, 'identityDispatch 常驻（可选字段，空表形态）');
    assert.equal(snap.identityDispatch.total, 0);
    assert.equal(snap.identityDispatch.truncated, 0);
    assert.deepEqual(snap.identityDispatch.entries, {});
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
  const s = makeSched(ck, { concurrency: 2, rpm: 240, admissionTimeoutMs: 120_000 }); // burst=2, rate=4 tokens/ms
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
    ck.advance(30_001); // 60001 > 60000：过边界，惰性补币 → 饥饿恢复唤醒 pump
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
