/**
 * instance-probe.test.mjs — sentinel instance-count 真核对单测（§29.3 实例数=1 × §5.9 探活仲裁）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §29.3-C7「网关实例数，>1 即红灯」/ §5.9 单例
 * 探活仲裁 / 契约 src/governance/sentinel.ts checkInstanceCount 头注）：
 *   1  §5.9  primary + 应答 plugin 吻合 → ok=true（应答方即本实例自己的网关）
 *   2  §5.9  client + 应答 plugin 吻合 → ok=false「第二实例在场」（他实例持有网关）
 *   3  §5.9  absent + 应答 plugin 吻合 → ok=false（本壳网关未在跑而他实例应答）
 *   4  §5.9  应答 plugin ≠ 本插件 → ok=false 异己占用异常
 *   5  §29.3 探活失败（fetch null / 抛错 / 坏 JSON / 非对象体）→ ok=true 不误报
 *   6  §29.3 URL 形状：探活打 http://127.0.0.1:<port><healthPath>，超时透传
 *   7  C7    经 Sentinel 状态机：连续 2 次异常才告警（防抖）、恢复发 resolved
 *   8  C7    defaultInstanceProbeFetch 真连接失败路径：不可达端口 → ok=true 不误报
 *
 * fetch 全注入 fake（零网络）；用例 8 走真 fetch 打保留端口（127.0.0.1:1 拒绝在
 * 微秒级，无监听残留）。运行：npm run build 后 `node --test "tests/p5/"＊.test.mjs`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sentinel, checkInstanceCount } from '../../dist/governance/sentinel.js';

const PLUGIN = 'dsh-plugin-agentos';

/** fake fetch：按脚本逐次返回（url, timeoutMs 记录在 calls）。 */
function fakeFetch(script) {
  const calls = [];
  const fn = async (url, timeoutMs) => {
    calls.push({ url, timeoutMs });
    const step = script[Math.min(calls.length - 1, script.length - 1)];
    if (step instanceof Error) throw step;
    return step;
  };
  return { calls, fn };
}

/** 标准 health 应答体（gateway.ts health 路由形状）。 */
function healthBody(over) {
  return { ok: true, plugin: PLUGIN, version: '0.7.1', mode: 'primary', scheduler: {}, self: {}, ...over };
}

const baseOpts = { port: 22999, healthPath: '/__agentos/health', pluginId: PLUGIN };

// ---------- 1-6：判定语义（纯 checkInstanceCount） ----------

test('primary + 应答 plugin 吻合 → ok=true：应答方即本实例自己的网关（单例成立）', async () => {
  const { fn } = fakeFetch([healthBody()]);
  const r = await checkInstanceCount({ ...baseOpts, selfMode: 'primary', fetchFn: fn });
  assert.equal(r.ok, true);
  assert.match(r.detail, /single-instance/);
});

test('client + 应答 plugin 吻合 → ok=false「第二实例在场」（§5.9 探活语义判非本实例）', async () => {
  const { fn } = fakeFetch([healthBody({ mode: 'primary' })]);
  const r = await checkInstanceCount({ ...baseOpts, selfMode: 'client', fetchFn: fn });
  assert.equal(r.ok, false);
  assert.match(r.detail, /第二实例在场/);
});

test('absent + 应答 plugin 吻合 → ok=false（本壳网关未在跑而他实例应答本插件端口）', async () => {
  const { fn } = fakeFetch([healthBody()]);
  const r = await checkInstanceCount({ ...baseOpts, selfMode: 'absent', fetchFn: fn });
  assert.equal(r.ok, false);
  assert.match(r.detail, /第二实例在场/);
});

test('应答 plugin ≠ 本插件 → ok=false 异己占用异常（§5.9 拒绝接管的运行时复核面）', async () => {
  const { fn } = fakeFetch([healthBody({ plugin: 'someone-else' })]);
  const r = await checkInstanceCount({ ...baseOpts, selfMode: 'primary', fetchFn: fn });
  assert.equal(r.ok, false);
  assert.match(r.detail, /异己占用/);
});

test('探活失败四形态（null/抛错/坏 JSON/数组体）→ 全部 ok=true 不误报（无法判定）', async () => {
  for (const step of [null, new Error('ECONNREFUSED'), 'not-json', [1, 2], 42]) {
    const { fn } = fakeFetch([step]);
    const r = await checkInstanceCount({ ...baseOpts, selfMode: 'client', fetchFn: fn });
    assert.equal(r.ok, true, `step=${String(step?.toString?.())} 应不误报`);
    assert.match(r.detail, /indeterminable|无法判定|不可达/);
  }
});

test('URL 形状与超时透传：http://127.0.0.1:<port><healthPath>、timeoutMs 进 fetch seam', async () => {
  const { calls, fn } = fakeFetch([healthBody()]);
  await checkInstanceCount({ ...baseOpts, selfMode: 'primary', fetchFn: fn, timeoutMs: 250 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:22999/__agentos/health');
  assert.equal(calls[0].timeoutMs, 250);
});

// ---------- 7-8：状态机沿用 + 缺省 fetch 真失败路径 ----------

test('经 Sentinel 状态机：异常需连续 ≥2 次才告警（防抖），恢复边界发 resolved 恰一次', async () => {
  const { fn } = fakeFetch([healthBody(), healthBody(), null, null, healthBody()]);
  const alerts = [];
  const s = new Sentinel({
    checks: {
      gatewayHealth: async () => ({ ok: true, detail: 'x' }),
      instanceCount: () => checkInstanceCount({ ...baseOpts, selfMode: 'client', fetchFn: fn }),
      takeoverMap: async () => ({ ok: true, detail: 'x' }),
      loopLag: async () => ({ ok: true, detail: 'x' }),
      rssFd: async () => ({ ok: true, detail: 'x' }),
    },
    debounceN: 2,
    alert: (e) => alerts.push(e),
  });
  await s.checkOnce(); // 第 1 次异常：防抖未达 → 无告警
  assert.equal(alerts.length, 0);
  await s.checkOnce(); // 第 2 次异常：告警「第二实例在场」
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'alert');
  assert.equal(alerts[0].item, 'instance-count');
  assert.match(alerts[0].detail, /第二实例在场/);
  await s.checkOnce(); // 第 3 次探活失败=无法判定（ok=true）→ 恢复边界
  assert.equal(alerts.length, 2);
  assert.equal(alerts[1].kind, 'resolved');
  assert.deepEqual(s.activeItems(), []);
});

test('缺省 fetch（真网络栈）打无监听端口 → 连接拒绝被吞、ok=true 不误报', async () => {
  const r = await checkInstanceCount({
    port: 1, // 保留端口：无监听，connect 拒绝在毫秒级
    healthPath: '/__agentos/health',
    selfMode: 'primary',
    pluginId: PLUGIN,
    timeoutMs: 400,
    // 不注入 fetchFn → defaultInstanceProbeFetch 真路径
  });
  assert.equal(r.ok, true);
  assert.match(r.detail, /不可达|无法判定|indeterminable/);
});
