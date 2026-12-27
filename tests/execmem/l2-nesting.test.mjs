/**
 * l2-nesting.test.mjs — P3 L2 原生 fork + 嵌套单测（设计书 §5.1/§5.5/§6.4/§10.1 →
 * src/execmem/delegate.ts + memory.ts + registry.ts + ticket.ts）。
 *
 * 宿主依据（P3 调研实核，2026-12-26）：内置 `fork` 子代理提供方 = 宿主原生 fork 通道
 * （inheritsParentContext=true；历史切分/预设组装/策略继承归宿主 manager）；
 * `delivery:'caller'` 对 fork 提供方同样有效（结果只回调用方 = return-only 结构化保证）；
 * fork 提供方 capabilities.agentPreset=false（L2 不传 agentPreset）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  L2 形态：spec provider=l2Provider、无 agentPreset、caller 投递；记录 level=2/mode=L2-fork；
 *     胶囊来源行如实「二级上下文会话」（§5.1/§5.3）
 *  2  L2 提供方闸：非继承通道 → EXECMEM_L2_UNAVAILABLE；getProvider 缺席 → 放行交宿主（§12.4）
 *  3  层级闸（§3.2/§10.1 固定三级）：受管 L2 内派 L3 成功（parent/root/level 解析）；
 *     受管 L2 内请求 L2 → EXECMEM_DEPTH_LIMIT；受管 L3 会话调用 → EXECMEM_DEPTH_LIMIT
 *  4  嵌套根继承（§3.3.1）：L2 内 L3 的 rootSessionId = L1 根（不随嵌套改变）
 *  5  waiting_child 生命周期（§5.5）：L2 有在途子 → waiting_child；子结算 → 回 running
 *  6  记忆嵌套链接（§6.4）：子先结算 → pending；父落定 → childrenIndex + parentMemoryId 回填；
 *     父先结算 → 子落定立即互链；祖先链 = [L2exec, L3exec]
 *  7  hydrate 重启重建链接（ancestorExecutionIds 倒数第二 = 父；父在场即链/不在场 pending）
 *  8  任务单 L2 变体渲染（层级/身份/工具面如实，§5.4）
 *  9  配置 l2Provider 缺省 fork + 非法回缺省（§11）
 *
 * 运行：npm run build 后 `node --test tests/execmem/l2-nesting.test.mjs`。零真实宿主/零网络。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DelegateEngine } from '../../dist/execmem/delegate.js';
import { ExecutionRegistry } from '../../dist/execmem/registry.js';
import { MemoryStore } from '../../dist/execmem/memory.js';
import { buildTaskTicket, renderTicket } from '../../dist/execmem/ticket.js';
import { normalizeExecmemConfig } from '../../dist/execmem/config.js';

const baseConfig = (over = {}) => ({
  enabled: true, provider: 'spawn', presetId: 'agentos-l3-readonly',
  readOnlyTools: ['read', 'glob', 'grep'], model: null,
  taskTimeoutMs: 5_000, maxConcurrentPerRoot: 4, maxConcurrentTotal: 8,
  capsuleMaxChars: 2_000, maxSteps: null, maxRecords: 2000, l2Provider: 'fork', ...over,
});

const mkPersist = () => ({
  impl: {
    saveExecution: async () => true, saveMemory: async () => true,
    load: () => ({ executions: [], memory: [], invalid: [], source: 'memory-only' }),
    close: async () => {},
  },
});

/** 假 subagents：fork=继承型、spawn=零继承型；start 行为按 spec.provider 编排。 */
const mkSubagents = (impl = {}) => {
  const calls = [];
  const providers = impl.providers ?? { spawn: { name: 'spawn', inheritsParentContext: false }, fork: { name: 'fork', inheritsParentContext: true } };
  return {
    calls,
    face: {
      startActivation: (spec) => { calls.push(spec); return impl.start ? impl.start(spec) : Promise.resolve(mkActivation(spec.provider)); },
      ...(impl.noGetProvider ? {} : { getProvider: (name) => providers[name] }),
    },
  };
};

const mkActivation = (childId, resultPromise) => {
  const cid = `child-${childId}`;
  const act = {
    childId: cid,
    result: resultPromise ?? Promise.resolve({ output: [{ type: 'text', text: `结论来自 ${cid}` }], stopReason: 'completed' }),
    dispose: () => { act.disposeCalls += 1; return Promise.resolve(); },
    disposeCalls: 0,
  };
  return act;
};

const mkEngine = (configOver = {}, subImpl = {}) => {
  const persist = mkPersist();
  const registry = new ExecutionRegistry(persist.impl, 2000, () => {});
  const memory = new MemoryStore(persist.impl, 2000, () => {});
  const sub = mkSubagents(subImpl);
  const engine = new DelegateEngine({
    config: baseConfig(configOver),
    registry,
    memory,
    getSubagents: () => sub.face,
    isPresetRegistered: () => true,
    log: () => {},
  });
  return { engine, registry, memory, sub, persist };
};

const inputOf = (sid, over = {}) => ({
  purpose: '任务', task: '任务正文', parentAgent: { fake: true },
  rootSessionId: sid, originToolCallId: 'call-1', ...over,
});

const waitFor = async (fn, label = '条件') => {
  for (let i = 0; i < 100; i += 1) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`waitFor 超时：${label}`);
};

/** 受控门activation：result 由外部放行（嵌套在途窗口用）。 */
const gatedActivation = (childId) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const act = mkActivation(childId, gate);
  return { act, release: (result) => release(result ?? { output: [{ type: 'text', text: '门放行结论' }], stopReason: 'completed' }) };
};

test('1 L2 形态：provider/无 agentPreset/caller 投递 + 记录 level=2 + 胶囊来源行', async () => {
  const { engine, registry, sub } = mkEngine();
  const out = await engine.delegate(inputOf('root-1', { level: 'L2', purpose: '上下文改造' }));
  assert.equal(out.error, null);
  assert.equal(out.status, 'succeeded');
  const spec = sub.calls[0];
  assert.equal(spec.provider, 'fork', 'L2 走配置的 l2Provider');
  assert.equal('agentPreset' in spec, false, 'L2 不传 agentPreset（fork 提供方 capabilities.agentPreset=false）');
  assert.equal(spec.delivery, 'caller', 'caller 投递 = return-only 结构化保证');
  const rec = registry.get(out.executionId);
  assert.equal(rec.level, 2);
  assert.equal(rec.executionMode, 'L2-fork');
  assert.equal(rec.parentExecutionId, null);
  assert.deepEqual([...rec.capabilities.tools], [], 'L2 能力封套 = 继承父工具面（空表 + 标记）');
  assert.equal(rec.capabilities.inheritsParentTools, true);
  assert.match(out.capsuleText, /二级上下文会话/, '胶囊来源行如实层级');
  assert.match(out.capsuleText, /结论来自 child-fork/, '胶囊结论 = 子会话输出');
});

test('2 L2 提供方闸：非继承通道拒绝；getProvider 缺席放行', async () => {
  // ① l2Provider 指向零继承通道 → EXECMEM_L2_UNAVAILABLE
  const { engine, sub } = mkEngine({ l2Provider: 'spawn' });
  const out = await engine.delegate(inputOf('root-1', { level: 'L2' }));
  assert.equal(out.error.code, 'EXECMEM_L2_UNAVAILABLE');
  assert.equal(sub.calls.length, 0, '拒绝不进启动');
  // ② getProvider 缺席（旧宿主形态）→ 放行交宿主裁决（不假装核验）
  const { engine: e2 } = mkEngine({}, { noGetProvider: true });
  const out2 = await e2.delegate(inputOf('root-1', { level: 'L2' }));
  assert.equal(out2.error, null, 'provider 探测面缺席时 L2 不因无法核验而拒绝');
  assert.equal(out2.status, 'succeeded');
});

test('3 层级闸 + 嵌套解析（§3.2/§10.1/§3.3.1）', async () => {
  // L2 在途（门不放行）→ 由「L2 子会话」再委托
  const l2Gate = gatedActivation('l2');
  const { engine, registry } = mkEngine({}, {
    start: (spec) => (spec.provider === 'fork' ? Promise.resolve(l2Gate.act) : Promise.resolve(mkActivation('l3'))),
  });
  const l2 = await engine.delegate(inputOf('root-1', { level: 'L2', wait: false }));
  assert.equal(l2.async, true);
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', 'L2 进入运行');

  // ③a 受管 L2 子会话内派 L3（缺省档）：parent=L2、root 继承、level 强制 3
  const l3 = await engine.delegate(inputOf('child-l2', { purpose: 'L2 内检索' }));
  assert.equal(l3.error, null, '受管 L2 内派 L3 放行');
  const l3Rec = registry.get(l3.executionId);
  assert.equal(l3Rec.parentExecutionId, l2.executionId, '父 = L2 执行');
  assert.equal(l3Rec.rootSessionId, 'root-1', '根继承 L1（不随嵌套改变）');
  assert.equal(l3Rec.level, 3);
  assert.equal(l3Rec.executionMode, 'L3-session');

  // ③b 受管 L2 内请求 L2 → 深度闸拒绝
  const bad = await engine.delegate(inputOf('child-l2', { level: 'L2' }));
  assert.equal(bad.error.code, 'EXECMEM_DEPTH_LIMIT');

  // ③c 受管 L3 会话调用（防御闸——封套本无委派工具）→ 深度闸拒绝
  // 独立引擎实例（避免与 ③a 共享门状态）：L2b 在途 → 派 L3（deep 门保持在途）→ 由 L3 子会话再调用
  const deep = gatedActivation('deep');
  const ctx2 = mkEngine({}, { start: (spec) => (spec.provider === 'fork' ? Promise.resolve(gatedActivation('l2b').act) : Promise.resolve(deep.act)) });
  const l2b = await ctx2.engine.delegate(inputOf('root-2', { level: 'L2', wait: false }));
  await waitFor(() => ctx2.registry.get(l2b.executionId)?.status === 'running', 'L2b 运行');
  const l3b = await ctx2.engine.delegate(inputOf('child-l2b', { wait: false }));
  assert.equal(l3b.error, null, 'L2b 内派 L3 成功');
  await waitFor(() => ctx2.registry.get(l3b.executionId)?.status === 'running', 'L3 在途');
  const fromL3 = await ctx2.engine.delegate(inputOf('child-deep', { wait: false }));
  assert.equal(fromL3.error.code, 'EXECMEM_DEPTH_LIMIT', '受管 L3 会话不得派生（防御闸）');
});

test('4 waiting_child 生命周期（§5.5）：子在途 → 父 waiting_child；子结算 → 回 running', async () => {
  const l2Gate = gatedActivation('l2wc');
  const { engine, registry } = mkEngine({}, {
    start: (spec) => (spec.provider === 'fork' ? Promise.resolve(l2Gate.act) : Promise.resolve(mkActivation('l3wc'))),
  });
  const l2 = await engine.delegate(inputOf('root-1', { level: 'L2', wait: false }));
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', 'L2 运行');
  const l3 = await engine.delegate(inputOf('child-l2wc', { wait: false }));
  await waitFor(() => registry.get(l3.executionId)?.status === 'running', 'L3 运行');
  assert.equal(registry.get(l2.executionId)?.status, 'waiting_child', 'L2 等自己的 L3 = waiting_child（不误记 executing）');
  // L3 结算 → 父回 running
  // L3 用的是即时落定 activation（mkActivation 默认 result 已 resolve）——等它结算
  await waitFor(() => registry.get(l3.executionId)?.status === 'succeeded', 'L3 结算');
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', 'L2 回 running');
});

test('5 记忆嵌套链接（§6.4）：子先父后回填 / 父先子后立链 / 祖先链', async () => {
  // ① 子先结算（L3 门先放）、父后结算 → 父落定时回填 childrenIndex + parentMemoryId
  const l2Gate = gatedActivation('l2mem');
  const l3Gate = gatedActivation('l3mem');
  const { engine, registry, memory } = mkEngine({}, {
    start: (spec) => (spec.provider === 'fork' ? Promise.resolve(l2Gate.act) : Promise.resolve(l3Gate.act)),
  });
  const l2 = await engine.delegate(inputOf('root-1', { level: 'L2', purpose: 'L2 主任务', wait: false }));
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', 'L2 运行');
  const l3 = await engine.delegate(inputOf('child-l2mem', { purpose: 'L3 检索', wait: false }));
  await waitFor(() => registry.get(l3.executionId)?.status === 'running', 'L3 运行');
  // L3 先结算
  l3Gate.release({ output: [{ type: 'text', text: 'L3 结论' }], stopReason: 'completed' });
  await waitFor(() => registry.get(l3.executionId)?.status === 'succeeded', 'L3 结算');
  const l3Rec = registry.get(l3.executionId);
  const l3Node = memory.get(l3Rec.memoryId);
  assert.deepEqual([...l3Node.ancestorExecutionIds], [l2.executionId, l3.executionId], '祖先链 = [L2exec, L3exec]');
  assert.equal(l3Node.parentMemoryId, null, '父未落定 → 暂 null（pending 登记）');
  // L2 后结算 → 回填
  l2Gate.release({ output: [{ type: 'text', text: 'L2 结论' }], stopReason: 'completed' });
  await waitFor(() => registry.get(l2.executionId)?.status === 'succeeded', 'L2 结算');
  const l2Rec = registry.get(l2.executionId);
  const l2Node = memory.get(l2Rec.memoryId);
  assert.equal(l2Node.childrenIndex.length, 1, 'L2 childrenIndex 登记 L3 子节点');
  assert.equal(l2Node.childrenIndex[0].memoryId, l3Rec.memoryId);
  assert.equal(l2Node.childrenIndex[0].executionId, l3.executionId);
  assert.equal(l2Node.childrenIndex[0].purpose, 'L3 检索');
  const l3NodeAfter = memory.get(l3Rec.memoryId);
  assert.equal(l3NodeAfter.parentMemoryId, l2Rec.memoryId, '子节点 parentMemoryId 回填');

  // ② 父先结算、子后结算 → 子落定立即互链（另一棵树）
  const ctx2 = mkEngine();
  const l2b = await ctx2.engine.delegate(inputOf('root-9', { level: 'L2', purpose: '父先' }));
  // 父结算后，手工构造「子后到」：直接用引擎嵌套路径不再可行（父已终态、映射已清）——
  // 改验 MemoryStore 层的立即互链（append 带 childOf 且父节点在场）。
  const parentAppend = await ctx2.memory.append({
    rootSessionId: 'root-9', originExecutionId: 'exec-parent-x', parentMemoryId: null,
    ancestorExecutionIds: ['exec-parent-x'], summary: '父结论', outcome: 'succeeded',
    evidenceRefs: [], keywordSource: '父', settledAt: 1,
  });
  const childAppend = await ctx2.memory.append({
    rootSessionId: 'root-9', originExecutionId: 'exec-child-x', parentMemoryId: null,
    ancestorExecutionIds: ['exec-parent-x', 'exec-child-x'], summary: '子结论', outcome: 'succeeded',
    evidenceRefs: [], keywordSource: '子', settledAt: 2,
    childOf: { parentExecutionId: 'exec-parent-x', purpose: '子任务' },
  });
  assert.equal(ctx2.memory.get(parentAppend.node.memoryId).childrenIndex.length, 1, '父在场 → 子落定立即入 childrenIndex');
  assert.equal(ctx2.memory.get(childAppend.node.memoryId).parentMemoryId, parentAppend.node.memoryId, '立即互链 parentMemoryId');
  void l2b;
});

test('6 hydrate 重启重建嵌套链接（父在场即链 / 不在场 pending）', () => {
  const persist = mkPersist();
  const memory = new MemoryStore(persist.impl, 2000, () => {});
  // 父节点（ ancestor 长度 1）+ 子节点（ancestor = [parent, child]）
  const parentNode = {
    memoryId: 'mem-parent', revision: 1, rootSessionId: 'r', originExecutionId: 'exec-p',
    parentMemoryId: null, ancestorExecutionIds: ['exec-p'], summary: '父', outcome: 'succeeded',
    evidenceRefs: [], childrenIndex: [], keywords: [], createdAt: 1, settledAt: 2,
    integrity: { state: 'unverified', checkedAt: null },
  };
  const childNode = {
    memoryId: 'mem-child', revision: 1, rootSessionId: 'r', originExecutionId: 'exec-c',
    parentMemoryId: null, ancestorExecutionIds: ['exec-p', 'exec-c'], summary: '子', outcome: 'succeeded',
    evidenceRefs: [], childrenIndex: [], keywords: [], originPurpose: '子任务', createdAt: 1, settledAt: 2,
    integrity: { state: 'unverified', checkedAt: null },
  };
  memory.hydrate([parentNode, childNode]);
  assert.equal(memory.get('mem-child').parentMemoryId, 'mem-parent', '父在场 → hydrate 立即重建链接');
  assert.equal(memory.get('mem-parent').childrenIndex.length, 1);
  assert.equal(memory.get('mem-parent').childrenIndex[0].purpose, '子任务', 'purpose 取 originPurpose');

  // 父不在场 → pending（父后续落定时回填——模拟：再 append 父执行）
  const memory2 = new MemoryStore(mkPersist().impl, 2000, () => {});
  memory2.hydrate([childNode]);
  assert.equal(memory2.get('mem-child').parentMemoryId, null, '父不在场 → 暂不链');
});

test('7 任务单 L2 变体渲染（层级/身份/工具面如实）', () => {
  const l3Ticket = buildTaskTicket({ purpose: 'p', task: 't', allowedTools: ['read'], timeoutMs: 1000 });
  const l3Text = renderTicket(l3Ticket);
  assert.match(l3Text, /三级任务单（只读短会话执行单元）/);
  assert.match(l3Text, /零上下文继承/);
  assert.match(l3Text, /允许工具（白名单封套，其余工具不存在）：read/);

  const l2Ticket = buildTaskTicket({ purpose: 'p', task: 't', allowedTools: [], timeoutMs: 1000, inheritsParentTools: true });
  const l2Text = renderTicket(l2Ticket);
  assert.match(l2Text, /二级任务单（上下文继承会话）/);
  assert.match(l2Text, /原生 fork 继承委派方会话的完整上下文/);
  assert.match(l2Text, /工具面：继承委派方会话全部工具/);
  assert.doesNotMatch(l2Text, /白名单封套/, 'L2 不渲染只读封套行');
  // 返回契约两段同构（必须返回段一致）
  assert.ok(l2Text.includes('失败说明'));
});

test('8 配置 l2Provider：缺省 fork / 非法回缺省 / 未知键响亮', () => {
  const d = normalizeExecmemConfig({});
  assert.equal(d.config.l2Provider, 'fork');
  const bad = normalizeExecmemConfig({ l2Provider: 42 });
  assert.equal(bad.config.l2Provider, 'fork');
  assert.ok(bad.invalid.some((l) => l.includes('l2Provider')));
  const custom = normalizeExecmemConfig({ l2Provider: 'my-fork' });
  assert.equal(custom.config.l2Provider, 'my-fork');
  const unknown = normalizeExecmemConfig({ l2Provier: 'typo' });
  assert.ok(unknown.invalid.some((l) => l.includes('未知键')));
});

test('9 L2 并发计入同一根（§10.1 嵌套不另立并发域）', async () => {
  const l2Gate = gatedActivation('l2cc');
  const { engine, registry } = mkEngine({ maxConcurrentPerRoot: 2 }, {
    start: (spec) => (spec.provider === 'fork' ? Promise.resolve(l2Gate.act) : Promise.resolve(gatedActivation('l3cc').act)),
  });
  const a = await engine.delegate(inputOf('root-1', { level: 'L2', wait: false }));
  await waitFor(() => registry.get(a.executionId)?.status === 'running', 'A 运行');
  const b = await engine.delegate(inputOf('root-1', { level: 'L2', wait: false }));
  assert.equal(b.error, null, '同根第二个 L2 在限内');
  await waitFor(() => registry.get(b.executionId)?.status === 'running', 'B 运行');
  const c = await engine.delegate(inputOf('root-1', { level: 'L2', wait: false }));
  assert.equal(c.error.code, 'EXECMEM_CONCURRENCY', '同根第三个 L2 超限拒绝');
  // 嵌套子也计同一根：root-1 已满 → L2 子会话内派 L3 也拒绝
  const nested = await engine.delegate(inputOf('child-l2cc', { wait: false }));
  assert.equal(nested.error.code, 'EXECMEM_CONCURRENCY', '嵌套子任务计入同一根并发域');
});
// ================= 修复批 P3-A[1]/D-1：兜底解析 + 级联取消 + 缺口回归 =================

test('10 P3-A[1] 持久化兜底：重启后陈旧 L2 子会话调用拒绝（不根污染）；引擎重建窗口继承', async () => {
  const persist = mkPersist();
  const registry = new ExecutionRegistry(persist.impl, 2000, () => {});
  const memory = new MemoryStore(persist.impl, 2000, () => {});
  // 模拟重启前落盘的记录：L2 在途（nativeSessionId 已登记）
  const l2Rec = registry.create({ rootSessionId: 'root-1', parentExecutionId: null, purpose: 'L2', originToolCallId: null, capabilities: { tools: [] }, level: 2, executionMode: 'L2-fork' });
  registry.markRunning(l2Rec.executionId, { nativeSessionId: 'child-l2-x', nativeAgentId: 'child-l2-x' });
  // 重启对账：在途 → interrupted（终态）
  registry.hydrate([l2Rec]);
  const sub = { startActivation: () => Promise.resolve(mkActivation('l3y')), getProvider: (name) => ({ name, inheritsParentContext: name === 'fork' }) };
  const engine = new DelegateEngine({
    config: baseConfig(), registry, memory, getSubagents: () => sub, isPresetRegistered: () => true, log: () => {},
  });
  // ① 陈旧 L2 子会话（对账后已终态）再调用 → 拒绝，不按根会话解析
  const stale = await engine.delegate(inputOf('child-l2-x', { purpose: '陈旧调用' }));
  assert.equal(stale.error.code, 'EXECMEM_DEPTH_LIMIT', '陈旧受管子会话拒绝（防根污染）');
  // ② 普通根会话调用不受兜底影响（nativeSessionId 索引不命中用户会话）
  const fresh = await engine.delegate(inputOf('user-root-9', { purpose: '正常' }));
  assert.equal(fresh.error, null, '正常根会话放行');
  assert.equal(registry.get(fresh.executionId)?.rootSessionId, 'user-root-9');
  // ③ 引擎重建窗口：L2 在途（非终态）但内存映射空 → 兜底继承根/父、强制 L3
  const l2Live = registry.create({ rootSessionId: 'root-1', parentExecutionId: null, purpose: 'L2 live', originToolCallId: null, capabilities: { tools: [] }, level: 2, executionMode: 'L2-fork' });
  registry.markRunning(l2Live.executionId, { nativeSessionId: 'child-l2-live', nativeAgentId: 'child-l2-live' });
  const engine2 = new DelegateEngine({
    config: baseConfig(), registry, memory, getSubagents: () => sub, isPresetRegistered: () => true, log: () => {},
  });
  const nested = await engine2.delegate(inputOf('child-l2-live', { purpose: '重建窗口嵌套' }));
  assert.equal(nested.error, null, '在途 L2 子会话兜底继承');
  const nestedRec = registry.get(nested.executionId);
  assert.equal(nestedRec.rootSessionId, 'root-1', '根继承（不污染）');
  assert.equal(nestedRec.parentExecutionId, l2Live.executionId, '父解析正确');
  assert.equal(nestedRec.level, 3);
});

test('11 §5.5 取消级联：cancel 子 → 父回 running；cancel 父 → 在途子级联取消', async () => {
  const l2Gate = gatedActivation('l2casc');
  const l3Gate = gatedActivation('l3casc');
  const { engine, registry } = mkEngine({}, {
    start: (spec) => (spec.provider === 'fork' ? Promise.resolve(l2Gate.act) : Promise.resolve(l3Gate.act)),
  });
  const l2 = await engine.delegate(inputOf('root-1', { level: 'L2', wait: false }));
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', 'L2 运行');
  const l3 = await engine.delegate(inputOf('child-l2casc', { wait: false }));
  await waitFor(() => registry.get(l3.executionId)?.status === 'running', 'L3 运行');
  assert.equal(registry.get(l2.executionId)?.status, 'waiting_child');
  // ① cancel 子 → 子 cancelled + 父回 running
  const c3 = await engine.cancel(l3.executionId, 'root-1');
  assert.equal(c3.accepted, true);
  await waitFor(() => registry.get(l3.executionId)?.status === 'cancelled', 'L3 取消落账');
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', 'L2 回 running');
  assert.equal(registry.get(l3.executionId)?.stopReason, 'user-cancelled');
  // ② cancel 父 → 级联取消在途子（cascadedChildren 回执）
  const l3b = await engine.delegate(inputOf('child-l2casc', { wait: false }));
  await waitFor(() => registry.get(l3b.executionId)?.status === 'running', 'L3b 运行');
  const c2 = await engine.cancel(l2.executionId, 'root-1');
  assert.equal(c2.accepted, true);
  assert.equal(c2.cascadedChildren, 1, '级联取消 1 个在途子');
  await waitFor(() => registry.get(l3b.executionId)?.status === 'cancelled', 'L3b 级联取消落账');
  await waitFor(() => registry.get(l2.executionId)?.status === 'cancelled', 'L2 取消落账');
});

test('12 嵌套子 wait/status（根=L1 可达；视图带 parentExecutionId）', async () => {
  const l2Gate = gatedActivation('l2ws');
  const { engine, registry } = mkEngine({}, {
    start: (spec) => (spec.provider === 'fork' ? Promise.resolve(l2Gate.act) : Promise.resolve(mkActivation('l3ws'))),
  });
  const l2 = await engine.delegate(inputOf('root-1', { level: 'L2', wait: false }));
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', 'L2 运行');
  const l3 = await engine.delegate(inputOf('child-l2ws', { purpose: '嵌套检索' }));
  assert.equal(l3.error, null);
  // wait：嵌套子已结算（即时 activation）→ 根 L1 可取胶囊
  const w = await engine.wait(l3.executionId, 'root-1');
  assert.equal(w.settled, true);
  assert.equal(w.status, 'succeeded');
  // status 单条：视图带父链
  const st = engine.status(l3.executionId, 'root-1');
  assert.equal(st.found, true);
  assert.equal(st.execution?.parentExecutionId, l2.executionId, '嵌套父链可见');
  assert.equal(st.execution?.level, 3);
  // 跨根（别的根）不可达
  const cross = engine.status(l3.executionId, 'root-2');
  assert.equal(cross.error?.code, 'EXECMEM_CROSS_ROOT');
});

test('13 L2 启动失败：记录 failed、映射清洁、后续根调用正常', async () => {
  let startCalls = 0;
  const { engine, registry } = mkEngine({}, {
    start: () => {
      startCalls += 1;
      // 首次（L2）拒绝；后续正常——验证失败路径不污染引擎状态。
      return startCalls === 1
        ? Promise.reject(Object.assign(new Error('容量拒绝'), { code: 'CAPACITY' }))
        : Promise.resolve(mkActivation('l3ok'));
    },
  });
  const out = await engine.delegate(inputOf('root-1', { level: 'L2' }));
  assert.equal(out.error.code, 'EXECMEM_START_FAILED');
  assert.match(out.error.message, /CAPACITY/);
  const rec = registry.get(out.executionId);
  assert.equal(rec.status, 'failed');
  assert.equal(rec.nativeSessionId, null, '启动失败无原生会话');
  // 映射清洁：引擎在途计数归零（无泄漏句柄/占位）
  assert.equal(engine.stats().inFlight, 0);
  // 后续正常调用不受影响
  const ok2 = await engine.delegate(inputOf('root-1', { purpose: '后续' }));
  assert.equal(ok2.error, null);
});

test('14 同父多子：全部结算才回 running（childrenByParent 集合语义）', async () => {
  const l2Gate = gatedActivation('l2multi');
  const g1 = gatedActivation('l3m1');
  const g2 = gatedActivation('l3m2');
  let l3Count = 0;
  const { engine, registry } = mkEngine({}, {
    start: (spec) => {
      if (spec.provider === 'fork') return Promise.resolve(l2Gate.act);
      l3Count += 1;
      return Promise.resolve(l3Count === 1 ? g1.act : g2.act);
    },
  });
  const l2 = await engine.delegate(inputOf('root-1', { level: 'L2', wait: false }));
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', 'L2 运行');
  const c1 = await engine.delegate(inputOf('child-l2multi', { wait: false }));
  await waitFor(() => registry.get(c1.executionId)?.status === 'running', '子1 运行');
  const c2 = await engine.delegate(inputOf('child-l2multi', { wait: false }));
  await waitFor(() => registry.get(c2.executionId)?.status === 'running', '子2 运行');
  assert.equal(registry.get(l2.executionId)?.status, 'waiting_child');
  // 子1 结算 → 父仍 waiting_child（子2 在途）
  g1.release({ output: [{ type: 'text', text: '子1 结论' }], stopReason: 'completed' });
  await waitFor(() => registry.get(c1.executionId)?.status === 'succeeded', '子1 结算');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(registry.get(l2.executionId)?.status, 'waiting_child', '还有在途子 → 保持 waiting_child');
  // 子2 结算 → 父回 running
  g2.release({ output: [{ type: 'text', text: '子2 结论' }], stopReason: 'completed' });
  await waitFor(() => registry.get(c2.executionId)?.status === 'succeeded', '子2 结算');
  await waitFor(() => registry.get(l2.executionId)?.status === 'running', '全部子结算 → 回 running');
  // 两个子都挂进父记忆（childrenIndex 双条目）
  const l2Rec = registry.get(l2.executionId);
  assert.equal(l2Rec.status, 'running', '父仍在途（门未放）——childrenIndex 属记忆面，父结算后再核');
});

test('15 pendingChildren 淘汰清洁 + hydrate 迟到父回填（记忆面层）', async () => {
  // ① 淘汰清洁：maxNodes=2，子先入 pending，随后父执行落定时子已被淘 → 不留悬空
  const store = new MemoryStore(mkPersist().impl, 2, () => {});
  await store.append({ rootSessionId: 'r', originExecutionId: 'exec-child', parentMemoryId: null, ancestorExecutionIds: ['exec-miss', 'exec-child'], summary: '子', outcome: 'succeeded', evidenceRefs: [], keywordSource: '子', settledAt: 1, childOf: { parentExecutionId: 'exec-miss', purpose: '子任务' } });
  await store.append({ rootSessionId: 'r', originExecutionId: 'exec-o1', parentMemoryId: null, ancestorExecutionIds: ['exec-o1'], summary: 'o1', outcome: 'succeeded', evidenceRefs: [], keywordSource: 'o1', settledAt: 2 });
  await store.append({ rootSessionId: 'r', originExecutionId: 'exec-o2', parentMemoryId: null, ancestorExecutionIds: ['exec-o2'], summary: 'o2', outcome: 'succeeded', evidenceRefs: [], keywordSource: 'o2', settledAt: 3 });
  // 子（最旧终态）应已被淘；父执行迟到落定 → childrenIndex 空、不崩
  const parent = await store.append({ rootSessionId: 'r', originExecutionId: 'exec-miss', parentMemoryId: null, ancestorExecutionIds: ['exec-miss'], summary: '父', outcome: 'succeeded', evidenceRefs: [], keywordSource: '父', settledAt: 4 });
  assert.deepEqual(parent.node.childrenIndex, [], '被淘子不留悬空登记');
  // ② hydrate 迟到父回填：子装载入 pending，父随后 append → 回填链接
  const store2 = new MemoryStore(mkPersist().impl, 2000, () => {});
  const childNode = {
    memoryId: 'mem-c2', revision: 1, rootSessionId: 'r2', originExecutionId: 'exec-c2',
    parentMemoryId: null, ancestorExecutionIds: ['exec-p2', 'exec-c2'], summary: '子2', outcome: 'succeeded',
    evidenceRefs: [], childrenIndex: [], keywords: [], originPurpose: '子2任务', createdAt: 1, settledAt: 2,
    integrity: { state: 'unverified', checkedAt: null },
  };
  store2.hydrate([childNode]);
  assert.equal(store2.get('mem-c2').parentMemoryId, null, '父未装载 → 暂不链');
  const p2 = await store2.append({ rootSessionId: 'r2', originExecutionId: 'exec-p2', parentMemoryId: null, ancestorExecutionIds: ['exec-p2'], summary: '父2', outcome: 'succeeded', evidenceRefs: [], keywordSource: '父2', settledAt: 3 });
  assert.equal(store2.get('mem-c2').parentMemoryId, p2.node.memoryId, '父迟到落定 → 回填 parentMemoryId');
  assert.equal(store2.get(p2.node.memoryId).childrenIndex.length, 1, '回填 childrenIndex');
  assert.equal(store2.get(p2.node.memoryId).childrenIndex[0].purpose, '子2任务');
});

test('16 L2 模型固定：agentOptions 随 spec、仍不传 agentPreset', async () => {
  const { engine, sub } = mkEngine({ model: { provider: 'strata', model: 'qwen4', maxTokens: 4096 } });
  const out = await engine.delegate(inputOf('root-1', { level: 'L2' }));
  assert.equal(out.error, null);
  const spec = sub.calls[0];
  assert.equal(spec.provider, 'fork');
  assert.equal('agentPreset' in spec, false);
  assert.deepEqual(spec.agentOptions, { provider: 'strata', model: 'qwen4', maxTokens: 4096 });
  const rec = sub.calls.length && null;
  void rec;
});
