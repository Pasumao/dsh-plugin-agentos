/**
 * tokenbucket.test.mjs — 令牌桶原语测试（DESIGN.md §5.6 / §5.5-F13）
 *
 * 跑法：npm run build && node --test tests/p2a/
 * 时钟全部注入假时钟（构造 opts.now），无真实等待；补币断言用可整除的
 * rate/ms 组合（0.5×2ms、0.25×4ms、1×1000ms），规避浮点噪声。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenBucket } from '../../dist/kernel/tokenbucket.js';

function makeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
  };
}

test('突发上限 = burst：满桶连取 burst 次成功、第 burst+1 次失败（tryTake 同步原子）', () => {
  const ck = makeClock();
  const b = new TokenBucket(4, 0.001, { now: ck.now });
  for (let i = 0; i < 4; i++) assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), false);
  const snap = b.snapshot();
  assert.equal(snap.burst, 4);
  assert.equal(snap.tokens, 0);
});

test('惰性补币精度：0.5 token/ms 下 1ms 补 0.5（不足取）；再 1ms 凑整可取', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 0.5, { now: ck.now });
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true); // 满桶 2 个
  assert.equal(b.tryTake(), false);
  ck.advance(1);
  assert.equal(b.tryTake(), false); // 0.5 币：不足 1 不放行
  ck.advance(1);
  assert.equal(b.tryTake(), true);  // 凑满 1.0
  assert.equal(b.tryTake(), false);
});

test('失败的 take 不消费部分累积：0.5 币在失败后原样保留', () => {
  const ck = makeClock();
  const b = new TokenBucket(1, 0.5, { now: ck.now });
  assert.equal(b.tryTake(), true);
  ck.advance(1);
  assert.equal(b.tryTake(), false);
  assert.equal(b.snapshot().tokens, 0.5); // 未被失败尝试扣减
  ck.advance(1);
  assert.equal(b.tryTake(), true);
});

test('补币封顶 burst：久置不超容（elapsed×rate 远超 burst 只补到满）', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 0.5, { now: ck.now });
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true);
  ck.advance(1000);
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), false);
  assert.equal(b.snapshot().tokens, 0);
});

test('setRate 先按旧速率补完已流逝段再改（改速不追溯）', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 0.5, { now: ck.now });
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true); // 清空
  ck.advance(4);
  b.setRate(0.25); // 4ms × 旧速率 0.5 = 2.0（封顶 burst）先入账
  assert.equal(b.snapshot().rate, 0.25);
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true); // 刚补的 2 币可取
  ck.advance(4);
  assert.equal(b.tryTake(), true);  // 4ms × 0.25 = 1.0（新速率）
  assert.equal(b.tryTake(), false);
});

test('setRate 非法输入忽略（负数 / NaN / Infinity）', () => {
  const ck = makeClock();
  const b = new TokenBucket(1, 0.5, { now: ck.now });
  b.setRate(-1);
  b.setRate(Number.NaN);
  b.setRate(Number.POSITIVE_INFINITY);
  assert.equal(b.snapshot().rate, 0.5);
});

test('applyPenalty：factor 生效（1.0 ×0.5 → 0.5）且按新速率补币', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 1.0, { now: ck.now });
  b.applyPenalty(0.5, 0.1);
  assert.equal(b.snapshot().rate, 0.5);
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true);
  ck.advance(2);
  assert.equal(b.tryTake(), true); // 2ms × 0.5 = 1.0
});

test('applyPenalty：floor 封底生效（max(0.5, 0.8) = 0.8）', () => {
  const ck = makeClock();
  const b = new TokenBucket(1, 1.0, { now: ck.now });
  b.applyPenalty(0.5, 0.8);
  assert.equal(b.snapshot().rate, 0.8);
});

test('applyPenalty 非法 factor 忽略；floor 非法按 0 处理', () => {
  const ck = makeClock();
  const b = new TokenBucket(1, 1.0, { now: ck.now });
  b.applyPenalty(Number.NaN, 0.1);
  assert.equal(b.snapshot().rate, 1.0);
  b.applyPenalty(0.5, Number.NaN);
  assert.equal(b.snapshot().rate, 0.5); // max(0.5, 0)
});

test('calibrateWindow retryAfterMs：钉住窗边界——边界前不补币（有头直校）', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 0.001, { now: ck.now }); // 0.001 token/ms = 1 币/秒
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true); // 清空
  b.calibrateWindow({ retryAfterMs: 5000 });
  ck.advance(1000);
  assert.equal(b.tryTake(), false); // 边界前：纪元在未来，elapsed 钳 0 不补币
  ck.advance(4100);                  // 越边界 100ms：0.1 币
  assert.equal(b.tryTake(), false);
  ck.advance(900);                   // 越边界 1000ms：1.0 币
  assert.equal(b.tryTake(), true);
});

test('calibrateWindow observedIntervalMs：无头估计形态同语义', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 0.001, { now: ck.now });
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true);
  b.calibrateWindow({ observedIntervalMs: 10_000 });
  ck.advance(9999);
  assert.equal(b.tryTake(), false); // 未到估计边界
  ck.advance(3);
  assert.equal(b.tryTake(), false); // 越边界 2ms：0.002 币不足
  ck.advance(998);
  assert.equal(b.tryTake(), true);  // 越边界 1000ms：1.0 币
});

test('calibrateWindow 清空非空桶：声明窗口被打穿即从边界重新记账', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 1.0, { now: ck.now });
  b.calibrateWindow({ retryAfterMs: 100 });
  assert.equal(b.snapshot().tokens, 0);
  assert.equal(b.tryTake(), false);
});

test('calibrateWindow 非法输入整体忽略（缺参 / 非正数 / NaN）', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 1.0, { now: ck.now });
  b.calibrateWindow({});
  b.calibrateWindow({ retryAfterMs: 0 });
  b.calibrateWindow({ retryAfterMs: -5 });
  b.calibrateWindow({ observedIntervalMs: Number.NaN });
  assert.equal(b.snapshot().tokens, 2); // 桶纹丝不动
  assert.equal(b.tryTake(), true);
});

test('钉住的边界纪元在 setRate 之后仍然存活（F13 先罚速再校准的组合）', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 1.0, { now: ck.now });
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true);
  b.calibrateWindow({ retryAfterMs: 5000 });
  b.setRate(0.001); // 惩罚削速发生在钉窗之后（1 币/秒）
  ck.advance(5100);
  // 若纪元被 setRate 的 refill 冲掉，此刻 elapsed 5100ms 已积累 5.1 币（可取）；
  // 纪元存活则只从边界起算 100ms = 0.1 币（不可取）——本断言即钉窗存在的证明。
  assert.equal(b.tryTake(), false);
  ck.advance(1400);
  assert.equal(b.tryTake(), true); // 越边界 1500ms：1.5 币（纪元未被冲掉的第二次证明）
});

test('tick 唤醒：饥饿后补币到可取触发 onAvailable 恰一次', () => {
  const ck = makeClock();
  let calls = 0;
  const b = new TokenBucket(1, 0.5, { now: ck.now, onAvailable: () => { calls++; } });
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), false); // 进入饥饿
  assert.equal(b.snapshot().starved, true);
  b.tick();
  assert.equal(calls, 0);           // 没币：真·空操作
  ck.advance(2);
  b.tick();
  assert.equal(calls, 1);           // 补到 1.0：唤醒一次
  b.tick();
  assert.equal(calls, 1);           // 不重复唤醒
  assert.equal(b.tryTake(), true);  // 唤醒后币可取
});

test('从未饥饿时 tick 不触发回调；成功 take 复位饥饿标记', () => {
  const ck = makeClock();
  let calls = 0;
  const b = new TokenBucket(1, 1.0, { now: ck.now, onAvailable: () => { calls++; } });
  b.tick();
  b.tick();
  assert.equal(calls, 0);
  assert.equal(b.tryTake(), true);
  assert.equal(b.snapshot().starved, false);
});

test('时钟回拨安全：elapsed 钳 0 不回币、不抛错', () => {
  const ck = makeClock();
  const b = new TokenBucket(1, 1.0, { now: ck.now });
  assert.equal(b.tryTake(), true);
  ck.advance(-50);
  assert.equal(b.tryTake(), false);
  ck.advance(1050); // 净 +1000ms 相对最后纪元
  assert.equal(b.tryTake(), true);
});

test('rate 0 = 只出不进：清空后久置也无币', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 0, { now: ck.now });
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), true);
  ck.advance(60_000);
  assert.equal(b.tryTake(), false);
  assert.equal(b.snapshot().rate, 0);
});

test('initialTokens：初始币量可调且封顶 burst', () => {
  const ck = makeClock();
  const half = new TokenBucket(4, 1.0, { now: ck.now, initialTokens: 1 });
  assert.equal(half.tryTake(), true);
  assert.equal(half.tryTake(), false);
  const over = new TokenBucket(2, 1.0, { now: ck.now, initialTokens: 10 });
  assert.equal(over.tryTake(), true);
  assert.equal(over.tryTake(), true);
  assert.equal(over.tryTake(), false);
});

test('snapshot 形状：rate/burst/tokens/starved 全字段可见（stats 供数）', () => {
  const ck = makeClock();
  const b = new TokenBucket(3, 0.25, { now: ck.now });
  const snap = b.snapshot();
  assert.deepEqual(
    Object.keys(snap).sort(),
    ['burst', 'rate', 'starved', 'tokens'],
  );
  assert.equal(snap.rate, 0.25);
  assert.equal(snap.burst, 3);
  assert.equal(snap.tokens, 3);
  assert.equal(snap.starved, false);
});

// ---------- P2-C（2026-11-08）：calibrateWindow 窗宽钳上限——超长 Retry-After 不再钉死 ----------

test('P2-C retryAfterMs 86400s 钳到 10min：纪元钉在 +600s 而非 +24h，边界起照常补币（进程内恢复路径）', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 0.001, { now: ck.now }); // 1 币/秒
  b.calibrateWindow({ retryAfterMs: 86_400_000 }); // 每日配额型 Retry-After
  assert.equal(b.snapshot().tokens, 0);
  ck.advance(600_000 - 1); // 钳位边界前 1ms：若无钳位，此时距 24h 边界尚远，两者行为相同
  assert.equal(b.tryTake(), false);
  ck.advance(1);           // 恰到钳位边界：纪元解封，尚无积累
  assert.equal(b.tryTake(), false);
  ck.advance(1000);        // 边界后 1s：1.0 币（若未钳位此处仍被钉到次日，永不可取）
  assert.equal(b.tryTake(), true);
  ck.advance(1000);
  assert.equal(b.tryTake(), true); // 补币持续，桶恢复运转
});

test('P2-C observedIntervalMs 超长输入同钳（两形态纪元行为一致）', () => {
  const ck = makeClock();
  const b = new TokenBucket(2, 0.001, { now: ck.now });
  b.calibrateWindow({ observedIntervalMs: 86_400_000 });
  ck.advance(599_999);
  assert.equal(b.tryTake(), false);
  ck.advance(1001); // 越钳位边界 1s：1.0 币
  assert.equal(b.tryTake(), true);
});

test('P2-C 窗宽 ≤10min 原样钉住（钳位只封顶不缩窗）：5s 窗边界后 1s 恢复、恰 600s 窗不被截短', () => {
  const ck = makeClock();
  const b5s = new TokenBucket(1, 0.001, { now: ck.now });
  b5s.calibrateWindow({ retryAfterMs: 5000 });
  ck.advance(5000);
  assert.equal(b5s.tryTake(), false); // 边界即达、零积累
  ck.advance(1000);
  assert.equal(b5s.tryTake(), true);  // 5s 语义原样保留
  const ck2 = makeClock();
  const bEdge = new TokenBucket(1, 0.001, { now: ck2.now });
  bEdge.calibrateWindow({ retryAfterMs: 600_000 }); // 恰等于上限：不被再截
  ck2.advance(600_000 + 1000);
  assert.equal(bEdge.tryTake(), true, '恰 600s 窗在边界后 1s 可取（顶格值原样接受）');
});
