/**
 * tests/telemetry/shadow-telemetry.test.mjs — A2 影子遥测单测（telemetry-notes §9，
 * src/gateway/shadow-telemetry.ts）。
 *
 * 验证（§9 尾测试清单）：fan-out 分桶、窗口过期惰性关窗、塌缩率、并发轨迹环形
 * 有界（事件流重放 1s 栅格）、enforce 零采集、loop tax 只引用不重造、
 * 开窗 ≤1024 防爆、到达口径含 backpressure、剖面深拷贝 JSON 可序列化。
 * 全程注入假时钟——绝无 setInterval（§9 纪律）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ShadowTelemetry } from '../../dist/gateway/shadow-telemetry.js';
import { GatewayEvents } from '../../dist/gateway/events.js';

/** 假时钟 + 带事件流的标准夹具。 */
function fixture({ shadow = true, loopLagSource } = {}) {
  const state = { t: 1_000_000 };
  const events = new GatewayEvents();
  const tel = new ShadowTelemetry({
    shadow,
    loopLagSource,
    clock: () => state.t,
  });
  tel.attach(events);
  return {
    tel, events,
    now: () => state.t,
    advance: (ms) => { state.t += ms },
    /** 发一条 admission 事件（action/identityKey/identityMode 可配）。 */
    emit(action, key, mode = 'pfx', id = '') {
      events.emit('admission', {
        id: id || `${action}-${Math.random().toString(36).slice(2, 8)}`,
        upstream: 'u1',
        action,
        identityKey: key,
        identityMode: mode,
      });
    },
  };
}

test('shadow: fan-out 分桶——同 key 5s 窗到达数落 1 / 2-4 / 5-9 / 10+ 四桶', () => {
  const fx = fixture();
  for (let i = 0; i < 1; i++) fx.emit('queued', 'A');
  for (let i = 0; i < 3; i++) fx.emit('queued', 'B');
  for (let i = 0; i < 5; i++) fx.emit('queued', 'C');
  for (let i = 0; i < 12; i++) fx.emit('queued', 'D');
  const p = fx.tel.profile();
  assert.deepEqual(p.fanout.histogram, { '1': 1, '2-4': 1, '5-9': 1, '10+': 1 });
  assert.equal(p.fanout.activeWindows, 4);
  assert.equal(p.fanout.windowMs, 5000);
  assert.equal(p.shadow, true);
});

test('shadow: 到达口径 = queued + backpressure（背压拒绝也算分母），admitted 不算到达', () => {
  const fx = fixture();
  fx.emit('queued', 'A');
  fx.emit('backpressure', 'A');
  fx.emit('admitted', 'A');
  const p = fx.tel.profile();
  assert.deepEqual(p.fanout.histogram, { '1': 0, '2-4': 1, '5-9': 0, '10+': 0 }, '两次到达合并为一个 2-4 桶');
  assert.equal(p.prefixCollapse.samples, 2, '塌缩率分母同为到达口径');
});

test('shadow: 窗口过期惰性关窗——静默 5s 后读数即全量（零残余、零定时器）', () => {
  const fx = fixture();
  for (let i = 0; i < 10; i++) fx.emit('queued', 'A');
  fx.advance(5000); // 龄期 ≥ windowMs
  const p = fx.tel.profile();
  assert.deepEqual(p.fanout.histogram, { '1': 0, '2-4': 0, '5-9': 0, '10+': 0 }, '过期窗不计入分桶');
  assert.equal(p.fanout.activeWindows, 0);
  assert.equal(p.prefixCollapse.samples, 10, '塌缩率是容量滚动窗（无时间维）——静默不清零');
  // 过期后新到达开新窗，从零计数
  fx.emit('queued', 'A');
  const p2 = fx.tel.profile();
  assert.deepEqual(p2.fanout.histogram, { '1': 1, '2-4': 0, '5-9': 0, '10+': 0 });
});

test('shadow: 窗内滑动——5s 边界内的到达持续累计，跨边界的老到达滑出', () => {
  const fx = fixture();
  fx.emit('queued', 'A'); // t=0
  fx.advance(4000);
  fx.emit('queued', 'A'); // t=4000（与首达同窗）
  let p = fx.tel.profile();
  assert.deepEqual(p.fanout.histogram['2-4'], 1);
  fx.advance(1500); // t=5500：首达（t=0）滑出，次达（t=4000）仍在
  p = fx.tel.profile();
  assert.deepEqual(p.fanout.histogram['1'], 1, '滑窗：只剩 1 条在窗内');
});

test('shadow: 塌缩率——pfx 档去重数 / 总请求数，hdr 档只进分母', () => {
  const fx = fixture();
  for (let i = 0; i < 5; i++) fx.emit('queued', 'pfx:k1', 'pfx');
  for (let i = 0; i < 5; i++) fx.emit('queued', 'pfx:k2', 'pfx');
  for (let i = 0; i < 5; i++) fx.emit('queued', 'hdr:h1', 'hdr');
  const p = fx.tel.profile();
  assert.equal(p.prefixCollapse.windowSize, 256);
  assert.equal(p.prefixCollapse.samples, 15);
  assert.equal(p.prefixCollapse.distinctPfxKeys, 2);
  assert.ok(Math.abs(p.prefixCollapse.collapseRate - 2 / 15) < 1e-12, '去重数/总数');
});

test('shadow: 塌缩率滚动 256 窗——老记录滑出，samples 封顶', () => {
  const fx = fixture();
  for (let i = 0; i < 300; i++) fx.emit('queued', `pfx:k${i}`, 'pfx');
  let p = fx.tel.profile();
  assert.equal(p.prefixCollapse.samples, 256, '滚动窗容量 256');
  assert.equal(p.prefixCollapse.distinctPfxKeys, 256, '最近 256 条各不相同');
  // 再来 256 条全同 key：把旧记录全部挤出 → 窗内只剩 1 个去重键
  for (let i = 0; i < 256; i++) fx.emit('queued', 'pfx:same', 'pfx');
  p = fx.tel.profile();
  assert.equal(p.prefixCollapse.samples, 256);
  assert.equal(p.prefixCollapse.distinctPfxKeys, 1, '高度塌缩形态');
  assert.ok(Math.abs(p.prefixCollapse.collapseRate - 1 / 256) < 1e-12, '趋 0 = 高度塌缩');
});

test('shadow: 并发轨迹——事件流重放 1s 栅格（admitted +1 / left −1），inFlightNow 收口', () => {
  const fx = fixture();
  fx.emit('admitted', 'x'); // t=0：在途 1
  fx.advance(1000);
  fx.emit('admitted', 'y'); // t=1s：在途 2
  fx.advance(1000);
  fx.emit('admitted', 'z'); // t=2s：在途 3
  fx.advance(1000);
  fx.emit('left', 'y'); // t=3s：在途 3 → 2
  fx.advance(2000); // t=5s 读剖面
  const p = fx.tel.profile();
  assert.equal(p.trajectory.intervalMs, 1000);
  assert.equal(p.trajectory.spanMs, 300_000);
  assert.equal(p.trajectory.values.length, 300, '环形 300 点');
  assert.equal(p.trajectory.inFlightNow, 2, '在途口径 = admitted−left 推导');
  // 栅格重放：horizonStart = t-299s；事件全在最后 5s，每格至多一步
  const v = p.trajectory.values;
  assert.equal(v[0], 0, '视野前段无事件、基线 0');
  assert.equal(v[v.length - 6], 1, 't=0 栅格：首个 admitted');
  assert.equal(v[v.length - 4], 3, 't=2s 栅格：3 个 admitted 全计入');
  assert.equal(v[v.length - 3], 2, 't=3s 栅格：left 生效');
  assert.equal(v[v.length - 1], 2, '读时在途收口 = inFlightNow');
  for (let i = 1; i < v.length; i++) {
    assert.ok(v[i] >= v[i - 1] - 1 && v[i] <= v[i - 1] + 1, '相邻栅格步进 ≤1（增量重放无跳变）');
  }
});

test('shadow: 轨迹环形有界——400s 连续事件只保留最近 300 点，重放仍精确收口', () => {
  const fx = fixture();
  // t=0..399s 每秒一个 admitted；t=350s/360s/370s 各补一个 left
  for (let s = 0; s < 400; s++) {
    fx.emit('admitted', `k${s}`);
    fx.advance(1000);
    if (s === 350 || s === 360 || s === 370) fx.emit('left', `k${s}`);
  }
  const p = fx.tel.profile(); // 读时 t≈400s
  const v = p.trajectory.values;
  assert.equal(v.length, 300, '环形 300 点有界');
  assert.equal(p.trajectory.inFlightNow, 400 - 3, '在途计数恒平衡');
  // 视野 = 101s..400s：基线 = 视野前 admitted（s=0..100 共 101）− 视野前 left（0）= 101
  assert.equal(v[0], 101 + 1, '首个栅格（101s）已计入 101s 前的 admitted');
  assert.equal(v[v.length - 1], 397, '收口 = inFlightNow');
  assert.ok(Math.min(...v) >= 0, '全程非负');
});

test('shadow: enforce 零采集——shadow:false attach 不订阅、事件灌入后剖面恒空', () => {
  const fx = fixture({ shadow: false });
  assert.equal(fx.tel.profile().shadow, false);
  for (let i = 0; i < 50; i++) {
    fx.emit('queued', 'A');
    fx.emit('admitted', 'A');
    fx.emit('left', 'A');
  }
  const p = fx.tel.profile();
  assert.deepEqual(p.fanout.histogram, { '1': 0, '2-4': 0, '5-9': 0, '10+': 0 });
  assert.equal(p.fanout.activeWindows, 0);
  assert.equal(p.prefixCollapse.samples, 0);
  assert.deepEqual(p.trajectory.values, []);
  assert.equal(p.trajectory.inFlightNow, 0, 'admitted/left 未被记录');
  assert.equal(p.loopTaxMs, null, 'enforce 态不引用 loopLagSource（零开销双保险）');
});

test('shadow: loop tax 只引用不重造——loopLagSource 直通，逐次读取', () => {
  let lag = 42;
  const fx = fixture({ loopLagSource: () => lag });
  assert.equal(fx.tel.profile().loopTaxMs, 42);
  lag = 7;
  assert.equal(fx.tel.profile().loopTaxMs, 7, '每次 profile 直通源现值（不缓存不重造）');
  const fxNull = fixture({ loopLagSource: () => null });
  assert.equal(fxNull.tel.profile().loopTaxMs, null);
  const fxNone = fixture();
  assert.equal(fxNone.tel.profile().loopTaxMs, null, '缺省源 → null');
});

test('shadow: 开窗 ≤1024 防爆——2000 个不同 key 只保留 1024 个活跃窗', () => {
  const fx = fixture();
  for (let i = 0; i < 2000; i++) fx.emit('queued', `burst:${i}`);
  const p = fx.tel.profile();
  assert.equal(p.fanout.activeWindows, 1024, '开窗上限（§9.1-①）');
  const total = p.fanout.histogram['1'] + p.fanout.histogram['2-4'] + p.fanout.histogram['5-9'] + p.fanout.histogram['10+'];
  assert.equal(total, 1024, '分桶总和 = 活跃窗数');
});

test('shadow: 剖面是深拷贝且 JSON 可序列化——改返回值不污染内部状态', () => {
  const fx = fixture();
  fx.emit('queued', 'A');
  const p1 = fx.tel.profile();
  p1.fanout.histogram['1'] = 999;
  p1.trajectory.values.push(12345);
  p1.prefixCollapse.samples = -1;
  const p2 = fx.tel.profile();
  assert.equal(p2.fanout.histogram['1'], 1, '直方深拷贝');
  assert.equal(p2.trajectory.values.length, 300, '轨迹数组深拷贝');
  assert.equal(p2.prefixCollapse.samples, 1);
  assert.doesNotThrow(() => JSON.stringify(p2), '纯数据、JSON 可序列化');
});

test('shadow: dispose 解挂后不再消费事件（随网关 dispose）', () => {
  const fx = fixture();
  fx.emit('queued', 'A');
  fx.tel.dispose();
  fx.emit('queued', 'A');
  const p = fx.tel.profile();
  assert.equal(p.fanout.histogram['1'], 1, 'dispose 前的那次到达仍在');
  assert.equal(p.fanout.histogram['2-4'], 0, 'dispose 后的事件不进入剖面');
});

test('shadow: attach 幂等——重复挂载不双计', () => {
  const state = { t: 0 };
  const events = new GatewayEvents();
  const tel = new ShadowTelemetry({ shadow: true, clock: () => state.t });
  tel.attach(events);
  events.emit('admission', { id: '1', upstream: 'u', action: 'queued', identityKey: 'k', identityMode: 'pfx' });
  tel.attach(events); // 重挂：解旧再挂新
  events.emit('admission', { id: '2', upstream: 'u', action: 'queued', identityKey: 'k', identityMode: 'pfx' });
  const p = tel.profile();
  assert.equal(p.fanout.histogram['2-4'], 1, '只挂一份，两次到达入同窗');
  tel.dispose();
});
