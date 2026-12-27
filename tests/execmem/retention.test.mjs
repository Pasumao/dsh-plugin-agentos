/**
 * retention.test.mjs — §6.9 转录保留期（P5）：纯判定面 + 配置域 + memory_read 过期档。
 *
 * 测试 ↔ 设计条款对照：
 *   1  isTranscriptExpired 纯判定：无限期恒 false / 过期 true / 未过期 false /
 *      无锚点恒 false / settledAt 缺失落 createdAt / 到期==now 即过期（<= 语义）
 *   2  配置域：缺省 null（= L3 原文默认保留）/ 显式 null 保留 / 合法正整数保留 /
 *      0·负·非整数·超界·非数 → 响亮忽略 + 回退 null（maxSteps 同款防御）
 *   3  memory_read depth=transcript：过期 → EXECMEM_TRANSCRIPT_EXPIRED + integrity
 *      懒标 transcript-expired（内存+信封）+ 会话查询零调用；summary 档不受影响
 *   4  保留期内 / 未配保留 → 正常读取（回归不破坏 P2-B transcript 档）
 *   5  transcript-expired 持久化往返（保存通道收标记 → hydrate 重载完好，校对批缺口①）
 *   6  工具面闸 sq 缺席档：过期 + 会话查询缺席 → EXPIRED 非 UNAVAILABLE（校对批缺口②）
 *
 * 运行：npm run build 后 `node --test tests/execmem/retention.test.mjs`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTranscriptExpired, RETENTION_DAY_MS } from '../../dist/execmem/retention.js';
import { normalizeExecmemConfig } from '../../dist/execmem/config.js';
import { createExecmemTools } from '../../dist/tools/execmem-tools.js';
import { MemoryStore } from '../../dist/execmem/memory.js';

const fakePersist = () => ({
  saveExecution: async () => true, saveMemory: async () => true,
  load: () => ({ executions: [], memory: [], invalid: [], source: 'memory-only' }), close: async () => {},
});

const nodeOf = (settledAt, anchored = true) => ({
  settledAt,
  createdAt: 1_000,
  evidenceRefs: anchored ? [{ sourceEventSeq: 9 }] : [{ sourceEventSeq: null }],
});

const NOW = 1_700_000_000_000;

test('1 isTranscriptExpired 纯判定（§6.9 过期语义）', () => {
  // 无限期保留（缺省档）恒 false——哪怕「看起来很旧」
  assert.equal(isTranscriptExpired(nodeOf(NOW - 999 * RETENTION_DAY_MS), null, NOW), false);
  assert.equal(isTranscriptExpired(nodeOf(NOW - 999 * RETENTION_DAY_MS), undefined, NOW), false);
  assert.equal(isTranscriptExpired(nodeOf(NOW - 999 * RETENTION_DAY_MS), 0, NOW), false, '0 = 无限期');
  assert.equal(isTranscriptExpired(nodeOf(NOW - 999 * RETENTION_DAY_MS), -3, NOW), false);
  assert.equal(isTranscriptExpired(nodeOf(NOW - 999 * RETENTION_DAY_MS), Number.NaN, NOW), false, '非数防御');
  // 过期 / 未过期
  assert.equal(isTranscriptExpired(nodeOf(NOW - 10 * RETENTION_DAY_MS), 7, NOW), true, '10 天前结算 + 7 天保留 → 过期');
  assert.equal(isTranscriptExpired(nodeOf(NOW - 2 * RETENTION_DAY_MS), 30, NOW), false, '2 天前结算 + 30 天保留 → 未过期');
  // 边界：到期 == now 即过期（<= 语义），差 1ms 不过期
  assert.equal(isTranscriptExpired(nodeOf(NOW - 7 * RETENTION_DAY_MS), 7, NOW), true);
  assert.equal(isTranscriptExpired(nodeOf(NOW - 7 * RETENTION_DAY_MS + 1), 7, NOW), false);
  // 无锚点恒 false（原文本就不可读——UNAVAILABLE 档另行如实）
  assert.equal(isTranscriptExpired(nodeOf(NOW - 999 * RETENTION_DAY_MS, false), 7, NOW), false);
  // settledAt 缺失 → 落 createdAt（createdAt=1000 早已过期）
  assert.equal(isTranscriptExpired(nodeOf(null), 7, NOW), true);
});

test('2 配置域 transcriptRetentionDays（§6.9/§11 同款防御）', () => {
  const base = normalizeExecmemConfig({});
  assert.equal(base.config.transcriptRetentionDays, null, '缺省 = 无限期保留（L3 原文默认保留）');
  assert.deepEqual(base.invalid, []);
  assert.equal(normalizeExecmemConfig({ transcriptRetentionDays: null }).config.transcriptRetentionDays, null, '显式 null 保留');
  assert.equal(normalizeExecmemConfig({ transcriptRetentionDays: 30 }).config.transcriptRetentionDays, 30);
  assert.equal(normalizeExecmemConfig({ transcriptRetentionDays: 1 }).config.transcriptRetentionDays, 1);
  assert.equal(normalizeExecmemConfig({ transcriptRetentionDays: 3650 }).config.transcriptRetentionDays, 3650);
  for (const bad of [0, -1, 1.5, '30', 3651, true, {}]) {
    const r = normalizeExecmemConfig({ transcriptRetentionDays: bad });
    assert.equal(r.config.transcriptRetentionDays, null, `非法值 ${JSON.stringify(bad)} 回退 null`);
    assert.equal(r.invalid.some((l) => l.includes('transcriptRetentionDays')), true, `非法值 ${JSON.stringify(bad)} 响亮忽略行`);
  }
});

const execOf = (sid) => ({ agent: { session: { id: sid, header: { cwd: 'D:\\ws' } } }, callId: 'c1' });
const mkSQ = (docs) => {
  const seen = { session: null };
  return { sq: { listEvents: async () => [], filterEvents: async (sid) => { seen.session = sid; return docs; } }, seen };
};
const readTool = (memory, extra) => createExecmemTools({ engine: null, memory, ...extra })
  .find((t) => t.name === 'memory_read');
const anchorNode = async (store, originId, settledAt, child = 'child-1') => {
  const r = await store.append({
    rootSessionId: 'root-1', originExecutionId: originId, parentMemoryId: null,
    ancestorExecutionIds: [originId], summary: '结论：host=db.internal.svc', outcome: 'succeeded',
    evidenceRefs: [{ kind: 'native-session', sourceSessionId: child, capturedFormatVersion: 4, sourceEventSeq: 9 }],
    keywordSource: 'app.toml host', settledAt,
  });
  return r.node.memoryId;
};

test('3 memory_read transcript 档：过期 → 懒标 + 拒绝核对（会话查询零调用）', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const memoryId = await anchorNode(store, 'e-old', Date.now() - 10 * RETENTION_DAY_MS, 'child-old');
  const { sq, seen } = mkSQ([{ seq: 9, type: 'tool-result', text: 'host = "db.internal.svc"', surface: 'current' }]);
  const read = readTool(store, { getSessionQuery: () => sq, transcriptRetentionDays: 7 });
  const out = await read.execute({ memoryId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'EXECMEM_TRANSCRIPT_EXPIRED');
  assert.match(out.error.message, /保留期/);
  assert.equal(out.memory.integrity.state, 'transcript-expired', '信封携带已标记视图');
  assert.equal(seen.session, null, '会话查询零调用（拒绝核对原文）');
  assert.equal(store.get(memoryId).integrity.state, 'transcript-expired', '懒标记落库（内存态）');
  // summary 档不受影响（§6.9：摘要可以保留）
  const sum = await read.execute({ memoryId, depth: 'summary' }, execOf('root-1'));
  assert.equal(sum.ok, true);
  assert.equal(sum.memory.summary.includes('db.internal.svc'), true);
});

test('4 memory_read transcript 档：保留期内 / 未配保留 → 正常读取（回归）', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const memoryId = await anchorNode(store, 'e-fresh', Date.now());
  const { sq, seen } = mkSQ([{ seq: 9, type: 'message', text: 'hi', surface: 'current' }]);
  // 保留期内（30 天）→ 正常读 + integrity 落 ok
  const withDays = readTool(store, { getSessionQuery: () => sq, transcriptRetentionDays: 30 });
  const ok = await withDays.execute({ memoryId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(ok.ok, true, '保留期内正常读取');
  assert.equal(seen.session, 'child-1');
  assert.equal(store.get(memoryId).integrity.state, 'ok');
  // 未配保留（deps 缺席）→ 无限期，恒可读
  const noCfg = readTool(store, { getSessionQuery: () => sq });
  const ok2 = await noCfg.execute({ memoryId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(ok2.ok, true, '无限期档恒可读');
  // 旧节点但保留期很长 → 仍可读（过期判定按配置天数，不按绝对年龄）
  const oldStore = new MemoryStore(fakePersist(), 2000, () => {});
  const oldId = await anchorNode(oldStore, 'e-old2', Date.now() - 400 * RETENTION_DAY_MS);
  const { sq: sq2 } = mkSQ([{ seq: 9, type: 'message', text: 'hi', surface: 'current' }]);
  const longCfg = readTool(oldStore, { getSessionQuery: () => sq2, transcriptRetentionDays: 3650 });
  const ok3 = await longCfg.execute({ memoryId: oldId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(ok3.ok, true, '400 天前节点 + 10 年保留期 → 未过期');
});

test('5 transcript-expired 持久化往返（保存通道 → hydrate 重载完好）', async () => {
  const saved = [];
  const persist = {
    saveExecution: async () => true,
    saveMemory: async (node) => { saved.push(node); return true; },
    load: () => ({ executions: [], memory: [], invalid: [], source: 'file' }),
    close: async () => {},
  };
  const store = new MemoryStore(persist, 2000, () => {});
  const r = await store.append({
    rootSessionId: 'root-1', originExecutionId: 'e-rt', parentMemoryId: null,
    ancestorExecutionIds: ['e-rt'], summary: '往返结论', outcome: 'succeeded',
    evidenceRefs: [{ kind: 'native-session', sourceSessionId: 'child-rt', capturedFormatVersion: 4, sourceEventSeq: 7 }],
    keywordSource: '往返', settledAt: Date.now(),
  });
  await store.setIntegrity(r.node.memoryId, 'transcript-expired');
  assert.ok(saved.some((n) => n.memoryId === r.node.memoryId && n.integrity.state === 'transcript-expired'), '保存通道收到过期标记');
  const reloaded = new MemoryStore(persist, 2000, () => {});
  reloaded.hydrate(saved);
  assert.equal(reloaded.get(r.node.memoryId).integrity.state, 'transcript-expired', '重载后过期标记完好（schemas 只验 string 不枚举隔离）');
});

test('6 工具面闸 sq 缺席档：过期 + 会话查询缺席 → EXPIRED 非 UNAVAILABLE', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const memoryId = await anchorNode(store, 'e-nosq', Date.now() - 10 * RETENTION_DAY_MS);
  const read = readTool(store, { transcriptRetentionDays: 7 }); // 不注入 getSessionQuery
  const out = await read.execute({ memoryId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'EXECMEM_TRANSCRIPT_EXPIRED', '保留闸先于 sq 缺席降级（过期是确定结论）');
});