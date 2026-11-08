/**
 * console-tools.test.mjs — console＿＊ 工具面单测（§8.1 三模式 / §8.2 增量读 → 模型工具面）
 *
 * 测试 ↔ 设计条款对照（DESIGN §8.1/§8.2 / src/tools/console-tools.ts 头注）：
 *  1  两工具注册（console_run/console_status）             §8.1/§8.2 面
 *  2  consoleHost 缺席 → CONSOLE_DISABLED                 降级语义
 *  3  无会话 → CONSOLE_NO_SESSION（job 归属会话）         §8.2 生命周期
 *  4  sync 默认 + 参数透传（timeoutMs/tailLines/consoleName）§8.1 sync
 *  5  async 即返受理（无 onComplete）                      §8.1 async
 *  6  async-notify 挂 onComplete → onNotify 出口          §8.3 中断出口
 *  7  Promise 返回归一（await 后 toResult）                结果纪律
 *  8  throw 错误体（CONSOLE_POOL_BUSY）→ 结构化           §8.2 资源池
 *  9  status jobId+since 透传                             §8.2 增量读
 * 10  非法 mode 落 sync；缺省 consoleName 不落键          参数防御
 * 11  P2-A 取消契约：exec.signal 原样转发进 run spec / 缺省不落键
 * 12  P2-A 全链路：真实 ConsoleHost + 已 aborted 信号 → 不执行直接 killed
 *
 * 运行：npm run build 后 `node --test "tests/p5b/console-tools.test.mjs"`。零真实进程。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConsoleTools } from '../../dist/tools/console-tools.js';
import { ConsoleHost } from '../../dist/console/host.js';

const exec = (id = 's1') => (id === null ? {} : { agent: { session: { id, header: { cwd: 'D:\\ws' } } } });

function fakeHost(impl = {}) {
  const calls = [];
  const host = {
    run: (spec, onComplete) => { calls.push(['run', spec, onComplete]); return { jobId: 'j1', status: 'completed', output: '', truncated: false, logPath: 'l' }; },
    status: (jobId, since) => { calls.push(['status', jobId, since]); return { job: { id: jobId }, newOutput: '', nextOffset: since ?? 0, done: true }; },
    ...impl,
  };
  return { calls, host };
}

const toolsOf = (host, notified = []) =>
  createConsoleTools({ consoleHost: host, onNotify: (p) => notified.push(p) });
const tool = (tools, name) => tools.find((t) => t.name === name);

test('两工具注册（console_run/console_status）', () => {
  const tools = toolsOf(fakeHost().host);
  assert.deepEqual(tools.map((t) => t.name).sort(), ['console_run', 'console_status']);
  for (const t of tools) assert.ok(t.parameters && t.parameters.type === 'object');
});

test('consoleHost 缺席 → CONSOLE_DISABLED', async () => {
  const tools = createConsoleTools({ consoleHost: null });
  const out = await tool(tools, 'console_run').execute({ command: 'dir' }, exec());
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'CONSOLE_DISABLED');
  const out2 = await tool(tools, 'console_status').execute({ jobId: 'j1' }, exec());
  assert.equal(out2.error.code, 'CONSOLE_DISABLED');
});

test('无会话上下文 → CONSOLE_NO_SESSION', async () => {
  const { host } = fakeHost();
  const [run] = toolsOf(host);
  const out = await run.execute({ command: 'dir' }, exec(null));
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'CONSOLE_NO_SESSION');
});

test('sync 默认 + 参数透传', async () => {
  const { host, calls } = fakeHost();
  const [run] = toolsOf(host);
  const out = await run.execute({ command: 'Get-Location', timeoutMs: 5000, tailLines: 10, consoleName: 'build' }, exec('s7'));
  assert.equal(out.ok, true);
  assert.deepEqual(calls[0][1], { sessionId: 's7', command: 'Get-Location', mode: 'sync', consoleName: 'build', timeoutMs: 5000, tailLines: 10 });
  assert.equal(calls[0][2], undefined, 'sync 不挂 onComplete');
});

test('async 即返受理（无 onComplete）', async () => {
  const { host, calls } = fakeHost({ run: (spec) => { calls.push(['run', spec, undefined]); return { jobId: 'j2', accepted: true, status: 'queued', logPath: 'l2' }; } });
  const [run] = toolsOf(host);
  const out = await run.execute({ command: 'npm build', mode: 'async' }, exec());
  assert.equal(out.ok, true);
  assert.equal(out.accepted, true);
  assert.equal(calls[0][1].mode, 'async');
  assert.equal(calls[0][2], undefined);
});

test('async-notify 挂 onComplete → 完成经 onNotify 出口', async () => {
  let captured = null;
  const { host, calls } = fakeHost({ run: (spec, onComplete) => { captured = onComplete; calls.push(['run', spec, onComplete]); return { jobId: 'j3', accepted: true }; } });
  const notified = [];
  const [run] = toolsOf(host, notified);
  const out = await run.execute({ command: 'sleep 30', mode: 'async-notify' }, exec('s9'));
  assert.equal(out.ok, true);
  assert.equal(typeof captured, 'function', 'async-notify 必挂 onComplete');
  assert.equal(calls[0][1].mode, 'async-notify');
  captured({ job: { id: 'j3', sessionId: 's9' }, output: 'done' });
  assert.equal(notified.length, 1);
  assert.equal(notified[0].job.id, 'j3');
});

test('Promise 返回归一（resolve 与 reject 双路）', async () => {
  const okHost = fakeHost({ run: async () => ({ jobId: 'j4' }) });
  const [runOk] = toolsOf(okHost.host);
  const out = await runOk.execute({ command: 'x' }, exec());
  assert.equal(out.ok, true);
  const badHost = fakeHost({ run: async () => { throw { error: { code: 'CONSOLE_POOL_BUSY', message: '忙', busy: 6, queued: 64, maxJobs: 6 } }; } });
  const [runBad] = toolsOf(badHost.host);
  const out2 = await runBad.execute({ command: 'x' }, exec());
  assert.equal(out2.ok, false);
  assert.equal(out2.error.code, 'CONSOLE_POOL_BUSY');
});

test('同步 throw 错误体 → 结构化（资源池忙）', async () => {
  const { host } = fakeHost({ run: () => { throw { error: { code: 'CONSOLE_POOL_BUSY', message: '池满', busy: 6, queued: 64, maxJobs: 6 } }; } });
  const [run] = toolsOf(host);
  const out = await run.execute({ command: 'x' }, exec());
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'CONSOLE_POOL_BUSY');
});

test('status jobId+since 透传（增量读）', async () => {
  const { host, calls } = fakeHost();
  const st = toolsOf(host).find((t) => t.name === 'console_status');
  const out = await st.execute({ jobId: 'j9', since: 128 }, exec());
  assert.equal(out.ok, true);
  assert.deepEqual(calls[0], ['status', 'j9', 128]);
  await st.execute({ jobId: 'j9' }, exec());
  assert.deepEqual(calls[1], ['status', 'j9', undefined]);
});

test('非法 mode 落 sync；空 consoleName 不落键', async () => {
  const { host, calls } = fakeHost();
  const [run] = toolsOf(host);
  await run.execute({ command: 'x', mode: 'hax' }, exec());
  assert.equal(calls[0][1].mode, 'sync');
  await run.execute({ command: 'x', consoleName: '' }, exec());
  assert.equal(calls[1][1].consoleName, undefined);
});

// ---------- P2-A 取消契约（2026-11-08）：exec.signal 观察/转发 ----------

test('P2-A 取消契约：exec.signal 原样转发进 run spec（同引用）；exec 无 signal → spec 不落键', async () => {
  const { host, calls } = fakeHost();
  const [run] = toolsOf(host);
  const ac = new AbortController();
  const out = await run.execute({ command: 'x' }, { ...exec('s1'), signal: ac.signal });
  assert.equal(out.ok, true);
  assert.equal(calls[0][1].signal, ac.signal, '宿主信号原样转发（observe or forward exec.signal）');
  await run.execute({ command: 'y' }, exec('s1'));
  assert.equal('signal' in calls[1][1], false, 'exec 无 signal（测试/旧宿主桩）→ spec 不落键（exactOptionalPropertyTypes）');
});

test('P2-A 全链路：真实 ConsoleHost（fake spawn）+ 已 aborted 信号 → 不执行、工具结果 status=killed', async () => {
  // 工具 → ConsoleHost 桥接零断点：取消的调用不 spawn（协作式静默），工具 Promise
  // 即刻以结构化 killed 结果落定——回合收尾不被拖到命令自然完成/超时。
  const spawned = [];
  const host = new ConsoleHost({
    now: () => 1_700_000_000_000,
    spawn: (command, args) => { const p = { pid: 1, writes: [] }; spawned.push(p); return p; },
    jobsDirOf: () => null,
    fallbackRoot: 'D:\\nonexistent-agentos-test',
    isWindows: true,
  });
  try {
    const [run] = createConsoleTools({ consoleHost: host });
    const ac = new AbortController();
    ac.abort();
    const out = await run.execute({ command: 'never-runs' }, { agent: { session: { id: 's1', header: { cwd: 'D:\\ws' } } }, signal: ac.signal });
    assert.equal(out.ok, true);
    assert.equal(out.status, 'killed');
    assert.equal(spawned.length, 0, '取消的调用不 spawn');
    assert.equal(out.error, undefined, 'killed 不携带 error 字段（取消 ≠ 工具错误）');
  } finally {
    host.dispose();
  }
});
