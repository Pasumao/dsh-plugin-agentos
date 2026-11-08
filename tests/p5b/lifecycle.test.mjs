/**
 * lifecycle.test.mjs — steer 回投 + 归档互锁/GC 接线件单测（§8.3/§8.2-F12/§9.3-3 壳后半）
 *
 * 测试 ↔ 设计条款对照（DESIGN §8.3/§8.2/§9.3-3 / src/tools/lifecycle.ts 头注）：
 *  1  steer 载荷：jobId+退出码短语+尾部输出+日志路径+F11 保留提示     §8.3 中断内容
 *  2  source 形状 v4 'plugin:dsh-plugin-agentos'                      agents-gen 定版
 *  3  会话已归档（get→undefined）→ delivered:false session-gone       §8.2 F12 降级
 *  4  exitPhrase 四分支（completed/failed/killed/downgraded）          文案
 *  5  truncated 截断标注                                              §8.2 输出捕获
 *  6  activity：consoleHost 缺席 → 不阻塞                             降级
 *  7  activity：在途 job 非空 → blocked + jobs 透传                   F12 互锁
 *  8  stop：beginArchiveDrain → killSession → memGcSession 调用序     F12+§9.3-3
 *  9  stop：consoleHost 缺席只做 mem GC                               降级
 *
 * 运行：npm run build 后 `node --test "tests/p5b/lifecycle.test.mjs"`。零网络零进程。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { steerCompletion, createArchiveWiring } from '../../dist/tools/lifecycle.js';

const payload = (over = {}) => {
  const { job, ...rest } = over;
  return {
    job: {
      id: 'j1', sessionId: 's1', consoleName: 'default', command: 'npm run build',
      status: 'completed', exitCode: 0, logPath: 'D:\\ws\\.agent-mem\\sessions\\s1\\scratch\\jobs\\j1.log',
      ...job,
    },
    output: 'hello\nworld',
    truncated: false,
    expiresAt: 1_800_000_000_000,
    ...rest,
  };
};

test('steer 载荷完整：jobId/命令/退出码/输出/日志/F11 提示', () => {
  const steered = [];
  const agents = { get: (id) => { steered.push(id); return { steer: (m) => steered.push(['msg', m]) }; } };
  const out = steerCompletion(payload(), agents);
  assert.equal(out.delivered, true);
  assert.deepEqual(steered[0], 's1');
  const msg = steered[1][1];
  // v4 校验回归（2026-11-07）：steer 消息必须带 id+role，否则落盘 user/message
  // 缺标识 → 会话文件 corrupt（"lacks an identified message"）。
  assert.equal(typeof msg.id, 'string');
  assert.notEqual(msg.id, '');
  assert.equal(msg.role, 'user');
  assert.equal(msg.source.kind, 'plugin:dsh-plugin-agentos');
  assert.equal(msg.content.length, 1);
  assert.equal(msg.content[0].type, 'text');
  const text = msg.content[0].text;
  assert.match(text, /j1/);
  assert.match(text, /npm run build/);
  assert.match(text, /退出码 0/);
  assert.match(text, /hello\nworld/);
  assert.match(text, /j1\.log/);
  assert.match(text, /mem_persist/);
});

test('会话已归档 → delivered:false session-gone（不 throw）', () => {
  const out = steerCompletion(payload(), { get: () => undefined });
  assert.deepEqual(out, { delivered: false, reason: 'session-gone' });
});

test('exitPhrase 分支：failed/killed/downgraded', () => {
  const mk = (status, exitCode) => {
    const got = [];
    steerCompletion(payload({ job: { id: 'j', sessionId: 's', consoleName: 'c', command: 'x', status, exitCode, logPath: 'l' } }), {
      get: () => ({ steer: (m) => got.push(m) }),
    });
    return got[0].content[0].text;
  };
  assert.match(mk('failed', 2), /退出码 2（命令失败）/);
  assert.match(mk('killed', null), /被终止（超时或会话归档）/);
  assert.match(mk('downgraded', 0), /归档，结果仅落盘保留/);
});

test('truncated 标注截断与全量日志指引', () => {
  const got = [];
  steerCompletion(payload({ truncated: true }), { get: () => ({ steer: (m) => got.push(m) }) });
  assert.match(got[0].content[0].text, /截断，全量见日志/);
});

test('activity：consoleHost 缺席 → 恒不阻塞', () => {
  const wiring = createArchiveWiring({ consoleHost: null, memGcSession: () => {} });
  assert.deepEqual(wiring.onSessionActivity('s1'), { blocked: false, jobs: [] });
});

test('activity：在途 job 非空 → blocked + jobs 透传（F12 互锁）', () => {
  const calls = [];
  const wiring = createArchiveWiring({
    consoleHost: {
      sessionActivityProbe: (sid) => { calls.push(['probe', sid]); return [{ id: 'j1', label: 'console:pwsh「x」已运行 0s' }]; },
      beginArchiveDrain: (sid) => calls.push(['drain', sid]),
      killSession: (sid) => calls.push(['kill', sid]),
    },
    memGcSession: () => {},
  });
  const out = wiring.onSessionActivity('s1');
  assert.equal(out.blocked, true);
  assert.deepEqual(out.jobs, [{ id: 'j1', label: 'console:pwsh「x」已运行 0s' }], 'AG-21：契约形状 {id,label} 原样透传');
  assert.deepEqual(calls, [['probe', 's1']]);
});

test('stop：drain → kill → memGcSession 固定调用序', () => {
  const calls = [];
  const wiring = createArchiveWiring({
    consoleHost: {
      sessionActivityProbe: () => [],
      beginArchiveDrain: (sid) => calls.push(['drain', sid]),
      killSession: (sid) => calls.push(['kill', sid]),
    },
    memGcSession: (sid) => calls.push(['gc', sid]),
  });
  wiring.onSessionStop('s1');
  assert.deepEqual(calls, [['drain', 's1'], ['kill', 's1'], ['gc', 's1']]);
});

test('stop：consoleHost 缺席只做 mem GC（降级）', () => {
  const calls = [];
  const wiring = createArchiveWiring({ consoleHost: null, memGcSession: (sid) => calls.push(['gc', sid]) });
  wiring.onSessionStop('s1');
  assert.deepEqual(calls, [['gc', 's1']]);
});
