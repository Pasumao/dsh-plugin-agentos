/**
 * execmem-tools.test.mjs — execmem 工具面单测（设计书 §6.7/§5.4/§5.6 →
 * src/tools/execmem-tools.ts；P2-B 六件：delegate + wait/cancel/status + memory_search/read）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  工具注册形状：六件全挂 + output 契约（withToolOutputs 缺登记即抛）
 *  2  参数边界自查（原始 JSON Schema 工具宿主不校验）：purpose/task 缺失/空白/超长拒绝
 *  3  无会话 → EXECMEM_NO_SESSION（§3.3.1 执行记录归属根会话）
 *  4  引擎缺席 → EXECMEM_DISABLED；模块板关 → EXECMEM_MODULE_DISABLED
 *  5  信封映射：引擎成功结局 → ok:true 全字段；引擎失败结局 → ok:false + error + executionId
 *  6  入参透传：expected_output/facts 过滤/timeout_ms 数值校验/wait 异步档；callId/signal 透传引擎
 *  7  引擎拒绝（promise reject）→ 结构化 EXECMEM_INTERNAL，绝不 throw 给宿主
 *  8  修复批 B[3] 回归：args 非对象 → 结构化拒绝，绝不裸索引抛
 *  9  agentos_wait：句柄等待档（settled/pending/error 三结局 + 参数闸，§5.6）
 *  10 agentos_cancel：取消档（accepted/alreadySettled/error，§10.2）
 *  11 agentos_status：单条/列表双档 + status 过滤校验（§6.7）
 *
 * 运行：npm run build 后 `node --test "tests/execmem/execmem-tools.test.mjs"`。零真实宿主。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExecmemTools } from '../../dist/tools/execmem-tools.js';

const okOutcome = (over = {}) => ({
  executionId: 'exec-1', status: 'succeeded',
  capsule: { label: '已完成', memoryId: 'mem-1' }, capsuleText: '[已完成] x',
  error: null, durationMs: 10, async: false, ...over,
});
const errOutcome = (code = 'EXECMEM_CONCURRENCY') => ({
  executionId: null, status: null, capsule: null, capsuleText: null,
  error: { code, message: 'x' }, durationMs: 1, async: false,
});

const mkTools = (impl = {}) => {
  const calls = [];
  const waitCalls = [];
  const cancelCalls = [];
  const statusCalls = [];
  const engine = {
    delegate: (input) => { calls.push(input); return Promise.resolve(impl.outcome ?? okOutcome()); },
    wait: (id, sid, t) => { waitCalls.push({ id, sid, t }); return Promise.resolve(impl.waitOutcome ?? { settled: true, executionId: id, status: 'succeeded', capsule: { label: '已完成' }, capsuleText: '[已完成] x', durationMs: 5, error: null }); },
    cancel: (id, sid) => { cancelCalls.push({ id, sid }); return Promise.resolve(impl.cancelOutcome ?? { accepted: true, executionId: id, status: 'running', alreadySettled: false, error: null }); },
    status: (id, sid, opts) => { statusCalls.push({ id, sid, opts }); return impl.statusOutcome ?? { found: true, error: null, execution: null, inFlight: false, executions: [], count: 0 }; },
  };
  const tools = createExecmemTools({
    engine: impl.engineNull ? null : engine,
    memory: impl.memory ?? null,
    ...(impl.isEnabled !== undefined ? { isEnabled: impl.isEnabled } : {}),
    ...(impl.getSessionQuery !== undefined ? { getSessionQuery: impl.getSessionQuery } : {}),
  });
  return {
    tools, calls, waitCalls, cancelCalls, statusCalls,
    tool: tools.find((t) => t.name === 'agentos_delegate'),
    waitTool: tools.find((t) => t.name === 'agentos_wait'),
    cancelTool: tools.find((t) => t.name === 'agentos_cancel'),
    statusTool: tools.find((t) => t.name === 'agentos_status'),
    readTool: tools.find((t) => t.name === 'memory_read'),
  };
};
const execOf = (over = {}) => ({ agent: { session: { id: 'sess-1', header: { cwd: 'D:\\ws' } } }, callId: 'call-9', ...over });

test('1 注册形状 + output 契约', () => {
  const { tools, tool } = mkTools();
  assert.equal(tools.length, 6, 'P2-B 起 execmem 六件：delegate + wait/cancel/status + memory_search/read');
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'agentos_cancel', 'agentos_delegate', 'agentos_status', 'agentos_wait', 'memory_read', 'memory_search',
  ]);
  assert.ok(tool !== undefined);
  assert.equal(tool.name, 'agentos_delegate');
  assert.ok(tool.output !== undefined, 'output 契约必须已挂（rc.3+ 宿主强制）');
  assert.equal(typeof tool.output.render, 'function');
  assert.ok(tool.output.schema.properties.ok !== undefined);
  assert.match(tool.description, /三级只读短会话/);
  assert.ok(tool.parameters.properties.wait !== undefined, 'P2-B：delegate 带 wait 异步档参数');
});

test('2 参数边界自查', async () => {
  const { tool, calls } = mkTools();
  const missing = await tool.execute({}, execOf());
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'EXECMEM_TICKET_INVALID');
  const blank = await tool.execute({ purpose: '  ', task: 'x' }, execOf());
  assert.equal(blank.error.code, 'EXECMEM_TICKET_INVALID');
  const long = await tool.execute({ purpose: 'x'.repeat(121), task: 'x' }, execOf());
  assert.equal(long.error.code, 'EXECMEM_TICKET_INVALID');
  assert.equal(calls.length, 0, '参数非法不进引擎');
});

test('3 无会话 → EXECMEM_NO_SESSION', async () => {
  const { tool, calls } = mkTools();
  const out = await tool.execute({ purpose: 'p', task: 't' }, { agent: {} });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'EXECMEM_NO_SESSION');
  const out2 = await tool.execute({ purpose: 'p', task: 't' }, {});
  assert.equal(out2.error.code, 'EXECMEM_NO_SESSION');
  assert.equal(calls.length, 0);
});

test('4 引擎缺席/模块板关', async () => {
  const nullEngine = createExecmemTools({ engine: null });
  const out = await nullEngine[0].execute({ purpose: 'p', task: 't' }, execOf());
  assert.equal(out.error.code, 'EXECMEM_DISABLED');
  const gated = mkTools({ isEnabled: () => false });
  const out2 = await gated.tool.execute({ purpose: 'p', task: 't' }, execOf());
  assert.equal(out2.error.code, 'EXECMEM_MODULE_DISABLED');
  assert.equal(gated.calls.length, 0);
  // P2-B：三件句柄工具同样受引擎缺席/模块板闸约束
  const nullTools = createExecmemTools({ engine: null });
  for (const name of ['agentos_wait', 'agentos_cancel', 'agentos_status']) {
    const t = nullTools.find((x) => x.name === name);
    const o = await t.execute({ execution_id: 'exec-1' }, execOf());
    assert.equal(o.error.code, 'EXECMEM_DISABLED', `${name} 引擎缺席闸`);
  }
  const gatedTools = mkTools({ isEnabled: () => false });
  for (const t of [gatedTools.waitTool, gatedTools.cancelTool, gatedTools.statusTool]) {
    const o = await t.execute({ execution_id: 'exec-1' }, execOf());
    assert.equal(o.error.code, 'EXECMEM_MODULE_DISABLED', `${t.name} 模块板闸`);
  }
});

test('5 信封映射（成功/失败结局）', async () => {
  const ok = mkTools({ outcome: okOutcome() });
  const outOk = await ok.tool.execute({ purpose: 'p', task: 't' }, execOf());
  assert.equal(outOk.ok, true);
  assert.equal(outOk.executionId, 'exec-1');
  assert.equal(outOk.status, 'succeeded');
  assert.equal(outOk.capsuleText, '[已完成] x');
  assert.equal('async' in outOk, false, '同步档不落 async 键');

  const bad = mkTools({ outcome: errOutcome('EXECMEM_CONCURRENCY') });
  const outBad = await bad.tool.execute({ purpose: 'p', task: 't' }, execOf());
  assert.equal(outBad.ok, false);
  assert.equal(outBad.error.code, 'EXECMEM_CONCURRENCY');

  // P2-B：异步受理档 → ok:true + async:true（胶囊由 wait 取）
  const asyn = mkTools({ outcome: okOutcome({ status: 'queued', capsule: null, capsuleText: null, async: true, durationMs: 0 }) });
  const outAsyn = await asyn.tool.execute({ purpose: 'p', task: 't', wait: false }, execOf());
  assert.equal(outAsyn.ok, true);
  assert.equal(outAsyn.async, true);
  assert.equal(outAsyn.status, 'queued');
});

test('6 入参透传与过滤', async () => {
  const { tool, calls } = mkTools();
  const ac = new AbortController();
  await tool.execute({
    purpose: ' p1 ', task: ' t1 ',
    expected_output: ' e1 ', facts: [' f1 ', '', 42, 'f2'], timeout_ms: 5000,
  }, execOf({ signal: ac.signal }));
  const input = calls[0];
  assert.equal(input.purpose, 'p1');
  assert.equal(input.task, 't1');
  assert.equal(input.expectedOutput, 'e1');
  assert.deepEqual([...input.givenFacts], ['f1', 'f2']);
  assert.equal(input.timeoutMs, 5000);
  assert.equal(input.rootSessionId, 'sess-1');
  assert.equal(input.originToolCallId, 'call-9');
  assert.equal(input.signal, ac.signal);
  assert.equal('wait' in input, false, '缺省同步档不落 wait 键');
  // 非法 timeout 不落键；空 expected_output/facts 不落键；wait 只认严格 false
  const { calls: calls2, tool: tool2 } = mkTools();
  await tool2.execute({ purpose: 'p', task: 't', expected_output: '  ', facts: [], timeout_ms: 'x', wait: 'no' }, execOf());
  const input2 = calls2[0];
  assert.equal('expectedOutput' in input2, false);
  assert.equal('givenFacts' in input2, false);
  assert.equal('timeoutMs' in input2, false);
  assert.equal('wait' in input2, false, 'wait 非严格 false 不落键（走同步档）');
  const { calls: calls3, tool: tool3 } = mkTools();
  await tool3.execute({ purpose: 'p', task: 't', wait: false }, execOf());
  assert.equal(calls3[0].wait, false, 'wait:false → 异步档透传');
  // P3 level 透传：严格 'L2'/'L3' 才落键；非法形状结构化拒绝不进引擎
  const { calls: calls4, tool: tool4 } = mkTools();
  await tool4.execute({ purpose: 'p', task: 't', level: 'L2' }, execOf());
  assert.equal(calls4[0].level, 'L2');
  const { calls: calls5, tool: tool5 } = mkTools();
  await tool5.execute({ purpose: 'p', task: 't', level: 'L3' }, execOf());
  assert.equal(calls5[0].level, 'L3');
  for (const bad of [42, true, {}, 'l2', 'L4', '']) {
    const { tool: tb, calls: cb } = mkTools();
    const o = await tb.execute({ purpose: 'p', task: 't', level: bad }, execOf());
    assert.equal(o.ok, false, `level=${JSON.stringify(bad)} 应拒绝`);
    assert.equal(o.error.code, 'EXECMEM_TICKET_INVALID');
    assert.equal(cb.length, 0, '非法 level 不进引擎');
  }
});

test('7 引擎拒绝 → EXECMEM_INTERNAL 结构化（绝不 throw）', async () => {
  const engine = { delegate: () => Promise.reject(new Error('boom')) };
  const tools = createExecmemTools({ engine });
  const out = await tools[0].execute({ purpose: 'p', task: 't' }, execOf());
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'EXECMEM_INTERNAL');
  assert.match(out.error.message, /boom/);
});

test('8 修复批 B[3] 回归：args 非对象（null/字符串/数组）→ 结构化拒绝，绝不裸索引抛', async () => {
  const { tool, calls } = mkTools();
  for (const bad of [null, undefined, 'x', 42, ['a'], true]) {
    let out;
    assert.doesNotThrow(() => { out = tool.execute(bad, execOf()); }, `args=${String(bad)} 不得同步抛`);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, 'EXECMEM_TICKET_INVALID');
  }
  assert.equal(calls.length, 0);
});

test('9 agentos_wait：句柄等待档三结局 + 参数闸（§5.6）', async () => {
  // settled 档：回同一最终胶囊
  const settled = mkTools();
  const outSettled = await settled.waitTool.execute({ execution_id: 'exec-1' }, execOf());
  assert.equal(outSettled.ok, true);
  assert.equal(outSettled.pending, false);
  assert.equal(outSettled.capsuleText, '[已完成] x');
  assert.deepEqual(settled.waitCalls[0], { id: 'exec-1', sid: 'sess-1', t: undefined });
  // pending 档：未终态如实回 pending + hint（不报错）
  const pending = mkTools({
    waitOutcome: { settled: false, executionId: 'exec-1', status: 'running', capsule: null, capsuleText: null, durationMs: 0, error: null },
  });
  const outPending = await pending.waitTool.execute({ execution_id: 'exec-1', timeout_ms: 500 }, execOf());
  assert.equal(outPending.ok, true);
  assert.equal(outPending.pending, true);
  assert.match(outPending.hint, /agentos_wait/);
  assert.equal(pending.waitCalls[0].t, 500);
  // error 档：NOT_FOUND / CROSS_ROOT 透传 ok:false
  const errd = mkTools({
    waitOutcome: { settled: false, executionId: 'exec-x', status: null, capsule: null, capsuleText: null, durationMs: 0, error: { code: 'EXECMEM_EXECUTION_NOT_FOUND', message: '不存在' } },
  });
  const outErr = await errd.waitTool.execute({ execution_id: 'exec-x' }, execOf());
  assert.equal(outErr.ok, false);
  assert.equal(outErr.error.code, 'EXECMEM_EXECUTION_NOT_FOUND');
  // 参数闸：缺 execution_id / 空白 / 无会话
  const { waitTool, waitCalls } = mkTools();
  assert.equal((await waitTool.execute({}, execOf())).error.code, 'EXECMEM_TICKET_INVALID');
  assert.equal((await waitTool.execute({ execution_id: '  ' }, execOf())).error.code, 'EXECMEM_TICKET_INVALID');
  assert.equal((await waitTool.execute({ execution_id: 'exec-1' }, { agent: {} })).error.code, 'EXECMEM_NO_SESSION');
  assert.equal(waitCalls.length, 0);
});

test('10 agentos_cancel：accepted/alreadySettled/error 三结局（§10.2）', async () => {
  const { cancelTool, cancelCalls } = mkTools();
  const out = await cancelTool.execute({ execution_id: 'exec-1' }, execOf());
  assert.equal(out.ok, true);
  assert.equal(out.accepted, true);
  assert.equal(out.alreadySettled, false);
  assert.match(out.hint, /agentos_wait/);
  assert.deepEqual(cancelCalls[0], { id: 'exec-1', sid: 'sess-1' });

  const done = mkTools({ cancelOutcome: { accepted: true, executionId: 'exec-1', status: 'succeeded', alreadySettled: true, error: null } });
  const outDone = await done.cancelTool.execute({ execution_id: 'exec-1' }, execOf());
  assert.equal(outDone.alreadySettled, true);
  assert.equal(outDone.ok, true);

  const cross = mkTools({ cancelOutcome: { accepted: false, executionId: 'exec-1', status: 'running', alreadySettled: false, error: { code: 'EXECMEM_CROSS_ROOT', message: '跨根' } } });
  const outCross = await cross.cancelTool.execute({ execution_id: 'exec-1' }, execOf());
  assert.equal(outCross.ok, false);
  assert.equal(outCross.error.code, 'EXECMEM_CROSS_ROOT');

  assert.equal((await cancelTool.execute({}, execOf())).error.code, 'EXECMEM_TICKET_INVALID');
  assert.equal((await cancelTool.execute({ execution_id: 'e' }, { agent: {} })).error.code, 'EXECMEM_NO_SESSION');
});

test('11 agentos_status：单条/列表双档 + status 过滤校验（§6.7）', async () => {
  // 单条档
  const single = mkTools({
    statusOutcome: {
      found: true, error: null, inFlight: true,
      execution: { executionId: 'exec-1', status: 'running', purpose: 'p' },
      executions: [], count: 1,
    },
  });
  const outSingle = await single.statusTool.execute({ execution_id: 'exec-1' }, execOf());
  assert.equal(outSingle.ok, true);
  assert.equal(outSingle.execution.executionId, 'exec-1');
  assert.equal(outSingle.inFlight, true);
  // 列表档
  const list = mkTools({
    statusOutcome: {
      found: true, error: null, execution: null, inFlight: false,
      executions: [{ executionId: 'exec-2', status: 'succeeded' }], count: 1,
    },
  });
  const outList = await list.statusTool.execute({ limit: 5, status: 'succeeded' }, execOf());
  assert.equal(outList.ok, true);
  assert.equal(outList.count, 1);
  assert.equal(outList.executions.length, 1);
  assert.deepEqual(list.statusCalls[0].opts, { status: 'succeeded', limit: 5 });
  // 非法 status 过滤 → TICKET_INVALID；NOT_FOUND 透传
  assert.equal((await list.statusTool.execute({ status: 'nope' }, execOf())).error.code, 'EXECMEM_TICKET_INVALID');
  const nf = mkTools({ statusOutcome: { found: false, error: { code: 'EXECMEM_EXECUTION_NOT_FOUND', message: '不存在' }, execution: null, inFlight: false, executions: [], count: 0 } });
  assert.equal((await nf.statusTool.execute({ execution_id: 'exec-x' }, execOf())).error.code, 'EXECMEM_EXECUTION_NOT_FOUND');
  assert.equal((await list.statusTool.execute({}, { agent: {} })).error.code, 'EXECMEM_NO_SESSION');
});