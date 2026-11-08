/**
 * circuit.test.mjs — 熔断器原语测试（DESIGN.md §5.7 / §5.13）
 *
 * 跑法：npm run build && node --test tests/p2a/
 * 时钟全部注入假时钟（构造 opts.now），无真实等待；断言基于状态机与
 * 快照的确定性值。默认参数 = §5.7 字面规格：窗 60s / 20 样本 / 阈值 50%
 * （严格大于）/ 最小样本 5 / open 30s / half-open 单探针。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreaker } from '../../dist/kernel/circuit.js';

/** 假时钟：手动推进，now() 返回当前值。 */
function makeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
  };
}

/** 连续喂 n 个同类信号。 */
function feed(br, signal, n) {
  for (let i = 0; i < n; i++) br.record(signal);
}

test('closed 常态：默认可转发、closed 态探针无限次且零消耗', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  assert.equal(br.snapshot().state, 'closed');
  assert.equal(br.isPassable(), true);
  for (let i = 0; i < 10; i++) assert.equal(br.tryAcquireProbe(), true);
  br.releaseAcquire(); // closed 态归还探针位是 no-op，不抛不泄漏
  assert.equal(br.isPassable(), true);
});

test('成功反馈不改变状态；ok 计入窗内样本', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'ok', 8);
  const snap = br.snapshot();
  assert.equal(snap.state, 'closed');
  assert.equal(snap.samples, 8);
  assert.equal(snap.failures, 0);
  assert.equal(snap.failureRate, 0);
});

test('最小样本门（5）：4 连败不开闸（防单发误伤）', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 4);
  const snap = br.snapshot();
  assert.equal(snap.state, 'closed');
  assert.equal(snap.samples, 4);
  assert.equal(snap.failures, 4);
  assert.equal(br.isPassable(), true);
});

test('第 5 败（5/5 = 100% > 50%）→ open；open 期不可转发、探针拒绝', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  const snap = br.snapshot();
  assert.equal(snap.state, 'open');
  assert.equal(br.isPassable(), false);
  assert.equal(br.tryAcquireProbe(), false);
  assert.equal(snap.totalOpens, 1);
  assert.equal(snap.openRemainingMs, 30000); // §5.12 CIRCUIT_OPEN Retry-After 供数
});

test('阈值严格大于：恰好 50%（5 成 5 败）不开闸', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'ok', 5);
  feed(br, 'timeout-kill', 5);
  const snap = br.snapshot();
  assert.equal(snap.state, 'closed');
  assert.equal(snap.samples, 10);
  assert.equal(snap.failures, 5);
  assert.ok(Math.abs(snap.failureRate - 0.5) < 1e-12);
});

test('时间窗结算（60s）：出窗旧样本不参与判定——4 败老化后第 5 败不背旧账', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 4); // 差 1 个样本到开闸门
  ck.advance(61_000);          // 全部老化出窗
  br.record('upstream-5xx');
  const snap = br.snapshot();
  assert.equal(snap.state, 'closed');
  assert.equal(snap.samples, 1);
  assert.equal(snap.failures, 1);
});

test('时间窗边界：恰好 windowMs 出窗，windowMs-1 仍在窗', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  br.record('gate2-broken');   // t0
  ck.advance(59_999);
  br.record('ok');
  assert.equal(br.snapshot().samples, 2); // 未到 60s：旧样本在窗
  ck.advance(1);                // 恰好 t0+60000：出窗（t + windowMs <= now）
  br.record('ok');
  const snap = br.snapshot();
  assert.equal(snap.samples, 2); // 60s 前的 ok + 刚才的 ok；t0 失败样本已出窗
  assert.equal(snap.failures, 0);
});

test('样本窗上限（20）：第 21 条挤掉最旧成功样本后失败率跨阈值 → 开闸', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'ok', 10);
  feed(br, 'upstream-5xx', 10); // 10/20 = 50%：恰好阈值不开
  assert.equal(br.snapshot().state, 'closed');
  assert.equal(br.snapshot().samples, 20);
  br.record('upstream-5xx');    // 21 条 → 甩最旧 ok → 11 败/9 成 = 55% > 50%
  const snap = br.snapshot();
  assert.equal(snap.state, 'open');
  assert.equal(snap.samples, 20);
  assert.equal(snap.failures, 11);
});

test('429 与 4xx 一律不反馈：大量 rate-limited/client-4xx 不入窗、不开闸', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'rate-limited', 30);
  feed(br, 'client-4xx', 30);
  const snap = br.snapshot();
  assert.equal(snap.state, 'closed');
  assert.equal(snap.samples, 0);   // 两条通道：负载/请求坏信号根本不进熔断窗
  assert.equal(snap.failures, 0);
  assert.equal(br.isPassable(), true);
});

test('429/4xx 混入真实失败序列也不影响失败率', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'ok', 3);
  feed(br, 'rate-limited', 10);
  feed(br, 'upstream-5xx', 2); // 窗内：3 ok + 2 败，rate-limited 隐形
  const snap = br.snapshot();
  assert.equal(snap.samples, 5);
  assert.equal(snap.failures, 2);
  assert.ok(Math.abs(snap.failureRate - 0.4) < 1e-12);
  assert.equal(snap.state, 'closed');
});

test('open 到期惰性翻 half-open：29999ms 仍 open，30000ms 翻转且窗口清零', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  ck.advance(29_999);
  assert.equal(br.snapshot().state, 'open');
  assert.equal(br.tryAcquireProbe(), false);
  ck.advance(1);
  const snap = br.snapshot();
  assert.equal(snap.state, 'half-open');
  assert.equal(snap.samples, 0);       // 翻转即清窗
  assert.equal(snap.probeInFlight, false);
  assert.equal(snap.openRemainingMs, 0);
  assert.equal(br.isPassable(), true); // 探针位空闲
});

test('half-open 单探针：探针位唯一，占用期间其余请求继续排队', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  ck.advance(30_000);
  assert.equal(br.tryAcquireProbe(), true);  // 探针放行
  assert.equal(br.tryAcquireProbe(), false); // 第二个请求：探针位已被占
  assert.equal(br.isPassable(), false);      // isPassable 只读，也如实反映占用
  assert.equal(br.snapshot().probeInFlight, true);
});

test('探针成功 → closed，重置窗口且成功计为新窗首样本', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  ck.advance(30_000);
  assert.equal(br.tryAcquireProbe(), true);
  br.record('ok');
  const snap = br.snapshot();
  assert.equal(snap.state, 'closed');
  assert.equal(snap.samples, 1);
  assert.equal(snap.failures, 0);
  assert.equal(snap.probeInFlight, false);
  assert.equal(br.isPassable(), true);
});

test('探针失败 → 重开满 openMs（不是立即再放探针）', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  ck.advance(30_000);
  assert.equal(br.tryAcquireProbe(), true);
  br.record('timeout-kill');
  assert.equal(br.snapshot().state, 'open');
  assert.equal(br.snapshot().totalOpens, 2);
  ck.advance(29_999);
  assert.equal(br.tryAcquireProbe(), false); // 重开窗未满
  ck.advance(1);
  assert.equal(br.snapshot().state, 'half-open'); // 重新到期
});

test('releaseAcquire 归还探针位（桶拒绝回滚路径）：状态保持 half-open、无结果入账', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  ck.advance(30_000);
  assert.equal(br.tryAcquireProbe(), true);
  br.releaseAcquire(); // 下游令牌桶拒绝，探针未发出
  const snap = br.snapshot();
  assert.equal(snap.state, 'half-open'); // 未误判成败
  assert.equal(snap.probeInFlight, false);
  assert.equal(br.tryAcquireProbe(), true); // 探针位可再取
});

// ---------- AG-2（全量审计 2026-11-07）：half-open 探针遇 429/4xx 必须结算 ----------

test('AG-2 half-open 探针收 429：探针位结算归还、状态保持 half-open 可重探（不重开不清窗）', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  ck.advance(30_000);
  assert.equal(br.tryAcquireProbe(), true);
  br.record('rate-limited'); // 探针在上游吃 429：非健康信号，但探针转发已发生
  let snap = br.snapshot();
  assert.equal(snap.state, 'half-open', '非健康信号不重开（429 不判熔断生死）');
  assert.equal(snap.probeInFlight, false, '探针位已归还（修复前恒 true → 熔断永久卡半开）');
  assert.equal(snap.samples, 0, '不清窗（half-open 窗保持空）');
  assert.equal(br.isPassable(), true);
  assert.equal(br.tryAcquireProbe(), true, '可再次探测（放回 half-open 重探）');
  // 重探成功照常收敛 closed（结算不破坏正常收敛路径）
  br.record('ok');
  assert.equal(br.snapshot().state, 'closed');
});

test('AG-2 half-open 探针收 4xx：同口径归还探针位、状态保持 half-open', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  ck.advance(30_000);
  assert.equal(br.tryAcquireProbe(), true);
  br.record('client-4xx'); // 探针吃 4xx：请求坏 ≠ 上游坏，但探针位必须结算
  const snap = br.snapshot();
  assert.equal(snap.state, 'half-open');
  assert.equal(snap.probeInFlight, false);
  assert.equal(br.tryAcquireProbe(), true);
});

test('AG-2 closed 态 429/4xx 行为不变：不入窗、无探针位副作用（两条通道条款不放宽）', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'ok', 3);
  br.record('rate-limited');
  br.record('client-4xx');
  const snap = br.snapshot();
  assert.equal(snap.state, 'closed');
  assert.equal(snap.samples, 3, '429/4xx 不入窗');
  assert.equal(snap.probeInFlight, false, 'closed 无探针位可归还，no-op 不误伤');
});

test('open 态杂散回报被丢弃：不结算、不延长 open 计时', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  br.record('ok'); // 开闸前放行的在途请求此刻才完结
  assert.equal(br.snapshot().state, 'open');
  assert.equal(br.snapshot().openRemainingMs, 30000); // 计时未被拨回
  ck.advance(1000);
  assert.equal(br.snapshot().openRemainingMs, 29000);
});

test('open 到期后的杂散成功回报按探针结算收敛（真实上游观察）', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 5);
  ck.advance(31_000);
  br.record('ok'); // 翻 half-open 后首个反馈 = 探针结算
  assert.equal(br.snapshot().state, 'closed');
});

test('gate2-broken / timeout-kill 与 5xx 同为失败信号（三类都开得闸）', () => {
  for (const sig of ['timeout-kill', 'gate2-broken', 'upstream-5xx']) {
    const ck = makeClock();
    const br = new CircuitBreaker({ now: ck.now });
    feed(br, sig, 5);
    assert.equal(br.snapshot().state, 'open', sig);
  }
});

test('构造参数可覆盖：minSamplesToOpen=2 / openMs=100 小步全周期', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now, minSamplesToOpen: 2, openMs: 100 });
  feed(br, 'upstream-5xx', 2);
  assert.equal(br.snapshot().state, 'open');
  ck.advance(100);
  assert.equal(br.snapshot().state, 'half-open');
  assert.equal(br.tryAcquireProbe(), true);
  br.record('ok');
  assert.equal(br.snapshot().state, 'closed');
});

test('成功样本也能完成越阈值窗口：4 败 + 1 成 = 80% > 50% 开闸（窗属性判定）', () => {
  const ck = makeClock();
  const br = new CircuitBreaker({ now: ck.now });
  feed(br, 'upstream-5xx', 4);
  br.record('ok'); // 窗内 4/5 = 80%：样本满即结算，判据是窗口属性而非末笔
  assert.equal(br.snapshot().state, 'open');
});
