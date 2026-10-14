/**
 * pool.test.mjs — MemPool 内存池内核单测（§9 逐条锁定；2026-10-13 勘误横幅重建批次）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §9 / 契约 src/mem/types.ts / 内核 src/mem/pool.ts 头注）：
 *   A1 §9.1 布局建立：root/{sessions,shared}+会话 scratch/pages/meta.json；swap 与 checkpoints 不建（P9 项）
 *   A2 §9.1 meta.json 页表形状（name→file/bytes/atime/refs/evicted）
 *   B3 §9.3-1 会话配额超限 → MEM_OOM 附 usage 四字段；失败不登记会话
 *   B4 §9.3-1 全局配额超限 → MEM_OOM（会话配额足够时仍拦）
 *   B5 §9.3-1 恰等额放行（超出才拒口径）
 *   B6 §9.3-1 write 增量超配额 OOM 旧数据保留（cgroup charge）+ write maxBytes 写入上限
 *   C7 §9.2 alloc/write/read 往返：bytes/atime 元数据流转、buffer/utf8 双编码、isMemError 判定
 *   C8 §9.2 read maxBytes 截断保护（防 OOM 读大页）
 *   C9 §9.2 read/write 未映射页 → MEM_NOT_FOUND（store 到未 alloc 页 = segfault 同族）
 *   C10 §9.2 alloc 重名 → MEM_NAME_TAKEN（会话内唯一；跨会话同名合法）
 *   D12 §9.2 mem_free：refs 到 0 真删（文件/页表/用量同步）；缺页 NOT_FOUND
 *   D13 §9.2 addRef+free 引用计数：refs>0 保留页与数据，减到 0 才删（munmap 计数）
 *   E14 §9.2 mem_persist（msync）：出池复制、内容一致、源页保留（persist 是复制不是移动）
 *   E15 §9.2 persist destPath 校验：空串/池内 → MEM_PATH_ESCAPE
 *   E16 §9.2 persist 父目录自动创建；页不存在 NOT_FOUND
 *   F17 §9.2 mem_share（shm_open）：shareId 形状、readShare 一致、段入 stat、源页保留且独立（快照）
 *   F18 §9.2 retain/releaseShare 引用计数到 0 回收；未知 shareId 三路 NOT_FOUND
 *   G21 §9.3-3 mem_gc TTL 过期 scratch 回收（注入时钟）+ 恰等 TTL 边界不过期 + 计数
 *   G23 §9.3-3 gc 指定会话只扫该会话；未过期不删
 *   G25 §9.3-3 gcSession 整空间清扫：pages+scratch 全清、台账清零、shared 不动
 *   H27 §9.3-7 孤儿回收：磁盘有台账无（mkdir 后 flush 前崩溃窗口）→ 回收（真实+fake 双路）
 *   H28 §9.3-7 孤儿回收：台账有磁盘无（漏发归档事件）→ 回收
 *   H29 §9.3-7 存活清单排除 + orphansReclaimed 计数 + 二次调用幂等
 *   K31 §9.3 简化驱逐：水位>0.9 触发只删 TTL 过期 scratch、pressureSweeps 计数
 *   K32 §9.3 简化驱逐：未过期 scratch 与具名页不动（无 swap）
 *   K33 §9.3 简化驱逐真实 fs 路：超阈值触发清扫（pressureSweeps=1）
 *   L34 §9.4/E12-⑥ 页名逃逸全拒：../ 绝对路径 盘符 反斜杠 NUL 保留名 超长
 *   L35 §9.4/E12-⑥ sessionId 逃逸被拒；gcSession 逃逸不触 root 外（sentinel 存活）
 *   L36 §9.4 persist destPath 池内各形态被拒；root 外 sentinel 不受影响
 *   M38 EBUSY 补偿队列：free/gcSession 删除 EBUSY → 不 throw、pendingDeletes 可观测、文件仍在
 *   M39 EBUSY 补偿队列：解除占用后 syscall 顺手重删成功清零；仍占用保持入队
 *   N41 pool.json 惰性落盘：操作后存在、台账形状（version/quotas/sessions/shared/counters/shareSeq）
 *   N42 pool.json temp+rename 原子性：多操作后无 .tmp 残留、始终完整 JSON
 *   N43 pool.json 损坏 → 空账重开不 throw、corrupt 计数、旧磁盘会话成孤儿可回收；meta.json 损坏同防线
 *   N44 跨重启续读：页/共享段/驱逐计数/shareSeq 全延续（真实 tmpdir）
 *   O45 §9.4 scratchJobsDir 接线形状：返回路径、幂等建目录、非法 sid → null
 *   P46 fake fs 核心环：alloc→OOM→write→read→free→stat 全链
 *   P47 真实 tmpdir 核心环：同链 + 真实 mtime TTL gc（fake/真双路纪律）
 *
 * 运行：npm run build 后 `node --test "tests/p6/*.test.mjs"`（glob 必须带引号）。
 * 全注入时钟 + fake io（内存 Map）/真实 tmpdir 双路，零真实等待、零网络，完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemPool, isMemError } from '../../dist/mem/pool.js';

/** 注入时钟 harness：t 手动推进。 */
function harness(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, time: () => t, set: (v) => { t = v; } };
}

const MB = 1024 * 1024;

// ---------- FakeIo：内存 Map 实现的 MemIo 同构面 ----------

/** mem 结构化错误便捷断言。 */
function errCode(r) {
  return r && r.error ? r.error.code : null;
}

class FakeIo {
  constructor() {
    this.store = new Map(); // key → { dir: true } | { dir: false, data: Buffer, mtime }
    this.busy = new Set(); // EBUSY 注入集合（rmSync 命中即抛）
    this.clockMs = 1_000_000; // writeFileSync 盖 mtime 用（scratch TTL 测试另行 seed）
  }

  key(p) {
    return String(p).split('/').join('\\');
  }

  fail(code, msg) {
    const e = new Error(code + ': ' + msg);
    e.code = code;
    return e;
  }

  mkdirSync(p) {
    const k = this.key(p);
    let idx = 0;
    for (;;) {
      idx = k.indexOf('\\', idx + 1);
      if (idx === -1) break;
      const prefix = k.slice(0, idx);
      if (!this.store.has(prefix)) this.store.set(prefix, { dir: true, mtime: 0 });
    }
    if (!this.store.has(k)) this.store.set(k, { dir: true, mtime: 0 });
  }

  writeFileSync(p, data) {
    const k = this.key(p);
    const parent = k.slice(0, k.lastIndexOf('\\'));
    if (!this.store.has(parent)) throw this.fail('ENOENT', k);
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    this.store.set(k, { dir: false, data: buf, mtime: this.clockMs });
  }

  readFileSync(p, enc) {
    const e = this.store.get(this.key(p));
    if (!e || e.dir) throw this.fail('ENOENT', String(p));
    return enc === 'utf8' ? e.data.toString('utf8') : Buffer.from(e.data);
  }

  appendFileSync(p, data) {
    const k = this.key(p);
    const e = this.store.get(k);
    if (!e || e.dir) throw this.fail('ENOENT', k);
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    e.data = Buffer.concat([e.data, buf]);
  }

  renameSync(from, to) {
    const kf = this.key(from);
    const e = this.store.get(kf);
    if (!e) throw this.fail('ENOENT', String(from));
    this.store.delete(kf);
    this.store.set(this.key(to), e);
  }

  rmSync(p) {
    const k = this.key(p);
    if (this.busy.has(k)) throw this.fail('EBUSY', 'resource busy: ' + k);
    const prefix = k + '\\';
    for (const key of [...this.store.keys()]) {
      if (key === k || key.startsWith(prefix)) this.store.delete(key);
    }
  }

  existsSync(p) {
    return this.store.has(this.key(p));
  }

  statSync(p) {
    const e = this.store.get(this.key(p));
    if (!e) throw this.fail('ENOENT', String(p));
    return { size: e.dir ? 0 : e.data.length, mtimeMs: e.mtime, isDirectory: () => e.dir };
  }

  readdirSync(p) {
    const k = this.key(p);
    if (!this.store.has(k)) throw this.fail('ENOENT', String(p));
    const prefix = k + '\\';
    const names = new Set();
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split('\\')[0]);
    }
    return [...names];
  }

  // ---- 测试辅助：种子文件/目录（指定 mtime 供 TTL 测试） ----

  seed(p, data, mtime) {
    this.mkdirSync(p.slice(0, p.lastIndexOf('\\')));
    this.store.set(this.key(p), { dir: false, data: Buffer.from(data), mtime });
  }

  seedDir(p) {
    this.mkdirSync(p);
  }
}

/** fake 池便捷构造。 */
function fakePool(opts = {}) {
  const ck = harness();
  const io = new FakeIo();
  const pool = new MemPool({ root: 'X:\\agent-mem', now: ck.now, io, ...opts });
  return { pool, io, ck, root: 'X:\\agent-mem' };
}

/** 真实 tmpdir 池便捷构造（每例独立，收尾清理；时钟起点 = 真实现在，供 mtime 对照）。 */
function realPool(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-mem-'));
  const root = join(dir, '.agent-mem');
  const ck = harness(Date.now());
  const pool = new MemPool({ root, now: ck.now, ...opts });
  return { pool, dir, root, ck, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ========== A 布局（§9.1，真实 tmpdir） ==========

test('A1 §9.1 布局：构造建 root/{sessions,shared}；会话首用建 scratch/pages/meta.json；swap 与 checkpoints 不建（P9 项）', () => {
  const { pool, root, cleanup } = realPool();
  try {
    assert.equal(existsSync(root), true);
    assert.equal(existsSync(join(root, 'sessions')), true);
    assert.equal(existsSync(join(root, 'shared')), true);
    assert.equal(existsSync(join(root, 'pool.json')), false, '零操作不落台账');
    assert.equal(existsSync(join(root, 'swap')), false, 'swap/ P9 项不建');
    assert.equal(existsSync(join(root, 'checkpoints')), false, 'checkpoints/ P9 项不建');
    const r = pool.alloc('s1', 'a', 10);
    assert.equal(r.ok, true);
    assert.equal(existsSync(join(root, 'sessions', 's1', 'scratch')), true);
    assert.equal(existsSync(join(root, 'sessions', 's1', 'pages')), true);
    assert.equal(existsSync(join(root, 'sessions', 's1', 'meta.json')), true);
    assert.equal(existsSync(join(root, 'pool.json')), true);
  } finally {
    cleanup();
  }
});

test('A2 §9.1 meta.json 页表形状：name→file/bytes/atime/refs/evicted', () => {
  const { pool, root, ck, cleanup } = realPool();
  try {
    pool.alloc('s1', 'doc', 100);
    ck.advance(10);
    pool.write('s1', 'doc', 'hello');
    const meta = JSON.parse(readFileSync(join(root, 'sessions', 's1', 'meta.json'), 'utf8'));
    assert.equal(meta.version, 1);
    const e = meta.pages.doc;
    assert.equal(e.file, 'pages/doc');
    assert.equal(e.bytes, 5);
    assert.equal(e.refs, 1);
    assert.equal(e.evicted, false);
    assert.equal(e.atime, ck.time());
  } finally {
    cleanup();
  }
});

// ========== B 配额（§9.3-1，fake） ==========

test('B3 §9.3-1 会话配额超限 → MEM_OOM 附 usage 四字段；失败不登记会话', () => {
  const { pool } = fakePool({ workingSetMB: 1 });
  const r = pool.alloc('s1', 'big', MB + 1);
  assert.equal(errCode(r), 'MEM_OOM');
  const u = r.error.usage;
  assert.equal(typeof u.sessionBytes, 'number');
  assert.equal(u.workingSetBytes, MB);
  assert.equal(typeof u.poolBytes, 'number');
  assert.equal(u.poolLimitBytes, 4096 * MB);
  assert.equal(isMemError(r), true);
  assert.equal(pool.stat().sessions['s1'], undefined, '失败路径不登记会话（台账零污染）');
});

test('B4 §9.3-1 全局配额超限 → MEM_OOM（会话配额足够时仍拦）', () => {
  const { pool } = fakePool({ workingSetMB: 100, poolLimitMB: 1 });
  assert.equal(pool.alloc('s1', 'a', 700_000).ok, true);
  const r = pool.alloc('s2', 'b', 400_000);
  assert.equal(errCode(r), 'MEM_OOM');
  assert.equal(r.error.usage.poolBytes, 700_000);
  assert.equal(r.error.usage.poolLimitBytes, MB);
  assert.equal(pool.stat().sessions['s2'], undefined);
});

test('B5 §9.3-1 恰等额放行（超出才拒口径）', () => {
  const { pool } = fakePool({ workingSetMB: 1, poolLimitMB: 1 });
  const r = pool.alloc('s1', 'exact', MB);
  assert.equal(r.ok, true, '恰等会话配额成功');
  assert.equal(r.page.bytes, MB);
  const r2 = pool.alloc('s1', 'more', 1);
  assert.equal(errCode(r2), 'MEM_OOM', '此后 1 字节也拒');
});

test('B6 §9.3-1 write 增量超配额 OOM 旧数据保留（cgroup charge）+ write maxBytes 写入上限', () => {
  const { pool, ck } = fakePool({ workingSetMB: 1 });
  ck.advance(1);
  assert.equal(pool.alloc('s1', 'doc', 100).ok, true);
  assert.equal(pool.write('s1', 'doc', 'hello').ok, true, '缩小写入不占新额度');
  const stat = pool.stat();
  assert.equal(stat.sessions.s1.bytes, 5, 'bytes 改记实际字节');
  const big = pool.write('s1', 'doc', Buffer.alloc(2 * MB));
  assert.equal(errCode(big), 'MEM_OOM', '增量超会话配额拒绝');
  assert.equal(pool.read('s1', 'doc', { encoding: 'utf8' }).data, 'hello', '拒绝时旧数据原样保留');
  const capped = pool.write('s1', 'doc', 'hello!', { maxBytes: 3 });
  assert.equal(errCode(capped), 'MEM_OOM', '超 maxBytes 写入上限拒绝');
  assert.equal(pool.read('s1', 'doc', { encoding: 'utf8' }).data, 'hello', '上限拒绝同样不动页');
  assert.equal(pool.write('s1', 'doc', 'hello!', { maxBytes: 6 }).bytes, 6);
});

// ========== C 读写元数据（§9.2，fake） ==========

test('C7 §9.2 alloc/write/read 往返：bytes/atime 流转、buffer/utf8 双编码、isMemError 判定', () => {
  const { pool, ck } = fakePool();
  ck.advance(10);
  const a = pool.alloc('s1', 'doc', 100);
  assert.equal(a.ok, true);
  assert.equal(isMemError(a), false);
  assert.equal(a.page.refs, 1);
  assert.equal(a.page.evicted, false);
  assert.equal(a.page.path.endsWith('pages\\doc'), true);
  ck.advance(5);
  const w = pool.write('s1', 'doc', '你好 mem');
  assert.equal(w.bytes, Buffer.byteLength('你好 mem'));
  assert.equal(w.prevBytes, 100);
  ck.advance(5);
  const r8 = pool.read('s1', 'doc', { encoding: 'utf8' });
  assert.equal(r8.data, '你好 mem');
  assert.equal(r8.atime, ck.time(), 'read 刷新 atime（LRU 数据源）');
  assert.equal(r8.truncated, false);
  const rBuf = pool.read('s1', 'doc');
  assert.ok(Buffer.isBuffer(rBuf.data), '缺省 buffer 形态');
  assert.equal(rBuf.data.toString('utf8'), '你好 mem');
});

test('C8 §9.2 read maxBytes 截断保护（防 OOM 读大页）', () => {
  const { pool } = fakePool();
  pool.alloc('s1', 'doc', 10);
  pool.write('s1', 'doc', '0123456789');
  const r = pool.read('s1', 'doc', { maxBytes: 4 });
  assert.equal(r.truncated, true);
  assert.equal(r.data.toString('utf8'), '0123');
  assert.equal(r.size, 10, 'size 仍为页全量');
  assert.equal(pool.read('s1', 'doc', { maxBytes: 100 }).truncated, false);
  assert.equal(pool.read('s1', 'doc', { maxBytes: 4, encoding: 'utf8' }).data, '0123');
  assert.throws(() => pool.read('s1', 'doc', { maxBytes: -1 }), TypeError, '负数 maxBytes = 程序误用');
});

test('C9 §9.2 read/write 未映射页 → MEM_NOT_FOUND（store 到未 alloc 页 = segfault 同族）', () => {
  const { pool } = fakePool();
  pool.alloc('s1', 'a', 1);
  assert.equal(errCode(pool.read('s1', 'nope')), 'MEM_NOT_FOUND');
  assert.equal(errCode(pool.write('s1', 'nope', 'x')), 'MEM_NOT_FOUND', '写须先 alloc');
  assert.equal(errCode(pool.read('ghost', 'x')), 'MEM_NOT_FOUND', '未登记会话同码');
});

test('C10 §9.2 alloc 重名 → MEM_NAME_TAKEN（会话内唯一；跨会话同名合法）', () => {
  const { pool } = fakePool();
  assert.equal(pool.alloc('s1', 'doc', 1).ok, true);
  assert.equal(errCode(pool.alloc('s1', 'doc', 2)), 'MEM_NAME_TAKEN');
  assert.equal(pool.alloc('s2', 'doc', 2).ok, true, '页名按会话隔离');
});

// ========== D free 引用计数（§9.2，fake） ==========

test('D12 §9.2 mem_free：refs 到 0 真删（文件/页表/用量同步）；缺页 NOT_FOUND', () => {
  const { pool, io } = fakePool();
  const a = pool.alloc('s1', 'doc', 8);
  pool.write('s1', 'doc', 'goodbye!!');
  const f = pool.free('s1', 'doc');
  assert.equal(f.ok, true);
  assert.equal(f.refs, 0);
  assert.equal(f.deleted, true);
  assert.equal(io.existsSync(a.page.path), false, '页文件真删');
  const st = pool.stat();
  assert.equal(st.sessions.s1.pages, 0);
  assert.equal(st.sessions.s1.bytes, 0);
  assert.equal(errCode(pool.read('s1', 'doc')), 'MEM_NOT_FOUND');
  assert.equal(errCode(pool.free('s1', 'doc')), 'MEM_NOT_FOUND', '重复 free 同码');
});

test('D13 §9.2 addRef+free 引用计数：refs>0 保留页与数据，减到 0 才删（munmap 计数）', () => {
  const { pool } = fakePool();
  pool.alloc('s1', 'doc', 4);
  pool.write('s1', 'doc', 'keep');
  const ar = pool.addRef('s1', 'doc');
  assert.equal(ar.refs, 2);
  const f1 = pool.free('s1', 'doc');
  assert.deepEqual({ refs: f1.refs, deleted: f1.deleted }, { refs: 1, deleted: false });
  assert.equal(pool.read('s1', 'doc', { encoding: 'utf8' }).data, 'keep', 'refs>0 页与数据保留');
  const f2 = pool.free('s1', 'doc');
  assert.equal(f2.deleted, true, '减到 0 才真删');
  assert.equal(errCode(pool.read('s1', 'doc')), 'MEM_NOT_FOUND');
});

// ========== E persist（§9.2 msync，真实 tmpdir） ==========

test('E14 §9.2 mem_persist：出池复制、内容一致、源页保留（persist 是复制不是移动）', () => {
  const { pool, dir, cleanup } = realPool();
  try {
    pool.alloc('s1', 'doc', 10);
    pool.write('s1', 'doc', 'persist-me');
    const dest = join(dir, 'exports', 'keep.bin');
    const r = pool.persist('s1', 'doc', dest);
    assert.equal(r.ok, true);
    assert.equal(readFileSync(dest, 'utf8'), 'persist-me', '目的地内容一致');
    assert.equal(pool.read('s1', 'doc', { encoding: 'utf8' }).data, 'persist-me', '源页保留（复制非移动）');
    assert.equal(pool.stat().sessions.s1.pages, 1, '源页仍在账');
  } finally {
    cleanup();
  }
});

test('E15 §9.2 persist destPath 校验：空串/池内 → MEM_PATH_ESCAPE', () => {
  const { pool, root, cleanup } = realPool();
  try {
    pool.alloc('s1', 'doc', 1);
    const empty = pool.persist('s1', 'doc', '');
    assert.equal(errCode(empty), 'MEM_PATH_ESCAPE');
    const inside1 = pool.persist('s1', 'doc', join(root, 'out.bin'));
    assert.equal(errCode(inside1), 'MEM_PATH_ESCAPE', '池根直下也拒');
    const inside2 = pool.persist('s1', 'doc', join(root, 'pages', 'evil.bin'));
    assert.equal(errCode(inside2), 'MEM_PATH_ESCAPE');
    assert.equal(existsSync(join(root, 'pages', 'evil.bin')), false);
    assert.equal(existsSync(join(root, 'out.bin')), false);
  } finally {
    cleanup();
  }
});

test('E16 §9.2 persist 父目录自动创建；页不存在 NOT_FOUND', () => {
  const { pool, dir, cleanup } = realPool();
  try {
    pool.alloc('s1', 'doc', 1);
    pool.write('s1', 'doc', 'x');
    const deep = join(dir, 'a', 'b', 'c.bin');
    assert.equal(pool.persist('s1', 'doc', deep).ok, true, '父目录不存在时尝试创建');
    assert.equal(readFileSync(deep, 'utf8'), 'x');
    assert.equal(errCode(pool.persist('s1', 'nope', join(dir, 'z.bin'))), 'MEM_NOT_FOUND');
  } finally {
    cleanup();
  }
});

// ========== F share（§9.2 shm_open，fake） ==========

test('F17 §9.2 mem_share：shareId 形状、readShare 一致、段入 stat、源页保留且独立（快照）', () => {
  const { pool, ck } = fakePool();
  ck.advance(3);
  pool.alloc('s1', 'doc', 11);
  pool.write('s1', 'doc', 'shared-data');
  const s = pool.share('s1', 'doc');
  assert.equal(s.ok, true);
  assert.match(s.shareId, /^sh-\d{6}$/);
  assert.equal(s.bytes, 11);
  const st = pool.stat();
  assert.deepEqual(st.shared, { segments: 1, bytes: 11 });
  assert.equal(st.usedBytes, 22, '全局用量 = 会话页 + 共享段（复制升入）');
  ck.advance(2);
  const r = pool.readShare(s.shareId, { encoding: 'utf8' });
  assert.equal(r.data, 'shared-data');
  assert.equal(r.truncated, false);
  assert.equal(pool.read('s1', 'doc', { encoding: 'utf8' }).data, 'shared-data', '源页保留');
  pool.write('s1', 'doc', 'changed-src');
  assert.equal(pool.readShare(s.shareId, { encoding: 'utf8' }).data, 'shared-data', '段是快照，源页后续写不回灌');
  assert.equal(pool.readShare(s.shareId, { maxBytes: 4 }).data.toString('utf8'), 'shar', 'readShare 同款截断');
});

test('F18 §9.2 retain/releaseShare 引用计数到 0 回收；未知 shareId 三路 NOT_FOUND', () => {
  const { pool } = fakePool();
  pool.alloc('s1', 'doc', 4);
  pool.write('s1', 'doc', 'seg!');
  const { shareId } = pool.share('s1', 'doc');
  assert.equal(pool.retainShare(shareId).refs, 2);
  const rel1 = pool.releaseShare(shareId);
  assert.equal(rel1.refs, 1);
  assert.equal(rel1.reclaimed, undefined, '未回收时字段缺省（exactOptionalPropertyTypes 口径）');
  assert.equal(pool.readShare(shareId).ok, true, 'refs>0 段保留');
  const rel2 = pool.releaseShare(shareId);
  assert.deepEqual({ refs: rel2.refs, reclaimed: rel2.reclaimed }, { refs: 0, reclaimed: true });
  assert.equal(errCode(pool.readShare(shareId)), 'MEM_NOT_FOUND', '到 0 回收');
  assert.equal(pool.stat().shared.segments, 0);
  assert.equal(errCode(pool.retainShare('sh-999999')), 'MEM_NOT_FOUND');
  assert.equal(errCode(pool.releaseShare('sh-000042')), 'MEM_NOT_FOUND');
  assert.equal(errCode(pool.readShare('garbage')), 'MEM_NOT_FOUND', '不合法句柄同码（不泄露路径语义）');
});

// ========== G gc（§9.3-3 生命周期 GC，fake） ==========

test('G21 §9.3-3 mem_gc TTL 过期 scratch 回收（注入时钟）+ 恰等 TTL 边界不过期 + 计数', () => {
  const { pool, io, ck, root } = fakePool({ scratchTtlH: 1 });
  pool.alloc('s1', 'keep', 3);
  pool.write('s1', 'keep', 'run');
  const T0 = ck.time();
  io.seed(root + '\\sessions\\s1\\scratch\\old.log', 'x', T0);
  io.seed(root + '\\sessions\\s1\\scratch\\new.log', 'y', T0 + 3600e3);
  ck.set(T0 + 3600e3 + 1);
  const g = pool.gc();
  assert.equal(g.ok, true);
  assert.equal(g.scratchExpired, 1, '恰等 TTL 不过期（严格 < 口径），只清更老的');
  assert.equal(io.existsSync(root + '\\sessions\\s1\\scratch\\old.log'), false);
  assert.equal(io.existsSync(root + '\\sessions\\s1\\scratch\\new.log'), true);
  assert.equal(pool.read('s1', 'keep', { encoding: 'utf8' }).data, 'run', '具名页不受 gc 影响');
  const st = pool.stat();
  assert.equal(st.evictions.gcRuns, 1);
  assert.equal(st.evictions.scratchExpired, 1);
  const g2 = pool.gc();
  assert.equal(g2.scratchExpired, 0, '二次 gc 无过期可清');
  assert.equal(pool.stat().evictions.gcRuns, 2, 'gcRuns 按调用计');
});

test('G23 §9.3-3 gc 指定会话只扫该会话；未过期不删', () => {
  const { pool, io, ck, root } = fakePool({ scratchTtlH: 1 });
  pool.alloc('s1', 'a', 1);
  pool.alloc('s2', 'b', 1);
  const T0 = ck.time();
  io.seed(root + '\\sessions\\s1\\scratch\\x.log', 'x', T0 - 7200e3);
  io.seed(root + '\\sessions\\s2\\scratch\\y.log', 'y', T0 - 7200e3);
  const g = pool.gc('s1');
  assert.equal(g.scratchExpired, 1);
  assert.equal(io.existsSync(root + '\\sessions\\s2\\scratch\\y.log'), true, '他会话不被波及');
  assert.equal(pool.gc('no-such-sess').ok, true, '未登记会话 gc 为空扫不报错');
});

test('G25 §9.3-3 gcSession 整空间清扫：pages+scratch 全清、台账清零、shared 不动', () => {
  const { pool, io, ck, root } = fakePool();
  pool.alloc('s1', 'a', 6);
  pool.write('s1', 'a', 'page-a');
  pool.alloc('s1', 'b', 4);
  ck.advance(1);
  pool.write('s1', 'b', 'page-bb');
  const { shareId } = pool.share('s1', 'a');
  const jobs = pool.scratchJobsDir('s1');
  io.seed(jobs + '\\j1.log', 'job-log', 1);
  io.seed(root + '\\sessions\\s1\\scratch\\tmp.bin', 't', 1);
  pool.alloc('s2', 'other', 2);
  const g = pool.gcSession('s1');
  assert.equal(g.ok, true);
  assert.equal(g.pagesFreed, 2);
  assert.equal(g.freedBytes, 13, 'page-a 6B + page-b 7B（write 后记账口径）');
  assert.equal(g.scratchFiles, 2, 'scratch 递归含 jobs/ 子目录');
  assert.equal(io.existsSync(root + '\\sessions\\s1'), false, '会话目录整删');
  const st = pool.stat();
  assert.equal(st.sessions['s1'], undefined, '台账清零');
  assert.equal(st.usedBytes, pool.stat().shared.bytes + 2, '仅剩 shared 段 + s2');
  assert.equal(pool.readShare(shareId).ok, true, 'shared 段不动（跨会话共享）');
  assert.equal(pool.read('s2', 'other').ok, true, '他会话不受影响');
  assert.equal(errCode(pool.read('s1', 'a')), 'MEM_NOT_FOUND');
});

// ========== H reclaimOrphans（§9.3-7 双对照） ==========

test('H27 §9.3-7 磁盘有台账无（mkdir 后 flush 前崩溃窗口）→ 回收（真实+fake 双路）', () => {
  // 真实 tmpdir 路
  const { pool: p1, root, cleanup } = realPool();
  try {
    assert.equal(p1.alloc('live', 'p', 10).ok, true);
    mkdirSync(join(root, 'sessions', 'ghost'), { recursive: true });
    writeFileSync(join(root, 'sessions', 'ghost', 'orphan.bin'), 'zombie');
    const p2 = new MemPool({ root, now: () => 1, aliveSessions: () => new Set(['live']) });
    const r = p2.reclaimOrphans();
    assert.deepEqual(r.reclaimed, ['ghost'], '磁盘路孤儿被收，存活排除');
    assert.equal(existsSync(join(root, 'sessions', 'ghost')), false);
    assert.equal(p2.read('live', 'p').ok, true, '存活会话数据完好');
  } finally {
    cleanup();
  }
  // fake 路（io 同构验证）
  const { pool: pf, io: iof, root: rootF } = fakePool();
  iof.seedDir(rootF + '\\sessions\\ghost2');
  iof.seed(rootF + '\\sessions\\ghost2\\f.bin', 'z', 1);
  const r2 = pf.reclaimOrphans();
  assert.deepEqual(r2.reclaimed, ['ghost2']);
  assert.equal(iof.existsSync(rootF + '\\sessions\\ghost2'), false);
});

test('H28 §9.3-7 台账有磁盘无（漏发归档事件）→ 回收', () => {
  const { pool: p1, root, cleanup } = realPool();
  try {
    assert.equal(p1.alloc('gone', 'p', 50).ok, true);
    p1.write('gone', 'p', 'data');
    rmSync(join(root, 'sessions', 'gone'), { recursive: true, force: true }); // 模拟磁盘侧丢失
    const p2 = new MemPool({ root, now: () => 1 });
    assert.equal(p2.stat().sessions.gone.pages, 0, '台账登记仍在（空页表）');
    const r = p2.reclaimOrphans();
    assert.deepEqual(r.reclaimed, ['gone']);
    assert.equal(p2.stat().sessions.gone, undefined, '回收后台账清零');
  } finally {
    cleanup();
  }
});

test('H29 §9.3-7 存活清单排除 + orphansReclaimed 计数 + 二次调用幂等', () => {
  const { pool: p1, root, cleanup } = realPool();
  try {
    p1.alloc('alive1', 'p', 10);
    p1.alloc('dead1', 'p', 10);
    const p2 = new MemPool({ root, now: () => 1, aliveSessions: () => new Set(['alive1']) });
    const r1 = p2.reclaimOrphans();
    assert.deepEqual(r1.reclaimed, ['dead1']);
    assert.equal(r1.freedBytes, 10);
    assert.equal(existsSync(join(root, 'sessions', 'alive1', 'pages', 'p')), true);
    const r2 = p2.reclaimOrphans();
    assert.deepEqual(r2.reclaimed, [], '二次调用幂等（空清单）');
    assert.equal(p2.stat().evictions.orphansReclaimed, 1, '驱逐历史按实收计');
  } finally {
    cleanup();
  }
});

// ========== K 简化驱逐（§9.3，无 swap） ==========

test('K31 §9.3 简化驱逐：水位>0.9 触发只删 TTL 过期 scratch、pressureSweeps 计数', () => {
  const { pool, io, ck, root } = fakePool({ poolLimitMB: 1, workingSetMB: 10, scratchTtlH: 1 });
  assert.equal(pool.alloc('s1', 'anchor', 1).ok, true, '登记会话');
  const T0 = ck.time();
  io.seed(root + '\\sessions\\s1\\scratch\\stale.log', 's', T0 - 7200e3);
  const a = pool.alloc('s1', 'big', 950_000); // 950000/1048576 ≈ 0.906 > 0.9
  assert.equal(a.ok, true, '仍在全局配额内，放行');
  const st = pool.stat();
  assert.equal(st.pressureSweeps, 1, '水位上升操作后触发一次压力清扫');
  assert.equal(st.evictions.scratchExpired, 1, '过期 scratch 被清');
  assert.equal(io.existsSync(root + '\\sessions\\s1\\scratch\\stale.log'), false);
  assert.equal(st.level > 0.9, true);
});

test('K32 §9.3 简化驱逐：未过期 scratch 与具名页不动（无 swap）', () => {
  const { pool, io, ck, root } = fakePool({ poolLimitMB: 1, workingSetMB: 10, scratchTtlH: 1 });
  pool.alloc('s1', 'keep', 1);
  const T0 = ck.time();
  io.seed(root + '\\sessions\\s1\\scratch\\fresh.log', 'f', T0);
  const a = pool.alloc('s1', 'big', 950_000);
  assert.equal(a.ok, true);
  const st = pool.stat();
  assert.equal(st.pressureSweeps, 1, '清扫照常触发');
  assert.equal(st.evictions.scratchExpired, 0, '未过期一个不删');
  assert.equal(io.existsSync(root + '\\sessions\\s1\\scratch\\fresh.log'), true);
  assert.equal(pool.read('s1', 'keep').ok, true, '具名页绝不因压力被驱逐（无 swap，P9 前无换出）');
  assert.equal(existsSync(join(root, 'swap')), false, 'swap/ 目录不存在');
});

test('K33 §9.3 简化驱逐真实 fs 路：超阈值触发清扫（pressureSweeps=1）', () => {
  const { pool, root, cleanup } = realPool({ poolLimitMB: 1, workingSetMB: 10 });
  try {
    pool.alloc('s1', 'anchor', 1);
    mkdirSync(join(root, 'sessions', 's1', 'scratch'), { recursive: true });
    writeFileSync(join(root, 'sessions', 's1', 'scratch', 'real.log'), 'x');
    const a = pool.alloc('s1', 'big', 950_000);
    assert.equal(a.ok, true);
    const st = pool.stat();
    assert.equal(st.pressureSweeps, 1);
    assert.equal(existsSync(join(root, 'sessions', 's1', 'scratch', 'real.log')), true, '真实 mtime 未过期不删');
  } finally {
    cleanup();
  }
});

// ========== L 路径逃逸（§9.4 / E12-⑥） ==========

test('L34 §9.4/E12-⑥ 页名逃逸全拒：../ 绝对路径 盘符 反斜杠 NUL 保留名 超长', () => {
  const { pool } = fakePool();
  pool.alloc('s1', 'ok', 1);
  const bad = ['../x', 'a/../b', '/abs', 'C:\\evil', 'a\\..\\b', '..\\x', 'nul\0byte', '', '.', '..', 'NUL', 'aux.txt', 'x'.repeat(200)];
  for (const name of bad) {
    const a = pool.alloc('s1', name, 1);
    assert.equal(errCode(a), 'MEM_PATH_ESCAPE', 'alloc 拒: ' + JSON.stringify(name));
    assert.equal(a.error.path, String(name), '错误体附被拒路径');
  }
  assert.equal(errCode(pool.read('s1', '../x')), 'MEM_PATH_ESCAPE', 'read 同拒（先校验后查表）');
  assert.equal(errCode(pool.write('s1', '../x', 'v')), 'MEM_PATH_ESCAPE');
  assert.equal(errCode(pool.free('s1', '..\\x')), 'MEM_PATH_ESCAPE');
  assert.equal(pool.read('s1', 'ok').ok, true, '合法页不受影响');
});

test('L35 §9.4/E12-⑥ sessionId 逃逸被拒；gcSession 逃逸不触 root 外（sentinel 存活）', () => {
  const { pool, dir, cleanup } = realPool();
  try {
    const sentinel = join(dir, 'sentinel.txt');
    writeFileSync(sentinel, 'do-not-touch');
    assert.equal(errCode(pool.alloc('../../evil', 'a', 1)), 'MEM_PATH_ESCAPE');
    assert.equal(pool.alloc('s1', 'a', 1).ok, true);
    assert.equal(errCode(pool.gcSession('..\\..')), 'MEM_PATH_ESCAPE');
    assert.equal(errCode(pool.gcSession('a/../b')), 'MEM_PATH_ESCAPE');
    assert.equal(pool.scratchJobsDir('../evil'), null, 'jobsDirOf seam：非法回退 null');
    assert.equal(errCode(pool.gc('../x')), 'MEM_PATH_ESCAPE');
    assert.equal(readFileSync(sentinel, 'utf8'), 'do-not-touch', 'root 外哨兵文件无恙');
    assert.equal(existsSync(join(dir, 'evil')), false);
  } finally {
    cleanup();
  }
});

test('L36 §9.4 persist destPath 池内各形态被拒；root 外 sentinel 不受影响', () => {
  const { pool, root, dir, cleanup } = realPool();
  try {
    pool.alloc('s1', 'doc', 1);
    pool.write('s1', 'doc', 'v');
    const outside = join(dir, 'sentinel.txt');
    writeFileSync(outside, 'do-not-touch');
    for (const dest of [root, join(root, 'shared', 'x'), join(root, 'sessions')]) {
      assert.equal(errCode(pool.persist('s1', 'doc', dest)), 'MEM_PATH_ESCAPE', '拒: ' + dest);
    }
    assert.equal(pool.read('s1', 'doc', { encoding: 'utf8' }).data, 'v');
    assert.equal(readFileSync(outside, 'utf8'), 'do-not-touch');
  } finally {
    cleanup();
  }
});

// ========== M EBUSY 补偿队列（fake 注入） ==========

test('M38 EBUSY 补偿队列：free/gcSession 删除 EBUSY → 不 throw、pendingDeletes 可观测、文件仍在', () => {
  const { pool, io } = fakePool();
  const a = pool.alloc('s1', 'doc', 4);
  pool.write('s1', 'doc', 'busy');
  io.busy.add(a.page.path);
  const f = pool.free('s1', 'doc');
  assert.equal(f.ok, true, 'EBUSY 不外抛，页表照删');
  assert.equal(f.deleted, true);
  assert.equal(io.existsSync(a.page.path), true, '文件因占用仍在磁盘（fake store）');
  assert.equal(pool.stat().pendingDeletes, 1, 'stat 可观测');
  assert.equal(pool.diag().pendingDeletes, 1, 'diag 同源');
  // gcSession 整目录 EBUSY 同样入队
  io.busy.add('X:\\agent-mem\\sessions\\gone9');
  io.seedDir('X:\\agent-mem\\sessions\\gone9');
  pool.reclaimOrphans(); // 先收走目录（未占用时……此处占用 → 入队）
  const q1 = pool.diag().pendingDeletes;
  assert.equal(q1 >= 1, true, 'reclaim 的 EBUSY 也进补偿队列');
});

test('M39 EBUSY 补偿队列：解除占用后 syscall 顺手重删成功清零；仍占用保持入队', () => {
  const { pool, io } = fakePool();
  const a = pool.alloc('s1', 'doc', 4);
  io.busy.add(a.page.path);
  pool.free('s1', 'doc');
  assert.equal(pool.stat().pendingDeletes, 1);
  const g = pool.gc(); // 仍占用 → drain 失败保留
  assert.equal(g.ok, true);
  assert.equal(pool.stat().pendingDeletes, 1, '仍占用保持入队');
  assert.equal(io.existsSync(a.page.path), true);
  io.busy.clear();
  assert.equal(pool.stat().pendingDeletes, 0, 'stat 入口顺手 drain：重删成功清零');
  assert.equal(io.existsSync(a.page.path), false, '延迟重删落地');
});

// ========== N pool.json 台账（真实 tmpdir） ==========

test('N41 pool.json 惰性落盘：操作后存在、台账形状（version/quotas/sessions/shared/counters/shareSeq）', () => {
  const { pool, root, cleanup } = realPool();
  try {
    pool.alloc('s1', 'doc', 6);
    pool.write('s1', 'doc', 'ledger');
    const { shareId } = pool.share('s1', 'doc');
    const led = JSON.parse(readFileSync(join(root, 'pool.json'), 'utf8'));
    assert.equal(led.version, 1);
    assert.equal(led.quotas.workingSetMB, 512, '生效配额表（缺省值记载）');
    assert.equal(led.quotas.poolLimitMB, 4096);
    assert.equal(led.quotas.pressureLevel, 0.9);
    assert.deepEqual(led.sessions.s1, { bytes: 6, pages: 1 });
    assert.equal(led.shared[shareId].refs, 1);
    assert.equal(led.shared[shareId].bytes, 6);
    assert.equal(led.shareSeq, 1);
    assert.deepEqual(Object.keys(led.counters).sort(), ['gcRuns', 'orphansReclaimed', 'pressureSweeps', 'scratchExpired']);
  } finally {
    cleanup();
  }
});

test('N42 pool.json temp+rename 原子性：多操作后无 .tmp 残留、始终完整 JSON', () => {
  const { pool, root, cleanup } = realPool();
  try {
    pool.alloc('s1', 'doc', 1);
    for (let i = 1; i <= 5; i++) {
      pool.write('s1', 'doc', 'v' + i);
      const led = JSON.parse(readFileSync(join(root, 'pool.json'), 'utf8')); // 每次落盘后可整读整析
      assert.equal(led.sessions.s1.pages, 1);
      assert.deepEqual(readdirSync(root).filter((f) => f.endsWith('.tmp')), [], '无半截临时文件');
      assert.deepEqual(readdirSync(join(root, 'sessions', 's1')).filter((f) => f.endsWith('.tmp')), []);
    }
  } finally {
    cleanup();
  }
});

test('N43 pool.json 损坏 → 空账重开不 throw、corrupt 计数、旧磁盘会话成孤儿可回收；meta.json 损坏同防线', () => {
  // 台账损坏
  const { pool: p1, root, cleanup } = realPool();
  try {
    p1.alloc('s1', 'p', 5);
    p1.write('s1', 'p', 'zz');
    writeFileSync(join(root, 'pool.json'), '{not json', 'utf8');
    const p2 = new MemPool({ root, now: () => 1 }); // 不 throw
    assert.equal(p2.stat().usedBytes, 0, '空账重开');
    assert.equal(p2.diag().corrupt, 1);
    assert.deepEqual(p2.reclaimOrphans().reclaimed, ['s1'], '磁盘会话按孤儿回收');
    assert.equal(p2.alloc('s2', 'x', 1).ok, true);
    const led = JSON.parse(readFileSync(join(root, 'pool.json'), 'utf8')); // 后续写入恢复合法台账
    assert.equal(led.version, 1);
  } finally {
    cleanup();
  }
  // 页表损坏：会话仍登记、页表置空
  const { pool: p3, root: root2, cleanup: cleanup2 } = realPool();
  try {
    p3.alloc('m1', 'p', 5);
    writeFileSync(join(root2, 'sessions', 'm1', 'meta.json'), 'garbage{', 'utf8');
    const p4 = new MemPool({ root: root2, now: () => 1 });
    assert.deepEqual(p4.stat().sessions.m1, { bytes: 0, pages: 0 });
    assert.equal(p4.diag().corrupt, 1);
    assert.equal(errCode(p4.read('m1', 'p')), 'MEM_NOT_FOUND', '页表空 → 页不可见（可重 alloc）');
    assert.equal(p4.alloc('m1', 'p', 5).ok, true);
  } finally {
    cleanup2();
  }
});

test('N44 跨重启续读：页/共享段/驱逐计数/shareSeq 全延续（真实 tmpdir）', () => {
  const { pool: p1, root, ck, cleanup } = realPool();
  let shareId;
  try {
    ck.advance(10);
    p1.alloc('s1', 'doc', 7);
    p1.write('s1', 'doc', 'survive');
    shareId = p1.share('s1', 'doc').shareId;
    assert.equal(p1.gc().ok, true, '留一条 gcRuns 历史');
    const p2 = new MemPool({ root, now: ck.now });
    assert.equal(p2.read('s1', 'doc', { encoding: 'utf8' }).data, 'survive', '页跨重启续读');
    assert.equal(p2.readShare(shareId, { encoding: 'utf8' }).data, 'survive', '共享段续读');
    assert.equal(p2.stat().evictions.gcRuns, 1, '驱逐历史跨重启保留（pool.json 同源）');
    assert.equal(p2.retainShare(shareId).refs, 2, '段引用计数延续');
    const s2 = p2.share('s1', 'doc').shareId;
    assert.notEqual(s2, shareId, 'shareSeq 续号防撞');
    assert.equal(s2, 'sh-000002');
  } finally {
    cleanup();
  }
});

// ========== O scratchJobsDir（§9.4 咬合，fake） ==========

test('O45 §9.4 scratchJobsDir 接线形状：返回路径、幂等建目录、非法 sid → null', () => {
  const { pool, io, root } = fakePool();
  const d1 = pool.scratchJobsDir('s1');
  assert.equal(d1, root + '\\sessions\\s1\\scratch\\jobs');
  assert.equal(io.existsSync(d1), true);
  const d2 = pool.scratchJobsDir('s1');
  assert.equal(d2, d1, '幂等：重复调用同路径不炸');
  io.writeFileSync(d1 + '\\job-1.log', 'hello');
  assert.equal(io.readFileSync(d1 + '\\job-1.log', 'utf8'), 'hello', 'console 日志可直接落位');
  assert.equal(pool.scratchJobsDir('../evil'), null);
  assert.equal(pool.scratchJobsDir(''), null);
});

// ========== P 双路核心环（fake/真纪律） ==========

test('P46 fake fs 核心环：alloc→OOM→write→read→free→stat 全链', () => {
  const { pool, io } = fakePool({ workingSetMB: 1 });
  const a = pool.alloc('s1', 'doc', 100);
  assert.equal(a.ok, true);
  assert.equal(errCode(pool.alloc('s1', 'doc2', MB)), 'MEM_OOM');
  pool.write('s1', 'doc', 'core-loop');
  assert.equal(pool.read('s1', 'doc', { encoding: 'utf8' }).data, 'core-loop');
  const st1 = pool.stat();
  assert.equal(st1.sessions.s1.bytes, 9);
  assert.equal(st1.sessions.s1.pages, 1);
  pool.free('s1', 'doc');
  assert.equal(io.existsSync(a.page.path), false);
  assert.equal(pool.stat().sessions.s1.pages, 0);
});

test('P47 真实 tmpdir 核心环：同链 + 真实 mtime TTL gc（fake/真双路纪律）', () => {
  const { pool, root, ck, cleanup } = realPool({ workingSetMB: 1 });
  try {
    const a = pool.alloc('s1', 'doc', 100);
    assert.equal(a.ok, true);
    assert.equal(errCode(pool.alloc('s1', 'doc2', MB)), 'MEM_OOM', '真实路配额同判');
    pool.write('s1', 'doc', 'core-loop');
    assert.equal(pool.read('s1', 'doc', { encoding: 'utf8' }).data, 'core-loop');
    // 真实 mtime TTL：scratch 文件 mtime ≈ 现在，时钟推进超 TTL 后 gc 清掉
    mkdirSync(join(root, 'sessions', 's1', 'scratch'), { recursive: true });
    writeFileSync(join(root, 'sessions', 's1', 'scratch', 'old.log'), 'x');
    ck.advance(25 * 3600e3); // 默认 TTL 24h
    const g = pool.gc();
    assert.equal(g.scratchExpired, 1, '真实 fs 的 TTL 过期判定');
    assert.equal(existsSync(join(root, 'sessions', 's1', 'scratch', 'old.log')), false);
    pool.free('s1', 'doc');
    assert.equal(existsSync(a.page.path), false);
    assert.equal(pool.stat().evictions.gcRuns, 1);
  } finally {
    cleanup();
  }
});
