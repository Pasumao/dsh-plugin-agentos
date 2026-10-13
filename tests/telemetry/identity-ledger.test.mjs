/**
 * identity-ledger.test.mjs — B3 身份台账测试（telemetry-notes §3 / §5.1 identities 段）
 *
 * 跑法：npm run build && node --test "tests/telemetry/"(glob 含通配，注释内不展开)
 * 时钟注入假时钟；事件全部经 GatewayEvents 手工 emit（scheduler 生产面按 §2.2 契约）。
 * 纯单元，无网络（纪律：本批测试不占端口段）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GatewayEvents } from '../../dist/gateway/events.js';
import { IdentityLedger } from '../../dist/gateway/identity-ledger.js';

function makeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
  };
}

/** admission 事件装配（identityKey 用 sha16 形态仿真，档位随键前缀）。 */
function admission(bus, over) {
  bus.emit('admission', {
    id: 'req-1',
    upstream: 'ds',
    action: 'queued',
    identityKey: 'hdr:aaaaaaaaaaaaaaaa',
    identityMode: 'hdr',
    ...over,
  });
}

/** usage 事件装配（canonical usage 默认 = M2 实测形态）。 */
function usage(bus, over) {
  bus.emit('usage', {
    id: 'req-1',
    upstream: 'ds',
    identityKey: 'hdr:aaaaaaaaaaaaaaaa',
    identityMode: 'hdr',
    stream: false,
    usage: { input: 181, output: 1, cacheRead: 768, cacheWrite: null, total: 950 },
    usagePresent: true,
    vendor: 'deepseek-flat',
    ttftMs: 33,
    simCache: null,
    ...over,
  });
}

test('全字段记账：queued/admitted/left 一条生命周期（E5 per-identity 行数据源）', () => {
  const ck = makeClock();
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger({ now: ck.now });
  ledger.attach(bus);
  admission(bus, { id: 'r1', action: 'queued' });
  admission(bus, { id: 'r1', action: 'admitted', queuedMs: 50 });
  admission(bus, { id: 'r1', action: 'left', outcome: 'ok' });
  const snap = ledger.snapshot();
  assert.equal(snap.tracked, 1);
  const v = snap.top[0];
  assert.equal(v.key, 'hdr:aaaaaaaaaaaaaaaa');
  assert.equal(v.mode, 'hdr');
  assert.equal(v.requests, 1); // 到达口径：queued 计 1
  assert.equal(v.admitted, 1);
  assert.equal(v.inFlight, 0); // admitted+1 / left−1 平衡
  assert.equal(v.outcomes.ok, 1);
  assert.equal(v.queueTimeout, 0);
  assert.equal(v.admissionTimeout, 0);
  assert.equal(v.backpressure, 0);
  assert.equal(v.absorbed429, 0);
  assert.equal(v.passthrough429, 0);
  assert.deepEqual(snap.modes, { ext: 0, hdr: 1, pfx: 0, rt: 0 });
});

test('queuedMs 排队样本聚合（可选扩展字段：queued/admitted 附 queuedMs 时累计）', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  admission(bus, { id: 'a', action: 'queued' });
  admission(bus, { id: 'a', action: 'admitted', queuedMs: 30 });
  admission(bus, { id: 'b', action: 'queued', identityKey: 'hdr:bbbbbbbbbbbbbbbb' });
  admission(bus, { id: 'b', action: 'admitted', queuedMs: 12, identityKey: 'hdr:bbbbbbbbbbbbbbbb' });
  const snap = ledger.snapshot();
  const byKey = new Map(snap.top.map((v) => [v.key, v]));
  assert.deepEqual(byKey.get('hdr:aaaaaaaaaaaaaaaa').queuedMs, { samples: 1, total: 30 });
  assert.deepEqual(byKey.get('hdr:bbbbbbbbbbbbbbbb').queuedMs, { samples: 1, total: 12 });
});

test('timeout 按 code 分流：QUEUE_TIMEOUT → queueTimeout，ADMISSION_TIMEOUT → admissionTimeout', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  admission(bus, { id: 'a', action: 'timeout', code: 'QUEUE_TIMEOUT' });
  admission(bus, { id: 'a', action: 'timeout', code: 'ADMISSION_TIMEOUT' });
  admission(bus, { id: 'a', action: 'timeout' }); // 缺 code 保守归准入超时
  const v = ledger.snapshot().top[0];
  assert.equal(v.queueTimeout, 1);
  assert.equal(v.admissionTimeout, 2);
});

test('backpressure 到达口径：requests+1、backpressure+1、modes 也计（含被拒数，§3）', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  admission(bus, { id: 'a', action: 'backpressure', identityKey: 'pfx:cccccccccccccccc', identityMode: 'pfx' });
  const snap = ledger.snapshot();
  const v = snap.top[0];
  assert.equal(v.requests, 1);
  assert.equal(v.backpressure, 1);
  assert.equal(snap.modes.pfx, 1); // 到达口径含背压拒绝（与入队口径可差被拒数）
});

test('status429：absorbed/passthrough 分计（身份走可选扩展字段）', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  bus.emit('status429', {
    id: 'a', upstream: 'ds', action: 'absorbed', attempt: 1, retryAfterMs: 200,
    identityKey: 'hdr:aaaaaaaaaaaaaaaa', identityMode: 'hdr',
  });
  bus.emit('status429', {
    id: 'a', upstream: 'ds', action: 'absorbed', attempt: 2, retryAfterMs: 100,
    identityKey: 'hdr:aaaaaaaaaaaaaaaa', identityMode: 'hdr',
  });
  bus.emit('status429', {
    id: 'a', upstream: 'ds', action: 'passthrough', attempt: 3, retryAfterMs: null,
    identityKey: 'hdr:aaaaaaaaaaaaaaaa', identityMode: 'hdr',
  });
  const v = ledger.snapshot().top[0];
  assert.equal(v.absorbed429, 2);
  assert.equal(v.passthrough429, 1);
});

test('status429 缺身份字段：跳过 per-identity 记账（不造合成身份桶）', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  bus.emit('status429', { id: 'a', upstream: 'ds', action: 'absorbed', attempt: 1, retryAfterMs: null });
  const snap = ledger.snapshot();
  assert.equal(snap.tracked, 0);
  assert.equal(snap.top.length, 0);
});

test('usage：tokens 按 canonical 逐列累计、usageRequests/usageAbsent（outcomes 无关）', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  usage(bus, { id: 'u1' });
  usage(bus, { id: 'u2', usage: { input: 19, output: 2, cacheRead: 32, cacheWrite: 4, total: 57 } });
  usage(bus, { id: 'u3', usage: null, usagePresent: false, vendor: 'unknown' }); // §5.11-3
  const v = ledger.snapshot().top[0];
  assert.equal(v.usageRequests, 3);
  assert.equal(v.usageAbsent, 1);
  assert.deepEqual(v.tokens, { input: 200, output: 3, cacheRead: 800, cacheWrite: 4 });
  assert.equal(v.outcomes.ok, undefined); // usage 与 outcomes 无关
  assert.equal(v.inFlight, 0); // usage 不动 inFlight
});

test('inFlight 平衡与封底：多请求并发、left 恰一次归零；多余 left 封 0 不击穿', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  for (let i = 0; i < 5; i++) {
    admission(bus, { id: `r${i}`, action: 'queued' });
    admission(bus, { id: `r${i}`, action: 'admitted', queuedMs: 1 });
  }
  assert.equal(ledger.snapshot().top[0].inFlight, 5);
  for (let i = 0; i < 5; i++) admission(bus, { id: `r${i}`, action: 'left', outcome: 'ok' });
  assert.equal(ledger.snapshot().top[0].inFlight, 0);
  admission(bus, { id: 'rx', action: 'left', outcome: 'aborted' }); // 脏 left
  assert.equal(ledger.snapshot().top[0].inFlight, 0); // 封 0
  assert.equal(ledger.snapshot().top[0].outcomes.aborted, 1);
});

test('容量 1024 驱逐：lastSeen 最旧出账（高请求身份不豁免）', () => {
  const ck = makeClock();
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger({ now: ck.now });
  ledger.attach(bus);
  const key = (n) => `hdr:${String(n).padStart(16, '0')}`;
  // key0 攒 10 个请求（若在场必居 top 首位），随后灌满 1024 容量
  for (let i = 0; i < 10; i++) admission(bus, { id: `hot${i}`, action: 'queued', identityKey: key(0) });
  for (let n = 1; n <= 1023; n++) {
    ck.advance(1);
    admission(bus, { id: `q${n}`, action: 'queued', identityKey: key(n) });
  }
  ck.advance(1);
  admission(bus, { id: 'overflow', action: 'queued', identityKey: key(1024) }); // 第 1025 个
  const snap = ledger.snapshot();
  assert.equal(snap.tracked, 1024); // 容量恒有界
  assert.notEqual(snap.top[0].key, key(0)); // key0 lastSeen 最旧 → 被逐（请求多不豁免）
  assert.equal(snap.top[0].requests, 1); // top 首位只剩 1 请求的普通身份
});

test('容量 1024 驱逐：lastSeen 再触碰续命——旧键刚被 touch 则逐次旧者', () => {
  const ck = makeClock();
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger({ now: ck.now });
  ledger.attach(bus);
  const key = (n) => `hdr:${String(n).padStart(16, '0')}`;
  for (let i = 0; i < 10; i++) admission(bus, { id: `hot${i}`, action: 'queued', identityKey: key(0) });
  for (let n = 1; n <= 1023; n++) {
    ck.advance(1);
    admission(bus, { id: `q${n}`, action: 'queued', identityKey: key(n) });
  }
  ck.advance(1);
  admission(bus, { id: 'rehot', action: 'queued', identityKey: key(0) }); // key0 续命
  ck.advance(1);
  admission(bus, { id: 'overflow', action: 'queued', identityKey: key(1024) }); // 逐 key1（新最旧）
  const snap = ledger.snapshot();
  assert.equal(snap.tracked, 1024);
  assert.equal(snap.top[0].key, key(0)); // 续命成功：11 个请求仍居首
  assert.equal(snap.top[0].requests, 11);
});

test('top-16：按请求数降序取前 16（同数按键名升序，确定性）', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  for (let n = 0; n < 18; n++) {
    const key = `hdr:${String(n).padStart(16, '0')}`;
    const times = n < 17 ? 18 - n : 1; // key0=18 … key16=1，key17=1
    for (let i = 0; i < times; i++) {
      admission(bus, { id: `r${n}_${i}`, action: 'queued', identityKey: key });
    }
  }
  const top = ledger.snapshot().top;
  assert.equal(top.length, 16);
  assert.equal(top[0].requests, 18);
  assert.equal(top[15].requests, 3);
  for (let i = 1; i < 16; i++) assert.ok(top[i - 1].requests >= top[i].requests);
});

test('queuedProvider 注入：快照时刻实时排队数（公平可见性 seam，§3）', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  admission(bus, { id: 'a', action: 'queued', identityKey: 'hdr:aaaaaaaaaaaaaaaa' });
  admission(bus, { id: 'b', action: 'queued', identityKey: 'hdr:bbbbbbbbbbbbbbbb' });
  const queued = new Map([['hdr:aaaaaaaaaaaaaaaa', 3], ['hdr:bbbbbbbbbbbbbbbb', 0]]);
  const snap = ledger.snapshot((k) => queued.get(k) ?? 0);
  const byKey = new Map(snap.top.map((v) => [v.key, v]));
  assert.equal(byKey.get('hdr:aaaaaaaaaaaaaaaa').queued, 3);
  assert.equal(byKey.get('hdr:bbbbbbbbbbbbbbbb').queued, 0);
  // 不注入 → 恒 0
  assert.equal(ledger.snapshot().top[0].queued, 0);
});

test('attach 幂等：重复挂载不重复记账；rt 档键前缀推导兜底', () => {
  const bus = new GatewayEvents();
  const ledger = new IdentityLedger();
  ledger.attach(bus);
  ledger.attach(bus);
  admission(bus, { id: 'a', action: 'queued' });
  assert.equal(ledger.snapshot().top[0].requests, 1);
  // status429 载荷无档位字段：新身份按键前缀 rt: 推导
  bus.emit('status429', {
    id: 'b', upstream: 'ds', action: 'passthrough', attempt: 1, retryAfterMs: null,
    identityKey: 'rt:127.0.0.1',
  });
  const snap = ledger.snapshot();
  const byKey = new Map(snap.top.map((v) => [v.key, v]));
  assert.equal(byKey.get('rt:127.0.0.1').mode, 'rt');
  assert.equal(byKey.get('rt:127.0.0.1').passthrough429, 1);
  assert.equal(snap.modes.rt, 0); // rt 键无到达（429 不计 requests），档位计数仍 0
});
