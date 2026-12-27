/**
 * memory.test.mjs — M1 记忆库单测（设计书 §6.1/§6.3/§6.5 → src/execmem/memory.ts）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  append：新节点全字段（mem- 前缀/revision=1/integrity unverified/keywords 抽取）
 *  2  §6.5 幂等键：同 originExecutionId 重试 → created=false 原样返回，不生成重复记忆
 *  3  durable 透传（持久化失败 → false，§6.5 未封存判定消费）
 *  4  hydrate 只读装载（无对账改写——记忆节点无运行态语义）
 *  5  listByRoot 根边界（§10.3 跨根拒绝的校验基础）
 *  6  extractKeywords：ASCII 词 + CJK 二元组、去重、有界
 *  7  溢出淘汰：最旧先出
 *
 * 运行：npm run build 后 `node --test "tests/execmem/memory.test.mjs"`。零依赖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, extractKeywords, SESSION_FORMAT_VERSION } from '../../dist/execmem/memory.js';

const fakePersist = (durable = true) => {
  const saves = [];
  return { saves, impl: { saveExecution: async () => true, saveMemory: async (n) => { saves.push(n); return durable }, load: () => ({ executions: [], memory: [], invalid: [], source: 'memory-only' }), close: async () => {} } };
};
const mkStore = (maxNodes = 2000, durable = true) => {
  const { saves, impl } = fakePersist(durable);
  return { store: new MemoryStore(impl, maxNodes, () => {}), saves };
};
const appendInput = (over = {}) => ({
  rootSessionId: 'root-1',
  originExecutionId: 'exec-1',
  parentMemoryId: null,
  ancestorExecutionIds: ['exec-1'],
  summary: '找到配置文件 D:/ws/app.toml',
  outcome: 'succeeded',
  evidenceRefs: [{ kind: 'native-session', sourceSessionId: 'child-1', capturedFormatVersion: SESSION_FORMAT_VERSION, sourceEventSeq: null }],
  keywordSource: '找到配置文件 app.toml',
  settledAt: 100,
  ...over,
});

test('1 append：新节点全字段', async () => {
  const { store, saves } = mkStore();
  const { node, created, durable } = await store.append(appendInput());
  assert.equal(created, true);
  assert.equal(durable, true);
  assert.match(node.memoryId, /^mem-/);
  assert.equal(node.revision, 1);
  assert.equal(node.rootSessionId, 'root-1');
  assert.equal(node.originExecutionId, 'exec-1');
  assert.deepEqual(node.integrity, { state: 'unverified', checkedAt: null });
  assert.equal(node.outcome, 'succeeded');
  assert.deepEqual([...node.childrenIndex], []);
  assert.ok(node.keywords.length > 0);
  assert.equal(saves.length, 1);
});

test('2 §6.5 幂等键：重试不生成重复记忆', async () => {
  const { store } = mkStore();
  const first = await store.append(appendInput());
  const second = await store.append(appendInput({ summary: '不同的重试文本' }));
  assert.equal(second.created, false);
  assert.equal(second.node.memoryId, first.node.memoryId);
  assert.equal(second.node.summary, first.node.summary, '既有节点不被重试覆盖');
  assert.equal(store.stats().total, 1);
});

test('3 durable 透传（持久化失败 → false）', async () => {
  const { store } = mkStore(2000, false);
  const { durable } = await store.append(appendInput());
  assert.equal(durable, false);
});

test('4 hydrate 只读装载', () => {
  const { store } = mkStore();
  const node = { ...appendInputNode() };
  store.hydrate([node]);
  assert.equal(store.get(node.memoryId).summary, node.summary);
  assert.equal(store.stats().total, 1);
});

function appendInputNode() {
  return {
    memoryId: 'mem-h1', revision: 1, rootSessionId: 'root-1', originExecutionId: 'exec-h1',
    parentMemoryId: null, ancestorExecutionIds: ['exec-h1'], summary: 's', outcome: 'succeeded',
    evidenceRefs: [], childrenIndex: [], keywords: [], createdAt: 1, settledAt: 2,
    integrity: { state: 'unverified', checkedAt: null },
  };
}

test('5 listByRoot 根边界', async () => {
  const { store } = mkStore();
  await store.append(appendInput({ rootSessionId: 'r1', originExecutionId: 'e1' }));
  await store.append(appendInput({ rootSessionId: 'r1', originExecutionId: 'e2' }));
  await store.append(appendInput({ rootSessionId: 'r2', originExecutionId: 'e3' }));
  assert.equal(store.listByRoot('r1').length, 2);
  assert.equal(store.listByRoot('r2').length, 1);
  assert.equal(store.listByRoot('r3').length, 0);
});

test('6 extractKeywords：ASCII + CJK 二元组、去重、有界', () => {
  // ASCII 词按 [a-z0-9_] 边界切（'app.toml' → app/toml 两词——精确搜索面够用，P2 再精化）。
  const kws = extractKeywords('app.toml 配置文件 配置文件 config');
  assert.ok(kws.includes('app'));
  assert.ok(kws.includes('toml'));
  assert.ok(kws.includes('config'));
  assert.ok(kws.includes('配置'));
  assert.ok(kws.includes('置文'));
  assert.equal(new Set(kws).size, kws.length);
  const bounded = extractKeywords('词词词词'.repeat(200), 64);
  assert.ok(bounded.length <= 64);
});

test('7 溢出淘汰：最旧先出', async () => {
  const { store } = mkStore(2);
  await store.append(appendInput({ originExecutionId: 'e1', settledAt: 1 }));
  await store.append(appendInput({ originExecutionId: 'e2', settledAt: 2 }));
  await store.append(appendInput({ originExecutionId: 'e3', settledAt: 3 }));
  assert.equal(store.stats().total, 2);
  assert.equal(store.get(store.listByRoot('root-1')[0].memoryId) !== undefined, true);
  const remaining = store.listByRoot('root-1').map((n) => n.originExecutionId);
  assert.deepEqual(remaining.sort(), ['e2', 'e3']);
});

test('8 修复批 B[2] 回归：首写未封存 → 幂等命中如实回 durable=false（不谎报封存）', async () => {
  const { store } = mkStore(2000, false);
  const first = await store.append(appendInput({ originExecutionId: 'e-unseal' }));
  assert.equal(first.created, true);
  assert.equal(first.durable, false);
  const retry = await store.append(appendInput({ originExecutionId: 'e-unseal', summary: '重试文本' }));
  assert.equal(retry.created, false);
  assert.equal(retry.durable, false, '幂等命中必须回如实持久状态');
  assert.equal(retry.node.memoryId, first.node.memoryId);
});

test('10 修复批 C1：hydrate 装载超限即收敛（重启后内存态不越 maxNodes）', () => {
  const { store } = mkStore(2);
  const node = (id, settledAt) => ({
    memoryId: id, revision: 1, rootSessionId: 'root-h', originExecutionId: `exec-${id}`,
    parentMemoryId: null, ancestorExecutionIds: [`exec-${id}`], summary: 's', outcome: 'succeeded',
    evidenceRefs: [], childrenIndex: [], keywords: [], createdAt: 1, settledAt,
    integrity: { state: 'unverified', checkedAt: null },
  });
  store.hydrate([node('mem-old', 1), node('mem-mid', 2), node('mem-new', 3)]);
  assert.equal(store.stats().total, 2, '超限装载后立即淘汰');
  assert.equal(store.get('mem-old'), undefined, '最旧先出');
  assert.ok(store.get('mem-new') !== undefined);
});

test('9 修复批 B[6]：淘汰后根索引无残留（listByRoot 语义正确）', async () => {
  const { store } = mkStore(1);
  await store.append(appendInput({ originExecutionId: 'e1', settledAt: 1 }));
  await store.append(appendInput({ originExecutionId: 'e2', rootSessionId: 'r-other', settledAt: 2 }));
  assert.deepEqual(store.listByRoot('root-1').map((n) => n.originExecutionId), [], 'root-1 唯一节点已淘汰');
  assert.equal(store.listByRoot('r-other').length, 1, '他根不受累');
});