/**
 * budget.test.mjs — BudgetManager 预算管理单测（§29.4-2 + §17 逐条锁定）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §29.4-2 / §17 / 模块契约 src/governance/budget.ts 头注）：
 *   1  §17 权重加权：默认表 1/1/0.1/1.25、null 字段按 0        §17 计费口径
 *   2  自定义权重合并 + 非法键值忽略用默认                     契约
 *   3  record：日台账累计 + 按 taskId 累计（多任务互不串）     §29.4-2 数据源
 *   4  无限额恒 allowed；remaining=null 语义                   契约
 *   5  day-limit 触发：allowed=false reason=day-limit          §29.4-2 双限额
 *   6  task-limit 触发 + pause 全局闩锁（B 任务也停）          §29.4-2 暂停准入
 *   7  flag/pause 上升沿恰一次（持续超限不重复回调）           §29.4-2 状态机
 *   8  onPause 载荷形状（reason/at/day/taskId/task）           契约
 *   9  ≥ 口径：恰等限额即断流（宁停不超）                      契约
 *  10  日切自动清零复位 + 复位后可再次闩锁（trips=2）          §29.4-2 恢复路径
 *  11  本地时区日键（含跨午夜边界对）                          §29.4-2 本地时区
 *  12  持久化：record 惰性落盘、内容完整                       §29.4-2 台账持久化
 *  13  temp+rename 原子性：不留 .tmp 半截文件                  §29.4-2 原子写
 *  14  重启续账：同日重开台账延续                              持久化语义
 *  15  损坏文件 → 空账 + corrupt 计数、不 throw                §29.4-2 损坏防线
 *  16  跨日旧账不回魂（day 键不符弃用）                        契约
 *  17  落盘失败注入：record 不 throw、errors 计数、内存先行     契约
 *  18  无 persistPath 纯内存：enabled=false                    契约
 *  19  snapshot 形状：weights/limits/state/tasks 视图          契约
 *  20  pause 态 record 照常记账（在途 usage 不断账）           契约
 *  21  日切在 check 中惰性生效                                 惰性日切
 *
 * 运行：npm run build 后 `node --test "tests/p8/＊＊/＊.test.mjs"`（星号全角书写防块注释闭合，实跑可用半角）。全注入时钟 +
 * io 注入/真实 tmpdir 双路，零真实等待、零网络，完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetManager, weightedTokens, DEFAULT_USAGE_WEIGHTS, localDayKey } from '../../dist/governance/budget.js';

/** 注入时钟 harness：t 手动推进。 */
function harness(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, time: () => t };
}

/** canonical usage 便捷构造（null 字段省略补 null）。 */
function usage(input = null, output = null, cacheRead = null, cacheWrite = null) {
  return { input, output, cacheRead, cacheWrite, total: null };
}

/** 真实 tmpdir（每例独立，收尾清理；ledger 子目录预建——损坏/跨日用例要先写种子文件）。 */
function withTmp() {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-budget-'));
  mkdirSync(join(dir, 'ledger'), { recursive: true });
  return { dir, path: join(dir, 'ledger', 'budget-day.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---------- 1/2 权重加权（§17） ----------

test('§17 权重加权：默认表 input/output 全价、cacheRead 0.1、cacheWrite 1.25；null 字段按 0', () => {
  assert.deepEqual(DEFAULT_USAGE_WEIGHTS, { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 });
  // input=1000, output=500, cacheRead=8000(×0.1=800), cacheWrite=40(×1.25=50) → 2350
  assert.equal(weightedTokens(usage(1000, 500, 8000, 40), DEFAULT_USAGE_WEIGHTS), 2350);
  assert.equal(weightedTokens(usage(null, null, null, null), DEFAULT_USAGE_WEIGHTS), 0);
  assert.equal(weightedTokens(usage(100, null, 1000, null), DEFAULT_USAGE_WEIGHTS), 100 + 100);
});

test('自定义权重逐键合并；非法键值（负数/非有限）忽略用默认', () => {
  const w = { cacheRead: 0 }; // 只覆盖一键（免费缓存场景）
  assert.equal(weightedTokens(usage(100, 10, 5000, 0), { ...DEFAULT_USAGE_WEIGHTS, ...w }), 110);
  const wm = new BudgetManager({ now: () => 0, weights: { input: -1, output: NaN } });
  assert.deepEqual(wm.snapshot().weights, DEFAULT_USAGE_WEIGHTS); // 非法覆盖被忽略
  const wm2 = new BudgetManager({ now: () => 0, weights: { input: 2 } });
  assert.equal(wm2.snapshot().weights.input, 2);
  assert.equal(wm2.snapshot().weights.cacheRead, DEFAULT_USAGE_WEIGHTS.cacheRead);
});

// ---------- 3 record 记账 ----------

test('record：日台账累计 + 按 taskId 累计，多任务互不串账', () => {
  const ck = harness();
  const m = new BudgetManager({ now: ck.now });
  m.record('taskA', usage(100, 100)); // 200
  m.record('taskA', usage(50, 50));   // +100
  m.record('taskB', usage(10, 10));   // 20
  const snap = m.snapshot();
  assert.equal(snap.day.usedTokens, 320);
  assert.equal(snap.day.day, localDayKey(ck.time()));
  assert.deepEqual(snap.tasks.map((t) => [t.taskId, t.usedTokens]), [['taskA', 300], ['taskB', 20]]);
});

// ---------- 4 无限额 ----------

test('无限额恒 allowed；limitTokens/remainingTokens=null 语义', () => {
  const m = new BudgetManager({ now: () => 1 });
  m.record('t', usage(999999, 999999));
  const c = m.check('t');
  assert.equal(c.allowed, true);
  assert.equal(c.reason, undefined);
  assert.equal(c.day.limitTokens, null);
  assert.equal(c.day.remainingTokens, null);
  assert.equal(c.task.limitTokens, null);
  assert.equal(c.task.remainingTokens, null);
});

// ---------- 5/6 双限额触发 ----------

test('day-limit：日台账触限 → allowed=false reason=day-limit', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 100 });
  m.record('t', usage(60, 60)); // 120 > 100
  const c = m.check('t');
  assert.equal(c.allowed, false);
  assert.equal(c.reason, 'day-limit');
});

test('task-limit：日额充足任务超限 → reason=task-limit；pause 全局闩锁后他任务也停', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 10000, taskLimitTokens: 50 });
  m.record('A', usage(30, 30)); // 60 > 50
  const cA = m.check('A');
  assert.equal(cA.allowed, false);
  assert.equal(cA.reason, 'task-limit');
  // pause 是全局闩锁：B 任务即便零用量也被暂停（电源管理 = 拉闸，不是按任务熔丝）
  const cB = m.check('B');
  assert.equal(cB.allowed, false);
  assert.equal(cB.reason, 'task-limit');
});

// ---------- 7/8/9 状态机 ----------

test('flag/pause 上升沿恰一次：持续超限反复 check 只回调一次、trips=1', () => {
  let fires = 0;
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 10, onPause: () => { fires++; } });
  m.record('t', usage(100, 100));
  for (let i = 0; i < 5; i++) {
    const c = m.check('t');
    assert.equal(c.allowed, false);
  }
  assert.equal(fires, 1, 'onPause 上升沿恰一次');
  assert.equal(m.snapshot().trips, 1);
  assert.equal(m.snapshot().state, 'pause');
});

test('onPause 载荷形状：reason/at/day/taskId/task.usedTokens', () => {
  const ck = harness(5_000);
  let info = null;
  const m = new BudgetManager({
    now: ck.now,
    dayLimitTokens: 10,
    onPause: (s) => { info = s; },
  });
  m.record('worker-1', usage(20, 5)); // 25
  m.check('worker-1');
  assert.ok(info !== null);
  assert.equal(info.reason, 'day-limit');
  assert.equal(info.at, 5000);
  assert.equal(info.day.day, localDayKey(5000));
  assert.equal(info.day.usedTokens, 25);
  assert.equal(info.taskId, 'worker-1');
  assert.equal(info.task.usedTokens, 25);
});

test('≥ 口径：恰等限额即断流（预算用尽即停，宁停不超）', () => {
  const m = new BudgetManager({ now: () => 1, taskLimitTokens: 100 });
  m.record('t', usage(60, 40)); // 恰 100
  const c = m.check('t');
  assert.equal(c.allowed, false);
  assert.equal(c.reason, 'task-limit');
  const m2 = new BudgetManager({ now: () => 1, taskLimitTokens: 100 });
  m2.record('t', usage(60, 30)); // 90 < 100
  assert.equal(m2.check('t').allowed, true);
});

// ---------- 10/11 日切（本地时区） ----------

test('日切自动清零复位：跨午夜 → state=flag、台账清零、check 复 allowed、可再闩锁（trips=2）', () => {
  // 本地时区构造跨午夜对：今天 23:59 → +2min = 明天 00:01（任意时区/任意时刻成立）
  const before = new Date();
  before.setHours(23, 59, 0, 0);
  const tBefore = before.getTime();
  const tAfter = tBefore + 2 * 60 * 1000;
  let t = tBefore; // 可变时钟：日切靠它惰性触发
  let fires = 0;
  const m = new BudgetManager({ now: () => t, dayLimitTokens: 10, onPause: () => { fires++; } });
  m.record('t', usage(50, 50));
  assert.equal(m.check('t').allowed, false);
  assert.equal(fires, 1);
  assert.equal(m.snapshot().day.day, localDayKey(tBefore));
  // 跨日：惰性日切在 check 中生效
  t = tAfter;
  const m2check = m.check('t');
  assert.equal(m2check.allowed, true, '日切复位后恢复准入');
  assert.equal(m2check.day.day, localDayKey(tAfter));
  assert.equal(m2check.day.usedTokens, 0);
  assert.equal(m.snapshot().state, 'flag');
  assert.equal(m.snapshot().pausedReason, null);
  assert.equal(m.snapshot().tasks.length, 0);
  // 复位后再次超限 → 可再次闩锁（上升沿第二次）
  m.record('t', usage(50, 50));
  assert.equal(m.check('t').allowed, false);
  assert.equal(fires, 2);
  assert.equal(m.snapshot().trips, 2);
});

test('本地时区日键：localDayKey 与 Date 本地字段拼接逐位一致（抽样多时刻）', () => {
  const p2 = (n) => String(n).padStart(2, '0');
  const expect = (ms) => {
    const d = new Date(ms);
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
  };
  const base = new Date(); base.setHours(12, 0, 0, 0);
  for (const off of [0, 12 * 3600e3, 23 * 3600e3 + 59 * 60e3, -13 * 3600e3]) {
    const ms = base.getTime() + off;
    assert.equal(localDayKey(ms), expect(ms));
  }
  // 跨午夜边界对：23:59:59.900 与 00:00:00.100 属不同日键
  const late = new Date(); late.setHours(23, 59, 59, 900);
  const early = late.getTime() + 200;
  assert.notEqual(localDayKey(late.getTime()), localDayKey(early));
});

// ---------- 12/13/14 持久化（真实 tmpdir） ----------

test('持久化：record 惰性落盘、内容完整（version/day/dayUsedTokens/tasks）', () => {
  const tmp = withTmp();
  try {
    const ck = harness();
    const m = new BudgetManager({ now: ck.now, persistPath: tmp.path });
    m.record('t1', usage(100, 20)); // 120
    assert.ok(existsSync(tmp.path), 'record 后文件存在（惰性落盘，无定时器）');
    const parsed = JSON.parse(readFileSync(tmp.path, 'utf8'));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.day, localDayKey(ck.time()));
    assert.equal(parsed.dayUsedTokens, 120);
    assert.deepEqual(parsed.tasks, { t1: 120 });
  } finally {
    tmp.cleanup();
  }
});

test('temp+rename 原子性：多次落盘后目录无 .tmp 残留、目标文件始终完整 JSON（不留半截文件）', () => {
  const tmp = withTmp();
  try {
    const ck = harness();
    const m = new BudgetManager({ now: ck.now, persistPath: tmp.path });
    for (let i = 1; i <= 5; i++) {
      m.record('t', usage(10, 0));
      // 每次落盘后立即核：目标可整读整析、无半截临时文件
      assert.deepEqual(JSON.parse(readFileSync(tmp.path, 'utf8')).tasks, { t: 10 * i });
      assert.deepEqual(readdirSync(join(tmp.path, '..')).filter((f) => f.endsWith('.tmp')), []);
    }
  } finally {
    tmp.cleanup();
  }
});

test('重启续账：同日重开台账延续（dayUsed 与 per-task 都续）', () => {
  const tmp = withTmp();
  try {
    const ck = harness();
    const m1 = new BudgetManager({ now: ck.now, persistPath: tmp.path });
    m1.record('t1', usage(100, 100));
    m1.record('t2', usage(50, 0));
    const m2 = new BudgetManager({ now: ck.now, persistPath: tmp.path }); // 模拟重启
    const snap = m2.snapshot();
    assert.equal(snap.persist.loads, 1);
    assert.equal(snap.day.usedTokens, 250);
    assert.deepEqual(snap.tasks.map((t) => [t.taskId, t.usedTokens]), [['t1', 200], ['t2', 50]]);
    // 续账后限额照算
    const m3 = new BudgetManager({ now: ck.now, persistPath: tmp.path, taskLimitTokens: 200 });
    assert.equal(m3.check('t1').allowed, false);
    assert.equal(m3.check('t1').reason, 'task-limit');
  } finally {
    tmp.cleanup();
  }
});

// ---------- 15/16 损坏防线 ----------

test('损坏文件 → 空账 + corrupt 计数、不 throw（JSON 坏 / 形状错两路）', () => {
  const tmp = withTmp();
  try {
    writeFileSync(tmp.path, '{not json', 'utf8');
    const m = new BudgetManager({ now: () => 1, persistPath: tmp.path });
    assert.equal(m.snapshot().day.usedTokens, 0);
    assert.equal(m.snapshot().persist.corrupt, 1);
    assert.equal(m.snapshot().persist.loads, 1);
    assert.equal(m.check('t').allowed, true);
    // 形状错（version 不符）同样 corrupt
    writeFileSync(tmp.path, JSON.stringify({ version: 2, day: '2000-01-01', dayUsedTokens: 5, tasks: {} }), 'utf8');
    const m2 = new BudgetManager({ now: () => 1, persistPath: tmp.path });
    assert.equal(m2.snapshot().persist.corrupt, 1);
    assert.equal(m2.snapshot().day.usedTokens, 0);
  } finally {
    tmp.cleanup();
  }
});

test('跨日旧账不回魂：文件日键 ≠ 今日 → 弃用（非 corrupt），空账起步', () => {
  const tmp = withTmp();
  try {
    const ck = harness();
    const yesterday = localDayKey(ck.time() - 24 * 3600e3);
    writeFileSync(tmp.path, JSON.stringify({ version: 1, day: yesterday, dayUsedTokens: 9999, tasks: { old: 9999 } }), 'utf8');
    const m = new BudgetManager({ now: ck.now, persistPath: tmp.path, dayLimitTokens: 10 });
    assert.equal(m.snapshot().day.usedTokens, 0, '昨天的账今天不续');
    assert.equal(m.snapshot().persist.corrupt, 0, '合法旧账不是损坏');
    assert.equal(m.check('t').allowed, true);
  } finally {
    tmp.cleanup();
  }
});

// ---------- 17/18 落盘失败与纯内存 ----------

test('落盘失败注入：record 不 throw、persist.errors 计数、内存台账先行照记', () => {
  const failIo = {
    existsSync: () => false,
    readFileSync: () => { throw new Error('nope'); },
    writeFileSync: () => { throw new Error('E_DISK_FULL'); },
    renameSync: () => { throw new Error('unreachable'); },
    mkdirSync: () => {},
  };
  const m = new BudgetManager({ now: () => 1, persistPath: 'X:\\fake\\budget.json', io: failIo });
  assert.doesNotThrow(() => m.record('t', usage(10, 10)));
  assert.equal(m.snapshot().day.usedTokens, 20); // 内存先行
  assert.equal(m.snapshot().persist.errors, 1);
  assert.equal(m.snapshot().persist.saves, 0);
});

test('无 persistPath 纯内存：persist.enabled=false、零落盘计数', () => {
  const m = new BudgetManager({ now: () => 1 });
  m.record('t', usage(1, 1));
  const p = m.snapshot().persist;
  assert.equal(p.enabled, false);
  assert.equal(p.loads, 0);
  assert.equal(p.saves, 0);
  assert.equal(p.errors, 0);
  assert.equal(p.corrupt, 0);
});

// ---------- 19/20/21 快照与惰性日切 ----------

test('snapshot 形状：weights/limits/state/tasks 视图（remaining 计算正确）', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 1000, taskLimitTokens: 100 });
  m.record('a', usage(60, 40)); // 100
  m.record('b', usage(10, 5));  // 15
  const snap = m.snapshot();
  assert.equal(snap.state, 'flag');
  assert.deepEqual(snap.limits, { dayLimitTokens: 1000, taskLimitTokens: 100 });
  assert.equal(snap.day.usedTokens, 115);
  assert.equal(snap.day.remainingTokens, 885);
  assert.equal(snap.tasks.length, 2);
  const a = snap.tasks.find((t) => t.taskId === 'a');
  assert.equal(a.remainingTokens, 0); // 100/100 用尽
  const b = snap.tasks.find((t) => t.taskId === 'b');
  assert.equal(b.remainingTokens, 85);
  assert.equal(snap.pausedReason, null);
  assert.equal(snap.pausedAt, null);
});

test('pause 态 record 照常记账（在途 usage 不断账），台账持续累计', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 10 });
  m.record('t', usage(20, 0));
  assert.equal(m.check('t').allowed, false);
  m.record('t', usage(30, 0)); // pause 态下在途请求回账
  assert.equal(m.snapshot().day.usedTokens, 50);
});

test('record 中的日切：清零后落新账（持久化文件翻到新日键）', () => {
  const tmp = withTmp();
  try {
    const before = new Date(); before.setHours(23, 59, 0, 0);
    const tBefore = before.getTime();
    const tAfter = tBefore + 2 * 60 * 1000;
    let t = tBefore;
    const m = new BudgetManager({ now: () => t, persistPath: tmp.path });
    m.record('old', usage(100, 0));
    t = tAfter; // 跨日
    m.record('new', usage(7, 0)); // 日切 → 清零 → 记新账 → 落盘
    const parsed = JSON.parse(readFileSync(tmp.path, 'utf8'));
    assert.equal(parsed.day, localDayKey(tAfter));
    assert.equal(parsed.dayUsedTokens, 7);
    assert.deepEqual(parsed.tasks, { new: 7 });
  } finally {
    tmp.cleanup();
  }
});
