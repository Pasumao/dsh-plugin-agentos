/**
 * keys.test.mjs — KeyPool 同 upstream 多 key 故障轮转池单测（§29.4-15 逐条锁定）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §29.4-15 / §14.2 / 任务书行为细则 1-7）：
 *   1  构造校验：空 keys throw / 重复 name throw        细则 7
 *   2  首选稳定：pick 反复同 key、成功不轮转            §29.4-15「只做故障轮转不做负载轮转」
 *   3  snapshot 形状：无 value、active 余 0、配置序     细则 6 + §14.2
 *   4  单 key 401：事件照发状态照记 pick 恒返回         细则 3
 *   5  单 key 429：同上 + activeCount 恒 1              细则 3
 *   6  单 key 永不全灭：无 EXHAUSTED / FAILOVER         细则 3
 *   7  首选 401 → DISABLED + FAILOVER（配置序下一）     细则 2/4
 *   8  已 disabled 再 401 幂等；非首选 401 不轮转       细则 5
 *   9  disabled 永不复活、pick 永久跳过                 细则 4
 *   10  环形轮转序：冷却者回绕后重新入列                细则 2
 *   11  429 冷却窗倒计时与到期惰性复活恰一次            细则 4
 *   12  复活不抢占首选（环形轮到才回归）                细则 4
 *   13  非首选 429：只 COOLDOWN 不轮转、activeCount 减  细则 5
 *   14  冷却中重复 429 幂等：不延长不重发               细则 5
 *   15  冷却中 401：升级永久停用、冷却窗清零            细则 4
 *   16  全灭（全冷却）：pick null + EXHAUSTED 恰一次    细则 1
 *   17  复活复位全灭旗标：再次全灭可再发                细则 1
 *   18  全停用全灭：末位无 FAILOVER、activeCount 0      细则 1/4
 *   19  activeCount = 可用数（sem 上限供数）            接口契约
 *   20  §14.2：事件/快照零 value 明文、零 value 字段    §14.2
 *   21  onSuccess 无操作（有意不做负载轮转）            §29.4-15
 *   22  未知 name 防御性忽略、状态零扰动                防御性
 *   23  事件形状：t=注入时钟、from/detail 字段          接口契约
 *   24  reviveMs 可配；非法值退默认 60000               接口契约
 *   25  EXHAUSTED 事件形状：key=首选位、detail 计数     细则 1
 *   26  构造防御：入参数组后续变更不影响池              细则 7 引申
 *
 * 运行：npm run build 后 `node --test "tests/keys/*.test.mjs"`（import 自 ../../dist/upstream/keys.js）。
 * 全部经注入时钟，零真实等待，完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyPool } from '../../dist/upstream/keys.js';

// ---------- 测试工具 ----------

const KEYS3 = [
  { name: 'K1', value: 'sk-v-1' },
  { name: 'K2', value: 'sk-v-2' },
  { name: 'K3', value: 'sk-v-3' },
];
const KEYS2 = [
  { name: 'K1', value: 'sk-v-1' },
  { name: 'K2', value: 'sk-v-2' },
];
const KEYS1 = [{ name: 'ONLY', value: 'sk-only-1' }];

/** 注入时钟 harness：t 手动推进；事件录制到数组供断言。 */
function harness(keys, opts = {}) {
  let t = 1000;
  const events = [];
  const pool = new KeyPool({
    now: () => t,
    onEvent: (e) => events.push(e),
    ...opts,
    keys,
  });
  return {
    pool,
    events,
    advance: (ms) => { t += ms; },
    time: () => t,
  };
}

// ---------- 1 构造校验（细则 7） ----------

test('构造校验：空 keys throw；重复 name throw（细则 7）', () => {
  assert.throws(() => new KeyPool({ keys: [], now: () => 0 }), /不能为空数组/);
  assert.throws(
    () => new KeyPool({ keys: [{ name: 'A', value: 'v1' }, { name: 'A', value: 'v2' }], now: () => 0 }),
    /name 重复/,
  );
});

test('构造防御：入参 keys 数组后续变更不影响池（value 只进内存拷贝，§14.2）', () => {
  const keys = [{ name: 'K1', value: 'sk-a' }, { name: 'K2', value: 'sk-b' }];
  const { pool } = harness(keys);
  keys[0].name = 'MUTATED';
  keys.pop();
  assert.equal(pool.pick().name, 'K1');
  assert.deepEqual(pool.snapshot().map((s) => s.name), ['K1', 'K2']);
});

// ---------- 2 首选稳定（§29.4-15 不做负载轮转） ----------

test('首选稳定：pick 反复返回配置序首选，喂 onSuccess 也不轮转；正常路径零事件', () => {
  const { pool, events } = harness(KEYS3);
  const seen = new Set();
  for (let i = 0; i < 5; i++) {
    const k = pool.pick();
    seen.add(k.name);
    pool.onSuccess(k.name);
  }
  assert.equal(seen.size, 1);
  assert.equal(pool.pick().name, 'K1'); // 配置序首个即首选
  assert.equal(events.length, 0);
});

// ---------- 3 snapshot 形状（细则 6 + §14.2） ----------

test('snapshot 形状：只有 name/state/cooldownRemainingMs 三键，active 余 0，配置序', () => {
  const { pool } = harness(KEYS3);
  const snap = pool.snapshot();
  assert.deepEqual(snap.map((s) => s.name), ['K1', 'K2', 'K3']);
  for (const s of snap) {
    assert.deepEqual(Object.keys(s).sort(), ['cooldownRemainingMs', 'name', 'state']);
    assert.equal(s.state, 'active');
    assert.equal(s.cooldownRemainingMs, 0);
    assert.ok(!('value' in s));
  }
});

// ---------- 4-6 单 key 逐位退化（细则 3） ----------

test('单 key 退化：401 事件照发状态照记，pick 恒返回唯一 key（细则 3）', () => {
  const { pool, events } = harness(KEYS1);
  pool.onAuthFailure('ONLY');
  const disabled = events.find((e) => e.type === 'KEY_DISABLED');
  assert.ok(disabled, 'KEY_DISABLED 照发');
  assert.equal(disabled.key, 'ONLY');
  const snap = pool.snapshot()[0];
  assert.equal(snap.state, 'disabled');
  assert.equal(snap.cooldownRemainingMs, 0);
  assert.equal(pool.pick().name, 'ONLY'); // 绝不返回 null
  assert.equal(pool.pick().value, 'sk-only-1');
  pool.onAuthFailure('ONLY'); // 幂等：不重复发
  assert.equal(events.filter((e) => e.type === 'KEY_DISABLED').length, 1);
});

test('单 key 退化：429 冷却照记但 pick 恒返回、activeCount 恒 1（sem 不缩水到 0，细则 3）', () => {
  const { pool, events, advance } = harness(KEYS1);
  pool.onRateLimited('ONLY');
  assert.ok(events.some((e) => e.type === 'KEY_COOLDOWN'));
  const snap = pool.snapshot()[0];
  assert.equal(snap.state, 'cooldown');
  assert.equal(snap.cooldownRemainingMs, 60000); // 默认 60s 复活窗
  assert.equal(pool.pick().name, 'ONLY');
  assert.equal(pool.activeCount(), 1); // 现状语义：sem 恒 1
  advance(60000);
  assert.equal(pool.snapshot()[0].state, 'active'); // 惰性复活照常
  assert.equal(pool.pick().name, 'ONLY');
});

test('单 key 退化：disabled+冷却叠加仍恒返回唯一 key，永不 EXHAUSTED / FAILOVER（细则 3）', () => {
  const { pool, events } = harness(KEYS1);
  pool.onRateLimited('ONLY');
  pool.onAuthFailure('ONLY');
  assert.equal(pool.pick().name, 'ONLY');
  assert.ok(!events.some((e) => e.type === 'KEY_POOL_EXHAUSTED'));
  assert.ok(!events.some((e) => e.type === 'KEY_FAILOVER')); // 单 key 无处可转
});

// ---------- 7-10 401/403 停用与轮转（细则 2/4/5） ----------

test('首选 401：DISABLED + FAILOVER（from=失败首选，key=配置序下一可用），轮转生效', () => {
  const { pool, events } = harness(KEYS3);
  pool.onAuthFailure('K1');
  const failover = events.find((e) => e.type === 'KEY_FAILOVER');
  assert.ok(failover, '应发 KEY_FAILOVER');
  assert.equal(failover.from, 'K1');
  assert.equal(failover.key, 'K2');
  assert.equal(failover.t, 1000); // 注入时钟
  assert.ok(events.some((e) => e.type === 'KEY_DISABLED' && e.key === 'K1'));
  assert.equal(pool.pick().name, 'K2');
  const snap = pool.snapshot();
  assert.equal(snap[0].state, 'disabled');
  assert.equal(snap[0].cooldownRemainingMs, 0); // disabled 恒 0（细则 6）
  assert.equal(snap[1].state, 'active');
});

test('幂等与非首选：已 disabled 再 401 无事件；非首选 401 只 DISABLED 不轮转（细则 5）', () => {
  const { pool, events } = harness(KEYS3);
  pool.onAuthFailure('K2'); // 非首选（首选 K1）
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'KEY_DISABLED');
  assert.equal(events[0].key, 'K2');
  assert.equal(pool.pick().name, 'K1'); // 首选不变
  pool.onAuthFailure('K2'); // 已 disabled：幂等
  assert.equal(events.length, 1);
});

test('disabled 永不复活：推进 10 倍冷却窗后仍 disabled，pick 永久跳过（细则 4）', () => {
  const { pool, events, advance } = harness(KEYS3);
  pool.onAuthFailure('K1');
  advance(600000);
  pool.pick();
  assert.equal(pool.snapshot()[0].state, 'disabled');
  assert.equal(events.filter((e) => e.type === 'KEY_REVIVED').length, 0);
  assert.equal(pool.pick().name, 'K2');
});

test('环形轮转序：K1→K2→K3；冷却者到期后按环形回绕重新入列（细则 2）', () => {
  const { pool, events, advance } = harness(KEYS3);
  pool.onRateLimited('K1'); // → K2
  pool.onRateLimited('K2'); // → K3
  assert.equal(pool.pick().name, 'K3');
  advance(60000); // K1 K2 复活
  pool.onRateLimited('K3'); // 从 K3 环形回绕 → K1
  const failovers = events.filter((e) => e.type === 'KEY_FAILOVER');
  assert.equal(failovers.length, 3);
  assert.equal(failovers[2].from, 'K3');
  assert.equal(failovers[2].key, 'K1');
  assert.equal(pool.pick().name, 'K1');
});

// ---------- 11-15 429 冷却与轮转（细则 2/4/5） ----------

test('429 冷却：倒计时随注入时钟递减，到期惰性复活恰一次 KEY_REVIVED（细则 4）', () => {
  const { pool, events, advance } = harness(KEYS3);
  pool.onRateLimited('K1');
  assert.equal(pool.snapshot()[0].cooldownRemainingMs, 60000);
  advance(30000);
  assert.equal(pool.snapshot()[0].cooldownRemainingMs, 30000);
  assert.equal(pool.snapshot()[0].state, 'cooldown');
  assert.equal(pool.pick().name, 'K2'); // 冷却中不可选
  advance(30000);
  assert.equal(pool.snapshot()[0].state, 'active'); // 恰到界复活
  assert.equal(pool.snapshot()[0].cooldownRemainingMs, 0);
  const revived = events.filter((e) => e.type === 'KEY_REVIVED');
  assert.equal(revived.length, 1);
  assert.equal(revived[0].key, 'K1');
  advance(60000);
  pool.snapshot();
  pool.pick();
  assert.equal(events.filter((e) => e.type === 'KEY_REVIVED').length, 1); // 仍一次
});

test('复活不抢占首选：K1 复活后 pick 仍 K2，K2 也失败才按环形轮到 K3（细则 4）', () => {
  const { pool, advance } = harness(KEYS3);
  pool.onRateLimited('K1'); // → K2
  assert.equal(pool.pick().name, 'K2');
  advance(60000); // K1 复活
  assert.equal(pool.pick().name, 'K2'); // 不抢占
  pool.onRateLimited('K2'); // K2 冷却 → 环形扫到 K3（K1 虽可用但序在后）
  assert.equal(pool.pick().name, 'K3');
});

test('非首选 429：只 KEY_COOLDOWN 不轮转，首选 pick 不变，activeCount 减员（细则 5）', () => {
  const { pool, events } = harness(KEYS3);
  pool.onRateLimited('K3');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'KEY_COOLDOWN');
  assert.equal(pool.pick().name, 'K1');
  assert.equal(pool.activeCount(), 2); // sem 上限供数：冷却者不计
});

test('冷却中重复 429 幂等：不延长冷却窗、不重发事件（细则 5）', () => {
  const { pool, events, advance } = harness(KEYS3);
  pool.onRateLimited('K1');
  advance(10000);
  pool.onRateLimited('K1'); // 冷却窗内杂散在途 429
  assert.equal(events.filter((e) => e.type === 'KEY_COOLDOWN').length, 1);
  assert.equal(pool.snapshot()[0].cooldownRemainingMs, 50000); // 未延长（60000-10000）
});

test('冷却中 401：升级永久停用（DISABLED、冷却窗清零、永不复活）；不二次 FAILOVER', () => {
  const { pool, events, advance } = harness(KEYS3);
  pool.onRateLimited('K1'); // → K2，K1 进冷却
  pool.onAuthFailure('K1'); // 冷却中鉴权死（已非首选：不再 FAILOVER）
  assert.ok(events.some((e) => e.type === 'KEY_DISABLED' && e.key === 'K1'));
  assert.equal(events.filter((e) => e.type === 'KEY_FAILOVER').length, 1);
  const s = pool.snapshot()[0];
  assert.equal(s.state, 'disabled');
  assert.equal(s.cooldownRemainingMs, 0);
  advance(60000);
  assert.equal(pool.snapshot()[0].state, 'disabled'); // 永不复活
});

// ---------- 16-18 全灭语义（细则 1） ----------

test('全灭（全冷却）：pick null + EXHAUSTED 恰一次，重复 pick 不重发（细则 1）', () => {
  const { pool, events } = harness(KEYS2);
  pool.onRateLimited('K1');
  pool.onRateLimited('K2');
  assert.equal(pool.pick(), null);
  assert.equal(events.filter((e) => e.type === 'KEY_POOL_EXHAUSTED').length, 1);
  assert.equal(pool.pick(), null);
  assert.equal(pool.pick(), null);
  assert.equal(events.filter((e) => e.type === 'KEY_POOL_EXHAUSTED').length, 1); // 仍一次
  assert.equal(pool.activeCount(), 0);
});

test('复活复位全灭旗标：任一复活即复位，再次全灭可再发 EXHAUSTED（细则 1）', () => {
  const { pool, events, advance } = harness(KEYS2);
  pool.onRateLimited('K1');
  pool.onRateLimited('K2');
  assert.equal(pool.pick(), null); // 第一次全灭
  advance(60000); // 双双复活（旗标复位）
  assert.equal(pool.pick().name, 'K2'); // 自首选位（K2）恢复
  pool.onRateLimited('K1');
  pool.onRateLimited('K2'); // 再全灭
  assert.equal(pool.pick(), null);
  assert.equal(events.filter((e) => e.type === 'KEY_POOL_EXHAUSTED').length, 2); // 可再发
});

test('全停用全灭：末位 401 无处可转不再 FAILOVER；pick null + EXHAUSTED；activeCount 0', () => {
  const { pool, events } = harness(KEYS3);
  pool.onAuthFailure('K1'); // → K2
  pool.onAuthFailure('K2'); // → K3
  assert.equal(pool.pick().name, 'K3');
  pool.onAuthFailure('K3'); // 全灭
  assert.equal(events.filter((e) => e.type === 'KEY_FAILOVER').length, 2); // 末位不转
  assert.equal(pool.pick(), null);
  assert.ok(events.some((e) => e.type === 'KEY_POOL_EXHAUSTED'));
  assert.equal(pool.activeCount(), 0);
});

// ---------- 19 activeCount（sem 上限供数） ----------

test('activeCount = 可用数：冷却减员、复活回员、停用永久减员；首选不受非首选失败影响', () => {
  const { pool, advance } = harness(KEYS3);
  assert.equal(pool.activeCount(), 3);
  pool.onRateLimited('K2');
  assert.equal(pool.activeCount(), 2);
  pool.onAuthFailure('K3');
  assert.equal(pool.activeCount(), 1);
  assert.equal(pool.pick().name, 'K1');
  advance(60000);
  assert.equal(pool.activeCount(), 2); // K2 复活，K3 永缺
});

// ---------- 20 §14.2 key 纪律 ----------

test('§14.2 key 纪律：事件与快照零 value 明文、零 value 字段（全事件类型走查）', () => {
  const { pool, events, advance } = harness(KEYS3);
  pool.onRateLimited('K1');
  pool.pick();
  advance(60000);
  pool.pick();
  pool.onAuthFailure('K2');
  pool.onRateLimited('K3');
  pool.pick();
  advance(60000);
  pool.onRateLimited('K1');
  pool.pick();
  const evText = JSON.stringify(events);
  const snapText = JSON.stringify(pool.snapshot());
  for (const v of ['sk-v-1', 'sk-v-2', 'sk-v-3']) {
    assert.ok(!evText.includes(v), '事件泄漏 value：' + v);
    assert.ok(!snapText.includes(v), '快照泄漏 value：' + v);
  }
  for (const e of events) assert.ok(!('value' in e));
  for (const s of pool.snapshot()) assert.ok(!('value' in s));
  assert.ok(events.length >= 6); // FAILOVER/COOLDOWN/REVIVED/DISABLED 各形态都在场
});

// ---------- 21-22 onSuccess 与防御 ----------

test('onSuccess 无操作：不发事件、不重置冷却、不改首选（§29.4-15 有意行为）', () => {
  const { pool, events } = harness(KEYS3);
  pool.onRateLimited('K1'); // K1 冷却 → K2
  const before = events.length;
  pool.onSuccess('K2');
  pool.onSuccess('K1'); // 对冷却中 key 成功也无操作（不复活）
  pool.onSuccess('nobody');
  assert.equal(events.length, before);
  assert.equal(pool.snapshot()[0].state, 'cooldown'); // 未被成功重置
  assert.equal(pool.pick().name, 'K2');
});

test('未知 name 防御：onAuthFailure/onRateLimited 未知 key 一律忽略，状态零扰动', () => {
  const { pool, events } = harness(KEYS3);
  pool.onAuthFailure('GHOST');
  pool.onRateLimited('GHOST');
  assert.equal(events.length, 0);
  assert.deepEqual(pool.snapshot().map((s) => s.state), ['active', 'active', 'active']);
  assert.equal(pool.activeCount(), 3);
});

// ---------- 23-25 事件形状与配置 ----------

test('事件形状：t=注入时钟值，FAILOVER 带 from+detail，各类型 detail 标注触发因', () => {
  const { pool, events, advance } = harness(KEYS3);
  pool.onRateLimited('K1');
  advance(123);
  pool.onAuthFailure('K2'); // 此刻 K2 已是首选
  const [cooldown, failover1] = events;
  assert.equal(cooldown.type, 'KEY_COOLDOWN');
  assert.equal(cooldown.t, 1000);
  assert.equal(cooldown.detail, 'rate-429');
  assert.equal(failover1.type, 'KEY_FAILOVER');
  assert.equal(failover1.from, 'K1');
  assert.equal(failover1.key, 'K2');
  assert.equal(failover1.t, 1000);
  const failover2 = events.find((e) => e.type === 'KEY_FAILOVER' && e.from === 'K2');
  assert.equal(failover2.key, 'K3');
  assert.equal(failover2.t, 1123);
  assert.equal(failover2.detail, 'auth-401-403');
});

test('reviveMs 可配：自定义冷却窗生效；负数/NaN 退默认 60000', () => {
  const custom = harness(KEYS2, { reviveMs: 5000 });
  custom.pool.onRateLimited('K1');
  assert.equal(custom.pool.snapshot()[0].cooldownRemainingMs, 5000);
  custom.advance(5000);
  assert.equal(custom.pool.snapshot()[0].state, 'active');
  const neg = harness(KEYS1, { reviveMs: -1 });
  neg.pool.onRateLimited('ONLY');
  assert.equal(neg.pool.snapshot()[0].cooldownRemainingMs, 60000);
  const nan = harness(KEYS1, { reviveMs: Number.NaN });
  nan.pool.onRateLimited('ONLY');
  assert.equal(nan.pool.snapshot()[0].cooldownRemainingMs, 60000);
});

test('EXHAUSTED 事件形状：key=全灭时首选位 name，detail 带冷却/停用计数（细则 1）', () => {
  const cooling = harness(KEYS2);
  cooling.pool.onRateLimited('K1');
  cooling.pool.onRateLimited('K2');
  cooling.pool.pick();
  const ex = cooling.events.find((e) => e.type === 'KEY_POOL_EXHAUSTED');
  assert.equal(ex.key, 'K2'); // 全灭时首选位（最后承接流量的 key）
  assert.match(ex.detail, /cooldown=2 disabled=0/);
  const dead = harness(KEYS2);
  dead.pool.onAuthFailure('K1');
  dead.pool.onAuthFailure('K2');
  dead.pool.pick();
  const ex2 = dead.events.find((e) => e.type === 'KEY_POOL_EXHAUSTED');
  assert.match(ex2.detail, /cooldown=0 disabled=2/);
});
