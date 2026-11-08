/**
 * bus.test.mjs — AgentosBus 宿主总线单测（§29.4-1 逐条锁定）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §29.4-1 / 模块契约 src/governance/events.ts 头注）：
 *   1  七频道注册表 BUS_CHANNELS 内容与顺序            §29.4-1 收拢面
 *   2  事件形状 { type, t, data? }：t 总线打点/data 缺省不落键   契约
 *   3  精确 pattern 'channel:type' 只收该频道该类型     三态之一
 *   4  'channel/＊' 频道全收不串台                      三态之二
 *   5  '＊/＊' 全收                                      三态之三
 *   6  非法 pattern/未知频道 publish 抛错（响亮）       契约
 *   7  重放环 512 有界（613 条 → 环深恰 512）          §29.4-1 有界重放
 *   8  since 补读：t > since 才补、补放后进实时流      §29.4-1 since 语义
 *   9  补放过滤 pattern（type 维度）                   since × pattern
 *   10  补放量有界 ≤ 512，取最近的、时间升序           慢消费者隔离条款
 *   11  慢消费者隔离：抛错不反噬发布方/不串染他人      §29.4-1 隔离
 *   12  补放中抛错同样隔离计数                         隔离条款引申
 *   13  退订幂等、退订后不再收                         契约
 *   14  dispose：清环清订阅、publish no-op、幂等       契约
 *   15  snapshot 计数面（环深/订阅数/发布数/隔离数）   契约
 *   16  handler 重入 publish 不死循环                  同步分发引申
 *  17  handler 内退订自身：本帧后不再收               退订引申
 *  18  同 (pattern, handler) 重复订阅独立计           契约
 *  19  补放循环中 dispose：dead 守卫截停补放          补放 × dispose 守卫
 *
 * 运行：npm run build 后 `node --test "tests/p8/＊＊/＊.test.mjs"`（星号全角书写防块注释闭合，实跑可用半角）。
 * import 自 ../../dist/governance/events.js；全部注入时钟，零真实等待、零网络，完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentosBus, BUS_CHANNELS, BUS_RING_CAPACITY } from '../../dist/governance/events.js';

/** 注入时钟 harness：t 手动推进。 */
function harness(start = 1000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
  };
}

/** 收集器：handler 把事件推进数组。 */
function collector() {
  const got = [];
  return { got, fn: (e) => got.push(e) };
}

// ---------- 1 频道注册表 ----------

test('BUS_CHANNELS：恰 8 频道、内容与顺序精确（§29.4-1 收拢面；v0.12.0 +control）', () => {
  assert.deepEqual([...BUS_CHANNELS], ['gateway', 'console', 'mem', 'budget', 'reconcile', 'sentinel', 'taskmgr', 'control']);
  assert.equal(BUS_CHANNELS.length, 8);
});

test('BUS_RING_CAPACITY = 512（§29.4-1 有界重放容量字面值）', () => {
  assert.equal(BUS_RING_CAPACITY, 512);
});

// ---------- 2 事件形状 ----------

test('事件形状：t 由注入时钟打点、type 透传、data 有值落键、缺省不落键', () => {
  const ck = harness();
  const bus = new AgentosBus({ now: ck.now });
  const { got, fn } = collector();
  bus.subscribe('gateway:usage', fn);
  ck.advance(42);
  bus.publish('gateway', 'usage', { id: 'r1' });
  assert.equal(got.length, 1);
  assert.equal(got[0].type, 'usage');
  assert.equal(got[0].t, 1042); // 1000 + 42：publish 时总线打点
  assert.deepEqual(got[0].data, { id: 'r1' });
  bus.publish('gateway', 'usage'); // 无 data
  assert.equal(got[1].type, 'usage');
  assert.ok(!('data' in got[1]), 'data 缺省时不落键');
});

// ---------- 3/4/5 pattern 三态 ----------

test("精确 pattern 'gateway:usage'：只收该频道该类型，其余不收", () => {
  const bus = new AgentosBus({ now: () => 1 });
  const { got, fn } = collector();
  bus.subscribe('gateway:usage', fn);
  bus.publish('gateway', 'usage', 1);
  bus.publish('gateway', 'admission', 2); // 同频道异类型
  bus.publish('console', 'usage', 3);     // 异频道同类型
  assert.equal(got.length, 1);
  assert.equal(got[0].data, 1);
});

test("'gateway/*' 频道全收：gateway 全类型照收、其他频道不串台", () => {
  const bus = new AgentosBus({ now: () => 1 });
  const { got, fn } = collector();
  bus.subscribe('gateway/*', fn);
  bus.publish('gateway', 'usage', 1);
  bus.publish('gateway', 'circuit', 2);
  bus.publish('console', 'usage', 3);
  assert.equal(got.length, 2);
  assert.deepEqual(got.map((e) => e.data), [1, 2]);
});

test("'*/*' 全收：跨频道跨类型尽数投递", () => {
  const bus = new AgentosBus({ now: () => 1 });
  const { got, fn } = collector();
  bus.subscribe('*/*', fn);
  bus.publish('gateway', 'usage', 1);
  bus.publish('console', 'notify', 2);
  bus.publish('mem', 'reclaim', 3);
  bus.publish('budget', 'pause', 4);
  bus.publish('reconcile', 'stale', 5);
  bus.publish('sentinel', 'alert', 6);
  bus.publish('taskmgr', 'redlight', 7);
  assert.equal(got.length, 7);
});

// ---------- 6 非法输入响亮 ----------

test('非法 pattern subscribe 抛错；未知频道 publish 抛错', () => {
  const bus = new AgentosBus({ now: () => 1 });
  assert.throws(() => bus.subscribe('gateway', () => {}), /缺分隔符/);      // 无分隔符
  assert.throws(() => bus.subscribe('gateway/usage/x', () => {}));          // 两个斜杠
  assert.throws(() => bus.subscribe('gateway/usage', () => {}), /类型位必须是/);  // 斜杠形类型位必须 *
  assert.throws(() => bus.subscribe('nope:usage', () => {}), /未知频道/);
  assert.throws(() => bus.subscribe('gateway/', () => {}));                 // 空类型位
  assert.throws(() => bus.subscribe('*/usage', () => {}));                  // 频道通配必须配 *
  assert.throws(() => bus.subscribe('*:usage', () => {}));                  // 全收只支持 */*
  assert.throws(() => bus.subscribe('', () => {}));
  assert.throws(() => bus.subscribe(':usage', () => {}));                   // 空频道位
  assert.throws(() => bus.publish('nope', 'x'), /未知频道/);
});

// ---------- 7 重放环有界 ----------

test('重放环 512 有界：发布 613 条 → 环深恰 512，发布计数不受环裁剪影响', () => {
  const bus = new AgentosBus({ now: () => 1 });
  for (let i = 0; i < BUS_RING_CAPACITY + 101; i++) bus.publish('gateway', 'usage', i);
  const snap = bus.snapshot();
  assert.equal(snap.channels.gateway.ringDepth, BUS_RING_CAPACITY);
  assert.equal(snap.channels.gateway.published, BUS_RING_CAPACITY + 101);
  assert.equal(snap.published, BUS_RING_CAPACITY + 101);
});

// ---------- 8/9 since 补读 ----------

test('since 补读：只补 t > since 的历史，补完后进实时流（同一 handler）', () => {
  const ck = harness();
  const bus = new AgentosBus({ now: ck.now });
  bus.publish('gateway', 'usage', 'a'); // t=1000
  ck.advance(10);
  bus.publish('gateway', 'usage', 'b'); // t=1010
  ck.advance(10);
  bus.publish('gateway', 'usage', 'c'); // t=1020
  const { got, fn } = collector();
  bus.subscribe('gateway:usage', fn, { since: 1010 });
  assert.equal(got.length, 1);
  assert.equal(got[0].data, 'c'); // t=1010 本身不补（严格大于）
  ck.advance(5);
  bus.publish('gateway', 'usage', 'd'); // 实时流 t=1025
  assert.equal(got.length, 2);
  assert.equal(got[1].data, 'd');
});

test('since 补读受 pattern 过滤：类型不符的历史不补', () => {
  const bus = new AgentosBus({ now: () => 1 });
  bus.publish('gateway', 'usage', 'u');
  bus.publish('gateway', 'admission', 'a');
  bus.publish('gateway', 'usage', 'u2');
  const { got, fn } = collector();
  bus.subscribe('gateway:admission', fn, { since: 0 });
  assert.equal(got.length, 1);
  assert.equal(got[0].data, 'a');
});

test('since=0 补读即全量重放，时间升序（环新→旧、补放旧→新）', () => {
  const ck = harness();
  const bus = new AgentosBus({ now: ck.now });
  for (let i = 1; i <= 5; i++) {
    bus.publish('mem', 'reclaim', i);
    ck.advance(1);
  }
  const { got, fn } = collector();
  bus.subscribe('mem/*', fn, { since: 0 });
  assert.deepEqual(got.map((e) => e.data), [1, 2, 3, 4, 5]);
});

// ---------- 10 补放量有界 ----------

test('补放量有界 ≤ 512：两频道共 800 条历史、*/* since=0 恰补最近 512 条且升序', () => {
  const ck = harness(); // t 从 1000 起
  const bus = new AgentosBus({ now: ck.now });
  for (let i = 1; i <= 800; i++) {
    bus.publish(i % 2 === 0 ? 'gateway' : 'console', 'ev', i); // 首条 t=1000、末条 t=1799（步进 1）
    ck.advance(1);
  }
  const { got, fn } = collector();
  bus.subscribe('*/*', fn, { since: 0 });
  assert.equal(got.length, BUS_RING_CAPACITY);
  // 最近的 512 条 = t 1288..1799（1799-512+1=1288），升序投递
  assert.equal(got[0].t, 1288);
  assert.equal(got[got.length - 1].t, 1799);
  for (let i = 1; i < got.length; i++) assert.ok(got[i].t > got[i - 1].t, '升序');
  // 截掉的是最老的：t=1287 一条都不在
  assert.ok(!got.some((e) => e.t < 1288));
});

// ---------- 11/12 慢消费者隔离 ----------

test('慢消费者隔离：订阅者抛错不反噬发布方、不串染其他订阅者、隔离计数入快照', () => {
  const ck = harness();
  const bus = new AgentosBus({ now: ck.now });
  const bad = collector();
  const good = collector();
  bus.subscribe('console:notify', () => { throw new Error('bad subscriber'); });
  bus.subscribe('console:notify', good.fn);
  assert.doesNotThrow(() => bus.publish('console', 'notify', 'm1'));
  assert.doesNotThrow(() => bus.publish('console', 'notify', 'm2'));
  assert.equal(good.got.length, 2); // 好订阅者全量收到
  assert.deepEqual(good.got.map((e) => e.data), ['m1', 'm2']);
  const snap = bus.snapshot();
  assert.equal(snap.isolatedErrors, 2); // 逐次计数
  assert.equal(snap.published, 2);
});

test('补放中抛错同样被隔离计数，且补放不中断后续补放', () => {
  const bus = new AgentosBus({ now: () => 1 });
  bus.publish('mem', 'reclaim', 1);
  bus.publish('mem', 'reclaim', 2);
  bus.publish('mem', 'reclaim', 3);
  const seen = [];
  let n = 0;
  bus.subscribe('mem/*', (e) => {
    n++;
    seen.push(e.data);
    throw new Error('always');
  }, { since: 0 });
  assert.deepEqual(seen, [1, 2, 3]); // 每条都尝试（抛错不中断补放）
  assert.equal(bus.snapshot().isolatedErrors, 3);
  assert.equal(n, 3);
});

// ---------- 13 退订 ----------

test('退订：退订后不再收；退订函数幂等（重复调不炸）', () => {
  const bus = new AgentosBus({ now: () => 1 });
  const { got, fn } = collector();
  const off = bus.subscribe('budget:pause', fn);
  bus.publish('budget', 'pause', 1);
  assert.equal(got.length, 1);
  assert.doesNotThrow(() => { off(); off(); off(); });
  bus.publish('budget', 'pause', 2);
  assert.equal(got.length, 1);
  assert.equal(bus.snapshot().subscribers, 0);
});

// ---------- 14 dispose ----------

test('dispose：清环清订阅、publish/subscribe 安全 no-op、dispose 幂等、退订函数安全', () => {
  const ck = harness();
  const bus = new AgentosBus({ now: ck.now });
  const { got, fn } = collector();
  const off = bus.subscribe('sentinel/*', fn);
  bus.publish('sentinel', 'alert', 'x');
  bus.dispose();
  assert.doesNotThrow(() => bus.dispose()); // 幂等
  bus.publish('sentinel', 'alert', 'y');    // no-op 不炸
  assert.doesNotThrow(() => bus.subscribe('sentinel/*', fn)); // dispose 后订阅 no-op 化
  ck.advance(1);
  bus.publish('sentinel', 'alert', 'z');
  assert.equal(got.length, 1); // dispose 后零投递
  assert.doesNotThrow(() => { off(); });
  const snap = bus.snapshot();
  assert.equal(snap.disposed, true);
  assert.equal(snap.subscribers, 0);
  assert.equal(snap.published, 0);
  assert.equal(snap.channels.sentinel.ringDepth, 0);
});

// ---------- 15 snapshot 计数面 ----------

test('snapshot 计数面：七频道键齐、环深/订阅数（精确+通配都计）/发布数正确', () => {
  const bus = new AgentosBus({ now: () => 1 });
  bus.subscribe('gateway:usage', () => {});
  bus.subscribe('gateway/*', () => {});
  bus.subscribe('*/*', () => {});
  bus.publish('gateway', 'usage', 1);
  bus.publish('mem', 'reclaim', 2);
  const snap = bus.snapshot();
  assert.deepEqual(Object.keys(snap.channels), [...BUS_CHANNELS]);
  assert.equal(snap.subscribers, 3);
  assert.equal(snap.channels.gateway.subscribers, 3); // 精确 + gateway/* + */*
  assert.equal(snap.channels.mem.subscribers, 1);     // 只有 */*
  assert.equal(snap.channels.gateway.ringDepth, 1);
  assert.equal(snap.channels.gateway.published, 1);
  assert.equal(snap.channels.mem.published, 1);
  assert.equal(snap.channels.console.published, 0);
  assert.equal(snap.disposed, false);
});

// ---------- 16 重入与自退订 ----------

test('handler 内重入 publish：不死循环、新事件正常分发', () => {
  const bus = new AgentosBus({ now: () => 1 });
  const seen = [];
  bus.subscribe('taskmgr:redlight', (e) => {
    seen.push(e.data);
    if (e.data === 'first') bus.publish('taskmgr', 'redlight', 'second');
  });
  assert.doesNotThrow(() => bus.publish('taskmgr', 'redlight', 'first'));
  assert.deepEqual(seen, ['first', 'second']);
  assert.equal(bus.snapshot().published, 2);
});

test('handler 内退订自身：本帧仍收完当前事件、后续帧不再收', () => {
  const bus = new AgentosBus({ now: () => 1 });
  const seen = [];
  let off;
  off = bus.subscribe('reconcile:stale', (e) => {
    seen.push(e.data);
    off();
  });
  bus.publish('reconcile', 'stale', 1);
  bus.publish('reconcile', 'stale', 2);
  assert.deepEqual(seen, [1]);
});

// ---------- 18 重复订阅独立 ----------

test('同一 (pattern, handler) 重复 subscribe：两个独立订阅、各投一次', () => {
  const bus = new AgentosBus({ now: () => 1 });
  const seen = [];
  const fn = (e) => seen.push(e.data);
  bus.subscribe('console:notify', fn);
  bus.subscribe('console:notify', fn);
  bus.publish('console', 'notify', 'm');
  assert.deepEqual(seen, ['m', 'm']);
});

// ---------- 补放与停机交互 ----------

test('补放循环中 dispose：补放立即停止（dead 守卫）、实时流不再收', () => {
  const ck = harness();
  const bus = new AgentosBus({ now: ck.now });
  for (let i = 1; i <= 4; i++) {
    bus.publish('gateway', 'usage', i);
    ck.advance(1);
  }
  const seen = [];
  // 注：补放发生在 subscribe 返回之前，退订函数彼时尚不可得——补放中断的
  // 可达路径是 dispose（全订阅者置 dead，触发重放循环的 dead 守卫）。
  bus.subscribe('gateway:usage', (e) => {
    seen.push(e.data);
    if (e.data === 2) bus.dispose();
  }, { since: 0 });
  assert.deepEqual(seen, [1, 2]); // 补放到 2 即停，3/4 不投
  assert.doesNotThrow(() => bus.publish('gateway', 'usage', 5)); // dispose 后发布 no-op
  assert.deepEqual(seen, [1, 2]);
});
