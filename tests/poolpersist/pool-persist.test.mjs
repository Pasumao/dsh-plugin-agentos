/**
 * pool-persist.test.mjs — 多池各自持久化：路径解析纯函数 + PoolManager perPool 形态集成
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §14 pools.<id>.persistPath / §5.8.3 持久化注记）：
 *   A1  单池缺省 pool.json                     §14「缺省首池 pool.json」
 *   A2  多池缺省 pool.<id>.json（防互踩）      §14「多池缺省 pool.<id>.json 防互踩」
 *   A3  显式 string 优先（join(logDir, name)） §14「文件名（相对 logDir）」
 *   A4  显式 null = 该池不持久化               §14「null = 不持久化」
 *   A5  logDir undefined → 全部 null           §14 无落盘目录 = 整体不持久化
 *   A6  空串 persistPath 视同未给 → 走缺省     §14 缺省规则的健壮性口径
 *   A7  混合声明逐条独立解析                   §14 每池独立 persistPath
 *   B1  双池各写各文件互不串 + 未脏池字节不动  §14 perPool 隔离；脏检落盘
 *   B2  debounce 合并一次落盘两池              §5.8.3 debounce 500ms（测试用短窗）
 *   B3  损坏 A 文件 → 只丢 A，B 绑定存活       §14「损坏只丢该池」+ §5.8.3 不拒启
 *   B4  版本不符同理只丢该池                   §14「版本不符只丢该池」
 *   B5  文件缺失 = 空表不告警；读失败告警带池 id §5.8.3 首启 ENOENT 静默
 *   B6  写失败仅 onWarn 不 throw，他池不连坐   §5.8.3「写失败仅告警钩子」
 *   B7  行 pool 字段与本文件归属池不符 → 丢弃  §14 防互踩错挂
 *   B8  perPool 优先于 path；未知池键告警丢弃  PoolPersistOptions 形态 ③ 语义
 *   B9  legacy 两形态字节回归（{path} / {path, poolId}） 现有行为一字不改
 *
 * 运行：npm run build && node --test "tests/poolpersist/*.test.mjs"
 * 真实 fs 用例用 os.tmpdir() 一次性目录，用后递归清理；memIo 用例不碰磁盘。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolvePoolPersistPaths } from '../../dist/upstream/pool-persist.js';
import { PoolManager } from '../../dist/upstream/pool.js';

const NOW = 1_700_000_000_000;
const nowConst = () => NOW;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** 一次性临时目录（用后 rmSync 递归清理）。 */
function tmpDir() {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-poolpersist-'));
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 单成员池构造简写：双池 lit(c1)/big(g1)，路由恒确定（单成员无随机参与）。 */
function dualPoolManager(persist, onWarn) {
  const m = new PoolManager({
    pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1'] }],
    persist,
    now: nowConst,
    ...(onWarn !== undefined ? { onWarn } : {}),
  });
  m.updateMembers([
    { id: 'c1', class: 'little', semCurrent: 2, busy: 0, queueLen: 0, breakerOpen: false, inRegistry: true },
    { id: 'g1', class: 'big', semCurrent: 2, busy: 0, queueLen: 0, breakerOpen: false, inRegistry: true },
  ]);
  return m;
}

/** 内存 io 注入（不碰真实文件系统）。 */
function memIo() {
  const store = new Map();
  return {
    store,
    io: {
      async readFile(p) {
        if (!store.has(p)) {
          const e = new Error(`ENOENT: ${p}`);
          e.code = 'ENOENT';
          throw e;
        }
        return store.get(p);
      },
      async writeFile(p, d) {
        store.set(p, d);
      },
    },
  };
}

// ---------- A. 路径解析纯函数（§14 pools.<id>.persistPath） ----------

test('A1 单池缺省：pool.json（注记定版名）', () => {
  const r = resolvePoolPersistPaths([{ poolId: 'sim' }], '/logs');
  assert.deepEqual(r, [{ poolId: 'sim', path: join('/logs', 'pool.json') }]);
});

test('A2 多池缺省：pool.<id>.json 防互踩', () => {
  const r = resolvePoolPersistPaths([{ poolId: 'lit' }, { poolId: 'big' }], '/logs');
  assert.deepEqual(r, [
    { poolId: 'lit', path: join('/logs', 'pool.lit.json') },
    { poolId: 'big', path: join('/logs', 'pool.big.json') },
  ]);
});

test('A3 显式 string 优先：join(logDir, persistPath)', () => {
  const r = resolvePoolPersistPaths([{ poolId: 'sim', persistPath: 'custom/bindings.json' }], '/logs');
  assert.deepEqual(r, [{ poolId: 'sim', path: join('/logs', 'custom/bindings.json') }]);
});

test('A4 显式 null = 该池不持久化（多池语境同样生效）', () => {
  const r = resolvePoolPersistPaths([{ poolId: 'lit', persistPath: null }, { poolId: 'big' }], '/logs');
  assert.equal(r[0].path, null);
  assert.equal(r[1].path, join('/logs', 'pool.big.json'));
});

test('A5 logDir undefined → 全部 null（显式 string 也不例外）', () => {
  const r = resolvePoolPersistPaths(
    [{ poolId: 'lit', persistPath: 'x.json' }, { poolId: 'big', persistPath: null }, { poolId: 'sim' }],
    undefined,
  );
  assert.deepEqual(r, [
    { poolId: 'lit', path: null },
    { poolId: 'big', path: null },
    { poolId: 'sim', path: null },
  ]);
});

test('A6 空串 persistPath 视同未给 → 走缺省命名', () => {
  const r = resolvePoolPersistPaths([{ poolId: 'sim', persistPath: '' }], '/logs');
  assert.deepEqual(r, [{ poolId: 'sim', path: join('/logs', 'pool.json') }]);
});

test('A7 混合声明逐条独立解析：显式 / null / 缺省各按各的规则', () => {
  const r = resolvePoolPersistPaths(
    [{ poolId: 'a', persistPath: 'a.json' }, { poolId: 'b', persistPath: null }, { poolId: 'c' }],
    '/logs',
  );
  assert.deepEqual(r, [
    { poolId: 'a', path: join('/logs', 'a.json') },
    { poolId: 'b', path: null },
    { poolId: 'c', path: join('/logs', 'pool.c.json') }, // 多池语境缺省带 id
  ]);
  assert.equal(r.length, 3);
});

test('A8 纯函数纪律：不改入参、poolId verbatim 透传', () => {
  const entries = [{ poolId: 'Sim', persistPath: 'p.json' }];
  const snapshot = JSON.stringify(entries);
  const r = resolvePoolPersistPaths(entries, '/logs');
  assert.equal(JSON.stringify(entries), snapshot); // 入参未被改动
  assert.equal(r[0].poolId, 'Sim'); // verbatim（大小写归一是 PoolManager 的职责）
});

// ---------- B. perPool 集成（真实 fs / §14 形态 ③） ----------

test('B1 双池各写各文件互不串；未脏池文件字节不动（按池脏检）', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const pathLit = join(dir, 'pool.lit.json');
    const pathBig = join(dir, 'pool.big.json');
    const warns = [];
    const m = dualPoolManager({ perPool: { lit: pathLit, big: pathBig }, debounceMs: 20 }, (w) => warns.push(w));
    // 无绑定变更：debounce 到期也不产生任何文件（无脏池不写）
    await sleep(35);
    assert.equal(existsSync(pathLit), false);
    assert.equal(existsSync(pathBig), false);
    // lit 池绑定 → 只应落 lit 文件
    const rLit = m.resolvePoolForRequest({}, [{ role: 'user', content: 'lit-msg' }], 'lit');
    assert.equal(rLit.memberId, 'c1');
    await m.flush();
    const parsedLit = JSON.parse(readFileSync(pathLit, 'utf8'));
    assert.equal(parsedLit.version, 1);
    assert.equal(parsedLit.bindings.length, 1);
    assert.deepEqual(Object.keys(parsedLit.bindings[0]), ['k', 'member', 't']); // 注记定版逐字段（无 pool 字段）
    assert.equal(parsedLit.bindings[0].member, 'c1');
    assert.equal(parsedLit.bindings[0].k, rLit.bindingKey);
    const parsedBig = JSON.parse(readFileSync(pathBig, 'utf8')); // 首次 flush 两池文件都落地
    assert.deepEqual(parsedBig, { version: 1, bindings: [] });
    // big 池再绑定 → big 文件更新，lit 文件字节不动（未脏不写）
    const litBytesBefore = readFileSync(pathLit);
    const rBig = m.resolvePoolForRequest({}, [{ role: 'user', content: 'big-msg' }], 'big');
    assert.equal(rBig.memberId, 'g1');
    await m.flush();
    const parsedBig2 = JSON.parse(readFileSync(pathBig, 'utf8'));
    assert.equal(parsedBig2.bindings.length, 1);
    assert.equal(parsedBig2.bindings[0].member, 'g1');
    assert.deepEqual(readFileSync(pathLit), litBytesBefore); // lit 未脏 → 字节级不变
    assert.equal(warns.length, 0); // 全程零告警
    assert.equal(m.affinityView().pools.lit.bindings, 1); // 各自绑定表互不串
    assert.equal(m.affinityView().pools.big.bindings, 1);
    await m.dispose();
  } finally {
    cleanup();
  }
});

test('B2 debounce 合并：两池先后变更，一个定时器到期后两文件各自正确', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const pathLit = join(dir, 'pool.lit.json');
    const pathBig = join(dir, 'pool.big.json');
    const m = dualPoolManager({ perPool: { lit: pathLit, big: pathBig }, debounceMs: 25 });
    m.resolvePoolForRequest({}, [{ role: 'user', content: 'm1' }], 'lit');
    m.resolvePoolForRequest({}, [{ role: 'user', content: 'm2' }], 'big');
    await sleep(5);
    assert.equal(existsSync(pathLit), false); // debounce 窗口内未落盘
    assert.equal(existsSync(pathBig), false);
    // 单次定时器到期 → 两池一次落盘。落盘时刻 = 定时器调度（并行负载下会迟于
    // 固定 sleep 窗，ENOENT 实锤过）——轮询等待到两文件在场（同 TEST-1 audit-wait 口径）。
    const deadline = Date.now() + 3000;
    while ((!existsSync(pathLit) || !existsSync(pathBig)) && Date.now() < deadline) {
      await sleep(10);
    }
    const lit = JSON.parse(readFileSync(pathLit, 'utf8'));
    const big = JSON.parse(readFileSync(pathBig, 'utf8'));
    assert.equal(lit.bindings.length, 1);
    assert.equal(lit.bindings[0].member, 'c1');
    assert.equal(lit.bindings[0].t, NOW);
    assert.equal(big.bindings.length, 1);
    assert.equal(big.bindings[0].member, 'g1');
    await m.dispose();
  } finally {
    cleanup();
  }
});

test('B3 损坏 A 文件（垃圾字节）→ 重启后只丢 A，B 绑定存活；A 路由照常（不拒启）', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const pathLit = join(dir, 'pool.lit.json');
    const pathBig = join(dir, 'pool.big.json');
    const m1 = dualPoolManager({ perPool: { lit: pathLit, big: pathBig } });
    m1.resolvePoolForRequest({}, [{ role: 'user', content: 'keep-big' }], 'big');
    await m1.flush();
    await m1.dispose();
    writeFileSync(pathLit, '\x00\x01garbage{not-json'); // 模拟磁盘损坏
    const warns = [];
    const m2 = dualPoolManager({ perPool: { lit: pathLit, big: pathBig } }, (w) => warns.push(w));
    await m2.load(); // 绝不抛错（§5.8.3）
    assert.ok(warns.some((w) => w.includes('pool[lit]') && w.includes('corrupt'))); // 告警带池 id
    const view = m2.affinityView();
    assert.equal(view.pools.lit.bindings, 0); // 只丢 A
    assert.equal(view.pools.big.bindings, 1); // B 绑定存活
    assert.equal(view.pools.big.members.g1.bound, 1);
    // A 空表启动后路由照常
    const r = m2.resolvePoolForRequest({}, [{ role: 'user', content: 'fresh' }], 'lit');
    assert.equal(r.memberId, 'c1');
    await m2.dispose();
  } finally {
    cleanup();
  }
});

test('B4 版本号不符同理：只丢该池，他池绑定存活', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const pathLit = join(dir, 'pool.lit.json');
    const pathBig = join(dir, 'pool.big.json');
    const m1 = dualPoolManager({ perPool: { lit: pathLit, big: pathBig } });
    m1.resolvePoolForRequest({}, [{ role: 'user', content: 'keep-lit' }], 'lit');
    await m1.flush();
    await m1.dispose();
    writeFileSync(pathBig, JSON.stringify({ version: 99, bindings: [{ k: 'pfx:aaaaaaaaaaaaaaaa', member: 'g1', t: 1 }] }));
    const warns = [];
    const m2 = dualPoolManager({ perPool: { lit: pathLit, big: pathBig } }, (w) => warns.push(w));
    await m2.load();
    assert.ok(warns.some((w) => w.includes('pool[big]') && w.includes('version or shape')));
    const view = m2.affinityView();
    assert.equal(view.pools.lit.bindings, 1); // lit 不受 big 文件版本不符影响
    assert.equal(view.pools.big.bindings, 0);
    await m2.dispose();
  } finally {
    cleanup();
  }
});

test('B5 文件缺失 = 该池空表且不告警（ENOENT 静默）；读失败告警带池 id', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const pathLit = join(dir, 'pool.lit.json');
    const pathBig = join(dir, 'pool.big.json');
    const m1 = dualPoolManager({ perPool: { lit: pathLit, big: pathBig } });
    m1.resolvePoolForRequest({}, [{ role: 'user', content: 'lit-only' }], 'lit');
    await m1.flush();
    await m1.dispose();
    rmSync(pathBig); // big 文件缺失 = 首启形态
    const warns = [];
    const m2 = dualPoolManager({ perPool: { lit: pathLit, big: pathBig } }, (w) => warns.push(w));
    await m2.load();
    assert.equal(warns.length, 0); // 缺失静默 + lit 文件干净 → 零告警
    const view = m2.affinityView();
    assert.equal(view.pools.lit.bindings, 1);
    assert.equal(view.pools.big.bindings, 0);
    await m2.dispose();
    // 读失败（路径是目录）→ 告警带池 id，空表启动，不 throw
    rmSync(pathBig);
    mkdirSync(pathBig); // big 的持久化路径现在是目录
    const warns2 = [];
    const m3 = dualPoolManager({ perPool: { lit: pathLit, big: pathBig } }, (w) => warns2.push(w));
    await m3.load();
    assert.ok(warns2.some((w) => w.includes('pool[big]') && w.includes('persist read failed')));
    assert.equal(m3.affinityView().pools.big.bindings, 0);
    assert.equal(m3.affinityView().pools.lit.bindings, 1); // 他池不受影响
    await m3.dispose();
  } finally {
    cleanup();
  }
});

test('B6 写失败（路径非法）仅 onWarn 不 throw：该池内存绑定保留，他池照常落盘', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const pathBig = join(dir, 'pool.big.json');
    const pathLitBroken = join(dir, 'no-such-subdir', 'pool.lit.json'); // 目录不存在 → ENOENT
    const warns = [];
    const m = dualPoolManager({ perPool: { lit: pathLitBroken, big: pathBig } }, (w) => warns.push(w));
    m.resolvePoolForRequest({}, [{ role: 'user', content: 'l' }], 'lit');
    m.resolvePoolForRequest({}, [{ role: 'user', content: 'b' }], 'big');
    await m.flush(); // 不抛
    assert.ok(warns.some((w) => w.includes('pool[lit]') && w.includes('persist write failed')));
    const big = JSON.parse(readFileSync(pathBig, 'utf8')); // 他池不连坐
    assert.equal(big.bindings.length, 1);
    assert.equal(big.bindings[0].member, 'g1');
    assert.equal(m.affinityView().pools.lit.bindings, 1); // 内存绑定仍在
    await m.dispose(); // 再冲刷仍不抛（失败池继续告警，成功池幂等）
  } finally {
    cleanup();
  }
});

test('B7 行 pool 字段与本文件归属池不符 → 按未知行丢弃（防互踩错挂）', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const pathLit = join(dir, 'pool.lit.json');
    const pathBig = join(dir, 'pool.big.json');
    writeFileSync(pathLit, JSON.stringify({
      version: 1,
      bindings: [
        { k: 'pfx:1111111111111111', member: 'c1', t: 5 },          // lit 合法行（无 pool 字段）
        { k: 'pfx:2222222222222222', member: 'g1', t: 6, pool: 'big' }, // 他池行误入 → 丢弃
        { k: 'pfx:3333333333333333', member: 'ghost', t: 7 },       // 未知成员 → 丢弃
      ],
    }));
    writeFileSync(pathBig, JSON.stringify({ version: 1, bindings: [{ k: 'pfx:4444444444444444', member: 'g1', t: 8 }] }));
    const warns = [];
    const m = dualPoolManager({ perPool: { lit: pathLit, big: pathBig } }, (w) => warns.push(w));
    await m.load();
    assert.ok(warns.some((w) => w.includes('pool[lit]') && w.includes('unknown-member') && w.includes('2 unknown-member')));
    const view = m.affinityView();
    assert.equal(view.pools.lit.bindings, 1); // 只收本文件归属池的合法行
    assert.equal(view.pools.lit.members.c1.bound, 1);
    assert.equal(view.pools.big.bindings, 1); // big 文件不受污染影响
    await m.dispose();
  } finally {
    cleanup();
  }
});

test('B8 perPool 优先于 path（同给时）；未知池键告警一次并丢弃', async () => {
  const { store, io } = memIo();
  const warns = [];
  const m = dualPoolManager(
    { path: 'mem://legacy.json', perPool: { lit: 'mem://lit.json', ghost: 'mem://ghost.json' }, io },
    (w) => warns.push(w),
  );
  assert.ok(warns.some((w) => w.includes('unknown pool id "ghost"'))); // 构造期告警一次
  m.resolvePoolForRequest({}, [{ role: 'user', content: 'x' }], 'lit');
  await m.flush();
  assert.equal(store.has('mem://lit.json'), true); // perPool 文件落地
  assert.equal(store.has('mem://legacy.json'), false); // path 形态被 perPool 优先级压制
  assert.equal(store.has('mem://ghost.json'), false); // 未知池键不落盘
  await m.dispose();
});

test('B9 legacy 两形态字节回归：{path} 无 pool 字段、{path, poolId} 行内追加 pool（一字不改）', async () => {
  const { store, io } = memIo();
  // 形态 ①：单池管理器 + {path}
  const m1 = new PoolManager({
    pools: [{ id: 'sim', members: ['a'] }],
    persist: { path: 'mem://single.json', io },
    now: nowConst,
  });
  m1.updateMembers([{ id: 'a', class: 'little', semCurrent: 2, busy: 0, queueLen: 0, breakerOpen: false, inRegistry: true }]);
  m1.resolvePoolForRequest({}, [{ role: 'user', content: 's' }]);
  await m1.flush();
  const single = JSON.parse(store.get('mem://single.json'));
  assert.deepEqual(Object.keys(single.bindings[0]), ['k', 'member', 't']); // 注记定版逐字段
  // 形态 ②：多池管理器 + {path, poolId}
  const m2 = dualPoolManager({ path: 'mem://shared.json', poolId: 'lit', io });
  m2.resolvePoolForRequest({}, [{ role: 'user', content: 'd' }], 'lit');
  await m2.flush();
  const shared = JSON.parse(store.get('mem://shared.json'));
  assert.deepEqual(Object.keys(shared.bindings[0]), ['k', 'member', 't', 'pool']); // 防互踩 pool 字段仍在
  assert.equal(shared.bindings[0].pool, 'lit');
  await m1.dispose();
  await m2.dispose();
});

// ---------- C. AG-18 绑定表上界（全量审计 2026-11-07 调度内核批） ----------

function singleMemberManager(persist, nowFn) {
  const m = new PoolManager({
    pools: [{ id: 'lit', members: ['c1'] }],
    ...(persist !== undefined ? { persist } : {}),
    now: nowFn,
  });
  m.updateMembers([
    { id: 'c1', class: 'little', semCurrent: 2, busy: 0, queueLen: 0, breakerOpen: false, inRegistry: true },
  ]);
  return m;
}

test('C-AG18 绑定表上界：运行期写入超 4096 封顶，t 最老被淘汰、最新存活（对照 lastBySid 有界纪律）', () => {
  let t = NOW;
  const m = singleMemberManager(undefined, () => t);
  // 4100 个不同键，t 逐条递增（= 绑定建立时刻序）
  for (let i = 0; i < 4100; i++) {
    t = NOW + i;
    assert.equal(m.setBinding('lit', `pfx:k${i}`, 'c1'), true);
  }
  const view = m.affinityView();
  assert.equal(view.pools.lit.bindings, 4096, '上界封顶（BINDING_MAP_CAP = 4096，与 SID_TRACK_CAP 同级）');
  // 淘汰按 t 最老：k0..k3（最早的 4 条）出局，其余存活
  assert.equal(m.dropBinding('lit', 'pfx:k0'), false, '最老键 k0 已被淘汰');
  assert.equal(m.dropBinding('lit', 'pfx:k3'), false, '最老 4 条全部淘汰');
  assert.equal(m.dropBinding('lit', 'pfx:k100'), true, '中间键存活');
  assert.equal(m.dropBinding('lit', 'pfx:k4099'), true, '最新键存活');
  assert.equal(m.affinityView().pools.lit.bindings, 4094);
});

test('C-AG18 落盘同步封顶：超界淘汰后的持久化文件行数 ≤ 上界（落盘不膨胀），其余行字段原样', async () => {
  let t = NOW;
  const { store, io } = memIo();
  const m = singleMemberManager({ path: '/x/pool.json', io }, () => t);
  for (let i = 0; i < 4100; i++) {
    t = NOW + i;
    m.setBinding('lit', `pfx:k${i}`, 'c1');
  }
  await m.flush();
  const parsed = JSON.parse(store.get('/x/pool.json'));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.bindings.length, 4096, '落盘行数封顶（无界增长 + 落盘膨胀回归）');
  const ks = new Set(parsed.bindings.map((r) => r.k));
  assert.equal(ks.has('pfx:k0'), false, '被淘汰键不落盘');
  assert.equal(ks.has('pfx:k4099'), true, '最新键落盘');
  const row = parsed.bindings.find((r) => r.k === 'pfx:k4099');
  assert.deepEqual(Object.keys(row), ['k', 'member', 't'], '行形状不变（持久化语义不破坏）');
  assert.equal(row.member, 'c1');
  assert.equal(row.t, NOW + 4099);
});

test('C-AG18 escalate 随迁写入同走上界入口：随迁绑定落在 to 池且不破既有池语义', () => {
  let t = NOW;
  const m = new PoolManager({
    pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1'] }],
    now: () => t,
  });
  m.updateMembers([
    { id: 'c1', class: 'little', semCurrent: 2, busy: 0, queueLen: 0, breakerOpen: false, inRegistry: true },
    { id: 'g1', class: 'big', semCurrent: 2, busy: 0, queueLen: 0, breakerOpen: false, inRegistry: true },
  ]);
  m.setBinding('lit', 'pfx:esc1', 'c1');
  const ev = m.applyEscalation({ key: 'pfx:esc1', fromPool: 'lit', fromMember: 'c1', toPool: 'big', toMember: 'g1' });
  assert.notEqual(ev, null);
  assert.equal(m.affinityView().pools.lit.bindings, 0, 'from 池绑定随迁删除');
  assert.equal(m.affinityView().pools.big.bindings, 1, 'to 池随迁写入（走 setBindingBounded）');
  assert.equal(m.dropBinding('big', 'pfx:esc1'), true, '随迁绑定可正常操作');
});
