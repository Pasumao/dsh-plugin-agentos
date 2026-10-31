/**
 * normalize.test.mjs — /scheduler/stats → SchedulerStatsSeed 归一化单测（v0.13.0）。
 *
 * 背景：壳层此前把端点 payload 原样透传，而顶层 identities 是身份台账快照
 * {modes, top, tracked} 不是 Record ⇒ 聚合层 per-row 在途/排队恒 0（接线 bug）。
 * normalizeSchedulerStats 把台账 top[] 摊平成 Record + 带出身份累计 token。
 *
 * 测试 ↔ 契约：src/taskmgr/normalize.ts 头注 / types.ts SchedulerStatsSeed。
 * 运行：`node --test "tests/p5/*.test.mjs"`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSchedulerStats } from '../../dist/taskmgr/normalize.js';

/** 台账快照形状（identity-ledger.ts snapshot() 产出；最小面）。 */
function ledgerPayload() {
  return {
    scheduler: { upstreams: {} },
    self: { ok: true },
    upstreams: {
      glm: {
        busy: 2,
        sem: { current: 4 },
        queues: { high: 1, normal: 0, batch: 2 },
      },
      idle: {
        busy: 0,
        sem: { current: 8 },
        queues: { high: 0, normal: 0, batch: 0 },
      },
    },
    identities: {
      modes: { hdr: 1, pfx: 1 },
      tracked: 2,
      top: [
        {
          key: 'sess:abc',
          mode: 'hdr',
          inFlight: 2,
          queued: 1,
          tokens: { input: 1000, output: 500, cacheRead: 10_000, cacheWrite: 200 },
          usageRequests: 3,
          usageAbsent: 0,
        },
        {
          key: 'pfx:cls',
          mode: 'pfx',
          inFlight: 0,
          queued: 0,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          usageRequests: 1,
          usageAbsent: 1,
        },
        { key: '', mode: 'rt', inFlight: 9, queued: 9 }, // 空 key：跳过
        'junk-string', // 非对象：跳过
      ],
    },
  };
}

test('normalize：台账 top[] → identities Record + identityTokens（input+output，缓存不计）', () => {
  const seed = normalizeSchedulerStats(ledgerPayload());
  assert.equal(seed === null, false);
  assert.deepEqual(seed.upstreams.glm, { busy: 2, sem: { current: 4 }, queues: { high: 1, normal: 0, batch: 2 } });
  assert.deepEqual(seed.identities['sess:abc'], { inFlight: 2, queued: 1 });
  assert.deepEqual(seed.identities['pfx:cls'], { inFlight: 0, queued: 0 });
  assert.equal(seed.identities[''], undefined); // 空 key 不收
  // 累计 token = input+output（cacheRead/cacheWrite 不计——面板口径「净生成+输入」）
  assert.equal(seed.identityTokens['sess:abc'], 1500);
  // 全零 tokens 不进映射（>0 判据——0 与「无数据」同视）
  assert.equal(seed.identityTokens['pfx:cls'], undefined);
  assert.deepEqual(Object.keys(seed.identityTokens), ['sess:abc']);
});

test('normalize：identities 已是 Record（防御旧形状/旧测试）→ 逐条收敛', () => {
  const seed = normalizeSchedulerStats({
    upstreams: {},
    identities: {
      'sess:x': { inFlight: 3, queued: 4, tokens: { input: 10, output: 5 } },
      bad: 'not-an-object', // 跳过
    },
  });
  assert.deepEqual(seed.identities['sess:x'], { inFlight: 3, queued: 4 });
  assert.equal(seed.identities.bad, undefined);
  assert.equal(seed.identityTokens['sess:x'], 15);
});

test('normalize：缺字段/类型漂移全收敛为 0，不抛（§12 防御纪律）', () => {
  const seed = normalizeSchedulerStats({
    upstreams: {
      a: { busy: '3', sem: {}, queues: null }, // busy 非数→0；sem 无 current→0；queues null→三级 0
      b: null, // 非 Object：跳过
      c: { busy: 1, sem: { current: 2.7 }, queues: { high: -1 } }, // 非负整数外口径：nonNegFinite 收 2.7? 不——浮点收，-1 → 0
    },
    identities: { modes: {} }, // 无 top[] 且非 Record 条目形状 → Record 路径空收敛
  });
  assert.deepEqual(seed.upstreams.a, { busy: 0, sem: { current: 0 }, queues: { high: 0, normal: 0, batch: 0 } });
  assert.equal(seed.upstreams.b, undefined);
  assert.equal(seed.upstreams.c.busy, 1);
  assert.equal(seed.upstreams.c.sem.current, 2.7);
  assert.equal(seed.upstreams.c.queues.high, 0);
  assert.deepEqual(seed.identities, {});
  assert.deepEqual(seed.identityTokens, {});
});

test('normalize：真机形状（upstreams 嵌在 scheduler.upstreams，无顶层键）→ 照常收敛（v0.14.0 接线修复回归）', () => {
  // 2026-10-25 真机 /scheduler/stats 实测形状（顶层无 upstreams 键；identities 为台账快照）：
  // 面板「网关未运行」假警根因——v0.13.0 只读顶层 upstreams 恒 miss ⇒ slotCap 恒 0。
  const live = {
    scheduler: {
      upstreams: {
        'glm-main': {
          busy: 0,
          sem: 4, // 注意：真机 sem 是**数字**（health 直通），非 {current}——仍收敛为 current:0? 见下一断言
          queues: { high: 0, normal: 0, batch: 0 },
        },
      },
    },
    identities: { modes: {}, top: [], tracked: 0 },
  };
  const seed = normalizeSchedulerStats(live);
  assert.equal(seed === null, false);
  // 真机 statsSnapshot 产出 `sem: 4`（数字）→ 收敛为 {current: 4}（v0.14.0 修复：
  // 旧实现只认对象形状 → current 恒 0，即使找到 upstreams 也摆不出核数）
  assert.deepEqual(seed.upstreams['glm-main'], { busy: 0, sem: { current: 4 }, queues: { high: 0, normal: 0, batch: 0 } });
  assert.deepEqual(seed.identities, {});

  // 嵌套 + sem 对象形状（statsSnapshot 真实产出）：upstreams 从 scheduler.upstreams 收敛
  const nested = {
    scheduler: {
      upstreams: {
        glm: { busy: 1, sem: { current: 6 }, queues: { high: 0, normal: 2, batch: 0 } },
      },
    },
    identities: { modes: {}, top: [{ key: 'sess:live', inFlight: 1, queued: 2, tokens: { input: 10, output: 20 } }], tracked: 1 },
  };
  const seed2 = normalizeSchedulerStats(nested);
  assert.deepEqual(seed2.upstreams.glm, { busy: 1, sem: { current: 6 }, queues: { high: 0, normal: 2, batch: 0 } });
  assert.deepEqual(seed2.identities['sess:live'], { inFlight: 1, queued: 2 });
  assert.equal(seed2.identityTokens['sess:live'], 30);
});

test('normalize：payload 非 Object → null（调用方按网关未起兜底）', () => {
  assert.equal(normalizeSchedulerStats(null), null);
  assert.equal(normalizeSchedulerStats(undefined), null);
  assert.equal(normalizeSchedulerStats('nope'), null);
  assert.equal(normalizeSchedulerStats([1, 2]), null);
  // 空 Object：空种子（非 null——端点在场；identities/identityTokens 恒落键）
  assert.deepEqual(normalizeSchedulerStats({}), { upstreams: {}, identities: {}, identityTokens: {} });
});

// ---------- v0.16.0：区间峰值 / usage 两列 / 生成速率 EMA 透出（additive，缺席不挂键） ----------

test('normalize v0.16.0：queuesPeak/pressurePeak/usage/est 透出 + identityTokensOut 拆分（生成口径）', () => {
  const raw = ledgerPayload();
  raw.upstreams.glm.queuesPeak = 9;
  raw.upstreams.glm.pressurePeak = 12;
  raw.upstreams.glm.usage = { inputTokens: 272732, outputTokens: 30513, cacheReadTokens: 3797760, cacheWriteTokens: 0, totalTokens: 100, requests: 150, usageAbsent: 0 };
  raw.upstreams.glm.estOutputTokPerSecPerSlot = 33.5;
  raw.upstreams.glm.estOutputTokSamples = 150;
  raw.upstreams.glm.estOutputTokSampledAt = 1730000000000;
  raw.scheduler.identities = raw.identities; // 两级回退：顶层优先，缺席读 scheduler.identities
  delete raw.identities;
  const seed = normalizeSchedulerStats(raw);
  // additive 透出（原字段不动）
  assert.equal(seed.upstreams.glm.queuesPeak, 9);
  assert.equal(seed.upstreams.glm.pressurePeak, 12);
  assert.deepEqual(seed.upstreams.glm.usage, { inputTokens: 272732, outputTokens: 30513 });
  assert.equal(seed.upstreams.glm.estOutputTokPerSecPerSlot, 33.5);
  assert.equal(seed.upstreams.glm.estOutputTokSampledAt, 1730000000000);
  // idle upstream 无新字段 → 不挂键（缺席语义，exactOptionalPropertyTypes 纪律）
  assert.equal('queuesPeak' in seed.upstreams.idle, false);
  assert.equal('usage' in seed.upstreams.idle, false);
  // identityTokensOut：output 列拆分（input+output 合计照旧）
  assert.equal(seed.identityTokens['sess:abc'], 1500);
  assert.equal(seed.identityTokensOut['sess:abc'], 500);
  assert.equal('pfx:cls' in (seed.identityTokensOut ?? {}), false, 'output=0 → 不挂');
});

test('normalize v0.16.0：新字段防御——非法值/旧网关形状一律收敛缺席', () => {
  const raw = {
    upstreams: {
      glm: {
        busy: 1, sem: 4, queues: { high: 0, normal: 0, batch: 0 },
        queuesPeak: -5,            // 负数 → 不挂
        pressurePeak: NaN,         // 非法 → 不挂
        usage: { inputTokens: 'x', outputTokens: 10 }, // 半边非法 → 整段不挂
        estOutputTokPerSecPerSlot: Infinity, // 非法 → 不挂
        estOutputTokSampledAt: -1, // 非法 → 不挂
      },
    },
    identities: { modes: {}, top: [{ key: 'pfx:a', inFlight: 0, queued: 0, tokens: { output: 'bad' } }] },
  };
  const seed = normalizeSchedulerStats(raw);
  assert.equal('queuesPeak' in seed.upstreams.glm, false);
  assert.equal('pressurePeak' in seed.upstreams.glm, false);
  assert.equal('usage' in seed.upstreams.glm, false);
  assert.equal('estOutputTokPerSecPerSlot' in seed.upstreams.glm, false);
  assert.equal('estOutputTokSampledAt' in seed.upstreams.glm, false);
  assert.equal('identityTokensOut' in seed, false, '无有效 output → identityTokensOut 缺席');
  // 空种子形状不变（identityTokensOut 只在有值时挂键）
  assert.deepEqual(normalizeSchedulerStats({}), { upstreams: {}, identities: {}, identityTokens: {} });
});
