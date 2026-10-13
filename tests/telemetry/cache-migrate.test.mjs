/**
 * cache-migrate.test.mjs — C10 迁移计数/CACHE_CHURN 测试（telemetry-notes §8）
 *
 * 跑法：npm run build && node --test "tests/telemetry/"(glob 含通配，注释内不展开)
 * cache_migrate 事件经 GatewayEvents 手工 emit（P2.5 池路由生产面按 §2.2 契约）。
 * 纯单元，无网络（纪律：本批测试不占端口段）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GatewayEvents } from '../../dist/gateway/events.js';
import { CacheTelemetry } from '../../dist/gateway/cache-telemetry.js';

function makeClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
  };
}

function setup(opts = {}) {
  const ck = makeClock();
  const bus = new GatewayEvents();
  const ct = new CacheTelemetry({ clock: ck.now, ...opts });
  ct.attach(bus);
  const churns = [];
  bus.on('cache_churn', (p) => churns.push(p));
  return { ck, bus, ct, churns };
}

/** cache_migrate 事件装配（§8.1：亲和绑定变更口径，疏散不在此列）。 */
function migrate(bus, over) {
  bus.emit('cache_migrate', {
    t: Date.now(),
    pool: 'p1',
    key8: 'deadbeef',
    from: 'k-a1b2',
    to: 'k-c3d4',
    why: 'drift',
    ...over,
  });
}

test('事件→计数：total 全池累计 = Σ pools.*.total，recent 记录载荷投影', () => {
  const { ck, bus, ct } = setup();
  migrate(bus, { t: ck.now(), pool: 'p1', key8: '11111111', why: 'drift' });
  ck.advance(10);
  migrate(bus, { t: ck.now(), pool: 'p2', key8: '22222222', why: 'escalate' });
  const mig = ct.snapshot().migrations;
  assert.equal(mig.total, 2);
  assert.equal(mig.windowMs, 300000); // 参数回显（默认滑窗 5min）
  assert.equal(mig.threshold, 10);
  assert.equal(mig.pools.p1.total, 1);
  assert.equal(mig.pools.p2.total, 1);
  assert.deepEqual(mig.pools.p1.recent[0], { t: 0, key8: '11111111', from: 'k-a1b2', to: 'k-c3d4', why: 'drift' });
  assert.deepEqual(mig.churning, []);
});

test('环形有界：recent ≤ 32 且新→旧（第 40 次迁移把最旧挤出）', () => {
  const { bus, ct } = setup();
  for (let i = 0; i < 40; i++) {
    migrate(bus, { t: 1000 + i, pool: 'p1', key8: String(i).padStart(8, '0') });
  }
  const pool = ct.snapshot().migrations.pools.p1;
  assert.equal(pool.total, 40); // total 只增不截断
  assert.equal(pool.recent.length, 32); // 环形有界
  assert.equal(pool.recent[0].key8, '00000039'); // 新→旧：首位是最近一次
  assert.equal(pool.recent[31].key8, '00000008'); // 第 8 次（0 起数）是最旧留存
});

test('CACHE_CHURN 阈值触发（严格大于）：同池滑窗迁移超阈 → 上升沿恰一次', () => {
  const { ck, bus, ct, churns } = setup({ churnThreshold: 2, churnWindowMs: 60000 });
  migrate(bus, { t: ck.now(), pool: 'p1' }); // 窗内 1 ≤ 2
  ck.advance(100);
  migrate(bus, { t: ck.now(), pool: 'p1' }); // 窗内 2，不超阈（严格大于）
  assert.equal(churns.length, 0);
  ck.advance(100);
  migrate(bus, { t: ck.now(), pool: 'p1' }); // 窗内 3 > 2 → 触发
  assert.equal(churns.length, 1);
  assert.equal(churns[0].pool, 'p1');
  assert.equal(churns[0].windowCount, 3);
  assert.equal(churns[0].threshold, 2);
  assert.equal(churns[0].windowMs, 60000);
  assert.equal(churns[0].count, 1);
  ck.advance(100);
  migrate(bus, { t: ck.now(), pool: 'p1' }); // 持续超阈：sticky 不再发
  assert.equal(churns.length, 1);
  const mig = ct.snapshot().migrations;
  assert.equal(mig.pools.p1.alert.active, true);
  assert.equal(mig.pools.p1.alert.count, 1);
  assert.deepEqual(mig.churning, ['p1']);
  assert.equal(mig.pools.p1.windowCount, 4);
});

test('窗口滑出自恢复：左端裁剪后 ≤ 阈值即自灭，再超阈可再触发（count 留痕）', () => {
  const { ck, bus, ct, churns } = setup({ churnThreshold: 2, churnWindowMs: 60000 });
  for (let i = 0; i < 3; i++) {
    ck.advance(100);
    migrate(bus, { t: ck.now(), pool: 'p1' }); // t=100/200/300：触发一次
  }
  assert.equal(churns.length, 1);
  ck.advance(60000); // t=60300：前 3 条全部滑出 (60300−60000, 60300]
  migrate(bus, { t: ck.now(), pool: 'p1' }); // 窗内只剩本条 → 自恢复
  let mig = ct.snapshot().migrations;
  assert.equal(mig.pools.p1.alert.active, false);
  assert.equal(mig.pools.p1.alert.since, null);
  assert.equal(mig.pools.p1.alert.count, 1); // 留痕
  assert.deepEqual(mig.churning, []);
  for (let i = 0; i < 2; i++) {
    ck.advance(100);
    migrate(bus, { t: ck.now(), pool: 'p1' }); // 窗内 3 > 2 → 第二次上升沿
  }
  assert.equal(churns.length, 2);
  assert.equal(churns[1].count, 2);
  mig = ct.snapshot().migrations;
  assert.equal(mig.pools.p1.alert.count, 2);
});

test('跨池隔离：B 池 churn 不沾染 A 池；窗口/告警各自独立', () => {
  const { ck, bus, ct, churns } = setup({ churnThreshold: 1, churnWindowMs: 60000 });
  migrate(bus, { t: ck.now(), pool: 'A' }); // A 触发（1 > 1? 不——严格大于，1 不超）
  assert.equal(churns.length, 0);
  migrate(bus, { t: ck.now(), pool: 'A' }); // A 窗内 2 > 1 → 触发
  assert.equal(churns.length, 1);
  migrate(bus, { t: ck.now(), pool: 'B' }); // B 窗内 1，不触发；A 状态不受影响
  assert.equal(churns.length, 1);
  const mig = ct.snapshot().migrations;
  assert.equal(mig.pools.A.alert.active, true);
  assert.equal(mig.pools.B.alert.active, false);
  assert.equal(mig.pools.B.total, 1);
  assert.deepEqual(mig.churning, ['A']);
  assert.equal(mig.total, 3); // 全池累计独立于单池状态
});

test('池数上限驱逐：maxPools=2 时最旧池（lastSeen 最旧）整体出账，total 不回退', () => {
  const { ck, bus, ct } = setup({ maxPools: 2 });
  migrate(bus, { t: ck.now(), pool: 'old' }); // t=0
  ck.advance(10);
  migrate(bus, { t: ck.now(), pool: 'mid' }); // t=10
  ck.advance(10);
  migrate(bus, { t: ck.now(), pool: 'new' }); // t=20：第 3 池 → 逐 old
  const mig = ct.snapshot().migrations;
  assert.equal(mig.pools.old, undefined);
  assert.equal(mig.pools.mid.total, 1);
  assert.equal(mig.pools.new.total, 1);
  assert.equal(mig.total, 3); // 全池累计只增
});

test('驱逐按 lastSeen 而非建池序：老池持续活跃可免逐', () => {
  const { ck, bus, ct } = setup({ maxPools: 2 });
  migrate(bus, { t: ck.now(), pool: 'veteran' }); // 先建
  ck.advance(10);
  migrate(bus, { t: ck.now(), pool: 'ephemeral' });
  ck.advance(10);
  migrate(bus, { t: ck.now(), pool: 'veteran' }); // veteran 续命（lastSeen=20）
  ck.advance(10);
  migrate(bus, { t: ck.now(), pool: 'newest' }); // 第 3 池 → 逐 ephemeral（lastSeen=10）
  const mig = ct.snapshot().migrations;
  assert.ok(mig.pools.veteran !== undefined); // 老池续命存活
  assert.equal(mig.pools.ephemeral, undefined);
  assert.equal(mig.pools.veteran.total, 2);
  assert.equal(mig.pools.newest.total, 1);
});
