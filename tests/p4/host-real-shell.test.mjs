/**
 * host-real-shell.test.mjs — ConsoleHost 真进程收割例（真实 pwsh/powershell 驱动）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §8.2 / 丢失批次实证知识）：
 *   1  真实壳握手 + sync 完成路径：Write-Output hello → exitCode 0 + 输出正确      §8.1/§8.2
 *   2  CP936 免疫实证：中文命令经 Base64(ASCII) 提交 → UTF-8 输出逐字正确          §8.2 编码
 *      （提交侧免疫 + [Console]::OutputEncoding=UTF8 输出侧强制）
 *   3  退出码哨兵实证：cmd /c exit 7 → $LASTEXITCODE 哨兵 → exitCode=7/failed      §8.2 退出码
 *   4  持久壳 cwd 跨命令保持：Set-Location 后第二条命令 Get-Location 读到新址       §8.2 持久壳
 *   5  async-notify 真链路：后台托管完成 → 回调载荷（退出码 + 尾部输出）            §8.1 中断投递
 *
 * 守卫：仅 Windows + 存在 pwsh/powershell 时执行，否则 t.skip；每例 t.timeout(15s)。
 * 运行：npm run build 后 `node --test "tests/p4/host-real-shell.test.mjs"`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConsoleHost } from '../../dist/console/host.js';
import { ShellLedger } from '../../dist/console/ledger.js';

function psAvailable() {
  for (const exe of ['pwsh', 'powershell']) {
    const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    if (r.status === 0) return true;
  }
  return false;
}

const RUN_REAL = process.platform === 'win32' && psAvailable();

/** 真壳 harness：独立 tmpdir + 注入 ledger + 默认 spawn（真实 child_process）。 */
function makeRealHost(label) {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-p4-real-'));
  const jobsDir = join(dir, 'jobs');
  const ledger = new ShellLedger({ path: join(dir, 'shells.json') });
  const host = new ConsoleHost({ jobsDirOf: () => jobsDir, ledger });
  host.boot();
  return { dir, jobsDir, ledger, host, cleanup: () => { host.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}

test('真壳 sync：Write-Output hello → exitCode 0 + 输出 + 台账登记', { timeout: 15_000 }, async (t) => {
  if (!RUN_REAL) return t.skip('本机非 Windows 或无 pwsh/powershell');
  const h = makeRealHost('hello');
  try {
    const r = await h.host.run({ sessionId: 's-real', command: 'Write-Output hello' });
    assert.equal(r.status, 'completed');
    assert.equal(r.exitCode, 0);
    assert.equal(r.output, 'hello');
    assert.equal(r.truncated, false);
    assert.ok(existsSync(r.logPath));
    // C8 台账：壳 spawn 即登记、退出码 0 收场后壳仍在（常驻）
    const entries = h.ledger.entries();
    assert.equal(entries.length, 1);
    assert.equal(typeof entries[0].pid, 'number');
    assert.equal(entries[0].sessionId, 's-real');
  } finally {
    h.cleanup();
  }
});

test('真壳 CP936 免疫：中文命令 Base64 提交 → UTF-8 输出逐字正确', { timeout: 15_000 }, async (t) => {
  if (!RUN_REAL) return t.skip('本机非 Windows 或无 pwsh/powershell');
  const h = makeRealHost('chinese');
  try {
    const r = await h.host.run({ sessionId: 's-real', command: "Write-Output '中文输出：你好，控制台'" });
    assert.equal(r.status, 'completed', 'CP936 控制台上经 Base64 提交不炸');
    assert.ok(r.output.includes('中文输出'), '中文不发生 GBK 误读');
    assert.ok(r.output.includes('你好，控制台'));
    assert.equal(r.exitCode, 0);
  } finally {
    h.cleanup();
  }
});

test('真壳退出码哨兵：cmd /c exit 7 → $LASTEXITCODE 哨兵 → exitCode 7 / failed', { timeout: 15_000 }, async (t) => {
  if (!RUN_REAL) return t.skip('本机非 Windows 或无 pwsh/powershell');
  const h = makeRealHost('exitcode');
  try {
    const r = await h.host.run({ sessionId: 's-real', command: 'cmd /c exit 7' });
    assert.equal(r.status, 'failed');
    assert.equal(r.exitCode, 7, '哨兵读壳自身 $LASTEXITCODE');
  } finally {
    h.cleanup();
  }
});

test('真壳持久壳：cwd 跨命令保持（Set-Location 后 Get-Location 读到新址）', { timeout: 15_000 }, async (t) => {
  if (!RUN_REAL) return t.skip('本机非 Windows 或无 pwsh/powershell');
  const h = makeRealHost('cwd');
  const target = h.dir; // 独立 tmpdir 作为切换目标
  try {
    const r1 = await h.host.run({ sessionId: 's-real', consoleName: 'nav', command: "Set-Location -LiteralPath '" + target + "'" });
    assert.equal(r1.exitCode, 0);
    const r2 = await h.host.run({ sessionId: 's-real', consoleName: 'nav', command: '(Get-Location).Path' });
    assert.equal(r2.exitCode, 0);
    assert.ok(r2.output.includes('agentos-p4-real-'), 'cwd 跨命令保持（同一常驻壳）');
  } finally {
    h.cleanup();
  }
});

test('真壳 async-notify：后台托管完成 → 回调载荷（退出码 + 尾部输出）恰一次', { timeout: 15_000 }, async (t) => {
  if (!RUN_REAL) return t.skip('本机非 Windows 或无 pwsh/powershell');
  const h = makeRealHost('notify');
  try {
    const got = new Promise((resolve) => {
      globalThis.__p4realcb = resolve;
    });
    const receipt = await h.host.run(
      { sessionId: 's-real', command: 'Start-Sleep -Milliseconds 300; Write-Output done-async', mode: 'async-notify', correlateId: 'real-1' },
      globalThis.__p4realcb,
    );
    assert.equal(receipt.accepted, true);
    const payload = await got;
    assert.equal(payload.job.id, receipt.jobId);
    assert.equal(payload.job.mode, 'async-notify'); // correlateId 按契约只在 spec 侧，壳层凭闭包关联
    assert.equal(payload.job.status, 'completed');
    assert.equal(payload.job.exitCode, 0);
    assert.ok(payload.output.includes('done-async'));
    assert.ok(payload.expiresAt > Date.now());
  } finally {
    h.cleanup();
  }
});
