/**
 * cache-telemetry.test.mjs — C10 缓存遥测测试（telemetry-notes §4.1 / §5.1 cache 段）
 *
 * 跑法：npm run build && node --test "tests/telemetry/"(glob 含通配，注释内不展开)
 * 时钟注入假时钟；usage / cache(observe) 事件经 GatewayEvents 手工 emit。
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

/** usage 事件装配：canonical usage 由 cacheRead/input 拼装（simCache 模拟 mock 旁路头）。 */
function usageEvent(bus, { upstream = 'u1', mode = 'hdr', cacheRead = null, input = 100, simCache = null } = {}) {
  bus.emit('usage', {
    id: `r-${Math.random()}`,
    upstream,
    identityKey: `hdr:aaaaaaaaaaaaaaaa`,
    identityMode: mode,
    stream: false,
    usage: cacheRead === null ? { input, output: 1, cacheRead: null, cacheWrite: null, total: input + 1 } : { input, output: 1, cacheRead, cacheWrite: null, total: input + cacheRead + 1 },
    usagePresent: true,
    vendor: cacheRead === null ? 'openai-plain' : 'deepseek-flat',
    ttftMs: 30,
    simCache,
  });
}

/** 挂好事件的遥测器 + 事件收集器。 */
function setup(opts = {}) {
  const ck = makeClock();
  const bus = new GatewayEvents();
  const ct = new CacheTelemetry({ clock: ck.now, ...opts });
  ct.attach(bus);
  const alerts = [];
  const churns = [];
  const observes = [];
  bus.on('cache', (p) => {
    if (p.kind === 'alert') alerts.push(p);
    else observes.push(p);
  });
  bus.on('cache_churn', (p) => churns.push(p));
  return { ck, bus, ct, alerts, churns, observes };
}

test('快照回显构造参数（§5.4 配置核对）：默认 30×10s=5min、dropRatio 0.5、minSamples 8', () => {
  const { ct } = setup();
  const snap = ct.snapshot();
  assert.equal(snap.windowMs, 300000);
  assert.equal(snap.bucketMs, 10000);
  assert.equal(snap.bucketCount, 30);
  assert.equal(snap.dropRatio, 0.5);
  assert.equal(snap.minSamples, 8);
  assert.deepEqual(snap.alerting, []);
  assert.equal(snap.migrations.total, 0);
});

test('自定义参数全注入并回显（§4.1「§14 cacheTelemetry 可配」）', () => {
  const { ct } = setup({ bucketMs: 1000, bucketCount: 12, dropRatio: 0.3, minSamples: 2 });
  const snap = ct.snapshot();
  assert.equal(snap.windowMs, 12000);
  assert.equal(snap.bucketMs, 1000);
  assert.equal(snap.dropRatio, 0.3);
  assert.equal(snap.minSamples, 2);
});

test('命中率主口径 = cachedTokens/promptTokens（token 加权，§16-M6）', () => {
  const { ck, bus, ct } = setup();
  usageEvent(bus, { upstream: 'u1', cacheRead: 40, input: 10 }); // t=0：prompt=50
  ck.advance(1000);
  usageEvent(bus, { upstream: 'u1', cacheRead: 50, input: 50 }); // t=1000：prompt=100
  const v = ct.snapshot().upstreams.u1;
  assert.equal(v.samples, 2);
  assert.equal(v.hits, 2);
  assert.equal(v.cachedTokens, 90);
  assert.equal(v.promptTokens, 150); // 分母 = input+cacheRead = 完整 prompt
  assert.ok(Math.abs(v.hitRate - 90 / 150) < 1e-12);
  assert.equal(v.recentSamples, 2); // 同窗（30×10s）内 recent=近 3 桶全含
  assert.ok(Math.abs(v.recentHitRate - 0.6) < 1e-12);
  assert.equal(v.alert.active, false);
});

test('环形滚动：同槽跨期写入自动清零（§4.1），旧期数据出窗', () => {
  const { ck, bus, ct } = setup({ bucketMs: 1000 });
  usageEvent(bus, { upstream: 'u1', cacheRead: 100, input: 0 }); // t=0：period 0 → slot 0
  ck.advance(30000);
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 }); // t=30000：period 30 → slot 0 清零重写
  const v = ct.snapshot().upstreams.u1;
  assert.equal(v.samples, 1); // 旧样本已随槽清零出窗
  assert.equal(v.cachedTokens, 0);
  assert.equal(v.promptTokens, 100);
  assert.equal(v.hits, 0);
  assert.ok(Math.abs(v.hitRate - 0) < 1e-12);
});

test('头源退化：无 token 分母（仅 x-sim-cache 头）→ 命中率 = hits/samples', () => {
  const { ck, bus, ct } = setup();
  usageEvent(bus, { upstream: 'u1', cacheRead: null, simCache: 'HIT' }); // t=0
  ck.advance(1000);
  usageEvent(bus, { upstream: 'u1', cacheRead: null, simCache: 'MISS' }); // t=1000
  const v = ct.snapshot().upstreams.u1;
  assert.equal(v.samples, 2);
  assert.equal(v.hits, 1);
  assert.equal(v.promptTokens, 0); // 头源不带 token 数 → token 分母恒 0
  assert.ok(Math.abs(v.hitRate - 0.5) < 1e-12);
});

test('样本判定：完全无缓存信号（openai-plain 且无头）不入样、不稀释命中率', () => {
  const { bus, ct } = setup();
  usageEvent(bus, { upstream: 'u1', cacheRead: null, simCache: null });
  const snap = ct.snapshot();
  assert.equal(snap.upstreams.u1, undefined); // 无样本即无 upstream 环
  assert.deepEqual(snap.alerting, []);
  assert.equal(snap.byIdentityClass.hdr.samples, 0);
  assert.equal(snap.byIdentityClass.hdr.hitRate, null);
});

test('byIdentityClass：档位各一套环（E6：头档 vs 前缀档对照）', () => {
  const { ck, bus, ct } = setup();
  usageEvent(bus, { upstream: 'u1', mode: 'hdr', cacheRead: 50, input: 50 });
  ck.advance(1000);
  usageEvent(bus, { upstream: 'u1', mode: 'pfx', cacheRead: 0, input: 100 });
  const snap = ct.snapshot();
  assert.ok(Math.abs(snap.byIdentityClass.hdr.hitRate - 0.5) < 1e-12);
  assert.equal(snap.byIdentityClass.hdr.samples, 1);
  assert.equal(snap.byIdentityClass.pfx.hitRate, 0);
  assert.equal(snap.byIdentityClass.pfx.promptTokens, 100);
  assert.equal(snap.byIdentityClass.ext.samples, 0); // 未用档位恒零
});

test('observe 事件生产（§2.2）：usage 入样即发一条，且自产 observe 不重复入样', () => {
  const { bus, ct, observes } = setup();
  usageEvent(bus, { upstream: 'u1', cacheRead: 40, input: 10 });
  assert.equal(observes.length, 1);
  assert.equal(observes[0].kind, 'observe');
  assert.equal(observes[0].upstream, 'u1');
  assert.equal(observes[0].source, 'usage');
  assert.equal(observes[0].hit, true);
  assert.equal(observes[0].cachedTokens, 40);
  assert.equal(observes[0].identityMode, 'hdr');
  assert.equal(ct.snapshot().upstreams.u1.samples, 1); // 自产 observe 被再入防护跳过
});

test('外部注入 observe 事件照常入样（头源形态）', () => {
  const { bus, ct } = setup();
  bus.emit('cache', {
    kind: 'observe', upstream: 'u2', source: 'header', hit: true,
    cachedTokens: null, promptTokens: null, identityMode: 'rt',
  });
  const v = ct.snapshot().upstreams.u2;
  assert.equal(v.samples, 1);
  assert.equal(v.hits, 1);
});

test('骤降触发：近 3 桶 < 前 6 桶×(1−0.5) 且近窗样本 ≥ minSamples → alert（上升沿一次）', () => {
  const { ck, bus, ct, alerts } = setup({ bucketMs: 1000, minSamples: 2 });
  // 基线：t=5000（period 5，落入前窗 [0,5]）3 条全命中
  ck.advance(5000);
  for (let i = 0; i < 3; i++) usageEvent(bus, { upstream: 'u1', cacheRead: 100, input: 0 });
  ck.advance(3400); // t=8400（period 8，近窗 [6,8]）
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 }); // 样本 1：<minSamples 不告警
  assert.equal(alerts.length, 0);
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 }); // 样本 2：0 < 1.0×0.5 → 告警
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'alert');
  assert.equal(alerts[0].upstream, 'u1');
  assert.equal(alerts[0].dropRatio, 0.5);
  assert.ok(Math.abs(alerts[0].baselineRate - 1) < 1e-12);
  assert.equal(alerts[0].recentRate, 0);
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 }); // 持续恶化：sticky 不再发
  assert.equal(alerts.length, 1);
  const snap = ct.snapshot();
  assert.deepEqual(snap.alerting, ['u1']);
  const alert = snap.upstreams.u1.alert;
  assert.equal(alert.active, true);
  assert.equal(alert.count, 1); // 上升沿恰一次
  assert.ok(alert.since !== null);
  assert.ok(typeof alert.detail === 'string' && alert.detail.length > 0);
});

test('minSamples 防误报：近窗样本不足时同样掉幅不告警', () => {
  const { ck, bus, ct, alerts } = setup({ bucketMs: 1000, minSamples: 3 });
  ck.advance(5000);
  for (let i = 0; i < 3; i++) usageEvent(bus, { upstream: 'u1', cacheRead: 100, input: 0 });
  ck.advance(3400);
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 });
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 }); // 近窗 2 < 3
  assert.equal(alerts.length, 0);
  assert.deepEqual(ct.snapshot().alerting, []);
});

test('sticky-but-self-clearing：窗口滑出条件不成立即自灭（count 留痕），恢复后可再触发', () => {
  const { ck, bus, ct, alerts } = setup({ bucketMs: 1000, minSamples: 2 });
  ck.advance(5000);
  for (let i = 0; i < 3; i++) usageEvent(bus, { upstream: 'u1', cacheRead: 100, input: 0 });
  ck.advance(3400);
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 });
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 });
  assert.equal(alerts.length, 1);
  ck.advance(21300); // t=29700（period 29）：近窗 [27,29] 全空 → 快照惰性复评自灭
  let snap = ct.snapshot();
  assert.equal(snap.upstreams.u1.alert.active, false);
  assert.equal(snap.upstreams.u1.alert.since, null);
  assert.equal(snap.upstreams.u1.alert.count, 1); // 留痕不清零
  assert.deepEqual(snap.alerting, []);
  // 再来一轮同形骤降 → 第二次上升沿
  ck.advance(3000); // t=32700（period 32）补基线命中（下一轮前窗内）
  for (let i = 0; i < 3; i++) usageEvent(bus, { upstream: 'u1', cacheRead: 100, input: 0 });
  ck.advance(5500); // t=38200（period 38，近窗 [36,38]）
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 });
  usageEvent(bus, { upstream: 'u1', cacheRead: 0, input: 100 });
  assert.equal(alerts.length, 2);
  snap = ct.snapshot();
  assert.equal(snap.upstreams.u1.alert.count, 2);
  assert.deepEqual(snap.alerting, ['u1']);
});

test('snapshot 深拷贝：改写返回值不污染内部状态', () => {
  const { bus, ct } = setup();
  usageEvent(bus, { upstream: 'u1', cacheRead: 40, input: 10 });
  const a = ct.snapshot();
  a.upstreams.u1.samples = 999;
  a.alerting.push('ghost');
  const b = ct.snapshot();
  assert.equal(b.upstreams.u1.samples, 1);
  assert.deepEqual(b.alerting, []);
});
