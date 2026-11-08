/**
 * loop-lag-health.test.mjs — 哨兵 loop-lag 核对改读 health self.p95（§29.3/E8，v0.10.0 批）
 *
 * 背景（审计欠账销账）：旧实现读不存在的 `/scheduler/self` 端点 → fetchJson 恒
 * null → 恒报「loop lag unknown (self endpoint shape pending)」→ E8 阈值告警
 * **永不出**（静默失效）。修复 = 改读 health 端点（HEALTH_PATH，无需 token）的
 * `self` 字段（SelfHealth snapshot {p50,p95,p99}，gateway.ts health 路由既有形状）。
 *
 * 测试 ↔ 契约（src/index.ts createLoopLagCheck）：
 *   1  health self.p95 超 E8 阈值（250ms）→ ok:false「建议 standalone」
 *   2  self.p95 低于阈值 → ok:true（含 p95 数值文案）；恰等阈值 → ok（≤ 口径）
 *   3  fetch 失败（null）/ self 缺失 / p95 非有限数 → ok:true + unknown detail
 *      （无法判定不误报，instance-count 探活同款纪律）；文案不再含「shape pending」
 *   4  网关缺席（portOf → null）→ ok（'gateway absent'，口径原样）
 *   5  真网关集成：health 路由 self.p95 确为 number（形状漂移机检——本修复的
 *      数据源经真实路由实证）
 *
 * 全 fake fetch 注入零网络（用例 5 除外——回环真网关，port:0）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js';
import { LOOP_LAG_P95_MAX_MS, createLoopLagCheck } from '../../dist/index.js';

/** health 假应答便捷构造。 */
const healthBody = (self) => ({ ok: true, plugin: 'dsh-plugin-agentos', mode: 'primary', self });

test('①② self.p95 与 E8 阈值比对：超阈 ok:false（建议 standalone）；低于 ok:true；恰等阈值 ok（≤ 口径）', async () => {
  assert.equal(LOOP_LAG_P95_MAX_MS, 250, '阈值口径原样保留（本批只换数据源）');
  const fetchOver = async () => healthBody({ p50: 100, p95: 300, p99: 400 });
  const over = createLoopLagCheck({ portOf: () => 1234, fetch: fetchOver });
  const rOver = await over();
  assert.equal(rOver.ok, false);
  assert.match(rOver.detail, /loop p95 300\.0ms > 250ms/);
  assert.match(rOver.detail, /standalone/);

  const fetchUnder = async () => healthBody({ p50: 1, p95: 8, p99: 12 });
  const under = createLoopLagCheck({ portOf: () => 1234, fetch: fetchUnder });
  const rUnder = await under();
  assert.equal(rUnder.ok, true);
  assert.match(rUnder.detail, /loop p95 8\.0ms/);
  assert.ok(!rUnder.detail.includes('>'), '低于阈值不带超阈标记');

  const fetchEdge = async () => healthBody({ p95: 250 });
  const edge = createLoopLagCheck({ portOf: () => 1234, fetch: fetchEdge });
  assert.equal((await edge()).ok, true, '恰等阈值为 ok（≤ 口径）');
});

test('③ 取不到数（fetch 失败/self 缺失/p95 非有限数）→ ok:true + unknown（不误报）；文案不再有 shape pending', async () => {
  // fetch 失败（null）
  const rFail = await createLoopLagCheck({ portOf: () => 1234, fetch: async () => null })();
  assert.equal(rFail.ok, true, '无法判定不误报');
  assert.match(rFail.detail, /loop lag unknown/);
  // self 字段缺失
  const rNoSelf = await createLoopLagCheck({ portOf: () => 1234, fetch: async () => ({ ok: true }) })();
  assert.equal(rNoSelf.ok, true);
  assert.match(rNoSelf.detail, /loop lag unknown/);
  // p95 非有限数（字符串/undefined/NaN）
  for (const bad of ['8', undefined, NaN]) {
    const r = await createLoopLagCheck({ portOf: () => 1234, fetch: async () => healthBody({ p95: bad }) })();
    assert.equal(r.ok, true, `bad=${String(bad)}`);
    assert.match(r.detail, /loop lag unknown/);
  }
  // 旧静默失效文案销账
  for (const r of [rFail, rNoSelf]) {
    assert.ok(!r.detail.includes('shape pending'), 'detail 删掉「shape pending」');
    assert.ok(!r.detail.includes('self endpoint'), '不再指向不存在的 /scheduler/self');
  }
});

test('④ 网关缺席（portOf → null）→ ok（gateway absent，口径原样；不发 fetch）', async () => {
  let fetched = 0;
  const check = createLoopLagCheck({ portOf: () => null, fetch: async () => { fetched++; return healthBody({ p95: 1 }) } });
  const r = await check();
  assert.equal(r.ok, true);
  assert.equal(r.detail, 'gateway absent');
  assert.equal(fetched, 0, '缺席态不发探活');
});

test('⑤ 真网关集成：health 路由 self.p95 确为 number（数据源经真实路由实证——修复的形状漂移机检）', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-looplag-'));
  const gw = await startGateway(normalizeConfig({ port: 0, logDir, adminToken: 'looplag-admin', upstreams: {} }));
  try {
    const check = createLoopLagCheck({ portOf: () => gw.port }); // 缺省 fetch = 壳层 fetchJson（真 HTTP）
    const r = await check();
    assert.equal(r.ok, true);
    assert.match(r.detail, /^loop p95 [\d.]+ms$/, `真实 health self.p95 取到数：${r.detail}`);
  } finally {
    await gw.close().catch(() => {});
    await rm(logDir, { recursive: true, force: true });
  }
});
