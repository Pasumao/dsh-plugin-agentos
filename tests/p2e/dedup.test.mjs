/**
 * tests/p2e/dedup.test.mjs — 请求指纹去重窗口单测（§29.4-14，src/gateway/dedup.ts）。
 *
 * 验证：leader/follower 合并、settle 值透传与 fail 拒绝、leader 无 settle 消失
 * → DEDUP_LEADER_GONE 绝不悬挂、窗口过期惰性清理、stream 恒放行（首版仅
 * 非流式）、只合并在途不缓存结果、maxTracked 驱逐、dedup 事件载荷。
 * 全程注入假时钟，零真定时器、零网络。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DedupWindow, DedupLeaderGoneError, DEDUP_LEADER_GONE } from '../../dist/gateway/dedup.js';
import { GatewayEvents } from '../../dist/gateway/events.js';

/** 假时钟句柄（t 手动推进，绝无真定时器）。 */
function fakeClock() {
  const state = { t: 1_000_000 };
  return { now: () => state.t, advance: (ms) => { state.t += ms } };
}

test('dedup: 首个非流式请求为 leader，窗口内同指纹合并为 follower', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ clock: ck.now });
  const a = w.admit('fp-a', false);
  assert.equal(a.leader, true, '首个非流式 admit 应为 leader');
  const b = w.admit('fp-b', false);
  assert.equal(b.leader, true, '不同指纹互不影响');
  const f = w.admit('fp-a', false);
  assert.equal(f.leader, false, '同指纹且 leader 在途 → follower');
  assert.ok(f.result instanceof Promise, 'follower 拿到的是 promise');
  assert.equal(w.pending(), 2, 'follower 不占指纹位（表里 2 条 leader）');
  const payload = { text: 'ok' };
  a.settle(payload);
  assert.deepEqual(await f.result, payload, 'settle 值透传给 follower');
});

test('dedup: settle 结果值按引用透传给全部 follower', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ clock: ck.now });
  const a = w.admit('fp', false);
  const f1 = w.admit('fp', false);
  const f2 = w.admit('fp', false);
  assert.equal(f1.leader, false);
  assert.equal(f2.leader, false);
  const payload = { choices: [1, 2, 3] };
  a.settle(payload);
  assert.equal(await f1.result, payload, 'follower 1 与 leader 同一引用');
  assert.equal(await f2.result, payload, 'follower 2 与 leader 同一引用');
});

test('dedup: fail 原样拒绝 follower', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ clock: ck.now });
  const a = w.admit('fp', false);
  const f = w.admit('fp', false);
  const boom = new Error('upstream 500');
  a.fail(boom);
  await assert.rejects(f.result, (e) => e === boom, 'follower 收到 leader fail 的原错误');
});

test('dedup: leader 无 settle 被窗口过期清理 → follower 以 DEDUP_LEADER_GONE 拒绝，绝不悬挂', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ windowMs: 2000, clock: ck.now });
  const a = w.admit('fp', false);
  const f = w.admit('fp', false);
  assert.equal(f.leader, false);
  ck.advance(2000); // 龄期 ≥ windowMs：下一次 admit 的清扫会丢弃该 leader
  const next = w.admit('fp', false);
  assert.equal(next.leader, true, '过期后同指纹是新 leader');
  await assert.rejects(f.result, (e) => e instanceof DedupLeaderGoneError && e.code === DEDUP_LEADER_GONE,
    '被清理而无 settle 的 leader：follower 拿到结构化 DEDUP_LEADER_GONE');
  void a; // leader 句柄不再使用（settle 晚到是 no-op，见下一条）
});

test('dedup: 窗口过期后 leader 晚到 settle 是 no-op（不复活指纹、不崩）', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ windowMs: 2000, clock: ck.now });
  const a = w.admit('fp', false);
  ck.advance(2000);
  const b = w.admit('fp', false);
  assert.equal(b.leader, true);
  assert.doesNotThrow(() => a.settle('late'));
  assert.doesNotThrow(() => a.fail(new Error('late')));
  assert.equal(w.pending(), 1, '仍只有新 leader 一条');
});

test('dedup: 只合并在途不缓存结果——settle 后同指纹立即再达是新 leader', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ clock: ck.now });
  const a = w.admit('fp', false);
  a.settle('first');
  const b = w.admit('fp', false); // 窗口未过期，但 leader 已 settle 清指纹
  assert.equal(b.leader, true, '§16-5 红线：不缓存结果，后续同指纹是新请求');
  b.settle('second');
  assert.equal(w.pending(), 0);
});

test('dedup: fail 后同指纹再达同样是新 leader（fail 即清）', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ clock: ck.now });
  const a = w.admit('fp', false);
  a.fail(new Error('x'));
  const b = w.admit('fp', false);
  assert.equal(b.leader, true);
});

test('dedup: stream=true 恒放行为 leader，不入窗不可被合并（首版仅非流式）', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ clock: ck.now });
  const s1 = w.admit('fp-s', true);
  const s2 = w.admit('fp-s', true);
  assert.equal(s1.leader, true);
  assert.equal(s2.leader, true, '流式同指纹也恒放行');
  assert.equal(w.pending(), 0, '流式不占用追踪表');
  const n = w.admit('fp-s', false);
  assert.equal(n.leader, true, '流式 leader 未登记 → 非流式同指纹也是新 leader');
  // 反向：非流式 leader 在途，流式到达仍放行、不合并、不发 dedup 事件
  const ev = new GatewayEvents();
  const seen = [];
  ev.on('dedup', (p) => seen.push(p));
  const w2 = new DedupWindow({ clock: ck.now, events: ev });
  const l = w2.admit('fp2', false);
  const s3 = w2.admit('fp2', true);
  assert.equal(s3.leader, true);
  assert.deepEqual(seen, [], '流式到达不产生合并事件');
  l.settle('done');
});

test('dedup: maxTracked 超限甩最旧——被驱逐 leader 的 follower 拿 DEDUP_LEADER_GONE', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ maxTracked: 2, clock: ck.now });
  const a = w.admit('fp-a', false);
  const fa = w.admit('fp-a', false); // follower 不计占用
  assert.equal(fa.leader, false);
  const b = w.admit('fp-b', false);
  assert.equal(w.pending(), 2, '2 条在途（fp-a + fp-b），未超限');
  const c = w.admit('fp-c', false); // 第 3 条 → 甩最旧 fp-a
  assert.equal(c.leader, true);
  assert.equal(w.pending(), 2, 'fp-a 被驱逐后仍是 2 条（fp-b + fp-c）');
  await assert.rejects(fa.result, (e) => e.code === DEDUP_LEADER_GONE, 'fp-a 的 follower 被拒绝不悬挂');
  assert.doesNotThrow(() => a.settle('late'), '被驱逐 leader 晚到 settle 是 no-op');
  const a2 = w.admit('fp-a', false); // 再达 → 超 2 条 → 甩 fp-b
  assert.equal(a2.leader, true);
  assert.equal(w.pending(), 2);
});

test('dedup: maxTracked=1 时驱逐不误伤新登记（先甩旧再入新）', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ maxTracked: 1, clock: ck.now });
  const a = w.admit('fp-a', false);
  const b = w.admit('fp-b', false); // 甩 fp-a
  assert.equal(b.leader, true);
  assert.equal(w.pending(), 1);
  const b2 = w.admit('fp-b', false);
  assert.equal(b2.leader, false, '新 leader 自身的 follower 语义正常');
  b.settle('ok');
  assert.equal(await b2.result, 'ok');
  void a;
});

test('dedup: dedup 事件载荷——merged 为该 leader 已合并 follower 数（1 = 首个）', async () => {
  const ck = fakeClock();
  const ev = new GatewayEvents();
  const seen = [];
  ev.on('dedup', (p) => seen.push({ ...p }));
  const w = new DedupWindow({ clock: ck.now, events: ev });
  const a = w.admit('fp', false);
  w.admit('fp', false);
  w.admit('fp', false);
  w.admit('other', false); // 无合并不发光
  assert.deepEqual(seen, [
    { fingerprint: 'fp', merged: 1 },
    { fingerprint: 'fp', merged: 2 },
  ], '事件载荷形状对齐 telemetry-notes §2.2：fingerprint/merged');
  a.settle('x');
});

test('dedup: 无 events 时静默工作（构造项缺省不炸）', async () => {
  const ck = fakeClock();
  const w = new DedupWindow({ clock: ck.now });
  const a = w.admit('fp', false);
  const f = w.admit('fp', false);
  a.settle(42);
  assert.equal(await f.result, 42);
});

test('dedup: 重复 settle/fail 是 no-op（首次结算生效）', async () => {
  const ck = fakeClock();
  const ev = new GatewayEvents();
  const seen = [];
  ev.on('dedup', (p) => seen.push(p));
  const w = new DedupWindow({ clock: ck.now, events: ev });
  const a = w.admit('fp', false);
  const f = w.admit('fp', false);
  a.settle('first');
  a.fail(new Error('second'));
  a.settle('third');
  assert.equal(await f.result, 'first');
  assert.equal(seen.length, 1, '结算不产生新合并事件');
});
