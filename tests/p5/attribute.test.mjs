/**
 * attribute.test.mjs — v0.14.2 会话级 token 归因引擎 + 聚合回退接线单测
 *
 * 测试 ↔ 设计条款对照（src/taskmgr/attribute.ts 文件头 / aggregate.ts v0.14.2 段）：
 *   1   首见身份立基线不产增量（不把历史累计当增量归因）
 *   2   单运行会话：增量全额归它（est 单源、非 shared）
 *   3   双运行会话：均摊（余数从排序首位起 +1）、两者标 shared
 *   4   0 运行：10s 粘滞窗内仍归因（状态翻转空隙不丢增量）
 *   5   0 运行且超粘滞窗：增量丢弃、基线照常前移（不累积到下一帧）
 *   6   累计回退（网关重启/台账重建）：重置基线不产生负增量
 *   7   sess: 键透传不参与分摊（未来上游带会话头时精确数据不被双计）
 *   8   身份从观察中消失：基线清除，重现按首见处理
 *   9   aggregate 接线：会话行 tokensTotal 回退归因值 + tokensEst 标记；
 *       tokensShared 仅多源共享时出现
 *   10  aggregate 接线：精确台账（identityTokens[sess:]）存在时归因值不覆盖
 *   11  aggregate 接线：无归因源（旧壳层）时行为与 v0.14.1 一致（null）
 *
 * 全注入时钟，零等待零网络；运行：npm run build 后
 * `node --test "tests/p5/＊.test.mjs"`（星号全角书写防块注释闭合）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenAttributor } from '../../dist/taskmgr/attribute.js';
import { aggregateSnapshot } from '../../dist/taskmgr/aggregate.js';

function clock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, time: () => t };
}

test('首见身份立基线不产增量（历史累计不归因）', () => {
  const ck = clock();
  const a = new TokenAttributor({ now: ck.now });
  const s1 = a.observe({ identityTokens: { 'pfx:x': 50_000 }, runningSessionIds: ['s1'] });
  assert.equal(s1.cumulative['s1'], undefined); // 首见 0 增量
});

test('单运行会话：增量全额归它（est 非 shared）', () => {
  const ck = clock();
  const a = new TokenAttributor({ now: ck.now });
  a.observe({ identityTokens: { 'pfx:x': 1_000 }, runningSessionIds: ['s1'] });
  ck.advance(1_000);
  const s2 = a.observe({ identityTokens: { 'pfx:x': 1_500 }, runningSessionIds: ['s1'] });
  assert.equal(s2.cumulative['s1'], 500);
  assert.equal(s2.sharedSessionIds.has('s1'), false);
});

test('双运行会话：均摊 + 余数 + shared 标记', () => {
  const ck = clock();
  const a = new TokenAttributor({ now: ck.now });
  a.observe({ identityTokens: { 'pfx:x': 0 }, runningSessionIds: ['sB', 'sA'] });
  ck.advance(1_000);
  const s2 = a.observe({ identityTokens: { 'pfx:x': 101 }, runningSessionIds: ['sA', 'sB'] });
  assert.equal(s2.cumulative['sA'], 51); // 排序首位吃余数
  assert.equal(s2.cumulative['sB'], 50);
  assert.equal(s2.sharedSessionIds.has('sA'), true);
  assert.equal(s2.sharedSessionIds.has('sB'), true);
  // 粘滞窗内（sB 上次见运行后 <10s）：sB 仍是候选 → 继续均摊
  ck.advance(1_000);
  const s2b = a.observe({ identityTokens: { 'pfx:x': 201 }, runningSessionIds: ['sA'] });
  assert.equal(s2b.cumulative['sA'], 101); // 51 + 50（delta 100 均摊）
  assert.equal(s2b.cumulative['sB'], 100); // 50 + 50
  // 超粘滞窗后回到单会话：shared 标记清除（单源估读）
  ck.advance(9_500);
  const s3 = a.observe({ identityTokens: { 'pfx:x': 301 }, runningSessionIds: ['sA'] });
  assert.equal(s3.cumulative['sA'], 201); // 101 + 100 全额
  assert.equal(s3.sharedSessionIds.has('sA'), false);
});

test('0 运行：粘滞窗（10s）内仍归因', () => {
  const ck = clock();
  const a = new TokenAttributor({ now: ck.now });
  a.observe({ identityTokens: { 'pfx:x': 0 }, runningSessionIds: ['s1'] });
  ck.advance(9_000);
  const s2 = a.observe({ identityTokens: { 'pfx:x': 700 }, runningSessionIds: [] }); // 状态翻转空隙
  assert.equal(s2.cumulative['s1'], 700);
});

test('0 运行且超粘滞窗：增量丢弃、基线前移（不累积污染后续帧）', () => {
  const ck = clock();
  const a = new TokenAttributor({ now: ck.now });
  a.observe({ identityTokens: { 'pfx:x': 0 }, runningSessionIds: ['s1'] });
  ck.advance(11_000);
  const s2 = a.observe({ identityTokens: { 'pfx:x': 900 }, runningSessionIds: [] });
  assert.equal(s2.cumulative['s1'], undefined); // 丢弃
  ck.advance(1_000);
  const s3 = a.observe({ identityTokens: { 'pfx:x': 1_000 }, runningSessionIds: ['s1'] });
  assert.equal(s3.cumulative['s1'], 100); // 只归因新帧增量，陈旧 900 不回魂
});

test('累计回退（网关重启）：重置基线不产生负增量', () => {
  const ck = clock();
  const a = new TokenAttributor({ now: ck.now });
  a.observe({ identityTokens: { 'pfx:x': 5_000 }, runningSessionIds: ['s1'] });
  ck.advance(1_000);
  a.observe({ identityTokens: { 'pfx:x': 6_000 }, runningSessionIds: ['s1'] });
  ck.advance(1_000);
  const s3 = a.observe({ identityTokens: { 'pfx:x': 100 }, runningSessionIds: ['s1'] }); // 重启后
  assert.equal(s3.cumulative['s1'], 1_000); // 无负贡献
  ck.advance(1_000);
  const s4 = a.observe({ identityTokens: { 'pfx:x': 300 }, runningSessionIds: ['s1'] });
  assert.equal(s4.cumulative['s1'], 1_200); // 新基线起算
});

test('sess: 键透传不参与分摊（精确数据不被双计）', () => {
  const ck = clock();
  const a = new TokenAttributor({ now: ck.now });
  a.observe({ identityTokens: { 'sess:s1': 0, 'pfx:x': 0 }, runningSessionIds: ['s1'] });
  ck.advance(1_000);
  const s2 = a.observe({ identityTokens: { 'sess:s1': 999, 'pfx:x': 100 }, runningSessionIds: ['s1'] });
  assert.equal(s2.cumulative['s1'], 100); // 只收 pfx 增量
});

test('身份从观察中消失：基线清除，重现按首见处理', () => {
  const ck = clock();
  const a = new TokenAttributor({ now: ck.now });
  a.observe({ identityTokens: { 'pfx:x': 1_000 }, runningSessionIds: ['s1'] });
  ck.advance(1_000);
  a.observe({ identityTokens: {}, runningSessionIds: ['s1'] }); // 台账驱逐
  ck.advance(1_000);
  const s3 = a.observe({ identityTokens: { 'pfx:x': 50_000 }, runningSessionIds: ['s1'] });
  assert.equal(s3.cumulative['s1'], undefined); // 重现按首见，不回魂 49_000
});

// ================= aggregate 接线（归因回退 + 标记） =================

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

test('aggregate：会话行 tokensTotal 回退归因值 + tokensEst/tokensShared 标记', async () => {
  const sources = stubSources({
    sessions: async () => [{ sessionId: 's1', name: 'n1', status: 'running', parentSessionId: null, children: 0 }],
    attributedTokens: () => ({ cumulative: { s1: 4_321 }, sharedSessionIds: new Set(['s1']) }),
  });
  const snap = await aggregateSnapshot(sources, [], { seq: 1 });
  const row = snap.rows.find((r) => r.key === 'sess:s1');
  assert.equal(row.tokensTotal, 4_321);
  assert.equal(row.tokensEst, true);
  assert.equal(row.tokensShared, true);
});

test('aggregate：精确台账（identityTokens[sess:]）存在时归因值不覆盖', async () => {
  const sources = stubSources({
    sessions: async () => [{ sessionId: 's1', name: 'n1', status: 'running', parentSessionId: null, children: 0 }],
    schedulerStats: async () => ({
      upstreams: {},
      identityTokens: { 'sess:s1': 100 },
    }),
    attributedTokens: () => ({ cumulative: { s1: 4_321 }, sharedSessionIds: new Set() }),
  });
  const snap = await aggregateSnapshot(sources, [], { seq: 1 });
  const row = snap.rows.find((r) => r.key === 'sess:s1');
  assert.equal(row.tokensTotal, 100); // 精确胜出
  assert.equal(row.tokensEst, undefined); // 无估读标记
});

test('aggregate：归因单源（非 shared）时只带 tokensEst；无归因源行为与 v0.14.1 一致', async () => {
  const single = await aggregateSnapshot(stubSources({
    sessions: async () => [{ sessionId: 's1', name: 'n1', status: 'idle', parentSessionId: null, children: 0 }],
    attributedTokens: () => ({ cumulative: { s1: 7 }, sharedSessionIds: new Set() }),
  }), [], { seq: 1 });
  const row1 = single.rows.find((r) => r.key === 'sess:s1');
  assert.equal(row1.tokensTotal, 7);
  assert.equal(row1.tokensEst, true);
  assert.equal(row1.tokensShared, undefined);
  const legacy = await aggregateSnapshot(stubSources({
    sessions: async () => [{ sessionId: 's1', name: 'n1', status: 'idle', parentSessionId: null, children: 0 }],
  }), [], { seq: 1 });
  const row2 = legacy.rows.find((r) => r.key === 'sess:s1');
  assert.equal(row2.tokensTotal, null);
  assert.equal(row2.tokensEst, undefined);
});

// ================= aggregate 在途归因（核心变绿接线面） =================

const upBusy = (busy) => ({ upstreams: { 'glm-main': { busy, sem: { current: 4 }, queues: { high: 0, normal: 0, batch: 0 } } } });

test('在途归因：单 running 会话吃满剩余 busy（inFlightEst 标记）', async () => {
  const snap = await aggregateSnapshot(stubSources({
    sessions: async () => [{ sessionId: 's1', name: 'n1', status: 'running', parentSessionId: null, children: 0 }],
    schedulerStats: async () => upBusy(2),
  }), [], { seq: 1 });
  const row = snap.rows.find((r) => r.key === 'sess:s1');
  assert.equal(row.inFlight, 2);
  assert.equal(row.inFlightEst, true);
  assert.equal(snap.totals.slotUsed, 2);
});

test('在途归因：双 running 分摊（稳定序轮询）、idle 会话不吃', async () => {
  const snap = await aggregateSnapshot(stubSources({
    sessions: async () => [
      { sessionId: 'sb', name: 'b', status: 'running', parentSessionId: null, children: 0 },
      { sessionId: 'sa', name: 'a', status: 'running', parentSessionId: null, children: 0 },
      { sessionId: 'si', name: 'i', status: 'idle', parentSessionId: null, children: 0 },
    ],
    schedulerStats: async () => upBusy(3),
  }), [], { seq: 1 });
  const by = (sid) => snap.rows.find((r) => r.key === 'sess:' + sid);
  assert.equal(by('sa').inFlight, 2); // key 稳定序 sa < sb，轮询 1+1 后剩 1 归 sa
  assert.equal(by('sa').inFlightEst, true);
  assert.equal(by('sb').inFlight, 1);
  assert.equal(by('si').inFlight, 0); // idle 不吃
  assert.equal(by('si').inFlightEst, undefined);
});

test('在途归因：精确 sess: 身份占位优先，归因池扣减不双计', async () => {
  const snap = await aggregateSnapshot(stubSources({
    sessions: async () => [
      { sessionId: 'exact', name: 'e', status: 'running', parentSessionId: null, children: 0 },
      { sessionId: 'est', name: 's', status: 'running', parentSessionId: null, children: 0 },
    ],
    schedulerStats: async () => ({
      upstreams: upBusy(3).upstreams,
      identities: { 'sess:exact': { inFlight: 1, queued: 0 }, 'pfx:x': { inFlight: 2, queued: 0 } },
    }),
  }), [], { seq: 1 });
  const by = (sid) => snap.rows.find((r) => r.key === 'sess:' + sid);
  assert.equal(by('exact').inFlight, 1); // 精确
  assert.equal(by('exact').inFlightEst, undefined);
  assert.equal(by('est').inFlight, 2); // pool = 3 − 1 = 2
  assert.equal(by('est').inFlightEst, true);
});

test('在途归因：网关未起（stats null）不改行（全 0，无标记）', async () => {
  const snap = await aggregateSnapshot(stubSources({
    sessions: async () => [{ sessionId: 's1', name: 'n1', status: 'running', parentSessionId: null, children: 0 }],
  }), [], { seq: 1 });
  const row = snap.rows.find((r) => r.key === 'sess:s1');
  assert.equal(row.inFlight, 0);
  assert.equal(row.inFlightEst, undefined);
});
