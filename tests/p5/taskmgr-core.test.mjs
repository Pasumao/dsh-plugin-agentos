/**
 * taskmgr-core.test.mjs — P5 任务管理器内核单测（红灯板/六源聚合/差量引擎/发布器）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §10 / §29.4-18 / wire 契约 src/taskmgr/types.ts）：
 *   1   §29.4-18  置红：mark → list 条目形状（key/reason/t/until=t+10min/detail）
 *   2   §29.4-18  TTL 10min 惰性过期（注入时钟推进；零 setInterval——读路径顺手扫）
 *   3   §29.4-18  同 key 重复置红：刷新 until、不重复、t 保持首置、detail 覆盖
 *   4   §29.4-18  同 key 换 reason：单灯换语义（不产生第二条）
 *   5   §29.4-18  clear 撤红；clear 不存在的键返回 false
 *   6   §29.4-18  list 升序（置红时刻）稳定输出
 *   7   §10.2     session 档行：sessions 种子逐行、key=sess:<id>、name 排序、ghost→live=false
 *   8   §10.2/F5  prefix/route 档行：identities 的 pfx:/route: 键生成、session 档排前
 *   9   §10.1     在途/排队：identities 命中行键用之，否则 0
 *   10  §10.1     slot/totals：Σbusy/Σsem.current；identities 缺席时 totals 按 busy/queues 兜底
 *   11  §10.1     console job 并入会话行 inFlight（不占 slot 条）；未知会话跳过
 *   12  §10.2     mem 回填：session 行 bytes+limitBytes、其他档 0、无池全 0
 *   13  §10.2     最近 token：recentTokens 按 identityKey 优先、种子 lastTokens 兜底
 *   14  §10.2     红灯独立数组原样挂 snapshot.reds（副本——改源不串帧）
 *   15  §10.1     网关未起（schedulerStats null）：行照常、totals 全零不炸
 *   16  §10.2     确定性排序：同 name 按 key 决胜（重聚合两次行序一致）
 *   17  §10.2     差量：首帧恒全量
 *   18  §10.2     差量：无变化零流量（changed=false，帧不广播）
 *   19  §10.2     差量：行变更 upsert（只含变更行）、行消失 remove
 *   20  §29.4-18  差量：红灯新增→reds、到期消失→redsClear（行键粒度）
 *   21  §10.2     差量：totals 单独变化也算 changed（upsert 为空）
 *   22  §10.2     seq 透传单调（帧 seq 随快照递增；引擎不造号）
 *   23  §10.2     reset 清基线 → 下一 push 重发全量
 *   24  §10.2     发布器：refresh 广播帧给订阅者、返回帧、seq 从 1 起
 *   25  §10.2     发布器：无变化不广播不烧号；dispose 退订后不再广播
 *   26  §10.2     发布器：subscriberCount 计数
 *   27  §10.2     发布器：snapshot 新鲜全量（独占 seq、不动差量基线）
 *   28  §29.4-18  发布器：共享红灯板 mark → 下次 refresh 帧带红灯
 *   29  §10.2     发布器：tick 与 refresh 同义；wireFrame 观测面
 *   30  §10.1     source 抛错兜底：sessions/schedulerStats reject 不炸 refresh
 *
 * 全注入时钟 + stub sources，零真实等待、零网络；运行：npm run build 后
 * `node --test "tests/p5/＊.test.mjs"`（星号全角书写防块注释闭合，实跑用半角）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RedLightBoard } from '../../dist/taskmgr/redlight.js';
import { aggregateSnapshot } from '../../dist/taskmgr/aggregate.js';
import { DeltaEngine } from '../../dist/taskmgr/delta.js';
import { TaskPublisher } from '../../dist/taskmgr/publisher.js';

/** 注入时钟 harness：t 手动推进。 */
function clock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, time: () => t };
}

/** 六源 stub（缺省全空；overrides 覆盖）。 */
function stubSources(overrides = {}) {
  return {
    sessions: async () => [],
    schedulerStats: async () => null,
    consoleJobs: () => [],
    memStat: () => null,
    recentTokens: () => [],
    ...overrides,
  };
}

/** 会话种子便捷构造。 */
function seed(sessionId, name, extra = {}) {
  return { sessionId, name, status: 'running', parentSessionId: null, children: 0, ...extra };
}

// ================= 红灯板（§29.4-18） =================

test('§29.4-18 置红：mark 产生条目（until=t+TTL），list 可见', () => {
  const ck = clock();
  const board = new RedLightBoard({ now: ck.now });
  const e = board.mark('sess:a', 'backpressure', '429 BACKPRESSURE ×3');
  assert.equal(e.key, 'sess:a');
  assert.equal(e.reason, 'backpressure');
  assert.equal(e.t, ck.time());
  assert.equal(e.until, ck.time() + 600_000);
  assert.equal(e.detail, '429 BACKPRESSURE ×3');
  const list = board.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].key, 'sess:a');
  assert.equal(board.size(), 1);
});

test('§29.4-18 TTL 到期惰性过期：读路径顺手扫，零定时器', () => {
  const ck = clock();
  const board = new RedLightBoard({ now: ck.now });
  board.mark('sess:a', 'queue-timeout');
  ck.advance(599_999);
  assert.equal(board.list().length, 1); // 到期前沿仍可见
  ck.advance(1);
  assert.deepEqual(board.list(), []); // until <= now 即过期
  assert.equal(board.size(), 0); // 已被顺手清掉
});

test('§29.4-18 重复置红：刷新 until 不重复，t 保持首置，detail 覆盖', () => {
  const ck = clock();
  const board = new RedLightBoard({ now: ck.now });
  board.mark('sess:a', 'backpressure', '×1');
  ck.advance(60_000);
  board.mark('sess:a', 'backpressure', '×2');
  const list = board.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].t, ck.time() - 60_000); // 首置时刻
  assert.equal(list[0].until, ck.time() + 600_000); // until 已刷新
  assert.equal(list[0].detail, '×2');
  // 不传 detail 时保留旧采样文案
  board.mark('sess:a', 'backpressure');
  assert.equal(board.list()[0].detail, '×2');
});

test('§29.4-18 同 key 换 reason：单灯换语义不重复（redsClear 行键粒度无歧义）', () => {
  const ck = clock();
  const board = new RedLightBoard({ now: ck.now });
  board.mark('sess:a', 'backpressure');
  ck.advance(1000);
  board.mark('sess:a', 'queue-timeout');
  const list = board.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].reason, 'queue-timeout');
  assert.equal(list[0].until, ck.time() + 600_000);
});

test('§29.4-18 clear 撤红；缺席返回 false', () => {
  const ck = clock();
  const board = new RedLightBoard({ now: ck.now });
  board.mark('sess:a', 'backpressure');
  assert.equal(board.clear('sess:a'), true);
  assert.deepEqual(board.list(), []);
  assert.equal(board.clear('sess:a'), false);
});

test('§29.4-18 list 升序按置红时刻（稳定输出）', () => {
  const ck = clock();
  const board = new RedLightBoard({ now: ck.now });
  board.mark('sess:b', 'backpressure');
  ck.advance(10);
  board.mark('sess:a', 'queue-timeout');
  assert.deepEqual(board.list().map((e) => e.key), ['sess:b', 'sess:a']);
});

// ================= 六源聚合（§10.1/§10.2） =================

test('§10.2 session 档行：种子逐行成行、key=sess:<id>、按 name 排序、ghost→live=false', async () => {
  const sources = stubSources({
    sessions: async () => [
      seed('b', 'bravo', { status: 'idle' }),
      seed('a', 'alpha', { children: 2, parentSessionId: 'p0' }),
      seed('g', 'ghost-session', { status: 'ghost' }),
    ],
  });
  const snap = await aggregateSnapshot(sources, [], { seq: 1 });
  assert.equal(snap.full, true);
  assert.deepEqual(snap.rows.map((r) => r.name), ['alpha', 'bravo', 'ghost-session']);
  const alpha = snap.rows[0];
  assert.equal(alpha.key, 'sess:a');
  assert.equal(alpha.identityClass, 'session');
  assert.equal(alpha.sessionId, 'a');
  assert.equal(alpha.children, 2);
  assert.equal(alpha.parentSessionId, 'p0');
  assert.equal(alpha.live, true);
  assert.equal(snap.rows[2].live, false); // ghost = 已结束未归档
});

test('§10.2 可视化批：seed title/workspace 透传行（缺省 null、prefix/route 恒 null）', async () => {
  const sources = stubSources({
    sessions: async () => [
      seed('a', 'alpha', { title: '修登录 bug', workspace: 'WORKSPACE\\plugins' }),
      seed('b', 'bravo', {}), // 无 title/workspace 字段 → null
    ],
  });
  const snap = await aggregateSnapshot(sources, [], { seq: 1 });
  const a = snap.rows.find((r) => r.sessionId === 'a');
  const b = snap.rows.find((r) => r.sessionId === 'b');
  assert.equal(a.title, '修登录 bug');
  assert.equal(a.workspace, 'WORKSPACE\\plugins');
  assert.equal(b.title, null);
  assert.equal(b.workspace, null);
  // 空串同 null（防御：不往 wire 喂空串）
  const snap2 = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('c', 'charlie', { title: '', workspace: '' })],
  }), [], { seq: 2 });
  assert.equal(snap2.rows[0].title, null);
  assert.equal(snap2.rows[0].workspace, null);
  // prefix/route 档行不携带人读字段（无会话语义）
  const snap3 = await aggregateSnapshot(stubSources({
    schedulerStats: async () => ({
      upstreams: { up1: { busy: 0, sem: { current: 2 }, queues: { high: 0, normal: 0, batch: 0 } } },
      identities: { 'pfx:code-review': { inFlight: 1, queued: 0 } },
    }),
  }), [], { seq: 3 });
  const pfx = snap3.rows.find((r) => r.identityClass === 'prefix');
  assert.equal(pfx.title, null);
  assert.equal(pfx.workspace, null);
});

test('§10.2/F5 prefix/route 档行：identities 键生成、排 session 档后（prefix 再 route）', async () => {
  const sources = stubSources({
    sessions: async () => [seed('a', 'alpha')],
    schedulerStats: async () => ({
      upstreams: { up1: { busy: 0, sem: { current: 4 }, queues: { high: 0, normal: 0, batch: 0 } } },
      identities: {
        'route:up1': { inFlight: 1, queued: 2 },
        'pfx:code-review': { inFlight: 3, queued: 0 },
        'sess:a': { inFlight: 1, queued: 1 },
      },
    }),
  });
  const snap = await aggregateSnapshot(sources, [], { seq: 1 });
  assert.deepEqual(snap.rows.map((r) => [r.key, r.identityClass]), [
    ['sess:a', 'session'],
    ['pfx:code-review', 'prefix'],
    ['route:up1', 'route'],
  ]);
  const pfx = snap.rows[1];
  assert.equal(pfx.name, 'code-review');
  assert.equal(pfx.status, 'running'); // 档行恒 running（中断按钮由客户端隐藏）
  assert.equal(pfx.sessionId, null);
  assert.equal(pfx.inFlight, 3);
  assert.equal(snap.rows[2].name, 'up1');
});

test('§10.1 在途/排队：identities 命中行键用之；未命中行 0', async () => {
  const sources = stubSources({
    sessions: async () => [seed('busy', 'busy-one'), seed('idle', 'idle-one')],
    schedulerStats: async () => ({
      upstreams: { u: { busy: 2, sem: { current: 8 }, queues: { high: 0, normal: 0, batch: 0 } } },
      identities: { 'sess:busy': { inFlight: 2, queued: 3 } },
    }),
  });
  const snap = await aggregateSnapshot(sources, [], { seq: 1 });
  const byKey = new Map(snap.rows.map((r) => [r.key, r]));
  assert.equal(byKey.get('sess:busy').inFlight, 2);
  assert.equal(byKey.get('sess:busy').queued, 3);
  assert.equal(byKey.get('sess:idle').inFlight, 0);
  assert.equal(byKey.get('sess:idle').queued, 0);
});

test('§10.1 slot/totals：Σbusy/Σsem；identities 缺席时 totals 按 busy/queues 合计兜底', async () => {
  const stats = {
    upstreams: {
      a: { busy: 3, sem: { current: 10 }, queues: { high: 1, normal: 2, batch: 0 } },
      b: { busy: 1, sem: { current: 6 }, queues: { high: 0, normal: 0, batch: 4 } },
    },
  };
  const withIds = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('x', 'x')],
    schedulerStats: async () => ({ ...stats, identities: { 'sess:x': { inFlight: 2, queued: 1 } } }),
  }), [], { seq: 1 });
  const row = withIds.rows[0];
  assert.deepEqual(row.slot, { used: 4, cap: 16 }); // 每行 slot 条 = 池级合计
  // identities 在 → 在途/排队按行合计；v0.13.0 totals 附三队列合计 + per-upstream 视图
  assert.deepEqual(withIds.totals, {
    inFlight: 2, queued: 1, slotUsed: 4, slotCap: 16,
    queues: { high: 1, normal: 2, batch: 4 },
    upstreams: [
      { id: 'a', busy: 3, sem: 10, queues: { high: 1, normal: 2, batch: 0 } },
      { id: 'b', busy: 1, sem: 6, queues: { high: 0, normal: 0, batch: 4 } },
    ],
  });

  const noIds = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('x', 'x')],
    schedulerStats: async () => stats, // 无 identities：旧形状兜底
  }), [], { seq: 1 });
  assert.deepEqual(noIds.totals, {
    inFlight: 4, queued: 7, slotUsed: 4, slotCap: 16, // busy/queues 合计
    queues: { high: 1, normal: 2, batch: 4 },
    upstreams: [
      { id: 'a', busy: 3, sem: 10, queues: { high: 1, normal: 2, batch: 0 } },
      { id: 'b', busy: 1, sem: 6, queues: { high: 0, normal: 0, batch: 4 } },
    ],
  });
});

test('§10.1 v0.13.0 identityTokens：身份累计 token → 行 tokensTotal（input+output）', async () => {
  const snap = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('a', 'alpha'), seed('b', 'bravo')],
    schedulerStats: async () => ({
      upstreams: { u: { busy: 0, sem: { current: 2 }, queues: { high: 0, normal: 0, batch: 0 } } },
      identities: { 'sess:a': { inFlight: 1, queued: 0 }, 'pfx:c': { inFlight: 0, queued: 0 } },
      identityTokens: { 'sess:a': 1234, 'pfx:c': 42, 'sess:bad': -1 },
    }),
  }), [], { seq: 1 });
  const byKey = new Map(snap.rows.map((r) => [r.key, r]));
  assert.equal(byKey.get('sess:a').tokensTotal, 1234);
  assert.equal(byKey.get('sess:b').tokensTotal, null); // 无台账段 → null
  const pfx = snap.rows.find((r) => r.key === 'pfx:c');
  assert.equal(pfx.tokensTotal, 42); // prefix/route 档同样带累计
  // 负数防御：不进映射 → null
  assert.equal(byKey.get('sess:bad'), undefined); // 无此行
  // 无 identityTokens 段（旧网关）→ 全 null
  const legacy = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('a', 'alpha')],
    schedulerStats: async () => ({
      upstreams: { u: { busy: 0, sem: { current: 1 }, queues: { high: 0, normal: 0, batch: 0 } } },
    }),
  }), [], { seq: 1 });
  assert.equal(legacy.rows[0].tokensTotal, null);
});

test('§10.1 console job 并入会话行 inFlight（本地资源不占 slot 条）；未知会话跳过', async () => {
  const sources = stubSources({
    sessions: async () => [seed('a', 'alpha'), seed('b', 'bravo')],
    schedulerStats: async () => ({
      upstreams: { u: { busy: 1, sem: { current: 4 }, queues: { high: 0, normal: 0, batch: 0 } } },
      identities: { 'sess:a': { inFlight: 1, queued: 0 } },
    }),
    consoleJobs: () => [
      { sessionId: 'a', status: 'running' },
      { sessionId: 'a', status: 'queued' },
      { sessionId: 'zz', status: 'running' }, // 无此会话行：跳过不造行
    ],
  });
  const snap = await aggregateSnapshot(sources, [], { seq: 1 });
  const a = snap.rows.find((r) => r.key === 'sess:a');
  const b = snap.rows.find((r) => r.key === 'sess:b');
  assert.equal(a.inFlight, 3); // identities 1 + console 2
  assert.equal(b.inFlight, 0);
  assert.deepEqual(a.slot, { used: 1, cap: 4 }); // console 不占 LLM slot
  assert.equal(snap.rows.length, 2); // console 种子不造行
});

test('§10.2 mem 回填：session 行 bytes+limitBytes、其他档 0、无池全 0', async () => {
  const withMem = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('a', 'alpha')],
    schedulerStats: async () => ({
      upstreams: { u: { busy: 0, sem: { current: 2 }, queues: { high: 0, normal: 0, batch: 0 } } },
      identities: { 'pfx:c': { inFlight: 0, queued: 0 } },
    }),
    memStat: () => ({ sessions: { a: { bytes: 1024 } }, poolLimitBytes: 8192 }),
  }), [], { seq: 1 });
  const s = withMem.rows.find((r) => r.key === 'sess:a');
  const p = withMem.rows.find((r) => r.key === 'pfx:c');
  assert.deepEqual(s.mem, { bytes: 1024, limitBytes: 8192 });
  assert.deepEqual(p.mem, { bytes: 0, limitBytes: 0 }); // 非 session 档恒 0（wire 契约）

  const noMem = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('a', 'alpha')],
    memStat: () => null,
  }), [], { seq: 1 });
  assert.deepEqual(noMem.rows[0].mem, { bytes: 0, limitBytes: 0 });
});

test('§10.2 最近 token：recentTokens 按 identityKey 优先，种子 lastTokens 兜底，无则 null', async () => {
  const snap = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('a', 'alpha', { lastTokens: 111 }), seed('b', 'bravo')],
    recentTokens: () => [
      { identityKey: 'sess:a', tokens: 999 }, // 台账源优先
      { identityKey: 'pfx:c', tokens: 42 },
    ],
    schedulerStats: async () => ({
      upstreams: { u: { busy: 0, sem: { current: 1 }, queues: { high: 0, normal: 0, batch: 0 } } },
      identities: { 'pfx:c': { inFlight: 0, queued: 0 } },
    }),
  }), [], { seq: 1 });
  const byKey = new Map(snap.rows.map((r) => [r.key, r]));
  assert.equal(byKey.get('sess:a').lastTokens, 999);
  assert.equal(byKey.get('sess:b').lastTokens, null); // 无种子无台账
  assert.equal(byKey.get('pfx:c').lastTokens, 42);
});

test('§10.2 红灯独立数组：原样挂 snapshot.reds（副本），行与灯客户端 join', async () => {
  const ck = clock();
  const reds = [{ key: 'sess:a', reason: 'backpressure', t: ck.time(), until: ck.time() + 1 }];
  const snap = await aggregateSnapshot(stubSources({ sessions: async () => [seed('a', 'alpha')] }) , reds, { seq: 1 });
  assert.deepEqual(snap.reds, reds);
  reds[0].key = 'sess:hacked'; // 改源不串帧（聚合做了拷贝）
  assert.equal(snap.reds[0].key, 'sess:a');
  assert.equal(snap.rows[0].redDetail, undefined); // 行不吞红灯字段
});

test('§10.1 网关未起（schedulerStats null）：行照常、totals 全零不炸', async () => {
  const snap = await aggregateSnapshot(stubSources({
    sessions: async () => [seed('a', 'alpha')],
    schedulerStats: async () => null,
    consoleJobs: () => [{ sessionId: 'a', status: 'running' }],
  }), [], { seq: 7 });
  assert.equal(snap.rows.length, 1);
  assert.equal(snap.rows[0].inFlight, 1); // console 可见性仍在
  assert.deepEqual(snap.totals, {
    inFlight: 0, queued: 0, slotUsed: 0, slotCap: 0,
    queues: { high: 0, normal: 0, batch: 0 }, upstreams: [],
  });
  assert.equal(snap.seq, 7);
  assert.equal(typeof snap.ts, 'number');
});

test('§10.2 确定性排序：同 name 按 key 决胜，重聚合行序一致', async () => {
  const sources = stubSources({
    sessions: async () => [seed('2', 'same'), seed('1', 'same'), seed('0', 'same')],
  });
  const s1 = await aggregateSnapshot(sources, [], { seq: 1 });
  const s2 = await aggregateSnapshot(sources, [], { seq: 2 });
  assert.deepEqual(s1.rows.map((r) => r.key), ['sess:0', 'sess:1', 'sess:2']);
  assert.deepEqual(s1.rows.map((r) => r.key), s2.rows.map((r) => r.key));
});

// ================= 差量引擎（§10.2 零流量） =================

test('§10.2 差量首帧恒全量（reset 后同理）', () => {
  const engine = new DeltaEngine();
  const snap = { seq: 1, ts: 1, full: true, rows: [], reds: [], totals: { inFlight: 0, queued: 0, slotUsed: 0, slotCap: 0 } };
  const r = engine.push(snap);
  assert.equal(r.changed, true);
  assert.equal(r.frame.full, true);
  assert.equal(r.frame, snap); // 原样透传
  engine.reset();
  const r2 = engine.push({ ...snap, seq: 2, rows: [] });
  assert.equal(r2.frame.full, true); // reset 后重新全量
});

test('§10.2 无变化零流量：changed=false（不广播、不烧 seq 的前提）', () => {
  const engine = new DeltaEngine();
  const mk = (seq) => ({
    seq, ts: seq, full: true,
    rows: [{ key: 'sess:a', identityClass: 'session', sessionId: 'a', name: 'a', status: 'running', parentSessionId: null, children: 0, inFlight: 1, queued: 0, slot: { used: 1, cap: 4 }, mem: { bytes: 0, limitBytes: 0 }, lastTokens: null, live: true }],
    reds: [], totals: { inFlight: 1, queued: 0, slotUsed: 1, slotCap: 4 },
  });
  engine.push(mk(1));
  const r = engine.push(mk(2)); // 内容等值（seq/ts 除外）
  assert.equal(r.changed, false);
});

test('§10.2 行变更 upsert 只含变更行；行消失 remove', () => {
  const engine = new DeltaEngine();
  const row = (key, inFlight) => ({
    key, identityClass: 'session', sessionId: key.slice(5), name: key, status: 'running',
    parentSessionId: null, children: 0, inFlight, queued: 0,
    slot: { used: inFlight, cap: 4 }, mem: { bytes: 0, limitBytes: 0 }, lastTokens: null, live: true,
  });
  const totals = { inFlight: 2, queued: 0, slotUsed: 2, slotCap: 4 };
  engine.push({ seq: 1, ts: 1, full: true, rows: [row('sess:a', 1), row('sess:b', 1)], reds: [], totals });
  const r = engine.push({ seq: 2, ts: 2, full: true, rows: [row('sess:a', 2), row('sess:c', 0)], reds: [], totals });
  assert.equal(r.changed, true);
  assert.equal(r.frame.full, false);
  assert.deepEqual(r.frame.upsert.map((x) => x.key), ['sess:a', 'sess:c']);
  assert.deepEqual(r.frame.remove, ['sess:b']);
});

test('§29.4-18 差量红灯：新增→reds、到期消失→redsClear（行键粒度）', () => {
  const engine = new DeltaEngine();
  const row = { key: 'sess:a', identityClass: 'session', sessionId: 'a', name: 'a', status: 'running', parentSessionId: null, children: 0, inFlight: 0, queued: 0, slot: { used: 0, cap: 4 }, mem: { bytes: 0, limitBytes: 0 }, lastTokens: null, live: true };
  engine.push({ seq: 1, ts: 1, full: true, rows: [row], reds: [], totals: { inFlight: 0, queued: 0, slotUsed: 0, slotCap: 4 } });
  const r2 = engine.push({ seq: 2, ts: 2, full: true, rows: [row], reds: [{ key: 'sess:a', reason: 'backpressure', t: 2, until: 600002 }], totals: { inFlight: 0, queued: 0, slotUsed: 0, slotCap: 4 } });
  assert.deepEqual(r2.frame.reds.map((e) => e.key), ['sess:a']);
  assert.deepEqual(r2.frame.redsClear, []);
  const r3 = engine.push({ seq: 3, ts: 3, full: true, rows: [row], reds: [], totals: { inFlight: 0, queued: 0, slotUsed: 0, slotCap: 4 } });
  assert.deepEqual(r3.frame.reds, []);
  assert.deepEqual(r3.frame.redsClear, ['sess:a']);
});

test('§10.2 totals 单独变化也算 changed（upsert/remove 为空，带新 totals）', () => {
  const engine = new DeltaEngine();
  const totals = (used) => ({ inFlight: 0, queued: 0, slotUsed: used, slotCap: 4 });
  engine.push({ seq: 1, ts: 1, full: true, rows: [], reds: [], totals: totals(1) });
  const r = engine.push({ seq: 2, ts: 2, full: true, rows: [], reds: [], totals: totals(2) });
  assert.equal(r.changed, true);
  assert.deepEqual(r.frame.upsert, []);
  assert.deepEqual(r.frame.totals, totals(2));
});

test('§10.2 seq 透传：帧 seq 随快照单调，引擎不造号不回退', () => {
  const engine = new DeltaEngine();
  const mk = (seq, inFlight) => ({ seq, ts: seq, full: true, rows: [{ key: 'sess:a', identityClass: 'session', sessionId: 'a', name: 'a', status: 'running', parentSessionId: null, children: 0, inFlight, queued: 0, slot: { used: inFlight, cap: 4 }, mem: { bytes: 0, limitBytes: 0 }, lastTokens: null, live: true }], reds: [], totals: { inFlight, queued: 0, slotUsed: inFlight, slotCap: 4 } });
  const r1 = engine.push(mk(10, 1));
  const r2 = engine.push(mk(11, 2));
  assert.equal(r1.frame.seq, 10);
  assert.equal(r2.frame.seq, 11);
  assert.equal(r2.frame.seq > r1.frame.seq, true);
});

// ================= 发布器（§10.2 组合面） =================

test('§10.2 发布器：refresh 广播帧给订阅者、返回帧、seq 从 1 起步', async () => {
  const ck = clock();
  const publisher = new TaskPublisher({
    sources: stubSources({ sessions: async () => [seed('a', 'alpha')] }),
    now: ck.now,
  });
  const seen = [];
  const dispose = publisher.subscribe((f) => seen.push(f));
  const frame = await publisher.refresh();
  assert.equal(frame.full, true);
  assert.equal(frame.seq, 1);
  assert.equal(frame.rows[0].key, 'sess:a');
  assert.equal(seen.length, 1);
  assert.equal(seen[0], frame);
  dispose();
});

test('§10.2 发布器：无变化不广播不烧号；dispose 退订后不再收帧', async () => {
  const ck = clock();
  let sessions = [seed('a', 'alpha')];
  const publisher = new TaskPublisher({
    sources: stubSources({ sessions: async () => sessions }),
    now: ck.now,
  });
  const seen = [];
  const dispose = publisher.subscribe((f) => seen.push(f));
  await publisher.refresh(); // seq 1 全量
  assert.equal(await publisher.refresh(), null); // 零变化
  assert.equal(seen.length, 1);
  sessions = [seed('a', 'alpha'), seed('b', 'bravo')];
  const delta = await publisher.refresh();
  assert.equal(delta.full, false);
  assert.equal(delta.seq, 2); // 无变化帧没烧号
  assert.equal(seen.length, 2);
  dispose();
  sessions = [seed('a', 'alpha')];
  const afterDispose = await publisher.refresh(); // b 消失：确有变化，但已无人订阅
  assert.equal(afterDispose.full, false);
  assert.deepEqual(afterDispose.remove, ['sess:b']);
  assert.equal(seen.length, 2); // 退订后不再收帧
  assert.equal(await publisher.refresh(), null); // 基线已更新：无变化
  assert.equal(seen.length, 2);
  assert.equal(publisher.subscriberCount(), 0);
});

test('§10.2 发布器：subscriberCount 与重复退订安全', async () => {
  const publisher = new TaskPublisher({ sources: stubSources() });
  assert.equal(publisher.subscriberCount(), 0);
  const d1 = publisher.subscribe(() => {});
  assert.equal(publisher.subscriberCount(), 1);
  const d2 = publisher.subscribe(() => {});
  assert.equal(publisher.subscriberCount(), 2);
  d1();
  d1(); // 幂等
  assert.equal(publisher.subscriberCount(), 1);
  d2();
  assert.equal(publisher.subscriberCount(), 0);
});

test('§10.2 发布器：snapshot 新鲜全量（独占 seq、不动差量基线、不广播）', async () => {
  const ck = clock();
  let sessions = [seed('a', 'alpha')];
  const publisher = new TaskPublisher({
    sources: stubSources({ sessions: async () => sessions }),
    now: ck.now,
  });
  const seen = [];
  publisher.subscribe((f) => seen.push(f));
  await publisher.refresh(); // seq 1
  const snap = await publisher.snapshot();
  assert.equal(snap.full, true);
  assert.equal(snap.seq, 2); // snapshot 消耗独立号
  assert.equal(seen.length, 1); // 不广播
  sessions = [seed('a', 'alpha'), seed('b', 'bravo')];
  const delta = await publisher.refresh();
  assert.equal(delta.full, false);
  assert.equal(delta.seq, 3); // snapshot 没动差量基线：变更照常差量下发
  // 差量基于旧基线：bravo 是新增行，订阅者不会因 snapshot 漏帧
  assert.ok(delta.upsert.some((r) => r.key === 'sess:b'));
});

test('§29.4-18 发布器：共享红灯板 mark → 下次 refresh 帧带红灯', async () => {
  const ck = clock();
  const publisher = new TaskPublisher({
    sources: stubSources({ sessions: async () => [seed('a', 'alpha')] }),
    now: ck.now,
  });
  await publisher.refresh();
  publisher.redBoard.mark('sess:a', 'backpressure', '429 ×2');
  const delta = await publisher.refresh();
  assert.equal(delta.full, false);
  assert.deepEqual(delta.reds.map((e) => e.key), ['sess:a']);
  ck.advance(600_001); // TTL 过期 → redsClear
  const clear = await publisher.refresh();
  assert.deepEqual(clear.redsClear, ['sess:a']);
});

test('§10.2 发布器：tick 与 refresh 同义；wireFrame 观测面随广播推进', async () => {
  const publisher = new TaskPublisher({
    sources: stubSources({ sessions: async () => [seed('a', 'alpha')] }),
  });
  assert.equal(publisher.wireFrame(), null);
  const f1 = await publisher.tick();
  assert.equal(f1.full, true);
  assert.equal(publisher.wireFrame(), f1);
  assert.equal(await publisher.tick(), null); // 零变化
  assert.equal(publisher.wireFrame(), f1); // 观测面停在最近广播帧
});

test('§10.1 source 抛错兜底：sessions/schedulerStats reject 不炸 refresh（空值口径）', async () => {
  const publisher = new TaskPublisher({
    sources: stubSources({
      sessions: async () => { throw new Error('sessionQuery down'); },
      schedulerStats: async () => { throw new Error('gateway down'); },
    }),
  });
  const frame = await publisher.refresh();
  assert.equal(frame.full, true); // 空行全量帧——降级可见，不炸循环
  assert.deepEqual(frame.rows, []);
  assert.deepEqual(frame.totals, {
    inFlight: 0, queued: 0, slotUsed: 0, slotCap: 0,
    queues: { high: 0, normal: 0, batch: 0 }, upstreams: [],
  });
});

// ================= v0.16.0：区间峰值 Σ / usage 拆分 / EMA busy 加权 / 行级 output 拆分 =================

test('v0.16.0 totals：queuesPeak/pressurePeak Σ + outputTokensTotal/inputTokensTotal Σ（缺席语义）', async () => {
  const stats = {
    upstreams: {
      a: { busy: 2, sem: { current: 4 }, queues: { high: 1, normal: 0, batch: 1 }, queuesPeak: 5, pressurePeak: 7, usage: { inputTokens: 100, outputTokens: 30 } },
      b: { busy: 1, sem: { current: 2 }, queues: { high: 0, normal: 3, batch: 0 }, queuesPeak: 4, pressurePeak: 4, usage: { inputTokens: 50, outputTokens: 20 } },
      c: { busy: 0, sem: { current: 1 }, queues: { high: 0, normal: 0, batch: 0 } }, // 无新字段（旧 upstream 形状）
    },
  };
  const snap = await aggregateSnapshot(stubSources({ schedulerStats: async () => stats }), [], { seq: 1 });
  assert.equal(snap.totals.queuesPeak, 9, '区间峰值 Σ');
  assert.equal(snap.totals.pressurePeak, 11);
  assert.equal(snap.totals.outputTokensTotal, 50, '生成累计 Σ（usage 两列）');
  assert.equal(snap.totals.inputTokensTotal, 150);
  // 全部 upstream 无 usage → 池级拆分缺席（客户端不喂引擎）
  const noUsage = await aggregateSnapshot(stubSources({
    schedulerStats: async () => ({ upstreams: { a: stats.upstreams.c } }),
  }), [], { seq: 2 });
  assert.equal('outputTokensTotal' in noUsage.totals, false);
  assert.equal('queuesPeak' in noUsage.totals, false, '峰值 0 → 缺席');
});

test('v0.16.0 totals：estOutputTokPerSecPerSlot = EMA 的 busy 加权平均；busy=0 不加权；sampledAt 取 max', async () => {
  const stats = {
    upstreams: {
      a: { busy: 3, sem: { current: 4 }, queues: { high: 0, normal: 0, batch: 0 }, estOutputTokPerSecPerSlot: 30, estOutputTokSampledAt: 1000 },
      b: { busy: 1, sem: { current: 2 }, queues: { high: 0, normal: 0, batch: 0 }, estOutputTokPerSecPerSlot: 50, estOutputTokSampledAt: 2000 },
      c: { busy: 0, sem: { current: 2 }, queues: { high: 0, normal: 0, batch: 0 }, estOutputTokPerSecPerSlot: 999, estOutputTokSampledAt: 3000 }, // busy=0 不加权
    },
  };
  const snap = await aggregateSnapshot(stubSources({ schedulerStats: async () => stats }), [], { seq: 1 });
  assert.ok(Math.abs(snap.totals.estOutputTokPerSecPerSlot - (30 * 3 + 50 * 1) / 4) < 1e-9, '(30×3+50×1)/4 = 35');
  assert.equal(snap.totals.estOutputTokSampledAt, 3000, '新鲜度取最新喂样时刻');
  // 无 busy 加权样本 → 缺席
  const idle = await aggregateSnapshot(stubSources({
    schedulerStats: async () => ({ upstreams: { c: stats.upstreams.c } }),
  }), [], { seq: 2 });
  assert.equal('estOutputTokPerSecPerSlot' in idle.totals, false);
});

test('v0.16.0 rows：identityTokensOut → 行 tokensOutputTotal（精确行挂、归因行不挂）', async () => {
  const stats = {
    upstreams: { a: { busy: 0, sem: { current: 1 }, queues: { high: 0, normal: 0, batch: 0 } } },
    identities: { 'pfx:c': { inFlight: 0, queued: 0 } },
    identityTokens: { 'pfx:c': 1500 },
    identityTokensOut: { 'pfx:c': 500 },
  };
  const snap = await aggregateSnapshot(stubSources({
    schedulerStats: async () => stats,
    sessions: async () => [seed('s1', 'alpha', { status: 'running' })],
  }), [], { seq: 1 });
  const pfxRow = snap.rows.find((r) => r.key === 'pfx:c');
  assert.equal(pfxRow.tokensTotal, 1500);
  assert.equal(pfxRow.tokensOutputTotal, 500, 'prefix 档精确行拆出生成累计');
  const sessRow = snap.rows.find((r) => r.key === 'sess:s1');
  assert.equal(sessRow.tokensTotal, null, '无归因无精确 → 合计 null');
  assert.equal('tokensOutputTotal' in sessRow, false, '无拆分 → 字段缺席');
  // 归因行（est）只有合计：不挂 tokensOutputTotal（output 无法归因）
  const estSnap = await aggregateSnapshot(stubSources({
    schedulerStats: async () => stats,
    sessions: async () => [seed('s2', 'beta', { status: 'running' })],
    attributedTokens: () => ({ cumulative: { s2: 777 }, sharedSessionIds: new Set() }),
  }), [], { seq: 3 });
  const estRow = estSnap.rows.find((r) => r.key === 'sess:s2');
  assert.equal(estRow.tokensTotal, 777);
  assert.equal(estRow.tokensEst, true);
  assert.equal('tokensOutputTotal' in estRow, false, '归因行无 output 拆分');
});

// ================= AG-23：seq 发帧现取 + refresh 重入护栏 =================

test('AG-23 refresh 重入护栏：慢 source 在刷期间后续 refresh 返回 null（不叠风暴）', async () => {
  let resolveFirst = null;
  const gate = new Promise((resolve) => { resolveFirst = resolve; });
  let calls = 0;
  const publisher = new TaskPublisher({
    sources: {
      sessions: async () => { calls += 1; if (calls === 1) await gate; return [{ sessionId: 's1', name: 'a', status: 'running', parentSessionId: null, children: 0 }]; },
      schedulerStats: async () => null,
      attributedTokens: () => null,
      consoleJobs: () => [],
      memStat: () => null,
      recentTokens: () => [],
    },
  });
  const first = publisher.refresh();
  const second = await publisher.refresh();
  assert.equal(second, null, '在刷期间的重入直接跳过');
  resolveFirst();
  const frame = await first;
  assert.notEqual(frame, null, '首个 refresh 照常出帧');
  assert.equal(calls, 1, 'sources 只被拉了一轮（不叠并发风暴）');
});

test('AG-23 seq 发帧现取：聚合 await 窗口内 snapshot() 消耗号码不造成 seq 重复/回退', async () => {
  let resolveGate = null;
  const gate = new Promise((resolve) => { resolveGate = resolve; });
  let round = 0;
  const publisher = new TaskPublisher({
    sources: {
      sessions: async () => {
        round += 1;
        if (round === 1) await gate; // 首轮挂在 await 窗口
        return [{ sessionId: 's' + round, name: 'r' + round, status: 'running', parentSessionId: null, children: 0 }];
      },
      schedulerStats: async () => null,
      attributedTokens: () => null,
      consoleJobs: () => [],
      memStat: () => null,
      recentTokens: () => [],
    },
  });
  const slowRefresh = publisher.refresh(); // seq 占位 1，await 中
  const snap = await publisher.snapshot(); // 窗口内 snapshot 独占 1 号（#nextSeq 推进到 2）
  assert.equal(snap.seq, 1, 'snapshot 独占 1 号');
  resolveGate();
  const frame1 = await slowRefresh;
  // 旧实现：帧带 await 前捕获的 1 号 + 回写 #nextSeq=2 → 与 snapshot 撞号 1。
  // 修复：发帧时现取重戳。
  assert.equal(frame1.seq, 2, '发帧时现取（不与 await 窗口内 snapshot 撞号）');
  const frame2 = await publisher.refresh();
  assert.equal(frame2.seq, 3, '下一帧单调推进不回退');
});