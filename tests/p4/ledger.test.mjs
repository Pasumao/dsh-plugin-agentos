/**
 * ledger.test.mjs — C8 常驻壳 PID 台账单测（§8.2 F9 孤儿收割逐条锁定）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §8.2 F9 / src/console/ledger.ts 头注）：
 *   1  register/unregister：shells.json 内容形状 + bootId 戳 + 同 pid 覆盖      F9 台账
 *   2  temp+rename 同步原子写：不留 .tmp 半截文件 + 目标始终完整 JSON           原子写纪律
 *   3  损坏台账（坏 JSON/version 错/形状错）→ 空账重开 corrupt 计数不 throw     损坏防线
 *   4  bootId 陈旧判定：新实例新 bootId；条目带注册时戳                          bootId 语义
 *   5  reclaimOrphans：跨 boot 存活 → 补刀；跨 boot 已亡 → deadAlready 不杀；    F9 收割
 *      本 boot 保留；收割后台账持久化收敛
 *   6  落盘失败注入：register 不 throw、errors 计数、内存视图先行                热路径纪律
 *   7  clear() 清空落盘 + 纯内存模式（无 path）+ stats 形状                     dispose 排水
 *
 * 运行：npm run build 后 `node --test "tests/p4/＊.test.mjs"`。真实 tmpdir 与
 * io/probe/kill 注入双路，零真实杀进程，完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShellLedger } from '../../dist/console/ledger.js';

/** 真实 tmpdir（ledger 子目录预建——损坏用例要先写种子文件）。 */
function withTmp() {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-p4-ledger-'));
  const path = join(dir, 'shells.json');
  return { dir, path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('F9 台账 register/unregister：文件形状（version/shells/bootId 戳）+ 同 pid 覆盖 + 注销', () => {
  const tmp = withTmp();
  try {
    const led = new ShellLedger({ path: tmp.path, bootId: 'boot-a', now: () => 1000, random: () => 0.5 });
    led.register({ pid: 111, sessionId: 's1', consoleName: 'default', startedAt: 1000 });
    led.register({ pid: 222, sessionId: 's2', consoleName: 'build', startedAt: 1001 });
    const parsed = JSON.parse(readFileSync(tmp.path, 'utf8'));
    assert.equal(parsed.version, 1);
    assert.deepEqual(
      parsed.shells.map((e) => [e.pid, e.sessionId, e.consoleName, e.bootId]),
      [
        [111, 's1', 'default', 'boot-a'],
        [222, 's2', 'build', 'boot-a'],
      ],
    );
    // 同 pid 覆盖（pid 复用防护：最新注册戳为准），不产生重复条目
    led.register({ pid: 111, sessionId: 's9', consoleName: 'default', startedAt: 1002 });
    led.unregister(222);
    const after = JSON.parse(readFileSync(tmp.path, 'utf8'));
    assert.deepEqual(
      after.shells.map((e) => [e.pid, e.sessionId]),
      [[111, 's9']],
    );
    assert.equal(led.stats().count, 1);
  } finally {
    tmp.cleanup();
  }
});

test('temp+rename 同步原子写：不留 .tmp 残留、目标始终完整 JSON', () => {
  const tmp = withTmp();
  try {
    const led = new ShellLedger({ path: tmp.path, bootId: 'boot-a' });
    for (let i = 1; i <= 5; i++) {
      led.register({ pid: 100 + i, sessionId: 's' + i, consoleName: 'default', startedAt: i });
      assert.deepEqual(JSON.parse(readFileSync(tmp.path, 'utf8')).shells.length, i);
      assert.deepEqual(readdirSync(tmp.dir).filter((f) => f.endsWith('.tmp')), []);
    }
  } finally {
    tmp.cleanup();
  }
});

test('损坏台账（坏 JSON / version 错 / 形状错）→ 空账重开 + corrupt 计数 + 不 throw', () => {
  const tmp = withTmp();
  try {
    writeFileSync(tmp.path, '{not json', 'utf8');
    const led = new ShellLedger({ path: tmp.path, bootId: 'boot-a' });
    assert.equal(led.stats().corrupt, 1);
    assert.equal(led.stats().count, 0);
    led.register({ pid: 1, sessionId: 's', consoleName: 'default', startedAt: 0 }); // 空账上照常工作
    assert.equal(led.stats().count, 1);
    // version 错
    writeFileSync(tmp.path, JSON.stringify({ version: 2, shells: [] }), 'utf8');
    assert.equal(new ShellLedger({ path: tmp.path, bootId: 'boot-b' }).stats().corrupt, 1);
    // 条目形状错（pid 非数值）
    writeFileSync(tmp.path, JSON.stringify({ version: 1, shells: [{ pid: 'x' }] }), 'utf8');
    assert.equal(new ShellLedger({ path: tmp.path, bootId: 'boot-c' }).stats().corrupt, 1);
    // 文件不存在不是损坏
    assert.ok(!existsSync(join(tmp.dir, 'absent.json')));
    assert.equal(new ShellLedger({ path: join(tmp.dir, 'absent.json'), bootId: 'boot-d' }).stats().corrupt, 0);
  } finally {
    tmp.cleanup();
  }
});

test('bootId 陈旧判定：显式注入生效；缺省随机生成两实例不同；条目带注册时戳', () => {
  const tmp = withTmp();
  try {
    const a = new ShellLedger({ path: tmp.path, bootId: 'boot-x' });
    a.register({ pid: 5, sessionId: 's', consoleName: 'default', startedAt: 7 });
    const b = new ShellLedger({ path: tmp.path });
    assert.notEqual(b.bootId, 'boot-x');
    assert.match(b.bootId, /^boot-/);
    const entry = b.entries()[0];
    assert.equal(entry.pid, 5);
    assert.equal(entry.bootId, 'boot-x', '加载的旧条目保留原 bootId 戳（陈旧判定依据）');
    assert.equal(entry.startedAt, 7);
    b.register({ pid: 6, sessionId: 's', consoleName: 'default', startedAt: 9 });
    assert.equal(b.entries().find((e) => e.pid === 6).bootId, b.bootId);
  } finally {
    tmp.cleanup();
  }
});

test('F9 reclaimOrphans：跨 boot 存活补刀 / 已亡计数 / 本 boot 保留 / 台账收敛', () => {
  const tmp = withTmp();
  try {
    // 上个 boot 留下 3 条：111 存活（僵尸）、222 已亡、333 是本 boot 注册
    const prev = new ShellLedger({ path: tmp.path, bootId: 'boot-old' });
    prev.register({ pid: 111, sessionId: 's1', consoleName: 'default', startedAt: 1 });
    prev.register({ pid: 222, sessionId: 's2', consoleName: 'default', startedAt: 2 });
    prev.register({ pid: 333, sessionId: 's3', consoleName: 'default', startedAt: 3 });
    const killed = [];
    const cur = new ShellLedger({
      path: tmp.path,
      bootId: 'boot-new',
      probe: (pid) => pid === 111 || pid === 333, // 222 已亡
      kill: (pid) => killed.push(pid),
    });
    // 先把 333 变成本 boot 条目：重新注册（真实时序：本 boot 的壳 spawn 即登记）
    cur.unregister(333);
    cur.register({ pid: 333, sessionId: 's3', consoleName: 'default', startedAt: 100 });
    const report = cur.reclaimOrphans();
    assert.deepEqual({ scanned: report.scanned, reaped: report.reaped, deadAlready: report.deadAlready, kept: report.kept }, {
      scanned: 3,
      reaped: 1,
      deadAlready: 1,
      kept: 1,
    });
    assert.deepEqual(killed, [111], '只补刀跨 boot 存活者；已亡者不杀；本 boot 不动');
    assert.deepEqual(JSON.parse(readFileSync(tmp.path, 'utf8')).shells.map((e) => e.pid), [333]);
    // 再跑一遍幂等：无跨 boot 条目，零动作不落盘
    const again = cur.reclaimOrphans();
    assert.deepEqual([again.scanned, again.reaped, again.kept], [1, 0, 1]);
    assert.equal(cur.stats().killedTotal, 1);
  } finally {
    tmp.cleanup();
  }
});

test('落盘失败注入：register 不 throw、errors 计数、内存视图先行照记', () => {
  const failIo = {
    existsSync: () => false,
    readFileSync: () => {
      throw new Error('nope');
    },
    writeFileSync: () => {
      throw new Error('E_DISK_FULL');
    },
    renameSync: () => {
      throw new Error('unreachable');
    },
    mkdirSync: () => {},
  };
  const led = new ShellLedger({ path: 'X:\\fake\\shells.json', bootId: 'boot-a', io: failIo });
  assert.doesNotThrow(() => led.register({ pid: 9, sessionId: 's', consoleName: 'default', startedAt: 0 }));
  assert.equal(led.stats().count, 1);
  assert.equal(led.stats().errors > 0, true);
  assert.equal(led.stats().saves, 0);
});

test('clear() 清空落盘 + 纯内存模式 + stats 形状（dispose 排水语义）', () => {
  const tmp = withTmp();
  try {
    const led = new ShellLedger({ path: tmp.path, bootId: 'boot-a', now: () => 5, random: () => 0.25 });
    led.register({ pid: 1, sessionId: 's', consoleName: 'default', startedAt: 0 });
    led.clear();
    assert.deepEqual(JSON.parse(readFileSync(tmp.path, 'utf8')).shells, []);
    const s = led.stats();
    assert.deepEqual({ count: s.count, bootId: s.bootId, loads: s.loads, saves: s.saves > 0, killedTotal: s.killedTotal }, {
      count: 0,
      bootId: 'boot-a',
      loads: 1,
      saves: true,
      killedTotal: 0,
    });
    // 纯内存：无 path 时 register/unregister/reclaim 零落盘不炸
    const mem = new ShellLedger({ bootId: 'boot-m' });
    mem.register({ pid: 2, sessionId: 's', consoleName: 'default', startedAt: 0 });
    assert.equal(mem.stats().saves, 0);
    assert.equal(mem.reclaimOrphans().reaped, 0);
    mem.clear();
    assert.equal(mem.entries().length, 0);
  } finally {
    tmp.cleanup();
  }
});
