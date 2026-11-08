/**
 * tokenbucket.ts — 令牌桶原语（设计书 §5.6，RPM 维度第二道限流）
 *
 * 设计条款：DESIGN.md §5.6（rate = RPM/60、突发 burst = C、与并发信号量串联
 * AND、桶空则入队）、§5.5/F13（速率域对称小 AIMD：速率域 429 时
 * rate ← max(rate×0.5, floor)；恢复按上游 Retry-After 给出的窗边界直接校准，
 * 无头时按观察到的 429 间隔估计）、§5.2（dispatch 原子双条件里的
 * bucket.tryTake()：桶空时 item 原样退回队首保留全部预算，资源只在真正
 * 放行时消费）、§5.13/R1（重试不重新等桶——桶只挡派发路径）。
 *
 * 量纲约定：本桶参数统一 tokensPerMs（token/毫秒），速率换算由调用方负责
 * （§5.6 字面 rate = RPM/60 的单位归一在上层完成——每秒请求数 ÷ 1000 即
 * tokensPerMs）。桶本身对量纲无感知，只要 now() 增量与 rate 单位一致。
 *
 * 实现定版：
 *   - 补币纯惰性：任何入口先按 elapsed × rate 补币（封顶 burst），不建
 *     setInterval；lastRefillTs 只向前单调推进（未来时间戳 = 窗口边界钉住，
 *     见 calibrateWindow；时钟回拨时 elapsed 钳 0 不回币）。
 *   - tick() 是空操作兜底钩子：供上层 250ms 循环调用（时间驱动事件源——
 *     事件驱动 pump 覆盖不到「无人来请求但币已补上」的唤醒），桶内只做
 *     补币 + 饥饿恢复判定，必要时触发注入的 onAvailable 回调；桶自己不建
 *     定时器，回调由构造注入。
 *   - tryTake() 同步原子（单线程事件循环内 check-and-consume，无 await）。
 *
 * 零依赖：不 import 任何模块；类型本地定义，架构师合并时统一收编进 types.ts。
 */

export interface TokenBucketOptions {
  /** 时钟注入（默认 Date.now；测试用假时钟保证补币精度可控）。 */
  now?: () => number;
  /**
   * 等待者唤醒回调（tick 触发）：桶从「有饥饿 take 失败」恢复到可取时调用
   * （每个饥饿期至多一次）。上层用它触发 scheduler pump 唤醒排队者。
   */
  onAvailable?: () => void;
  /** 初始币量（默认 = burst，满桶起步）。 */
  initialTokens?: number;
}

/** 观测快照（§11 stats 的限速面 / F13 速率轨迹留痕的数据源）。 */
export interface TokenBucketSnapshot {
  /** 当前速率 tokensPerMs。 */
  rate: number;
  burst: number;
  /** 当前币量（浮点，≤ burst）。 */
  tokens: number;
  /** 自上次成功 take 后是否发生过饥饿（等待者唤醒判定用）。 */
  starved: boolean;
}

/**
 * TokenBucket — 惰性补币令牌桶（§5.6）。
 *
 * calibrateWindow 语义（F13 恢复路径，两形态）：
 *   - { retryAfterMs }（有头，精确）：上游 Retry-After 直接给出窗边界——
 *     清空桶并把我方补币纪元钉到 now + retryAfterMs：边界前 elapsed 为负
 *     （钳 0）桶恒空 ⇒ 排队继续；边界起按当前速率重新补币。校准期间以
 *     setRate/applyPenalty 调速率，边界后的补币自动用新速率。
 *   - { observedIntervalMs }（无头，估计）：按观察到的相邻速率域 429 间隔
 *     估计上游配额窗长 W——语义同上形，把 W 当估计边界钉住（估计值置信
 *     低于响应头，故调用方应先 applyPenalty 削速率再校准边界）。
 *   两形态都表达「本窗口已被打穿，从（声明/估计的）边界起重新记账」；
 *   非有限/非正数输入一律整体忽略（不动桶状态）。
 *   窗宽上限（P2-C，2026-11-08）：两形态统一钳 [·, CALIBRATION_WINDOW_MAX_MS]
 *   （=10min，对齐 aimd.ts 观察间隔源上限 OBSERVED_INTERVAL_MAX_MS）——超长
 *   Retry-After（如每日配额型 86400s）若原样钉纪元，边界前 elapsed 恒负、
 *   tokens 恒 0，且 setRate/tick/纪元后移均不重置 ⇒ 该 upstream 钉死到重启、
 *   admin 热调也救不回（无进程内恢复路径）。钳位后超长窗按 10min 顶格校准，
 *   边界起照常补币；观察间隔源在 aimd 侧已先钳过一次，此处兜第二道。
 */
export class TokenBucket {
  private burst: number;
  private rate: number;
  private tokens: number;
  /** 上次补币纪元_ms；可为未来时间戳（calibrateWindow 钉边界）。 */
  private lastRefillTs: number;
  private starved = false;
  private readonly nowFn: () => number;
  private readonly onAvailable: (() => void) | undefined;

  /**
   * @param burst          桶容量 = §5.6 突发 C（并发容量），≥1
   * @param rateTokensPerMs 补币速率 tokensPerMs，≥0（0 = 只出不进）
   */
  constructor(burst: number, rateTokensPerMs: number, opts: TokenBucketOptions = {}) {
    this.burst = positiveOr(burst, 1);
    this.rate = nonNegativeOr(rateTokensPerMs, 0);
    const initial = opts.initialTokens;
    this.tokens = typeof initial === 'number' && Number.isFinite(initial)
      ? Math.min(this.burst, Math.max(0, initial))
      : this.burst;
    this.lastRefillTs = (opts.now ?? Date.now)();
    this.nowFn = opts.now ?? Date.now;
    this.onAvailable = opts.onAvailable;
  }

  /**
   * 取 1 币（§5.2 原子双条件的右支）：先惰性补币再判 ≥1；失败不消费部分
   * 累积（0.5 币时 take 失败后仍是 0.5，凑满 1 才可取）。
   */
  tryTake(): boolean {
    const now = this.nowFn();
    this.refill(now);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      this.starved = false;
      return true;
    }
    this.starved = true;
    return false;
  }

  /**
   * 直接改速率（F13 恢复的加性通道入口；也供上层配置热更）。
   * 先按旧速率把已流逝时间补完再改（改速不追溯已流逝段）；
   * 非有限/负数输入忽略。
   */
  setRate(tokensPerMs: number): void {
    if (!Number.isFinite(tokensPerMs) || tokensPerMs < 0) return;
    this.refill(this.nowFn());
    this.rate = tokensPerMs;
  }

  /**
   * 惩罚性乘减（F13：速率域 429 → rate ← max(rate × factor, floor)）。
   * 同样先补后罚；floor 允许 0（表示允许打到完全停发）；factor 由调用方
   * 保证 ≤1（恢复走 setRate/calibrateWindow，本方法只降不升——不强行钳制，
   * 原语保持通用）。
   */
  applyPenalty(factor: number, floorTokensPerMs: number): void {
    if (!Number.isFinite(factor)) return;
    this.refill(this.nowFn());
    const next = this.rate * factor;
    const floor = nonNegativeOr(floorTokensPerMs, 0);
    this.rate = Math.max(Number.isFinite(next) ? next : this.rate, floor);
  }

  /**
   * 窗口边界校准（F13 恢复路径，语义见类注释）。
   * retryAfterMs（响应头）优先于 observedIntervalMs（估计）；两者都缺/非法
   * 则整体忽略；有限正值统一钳 [·, CALIBRATION_WINDOW_MAX_MS]（P2-C：header
   * 源此前无上限，86400s 级 Retry-After 会把纪元钉到次日且无进程内恢复路径）。
   */
  calibrateWindow(window: { retryAfterMs?: number; observedIntervalMs?: number }): void {
    const raw = window.retryAfterMs ?? window.observedIntervalMs;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return;
    const waitMs = Math.min(raw, CALIBRATION_WINDOW_MAX_MS);
    this.tokens = 0;
    // 未来纪元：refill 对负 elapsed 钳 0 ⇒ 边界前桶恒空、纪元钉不被冲掉。
    this.lastRefillTs = this.nowFn() + waitMs;
  }

  /**
   * 兜底钩子（上层 250ms 循环调用，桶不建定时器）：补币 + 饥饿恢复唤醒。
   * 仅当「此前有 take 因空失败」且补币后可取时触发一次 onAvailable；
   * 从未饥饿时 tick 是真·空操作（零回调、零状态污染）。
   */
  tick(): void {
    this.refill(this.nowFn());
    if (this.starved && this.tokens >= 1) {
      this.starved = false;
      this.onAvailable?.();
    }
  }

  /** 观测快照（/scheduler/stats 的限速面）。 */
  snapshot(): TokenBucketSnapshot {
    return {
      rate: this.rate,
      burst: this.burst,
      tokens: this.tokens,
      starved: this.starved,
    };
  }

  // ---------- 内部 ----------

  /**
   * 惰性补币：仅当 now 严格晚于纪元才补（未来纪元/时钟回拨都是 no-op，
   * 保住 calibrateWindow 钉住的边界）；补完纪元前移到 now（单调推进）。
   */
  private refill(now: number): void {
    if (now > this.lastRefillTs) {
      const elapsed = now - this.lastRefillTs;
      if (this.rate > 0) {
        this.tokens = Math.min(this.burst, this.tokens + elapsed * this.rate);
      }
      this.lastRefillTs = now;
    }
  }
}

/** 数值参数兜底：非有限/非正数退默认。 */
function positiveOr(v: number, fallback: number): number {
  if (Number.isFinite(v) && v > 0) return v;
  return fallback;
}

/** 数值参数兜底：非有限/负数退默认（允许 0）。 */
function nonNegativeOr(v: number, fallback: number): number {
  if (Number.isFinite(v) && v >= 0) return v;
  return fallback;
}

/**
 * calibrateWindow 窗宽上限（P2-C，2026-11-08）：对齐 aimd.ts 观察间隔源钳位
 * OBSERVED_INTERVAL_MAX_MS=600000。本模块头注纪律「零运行时依赖（不 import）」，
 * 值就地常量同步维护（aimd 侧改值时须同改，两处各有一行互指注释）。
 */
const CALIBRATION_WINDOW_MAX_MS = 600_000;
