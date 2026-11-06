/**
 * taskmgr/normalize.ts — /scheduler/stats 原始 payload → SchedulerStatsSeed 归一化
 * （v0.13.0；壳层 schedulerStats() 消费）。
 *
 * 背景（接线 bug 修复）：v0.7.0 重建以来壳层把 /scheduler/stats 原样透传给聚合层，
 * 而端点顶层 identities 是身份台账快照 `{ modes, top: IdentityView[], tracked }`
 * **不是** Record——聚合层按 `identities[key]` 查找恒 miss ⇒ per-row 在途/排队
 * 恒 0（会话态「就绪/运行中」的流量信号失真，面板只能靠 agent status 兜底）。
 * 本层把台账 top[] 摊平成 Record，并顺手带出身份累计 token（input+output；v0.16.0
 * 起同步拆出 output 列——生成口径，面板 tok/s 1657→167 口径修正批）供客户端 tok/s
 * 差分；upstreams 侧同步透出区间峰值（queuesPeak/pressurePeak，消 1Hz 采样混叠）、
 * usage 两列与生成速率 EMA（estOutputTokPerSecPerSlot，全部 additive 缺席不挂键）。
 *
 * 防御性纪律：网关是新是旧、形状怎么漂，本层**绝不抛**——字段缺失/类型不符一律
 * 按缺省收敛（stats 源在聚合层有 null 兜底，这里炸了等于白修）。
 * 零依赖纪律：仅 node: 内置类型；不 import 内核其他模块。
 */
import type { SchedulerStatsSeed } from './types.js';

/** 台账单身份视图的最小消费面（IdentityView 字段子集）。 */
interface LedgerTopEntry {
  key?: unknown;
  inFlight?: unknown;
  queued?: unknown;
  tokens?: unknown;
}

/** 累计 token 视图的最小消费面（canonical 四列，取 input+output）。 */
interface LedgerTokens {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** 非负有限数（token/计数口径；NaN/负数/Infinity 一律不算）。 */
function nonNegFinite(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** 台账 tokens 四列 → input+output 合计（缓存读写不计——面板口径「净生成+输入」）。 */
function tokensTotalOf(t: unknown): number | null {
  if (!isObj(t)) return null;
  const tok = t as LedgerTokens;
  const input = nonNegFinite(tok.input) ?? 0;
  const output = nonNegFinite(tok.output) ?? 0;
  return input + output;
}

/**
 * v0.16.0 Bug B：台账 tokens 四列 → output 列（**生成**口径）。input+output 合计
 * 把 prompt 输入（≈9× 于 output）算进速率差分，面板 tok/s 恒虚高一个量级
 * （实测 1657 vs 真实生成 167）；output 列拆出后客户端 headline 只吃生成累计。
 * output 缺列/非法 → null（调用方不给该身份拆分，客户端回退合计口径）。
 */
function tokensOutputOf(t: unknown): number | null {
  if (!isObj(t)) return null;
  return nonNegFinite((t as LedgerTokens).output);
}

/** identities 段归一化：台账快照（top[]）→ Record；已是 Record（防御旧形状/旧测试）
 *  原样收敛；不认识的形状 → 空 Record（聚合层按 identities 缺席语义兜底）。
 *  两键恒落（消费方可直读，形状稳定）。
 *  v0.16.0：identityTokensOut 同步拆出（output 列——生成口径，行级 tok/s 修正源）。 */
function normalizeIdentities(
  raw: unknown,
): { identities: Record<string, { inFlight: number; queued: number }>; identityTokens: Record<string, number>; identityTokensOut: Record<string, number> } {
  const identityTokens: Record<string, number> = {};
  const identityTokensOut: Record<string, number> = {};
  if (!isObj(raw)) return { identities: {}, identityTokens, identityTokensOut };
  // 形状 A：台账快照 { modes, top: LedgerTopEntry[], tracked }
  if (Array.isArray(raw.top)) {
    const identities: Record<string, { inFlight: number; queued: number }> = {};
    for (const e of raw.top as LedgerTopEntry[]) {
      if (!isObj(e) || typeof e.key !== 'string' || e.key === '') continue;
      const inFlight = nonNegFinite(e.inFlight);
      const queued = nonNegFinite(e.queued);
      identities[e.key] = { inFlight: inFlight ?? 0, queued: queued ?? 0 };
      const tokens = tokensTotalOf(e.tokens);
      if (tokens !== null && tokens > 0) identityTokens[e.key] = tokens;
      const out = tokensOutputOf(e.tokens);
      if (out !== null && out > 0) identityTokensOut[e.key] = out;
    }
    return { identities, identityTokens, identityTokensOut };
  }
  // 形状 B：已是 Record（逐条收敛，缺字段补 0）。台账保留键（modes/tracked——
  // 快照形状 B 出现即说明 top 键被吃掉，别把台账元数据当身份键）跳过。
  const identities: Record<string, { inFlight: number; queued: number }> = {};
  for (const key of Object.keys(raw)) {
    if (key === 'modes' || key === 'tracked') continue;
    const v = raw[key];
    if (!isObj(v)) continue;
    identities[key] = { inFlight: nonNegFinite(v.inFlight) ?? 0, queued: nonNegFinite(v.queued) ?? 0 };
    const tokens = tokensTotalOf(v.tokens);
    if (tokens !== null && tokens > 0) identityTokens[key] = tokens;
    const out = tokensOutputOf(v.tokens);
    if (out !== null && out > 0) identityTokensOut[key] = out;
  }
  return { identities, identityTokens, identityTokensOut };
}

/**
 * 归一化入口：/scheduler/stats 原始 JSON → SchedulerStatsSeed。
 * upstreams 取键（v0.14.0 接线修复）：真机端点把 upstreams 嵌在 `scheduler.upstreams`
 * （statsSnapshot 的分组壳），v0.13.0 只读顶层 `upstreams` 恒 miss ⇒ slotCap 恒 0 ⇒
 * 面板「网关未运行」假警（网关明明在跑）。现两级回退：顶层 `upstreams`（旧 fixture/
 * 旧形状）优先，缺席则读 `scheduler.upstreams`（真机形状）；identities 同款两级
 * （顶层台账快照优先，缺席读 scheduler.identities）。
 * upstreams 逐条收敛（busy/sem.current/queues 三级队列，缺字段按 0）；
 * identities/identityTokens 见 normalizeIdentities；payload 非 Object → null
 * （调用方按「网关未起」兜底）。
 */
export function normalizeSchedulerStats(raw: unknown): SchedulerStatsSeed | null {
  if (!isObj(raw)) return null;
  const upstreams: SchedulerStatsSeed['upstreams'] = {};
  const sched: Record<string, unknown> = isObj(raw.scheduler) ? raw.scheduler : {};
  const upstreamsRaw = isObj(raw.upstreams) ? raw.upstreams : isObj(sched.upstreams) ? sched.upstreams : null;
  if (upstreamsRaw !== null) {
    for (const id of Object.keys(upstreamsRaw)) {
      const u = upstreamsRaw[id];
      if (!isObj(u)) continue;
      const busy = nonNegFinite(u.busy) ?? 0;
      // sem 两形状（v0.14.0）：真机 statsSnapshot 产出 `sem: 4`（数字，u.sem.current
      // 在快照层已摊平）；内部 seed 形状为 `sem: {current: 4}`。两种都收。
      const semCurrent = isObj(u.sem)
        ? nonNegFinite((u.sem as Record<string, unknown>).current)
        : nonNegFinite(u.sem);
      const q = isObj(u.queues) ? (u.queues as Record<string, unknown>) : {};
      // v0.16.0 additive：区间峰值（秒桶环形）+ usage 两列 + 生成速率 EMA——
      // 全部缺席即不挂键（旧网关/无数据形状零污染；exactOptionalPropertyTypes 纪律）。
      const queuesPeak = nonNegFinite(u.queuesPeak);
      const pressurePeak = nonNegFinite(u.pressurePeak);
      const usageRaw = isObj(u.usage) ? (u.usage as Record<string, unknown>) : null;
      const usageIn = usageRaw === null ? null : nonNegFinite(usageRaw.inputTokens);
      const usageOut = usageRaw === null ? null : nonNegFinite(usageRaw.outputTokens);
      const estRate = nonNegFinite(u.estOutputTokPerSecPerSlot);
      const estAt = nonNegFinite(u.estOutputTokSampledAt);
      upstreams[id] = {
        busy,
        sem: { current: semCurrent ?? 0 },
        queues: {
          high: nonNegFinite(q.high) ?? 0,
          normal: nonNegFinite(q.normal) ?? 0,
          batch: nonNegFinite(q.batch) ?? 0,
        },
        ...(queuesPeak !== null ? { queuesPeak } : {}),
        ...(pressurePeak !== null ? { pressurePeak } : {}),
        ...(usageIn !== null && usageOut !== null ? { usage: { inputTokens: usageIn, outputTokens: usageOut } } : {}),
        ...(estRate !== null ? { estOutputTokPerSecPerSlot: estRate } : {}),
        ...(estAt !== null ? { estOutputTokSampledAt: estAt } : {}),
      };
    }
  }
  const { identities, identityTokens, identityTokensOut } = normalizeIdentities(
    raw.identities !== undefined ? raw.identities : sched.identities,
  );
  const seed: SchedulerStatsSeed = { upstreams: {}, identities, identityTokens };
  if (Object.keys(identityTokensOut).length > 0) seed.identityTokensOut = identityTokensOut;
  for (const [id, u] of Object.entries(upstreams)) seed.upstreams[id] = u;
  return seed;
}
