/**
 * upstream-policy.test.mjs — per-upstream retry/RPM 覆盖解析器单测
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §14.1 / §5.12 / §5.13 / §14）：
 *   1  ov 缺省全回退全局（恒等值 + 副本出参）      §14.1 upstreams[].retry 缺省回退
 *   2  部分覆盖：只给 maxRetries，码集回退         §14.1 逐键合并
 *   3  部分覆盖：只给码集，maxRetries 回退         §14.1 逐键合并
 *   4  全覆盖：两键同时生效                        §14.1
 *   5  maxRetries = maxTotalAttempts 越界 throw    §5.12 (maxRetries+1) ≤ maxTotalAttempts
 *   6  maxRetries 负数/非整数越界 throw            §5.12 域 [0, maxTotalAttempts-1]
 *   7  边界：= maxTotalAttempts-1 与 0 合法        §5.12 域边界
 *   8  throw 信息含 §5.12（机检口径）              §5.12 selfcheck 机检
 *   9  码集非数组 throw                            §5.13 per-upstream 码集形状
 *   10  码集小数/超界 throw（400..599 之外）       §5.13 码集域
 *   11  码集空数组合法且生效（500 也不重试）       §5.13 空数组 = 全部不可重试
 *   12  解析结果直喂 gate1DecideEx 行为一致        §5.13 Gate1 消费面（复用 retry.ts）
 *   13  rpm/rpmBurst 三态矩阵（undefined/null/数值）§14 null = 停用/派生，语义透传
 *   14  rpm ov 缺省恒等返回全局                    §14 缺省回退
 *   15  全局码集缺失（JS 调用方）回退默认码集      §5.13 DEFAULT_RETRYABLE_CODES 复用
 *   16  出参码集是新数组，改它不伤全局/默认        纯函数出参纪律
 *
 * 运行：npm run build && node --test "tests/policy/*.test.mjs"
 * 纯函数零 IO、零 mock；gate1DecideEx 注入 jitter=0 保证确定性。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRetryPolicy, resolveRpmPolicy } from '../../dist/upstream/upstream-policy.js';
import { DEFAULT_RETRYABLE_CODES, gate1DecideEx } from '../../dist/kernel/retry.js';

/** 全局策略基准（§14 retry 全表：maxRetries=2、maxTotalAttempts=6、默认码集）。 */
const GLOBAL = {
  maxRetries: 2,
  retryableCodes: [500, 502, 503, 504],
  maxTotalAttempts: 6,
};

// ---------- 1-4. 合并：回退 / 部分覆盖 / 全覆盖 ----------

test('ov 缺省：全回退全局（值恒等；码集为副本，不共享 DEFAULT 引用）', () => {
  const r = resolveRetryPolicy(undefined, GLOBAL);
  assert.equal(r.maxRetries, 2);
  assert.deepEqual(r.retryableCodes, [500, 502, 503, 504]);
  assert.notEqual(r.retryableCodes, GLOBAL.retryableCodes); // 副本出参
});

test('部分覆盖：只给 maxRetries → 码集回退全局', () => {
  const r = resolveRetryPolicy({ maxRetries: 1 }, GLOBAL);
  assert.equal(r.maxRetries, 1);
  assert.deepEqual(r.retryableCodes, [500, 502, 503, 504]);
});

test('部分覆盖：只给码集 → maxRetries 回退全局', () => {
  const r = resolveRetryPolicy({ retryableCodes: [502, 504] }, GLOBAL);
  assert.equal(r.maxRetries, 2);
  assert.deepEqual(r.retryableCodes, [502, 504]);
});

test('全覆盖：两键同时生效', () => {
  const r = resolveRetryPolicy({ maxRetries: 0, retryableCodes: [500] }, GLOBAL);
  assert.equal(r.maxRetries, 0);
  assert.deepEqual(r.retryableCodes, [500]);
});

// ---------- 5-8. maxRetries 域机检（§5.12） ----------

test('maxRetries = maxTotalAttempts 越界 throw（§5.12 边界：独占全部预算不允许）', () => {
  assert.throws(() => resolveRetryPolicy({ maxRetries: 6 }, GLOBAL), /§5\.12/);
  assert.throws(() => resolveRetryPolicy({ maxRetries: 7 }, GLOBAL), /§5\.12/);
});

test('maxRetries 负数 / 非整数 throw', () => {
  assert.throws(() => resolveRetryPolicy({ maxRetries: -1 }, GLOBAL), /§5\.12/);
  assert.throws(() => resolveRetryPolicy({ maxRetries: 1.5 }, GLOBAL), /§5\.12/);
});

test('maxRetries 边界内合法：= maxTotalAttempts-1 与 0', () => {
  assert.equal(resolveRetryPolicy({ maxRetries: 5 }, GLOBAL).maxRetries, 5); // 5+1=6 ≤ 6
  assert.equal(resolveRetryPolicy({ maxRetries: 0 }, GLOBAL).maxRetries, 0); // 0+1=1 ≤ 6
});

test('全局回退值本身越界同样 throw（两处来源同责）', () => {
  assert.throws(() => resolveRetryPolicy(undefined, { ...GLOBAL, maxRetries: 9 }), /§5\.12/);
});

// ---------- 9-12. 码集域校验与 Gate1 消费面（§5.13） ----------

test('码集非数组（JS 调用方传字符串/数字）throw，信息含 §5.13', () => {
  assert.throws(() => resolveRetryPolicy({ retryableCodes: '500' }, GLOBAL), /§5\.13/);
  assert.throws(() => resolveRetryPolicy({ retryableCodes: 500 }, GLOBAL), /§5\.13/);
});

test('码集小数 / 超界（<400、>599）throw', () => {
  assert.throws(() => resolveRetryPolicy({ retryableCodes: [500.5] }, GLOBAL), /§5\.13/);
  assert.throws(() => resolveRetryPolicy({ retryableCodes: [399] }, GLOBAL), /§5\.13/);
  assert.throws(() => resolveRetryPolicy({ retryableCodes: [600] }, GLOBAL), /§5\.13/);
  assert.throws(() => resolveRetryPolicy({ retryableCodes: [500, 999] }, GLOBAL), /§5\.13/);
  // 边界内合法：400 与 599 都收
  assert.deepEqual(resolveRetryPolicy({ retryableCodes: [400, 599] }, GLOBAL).retryableCodes, [400, 599]);
});

test('码集空数组合法且生效：= 全部状态码不可重试', () => {
  const r = resolveRetryPolicy({ retryableCodes: [] }, GLOBAL);
  assert.deepEqual(r.retryableCodes, []);
  assert.equal(r.maxRetries, 2); // 另一键不受影响
});

test('解析结果直喂 gate1DecideEx 行为一致：空码集 500 terminal、覆盖码集 502 retry', () => {
  const empty = resolveRetryPolicy({ retryableCodes: [] }, GLOBAL);
  const d1 = gate1DecideEx(500, 1, { maxRetries: empty.maxRetries, retryableCodes: empty.retryableCodes, jitter: () => 0 });
  assert.equal(d1.action, 'terminal');
  assert.equal(d1.reason, 'status-500-not-retryable');
  const narrow = resolveRetryPolicy({ maxRetries: 1, retryableCodes: [502] }, GLOBAL);
  const d2 = gate1DecideEx(502, 1, { maxRetries: narrow.maxRetries, retryableCodes: narrow.retryableCodes, jitter: () => 0 });
  assert.equal(d2.action, 'retry');
  const d3 = gate1DecideEx(503, 1, { maxRetries: narrow.maxRetries, retryableCodes: narrow.retryableCodes, jitter: () => 0 });
  assert.equal(d3.action, 'terminal'); // 503 不在覆盖码集 [502] 内
});

// ---------- 13-14. RPM 三态矩阵（§14） ----------

test('rpm/rpmBurst 三态矩阵：undefined 回退、null 透传、数值覆盖', () => {
  const G = { rpm: 240, rpmBurst: null };
  // ov 缺省 → 恒等全局
  assert.deepEqual(resolveRpmPolicy(undefined, G), { rpm: 240, rpmBurst: null });
  // 两键都缺 → 回退
  assert.deepEqual(resolveRpmPolicy({}, G), { rpm: 240, rpmBurst: null });
  // null = 显式停用/派生，不回退
  assert.deepEqual(resolveRpmPolicy({ rpm: null }, G), { rpm: null, rpmBurst: null });
  assert.deepEqual(resolveRpmPolicy({ rpmBurst: null }, G), { rpm: 240, rpmBurst: null });
  assert.deepEqual(resolveRpmPolicy({ rpm: null, rpmBurst: null }, G), { rpm: null, rpmBurst: null });
  // 数值覆盖
  assert.deepEqual(resolveRpmPolicy({ rpm: 60 }, G), { rpm: 60, rpmBurst: null });
  assert.deepEqual(resolveRpmPolicy({ rpm: 60, rpmBurst: 10 }, G), { rpm: 60, rpmBurst: 10 });
  // 混合：rpm 覆盖 + rpmBurst 显式派生
  assert.deepEqual(resolveRpmPolicy({ rpm: 120, rpmBurst: null }, G), { rpm: 120, rpmBurst: null });
  // 全局为 null 时数值覆盖仍生效、undefined 仍回退 null
  assert.deepEqual(resolveRpmPolicy({ rpm: 30 }, { rpm: null, rpmBurst: null }), { rpm: 30, rpmBurst: null });
});

test('rpmBurst 全局数值 + ov 缺省/覆盖', () => {
  const G = { rpm: null, rpmBurst: 8 };
  assert.deepEqual(resolveRpmPolicy(undefined, G), { rpm: null, rpmBurst: 8 });
  assert.deepEqual(resolveRpmPolicy({ rpmBurst: 4 }, G), { rpm: null, rpmBurst: 4 });
  assert.deepEqual(resolveRpmPolicy({ rpmBurst: null }, G), { rpm: null, rpmBurst: null }); // 显式改回派生
});

// ---------- 15-16. 默认码集复用与出参纪律 ----------

test('全局码集缺失（JS 调用方）回退 DEFAULT_RETRYABLE_CODES（§5.13 复用）', () => {
  const r = resolveRetryPolicy(undefined, { maxRetries: 2, maxTotalAttempts: 6, retryableCodes: undefined });
  assert.deepEqual(r.retryableCodes, [...DEFAULT_RETRYABLE_CODES]);
  assert.deepEqual(DEFAULT_RETRYABLE_CODES, [500, 502, 503, 504]); // 只读 import，未被改动
});

test('出参码集是新数组：改动不回写全局与覆盖入参', () => {
  const globalCodes = [500, 502];
  const r = resolveRetryPolicy(undefined, { maxRetries: 2, retryableCodes: globalCodes, maxTotalAttempts: 6 });
  r.retryableCodes.push(503);
  assert.deepEqual(globalCodes, [500, 502]); // 全局未被污染
  const ovCodes = [500];
  const r2 = resolveRetryPolicy({ retryableCodes: ovCodes }, { ...GLOBAL, retryableCodes: [500] });
  r2.retryableCodes.push(999);
  assert.deepEqual(ovCodes, [500]); // 入参未被污染
});
