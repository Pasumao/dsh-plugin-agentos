/**
 * recall-tools.test.mjs — P2/P2-B 记忆回想工具面单测（设计书 §6.6A/§6.7/§13 P2/§10.3 →
 * src/tools/execmem-tools.ts 的 memory_search / memory_read + sessionquery 接线）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  memory_search 关键词命中（根内）+ 最新优先 + limit 有界
 *  2  memory_search 状态过滤 + 非法 status 结构化拒绝
 *  3  memory_search 跨根不可见（§3.3.1 一个根）
 *  4  memory_read 按地址取全文（detail 缺省档）+ 证据/关键词/子目录/完整性
 *  5  memory_read 跨根拒绝（§10.3）→ EXECMEM_CROSS_ROOT
 *  6  memory_read 不存在地址 → EXECMEM_MEMORY_NOT_FOUND
 *  7  门控：memory 缺席 → EXECMEM_DISABLED；模块板关 → EXECMEM_MODULE_DISABLED；无会话 → NO_SESSION
 *  8  args 非对象守卫（绝不 throw）
 *  9  修复批 P2-A 回归（摘要子串回退/单字符/limit 口径/空串大小写）
 *  10 memory_read depth=summary 轻量档（§6.6A 深度选择）
 *  11 memory_read depth/窗口参数闸（非法值结构化拒绝）
 *  12 memory_read depth=transcript 有界原文窗口（假 sessionQuery；integrity→ok）
 *  13 transcript 档降级：服务缺席/无消息级坐标 → EXECMEM_TRANSCRIPT_UNAVAILABLE
 *  14 transcript 档原文缺席 → EXECMEM_TRANSCRIPT_MISSING + integrity→transcript-missing（§6.9）
 *  15 transcript 档分段窗口（around_seq/before/after → seq 范围子句）
 *  16 transcript 档硬上限截断（事件数帽/单条文本帽 → truncated 如实，§11）
 *
 * 运行：npm run build 后 `node --test "tests/execmem/recall-tools.test.mjs"`。零真实宿主。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExecmemTools } from '../../dist/tools/execmem-tools.js';
import { MemoryStore } from '../../dist/execmem/memory.js';

const fakePersist = () => ({
  saveExecution: async () => true, saveMemory: async () => true,
  load: () => ({ executions: [], memory: [], invalid: [], source: 'memory-only' }), close: async () => {},
});

/** 建一个含三节点（根1×2 + 根2×1）的记忆库，返回 {store, ids}。 */
const mkMemory = async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const a = await store.append({ rootSessionId: 'root-1', originExecutionId: 'e1', parentMemoryId: null, ancestorExecutionIds: ['e1'], summary: '找到配置文件 app.toml，host=db.internal.svc', outcome: 'succeeded', evidenceRefs: [{ kind: 'native-session', sourceSessionId: 'child-1', capturedFormatVersion: 4, sourceEventSeq: null }], keywordSource: '找配置文件 app.toml host', settledAt: 100 });
  const b = await store.append({ rootSessionId: 'root-1', originExecutionId: 'e2', parentMemoryId: null, ancestorExecutionIds: ['e2'], summary: '部署任务失败', outcome: 'failed', evidenceRefs: [], keywordSource: '部署 deploy 失败', settledAt: 200 });
  const c = await store.append({ rootSessionId: 'root-2', originExecutionId: 'e3', parentMemoryId: null, ancestorExecutionIds: ['e3'], summary: '根二的 app.toml 记忆', outcome: 'succeeded', evidenceRefs: [], keywordSource: '根二 app.toml', settledAt: 300 });
  return { store, ids: { a: a.node.memoryId, b: b.node.memoryId, c: c.node.memoryId } };
};

const execOf = (sid) => ({ agent: { session: { id: sid, header: { cwd: 'D:\\ws' } } }, callId: 'c1' });
const mkTools = (memory, isEnabled, getSessionQuery, registry) => {
  const tools = createExecmemTools({
    engine: null, memory,
    ...(isEnabled !== undefined ? { isEnabled } : {}),
    ...(getSessionQuery !== undefined ? { getSessionQuery } : {}),
    ...(registry !== undefined ? { registry } : {}),
  });
  return { search: tools.find((t) => t.name === 'memory_search'), read: tools.find((t) => t.name === 'memory_read') };
};

/** 假 ctx.sessionQuery（filterEvents 语义文档窗；seen 记录调用参数供断言）。 */
const mkSQ = (docs, opts = {}) => {
  const seen = { session: null, filters: null };
  const sq = {
    listEvents: async () => opts.events ?? [],
    filterEvents: async (sid, filters) => {
      seen.session = sid;
      seen.filters = filters;
      if (opts.error !== undefined) throw opts.error;
      return docs;
    },
    ...(opts.traceEvent !== undefined ? { traceEvent: opts.traceEvent } : {}),
  };
  return { sq, seen };
};

/** 建一个带消息级证据坐标（sourceEventSeq）的节点，供 transcript 档消费。 */
const mkAnchorMemory = async (store, root = 'root-1', seq = 9, child = 'child-1') => {
  const r = await store.append({
    rootSessionId: root, originExecutionId: `e-anchor-${seq}-${child}`, parentMemoryId: null,
    ancestorExecutionIds: [`e-anchor-${seq}-${child}`],
    summary: '锚点记忆：找到 app.toml', outcome: 'succeeded',
    evidenceRefs: [{ kind: 'native-session', sourceSessionId: child, capturedFormatVersion: 4, sourceEventSeq: seq }],
    keywordSource: 'app.toml 锚点', settledAt: 500,
  });
  return r.node.memoryId;
};

test('1 memory_search 关键词命中（根内）+ 最新优先 + limit', async () => {
  const { store, ids } = await mkMemory();
  const { search } = mkTools(store);
  const out = await search.execute({ query: 'app.toml' }, execOf('root-1'));
  assert.equal(out.ok, true);
  assert.equal(out.count, 1, '根1 内只有 e1 命中 app.toml（e3 在根2 不可见）');
  assert.equal(out.matches[0].memoryId, ids.a);
  assert.equal(out.matches[0].outcome, 'succeeded');
  // 最新优先：无 query 列全部根1 节点，settledAt 降序（e2=200 先于 e1=100）
  const all = await search.execute({}, execOf('root-1'));
  assert.equal(all.count, 2);
  assert.equal(all.matches[0].memoryId, ids.b, '最新（settledAt 200）优先');
  // limit 有界
  const lim = await search.execute({ limit: 1 }, execOf('root-1'));
  assert.equal(lim.count, 1);
});

test('2 memory_search 状态过滤 + 非法 status 拒绝', async () => {
  const { store, ids } = await mkMemory();
  const { search } = mkTools(store);
  const failed = await search.execute({ status: 'failed' }, execOf('root-1'));
  assert.equal(failed.count, 1);
  assert.equal(failed.matches[0].memoryId, ids.b);
  const bad = await search.execute({ status: 'banana' }, execOf('root-1'));
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'EXECMEM_TICKET_INVALID');
});

test('3 memory_search 跨根不可见（§3.3.1）', async () => {
  const { store, ids } = await mkMemory();
  const { search } = mkTools(store);
  // 根1 搜 app.toml 不应见根2 的 e3；根2 搜则见 e3 不见 e1
  const r1 = await search.execute({ query: 'app.toml' }, execOf('root-1'));
  assert.ok(r1.matches.every((m) => m.memoryId !== ids.c), '根1 不见根2 节点');
  const r2 = await search.execute({ query: 'app.toml' }, execOf('root-2'));
  assert.equal(r2.count, 1);
  assert.equal(r2.matches[0].memoryId, ids.c);
});

test('4 memory_read 按地址取全文 + 字段齐全', async () => {
  const { store, ids } = await mkMemory();
  const { read } = mkTools(store);
  const out = await read.execute({ memoryId: ids.a }, execOf('root-1'));
  assert.equal(out.ok, true);
  assert.equal(out.memory.memoryId, ids.a);
  assert.equal(out.memory.summary, '找到配置文件 app.toml，host=db.internal.svc');
  assert.equal(out.memory.outcome, 'succeeded');
  assert.equal(out.memory.evidenceRefs[0].sourceSessionId, 'child-1');
  assert.equal(out.memory.evidenceRefs[0].capturedFormatVersion, 4);
  assert.ok(out.memory.keywords.length > 0);
  assert.deepEqual(out.memory.childrenIndex, []);
  assert.equal(out.memory.integrity.state, 'unverified');
  assert.equal(out.memory.originExecutionId, 'e1');
});

test('5 memory_read 跨根拒绝（§10.3）', async () => {
  const { store, ids } = await mkMemory();
  const { read } = mkTools(store);
  const out = await read.execute({ memoryId: ids.a }, execOf('root-2')); // e1 属根1，用根2 读
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'EXECMEM_CROSS_ROOT');
});

test('6 memory_read 不存在地址 → NOT_FOUND', async () => {
  const { store } = await mkMemory();
  const { read } = mkTools(store);
  const out = await read.execute({ memoryId: 'mem-不存在' }, execOf('root-1'));
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'EXECMEM_MEMORY_NOT_FOUND');
});

test('7 门控：memory 缺席/模块关/无会话', async () => {
  const noMem = mkTools(null);
  const o1 = await noMem.search.execute({ query: 'x' }, execOf('root-1'));
  assert.equal(o1.error.code, 'EXECMEM_DISABLED');
  const o1b = await noMem.read.execute({ memoryId: 'mem-1' }, execOf('root-1'));
  assert.equal(o1b.error.code, 'EXECMEM_DISABLED');

  const { store } = await mkMemory();
  const gated = mkTools(store, () => false);
  const o2 = await gated.search.execute({ query: 'x' }, execOf('root-1'));
  assert.equal(o2.error.code, 'EXECMEM_MODULE_DISABLED');

  const open = mkTools(store);
  const o3 = await open.search.execute({ query: 'x' }, { agent: {} }); // 无会话
  assert.equal(o3.error.code, 'EXECMEM_NO_SESSION');
  const o4 = await open.read.execute({ memoryId: 'mem-1' }, { agent: {} });
  assert.equal(o4.error.code, 'EXECMEM_NO_SESSION');
});

test('8 args 非对象守卫（绝不 throw）', async () => {
  const { store } = await mkMemory();
  const { search, read } = mkTools(store);
  for (const bad of [null, undefined, 'x', 42, ['a'], true]) {
    let s, r;
    assert.doesNotThrow(() => { s = search.execute(bad, execOf('root-1')); }, `search args=${String(bad)}`);
    assert.doesNotThrow(() => { r = read.execute(bad, execOf('root-1')); }, `read args=${String(bad)}`);
    assert.equal(s.ok, false);
    assert.equal(r.ok, false);
  }
});

test('9 修复批 P2-A 回归：摘要子串回退 + 单字符查询 + limit 口径 + 空串/大小写', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  // 节点A：关键词源（alpha）与摘要（gamma）不重叠——测「摘要子串回退」分支
  const a = await store.append({ rootSessionId: 'r', originExecutionId: 'ea', parentMemoryId: null, ancestorExecutionIds: ['ea'], summary: 'beta gamma delta report', outcome: 'succeeded', evidenceRefs: [], keywordSource: 'alpha', settledAt: 10 });
  // 节点B：CJK 摘要，关键词源（任务）不重叠——测「单字符查询原始串回退」
  const b = await store.append({ rootSessionId: 'r', originExecutionId: 'eb', parentMemoryId: null, ancestorExecutionIds: ['eb'], summary: '网络故障诊断报告', outcome: 'failed', evidenceRefs: [], keywordSource: '任务', settledAt: 20 });
  const tools = createExecmemTools({ engine: null, memory: store });
  const search = tools.find((t) => t.name === 'memory_search');
  const exec = { agent: { session: { id: 'r', header: { cwd: 'D:\\ws' } } }, callId: 'c' };

  const s1 = await search.execute({ query: 'gamma' }, exec);
  assert.equal(s1.count, 1, 'gamma 不在 keywords 但在 summary → 子串回退命中');
  assert.equal(s1.matches[0].memoryId, a.node.memoryId);

  const s2 = await search.execute({ query: '网' }, exec);
  assert.equal(s2.count, 1, '单字符 CJK（extractKeywords 产不出词）→ 原始串子串回退命中');
  assert.equal(s2.matches[0].memoryId, b.node.memoryId);

  // limit 口径一致：0/负/非数 → 缺省 20（列全部 2 条）
  assert.equal((await search.execute({ limit: 0 }, exec)).count, 2);
  assert.equal((await search.execute({ limit: -5 }, exec)).count, 2);
  assert.equal((await search.execute({ limit: 'x' }, exec)).count, 2);
  // 空串/纯空白 query = 无查询（列全部）
  assert.equal((await search.execute({ query: '   ' }, exec)).count, 2);
  // status 大小写敏感：'Succeeded' 非法 → 结构化拒绝
  const bad = await search.execute({ status: 'Succeeded' }, exec);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'EXECMEM_TICKET_INVALID');
});

test('10 memory_read depth=summary 轻量档（§6.6A）', async () => {
  const { store, ids } = await mkMemory();
  // 长摘要节点：300 字符帽截断
  const longNode = await store.append({
    rootSessionId: 'root-1', originExecutionId: 'e-long', parentMemoryId: null, ancestorExecutionIds: ['e-long'],
    summary: 'x'.repeat(400), outcome: 'succeeded',
    evidenceRefs: [{ kind: 'native-session', sourceSessionId: 'child-x', capturedFormatVersion: 4, sourceEventSeq: null }],
    keywordSource: 'long', settledAt: 400,
  });
  const { read } = mkTools(store);
  const out = await read.execute({ memoryId: ids.a, depth: 'summary' }, execOf('root-1'));
  assert.equal(out.ok, true);
  assert.equal(out.memory.memoryId, ids.a);
  assert.equal(out.memory.outcome, 'succeeded');
  assert.equal(out.memory.nativeSessionId, 'child-1', 'summary 档带证据会话编号');
  assert.equal(out.memory.keywords, undefined, '轻量档不带关键词索引');
  assert.equal(out.memory.summary, '找到配置文件 app.toml，host=db.internal.svc');
  const outLong = await read.execute({ memoryId: longNode.node.memoryId, depth: 'summary' }, execOf('root-1'));
  assert.equal(outLong.memory.summary.length, 300, '300 字符帽截断');
  assert.ok(outLong.memory.summary.endsWith('…'));
});

test('11 memory_read depth/窗口参数闸', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const { ids } = await mkMemory();
  const { read } = mkTools(store);
  const badDepth = await read.execute({ memoryId: ids.a, depth: 'banana' }, execOf('root-1'));
  assert.equal(badDepth.ok, false);
  assert.equal(badDepth.error.code, 'EXECMEM_TICKET_INVALID');
  const anchorId = await mkAnchorMemory(store);
  const { sq } = mkSQ([]);
  const tools2 = mkTools(store, undefined, () => sq);
  const neg = await tools2.read.execute({ memoryId: anchorId, depth: 'transcript', around_seq: -1 }, execOf('root-1'));
  assert.equal(neg.ok, false);
  assert.equal(neg.error.code, 'EXECMEM_TICKET_INVALID');
});

test('12 memory_read depth=transcript 有界原文窗口（integrity→ok）', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const anchorId = await mkAnchorMemory(store);
  const docs = [
    { seq: 8, type: 'message', text: '任务单渲染文本', surface: 'current' },
    { seq: 9, type: 'message', text: '最终结论：host=db.internal.svc', surface: 'current' },
  ];
  const { sq, seen } = mkSQ(docs, { traceEvent: async () => ({ replacedBy: undefined }) });
  const { read } = mkTools(store, undefined, () => sq);
  const out = await read.execute({ memoryId: anchorId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(out.ok, true);
  assert.equal(out.transcript.sessionId, 'child-1');
  assert.equal(out.transcript.anchorSeq, 9);
  assert.equal(out.transcript.startSeq, 0, '9-12 → 钳到 0');
  assert.equal(out.transcript.endSeq, 13);
  assert.equal(out.transcript.lines.length, 2);
  assert.deepEqual(seen.filters, [{ kind: 'seq', from: 0, to: 13 }], 'seq 范围子句 = {kind,from,to} 含两端');
  assert.match(out.transcriptText, /最终结论/);
  assert.match(out.transcriptText, /^三级短会话 child-1 有界转录/, '无 registry 依赖 → 来源行落回三级短会话（旧行为零回归）');
  assert.equal(store.get(anchorId).integrity.state, 'ok', '核对成功 → integrity 落 ok');
  assert.equal(out.memory.integrity.state, 'ok');
});

test('12b memory_read transcript 来源行层级渲染（Nit 修复）：registry 命中 L2 → 二级上下文会话；缺席/漂移/抛错 → 三级短会话', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const anchorId = await mkAnchorMemory(store); // originExecutionId = e-anchor-9-child-1
  const docs = [{ seq: 9, type: 'message', text: '最终结论：host=db.internal.svc', surface: 'current' }];
  const { sq } = mkSQ(docs);
  // registry 命中 L2 → 来源行如实渲染二级
  const l2Tools = mkTools(store, undefined, () => sq, { get: (id) => (id === 'e-anchor-9-child-1' ? { executionId: id, level: 2 } : undefined) });
  const l2Out = await l2Tools.read.execute({ memoryId: anchorId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(l2Out.ok, true);
  assert.match(l2Out.transcriptText, /^二级上下文会话 child-1 有界转录/, 'L2 执行 → 来源行渲染「二级上下文会话」');
  // registry 命中 L3 → 三级短会话
  const l3Tools = mkTools(store, undefined, () => sq, { get: () => ({ level: 3 }) });
  const l3Out = await l3Tools.read.execute({ memoryId: anchorId, depth: 'transcript' }, execOf('root-1'));
  assert.match(l3Out.transcriptText, /^三级短会话 child-1 有界转录/, 'L3 执行 → 三级短会话');
  // registry 查不到（形状漂移）→ 落回三级
  const missTools = mkTools(store, undefined, () => sq, { get: () => undefined });
  const missOut = await missTools.read.execute({ memoryId: anchorId, depth: 'transcript' }, execOf('root-1'));
  assert.match(missOut.transcriptText, /^三级短会话/, '查不到 → 落回三级短会话');
  // registry 探测抛错 → 不炸，落回三级
  const boomTools = mkTools(store, undefined, () => sq, { get: () => { throw new Error('boom'); } });
  const boomOut = await boomTools.read.execute({ memoryId: anchorId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(boomOut.ok, true, 'registry 抛错不炸工具');
  assert.match(boomOut.transcriptText, /^三级短会话/, 'registry 抛错 → 落回三级短会话');
});

test('13 transcript 档降级：服务缺席/无消息级坐标 → UNAVAILABLE', async () => {
  const { store, ids } = await mkMemory(); // 节点 a 的坐标 sourceEventSeq=null；节点 b 无证据
  // ① sessionQuery 缺席
  const noSq = mkTools(store);
  const o1 = await noSq.read.execute({ memoryId: ids.a, depth: 'transcript' }, execOf('root-1'));
  assert.equal(o1.ok, false);
  assert.equal(o1.error.code, 'EXECMEM_TRANSCRIPT_UNAVAILABLE');
  assert.match(o1.error.message, /缺席/);
  // ② 有服务但节点无消息级坐标
  const { sq } = mkSQ([]);
  const withSq = mkTools(store, undefined, () => sq);
  const o2 = await withSq.read.execute({ memoryId: ids.a, depth: 'transcript' }, execOf('root-1'));
  assert.equal(o2.error.code, 'EXECMEM_TRANSCRIPT_UNAVAILABLE');
  assert.match(o2.error.message, /没有消息级证据坐标/);
  const o3 = await withSq.read.execute({ memoryId: ids.b, depth: 'transcript' }, execOf('root-1'));
  assert.equal(o3.error.code, 'EXECMEM_TRANSCRIPT_UNAVAILABLE');
});

test('14 transcript 档原文缺席 → MISSING + integrity→transcript-missing（§6.9）', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const anchorId = await mkAnchorMemory(store);
  const { sq } = mkSQ([], { error: Object.assign(new Error('gone'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }) });
  const { read } = mkTools(store, undefined, () => sq);
  const out = await read.execute({ memoryId: anchorId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'EXECMEM_TRANSCRIPT_MISSING');
  assert.match(out.error.message, /transcript-missing/);
  assert.equal(out.memory.integrity.state, 'transcript-missing', '回执带失效标记视图');
  assert.equal(store.get(anchorId).integrity.state, 'transcript-missing', '库内 integrity 已落失效');
});

test('15 transcript 档分段窗口（around_seq/before/after → seq 范围）', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const anchorId = await mkAnchorMemory(store, 'root-1', 30);
  const { sq, seen } = mkSQ([]);
  const { read } = mkTools(store, undefined, () => sq);
  const out = await read.execute({ memoryId: anchorId, depth: 'transcript', around_seq: 30, before: 3, after: 2 }, execOf('root-1'));
  assert.equal(out.ok, true);
  assert.deepEqual(seen.filters, [{ kind: 'seq', from: 27, to: 32 }]);
  // 钳制 [0,50]：before 999 → 50
  const out2 = await read.execute({ memoryId: anchorId, depth: 'transcript', around_seq: 30, before: 999 }, execOf('root-1'));
  assert.equal(out2.ok, true);
  assert.deepEqual(seen.filters, [{ kind: 'seq', from: 0, to: 34 }], '30-50 → 钳 0；30+4 缺省 after');
});

test('16 transcript 档硬上限截断（事件数帽/单条文本帽，§11）', async () => {
  const store = new MemoryStore(fakePersist(), 2000, () => {});
  const anchorId = await mkAnchorMemory(store);
  // ① 事件数帽 64：给 70 条
  const many = Array.from({ length: 70 }, (_, i) => ({ seq: i, type: 'message', text: `t${i}`, surface: 'current' }));
  const { sq: sq1 } = mkSQ(many);
  const tools1 = mkTools(store, undefined, () => sq1);
  const o1 = await tools1.read.execute({ memoryId: anchorId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(o1.ok, true);
  assert.equal(o1.transcript.lines.length, 64, '事件数帽 64');
  assert.equal(o1.transcript.truncated, true);
  assert.match(o1.transcriptText, /分段再读/);
  // ② 单条文本帽 1500
  const longDoc = [{ seq: 9, type: 'message', text: 'y'.repeat(3000), surface: 'current' }];
  const { sq: sq2 } = mkSQ(longDoc);
  const tools2 = mkTools(store, undefined, () => sq2);
  const o2 = await tools2.read.execute({ memoryId: anchorId, depth: 'transcript' }, execOf('root-1'));
  assert.equal(o2.ok, true);
  assert.equal(o2.transcript.lines[0].text.length, 1501, '1500 字符 + 省略标记');
  assert.equal(o2.transcript.lines[0].truncated, true);
});