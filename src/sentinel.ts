/**
 * sentinel.ts — C7 持续哨兵（设计书 §11/§29.3：只告警不自愈）。
 *
 * 条款 ↔ 契约对照（DESIGN §29.3-C7 / §11）：
 *   核对面        定时（60s，可注入）核对五项：网关健康、实例数=1、接管清单 vs
 *                 实际 provider 配置、loop lag、RSS/fd
 *   告警通道      告警回调 seam（壳层桥接 stderr + AgentosBus 'sentinel' 频道 +
 *                 dsh-notify 通道——dsh-notify 接线随 P3 接管之日落，内核只出回调）
 *   纪律          **不加自愈**（自动改 baseURL 风险大于收益，§29.3 原文）
 *   语义          防抖（连续 N 次异常才告警）/ 去重（同项活跃告警不重复发）/
 *                 恢复（异常→正常边界发 resolved，恰一次）
 *
 * 实现注记（2026-10-13 重建批次）：
 *   - 定时器：链式 setTimeout 自续（非 setInterval——stop 即断链）；注入面为
 *     SentinelOptions.setTimeoutFn / clearTimeoutFn（可选；缺省全局真定时器，
 *     stop() 清理）。单测注 fake 定时器即可零真实等待。
 *   - checkOnce 独立于定时路径（定时回调内部也走它）：doctor（§31.1）手动驱动
 *     复用同一状态机——防抖/去重/恢复在手动路径同样生效。
 *   - 恢复语义跨 stop 成立：活跃告警保留在状态里，stop 后 checkOnce 探到正常
 *     仍发 resolved 恰一次。
 *   - 单项 check 抛错 = 该项异常（detail 带错误消息），绝不炸整轮核对；
 *     alert 回调抛错被吞（告警通道故障不影响核对循环）。
 *
 * 零依赖纪律：仅 node: 内置类型。
 */

/** 单项核对结果。 */
export interface SentinelCheckResult {
  /** 检查项键（gateway-health / instance-count / takeover-map / loop-lag / rss-fd）。 */
  item: string;
  ok: boolean;
  /** 人读详情（告警文案 / 恢复文案共用）。 */
  detail: string;
}

/** 哨兵核对注入面（五项全可注入；缺省项由壳层组装真实探针）。 */
export interface SentinelChecks {
  /** 网关自健康（fetch 127.0.0.1:port/__agentos/health；null=不可达）。 */
  gatewayHealth(): Promise<{ ok: boolean; detail: string }>;
  /** 实例数核对（探活复用 §5.9；>1 红灯——§31 单例是全局性的前提）。 */
  instanceCount(): Promise<{ ok: boolean; detail: string }>;
  /** 接管清单 vs 实际 provider 配置（P3 接管前恒 ok: true + 'not-taken-over'）。 */
  takeoverMap(): Promise<{ ok: boolean; detail: string }>;
  /** loop lag（SelfHealth P95 直通；超 E8 阈值即异常）。 */
  loopLag(): Promise<{ ok: boolean; detail: string }>;
  /** RSS/fd 预算。 */
  rssFd(): Promise<{ ok: boolean; detail: string }>;
}

/** 注入定时器形状（与全局 setTimeout/clearTimeout 同构）。 */
export type SentinelSetTimeout = (callback: () => void, ms: number) => unknown;
export type SentinelClearTimeout = (handle: unknown) => void;

/** 哨兵选项（注入时钟/间隔/防抖窗——单测确定性）。 */
export interface SentinelOptions {
  checks: SentinelChecks;
  /** 核对间隔 ms（缺省 60_000 = §29.3「定时（60s）」）。 */
  intervalMs?: number;
  /** 防抖：连续异常 ≥N 次才告警（缺省 2）。 */
  debounceN?: number;
  /** 告警回调（壳层桥接 stderr/总线/dsh-notify）。 */
  alert?: (entry: SentinelAlert) => void;
  now?: () => number;
  /** 注入定时器（缺省全局 setTimeout；stop() 清理）。 */
  setTimeoutFn?: SentinelSetTimeout;
  /** 注入清定时器（缺省全局 clearTimeout）。 */
  clearTimeoutFn?: SentinelClearTimeout;
}

/** 告警/恢复事件（恢复 kind='resolved'，恰一次）。 */
export interface SentinelAlert {
  kind: 'alert' | 'resolved';
  item: string;
  detail: string;
  t: number;
}

/** 五项核对清单（键 ↔ 注入面方法的固定对应）。 */
const CHECK_ITEMS: readonly { item: string; pick: (checks: SentinelChecks) => () => Promise<{ ok: boolean; detail: string }> }[] = [
  { item: 'gateway-health', pick: (c) => c.gatewayHealth },
  { item: 'instance-count', pick: (c) => c.instanceCount },
  { item: 'takeover-map', pick: (c) => c.takeoverMap },
  { item: 'loop-lag', pick: (c) => c.loopLag },
  { item: 'rss-fd', pick: (c) => c.rssFd },
];

/** 单项状态机：连续异常计数 + 活跃告警（去重闩）。 */
interface SentinelItemState {
  streak: number;
  active: SentinelAlert | null;
}

/**
 * Sentinel — 定时核对 + 防抖/去重/恢复状态机。
 * start() 幂等；stop() 后 checkOnce 仍可手动驱动（doctor 视图复用 §31.1）。
 */
export class Sentinel {
  #options: SentinelOptions;
  #running = false;
  #timer: unknown = null;
  #states = new Map<string, SentinelItemState>();

  constructor(options: SentinelOptions) {
    this.#options = options;
  }

  /** 启动定时核对（幂等；已启动返回 false）。首核在 intervalMs 之后（即时核对走 checkOnce）。 */
  start(): boolean {
    if (this.#running) return false;
    this.#running = true;
    this.#schedule();
    return true;
  }

  /** 停止（幂等；定时器清空，活跃告警保留——恢复语义跨 stop 仍成立）。 */
  stop(): void {
    this.#running = false;
    if (this.#timer !== null) {
      this.#clearTimeoutFn()(this.#timer);
      this.#timer = null;
    }
  }

  /** 手动执行一轮核对（返回五项结果；定时路径内部也走这里）。 */
  async checkOnce(): Promise<SentinelCheckResult[]> {
    const checks = this.#options.checks;
    const now = this.#now();
    const debounceN = Math.max(1, Math.floor(this.#options.debounceN ?? 2));
    const results = await Promise.all(
      CHECK_ITEMS.map(async ({ item, pick }): Promise<SentinelCheckResult> => {
        let ok = false;
        let detail: string;
        try {
          const r = await pick(checks)();
          ok = Boolean(r?.ok);
          detail = String(r?.detail ?? '');
        } catch (err) {
          detail = `check-error: ${err instanceof Error ? err.message : String(err)}`;
        }
        return { item, ok, detail };
      }),
    );
    for (const r of results) {
      const state = this.#states.get(r.item) ?? { streak: 0, active: null };
      if (r.ok) {
        state.streak = 0;
        if (state.active) {
          // 恢复边界：resolved 恰一次，闩即撤（再异常重新走防抖）
          state.active = null;
          this.#states.set(r.item, state);
          this.#emit({ kind: 'resolved', item: r.item, detail: r.detail, t: now });
        } else {
          this.#states.set(r.item, state);
        }
      } else {
        state.streak += 1;
        if (!state.active && state.streak >= debounceN) {
          state.active = { kind: 'alert', item: r.item, detail: r.detail, t: now };
          this.#states.set(r.item, state);
          this.#emit(state.active); // 去重：活跃期间不重复发
        } else {
          this.#states.set(r.item, state);
        }
      }
    }
    return results;
  }

  /** 当前活跃告警项键集（面板/doctor 消费）。 */
  activeItems(): readonly string[] {
    const items: string[] = [];
    for (const [key, state] of this.#states) {
      if (state.active) items.push(key);
    }
    return items;
  }

  // ---------- 内部 ----------

  #schedule(): void {
    if (!this.#running) return;
    this.#timer = this.#setTimeoutFn()(() => {
      this.#timer = null;
      if (!this.#running) return;
      void this.checkOnce().catch(() => {});
      this.#schedule();
    }, this.#intervalMs());
  }

  #emit(entry: SentinelAlert): void {
    try {
      this.#options.alert?.(entry);
    } catch {
      // 告警通道故障不反噬核对循环（§29.3 哨兵自身必须永远活着）
    }
  }

  #now(): number {
    return this.#options.now ? this.#options.now() : Date.now();
  }

  #intervalMs(): number {
    const v = this.#options.intervalMs;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 60_000;
  }

  #setTimeoutFn(): SentinelSetTimeout {
    return this.#options.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  }

  #clearTimeoutFn(): SentinelClearTimeout {
    return this.#options.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }
}
