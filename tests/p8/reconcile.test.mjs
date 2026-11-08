/**
 * reconcile.test.mjs — DeliveryLedger 交付台账单测（§29.4-4 逐条锁定）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §29.4-4 / §6.4 / 模块契约 src/governance/reconcile.ts 头注）：
 *   1  三事实 ndjson 行形状 { kind, id, t, upstream?, reason? }   契约
 *   2  字段名 id/t 对齐网关审计行（join 交叉验证前提）           §29.4-4
 *   3  重复 deliver/break 幂等（首次生效，不落重复行）           契约
 *   4  重复 commit 幂等吸收                                     契约
 *   5  无 commit 在案的 deliver/break：unattributed 计数        数据质量信号
 *   6  对账报告按 upstream 分组 + totals 合计                   §29.4-4 记账员
 *   7  loadExisting 读已有文件进内存视图                        契约
 *   8  崩溃残余标 stale（commit 无 deliver/break 结局）         §29.4-4「上游已计费」
 *   9  stale 后补真 deliver → 转 delivered（stale 清除）        语义引申
 *  10  坏行跳过（parseErrors 计数不拒启）                       契约
 *  11  append 失败不 throw、appendErrors 计数、内存先行         契约（先内存后落盘）
 *  12  读失败按损坏论处：空账起步不 throw                       防御性
 *  13  真实 tmpdir 集成：真 fs 落盘可解析、重开可续、嵌套目录自动建  集成双路
 *  14  双重 loadExisting 幂等（视图不漂移）                     契约
 *  15  纯内存模式（无 path）：全功能、零落盘                    契约
 *  16  文件不存在 loadExisting 安全 no-op                       防御性
 *
 * 运行：npm run build 后 `node --test "tests/p8/＊＊/＊.test.mjs"`（星号全角书写防块注释闭合，实跑可用半角）。内存 fake fs +
 * 真实 tmpdir 双路，注入时钟，零真实等待、零网络，完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliveryLedger, LEDGER_UNKNOWN_UPSTREAM } from '../../dist/governance/reconcile.js';

/** 注入时钟 harness。 */
function harness(start = 9_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

/**
 * 内存 fake fs：appendFileSync 捕获落盘行（lines），各钩子可注入失败。
 * 形状与 node:fs 的 Pick 面一致（existsSync/readFileSync/appendFileSync/mkdirSync）。
 */
function fakeFs() {
  const lines = [];
  const fail = { append: false, read: false };
  const io = {
    existsSync: () => fail.read ? true : lines.fileExists !== false,
    readFileSync: () => {
      if (fail.read) throw new Error('E_READ');
      const seed = lines.seed ?? [];
      return seed.join('\n') + (seed.length ? '\n' : '');
    },
    appendFileSync: (_p, data) => {
      if (fail.append) throw new Error('E_DISK_FULL');
      for (const l of String(data).split('\n')) if (l !== '') lines.push(l);
    },
    mkdirSync: () => {},
  };
  return { io, lines, fail, seed: (rows) => { lines.seed = rows; } };
}

/** 解析 fake 捕获的全部行为事实数组。 */
function factsOf(lines) {
  return lines.map((l) => JSON.parse(l));
}

// ---------- 1/2 三事实行形状 ----------

test('三事实行形状：kind/id/t（注入时钟打点）/upstream/reason；deliver 行不落 upstream 键', () => {
  const ck = harness();
  const f = fakeFs();
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: ck.now });
  ck.advance(5);
  led.commit('r1', 'up-a');
  ck.advance(5);
  led.deliver('r1');
  ck.advance(5);
  led.break('r2', 'PRIMITIVE_BROKEN');
  const facts = factsOf(f.lines);
  assert.equal(facts.length, 3);
  assert.deepEqual(facts[0], { kind: 'commit', id: 'r1', t: 9005, upstream: 'up-a' });
  assert.deepEqual(facts[1], { kind: 'deliver', id: 'r1', t: 9010 });
  assert.ok(!('upstream' in facts[1]), 'deliver 行不落 upstream 键（字段只在有时才落）');
  assert.deepEqual(facts[2], { kind: 'break', id: 'r2', t: 9015, reason: 'PRIMITIVE_BROKEN' });
  // id/t 字段名与网关审计行对齐（join 前提，§29.4-4）
  for (const x of facts) {
    assert.ok('id' in x && 't' in x && 'kind' in x);
  }
});

test('视图状态演进：commit 后 open、deliver 后归位', () => {
  const f = fakeFs();
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  led.commit('r1', 'up-a');
  let snap = led.snapshot();
  assert.equal(snap.open, 1);
  assert.equal(snap.stale, 0);
  led.deliver('r1');
  snap = led.snapshot();
  assert.equal(snap.open, 0);
  assert.equal(snap.tracked, 1);
});

// ---------- 3/4 幂等 ----------

test('重复 deliver/break 幂等：首次生效、不落重复行、duplicates 计数', () => {
  const f = fakeFs();
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  led.commit('r1', 'up-a');
  led.deliver('r1');
  led.deliver('r1'); // 重复交付
  led.break('r1', 'late'); // 终态后再 break 也幂等吸收
  assert.equal(f.lines.length, 2); // commit + deliver，无重复行
  assert.equal(led.snapshot().duplicates, 2);
  const rep = led.reconcileReport();
  assert.equal(rep.perUpstream['up-a'].delivered, 1);
  assert.equal(rep.perUpstream['up-a'].broken, 0);
  // break 首发生效后再 deliver 同理
  led.commit('r2', 'up-a');
  led.break('r2', 'PRIMITIVE_BROKEN');
  led.deliver('r2');
  assert.equal(f.lines.length, 4);
  assert.equal(led.reconcileReport().perUpstream['up-a'].broken, 1);
  assert.equal(led.reconcileReport().perUpstream['up-a'].delivered, 1);
});

test('重复 commit 幂等：不落重复行、视图不双计', () => {
  const f = fakeFs();
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  led.commit('r1', 'up-a');
  led.commit('r1', 'up-a');
  led.commit('r1', 'up-b'); // 同 id 异 upstream 也幂等吸收（id 是唯一主键）
  assert.equal(f.lines.length, 1);
  assert.equal(led.snapshot().duplicates, 2);
  const rep = led.reconcileReport();
  assert.equal(rep.perUpstream['up-a'].committed, 1);
  assert.equal(rep.perUpstream['up-b'], undefined);
});

// ---------- 5 无主事实 ----------

test('无 commit 在案的 deliver/break：事实照落、unattributed 计数、不入 perUpstream', () => {
  const f = fakeFs();
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  led.deliver('ghost-1');
  led.break('ghost-2', 'left-broken');
  assert.equal(f.lines.length, 2, '事实流水照落（log 是事实，join 可解释）');
  const snap = led.snapshot();
  assert.equal(snap.unattributed, 2);
  assert.equal(snap.tracked, 0);
  const rep = led.reconcileReport();
  assert.deepEqual(rep.perUpstream, {});
  assert.equal(rep.totals.committed, 0);
});

// ---------- 6 对账报告分组 ----------

test('对账报告：按 upstream 分组互斥子集 + totals（open/delivered/broken 各归其位）', () => {
  const f = fakeFs();
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  led.commit('a1', 'up-a');
  led.commit('a2', 'up-a');
  led.commit('a3', 'up-a');
  led.commit('b1', 'up-b');
  led.deliver('a1');
  led.break('a2', 'PRIMITIVE_BROKEN');
  // a3 / b1 在途
  const rep = led.reconcileReport();
  assert.deepEqual(rep.perUpstream['up-a'], { committed: 3, delivered: 1, broken: 1, stale: 0 });
  assert.deepEqual(rep.perUpstream['up-b'], { committed: 1, delivered: 0, broken: 0, stale: 0 });
  assert.deepEqual(rep.totals, { committed: 4, delivered: 1, broken: 1, stale: 0, open: 2 });
});

// ---------- 7/8/9 loadExisting 与 stale ----------

test('loadExisting：读已有文件进内存视图，报告与逐事实重放一致', () => {
  const f = fakeFs();
  f.seed([
    JSON.stringify({ kind: 'commit', id: 'r1', t: 1, upstream: 'up-a' }),
    JSON.stringify({ kind: 'deliver', id: 'r1', t: 2 }),
    JSON.stringify({ kind: 'commit', id: 'r2', t: 3, upstream: 'up-a' }),
    JSON.stringify({ kind: 'break', id: 'r2', t: 4, reason: 'left-broken' }),
  ]);
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 9 });
  led.loadExisting();
  const rep = led.reconcileReport();
  assert.deepEqual(rep.perUpstream['up-a'], { committed: 2, delivered: 1, broken: 1, stale: 0 });
  assert.equal(led.snapshot().loadedFacts, 4);
  assert.equal(led.snapshot().stale, 0);
});

test('崩溃残余标 stale：commit 无结局 → report.stale 与 snapshot.stale 双可见（§29.4-4）', () => {
  const f = fakeFs();
  f.seed([
    JSON.stringify({ kind: 'commit', id: 'ok1', t: 1, upstream: 'up-a' }),
    JSON.stringify({ kind: 'deliver', id: 'ok1', t: 2 }),
    JSON.stringify({ kind: 'commit', id: 'lost1', t: 3, upstream: 'up-a' }),
    JSON.stringify({ kind: 'commit', id: 'lost2', t: 4, upstream: 'up-b' }),
  ]);
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 9 });
  led.loadExisting();
  const rep = led.reconcileReport();
  assert.deepEqual(rep.perUpstream['up-a'], { committed: 2, delivered: 1, broken: 0, stale: 1 });
  assert.deepEqual(rep.perUpstream['up-b'], { committed: 1, delivered: 0, broken: 0, stale: 1 });
  assert.deepEqual(rep.totals, { committed: 3, delivered: 1, broken: 0, stale: 2, open: 0 });
  assert.equal(led.snapshot().stale, 2);
});

test('stale 后补真 deliver → 转 delivered（stale 清除），break 同理', () => {
  const f = fakeFs();
  f.seed([JSON.stringify({ kind: 'commit', id: 'lost', t: 1, upstream: 'up-a' })]);
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 9 });
  led.loadExisting();
  assert.equal(led.snapshot().stale, 1);
  led.deliver('lost'); // 迟到的真交付
  const rep = led.reconcileReport();
  assert.equal(rep.perUpstream['up-a'].delivered, 1);
  assert.equal(rep.perUpstream['up-a'].stale, 0);
  assert.equal(led.snapshot().stale, 0);
});

test('坏行跳过计数不拒启：非 JSON 行 + 形状非法行都归 parseErrors', () => {
  const f = fakeFs();
  f.seed([
    '{broken json',
    JSON.stringify({ kind: 'wat', id: 'x', t: 1 }),           // kind 非法
    JSON.stringify({ kind: 'commit', id: '', t: 1 }),          // 空 id
    JSON.stringify({ kind: 'commit', id: 'ok', t: 'no' }),     // t 非法
    JSON.stringify({ kind: 'commit', id: 'good', t: 7, upstream: 'up-a' }),
  ]);
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  led.loadExisting();
  assert.equal(led.snapshot().parseErrors, 4);
  assert.equal(led.snapshot().loadedFacts, 1);
  assert.equal(led.snapshot().stale, 1); // good 无结局 → 崩溃残余
});

// ---------- 11/12 失败隔离 ----------

test('append 失败不 throw：appendErrors 计数、内存视图先行照记（先内存后落盘）', () => {
  const f = fakeFs();
  f.fail.append = true;
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  assert.doesNotThrow(() => led.commit('r1', 'up-a'));
  assert.doesNotThrow(() => led.deliver('r1'));
  const rep = led.reconcileReport();
  assert.equal(rep.perUpstream['up-a'].delivered, 1, '内存视图先行，落盘失败不影响记账');
  const snap = led.snapshot();
  assert.equal(snap.appendErrors, 2);
  assert.equal(snap.writes, 0);
  assert.equal(snap.tracked, 1);
});

test('读失败按损坏论处：空账起步不 throw、parseErrors 计数', () => {
  const f = fakeFs();
  f.fail.read = true;
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  assert.doesNotThrow(() => led.loadExisting());
  assert.equal(led.snapshot().parseErrors, 1);
  assert.equal(led.snapshot().tracked, 0);
});

// ---------- 13 真实 tmpdir 集成 ----------

test('真实 tmpdir 集成：真 fs 落盘逐行可解析、嵌套目录自动建、重开 loadExisting 续账', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-ledger-'));
  const path = join(dir, 'nested', 'delivery.ndjson'); // 目录不存在 → mkdirSync recursive 建
  try {
    const ck = harness();
    const led1 = new DeliveryLedger({ path, clock: ck.now });
    led1.commit('r1', 'up-real');
    led1.deliver('r1');
    led1.commit('r2', 'up-real'); // 无结局 → 重开后应标 stale
    assert.ok(existsSync(path), '嵌套目录自动创建并落盘');
    const rows = readFileSync(path, 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(rows.length, 3);
    const parsed = rows.map((l) => JSON.parse(l));
    assert.deepEqual(parsed.map((x) => x.kind), ['commit', 'deliver', 'commit']);
    assert.equal(parsed[0].id, 'r1');
    assert.equal(parsed[0].t, 9000);
    // 重开（模拟网关重启）：旧账进视图 + 崩溃残余标 stale
    const led2 = new DeliveryLedger({ path, clock: () => 9_999 });
    led2.loadExisting();
    const rep = led2.reconcileReport();
    assert.deepEqual(rep.perUpstream['up-real'], { committed: 2, delivered: 1, broken: 0, stale: 1 });
    led2.deliver('r2'); // 重启后迟到的交付（事实追加：stale → delivered 落一行 deliver）
    assert.equal(led2.reconcileReport().perUpstream['up-real'].stale, 0);
    // 追加续写不覆盖旧账：原 3 行 + deliver r2 + commit r3 = 5 行
    led2.commit('r3', 'up-real');
    const rows2 = readFileSync(path, 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(rows2.length, 5);
    assert.equal(JSON.parse(rows2[3]).kind, 'deliver');
    assert.equal(JSON.parse(rows2[4]).id, 'r3');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 14/15/16 ----------

test('双重 loadExisting 幂等：视图不漂移、报告逐位一致', () => {
  const f = fakeFs();
  f.seed([
    JSON.stringify({ kind: 'commit', id: 'r1', t: 1, upstream: 'up-a' }),
    JSON.stringify({ kind: 'commit', id: 'r2', t: 2, upstream: 'up-a' }),
    JSON.stringify({ kind: 'deliver', id: 'r2', t: 3 }),
  ]);
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  led.loadExisting();
  const rep1 = led.reconcileReport();
  led.loadExisting(); // 再来一次
  assert.deepEqual(led.reconcileReport(), rep1);
  assert.deepEqual(rep1.perUpstream['up-a'], { committed: 2, delivered: 1, broken: 0, stale: 1 });
});

test('纯内存模式（无 path）：全功能记账、零落盘、loadExisting 安全 no-op', () => {
  const led = new DeliveryLedger({ clock: () => 1 });
  led.commit('r1', 'up-a');
  led.deliver('r1');
  led.loadExisting(); // 无 path → no-op
  const rep = led.reconcileReport();
  assert.deepEqual(rep.perUpstream['up-a'], { committed: 1, delivered: 1, broken: 0, stale: 0 });
  const snap = led.snapshot();
  assert.equal(snap.path, null);
  assert.equal(snap.writes, 0);
});

test('文件不存在 loadExisting 安全 no-op；空 upstream commit 归无主桶', () => {
  const f = fakeFs();
  f.lines.fileExists = false;
  const led = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 1 });
  assert.doesNotThrow(() => led.loadExisting());
  assert.equal(led.snapshot().loadedFacts, 0);
  // 空 upstream 防御：归 LEDGER_UNKNOWN_UPSTREAM 桶（计数不丢）
  led.commit('r9', '');
  const rep = led.reconcileReport();
  assert.equal(rep.perUpstream[LEDGER_UNKNOWN_UPSTREAM].committed, 1);
});

test('真 fs 与注入 io 混用一致性：同一份文件，fake 读视图与真 fs 读视图逐位一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-ledger-'));
  const path = join(dir, 'd.ndjson');
  try {
    const led1 = new DeliveryLedger({ path, clock: () => 5 });
    led1.commit('x1', 'up-x');
    led1.break('x1', 'PRIMITIVE_BROKEN');
    led1.commit('x2', 'up-x');
    // fake io 从真文件取数
    const seed = readFileSync(path, 'utf8').split('\n').filter((l) => l !== '');
    const f = fakeFs();
    f.seed(seed);
    const led2 = new DeliveryLedger({ path: 'fake.ndjson', fs: f.io, clock: () => 5 });
    led2.loadExisting();
    const led3 = new DeliveryLedger({ path, clock: () => 5 });
    led3.loadExisting();
    assert.deepEqual(led2.reconcileReport(), led3.reconcileReport());
    assert.deepEqual(led3.reconcileReport().perUpstream['up-x'], { committed: 2, delivered: 0, broken: 1, stale: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- C. AG-26 支撑 + P3-6 有界面（全量审计 2026-11-07 第二波） ----------

test('C-AG26 persistKinds 过滤：补账实例只落 break，commit/deliver 只进视图不落盘', () => {
  const ck = harness();
  const { io, lines } = fakeFs();
  const led = new DeliveryLedger({ path: '/x/delivery.ndjson', fs: io, clock: ck.now, persistKinds: ['break'] });
  led.commit('r1', 'u1');
  led.deliver('r1');
  led.break('r2', 'timeout-kill'); // 无 commit 在案 → unattributed 落盘
  const rows = lines.map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.kind), ['break'], '只有 break 落盘（壳层主实例落 commit/deliver，同文件聚合不重复）');
  assert.equal(rows[0].reason, 'timeout-kill');
  assert.equal(led.snapshot().factsAppended, 3, '视图/计数面照常（落盘过滤不影响记账）');
});

test('C-P3-6 视图上界：满 8192 驱逐最旧终态（delivered），open/stale 全保留', () => {
  const ck = harness();
  const led = new DeliveryLedger({ clock: ck.now }); // 纯内存
  // 8300 次 commit，前 8000 条 deliver（终态）→ 驱逐只动 delivered，open 300 全保
  for (let i = 0; i < 8300; i++) {
    led.commit(`r${i}`, 'u1');
    if (i < 8000) led.deliver(`r${i}`);
  }
  const snap = led.snapshot();
  assert.equal(snap.tracked, 8192, '视图封顶（无界增长回归）');
  assert.equal(snap.open, 300, '在途条目全保留（open 不逐）');
  // 最旧的 delivered（r0）已被逐——对账报告不再含它，但 r7999 仍在
  const report = led.reconcileReport();
  assert.equal(report.totals.committed, 8192);
  assert.equal(report.totals.open, 300);
});

test('C-P3-6 ndjson 单代轮转：超 rotateBytes 后 rename <path>.1，append 继续', async () => {
  const { mkdtempSync, rmSync, existsSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'agentos-ledger-rot-'));
  try {
    const path = join(dir, 'delivery.ndjson');
    const ck = harness();
    // rotateBytes=300：几条 commit 即超限（每行 ~60B）
    const led = new DeliveryLedger({ path, clock: ck.now, rotateBytes: 300 });
    for (let i = 0; i < 12; i++) led.commit(`rotate-${i}`, 'u1');
    assert.ok(existsSync(`${path}.1`), '超限后旧文件轮转为 .1（P3 前：单文件无界膨胀）');
    assert.ok(existsSync(path), '主文件继续追加');
    const rotated = readFileSync(`${path}.1`, 'utf8').trim().split('\n');
    assert.ok(rotated.length > 0 && JSON.parse(rotated[0]).kind === 'commit', '轮转代内容可解析');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C-P3-6 rotateBytes=null 关闭轮转；注入 fake 无 renameSync 时轮转静默跳过', () => {
  const ck = harness();
  const { io, lines } = fakeFs(); // fake fs 无 statSync/renameSync → 轮转跳过不炸
  const led = new DeliveryLedger({ path: '/x/delivery.ndjson', fs: io, clock: ck.now, rotateBytes: null });
  for (let i = 0; i < 500; i++) led.commit(`r${i}`, 'u1');
  assert.equal(led.snapshot().appendErrors, 0, '关闭轮转：零错误');
  assert.equal(lines.length, 500);
});

// ---------- P3-17 跨 boot 重放（全量审计最后一条收尾，2026-11-08） ----------

test('P3-17 跨 boot 重放：无主事实 loadExisting 不再累计 unattributed（活路径语义不变）', () => {
  // boot 1（事发）：活路径无主 deliver/break → 计数 + 落盘（既有语义不变）
  const f1 = fakeFs();
  const led1 = new DeliveryLedger({ path: 'fake.ndjson', fs: f1.io, clock: () => 1 });
  led1.deliver('ghost-1');
  led1.break('ghost-2', 'left-broken');
  assert.equal(led1.snapshot().unattributed, 2, '事发 boot 活路径计数语义不变');
  const file = f1.lines.slice(); // 重启后磁盘上的事实流水

  // boot 2：同一份文件 loadExisting 重放——旧实现每次 boot 重复 +2（persistKinds
  // 补账实例只有 break 事实时无主率 100%，膨胀随重启次数线性）
  const f2 = fakeFs();
  f2.seed(file);
  const led2 = new DeliveryLedger({ path: 'fake.ndjson', fs: f2.io, clock: () => 2 });
  led2.loadExisting();
  assert.equal(led2.snapshot().unattributed, 0, 'P3-17：重放不计数（旧实现此处为 2）');

  // boot 3：再来一次（长驻多重启形态）——恒 0，信号不随 boot 数失真
  const f3 = fakeFs();
  f3.seed(file);
  const led3 = new DeliveryLedger({ path: 'fake.ndjson', fs: f3.io, clock: () => 3 });
  led3.loadExisting();
  assert.equal(led3.snapshot().unattributed, 0, '跨 boot 恒定');

  // 单 boot 内活路径计数语义不变：重放后新到的无主事实照计恰一次
  led2.deliver('ghost-3');
  assert.equal(led2.snapshot().unattributed, 1, '重放 0 + 活到账 1');
  // 注：无主事实不入视图（无从幂等）——同一 ghost id 的重复活投递每次照计，
  // 属既有「按事实计」语义，不在本条收口范围。
});
