/**
 * host.test.mjs — ConsoleHost 托管内核单测（§8.1 三模式 + §8.2 托管细节，fake 进程全注入）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §8 / src/console/host.ts 头注 / 设计说明 P4 行）：
 *   1  §8.1 sync 完成路径 + §8.2 提交纪律（init 设 UTF-8 / 命令 Base64(ASCII) 经
 *      Invoke-Expression / $LASTEXITCODE 哨兵）+ 中文命令 B64 往返 + 非零码 failed
 *   2  §8.2 持久壳池：同（会话×控制台名）两命令只 spawn 一次；换名新壳
 *   3  §8.2 POSIX 提交协议：bash 直拼 + $? 哨兵
 *   4  §8.1 async 受理回执（accepted:true 即返）+ §8.2 status 增量读取
 *      （sinceOffset 分段 / done 终止 / 偏移越界重置）
 *   5  §8.1 async-notify 完成回调恰一次 + 载荷形状（job/output/truncated/expiresAt）
 *   6  §8.2 降级不回投：killSession 后完成 → downgraded 'session-gone' + 回调抑制
 *      + 晚到哨兵无害
 *   7  §8.2 闲置回收（idleShellTtlMs，busy 壳豁免；台账注销随行）
 *   8  §8.2 会话级联 killSession：杀壳 + 在途 killed + 壳出池下条新壳
 *   9  §8.2 两段超时：优雅→宽限→强杀序（kill 调用序锁定）+ killed + exitCode=null
 *      + 壳出池
 *  10  §8.2 宽限期内自然退出：只发优雅杀即收 killed（无强杀补刀）
 *  11  §8.2 CONSOLE_POOL_BUSY：池满/队满边界 + 错误体字段（镜像网关错误 JSON 族）
 *  12  §8.2 排队次第放行（maxJobs=1 队列 FIFO）
 *  13  §8.2 F11 保留期：默认 23h（严格 < scratch TTL 24h）+ 自定义 + 注入时钟推进
 *      惰性 GC（status 拒答）
 *  14  §8.2 F12 sessionActivityProbe：在途清单 + elapsedMs + 终态清空
 *  15  §8.2 F12 beginArchiveDrain 超窗：强杀 + downgraded 'archive-timeout' +
 *      回调抑制 + 结果保留可读
 *  16  §8.2 F12 beginArchiveDrain 窗内自然完成：completed 保留 + session-gone 抑制
 *  17  C8 接线：boot() reclaimOrphans 恰一次；dispose 杀全部壳 + ledger.clear +
 *      在途 killed 不回投 + run/status 拒绝 + dispose 幂等
 *  18  进程 seam：spawn error 候选回退（pwsh→powershell）；候选全灭 → job failed 不炸池
 *  19  §9.4 jobsDirOf seam / fallback 路径（<root>/fallback/jobs）+ 目录自动建
 *  20  §8.1 回合级取消（P2-A）：sync 在途 abort → 两段杀序 + killed + exitCode=null + 壳出池
 *  21  §8.1 回合级取消：提交时已 aborted → 不 spawn 直接 killed 不占池；async 回执不标 accepted；signal 形状防呆
 *  22  §8.1 回合级取消：排队中 abort → 出队收 killed、池坑/队列槽即还、串行链不被占
 *
 * 运行：npm run build 后 `node --test "tests/p4/host.test.mjs"`。fake 进程 + 注入
 * 时钟双驱动；sync 用例模式 = 先起 run promise → 等 fake 写入 → 应答 → 再 await
 * （run 在 sync 态要到完成才 resolve，应答必须先行）。仅两段超时/排水用例用真实
 * 短定时器（30-50ms），其余零真实等待完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConsoleHost, ConsolePoolBusyError, submissionLine } from '../../dist/console/host.js';

// ---------- harness ----------

const PS_EXIT = '; Write-Output ("__AGENTOS_EXIT_" + $(if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }) + "__")';
const SENT = (code) => `__AGENTOS_EXIT_${code}__\r\n`;

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, time: () => t };
}

function withTmp(prefix = 'agentos-p4-host-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, jobsDir: join(dir, 'jobs'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

let fakeSeq = 0;

function makeFakeProc(opts = {}) {
  fakeSeq++;
  const p = {
    pid: opts.pid ?? 4200 + fakeSeq,
    command: opts.command,
    args: opts.args,
    spawnOpts: null,
    writes: [],
    kills: [],
    dead: false,
    _outCbs: [],
    _errCbs: [],
    _exitCbs: [],
    _errorCbs: [],
    stdout: { on: (ev, cb) => { if (ev === 'data') p._outCbs.push(cb); } },
    stderr: { on: (ev, cb) => { if (ev === 'data') p._errCbs.push(cb); } },
    stdin: { write: (s) => { p.writes.push(s); }, end: () => {} },
    killGraceful: () => {
      p.kills.push('graceful');
      if (opts.gracefulExitCode !== undefined) queueMicrotask(() => p.emitExit(opts.gracefulExitCode));
    },
    killForce: () => {
      p.kills.push('force');
      if (opts.forceExitCode !== undefined) queueMicrotask(() => p.emitExit(opts.forceExitCode));
    },
    on: (ev, cb) => {
      if (ev === 'exit') p._exitCbs.push(cb);
      else if (ev === 'error') p._errorCbs.push(cb);
    },
    emitOut: (text) => { const b = Buffer.from(text, 'utf8'); for (const cb of [...p._outCbs]) cb(b); },
    emitErr: (text) => { const b = Buffer.from(text, 'utf8'); for (const cb of [...p._errCbs]) cb(b); },
    emitExit: (code) => { for (const cb of [...p._exitCbs]) cb(code); },
    emitError: (err) => { for (const cb of [...p._errorCbs]) cb(err); },
  };
  if (opts.errorOnStart) {
    queueMicrotask(() => p.emitError(Object.assign(new Error('spawn ' + (opts.command ?? 'shell') + ' ENOENT'), { code: 'ENOENT' })));
  }
  return p;
}

/** fake spawn 工厂；optsByCommand 按命令注入行为（如 pwsh 的优雅杀自退）。 */
function fakeSpawnFactory(optsByCommand = null) {
  const spawned = [];
  const factory = (command, args, spawnOpts) => {
    const p = makeFakeProc({ ...(optsByCommand?.[command] ?? {}), command, args });
    p.spawnOpts = spawnOpts;
    spawned.push(p);
    return p;
  };
  return { factory, spawned };
}

function makeFakeLedger() {
  const calls = { register: [], unregister: [], reclaim: 0, clear: 0 };
  return {
    calls,
    register: (e) => calls.register.push(e),
    unregister: (pid) => calls.unregister.push(pid),
    reclaimOrphans: () => { calls.reclaim++; return null; },
    clear: () => { calls.clear++; },
  };
}

const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, label = 'condition') {
  for (let i = 0; i < 2000; i++) {
    const v = cond();
    if (v) return v;
    await settle(2);
  }
  throw new Error('waitFor 超时: ' + label);
}

async function waitWrites(p, n) {
  await waitFor(() => p.writes.length >= n, 'fake shell 第 ' + n + ' 次写入（实收 ' + p.writes.length + '）');
}

/** 应答 init 握手（提交行 1）：哨兵 0 回包 → 壳就绪。 */
async function answerInit(p) {
  await waitWrites(p, 1);
  p.emitOut(SENT(0));
}

/** 应答第 index 条命令提交（提交行 1 基：writes[0]=init）：先出输出行再出哨兵。 */
async function answerCommand(p, index, { exitCode = 0, output = '', stderr = '' } = {}) {
  await waitWrites(p, index + 1);
  if (output !== '') p.emitOut(output + '\r\n');
  if (stderr !== '') p.emitErr(stderr + '\r\n');
  p.emitOut(SENT(exitCode));
}

/** 提取提交行里的 Base64 并还原为原文（Windows 提交纪律断言用）。 */
function b64Of(line) {
  const m = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(line);
  assert.ok(m, '提交行非 Base64 包装形态: ' + line.slice(0, 90));
  return Buffer.from(m[1], 'base64').toString('utf8');
}

// ---------- 1 §8.1 sync + 提交纪律 ----------

test('§8.1 sync 完成路径：init 设 UTF-8、命令 Base64 提交（中文 B64 往返）、哨兵退出码、非零码 failed', async () => {
  const tmp = withTmp();
  const ck = makeClock();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: ck.now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    const rp1 = host.run({ sessionId: 's1', command: 'Write-Output "中文输出"' });
    const p = await waitFor(() => f.spawned[0], 'first spawn');
    await waitWrites(p, 1);
    // init：OutputEncoding=UTF8 + 就绪哨兵（$LASTEXITCODE 读壳自身变量）
    assert.match(p.writes[0], /^\[Console\]::OutputEncoding=\[Text\.Encoding\]::UTF8/);
    assert.ok(p.writes[0].includes(PS_EXIT));
    await answerInit(p);
    await waitWrites(p, 2);
    // 命令行：Base64(ASCII) 经 Invoke-Expression + 哨兵追加
    const cmdLine = p.writes[1].replace(/\r?\n$/, '');
    assert.match(cmdLine, /^Invoke-Expression \(\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('/);
    assert.ok(cmdLine.endsWith(PS_EXIT));
    assert.equal(b64Of(cmdLine), 'Write-Output "中文输出"', 'B64 往返：中文命令原样还原');
    assert.ok(/FromBase64String\('([A-Za-z0-9+/=]+)'\)\)\)/.test(cmdLine), '三层闭合：FromBase64String/GetString/Invoke-Expression 括号全闭合（真机 PS5.1 实证）');
    p.emitOut('你好，控制台\r\n' + SENT(0));
    const r1 = await rp1;
    assert.equal(r1.status, 'completed');
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.output, '你好，控制台');
    assert.equal(r1.truncated, false);
    assert.ok(r1.logPath.startsWith(tmp.jobsDir));
    assert.equal(r1.expiresAt, ck.time() + 23 * 3600e3, 'F11 默认 23h');
    assert.ok(existsSync(r1.logPath));
    assert.equal(readFileSync(r1.logPath, 'utf8'), '你好，控制台\n', '全量落盘（哨兵行不落盘）');
    // 第二条：非零哨兵 → failed，退出码保留
    const rp2 = host.run({ sessionId: 's1', command: 'cmd /c exit 3' });
    await answerCommand(p, 2, { exitCode: 3 });
    const r2 = await rp2;
    assert.equal(r2.status, 'failed');
    assert.equal(r2.exitCode, 3);
    assert.equal(f.spawned.length, 1, '同壳连跑');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 2/3 持久壳池 + POSIX 协议 ----------

test('§8.2 持久壳池：同（会话×控制台名）两命令共享壳只 spawn 一次；换控制台名新壳', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    const rp1 = host.run({ sessionId: 's1', consoleName: 'build', command: 'echo one' });
    const p = await waitFor(() => f.spawned[0], 'spawn#1');
    await answerInit(p);
    await answerCommand(p, 1, { output: 'one' });
    await rp1;
    const rp2 = host.run({ sessionId: 's1', consoleName: 'build', command: 'echo two' });
    await answerCommand(p, 2, { output: 'two' });
    await rp2;
    assert.equal(f.spawned.length, 1, '同键复用常驻壳');
    assert.equal(f.spawned[0].spawnOpts.cwd, process.cwd(), 'spawn opts 透传 cwd 面');
    // 换控制台名 → 键第二维不同 → 新壳
    const rp3 = host.run({ sessionId: 's1', consoleName: 'test', command: 'echo three' });
    const p2 = await waitFor(() => f.spawned[1], 'spawn#2');
    await answerInit(p2);
    await answerCommand(p2, 1, { output: 'three' });
    await rp3;
    assert.equal(f.spawned.length, 2);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.2 POSIX 提交协议：bash 直拼命令 + $? 哨兵', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: false });
  try {
    assert.equal(submissionLine('echo hi', false), 'echo hi; echo "__AGENTOS_EXIT_$?__"');
    const rp = host.run({ sessionId: 's1', command: 'echo hi' });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await waitWrites(p, 1);
    assert.equal(p.writes[0], 'true; echo "__AGENTOS_EXIT_$?__"\n', 'bash 握手行');
    assert.ok(p.args.includes('--norc'));
    await answerInit(p);
    await waitWrites(p, 2);
    assert.equal(p.writes[1], 'echo hi; echo "__AGENTOS_EXIT_$?__"\n');
    p.emitOut('hi\r\n' + SENT(0));
    const r = await rp;
    assert.equal(r.status, 'completed');
    assert.equal(r.output, 'hi');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 4/5 async 与增量读取 / async-notify ----------

test('§8.1 async 受理回执 + §8.2 status 增量读取：sinceOffset 分段、done 终止、偏移越界重置', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    const receipt = await host.run({ sessionId: 's1', command: 'long-job', mode: 'async' });
    assert.equal(receipt.accepted, true);
    assert.equal(receipt.output, '');
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    p.emitOut('alpha\r\n');
    let st = host.status(receipt.jobId, 0);
    assert.equal(st.done, false);
    assert.equal(st.newOutput, 'alpha\n');
    assert.equal(st.nextOffset, Buffer.byteLength('alpha\n'));
    assert.equal(st.job.status, 'running');
    assert.equal(st.job.mode, 'async');
    p.emitOut('beta\r\n');
    st = host.status(receipt.jobId, st.nextOffset);
    assert.equal(st.newOutput, 'beta\n');
    p.emitOut(SENT(0));
    await settle(5); // 终态收场在 finalize 微任务，让 await j.cmdDone 先落地
    st = host.status(receipt.jobId, st.nextOffset);
    assert.equal(st.done, true);
    assert.equal(st.job.status, 'completed');
    assert.equal(st.job.exitCode, 0);
    assert.equal(st.job.logPath, receipt.logPath);
    // 偏移越界（日志轮转/重开）→ 从头重读全量
    const st2 = host.status(receipt.jobId, 999999);
    assert.equal(st2.nextOffset, Buffer.byteLength('alpha\nbeta\n'));
    assert.equal(st2.newOutput, 'alpha\nbeta\n');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.1 async-notify：完成回调恰一次，载荷形状（job/output/truncated/expiresAt）+ tailLines 截断', async () => {
  const tmp = withTmp();
  const ck = makeClock();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: ck.now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    let payload = null;
    let fires = 0;
    const got = new Promise((resolve) => {
      globalThis.__p4cb = (pl) => {
        fires++;
        payload = pl;
        resolve();
      };
    });
    const receipt = await host.run({ sessionId: 's1', command: 'notify-me', mode: 'async-notify', tailLines: 1, correlateId: 'c-7' }, globalThis.__p4cb);
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await answerCommand(p, 1, { exitCode: 3, output: 'line1\r\nline2' });
    await got;
    await settle(20);
    assert.equal(fires, 1, '恰一次');
    assert.equal(receipt.accepted, true);
    assert.equal(payload.job.id, receipt.jobId);
    assert.equal(payload.job.mode, 'async-notify'); // correlateId 按契约只在 spec 侧，壳层凭闭包关联
    assert.equal(payload.job.status, 'failed', 'exitCode 3 = 命令自身失败（FAILED/KILLED 区分）');
    assert.equal(payload.job.exitCode, 3);
    assert.equal(payload.output, 'line2', 'tailLines=1 只带尾行');
    assert.equal(payload.truncated, true);
    assert.equal(payload.expiresAt, ck.time() + 23 * 3600e3);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 6/8 降级与会话级联 ----------

test('§8.2 降级不回投：killSession 后完成 → downgraded session-gone + 回调抑制 + 晚到哨兵无害', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    let fires = 0;
    const receipt = await host.run({ sessionId: 's1', command: 'late', mode: 'async-notify' }, () => { fires++; });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    host.killSession('s1'); // 会话先亡
    await settle(10);
    const st = host.status(receipt.jobId, 0);
    assert.equal(st.done, true);
    assert.equal(st.job.status, 'killed');
    assert.equal(st.job.downgraded, 'session-gone');
    assert.equal(st.job.exitCode, null);
    p.emitOut(SENT(0)); // 晚到哨兵：job 已终态，不改写、不回调
    await settle(10);
    assert.equal(fires, 0, '降级不回投');
    assert.equal(host.status(receipt.jobId, 0).job.status, 'killed');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.2 killSession 级联：杀壳（force）+ 在途 killed + 台账注销 + 壳出池下条新壳', async () => {
  const tmp = withTmp();
  const led = makeFakeLedger();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, ledger: led });
  try {
    const receipt = await host.run({ sessionId: 's1', command: 'orphan-risk', mode: 'async' });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    assert.deepEqual(led.calls.register.map((e) => e.pid), [p.pid], 'spawn 即登记台账');
    host.killSession('s1');
    await settle(10);
    assert.deepEqual(p.kills, ['force'], '级联强杀');
    assert.equal(host.status(receipt.jobId, 0).job.status, 'killed');
    assert.ok(led.calls.unregister.includes(p.pid), '台账注销随行');
    // 壳已出池：下条命令重新拉壳
    const r2 = await host.run({ sessionId: 's1', command: 'after', mode: 'async' });
    const p2 = await waitFor(() => f.spawned[1], 'respawn');
    await answerInit(p2);
    await answerCommand(p2, 1);
    await settle(10);
    assert.equal(host.status(r2.jobId, 0).job.status, 'completed');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 7 闲置回收 ----------

test('§8.2 闲置回收：超 idleShellTtlMs 惰性回收重拉新壳；busy 壳豁免；台账注销随行', async () => {
  const tmp = withTmp();
  const ck = makeClock();
  const led = makeFakeLedger();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: ck.now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, idleShellTtlMs: 1000, ledger: led });
  try {
    const rp1 = host.run({ sessionId: 's1', command: 'warm' });
    const p = await waitFor(() => f.spawned[0], 'spawn#1');
    await answerInit(p);
    await answerCommand(p, 1);
    await rp1;
    assert.equal(f.spawned.length, 1);
    // busy 豁免：挂起 job 占壳，超窗扫不回收
    await host.run({ sessionId: 's1', command: 'hang', mode: 'async' });
    await waitWrites(p, 3);
    ck.advance(5000);
    host.sessionActivityProbe('s1'); // 触发惰性扫
    assert.equal(f.spawned.length, 1, 'busy 壳不回收');
    // 收工后超窗 → 回收 + 台账注销；下条命令新壳
    p.emitOut(SENT(0));
    await settle(10);
    ck.advance(5000);
    await host.run({ sessionId: 's1', command: 'next', mode: 'async' });
    const p2 = await waitFor(() => f.spawned[1], 'spawn#2');
    assert.ok(led.calls.unregister.includes(p.pid), '回收壳台账注销');
    assert.equal(p2.pid !== p.pid, true);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 9/10 两段超时 ----------

test('§8.2 两段超时：优雅→宽限→强杀调用序 + killed + exitCode=null + 壳出池', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory({ pwsh: { forceExitCode: 137 } }); // 真实进程被强杀必发 exit → 壳出池
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, graceMs: 20 });
  try {
    const resultPromise = host.run({ sessionId: 's1', command: 'hang-forever', mode: 'sync', timeoutMs: 30 });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    const result = await resultPromise; // 真实 30ms 超时 + 20ms 宽限
    assert.deepEqual(p.kills, ['graceful', 'force'], '两段杀调用序');
    assert.equal(result.status, 'killed');
    assert.equal(result.exitCode, null);
    // 壳已亡出池：下条命令新壳
    const rp2 = host.run({ sessionId: 's1', command: 'after-timeout' });
    const p2 = await waitFor(() => f.spawned[1], 'respawn');
    await answerInit(p2);
    await answerCommand(p2, 1);
    const r2 = await rp2;
    assert.equal(r2.status, 'completed');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.2 宽限期内自然退出：只发优雅杀即收 killed（无强杀补刀）', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory({ pwsh: { gracefulExitCode: 1 } });
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, graceMs: 5000 });
  try {
    const resultPromise = host.run({ sessionId: 's1', command: 'slow-then-die', mode: 'sync', timeoutMs: 30 });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    const result = await resultPromise;
    assert.deepEqual(p.kills, ['graceful'], '优雅杀生效即收，不进强杀段');
    assert.equal(result.status, 'killed');
    assert.equal(result.exitCode, null);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 11/12 资源池 ----------

test('§8.2 CONSOLE_POOL_BUSY：池满队满拒绝，错误体镜像网关 JSON 族（busy/queued/maxJobs）', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, maxJobs: 1, maxQueue: 1 });
  try {
    const r1 = await host.run({ sessionId: 's1', command: 'a', mode: 'async' });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    const r2 = await host.run({ sessionId: 's1', command: 'b', mode: 'async' });
    assert.equal(r2.accepted, true, '队未满仍受理（排队）');
    await assert.rejects(
      () => host.run({ sessionId: 's1', command: 'c', mode: 'async' }),
      (err) => {
        assert.ok(err instanceof ConsolePoolBusyError);
        assert.equal(err.body.error.code, 'CONSOLE_POOL_BUSY');
        assert.equal(err.body.error.busy, 1);
        assert.equal(err.body.error.queued, 1);
        assert.equal(err.body.error.maxJobs, 1);
        assert.ok(err.body.error.message.length > 0);
        return true;
      },
      '池满且队满 → 拒绝',
    );
    // 首命令收场 → 队首放行 → 腾空后再受理成功
    p.emitOut(SENT(0));
    await waitWrites(p, 3);
    p.emitOut(SENT(0));
    const r4 = await host.run({ sessionId: 's1', command: 'd', mode: 'async' });
    assert.equal(r4.accepted, true);
    assert.notEqual(r4.jobId, r1.jobId);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.2 排队次第放行：maxJobs=1 队列 FIFO，前命令收场才提交后命令', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, maxJobs: 1, maxQueue: 4 });
  try {
    const r1 = await host.run({ sessionId: 's1', command: 'first', mode: 'async' });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    const r2 = await host.run({ sessionId: 's1', command: 'second', mode: 'async' });
    const r3 = await host.run({ sessionId: 's1', command: 'third', mode: 'async' });
    assert.equal(r2.status, 'queued');
    assert.equal(r3.status, 'queued');
    assert.equal(p.writes.length, 2, '队中不被提交');
    p.emitOut(SENT(0)); // first 完成
    await waitWrites(p, 3);
    assert.equal(b64Of(p.writes[2]), 'second', '队首放行（提交行 Base64 解码比对）');
    p.emitOut(SENT(0));
    await waitWrites(p, 4);
    assert.equal(b64Of(p.writes[3]), 'third');
    p.emitOut(SENT(0));
    await settle(20);
    assert.equal(host.status(r1.jobId, 0).job.status, 'completed');
    assert.equal(host.status(r2.jobId, 0).job.status, 'completed');
    assert.equal(host.status(r3.jobId, 0).job.status, 'completed');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 13 F11 保留期 ----------

test('§8.2 F11 保留期：默认 23h（< scratch TTL 24h）+ 自定义 + 注入时钟推进惰性 GC', async () => {
  const tmp = withTmp();
  const ck = makeClock();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: ck.now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    const rp1 = host.run({ sessionId: 's1', command: 'keep-me' });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await answerCommand(p, 1);
    const done1 = await rp1;
    assert.equal(done1.expiresAt, ck.time() + 23 * 3600e3, '默认 23h，严格短于 scratch TTL 24h（通知/读取竞态防线）');
    assert.equal(host.status(done1.jobId, 0).done, true);
    const rp2 = host.run({ sessionId: 's1', command: 'short-live' });
    await answerCommand(p, 2);
    const done2 = await rp2;
    assert.equal(done2.expiresAt, ck.time() + 23 * 3600e3);
    ck.advance(23 * 3600e3 + 1);
    assert.throws(() => host.status(done1.jobId, 0), /job not found/, '过期记录被惰性 GC');
    assert.throws(() => host.status(done2.jobId, 0), /job not found/);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
  // 自定义保留期 1h
  const tmp2 = withTmp();
  const ck2 = makeClock();
  const f2 = fakeSpawnFactory();
  const host2 = new ConsoleHost({ now: ck2.now, spawn: f2.factory, jobsDirOf: () => tmp2.jobsDir, isWindows: true, resultRetentionH: 1 });
  try {
    const rp = host2.run({ sessionId: 's1', command: 'x' });
    const p = await waitFor(() => f2.spawned[0], 'spawn');
    await answerInit(p);
    await answerCommand(p, 1);
    const done = await rp;
    assert.equal(done.expiresAt, ck2.time() + 3600e3);
  } finally {
    host2.dispose();
    tmp2.cleanup();
  }
});

// ---------- 14/15/16 F12 归档互锁 ----------

test('§8.2 F12 sessionActivityProbe：在途清单（AG-21 契约形状 {id,label}）+ 终态清空', async () => {
  const tmp = withTmp();
  const ck = makeClock();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: ck.now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    assert.deepEqual(host.sessionActivityProbe('s1'), []);
    const r1 = await host.run({ sessionId: 's1', command: 'j1', mode: 'async' });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    const r2 = await host.run({ sessionId: 's1', command: 'j2', mode: 'async' }); // 同壳排队，仍算在途
    ck.advance(250);
    const probe = host.sessionActivityProbe('s1');
    assert.equal(probe.length, 2);
    assert.deepEqual(
      probe.map((i) => i.id).sort(),
      [r1.jobId, r2.jobId].sort(),
      'AG-21：契约字段名 id（此前 jobId——workspace 拒绝详情渲染不出条目）',
    );
    assert.ok(probe.every((i) => typeof i.label === 'string' && i.label.includes('已运行 0s')), 'label 人读且含注入时钟时长');
    p.emitOut(SENT(0)); // j1 完成 → j2 上壳
    await waitWrites(p, 3);
    p.emitOut(SENT(0)); // j2 完成
    await settle(20);
    assert.deepEqual(host.sessionActivityProbe('s1'), [], '全部终态后在途清空');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.2 F12 排水超窗：强杀 + downgraded archive-timeout + 回调抑制 + 结果保留可读', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, archiveBlockMaxMs: 40 });
  try {
    let fires = 0;
    const receipt = await host.run({ sessionId: 's1', command: 'slow-job', mode: 'async-notify' }, () => { fires++; });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    await host.beginArchiveDrain('s1'); // 窗内无果 → 超窗强杀
    assert.ok(p.kills.includes('force'), '超窗强杀');
    const st = host.status(receipt.jobId, 0);
    assert.equal(st.done, true);
    assert.equal(st.job.status, 'downgraded');
    assert.equal(st.job.downgraded, 'archive-timeout');
    assert.equal(st.job.exitCode, null);
    await settle(20);
    assert.equal(fires, 0, '会话已亡，async-notify 不再回投');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.2 F12 排水窗内自然完成：completed 保留 + session-gone 抑制回投', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, archiveBlockMaxMs: 10_000 });
  try {
    let fires = 0;
    const receipt = await host.run({ sessionId: 's1', command: 'quick-job', mode: 'async-notify' }, () => { fires++; });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    const drain = host.beginArchiveDrain('s1'); // 不 await：窗内自行收场
    await settle(10);
    p.emitOut('result-data\r\n' + SENT(0));
    await drain;
    const st = host.status(receipt.jobId, 0);
    assert.equal(st.job.status, 'completed', '窗内完成保留原结局与退出码');
    assert.equal(st.job.exitCode, 0);
    assert.equal(st.job.downgraded, 'session-gone', '会话归档 → 降级不回投');
    await settle(20);
    assert.equal(fires, 0);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 17 C8 接线 + dispose ----------

test('C8 接线：boot 收割恰一次；dispose 杀全部壳 + ledger.clear + 在途 killed 不回投 + 幂等', async () => {
  const tmp = withTmp();
  const led = makeFakeLedger();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, ledger: led });
  try {
    host.boot();
    host.boot();
    assert.equal(led.calls.reclaim, 1, 'boot 幂等，reclaimOrphans 恰一次');
    let fires = 0;
    const receipt = await host.run({ sessionId: 's1', command: 'in-flight', mode: 'async-notify' }, () => { fires++; });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    // 再挂一个 sync job（同壳串行，排在 notify 之后）：dispose 排水应让它以 killed 收场
    const doomedPromise = host.run({ sessionId: 's1', command: 'doomed', mode: 'sync' });
    await settle(10);
    host.dispose();
    assert.deepEqual(p.kills, ['force'], 'dispose 杀全部壳');
    const doomed = await doomedPromise;
    assert.equal(doomed.status, 'killed', 'dispose 在途 job 收 killed');
    assert.equal(doomed.exitCode, null);
    assert.equal(led.calls.clear, 1, '台账清空');
    await settle(20);
    assert.equal(fires, 0, 'dispose 后不回投');
    await assert.rejects(() => host.run({ sessionId: 's1', command: 'x' }), /disposed/);
    assert.throws(() => host.status(receipt.jobId, 0), /disposed/);
    host.dispose(); // 幂等
    assert.equal(led.calls.clear, 1);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

// ---------- 18 进程 seam：候选回退与全灭 ----------

test('进程 seam：pwsh 候选 error 回退 powershell；候选全灭 → job failed 不炸池', async () => {
  const tmp = withTmp();
  const f1 = fakeSpawnFactory({ pwsh: { errorOnStart: true } });
  const host1 = new ConsoleHost({ now: makeClock().now, spawn: f1.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    const rp = host1.run({ sessionId: 's1', command: 'echo ok' });
    const pGood = await waitFor(() => f1.spawned[1], 'powershell 候选');
    assert.deepEqual(f1.spawned.map((x) => x.command), ['pwsh', 'powershell'], '坏候选废弃、次候选接管');
    await answerInit(pGood);
    await answerCommand(pGood, 1, { output: 'ok' });
    const r = await rp;
    assert.equal(r.status, 'completed');
  } finally {
    host1.dispose();
    tmp.cleanup();
  }
  // 候选全灭：job failed，host 不炸
  const tmp2 = withTmp();
  const f2 = fakeSpawnFactory({ pwsh: { errorOnStart: true }, powershell: { errorOnStart: true } });
  const host2 = new ConsoleHost({ now: makeClock().now, spawn: f2.factory, jobsDirOf: () => tmp2.jobsDir, isWindows: true });
  try {
    const r = await host2.run({ sessionId: 's1', command: 'echo no' });
    assert.equal(r.status, 'failed');
    assert.equal(r.exitCode, null);
    assert.ok(r.output.includes('shell spawn failed'));
    assert.equal(f2.spawned.length, 2, '两候选都试过');
  } finally {
    host2.dispose();
    tmp2.cleanup();
  }
});

// ---------- 19 §9.4 jobsDirOf seam / fallback ----------

test('§9.4 咬合：jobsDirOf seam 供目录；null 回退 <fallbackRoot>/fallback/jobs；目录自动建', async () => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const tmp1 = withTmp();
  const f1 = fakeSpawnFactory();
  const host1 = new ConsoleHost({ now: makeClock().now, spawn: f1.factory, jobsDirOf: () => tmp1.jobsDir, isWindows: true });
  try {
    const rp1 = host1.run({ sessionId: 's1', command: 'x' });
    const p = await waitFor(() => f1.spawned[0], 'spawn');
    await answerInit(p);
    await answerCommand(p, 1);
    const d1 = await rp1;
    assert.ok(d1.logPath.startsWith(tmp1.jobsDir + sep), 'seam 目录生效');
    assert.ok(existsSync(tmp1.jobsDir), '目录不存在则建');
  } finally {
    host1.dispose();
    tmp1.cleanup();
  }
  const tmp2 = withTmp();
  const f2 = fakeSpawnFactory();
  const host2 = new ConsoleHost({ now: makeClock().now, spawn: f2.factory, jobsDirOf: () => null, fallbackRoot: tmp2.dir, isWindows: true });
  try {
    const rp2 = host2.run({ sessionId: 's1', command: 'y' });
    const p = await waitFor(() => f2.spawned[0], 'spawn');
    await answerInit(p);
    await answerCommand(p, 1);
    const d2 = await rp2;
    assert.ok(d2.logPath.startsWith(join(tmp2.dir, 'fallback', 'jobs') + sep), 'null 回退 <root>/fallback/jobs');
    assert.ok(existsSync(d2.logPath));
  } finally {
    host2.dispose();
    tmp2.cleanup();
  }
});

// ---------- 20/21/22 §8.1 回合级取消（P2-A：spec.signal 桥接） ----------

test('§8.1 回合级取消（P2-A）：sync 在途命令 abort → 两段杀序 + killed + exitCode=null + 壳出池', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory({ pwsh: { forceExitCode: 137 } }); // 真实进程被强杀必发 exit → 壳出池
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, graceMs: 20 });
  try {
    const ac = new AbortController();
    const resultPromise = host.run({ sessionId: 's1', command: 'hang-forever', mode: 'sync', signal: ac.signal });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2); // 命令已提交、在途
    ac.abort();             // 回合中止 → 取消级联（KB tools.md：observe or forward exec.signal）
    const result = await resultPromise; // 工具 Promise 即刻落定（不等命令自然完成/超时）
    assert.deepEqual(p.kills, ['graceful', 'force'], '两段杀调用序（语义同两段超时）');
    assert.equal(result.status, 'killed');
    assert.equal(result.exitCode, null);
    // 壳已亡出池：下条命令新壳（持久态随壳丢失，同超时击杀口径）
    const rp2 = host.run({ sessionId: 's1', command: 'after-abort' });
    const p2 = await waitFor(() => f.spawned[1], 'respawn');
    await answerInit(p2);
    await answerCommand(p2, 1);
    const r2 = await rp2;
    assert.equal(r2.status, 'completed');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.1 回合级取消：提交时已 aborted → 不 spawn 直接 killed 不占池；async 回执不标 accepted；signal 形状防呆', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true });
  try {
    const ac = new AbortController();
    ac.abort();
    const r = await host.run({ sessionId: 's1', command: 'never-runs', signal: ac.signal });
    assert.equal(f.spawned.length, 0, '取消的调用不再 spawn（协作式静默：不执行已取消的工作）');
    assert.equal(r.status, 'killed');
    assert.equal(r.exitCode, null);
    assert.equal(r.accepted, undefined, 'sync 结果形态无 accepted 字段');
    const receipt = await host.run({ sessionId: 's1', command: 'never-runs-async', mode: 'async', signal: ac.signal });
    assert.equal(receipt.status, 'killed');
    assert.equal(receipt.accepted, undefined, '从未受理执行 → 不标 accepted（受理语义诚实）');
    assert.equal(f.spawned.length, 0);
    await assert.rejects(() => host.run({ sessionId: 's1', command: 'x', signal: 'nope' }), /AbortSignal/, 'signal 非信号形状 → TypeError 防呆（run 是 async，拒绝走 rejects）');
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});

test('§8.1 回合级取消：排队中 abort → 出队收 killed、池坑/队列槽即还、串行链不被占', async () => {
  const tmp = withTmp();
  const f = fakeSpawnFactory();
  const host = new ConsoleHost({ now: makeClock().now, spawn: f.factory, jobsDirOf: () => tmp.jobsDir, isWindows: true, maxJobs: 1 });
  try {
    const r1 = await host.run({ sessionId: 's1', command: 'first', mode: 'async' });
    const p = await waitFor(() => f.spawned[0], 'spawn');
    await answerInit(p);
    await waitWrites(p, 2);
    const ac = new AbortController();
    const r2 = await host.run({ sessionId: 's1', command: 'queued-doomed', mode: 'async', signal: ac.signal });
    assert.equal(r2.status, 'queued');
    assert.equal(r2.accepted, true, '排队受理（此刻尚未中止，正常受理语义）');
    ac.abort(); // 排队中中止 → 出队收 killed
    await settle(10);
    const st = host.status(r2.jobId, 0);
    assert.equal(st.done, true);
    assert.equal(st.job.status, 'killed');
    assert.equal(st.job.exitCode, null);
    assert.equal(p.writes.length, 2, '被取消件未提交过命令（writes=init+first 命令）');
    // 队列槽已还：新命令照常受理，且不排在被取消件之后
    const r3 = await host.run({ sessionId: 's1', command: 'third', mode: 'async' });
    assert.equal(r3.accepted, true);
    p.emitOut(SENT(0)); // first 完成 → 队首放行
    await waitWrites(p, 3);
    assert.equal(b64Of(p.writes[2]), 'third', '串行链不被已取消件占用');
    p.emitOut(SENT(0));
    await settle(20);
    assert.equal(host.status(r3.jobId, 0).job.status, 'completed');
    assert.notEqual(r1.jobId, r2.jobId);
  } finally {
    host.dispose();
    tmp.cleanup();
  }
});
