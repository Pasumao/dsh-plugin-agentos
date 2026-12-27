/**
 * config.test.mjs — execmem 配置域归一单测（设计书 §11 → src/execmem/config.ts）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  缺省全量（enabled=false §11 真机验收口径 / spawn / 只读白名单 read,glob,grep / 超时 300s / 并发 2+8 / 胶囊 2000）
 *  2  非对象脏输入 → 全缺省 + 响亮忽略行
 *  3  未知键响亮忽略（拼写错不静默）
 *  4  类型非法逐键回缺省 + invalid 行（enabled/taskTimeoutMs/并发/胶囊/maxSteps）
 *  5  readOnlyTools：空表/全非法 → 缺省；混合非法 → 逐项过滤去重
 *  6  model：双非空才生效；半截/非法 → null + invalid；reasoningEffort/maxTokens 收合法项
 *  7  perRoot > total → 钳制到 total + invalid 行
 *  8  域钳制：taskTimeoutMs [1000,3600000]、并发 [1,64]/[1,256]、胶囊 [200,20000]
 *
 * 运行：npm run build 后 `node --test "tests/execmem/config.test.mjs"`。零依赖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeExecmemConfig } from '../../dist/execmem/config.js';

test('1 缺省全量（§11：enabled 缺省关）', () => {
  const { config, invalid } = normalizeExecmemConfig(undefined);
  assert.equal(config.enabled, false);
  assert.equal(config.provider, 'spawn');
  assert.equal(config.presetId, 'agentos-l3-readonly');
  assert.deepEqual([...config.readOnlyTools], ['read', 'glob', 'grep']);
  assert.equal(config.model, null);
  assert.equal(config.taskTimeoutMs, 300_000);
  assert.equal(config.maxConcurrentPerRoot, 2);
  assert.equal(config.maxConcurrentTotal, 8);
  assert.equal(config.capsuleMaxChars, 2_000);
  assert.equal(config.maxSteps, null);
  assert.equal(config.maxRecords, 2_000);
  assert.deepEqual(invalid, []);
});

test('2 非对象脏输入 → 全缺省 + 响亮忽略', () => {
  const { config, invalid } = normalizeExecmemConfig('yes');
  assert.equal(config.enabled, false);
  assert.equal(invalid.length, 1);
  assert.match(invalid[0], /非法/);
});

test('3 未知键响亮忽略', () => {
  const { invalid } = normalizeExecmemConfig({ enabled: true, enable: true, unknownKey: 1 });
  assert.equal(invalid.length, 2);
  assert.match(invalid.join('|'), /enable/);
  assert.match(invalid.join('|'), /unknownKey/);
});

test('4 类型非法逐键回缺省', () => {
  const { config, invalid } = normalizeExecmemConfig({
    enabled: 'true', taskTimeoutMs: -5, maxConcurrentPerRoot: 0, capsuleMaxChars: 10, maxSteps: 'x',
  });
  assert.equal(config.enabled, false);
  assert.equal(config.taskTimeoutMs, 300_000);
  assert.equal(config.maxConcurrentPerRoot, 2);
  assert.equal(config.capsuleMaxChars, 2_000);
  assert.equal(config.maxSteps, null);
  assert.ok(invalid.length >= 5);
});

test('5 readOnlyTools 归一', () => {
  const empty = normalizeExecmemConfig({ readOnlyTools: [] });
  assert.deepEqual([...empty.config.readOnlyTools], ['read', 'glob', 'grep']);
  assert.ok(empty.invalid.length >= 1);
  const mixed = normalizeExecmemConfig({ readOnlyTools: ['read', '', 42, 'read', 'grep'] });
  assert.deepEqual([...mixed.config.readOnlyTools], ['read', 'grep']);
  const allBad = normalizeExecmemConfig({ readOnlyTools: [1, null] });
  assert.deepEqual([...allBad.config.readOnlyTools], ['read', 'glob', 'grep']);
});

test('6 model 绑定归一', () => {
  const ok = normalizeExecmemConfig({ model: { provider: 'strata', model: 'qwen4', reasoningEffort: 'high', maxTokens: 4096 } });
  assert.deepEqual(ok.config.model, { provider: 'strata', model: 'qwen4', reasoningEffort: 'high', maxTokens: 4096 });
  const half = normalizeExecmemConfig({ model: { provider: 'strata' } });
  assert.equal(half.config.model, null);
  assert.ok(half.invalid.length >= 1);
  const bad = normalizeExecmemConfig({ model: 'strata' });
  assert.equal(bad.config.model, null);
  const nullModel = normalizeExecmemConfig({ model: null });
  assert.equal(nullModel.config.model, null);
  assert.deepEqual(nullModel.invalid, []);
});

test('7 perRoot > total → 钳制', () => {
  const { config, invalid } = normalizeExecmemConfig({ maxConcurrentPerRoot: 10, maxConcurrentTotal: 4 });
  assert.equal(config.maxConcurrentPerRoot, 4);
  assert.equal(config.maxConcurrentTotal, 4);
  assert.ok(invalid.some((l) => l.includes('钳制')));
});

test('8 域钳制边界值收、越界回缺省', () => {
  const edge = normalizeExecmemConfig({ taskTimeoutMs: 1000, maxRecords: 10, capsuleMaxChars: 200 });
  assert.equal(edge.config.taskTimeoutMs, 1000);
  assert.equal(edge.config.maxRecords, 10);
  assert.equal(edge.config.capsuleMaxChars, 200);
  const over = normalizeExecmemConfig({ taskTimeoutMs: 3_600_001, maxRecords: 100_001 });
  assert.equal(over.config.taskTimeoutMs, 300_000);
  assert.equal(over.config.maxRecords, 2_000);
});

test('9 合法全量透传（volatile 解包后的普通快照形态）', () => {
  const { config, invalid } = normalizeExecmemConfig({
    enabled: true, provider: 'spawn', presetId: 'my-l3', readOnlyTools: ['read'],
    taskTimeoutMs: 60_000, maxConcurrentPerRoot: 1, maxConcurrentTotal: 2,
    capsuleMaxChars: 500, maxSteps: 10, maxRecords: 100,
  });
  assert.equal(config.enabled, true);
  assert.equal(config.presetId, 'my-l3');
  assert.deepEqual([...config.readOnlyTools], ['read']);
  assert.equal(config.maxSteps, 10);
  assert.deepEqual(invalid, []);
});