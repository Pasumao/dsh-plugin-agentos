/**
 * taskmgr/attribute.ts — 会话级 token 归因引擎（v0.14.2 插件层方案）。
 *
 * 背景（2026-10-30 根因三）：pi-ai provider 走 baseURL 直连网关、不带
 * `x-deepseek-harness-session-id` ⇒ 网关身份键只有 `pfx:<sha16>`（API key 前缀哈希），
 * 与任务行会话键 `sess:<uuid>` 键空间不相交 ⇒ 会话行 tokensTotal 恒 null ⇒
 * 会话卡 tok/s / 通道矩阵每通道速率恒 0。dsh 核心不动（上游正解是 provider 带会话头），
 * 本层做**插件层尽可能**的启发式归因：
 *
 *   每帧观察 identityTokens（pfx/route 档累计）→ 与上帧基线差分得增量 →
 *   分摊给「正在运行的会话」：
 *     - 1 个运行会话 → 全额归它（tokensEst 单源，近似可信）；
 *     - N 个运行会话 → 均摊（tokensShared——面板标「共享」，不假装精确）；
 *     - 0 个运行 → 10s 粘滞窗（状态翻转空隙不丢增量；超窗丢弃，基线照常前移）。
 *   `sess:` 键原样透传不归因（未来上游带会话头时精确数据自动胜出——聚合层
 *   cumulativeOf 优先）。
 *
 * 工程纪律：
 *   - 纯逻辑零依赖（只 node: 类型），时钟注入（单测确定性；先例 aimd.ts）。
 *   - 累计回退（网关重启/身份台账驱逐重建）→ 重置该身份基线，不产生负增量。
 *   - 基线每帧无条件前移到观察值（0 运行丢增量不累积到下一帧——「丢了就是丢了」，
 *     避免陈旧增量污染后续归因）。
 *   - 会话归因累计只在增量到达时前进；会话消失（不运行且 5min 无增量）后与
 *     lastActive/shared 一并回收（AG-28 有界纪律：#cumulative 此前漏回收，
 *     长驻 Map 无限涨；代价 = 闲置会话重开面板归因累计清零，wire 上 ghost 行
 *     本就不显示，实际消费面无损）。
 */

/** 归因观察入参（每帧一次；identityTokens 来自 schedulerStats 归一化种子）。 */
export interface AttributeObservation {
  /** 身份键 → 累计 token（pfx:/route:/sess: 混装；sess: 透传不参与分摊）。 */
  identityTokens: Readonly<Record<string, number>>;
  /** 本帧运行中的会话 id 集（agents.list status==='running'）。 */
  runningSessionIds: readonly string[];
}

/** 归因快照（聚合层消费；additive——缺席字段客户端按精确值渲染）。 */
export interface AttributionSnapshot {
  /** 会话 id → 归因累计 token（只有发生过归因的会话出现）。 */
  cumulative: Readonly<Record<string, number>>;
  /** 多源共享（当帧运行会话 >1 时分摊到的会话集）——面板标「共享」。 */
  sharedSessionIds: ReadonlySet<string>;
}

/** 运行集空档粘滞窗（ms）：状态翻转间隙（tick 1s）不丢增量。 */
const STICKY_RUNNING_MS = 10_000;
/** 会话归因状态回收阈（ms）：既不运行、又 5min 无增量 → 从归因账本回收。 */
const IDLE_RECYCLE_MS = 300_000;

export class TokenAttributor {
  #now: () => number;
  /** 身份键 → 上帧累计基线。 */
  #baseline = new Map<string, number>();
  /** 会话 id → 归因累计。 */
  #cumulative = new Map<string, number>();
  /** 会话 id → 最近一次被归因（或运行中）时刻。 */
  #lastActive = new Map<string, number>();
  /** 会话 id → 最近一次分摊时是否多源共享。 */
  #shared = new Set<string>();
  /** 粘滞运行集：会话 id → 最近一次见于运行集的时刻。 */
  #stickyRunning = new Map<string, number>();

  constructor(options?: { now?: () => number }) {
    this.#now = options?.now ?? Date.now;
  }

  /**
   * 每帧观察：差分 → 分摊 → 前移基线。返回归因快照（同一对象语义下的只读视图，
   * 每帧新建，无共享可变引用）。
   */
  observe(input: AttributeObservation): AttributionSnapshot {
    const now = this.#now();
    const running = input.runningSessionIds;
    for (const sid of running) this.#stickyRunning.set(sid, now);

    // ---- 候选集 = 当前运行 ∪ 粘滞窗内最近运行 ----
    const candidates = new Set<string>(running);
    for (const [sid, at] of this.#stickyRunning) {
      if (now - at <= STICKY_RUNNING_MS) candidates.add(sid);
      else this.#stickyRunning.delete(sid);
    }

    // ---- 身份累计差分（非 sess: 键才参与分摊）----
    let delta = 0;
    for (const [key, cum] of Object.entries(input.identityTokens ?? {})) {
      const prev = this.#baseline.get(key);
      this.#baseline.set(key, cum);
      if (key.startsWith('sess:')) continue;
      if (typeof cum !== 'number' || !Number.isFinite(cum) || cum < 0) continue;
      if (prev === undefined || cum < prev) continue; // 首见/回退：立基线不产增量
      delta += cum - prev;
    }
    // 消失的身份（台账驱逐）：基线一并清（下次重现按首见处理）
    for (const key of [...this.#baseline.keys()]) {
      if (!(key in (input.identityTokens ?? {}))) this.#baseline.delete(key);
    }

    // ---- 分摊 ----
    if (delta > 0 && candidates.size > 0) {
      const ids = [...candidates].sort();
      const share = Math.floor(delta / ids.length);
      let remainder = delta - share * ids.length;
      const shared = ids.length > 1;
      if (shared) for (const sid of ids) this.#shared.add(sid);
      else for (const sid of ids) this.#shared.delete(sid);
      for (const sid of ids) {
        const add = share + (remainder > 0 ? 1 : 0);
        if (remainder > 0) remainder -= 1;
        if (add <= 0) continue;
        this.#cumulative.set(sid, (this.#cumulative.get(sid) ?? 0) + add);
        this.#lastActive.set(sid, now);
      }
    }
    for (const sid of running) {
      if (!this.#lastActive.has(sid)) this.#lastActive.set(sid, now);
    }

    // ---- 回收（有界纪律：不运行且 5min 无增量的会话状态与归因累计一并出账。
    // AG-28：#cumulative 此前永不回收（与头注「有界纪律」矛盾）——每次归因过的
    // 会话永久驻留 Map，长驻进程线性涨。回收条件 = 会话不在运行/粘滞集且 5min
    // 无增量（= 会话行已从 wire 消失的代理判定，v0.14.1 起 ghost 行不进 wire，
    // 面板不再消费该条目）。副作用：闲置 >5min 的会话重开面板归因累计清零——
    // 有界化换显示陈旧值，与头注既定设计一致。）----
    for (const [sid, at] of this.#lastActive) {
      if (!candidates.has(sid) && now - at > IDLE_RECYCLE_MS) {
        this.#lastActive.delete(sid);
        this.#shared.delete(sid);
        this.#cumulative.delete(sid);
      }
    }

    const cumulative: Record<string, number> = {};
    for (const [sid, v] of this.#cumulative) cumulative[sid] = v;
    return { cumulative, sharedSessionIds: new Set(this.#shared) };
  }
}
