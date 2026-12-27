/**
 * registry.test.mjs — 执行注册表单测（设计书 §5.2/§5.5/§6.5/§10.4 → src/execmem/registry.ts）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  create：queued 初态 + §5.2 字段全量（level=3/taskKind=delegate/L3-session/双 id 前缀）
 *  2  markRunning：补原生会话编号；非 queued 拒绝
 *  3  settle 幂等键（§6.5）：终态再结算 = 原样返回；runId 换代拒绝；非终态 patch 拒绝
 *  4  hydrate 重启对账（§10.4）：非终态 → interrupted + 落账；终态原样
 *  5  listByRoot 根边界（§3.3.1）：跨根不可见
 *  6  溢出淘汰：最旧终态先出，运行中永不淘汰
 *  7  持久化写出口逐记录调用（领域/文件通道由 persist 层测试覆盖）
 *
 * 运行：npm run build 后 `node --test "tests/execmem/registry.test.mjs"`。零依赖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionRegistry } from '../../dist/execmem/registry.js';

const fakePersist = () => {
  const saves = [];
  return { saves, impl: { saveExecution: async (r) => { saves.push(r); return true }, saveMemory: async () => true, load: () => ({ executions: [], memory: [], invalid: [], source: 'memory-only' }), close: async () => {} } };
};
const mkRegistry = (maxRecords = 2000) => {
  const { saves, impl } = fakePersist();
  return { registry: new ExecutionRegistry(impl, maxRecords, () => {}), saves };
};
const inputOf = (over = {}) => ({
  rootSessionId: 'root-1',
  parentExecutionId: null,
  purpose: '找文件',
  originToolCallId: 'call-1',
  capabilities: { tools: ['read'] },
  ...over,
});

test('1 create：queued 初态 + §5.2 字段全量', () => {
  const { registry, saves } = mkRegistry();
  const rec = registry.create(inputOf());
  assert.equal(rec.status, 'queued');
  assert.equal(rec.level, 3);
  assert.equal(rec.taskKind, 'delegate');
  assert.equal(rec.executionMode, 'L3-session');
  assert.match(rec.executionId, /^exec-/);
  assert.match(rec.runId, /^run-/);
  assert.equal(rec.rootSessionId, 'root-1');
  assert.equal(rec.settledAt, null);
  assert.equal(rec.memoryId, null);
  assert.equal(saves.length, 1);
});

test('2 markRunning 补原生编号；非 queued 拒绝', () => {
  const { registry } = mkRegistry();
  const rec = registry.create(inputOf());
  registry.markRunning(rec.executionId, { nativeSessionId: 'child-1', nativeAgentId: 'child-1' });
  const running = registry.get(rec.executionId);
  assert.equal(running.status, 'running');
  assert.equal(running.nativeSessionId, 'child-1');
  registry.markRunning(rec.executionId, { nativeSessionId: 'child-2', nativeAgentId: 'child-2' });
  assert.equal(registry.get(rec.executionId).nativeSessionId, 'child-1', '非 queued 不得改写');
});

test('3 settle 幂等键（§6.5）', () => {
  const { registry, saves } = mkRegistry();
  const rec = registry.create(inputOf());
  registry.markRunning(rec.executionId, { nativeSessionId: 'c', nativeAgentId: null });
  const runId = registry.get(rec.executionId).runId;
  const settled = registry.settle(rec.executionId, runId, { status: 'succeeded', stopReason: 'completed', outcomeNote: null, memoryId: 'mem-1', memoryUnsealed: false });
  assert.equal(settled.status, 'succeeded');
  assert.equal(settled.memoryId, 'mem-1');
  assert.ok(typeof settled.settledAt === 'number');
  const savesAfterFirst = saves.length;
  // 重复结算（同 runId）→ 原样返回，不再落账
  const again = registry.settle(rec.executionId, runId, { status: 'failed', stopReason: 'x', outcomeNote: 'y', memoryId: null, memoryUnsealed: false });
  assert.equal(again.status, 'succeeded');
  assert.equal(saves.length, savesAfterFirst);
  // runId 换代拒绝（新记录旧 runId 结算不动）
  const rec2 = registry.create(inputOf());
  const untouched = registry.settle(rec2.executionId, 'run-stale', { status: 'failed', stopReason: 'x', outcomeNote: null, memoryId: null, memoryUnsealed: false });
  assert.equal(untouched.status, 'queued');
  // 非终态 patch 拒绝
  const rejected = registry.settle(rec2.executionId, registry.get(rec2.executionId).runId, { status: 'running', stopReason: null, outcomeNote: null, memoryId: null, memoryUnsealed: false });
  assert.equal(rejected.status, 'queued');
});

test('4 hydrate 重启对账（§10.4）：非终态 → interrupted', () => {
  const { registry, saves } = mkRegistry();
  const stale = [
    { ...registry.create(inputOf({ rootSessionId: 'r-a' })) , status: 'running' },
    { ...registry.create(inputOf({ rootSessionId: 'r-b' })) },
    { executionId: 'exec-done', runId: 'run-x', rootSessionId: 'r-c', parentExecutionId: null, level: 3, nativeSessionId: 'c', nativeAgentId: null, originToolCallId: null, taskKind: 'delegate', status: 'succeeded', capabilities: { tools: [] }, purpose: 'p', createdAt: 1, settledAt: 2, memoryId: 'm', executionMode: 'L3-session', stopReason: 'completed', outcomeNote: null, memoryUnsealed: false },
  ];
  // 手工构造带状态的装载面（create 只产 queued——直接注入盘上形状）
  const { registry: fresh } = mkRegistry();
  const reconciled = fresh.hydrate(stale);
  assert.equal(reconciled, 2, '两条非终态对账');
  assert.equal(fresh.get('exec-done').status, 'succeeded', '终态原样');
  for (const rec of stale.slice(0, 2)) {
    const fixed = fresh.get(rec.executionId);
    assert.equal(fixed.status, 'interrupted');
    assert.match(fixed.outcomeNote, /重启对账/);
  }
});

test('5 listByRoot 根边界（§3.3.1）', () => {
  const { registry } = mkRegistry();
  registry.create(inputOf({ rootSessionId: 'r1' }));
  registry.create(inputOf({ rootSessionId: 'r1' }));
  registry.create(inputOf({ rootSessionId: 'r2' }));
  assert.equal(registry.listByRoot('r1').length, 2);
  assert.equal(registry.listByRoot('r2').length, 1);
  assert.equal(registry.listByRoot('r3').length, 0);
});

test('6 溢出淘汰：最旧终态先出，运行中永不淘汰', () => {
  const { registry } = mkRegistry(3);
  const a = registry.create(inputOf());
  const b = registry.create(inputOf());
  const c = registry.create(inputOf());
  const d = registry.create(inputOf()); // 触发淘汰（a 尚 queued——不淘汰非终态）
  assert.equal(registry.stats().total, 4, '无终态可淘汰时不删运行中');
  registry.settle(a.executionId, a.runId, { status: 'succeeded', stopReason: 'completed', outcomeNote: null, memoryId: null, memoryUnsealed: false });
  const e = registry.create(inputOf()); // 超限且 a 已终态 → 淘汰 a
  assert.equal(registry.stats().total, 4);
  assert.equal(registry.get(a.executionId), undefined, '最旧终态被淘');
  assert.ok(registry.get(e.executionId) !== undefined);
  assert.equal(registry.stats().evicted, 1);
});

test('7 stats 计数', () => {
  const { registry } = mkRegistry();
  registry.create(inputOf());
  registry.create(inputOf());
  const stats = registry.stats();
  assert.equal(stats.total, 2);
  assert.equal(stats.byStatus.queued, 2);
});

test('9 修复批 C1：hydrate 装载超限即收敛（重启后内存态不越 maxRecords）', () => {
  const { registry } = mkRegistry(2);
  const settledRec = (id, settledAt) => ({
    executionId: id, runId: `run-${id}`, rootSessionId: 'r-h', parentExecutionId: null, level: 3,
    nativeSessionId: null, nativeAgentId: null, originToolCallId: null, taskKind: 'delegate',
    status: 'succeeded', capabilities: { tools: [] }, purpose: 'p', createdAt: 1, settledAt,
    memoryId: null, executionMode: 'L3-session', stopReason: 'completed', outcomeNote: null, memoryUnsealed: false,
  });
  registry.hydrate([settledRec('e-old', 1), settledRec('e-mid', 2), settledRec('e-new', 3)]);
  assert.equal(registry.stats().total, 2, '超限装载后立即淘汰');
  assert.equal(registry.get('e-old'), undefined, '最旧终态先出');
  assert.ok(registry.get('e-new') !== undefined);
});

test('8 修复批 B[6]：某根全部记录淘汰后 listByRoot 语义正确、新记录照常索引', () => {
  const { registry } = mkRegistry(2);
  const a = registry.create(inputOf({ rootSessionId: 'r1' }));
  registry.settle(a.executionId, a.runId, { status: 'succeeded', stopReason: 'completed', outcomeNote: null, memoryId: null, memoryUnsealed: false });
  registry.create(inputOf({ rootSessionId: 'r1' })); // queued，不可淘
  registry.create(inputOf({ rootSessionId: 'r2' })); // 触发超限
  // a 已终态 → 被淘；r1 还剩一条 queued（不淘）
  assert.equal(registry.get(a.executionId), undefined);
  assert.equal(registry.listByRoot('r1').length, 1);
  assert.equal(registry.listByRoot('r2').length, 1);
  // r1 剩余记录也结算后，再来新记录触发淘汰 → r1 空索引语义正确
  const rest = registry.listByRoot('r1')[0];
  registry.settle(rest.executionId, rest.runId, { status: 'failed', stopReason: 'x', outcomeNote: null, memoryId: null, memoryUnsealed: false });
  const fresh = registry.create(inputOf({ rootSessionId: 'r1' }));
  assert.deepEqual(registry.listByRoot('r1').map((r) => r.executionId), [fresh.executionId], '空根索引无残留、新记录正常');
});