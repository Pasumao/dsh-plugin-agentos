/**
 * aimd.ts — AIMD 三通道自适应并发控制器 + 429 归因 + RPM 域对称小 AIMD 决策策略
 *
 * 设计条款：DESIGN.md §5.5（三通道伪码 / TTFT 量纲与采样口径 / 双条件门控 /
 * 429 归因规则 / RPM 域对称小 AIMD（F13）/ minC=1,maxC=配置上限 / 容量轨迹留痕）、
 * §5.6（令牌桶衔接——本模块只产出决策，罚与恢复校准经 TokenRateControl 最小接口
 * 交令牌桶执行，本模块不做 import）、§14（aimd.* 默认值与热更）、§25-E3-a/c/e
 * （验收判据：a 并发域 429 收敛 / c 双域 429 归因 / e 纯延迟劣化 sem 仍收敛）。
 *
 * 三通道（§5.5 定版伪码，取代 scheduler.ts 简版 successStreak=20 加性增 +
 * 429/超时乘减的 aimdSuccess/aimdHalve，合并后由架构师接线）：
 *   通道一（错误，立即生效）：并发域 429 / 超时 → sem = max(minC, floor(sem × β))；
 *     5xx / 网络错误不减（非拥塞信号），只断成功连击，交给 §5.13 提交前透明重试。
 *   通道二（延迟，窗口化结算）：每 settlementMs 墙钟惰性结算；窗内 TTFT 取
 *     median（均值被长尾污染）。median ≤ L_target → 允许加性增（与通道三联合
 *     门控，双条件同时满足才 +1）；median > L_target → 乘减，但双条件门控：
 *     仅当「延迟超标 且 recordBacklog() 喂入的队列积压增速为正」才真减；
 *     延迟超标但积压稳定/下降 → 只记日志容忍（onEvent 'latency-tolerated' 钩子
 *     + counts.tolerated 计数），防延迟通道与 429 通道指向不同工作点互打架。
 *   通道三（成功，计数）：连续 successStreak 次成功 → sem = min(maxC, sem + 1)；
 *     加性增须与通道二「允许加性增」双条件同时满足；被延迟门拦截时连击保留
 *     （拦截原因是延迟而非成功中断，清零只会让扩容多等一整轮连击）。
 *
 * TTFT 采样纪律（§5.5 采样口径——调用方保证，本 JSDoc 即契约）：
 *   - 每「逻辑请求」至多一条样本，经 recordLatency()：流式 = 首次成功响应的
 *     首个 content token 字节时刻 − 放行时刻（TTFT，来自 §5.11 tap 抽头的
 *     SseTap.ttfbMs，零额外成本）；非流式退化为总时延（streaming=false 标注，
 *     受输出长度混淆，量纲弱于 TTFT——仅作兜底证据）。
 *   - Gate1 窗口内被重试掉的失败尝试、错误帧、429 响应一律不入样本（5xx 首字节
 *     极快，混入会压低 median、掩盖真实慢化——危险方向的偏差）；失败只走
 *     onConcurrency429 / onTimeout / onNonCongestionFailure / report429 四个
 *     入口，不产生延迟样本；ttftMs=null（tap 未采到）或非有限数也不入窗。
 *   - 统计量 median：奇数取中位，偶数取中间两数平均。
 *
 * 429 归因（§5.5 归因规则，classify429 纯函数 + report429 控制器集成）：
 *   优先响应头——Retry-After ≤ 1500ms（P1 拍板阈值，M7/E15 校准真实头形态）或
 *   伴随并发提示（concurrent 字样头 / 显式 concurrencyHint）→ 并发域；分钟级
 *   Retry-After / X-RateLimit-* 分钟窗头 → 速率域；无头 → 启发式兜底（调用方
 *   传入令牌桶近期触底布尔：触底 → 速率域，未触底 → 并发域）。归因决策必留
 *   日志（attributions() 环形缓冲，含 domain + reason + evidence 证据字段）。
 *   并发域 → 通道一乘减；速率域 → 不动 sem（RPM 型 429 一律给 sem 减半会误伤，
 *   HiveMind 反例即无归因一律砍并发），产出 { factor, floor } 罚与恢复窗校准
 *   建议（有 Retry-After 用头；无头按相邻两次速率域 429 的观察间隔估计；无历史
 *   退 60s 默认分钟窗），经 TokenRateControl 交令牌桶执行（F13 对称小 AIMD：
 *   rate ← max(rate × 0.5, floor)，恢复一步一窗 ×2 封顶初始速率——执行侧语义）。
 *
 * sem 应用：控制器持 current 整数视图 + onApply 钩子（扩容时调用，语义 =
 * notify_all 唤醒等待者；实际唤醒是 scheduler 的事）；shadow 态只遥测不 apply
 * （onApply 不调用；current 照常演化为「假想轨迹」，供 E15 影子期观察收敛行为，
 * 集成方不得把 shadow 轨迹同步进实际准入闸门——shadow 态有效并发恒为 ∞）。
 *
 * 容量轨迹留痕：sem 变更历史环形缓冲（AIMD_TRACE_CAP=256）+ 归因决策日志
 * （AIMD_ATTRIBUTION_CAP=128），describe() 汇总供 stats 模块消费。
 *
 * 实现纪律：零运行时依赖（无 import）；全部时钟经构造参数注入（now，默认
 * Date.now）；无后台定时器——结算窗为惰性判定（任何公开调用先对窗界，到界即
 * 结算；另留 settle() 显式驱动），单测完全确定。
 */

// ---------- 共享类型（本地 interface——types.ts 冻结契约不在本批改动范围） ----------

/** §5.5 归因域：并发域（动 sem）| 速率域（动令牌桶，F13）。 */
export type RateDomain = 'concurrency' | 'rate';

/** 轨迹事件 why 全集（sem 容量轨迹 + 速率域委托留痕）。 */
export type AimdTraceWhy =
  | 'init'
  | 'filler-init'
  | '429-concurrency'
  | '429-concurrency-tolerated'
  | 'timeout'
  | 'timeout-tolerated'
  | 'latency-settlement'
  | 'success-streak'
  | 'limits-clamp'
  | '429-rate-delegated'
  | 'admin-concurrency';

/** 容量轨迹事件（形状向后兼容 P1 scheduler 的 aimdTrack { t, sem, why }）。 */
export interface AimdTraceEvent {
  t: number;
  /** 事件时刻的 sem 值（乘减/扩容后；委托事件则是不变的当前值）。 */
  sem: number;
  why: AimdTraceWhy;
  /** 附加证据（乘减前值 / 归因 reason 等）。 */
  detail?: Record<string, string | number | boolean | null>;
}

/** 429 归因输入（调用方从上游响应提取；头解析如 kernel/retry.parseRetryAfter——v0.20.7 结构批自 proxy 侧迁此导出）。 */
export interface Classify429Input {
  /** 已解析的 Retry-After 毫秒值（缺失/非法传 null 或缺省）。 */
  retryAfterMs?: number | null;
  /** 上游响应头（键大小写不限；本函数自行扫 X-RateLimit-* 与 concurrent 字样）。 */
  headers?: Record<string, string | string[] | undefined>;
  /** 响应体/其他线索显式提示并发域（如 body 文案「并发数已达上限」）。 */
  concurrencyHint?: boolean;
  /** 启发式兜底：令牌桶近期是否触底（无头时的速率域信号，§5.5）。 */
  bucketBottomed?: boolean;
  /** Retry-After 并发域阈值 ms（默认 1500，P1 拍板；M7/E15 校准入口）。 */
  thresholdMs?: number;
}

/** 429 归因决策（domain + reason + 证据字段——归因必留日志的载体）。 */
export interface Attribution429 {
  domain: RateDomain;
  /** 机器可读决策路径（trace/attribution 日志的 reason 字段）。 */
  reason: string;
  evidence: {
    retryAfterMs: number | null;
    rateLimitHeader: boolean;
    concurrencyHint: boolean;
    /** 调用方未传布尔 → null（区别于「传了 false」）。 */
    bucketBottomed: boolean | null;
  };
}

/** F13 对称小 AIMD 罚：rate ← max(rate × factor, floor)，floor 单位 tokens/s。 */
export interface RatePenalty {
  factor: number;
  floor: number;
  reason: string;
}

/** F13 恢复窗校准：一个 windowMs 为一恢复窗（执行侧 ×2 加倍、封顶初始速率）。 */
export interface RateWindowCalibration {
  windowMs: number;
  source: 'retry-after-header' | 'observed-interval' | 'default';
}

/**
 * 令牌桶速率控制最小接口（§5.6 衔接面，token-bucket 并行开发中——只声明形状、
 * 不做 import）：决策在本模块（factor/floor/窗宽怎么给），执行在令牌桶。
 */
export interface TokenRateControl {
  /** 施加速度罚：rate ← max(rate × penalty.factor, penalty.floor)。 */
  applyPenalty(penalty: RatePenalty): void;
  /** 恢复窗校准：以 calibration.windowMs 为一个恢复窗边界。 */
  calibrateWindow(calibration: RateWindowCalibration): void;
}

/** 延迟样本（§5.5 采样口径；每逻辑请求至多一条，契约见文件头）。 */
export interface LatencySample {
  /** TTFT ms（流式）或总时延 ms（非流式退化）；null/非有限数不入窗。 */
  ttftMs: number | null;
  /** false = 非流式总时延样本（字段标注，量纲弱于 TTFT）。 */
  streaming: boolean;
}

/** 结算结果（§5.5 通道二一次窗口结算的完整判定记录）。 */
export interface SettleResult {
  at: number;
  /** true = 本窗有样本且做了判定；false = 空窗仅翻窗（不推进 sem）。 */
  settled: boolean;
  medianMs: number | null;
  /** median > L_target（L_target=null 时通道停用，恒 false）。 */
  latencyOver: boolean;
  /** 积压增速为正（口径：最新 recordBacklog 观测 > 窗初观测，结算时翻新窗初）。 */
  backlogGrowing: boolean;
  /** 是否真减了 sem（双条件门控通过）。 */
  reduced: boolean;
  /** 机器可读判定路径。 */
  reason: string;
}

/** 事件钩子载荷（延迟容忍 / 扩容被拦 / 结算 / 速率域委托）。 */
export type AimdEvent =
  | { kind: 'settle'; result: SettleResult }
  | { kind: 'latency-tolerated'; medianMs: number; targetMs: number; backlogLatest: number | null }
  | { kind: 'expand-deferred'; streak: number; medianMs: number | null }
  | { kind: 'rate-429'; penalty: RatePenalty; calibration: RateWindowCalibration; bucketDelegated: boolean };

/** 归因决策日志条目（attributions() 环形缓冲元素）。 */
export interface AttributionRecord {
  t: number;
  domain: RateDomain;
  reason: string;
  evidence: Attribution429['evidence'];
  /** 并发域 = 减 sem（filler 档容忍只记 'tolerated'，v0.20.1 A-D4）；速率域 = 委托
   *  令牌桶（bucket 缺失时仍记决策本身）。 */
  action: 'reduce-sem' | 'delegate-bucket' | 'tolerated';
  penalty?: RatePenalty;
  calibration?: RateWindowCalibration;
}

/** 构造参数（默认值 = DESIGN §5.5 / §14）。 */
export interface AimdOptions {
  /** 乘减下限，默认 1（§5.5 minC=1）。 */
  minC?: number;
  /** 扩容上限，默认 8（§14 maxConcurrency）。 */
  maxC?: number;
  /** 初始并发，默认 4（§5.5「初始按经验填 4」）。 */
  initialC?: number;
  /** 乘减系数，默认 0.5（§5.5 floor(sem × β)，P1 口径 ×0.5）。 */
  beta?: number;
  /** 通道三连击阈值，默认 20（§14 aimd.successStreak）。 */
  successStreak?: number;
  /** L_target ms，默认 350（§14 M9 定版 2026-10-10）；null = 通道二停用 + 通道三延迟门恒过。per-upstream 可配（§5.5）。 */
  latencyTargetMs?: number | null;
  /** 结算窗宽 ms，默认 5000（§14 aimd.settlementMs / §5.5「每 5s 墙钟」）。 */
  settlementMs?: number;
  /** F13 速率地板 tokens/s，默认 1/60（= 1 RPM）。 */
  rateFloor?: number;
  /** shadow 态：只遥测不 apply（onApply 不调用），默认 false。 */
  shadow?: boolean;
  /**
   * AOSched-3（v0.15.0）策略档：
   *   - 'guardian'（缺省）：v2 守门人语义逐位不变——timeout/延迟超标+积压增长/并发域
   *     429 乘减 sem；
   *   - 'filler'（AOSched-3）：填泵人语义——临界资源按无限对待，slot 恒填满 maxC；
   *     timeout/延迟/并发域 429 通道**全部只记账容忍**（不乘减。v0.20.1 A-D4 前
   *     并发域 429 仍乘减——GLM 账号 429 风暴照样把钉满的 maxC 打塌回 minC，
   *     2026-10-30 压测塌缩问题的残余面，2026-11-01 核验实证后闭合；速率域 429
   *     照常委托令牌桶——RPM 是另一维资源，不属「并发临界资源」）。连击阈值
   *     缺省收紧为 4（快探测恢复，BBR 式）。初始 sem = maxC（立即填满）。
   */
  policy?: 'guardian' | 'filler';
  /** 扩容注入钩子（notify_all 语义，实际唤醒是 scheduler 的事）；shadow 态不调用。 */
  onApply?: (sem: number, why: string) => void;
  /** 事件钩子（容忍/扩容被拦/结算/速率域委托）。 */
  onEvent?: (event: AimdEvent) => void;
  /** 时钟注入，默认 Date.now。 */
  now?: () => number;
}

/** 热更参数（§14.3：aimd.* 热更，下一次请求生效）。 */
export interface AimdLimitUpdate {
  minC?: number;
  maxC?: number;
  latencyTargetMs?: number | null;
  settlementMs?: number;
  successStreak?: number;
}

/** view()：对齐 P1 sem 视图消费方（unit.sem 同步用）。 */
export interface AimdView {
  current: number;
  min: number;
  max: number;
  initial: number;
}

/** describe()：stats 模块消费的完整快照。 */
export interface AimdDescribe extends AimdView {
  beta: number;
  shadow: boolean;
  /** AOSched-3 策略档（v0.15.0；stats 透出便于面板/诊断判别当前语义）。 */
  policy: 'guardian' | 'filler';
  streak: number;
  streakNeed: number;
  latencyTargetMs: number | null;
  settlementMs: number;
  window: { startedAt: number; samples: number; streaming: number; nonStreaming: number };
  backlog: { latest: number | null; windowStart: number | null; growing: boolean };
  lastSettlement: SettleResult | null;
  rate: {
    lastRate429At: number | null;
    delegations: number;
    lastPenalty: RatePenalty | null;
    lastCalibration: RateWindowCalibration | null;
  };
  counts: {
    concurrency429: number;
    timeouts: number;
    nonCongestion: number;
    rate429: number;
    expansions: number;
    reductions: number;
    settlements: number;
    tolerated: number;
    expandDeferred: number;
  };
  trace: AimdTraceEvent[];
  attributions: AttributionRecord[];
}

// ---------- 常量（§5.5 / F13 拍板值） ----------

/** sem 容量轨迹环形缓冲容量（§5.5「容量轨迹全程留痕」，≥100）。 */
export const AIMD_TRACE_CAP = 256;
/** 归因决策日志环形缓冲容量。 */
export const AIMD_ATTRIBUTION_CAP = 128;
/** Retry-After 并发域 ceiling：≤ 此值按并发域（P1 拍板 1.5s，§5.5；M7/E15 校准）。 */
export const RETRY_AFTER_CONCURRENCY_CEILING_MS = 1500;
/** 无头无历史时的默认恢复窗 = RPM 分钟窗自然宽度（F13 决策 D5）。 */
export const DEFAULT_RATE_WINDOW_MS = 60000;
/** 观察间隔估计窗的钳位（防离群值把恢复窗拉到病态宽窄；MAX 亦为 tokenbucket.ts
 *  calibrateWindow 的窗宽上限 CALIBRATION_WINDOW_MAX_MS 的对齐值——P2-C 后两处
 *  各有互指注释，改值须同步）。 */
const OBSERVED_INTERVAL_MIN_MS = 1000;
const OBSERVED_INTERVAL_MAX_MS = 600000;
/** 结算窗样本容量上限（防高频流量下无界增长；丢最老，median 仍稳健）。 */
const WINDOW_SAMPLES_CAP = 1024;
/** L_target 默认 350ms（§14 M9 定版：2026-10-10 DeepSeek median=338 n=5）。 */
export const DEFAULT_LATENCY_TARGET_MS = 350;

// ---------- 纯函数 ----------

/**
 * median（§5.5「统计量用 median」）：奇数取中位，偶数取中间两数平均；
 * 空集返回 null。
 */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * 429 归因纯函数（§5.5 归因规则）。优先级：
 *   1. Retry-After 已知：≤ thresholdMs（默认 1500）→ 并发域（亚秒/近秒级，
 *      P1 拍板）；否则 → 速率域（整窗边界/分钟级）。
 *   2. 头键含 concurrent 字样 → 并发域（§5.5「伴随并发提示」的头形态）。
 *   3. X-RateLimit-* 头存在 → 速率域（分钟窗头；广义前缀匹配，M7 后校准键集）。
 *   4. 显式 concurrencyHint → 并发域。
 *   5. 无头启发式：bucketBottomed === true → 速率域（桶触底 = 速率先被打穿）；
 *      否则 → 并发域（保守默认：并发是 429 的第一嫌疑）。
 * 决策（domain + reason + 全量证据）原样返回，调用方与控制器各自留痕。
 */
export function classify429(input: Classify429Input = {}): Attribution429 {
  const retryAfterMs =
    typeof input.retryAfterMs === 'number' && Number.isFinite(input.retryAfterMs)
      ? input.retryAfterMs
      : null;
  const threshold =
    typeof input.thresholdMs === 'number' && Number.isFinite(input.thresholdMs) && input.thresholdMs > 0
      ? input.thresholdMs
      : RETRY_AFTER_CONCURRENCY_CEILING_MS;
  let rateLimitHeader = false;
  let headerConcurrencyHint = false;
  for (const key of Object.keys(input.headers ?? {})) {
    const k = key.toLowerCase();
    if (k.includes('concurrent')) headerConcurrencyHint = true;
    if (k.startsWith('x-ratelimit-')) rateLimitHeader = true;
  }
  const concurrencyHint = headerConcurrencyHint || input.concurrencyHint === true;
  const evidence: Attribution429['evidence'] = {
    retryAfterMs,
    rateLimitHeader,
    concurrencyHint,
    bucketBottomed: typeof input.bucketBottomed === 'boolean' ? input.bucketBottomed : null,
  };
  if (retryAfterMs !== null) {
    return retryAfterMs <= threshold
      ? { domain: 'concurrency', reason: 'retry-after-at-or-below-threshold', evidence }
      : { domain: 'rate', reason: 'retry-after-window-boundary', evidence };
  }
  if (headerConcurrencyHint) {
    return { domain: 'concurrency', reason: 'concurrent-hint-header', evidence };
  }
  if (rateLimitHeader) {
    return { domain: 'rate', reason: 'x-ratelimit-minute-window-header', evidence };
  }
  if (input.concurrencyHint === true) {
    return { domain: 'concurrency', reason: 'concurrency-hint-explicit', evidence };
  }
  if (evidence.bucketBottomed === true) {
    return { domain: 'rate', reason: 'heuristic-bucket-bottomed', evidence };
  }
  return { domain: 'concurrency', reason: 'heuristic-bucket-not-bottomed', evidence };
}

/** F13 对称小 AIMD 策略输入（控制器从归因结果与自身状态装配）。 */
export interface RateAimdPolicyInput {
  /** 本次 429 的 Retry-After（有头用头）。 */
  retryAfterMs?: number | null;
  /** 上一次速率域 429 时刻（无头时按观察间隔估计窗宽）。 */
  lastRate429At?: number | null;
  now: number;
  /** 覆盖默认 0.5。 */
  factor?: number;
  /** 覆盖默认 1/60 tokens/s。 */
  floor?: number;
}

/**
 * RPM 域对称小 AIMD 决策纯函数（§5.5 F13）：罚 = { factor: 0.5, floor }；
 * 恢复窗校准——有 Retry-After 用头；无头按相邻两次速率域 429 的观察间隔估计
 * （钳位 [1s, 10min]）；无历史退 60s 默认分钟窗。决策在这里，执行在令牌桶
 * （TokenRateControl 接口的实现方）。
 */
export function rateAimdPolicy(
  input: RateAimdPolicyInput,
): { penalty: RatePenalty; calibration: RateWindowCalibration } {
  const factor =
    typeof input.factor === 'number' && input.factor > 0 && input.factor < 1 ? input.factor : 0.5;
  const floor =
    typeof input.floor === 'number' && Number.isFinite(input.floor) && input.floor > 0
      ? input.floor
      : 1 / 60;
  const penalty: RatePenalty = { factor, floor, reason: 'rate-domain-429-symmetric-aimd' };
  const retryAfterMs =
    typeof input.retryAfterMs === 'number' && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 0
      ? input.retryAfterMs
      : null;
  if (retryAfterMs !== null) {
    return { penalty, calibration: { windowMs: retryAfterMs, source: 'retry-after-header' } };
  }
  if (typeof input.lastRate429At === 'number' && Number.isFinite(input.lastRate429At)) {
    const interval = Math.min(
      OBSERVED_INTERVAL_MAX_MS,
      Math.max(OBSERVED_INTERVAL_MIN_MS, input.now - input.lastRate429At),
    );
    return { penalty, calibration: { windowMs: interval, source: 'observed-interval' } };
  }
  return { penalty, calibration: { windowMs: DEFAULT_RATE_WINDOW_MS, source: 'default' } };
}

// ---------- 控制器 ----------

/**
 * AimdController — 三通道 AIMD 自适应并发控制器（§5.5）。
 *
 * 控制器持准入闸门整数视图（get sem / view()），算出的整数并发由集成方直接
 * 同步进有效信号量（杜绝「建议值没人消费」的断线状态）；扩容时 onApply 钩子
 * notify（唤醒等待者是 scheduler 的事）。shadow 态只遥测不 apply。
 * 无后台定时器：结算窗经 maybeSettle() 在任何公开调用前惰性判定；集成方可选
 * 定时调 settle()（有流量即有结算，两种驱动等价）。
 */
export class AimdController {
  private readonly nowFn: () => number;
  private minCOpt: number;
  private maxCOpt: number;
  private readonly initialC: number;
  private readonly beta: number;
  private readonly rateFloorOpt: number;
  private readonly shadowMode: boolean;
  /** AOSched-3 策略档（v0.15.0；见 AimdOptions.policy）。 */
  private readonly policyOpt: 'guardian' | 'filler';
  private readonly onApplyFn: ((sem: number, why: string) => void) | null;
  private readonly onEventFn: ((event: AimdEvent) => void) | null;

  private latencyTargetOpt: number | null;
  private settlementOpt: number;
  private streakNeedOpt: number;

  private current: number;
  private streak = 0;
  private windowStartT: number;
  private windowStartBacklog: number | null = null;
  private latestBacklog: number | null = null;
  private samples: { ms: number; streaming: boolean }[] = [];
  private lastSettlementRes: SettleResult | null = null;
  private lastRate429T: number | null = null;
  private lastPenaltyRes: RatePenalty | null = null;
  private lastCalibrationRes: RateWindowCalibration | null = null;
  private bucketDelegations = 0;
  private readonly traceBuf: AimdTraceEvent[] = [];
  private readonly attrBuf: AttributionRecord[] = [];
  private readonly counts = {
    concurrency429: 0,
    timeouts: 0,
    nonCongestion: 0,
    rate429: 0,
    expansions: 0,
    reductions: 0,
    settlements: 0,
    tolerated: 0,
    expandDeferred: 0,
  };

  constructor(opts: AimdOptions = {}) {
    this.nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    this.minCOpt = posInt(opts.minC, 1, 1);
    const maxRequested = posInt(opts.maxC, 8, 1);
    this.maxCOpt = Math.max(this.minCOpt, maxRequested);
    this.initialC = clamp(posInt(opts.initialC, 4, 1), this.minCOpt, this.maxCOpt);
    this.beta =
      typeof opts.beta === 'number' && Number.isFinite(opts.beta) && opts.beta > 0 && opts.beta < 1
        ? opts.beta
        : 0.5;
    this.streakNeedOpt = posInt(opts.successStreak, 20, 1);
    this.latencyTargetOpt =
      opts.latencyTargetMs === undefined
        ? DEFAULT_LATENCY_TARGET_MS
        : opts.latencyTargetMs !== null &&
            typeof opts.latencyTargetMs === 'number' &&
            Number.isFinite(opts.latencyTargetMs) &&
            opts.latencyTargetMs > 0
          ? opts.latencyTargetMs
          : null;
    this.settlementOpt = posInt(opts.settlementMs, 5000, 1);
    this.rateFloorOpt =
      typeof opts.rateFloor === 'number' && Number.isFinite(opts.rateFloor) && opts.rateFloor > 0
        ? opts.rateFloor
        : 1 / 60;
    this.shadowMode = opts.shadow === true;
    // AOSched-3（v0.15.0）：策略档。filler = 填泵人——初始即填满 maxC、连击阈值
    // 缺省收紧为 4（快探测恢复）、timeout/延迟通道只容忍不乘减（见 AimdOptions.policy 注）。
    this.policyOpt = opts.policy === 'filler' ? 'filler' : 'guardian';
    if (this.policyOpt === 'filler' && opts.successStreak === undefined) {
      this.streakNeedOpt = 4;
    }
    this.onApplyFn = typeof opts.onApply === 'function' ? opts.onApply : null;
    this.onEventFn = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    this.current = this.policyOpt === 'filler' ? this.maxCOpt : this.initialC;
    this.windowStartT = this.nowFn();
    this.tracePush(this.policyOpt === 'filler' ? 'filler-init' : 'init');
  }

  /** 当前准入并发整数视图（读取前先惰性结算——延迟通道的减幅即时反映）。 */
  get sem(): number {
    this.maybeSettle();
    return this.current;
  }

  // ---- 通道一（错误，立即生效）----

  /** 并发域 429：sem = max(minC, floor(sem × β))，连击清零。
   *  v0.20.1 A-D4：filler 档只记账容忍不乘减——「临界资源按无限对待」语义闭合
   *  （此前 timeout/延迟通道容忍、429 通道仍乘减，GLM 账号 429 风暴照样把 filler
   *  钉满的 maxC 打塌回 minC，v0.15.0 反塌缩目标被残余面绕过——2026-11-01 核验
   *  A-D4 实证 4→1）。归因/计数留痕不变（可观测性不缩水）。 */
  onConcurrency429(): void {
    this.maybeSettle();
    this.counts.concurrency429++;
    if (this.policyOpt === 'filler') {
      this.streak = 0;
      this.tracePush('429-concurrency-tolerated');
      return;
    }
    this.reduce('429-concurrency');
  }

  /**
   * 超时（T2 watchdog kill 等）：guardian 同通道一乘减；filler 只记账容忍——
   * timeout ≠ 拥塞信号（上游挂起被杀反而是减容伤害面，2026-10-30 压测实证）。
   */
  onTimeout(): void {
    this.maybeSettle();
    this.counts.timeouts++;
    if (this.policyOpt === 'filler') {
      this.streak = 0;
      this.tracePush('timeout-tolerated');
      return;
    }
    this.reduce('timeout');
  }

  /**
   * 5xx / 网络错误：不减（非拥塞信号，§5.5），只断成功连击——
   * 「连续成功」的语义要求任何失败都中断计数；交给 §5.13 透明重试处理。
   */
  onNonCongestionFailure(): void {
    this.maybeSettle();
    this.counts.nonCongestion++;
    this.streak = 0;
  }

  /**
   * 429 归因总入口（classify429 + 控制器集成 + 归因留痕）：
   *   - 并发域 → 通道一乘减（不动令牌桶）；filler 档只记账容忍（v0.20.1 A-D4，
   *     action 记 'tolerated'，sem 不动）；
   *   - 速率域 → 不动 sem，产出罚与恢复校准并委托 bucket（缺 bucket 时只记
   *     决策与遥测，罚策略仍可从 attributions()/describe().rate 读取）。
   * 归因决策无论落哪个域都写入 attributions() 环形缓冲（必留日志）。
   */
  report429(input: Classify429Input = {}, bucket?: TokenRateControl): Attribution429 {
    this.maybeSettle();
    const attribution = classify429(input);
    if (attribution.domain === 'concurrency') {
      this.counts.concurrency429++;
      this.attrPush({
        t: this.nowFn(),
        domain: 'concurrency',
        reason: attribution.reason,
        evidence: attribution.evidence,
        action: this.policyOpt === 'filler' ? 'tolerated' : 'reduce-sem',
      });
      if (this.policyOpt !== 'filler') this.reduce('429-concurrency');
      else { this.streak = 0; this.tracePush('429-concurrency-tolerated'); }
      return attribution;
    }
    this.counts.rate429++;
    const policy = rateAimdPolicy({
      retryAfterMs: input.retryAfterMs ?? null,
      lastRate429At: this.lastRate429T,
      now: this.nowFn(),
      factor: this.beta,
      floor: this.rateFloorOpt,
    });
    const delegated = bucket !== undefined;
    bucket?.applyPenalty(policy.penalty);
    bucket?.calibrateWindow(policy.calibration);
    if (delegated) this.bucketDelegations++;
    this.lastRate429T = this.nowFn();
    this.lastPenaltyRes = policy.penalty;
    this.lastCalibrationRes = policy.calibration;
    const record: AttributionRecord = {
      t: this.nowFn(),
      domain: 'rate',
      reason: attribution.reason,
      evidence: attribution.evidence,
      action: 'delegate-bucket',
    };
    record.penalty = policy.penalty;
    record.calibration = policy.calibration;
    this.attrPush(record);
    this.tracePush('429-rate-delegated', {
      reason: attribution.reason,
      windowMs: policy.calibration.windowMs,
      source: policy.calibration.source,
      delegated,
    });
    this.emit({
      kind: 'rate-429',
      penalty: policy.penalty,
      calibration: policy.calibration,
      bucketDelegated: delegated,
    });
    return attribution;
  }

  // ---- 通道二（延迟，窗口化结算）----

  /**
   * 延迟样本入窗（采样契约见文件头：每逻辑请求至多一条；失败尝试/429/错误帧
   * 不入样本由调用方保证——失败不得调用本方法；ttftMs=null 或非有限数不入窗）。
   */
  recordLatency(sample: LatencySample): void {
    this.maybeSettle();
    const ms = sample.ttftMs;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
    if (this.samples.length >= WINDOW_SAMPLES_CAP) this.samples.shift();
    this.samples.push({ ms, streaming: sample.streaming === true });
  }

  /**
   * 队列积压观测（集成方在 pump/tick 处喂三队列总长）。双条件门控的第二条件：
   * 增速为正 = 结算时刻最新观测 > 窗初观测（窗初在每次结算时翻新）。
   */
  recordBacklog(depth: number): void {
    this.maybeSettle();
    if (typeof depth !== 'number' || !Number.isFinite(depth)) return;
    this.latestBacklog = depth;
    if (this.windowStartBacklog === null) this.windowStartBacklog = depth;
  }

  /** 显式结算（集成方可选定时驱动；公开调用亦会惰性触发，两种驱动等价）。 */
  settle(): SettleResult {
    return this.settleNow();
  }

  // ---- 通道三（成功，计数）----

  /**
   * 逻辑请求成功（计数 +1）。连击满且延迟门通过 → 扩容 +1 + onApply notify；
   * 被延迟门拦截 → 连击保留（拦截原因是延迟而非成功中断）。
   * 配套：同一逻辑请求的 TTFT 经 recordLatency() 单独入窗（两入口分工，
   * 不得用同一样本重复调用）。
   */
  recordSuccess(): void {
    this.maybeSettle();
    this.streak++;
    if (this.streak < this.streakNeedOpt) return;
    const gate = this.latencyGate();
    if (!gate.ok) {
      this.counts.expandDeferred++;
      this.emit({ kind: 'expand-deferred', streak: this.streak, medianMs: gate.medianMs });
      return;
    }
    if (this.current < this.maxCOpt) {
      this.current = Math.min(this.maxCOpt, this.current + 1);
      this.streak = 0;
      this.counts.expansions++;
      this.tracePush('success-streak');
      if (!this.shadowMode) this.onApplyFn?.(this.current, 'success-streak');
    }
    // 已在 maxC：连击保持不重置（P1 行为），扩容诉求留待 maxC 上调（热更）。
  }

  // ---- 配置与观测 ----

  /** 热更（§14.3 aimd.*）；min/max 越界立即夹逼，上调触发 onApply（shadow 不调）。 */
  applyLimits(update: AimdLimitUpdate): void {
    this.maybeSettle();
    if (update.minC !== undefined) this.minCOpt = posInt(update.minC, this.minCOpt, 1);
    if (update.maxC !== undefined) this.maxCOpt = posInt(update.maxC, this.maxCOpt, 1);
    if (this.maxCOpt < this.minCOpt) this.maxCOpt = this.minCOpt; // 交叉时 maxC 让位抬升
    if (update.latencyTargetMs !== undefined) {
      this.latencyTargetOpt =
        update.latencyTargetMs !== null &&
        typeof update.latencyTargetMs === 'number' &&
        Number.isFinite(update.latencyTargetMs) &&
        update.latencyTargetMs > 0
          ? update.latencyTargetMs
          : null;
    }
    if (update.settlementMs !== undefined) this.settlementOpt = posInt(update.settlementMs, this.settlementOpt, 1);
    if (update.successStreak !== undefined) this.streakNeedOpt = posInt(update.successStreak, this.streakNeedOpt, 1);
    const clamped = clamp(this.current, this.minCOpt, this.maxCOpt);
    if (clamped !== this.current) {
      const prev = this.current;
      const raised = clamped > this.current;
      this.current = clamped;
      this.tracePush('limits-clamp', { prev, minC: this.minCOpt, maxC: this.maxCOpt });
      if (raised && !this.shadowMode) this.onApplyFn?.(this.current, 'limits-clamp');
    }
  }

  /**
   * v0.18.0 管理面强制落 current（admin `concurrency` 热切键；filler 档钉核语义）：
   * 夹逼进 [minC, maxC] 后**恒 notify**（含 v === current 的重申）——收缩路径上
   * applyLimits 的静默 clamp 不会推镜像（§14.3「非扩容不 notify」），本方法的
   * 恒通知负责把 unit.sem 遥测镜像拉齐；guardian 档不调用本方法（AIMD 探测
   * 语义保持，热切只改界）。
   */
  forceC(value: number, why: AimdTraceWhy): void {
    this.maybeSettle();
    const v = clamp(posInt(value, this.minCOpt, 1), this.minCOpt, this.maxCOpt);
    const prev = this.current;
    this.current = v;
    this.tracePush(why, { prev, current: v });
    if (!this.shadowMode) this.onApplyFn?.(this.current, why);
  }

  /** sem 视图（不触发结算的轻量读取；等价 { current, min, max, initial }）。 */
  view(): AimdView {
    return { current: this.current, min: this.minCOpt, max: this.maxCOpt, initial: this.initialC };
  }

  /** 容量轨迹（环形缓冲全量副本，最老在前；截尾展示由调用方 slice）。 */
  trace(): AimdTraceEvent[] {
    return [...this.traceBuf];
  }

  /** 归因决策日志（环形缓冲全量副本，最老在前）。 */
  attributions(): AttributionRecord[] {
    return [...this.attrBuf];
  }

  /** stats 快照（describe()，C9/stats 模块消费）。 */
  describe(): AimdDescribe {
    this.maybeSettle();
    let streaming = 0;
    for (const s of this.samples) if (s.streaming) streaming++;
    return {
      current: this.current,
      initial: this.initialC,
      min: this.minCOpt,
      max: this.maxCOpt,
      beta: this.beta,
      shadow: this.shadowMode,
      policy: this.policyOpt,
      streak: this.streak,
      streakNeed: this.streakNeedOpt,
      latencyTargetMs: this.latencyTargetOpt,
      settlementMs: this.settlementOpt,
      window: {
        startedAt: this.windowStartT,
        samples: this.samples.length,
        streaming,
        nonStreaming: this.samples.length - streaming,
      },
      backlog: {
        latest: this.latestBacklog,
        windowStart: this.windowStartBacklog,
        growing:
          this.latestBacklog !== null &&
          this.windowStartBacklog !== null &&
          this.latestBacklog > this.windowStartBacklog,
      },
      lastSettlement: this.lastSettlementRes,
      rate: {
        lastRate429At: this.lastRate429T,
        delegations: this.bucketDelegations,
        lastPenalty: this.lastPenaltyRes,
        lastCalibration: this.lastCalibrationRes,
      },
      counts: { ...this.counts },
      trace: [...this.traceBuf],
      attributions: [...this.attrBuf],
    };
  }

  // ---- 内部 ----

  /** 乘减（通道一/二共用）：max(minC, floor(sem × β))；连击清零；minC 封底不重记。 */
  private reduce(why: AimdTraceWhy): void {
    this.streak = 0;
    const prev = this.current;
    const next = Math.max(this.minCOpt, Math.floor(this.current * this.beta));
    if (next === prev) return; // 已在 minC 封底（§5.5 max(minC, ...)）
    this.current = next;
    this.counts.reductions++;
    this.tracePush(why, { prev });
  }

  /**
   * 通道三延迟门（与通道二「允许加性增」同源）：L_target=null → 恒过（§14
   * 显式停用语义）；否则当窗 ≥1 条样本才可判（无证据不得宣称延迟达标），
   * median ≤ L_target 判达标。
   */
  private latencyGate(): { ok: boolean; medianMs: number | null } {
    if (this.latencyTargetOpt === null) {
      return { ok: true, medianMs: this.samples.length > 0 ? (median(this.samples.map((s) => s.ms)) as number) : null };
    }
    if (this.samples.length === 0) return { ok: false, medianMs: null };
    const m = median(this.samples.map((s) => s.ms)) as number;
    return { ok: m <= this.latencyTargetOpt, medianMs: m };
  }

  /** 一次窗口结算：median 判定 + 双条件门控乘减 + 翻窗（空窗仅翻窗）。 */
  private settleNow(): SettleResult {
    const nowT = this.nowFn();
    const medianMs = this.samples.length > 0 ? (median(this.samples.map((s) => s.ms)) as number) : null;
    const backlogGrowing =
      this.latestBacklog !== null && this.windowStartBacklog !== null && this.latestBacklog > this.windowStartBacklog;
    const result: SettleResult = {
      at: nowT,
      settled: false,
      medianMs,
      latencyOver: false,
      backlogGrowing,
      reduced: false,
      reason: 'empty-window',
    };
    if (medianMs !== null) {
      if (this.latencyTargetOpt === null) {
        result.settled = true;
        result.reason = 'latency-channel-disabled';
      } else {
        result.settled = true;
        result.latencyOver = medianMs > this.latencyTargetOpt;
        if (!result.latencyOver) {
          result.reason = 'latency-ok';
        } else if (backlogGrowing) {
          if (this.policyOpt === 'filler') {
            // AOSched-3：绝对延迟目标对 LLM 秒级 TTFT 天然常态超标，深队列排队更会
            // 放大观测——filler 档只容忍不乘减（同 onTimeout 的不伤害语义）。
            this.counts.tolerated++;
            result.reason = 'latency-over-backlog-growing-tolerated-filler';
            this.emit({
              kind: 'latency-tolerated',
              medianMs,
              targetMs: this.latencyTargetOpt,
              backlogLatest: this.latestBacklog,
            });
          } else {
            this.reduce('latency-settlement'); // 双条件全满足：真减（内部连击清零）
            result.reduced = true;
            result.reason = 'latency-over-backlog-growing';
          }
        } else {
          // 延迟超标但积压稳定/下降：只记日志容忍，防与 429 通道互打架（§5.5）。
          this.counts.tolerated++;
          result.reason = 'latency-over-backlog-stable';
          this.emit({
            kind: 'latency-tolerated',
            medianMs,
            targetMs: this.latencyTargetOpt,
            backlogLatest: this.latestBacklog,
          });
        }
      }
    }
    this.lastSettlementRes = result;
    this.counts.settlements++;
    if (result.settled) this.emit({ kind: 'settle', result });
    // 翻窗（无论是否判定）：样本清空、窗界重置、窗初积压翻新（D7 口径）。
    this.samples = [];
    this.windowStartT = nowT;
    this.windowStartBacklog = this.latestBacklog;
    return result;
  }

  /** 惰性结算驱动：任何公开调用先对窗界，到界即结算（无后台定时器）。 */
  private maybeSettle(): void {
    if (this.nowFn() - this.windowStartT >= this.settlementOpt) this.settleNow();
  }

  private tracePush(why: AimdTraceWhy, detail?: Record<string, string | number | boolean | null>): void {
    const ev: AimdTraceEvent = { t: this.nowFn(), sem: this.current, why };
    if (detail !== undefined) ev.detail = detail;
    if (this.traceBuf.length >= AIMD_TRACE_CAP) this.traceBuf.shift();
    this.traceBuf.push(ev);
  }

  private attrPush(record: AttributionRecord): void {
    if (this.attrBuf.length >= AIMD_ATTRIBUTION_CAP) this.attrBuf.shift();
    this.attrBuf.push(record);
  }

  private emit(event: AimdEvent): void {
    this.onEventFn?.(event);
  }
}

// ---------- 小工具 ----------
// （posInt/clamp 不收编 util/num.js：本模块头注纪律「零运行时依赖（无 import）」，保持自含。）

function posInt(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
