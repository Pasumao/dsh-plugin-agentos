/**
 * delegate.test.mjs — L3 委托引擎单测（设计书 §5/§6/§10 → src/execmem/delegate.ts）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  成功路径：startActivation spec 全字段（spawn/预设/caller 投递/任务单 prompt/parent 透传/
 *     label 帽/无 name 无 maxDepth）+ 结算三段管线（记忆→注册表→胶囊）+ 证据坐标
 *  2  模型固定：config.model → spec.agentOptions；缺席不落键（exactOptional 语义）
 *  3  启动失败：宿主错误码透传 + 注册表 failed 落账 + 结构化 EXECMEM_START_FAILED
 *  4  超时（§10.2）：dispose 子会话 + failed 落账 + 域结局（error=null，胶囊如实）
 *  5  回合中止：dispose + cancelled 落账 + EXEC_ABORTED；预检中止不启动
 *  6  并发闸（§10.1）：单根超限结构化拒绝；落定后释放（失败路径也释放）
 *  7  门控：enabled=false / 预设未注册 / subagents 缺席 → 结构化拒绝；
 *     provider inheritsParentContext=true → EXECMEM_PROVIDER_INVALID（零继承核验）
 *  8  未封存（§6.5）：记忆持久化失败 → capsule.sealed=false + memoryId=null + 记录保留
 *  9  stopReason 映射：max-tokens→partial、refusal/error→failed（诊断入 note）、aborted→cancelled
 * 10 零继承纪律：spec 不带任何父会话历史字段（prompt 只有任务单文本）
 *
 * 运行：npm run build 后 `node --test "tests/execmem/delegate.test.mjs"`。零真实宿主/零网络。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DelegateEngine } from '../../dist/execmem/delegate.js';
import { ExecutionRegistry } from '../../dist/execmem/registry.js';
import { MemoryStore } from '../../dist/execmem/memory.js';

const baseConfig = (over = {}) => ({
  enabled: true, provider: 'spawn', presetId: 'agentos-l3-readonly',
  readOnlyTools: ['read', 'glob', 'grep'], model: null,
  taskTimeoutMs: 5_000, maxConcurrentPerRoot: 2, maxConcurrentTotal: 8,
  capsuleMaxChars: 2_000, maxSteps: null, maxRecords: 2000, ...over,
});

const mkPersist = (durable = true) => ({
  durable,
  impl: {
    saveExecution: async () => true,
    saveMemory: async () => durable,
    load: () => ({ executions: [], memory: [], invalid: [], source: 'memory-only' }),
    close: async () => {},
  },
});

/** 假 subagents 面：startActivation 行为可编排；调用全记录。 */
const mkSubagents = (impl = {}) => {
  const calls = [];
  return {
    calls,
    face: {
      startActivation: (spec) => { calls.push(spec); return impl.start ? impl.start(spec) : Promise.resolve(okActivation()); },
      getProvider: (name) => impl.provider ?? { name, inheritsParentContext: false },
    },
  };
};

const okActivation = (result = { output: [{ type: 'text', text: '结论：文件在 D:/ws/app.toml' }], stopReason: 'completed' }) => {
  const act = {
    childId: 'child-session-1',
    result: Promise.resolve(result),
    dispose: () => { act.disposeCalls += 1; return Promise.resolve(); },
    disposeCalls: 0,
  };
  return act;
};

const neverActivation = () => {
  const act = {
    childId: 'child-never',
    result: new Promise(() => {}),
    dispose: () => { act.disposeCalls += 1; return Promise.resolve(); },
    disposeCalls: 0,
  };
  return act;
};

const mkEngine = (configOver = {}, subagentImpl = {}, persistDurable = true, sessionQueryFace) => {
  const persist = mkPersist(persistDurable);
  const registry = new ExecutionRegistry(persist.impl, 2000, () => {});
  const memory = new MemoryStore(persist.impl, 2000, () => {});
  const sub = mkSubagents(subagentImpl);
  let presetOk = subagentImpl.presetOk !== false;
  const engine = new DelegateEngine({
    config: baseConfig(configOver),
    registry,
    memory,
    getSubagents: () => (subagentImpl.noSubagents ? null : sub.face),
    isPresetRegistered: () => presetOk,
    ...(sessionQueryFace !== undefined ? { getSessionQuery: () => sessionQueryFace } : {}),
    log: () => {},
  });
  return { engine, registry, memory, sub, persist, setPresetOk: (v) => { presetOk = v } };
};

/** 轮询等待条件落定（假件管线全微任务/即时 promise；上限 2s 防挂死）。 */
const waitFor = async (fn, label = '条件') => {
  for (let i = 0; i < 100; i += 1) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`waitFor 超时：${label}`);
};

const inputOf = (over = {}) => ({
  purpose: '找配置文件',
  task: '在 D:/ws 下找到应用配置文件路径',
  parentAgent: { fakeAgent: true },
  rootSessionId: 'root-1',
  originToolCallId: 'call-1',
  ...over,
});

test('1 成功路径：spec 全字段 + 结算三段管线 + 证据坐标', async () => {
  const { engine, registry, memory, sub } = mkEngine();
  const parentAgent = { fakeAgent: true };
  const out = await engine.delegate(inputOf({ parentAgent }));
  assert.equal(out.error, null);
  assert.equal(out.status, 'succeeded');
  // spec 核验（spawn 零继承 + caller 投递 + 预设 + 任务单）
  assert.equal(sub.calls.length, 1);
  const spec = sub.calls[0];
  assert.equal(spec.provider, 'spawn');
  assert.equal(spec.delivery, 'caller');
  assert.equal(spec.agentPreset, 'agentos-l3-readonly');
  assert.equal(spec.name, undefined, 'caller 投递禁止具名');
  assert.equal(spec.maxDepth, undefined, 'P1 不传深度闸（封套内无委派工具）');
  assert.equal(spec.parent, parentAgent, 'parent 不透明透传（同一引用）');
  assert.ok(spec.signal instanceof AbortSignal);
  assert.equal(spec.label, '找配置文件');
  assert.equal(spec.prompt.length, 1);
  assert.match(spec.prompt[0].text, /# AgentOS 三级任务单/);
  assert.match(spec.prompt[0].text, /read、glob、grep/);
  // 结算管线：注册表终态 + 记忆节点 + 胶囊
  const rec = registry.get(out.executionId);
  assert.equal(rec.status, 'succeeded');
  assert.equal(rec.nativeSessionId, 'child-session-1');
  assert.equal(rec.originToolCallId, 'call-1');
  assert.equal(rec.stopReason, 'completed');
  assert.equal(memory.stats().total, 1);
  const node = memory.all()[0];
  assert.equal(node.originExecutionId, out.executionId);
  assert.equal(node.summary, '结论：文件在 D:/ws/app.toml');
  assert.equal(node.evidenceRefs[0].sourceSessionId, 'child-session-1');
  assert.equal(node.evidenceRefs[0].capturedFormatVersion, 4);
  assert.equal(out.capsule.sealed, true);
  assert.equal(out.capsule.memoryId, node.memoryId);
  assert.equal(out.capsule.nativeSessionId, 'child-session-1');
  assert.match(out.capsuleText, /\[已完成\] 找配置文件/);
  assert.equal(engine.stats().inFlight, 0, '占位释放');
});

test('2 模型固定：config.model → agentOptions；缺席不落键', async () => {
  const a = mkEngine({ model: { provider: 'strata', model: 'qwen4', reasoningEffort: 'high', maxTokens: 4096 } });
  await a.engine.delegate(inputOf());
  assert.deepEqual(a.sub.calls[0].agentOptions, { provider: 'strata', model: 'qwen4', reasoningEffort: 'high', maxTokens: 4096 });
  const b = mkEngine();
  await b.engine.delegate(inputOf());
  assert.equal('agentOptions' in b.sub.calls[0], false, '缺席不落键');
});

test('3 启动失败：错误码透传 + failed 落账', async () => {
  const { engine, registry } = mkEngine({}, {
    start: () => Promise.reject(Object.assign(new Error('no provider named spawn'), { code: 'NO_PROVIDER' })),
  });
  const out = await engine.delegate(inputOf());
  assert.equal(out.error.code, 'EXECMEM_START_FAILED');
  assert.match(out.error.message, /NO_PROVIDER/);
  const rec = registry.get(out.executionId);
  assert.equal(rec.status, 'failed');
  assert.match(rec.stopReason, /^start-failed:NO_PROVIDER$/);
  assert.equal(engine.stats().inFlight, 0);
});

test('4 超时（§10.2）：dispose + failed 落账 + 域结局', async () => {
  let act;
  const { engine, registry } = mkEngine({ taskTimeoutMs: 1_000 }, {
    start: () => { act = neverActivation(); return Promise.resolve(act); },
  });
  const out = await engine.delegate(inputOf({ timeoutMs: 1_000 }));
  assert.equal(out.error, null, '超时 = 域结局（ok:true + failed 胶囊）');
  assert.equal(out.status, 'failed');
  assert.equal(act.disposeCalls, 1, '子会话被取消');
  const rec = registry.get(out.executionId);
  assert.equal(rec.status, 'failed');
  assert.equal(rec.stopReason, 'EXEC_TIMEOUT');
  assert.match(rec.outcomeNote, /超时/);
  assert.match(out.capsuleText, /\[失败\]/);
  assert.equal(engine.stats().inFlight, 0);
});

test('5 回合中止：dispose + cancelled + EXEC_ABORTED；预检中止不启动', async () => {
  let act;
  const { engine, registry } = mkEngine({ taskTimeoutMs: 5_000 }, {
    start: () => { act = neverActivation(); return Promise.resolve(act); },
  });
  const ac = new AbortController();
  const pending = engine.delegate(inputOf({ signal: ac.signal }));
  await new Promise((r) => setTimeout(r, 30));
  ac.abort();
  const out = await pending;
  assert.equal(out.error.code, 'EXEC_ABORTED');
  assert.equal(out.status, 'cancelled');
  assert.equal(act.disposeCalls, 1);
  assert.equal(registry.get(out.executionId).status, 'cancelled');

  // 预检中止：已 aborted 的信号 → 不启动子会话
  const pre = mkEngine();
  const ac2 = new AbortController();
  ac2.abort();
  const out2 = await pre.engine.delegate(inputOf({ signal: ac2.signal }));
  assert.equal(out2.error.code, 'EXEC_ABORTED');
  assert.equal(pre.sub.calls.length, 0, '未启动');
  assert.equal(pre.registry.get(out2.executionId).status, 'cancelled');
});

test('6 并发闸（§10.1）：单根超限拒绝；落定后释放', async () => {
  let release1;
  const gate = new Promise((r) => { release1 = r; });
  const { engine, sub } = mkEngine({ maxConcurrentPerRoot: 1 }, {
    start: () => Promise.resolve({ childId: 'c', result: gate, dispose: async () => {} }),
  });
  const p1 = engine.delegate(inputOf());
  await new Promise((r) => setTimeout(r, 20));
  const p2 = engine.delegate(inputOf());
  const out2 = await p2;
  assert.equal(out2.error.code, 'EXECMEM_CONCURRENCY');
  assert.equal(sub.calls.length, 1, '超限不启动');
  release1({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' });
  const out1 = await p1;
  assert.equal(out1.error, null);
  // 释放后可再委托
  const out3 = await engine.delegate(inputOf());
  assert.equal(out3.error, null);
  assert.equal(engine.stats().inFlight, 0);
});

test('7 门控：enabled/预设/subagents/provider 核验', async () => {
  const disabled = mkEngine({ enabled: false });
  assert.equal((await disabled.engine.delegate(inputOf())).error.code, 'EXECMEM_DISABLED');
  assert.equal(disabled.sub.calls.length, 0);

  const noPreset = mkEngine({}, { presetOk: false });
  assert.equal((await noPreset.engine.delegate(inputOf())).error.code, 'EXECMEM_UNAVAILABLE');

  const noSub = mkEngine({}, { noSubagents: true });
  assert.equal((await noSub.engine.delegate(inputOf())).error.code, 'EXECMEM_UNAVAILABLE');

  const forkish = mkEngine({}, { provider: { name: 'spawn', inheritsParentContext: true } });
  assert.equal((await forkish.engine.delegate(inputOf())).error.code, 'EXECMEM_PROVIDER_INVALID');
  assert.equal(forkish.sub.calls.length, 0, '零继承核验先于启动');
});

test('8 未封存（§6.5）：记忆持久化失败 → 胶囊如实、记录保留', async () => {
  const { engine, registry } = mkEngine({}, {}, false);
  const out = await engine.delegate(inputOf());
  assert.equal(out.error, null, '任务答案不丢失');
  assert.equal(out.capsule.sealed, false);
  assert.equal(out.capsule.memoryId, null);
  assert.match(out.capsuleText, /未封存/);
  const rec = registry.get(out.executionId);
  assert.equal(rec.status, 'succeeded');
  assert.equal(rec.memoryUnsealed, true);
  assert.equal(rec.memoryId, null);
});

test('9 stopReason 映射全档', async () => {
  const cases = [
    ['max-tokens', 'partial', /token 上限/],
    ['refusal', 'failed', /拒答/],
    ['error', 'failed', /模型\/传输失败/],
    ['aborted', 'cancelled', /取消/],
    ['weird-reason', 'failed', /未知停止原因/],
  ];
  for (const [stopReason, expectStatus, noteRe] of cases) {
    const { engine, registry } = mkEngine({}, {
      start: () => Promise.resolve(okActivation({ output: [{ type: 'text', text: 'partial text' }], stopReason, diagnostic: stopReason === 'error' ? 'boom' : undefined })),
    });
    const out = await engine.delegate(inputOf());
    assert.equal(out.status, expectStatus, stopReason);
    const rec = registry.get(out.executionId);
    assert.equal(rec.stopReason, stopReason);
    assert.match(rec.outcomeNote ?? '', noteRe, stopReason);
    if (stopReason === 'error') assert.match(rec.outcomeNote, /boom/);
  }
});

test('10 零继承纪律：prompt 只有任务单，无任何父会话字段', async () => {
  const { engine, sub } = mkEngine();
  await engine.delegate(inputOf({ task: 'SECRET-TASK-BODY' }));
  const spec = sub.calls[0];
  assert.deepEqual(Object.keys(spec).sort(), ['agentPreset', 'delivery', 'label', 'parent', 'prompt', 'provider', 'signal']);
  assert.equal(spec.prompt.length, 1);
  assert.match(spec.prompt[0].text, /SECRET-TASK-BODY/);
  assert.doesNotMatch(JSON.stringify(spec.prompt), /root-1|call-1/);
});

test('11 胶囊截断（§11 硬上限）', async () => {
  const longText = '很长的检索结论'.repeat(100); // 700 字符 > 200 上限
  const { engine } = mkEngine({ capsuleMaxChars: 200 }, {
    start: () => Promise.resolve(okActivation({ output: [{ type: 'text', text: longText }], stopReason: 'completed' })),
  });
  const out = await engine.delegate(inputOf());
  assert.equal(out.capsule.truncated, true);
  assert.ok(out.capsule.conclusion.length <= 200, '修复批 R4 Nit：截断正文+标记总长不超硬上限');
  assert.match(out.capsule.conclusion, /超出部分进入记忆目录 M1/);
  // M1 存全文（胶囊是有界截断，全文不丢）
  assert.equal(engine['deps'].memory.all()[0].summary, longText);
});

test('12 修复批 A[10]/B[8]② 回归：result 晚到拒绝 → EXECMEM_RESULT_REJECTED 独立码 + dispose 收口', async () => {
  let act;
  const { engine, registry } = mkEngine({}, {
    start: () => {
      act = { childId: 'child-rej', result: Promise.reject(new Error('infra boom')), dispose: () => { act.disposeCalls += 1; return Promise.resolve(); }, disposeCalls: 0 };
      return Promise.resolve(act);
    },
  });
  const out = await engine.delegate(inputOf());
  assert.equal(out.error.code, 'EXECMEM_RESULT_REJECTED', '独立错误码（不混用 START_FAILED）');
  assert.match(out.error.message, /infra boom/);
  assert.equal(out.status, 'failed');
  assert.equal(act.disposeCalls, 1, 'dispose 收口');
  const rec = registry.get(out.executionId);
  assert.equal(rec.status, 'failed');
  assert.equal(rec.stopReason, 'RESULT_REJECTED');
});

test('13 修复批 A[11]：模型策略如实渲染（固定/继承二选一）', async () => {
  const pinned = mkEngine({ model: { provider: 'strata', model: 'qwen4' } });
  await pinned.engine.delegate(inputOf());
  assert.match(pinned.sub.calls[0].prompt[0].text, /模型策略：由委派方配置固定/);
  const inherited = mkEngine();
  await inherited.engine.delegate(inputOf());
  assert.match(inherited.sub.calls[0].prompt[0].text, /模型策略：继承委派方当前模型选择/);
});

test('14 修复批 R4 Minor 回归：startActivation 因回合中止被拒 → cancelled（不误报 START_FAILED）', async () => {
  const ac = new AbortController();
  const { engine, registry } = mkEngine({}, {
    start: () => { ac.abort(); return Promise.reject(Object.assign(new Error('aborted before publish'), { code: 'ABORTED' })); },
  });
  const out = await engine.delegate(inputOf({ signal: ac.signal }));
  assert.equal(out.error.code, 'EXEC_ABORTED', '中止判胜（§32.3），不混用 START_FAILED 的误导指引');
  assert.equal(out.status, 'cancelled');
  const rec = registry.get(out.executionId);
  assert.equal(rec.status, 'cancelled');
  assert.equal(rec.stopReason, 'start-aborted');
  assert.equal(engine.stats().inFlight, 0);
});

test('15 修复批 R4 Minor 回归：启动成功后信号已中止 → 等待竞速立即判 abort（不等超时）', async () => {
  const ac = new AbortController();
  let act;
  const { engine, registry } = mkEngine({ taskTimeoutMs: 60_000 }, {
    start: () => { act = neverActivation(); ac.abort(); return Promise.resolve(act); },
  });
  const out = await engine.delegate(inputOf({ signal: ac.signal }));
  assert.equal(out.error.code, 'EXEC_ABORTED');
  assert.equal(out.status, 'cancelled');
  assert.equal(act.disposeCalls, 1, '子会话被取消');
  assert.equal(registry.get(out.executionId).status, 'cancelled');
  assert.equal(engine.stats().inFlight, 0);
});

test('16 修复批 R5 Nit 回归：dispose 同步抛 → safeDispose 就地吞（不漂移 RESULT_REJECTED）', async () => {
  // 超时路径 + dispose 同步抛：仍按 EXEC_TIMEOUT 域结局结算（修复前 dispose 抛外逸
  // → waitAndSettle 外层 catch 兜住 → 误漂 RESULT_REJECTED）。
  const { engine, registry } = mkEngine({ taskTimeoutMs: 1_000 }, {
    start: () => Promise.resolve({
      childId: 'c-sync-throw',
      result: new Promise(() => {}),
      dispose: () => { throw new Error('sync dispose boom'); },
    }),
  });
  const out = await engine.delegate(inputOf({ timeoutMs: 1_000 }));
  assert.equal(out.status, 'failed', '超时 = 域结局');
  assert.equal(out.error, null, '超时域结局 error=null（不漂移成工具级失败）');
  const rec = registry.get(out.executionId);
  assert.equal(rec.stopReason, 'EXEC_TIMEOUT', 'dispose 同步抛不改写结算语义');
  assert.equal(engine.stats().inFlight, 0);
});
// ================= P2-B：异步档 + 句柄管理面 + M2 锚点（§5.6/§6.7/§10.2/§6.3） =================

test('17 异步受理档（§5.6 wait:false）：立即回句柄；背景结算落账；并发位结算后释放', async () => {
  let releaseResult;
  const gate = new Promise((r) => { releaseResult = r; });
  const act = { childId: 'child-async', result: gate, dispose: () => Promise.resolve(), disposeCalls: 0 };
  const { engine, registry, memory } = mkEngine({}, { start: () => Promise.resolve(act) });
  const out = await engine.delegate(inputOf({ wait: false }));
  assert.equal(out.async, true, '异步受理档标记');
  assert.equal(out.status, 'queued');
  assert.equal(out.capsule, null);
  assert.equal(out.capsuleText, null);
  assert.ok(out.executionId !== null && out.executionId !== '');
  assert.equal(out.error, null);
  // 在途=未结算：并发位仍被持有（§10.1）
  assert.equal(engine.stats().inFlight, 1);
  // 背景结算落定（gate 放行 → 结算管线跑完）
  releaseResult({ output: [{ type: 'text', text: '异步结论' }], stopReason: 'completed' });
  await waitFor(() => registry.get(out.executionId)?.status === 'succeeded', '背景结算');
  const rec = registry.get(out.executionId);
  assert.ok(rec.memoryId !== null, '记忆节点落账');
  assert.equal(memory.get(rec.memoryId)?.summary, '异步结论', 'M1 全文入节点');
  assert.equal(engine.stats().inFlight, 0, '结算落定释放并发位');
});

test('18 agentos_wait（§5.6）：终态按记录重建同一胶囊；在途 pending；跨根/不存在拒绝', async () => {
  // ① 同步结算完成后 wait 重建（无在途句柄路径）
  const { engine } = mkEngine();
  const out = await engine.delegate(inputOf());
  const w1 = await engine.wait(out.executionId, 'root-1');
  assert.equal(w1.settled, true);
  assert.equal(w1.status, 'succeeded');
  assert.equal(w1.capsuleText, out.capsuleText, '重建胶囊与同步档一致（同记录同记忆 ⇒ 同胶囊）');
  // 重复等待幂等（不重复执行、不消费结果）
  const w2 = await engine.wait(out.executionId, 'root-1');
  assert.equal(w2.settled, true);
  assert.equal(w2.capsuleText, w1.capsuleText);
  // ② 在途 pending（小预算；result 永不落定）
  const { engine: engine2 } = mkEngine({}, { start: () => Promise.resolve(neverActivation()) });
  const out2 = await engine2.delegate(inputOf({ wait: false }));
  await waitFor(() => engine2.stats().inFlight === 1, '在途占位');
  const w3 = await engine2.wait(out2.executionId, 'root-1', 50);
  assert.equal(w3.settled, false);
  assert.equal(w3.status, 'running');
  assert.equal(w3.error, null, 'pending 不是错误');
  // ③ 跨根拒绝（§3.3.1/§10.3）
  const w4 = await engine.wait(out.executionId, 'root-2');
  assert.equal(w4.settled, false);
  assert.equal(w4.error.code, 'EXECMEM_CROSS_ROOT');
  // ④ 不存在
  const w5 = await engine.wait('exec-不存在', 'root-1');
  assert.equal(w5.error.code, 'EXECMEM_EXECUTION_NOT_FOUND');
});

test('19 agentos_cancel（§10.2）：在途取消 → user-cancelled 落账 + dispose；已终态 no-op；跨根拒绝', async () => {
  const act = neverActivation();
  const { engine, registry } = mkEngine({}, { start: () => Promise.resolve(act) });
  const out = await engine.delegate(inputOf({ wait: false }));
  await waitFor(() => engine.stats().inFlight === 1 && registry.get(out.executionId)?.status === 'running', '进入在途');
  const c = await engine.cancel(out.executionId, 'root-1');
  assert.equal(c.accepted, true);
  assert.equal(c.alreadySettled, false);
  assert.equal(c.error, null);
  // abort 竞速判胜 → dispose + cancelled 落账（来源如实 = 用户取消）
  await waitFor(() => registry.get(out.executionId)?.status === 'cancelled', '取消结算');
  const rec = registry.get(out.executionId);
  assert.equal(rec.stopReason, 'user-cancelled');
  assert.match(rec.outcomeNote ?? '', /agentos_cancel/);
  assert.equal(act.disposeCalls, 1, '子会话已 dispose（取消只表示不再继续调度）');
  // wait 取回取消胶囊（重复等待语义）
  const w = await engine.wait(out.executionId, 'root-1');
  assert.equal(w.settled, true);
  assert.equal(w.status, 'cancelled');
  // 已终态 no-op
  const c2 = await engine.cancel(out.executionId, 'root-1');
  assert.equal(c2.accepted, true);
  assert.equal(c2.alreadySettled, true);
  // 跨根拒绝
  const c3 = await engine.cancel(out.executionId, 'root-2');
  assert.equal(c3.error.code, 'EXECMEM_CROSS_ROOT');
  // 非终态无句柄（异常窗口）→ 结构化拒绝，不凭空取消
  const stray = registry.create({ rootSessionId: 'root-1', parentExecutionId: null, purpose: 'stray', originToolCallId: null, capabilities: { tools: [] } });
  const c4 = await engine.cancel(stray.executionId, 'root-1');
  assert.equal(c4.error.code, 'EXECMEM_CANCEL_NOT_IN_FLIGHT');
});

test('20 agentos_status（§6.7）：单条/列表双档 + 状态过滤 + 跨根/不存在拒绝', async () => {
  const { engine, registry } = mkEngine();
  const o1 = await engine.delegate(inputOf());
  const single = engine.status(o1.executionId, 'root-1');
  assert.equal(single.found, true);
  assert.equal(single.error, null);
  assert.equal(single.execution?.status, 'succeeded');
  assert.equal(single.inFlight, false);
  const cross = engine.status(o1.executionId, 'root-2');
  assert.equal(cross.error?.code, 'EXECMEM_CROSS_ROOT');
  const nf = engine.status('exec-x', 'root-1');
  assert.equal(nf.error?.code, 'EXECMEM_EXECUTION_NOT_FOUND');
  // 列表档：根内最新优先 + 状态过滤 + 跨根不可见
  // （垫 2ms 防 Date.now() 同毫秒平票——createdAt 相同时降序次序未定义，非引擎缺陷）
  await new Promise((r) => setTimeout(r, 2));
  registry.create({ rootSessionId: 'root-1', parentExecutionId: null, purpose: 'p2-queued', originToolCallId: null, capabilities: { tools: [] } });
  registry.create({ rootSessionId: 'root-2', parentExecutionId: null, purpose: 'other-root', originToolCallId: null, capabilities: { tools: [] } });
  const list = engine.status(null, 'root-1');
  assert.equal(list.count, 2, '根1 内两条');
  assert.ok(list.executions.every((v) => v.purpose !== 'other-root'), '跨根不可见');
  assert.equal(list.executions[0]?.purpose, 'p2-queued', '最新优先（createdAt 降序）');
  const filtered = engine.status(null, 'root-1', { status: 'queued' });
  assert.equal(filtered.count, 1);
  assert.equal(filtered.executions[0]?.purpose, 'p2-queued');
  const limited = engine.status(null, 'root-1', { limit: 1 });
  assert.equal(limited.executions.length, 1);
  assert.equal(limited.count, 2, 'count = 过滤后总数（切片前）');
});

test('21 M2 转录锚点（§6.3）：结算捕获 listEvents 最大 seq 入证据坐标；服务缺席降级 null', async () => {
  const sq = {
    listEvents: async () => [{ seq: 3, type: 'message' }, { seq: 17, type: 'message' }, { seq: 9, type: 'message' }],
    filterEvents: async () => [],
  };
  const { engine, registry, memory } = mkEngine({}, {}, true, sq);
  const out = await engine.delegate(inputOf());
  const rec = registry.get(out.executionId);
  const node = memory.get(rec.memoryId);
  assert.equal(node?.evidenceRefs[0]?.sourceEventSeq, 17, '最大 seq（列表无序也取最大）');
  assert.match(node?.evidenceRefs[0]?.note ?? '', /至 seq 17/);
  // 服务缺席（既有 mkEngine 缺省路径）→ 坐标诚实退 null（会话级，P1 口径）
  const plain = mkEngine();
  const o2 = await plain.engine.delegate(inputOf());
  const rec2 = plain.registry.get(o2.executionId);
  const node2 = plain.memory.get(rec2.memoryId);
  assert.equal(node2?.evidenceRefs[0]?.sourceEventSeq, null);
});
