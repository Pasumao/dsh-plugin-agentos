/**
 * circuit.ts — 熔断器原语（设计书 §5.7，模块纯内核版）
 *
 * 设计条款：DESIGN.md §5.7（三态熔断器：60s 时间窗 / 20 样本窗双上限判定、
 * 失败率严格大于 50% 开闸、开闸最小样本 5 防单发误伤、open 30s、half-open
 * 单探针）、§5.13（反馈分类：429 与 4xx 一律不反馈——负载与健康是两条通道；
 * 只有 kill-timeout / 5xx-final / Gate2-broken 与成功才进出熔断窗）、
 * §5.12（CIRCUIT_OPEN 映射 503 + Retry-After = openMs 剩余，snapshot 供数）、
 * E3-d（验收：open 期间排队不转发而非 503 砸脸）。
 *
 * open 语义定版（§5.7 方向差异）：单用户本地场景「排队不转发」——fail-closed
 * 于上游（不再打已故障的上游）、fail-open 于用户（请求在队列里等，不吃 503）。
 * 因此本模块只暴露「状态 + 探针请求」原语：isPassable / tryAcquireProbe /
 * releaseAcquire / record；「排队」动作是调用方（scheduler pump）的事，
 * 本模块不持有队列、不建定时器（三态全部惰性时间翻转，时钟经构造注入）。
 *
 * 与 scheduler pump 的咬合（§5.6 P2 注记的探测位协议，接线方遵守）：
 *   1. pump 取队首后先 circuit.tryAcquireProbe()（closed 态恒 true 零消耗；
 *      half-open 态消费唯一探针位；open 态 false → item 原样退回队首）；
 *   2. 再 bucket.tryTake()；桶拒绝时必须 circuit.releaseAcquire() 归还探测位
 *      （防 half-open 探针泄漏——探针位被占而探针从未发出，熔断器永久卡半开）；
 *   3. 原语结束按信号枚举 record()：探测结果与普通反馈同一路径——half-open 态
 *      的 record 即探针结算（ok → closed 重置窗口；失败 → 重开满 openMs；
 *      429/4xx → 不重开、只归还探针位放回 half-open——非健康信号不判生死，
 *      允许再次探测，防探针位泄漏卡半开）。
 *
 * 零依赖：不 import 任何模块（连 node: 内置也不需要）；类型本地定义，
 * 架构师合并时统一收编进 types.ts。
 */

/** 反馈信号枚举（§5.7/§5.13 拍板）：调用方不传裸布尔。 */
export type CircuitSignal =
  | 'ok'            // 原语成功返回（onSuccess）
  | 'timeout-kill'  // killAfterMs watchdog 掐断（§6.3，视为上游故障）
  | 'upstream-5xx'  // Gate1 窗口内 5xx 最终失败（5xx-final）
  | 'gate2-broken'  // Gate2 后原语异常终止（§6.4，PRIMITIVE_BROKEN）
  | 'rate-limited'  // 429（任意域）：不入窗、不计数（负载通道，§5.13）
  | 'client-4xx';   // 4xx：不入窗、不计数（请求本身坏，非上游健康信号）

/** 三态：closed 常态 / open 熔断（排队不转发）/ half-open 单探针试探。 */
export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  /** 判定时间窗 ms（默认 60000 = §5.7 的 60s）。 */
  windowMs?: number;
  /** 样本窗上限（默认 20；与时间窗双上限，任一先到即结算）。 */
  maxSamples?: number;
  /** 失败率阈值（默认 0.5，严格大于才开闸——恰好 50% 不开）。 */
  failureRateThreshold?: number;
  /** 开闸最小样本数（默认 5；防单发误伤）。 */
  minSamplesToOpen?: number;
  /** open 持续 ms（默认 30000；到期惰性翻 half-open）。 */
  openMs?: number;
  /** 时钟注入（默认 Date.now；测试用假时钟保证可控）。 */
  now?: () => number;
}

/** 观测快照（§11 stats 的熔断面；openRemainingMs 供 §5.12 Retry-After）。 */
export interface CircuitSnapshot {
  state: CircuitState;
  /**
   * 当前窗内样本数 / 失败数 / 失败率。closed 态 = 活跃判定窗；open 态 =
   * 触发开闸的冻结窗残量（只供观测，不再参与判定）；half-open 起恒为 0
   * （翻转即清窗，探针结算后重新累计）。
   */
  samples: number;
  failures: number;
  failureRate: number;
  /** half-open 探针位占用（true = 有探针在途，其余请求继续排队）。 */
  probeInFlight: boolean;
  /** open 剩余 ms（closed/half-open 恒 0；CIRCUIT_OPEN 的 Retry-After 取此值）。 */
  openRemainingMs: number;
  /** 累计开闸次数（§11 容量轨迹留痕）。 */
  totalOpens: number;
}

/** 单条窗内样本：结果 + 时刻（时间窗结算按时刻驱逐）。 */
interface Sample {
  t: number;
  failed: boolean;
}

/**
 * CircuitBreaker — 三态惰性时间翻转熔断器（§5.7 字面规格）。
 *
 * 判定规则（closed 态，每次 record 后结算）：
 *   - 窗口 = 时间窗（样本龄期 ≤ windowMs）∩ 样本窗（最多 maxSamples 条），
 *     双上限任一先到即结算（按龄期驱逐 + 按条数甩尾）；
 *   - 失败率 > failureRateThreshold 且窗内样本 ≥ minSamplesToOpen → open；
 *     样本不足 minSamplesToOpen 时无论多惨都不开（防单发误伤）；
 *   - 恰好等于阈值不开（严格大于）。
 *
 * 三态翻转全部惰性：不持定时器，任何入口（isPassable/tryAcquireProbe/record/
 * snapshot）先按 now - openedAt ≥ openMs 把过期 open 翻成 half-open。
 *
 * record 语义：
 *   - 'rate-limited' / 'client-4xx'：不入窗、不计数（两条通道条款——429 是负载
 *     信号交给令牌桶/排队，4xx 是请求坏，都与上游健康无关）；**half-open 态
 *     例外**：探针位归还（probeInFlight → false），状态保持 half-open 允许
 *     再次探测——探针已真实发出，其 429/4xx 回报若不结算探针位，熔断器会
 *     永久卡半开（探针泄漏）；非健康信号不重开、不清窗。
 *   - open 态收到的杂散回报（开闸前已放行的在途请求完结）：丢弃不延长 open
 *     （窗口冻结，重开计时只由探针失败驱动）；
 *   - half-open 态的 record 即探针结算：ok → closed 并重置窗口（该成功计入
 *     新窗首样本）；失败信号 → 重开（openedAt = now，重新计满 openMs）。
 *
 * 探针位纪律：half-open 全局仅一个探针位；tryAcquireProbe 取位，结算走
 * record，「取了位但没发出」（如下游令牌桶拒绝）必须 releaseAcquire 归还。
 */
export class CircuitBreaker {
  private readonly windowMs: number;
  private readonly maxSamples: number;
  private readonly threshold: number;
  private readonly minSamples: number;
  private readonly openMs: number;
  private readonly nowFn: () => number;

  private state: CircuitState = 'closed';
  private samples: Sample[] = [];
  /** open 起点_ms（仅 open 态有效）。 */
  private openedAt = 0;
  /** half-open 探针位占用。 */
  private probeInFlight = false;
  private totalOpens = 0;

  constructor(opts: CircuitBreakerOptions = {}) {
    this.windowMs = positiveOr(opts.windowMs, 60000);
    this.maxSamples = positiveOr(opts.maxSamples, 20);
    this.threshold = typeof opts.failureRateThreshold === 'number'
      && Number.isFinite(opts.failureRateThreshold) && opts.failureRateThreshold > 0
      ? opts.failureRateThreshold : 0.5;
    this.minSamples = positiveOr(opts.minSamplesToOpen, 5);
    this.openMs = positiveOr(opts.openMs, 30000);
    this.nowFn = opts.now ?? Date.now;
  }

  /**
   * 此刻是否可转发（只读判据，不消费任何资源）。
   * closed → true；open（未到期）→ false；half-open → 探针位空闲才 true。
   * pump 的快速短路可用它；真正放行走 tryAcquireProbe（check-and-consume）。
   */
  isPassable(): boolean {
    const now = this.nowFn();
    this.refreshState(now);
    if (this.state === 'closed') return true;
    if (this.state === 'open') return false;
    return !this.probeInFlight;
  }

  /**
   * 请求转发探针（check-and-consume，原子）：
   *   closed → true（不消耗任何位，可无限次）；
   *   open（未到期）→ false（调用方把 item 原样退回队首，排队不转发）；
   *   half-open → 探针位空闲则占位并 true，否则 false（单探针不变量）。
   */
  tryAcquireProbe(): boolean {
    const now = this.nowFn();
    this.refreshState(now);
    if (this.state === 'closed') return true;
    if (this.state === 'open') return false;
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  /**
   * 归还探针位（不发结果）：half-open 且探针在途才有效，其余状态 no-op。
   * 用于「探针位已取、转发未发生」的回滚——典型：下游令牌桶 tryTake 拒绝
   * （§5.6：先熔断探测位后桶令牌，桶拒绝归还探测位防探针泄漏）。
   */
  releaseAcquire(): void {
    if (this.state === 'half-open' && this.probeInFlight) this.probeInFlight = false;
  }

  /**
   * 反馈入口（信号枚举，见 CircuitSignal）。每次反馈先做窗口结算再评估开闸。
   * 各信号分类与 half-open 探针结算语义见类注释。
   */
  record(signal: CircuitSignal): void {
    // 两条通道（§5.13）：429/4xx 永不进出熔断窗——负载与健康分离。
    // 但 half-open 态的探针是「转发已发生」的占位：探针在上游吃 429/4xx 时，
    // 反馈仍按信号枚举走 rate-limited/client-4xx 到这里；早退前必须归还探针位，
    // 否则 probeInFlight 恒 true → 熔断永久卡半开，该 upstream 调度全瘫（AG-2）。
    // 结算语义：非健康信号不重开、不清窗，放回 half-open 允许再次探测
    //（与类注释「half-open 的 record 即探针结算」对齐——429/4xx 档 = 只归还位）。
    if (signal === 'rate-limited' || signal === 'client-4xx') {
      if (this.state === 'half-open') this.releaseAcquire();
      return;
    }
    const now = this.nowFn();
    this.refreshState(now);
    if (this.state === 'open') return; // 开闸前的在途杂散回报：丢弃、不延长 open
    if (this.state === 'half-open') {
      this.probeInFlight = false;
      this.samples = []; // 探针结算即窗口重置（陈旧样本不参与下一轮判定）
      if (signal === 'ok') {
        this.state = 'closed';
        this.samples.push({ t: now, failed: false }); // 成功计入新窗首样本
      } else {
        this.state = 'open'; // 探针失败 → 重开满 openMs（§5.7）
        this.openedAt = now;
        this.totalOpens++;
      }
      return;
    }
    // closed：入窗 → 双上限结算 → 评估开闸
    this.settleByTime(now);
    this.samples.push({ t: now, failed: signal !== 'ok' });
    this.trimToCap();
    this.evaluateOpen(now);
  }

  /** 观测快照（§11 / §5.12 Retry-After 供数）。 */
  snapshot(): CircuitSnapshot {
    const now = this.nowFn();
    this.refreshState(now);
    const failures = this.countFailures();
    return {
      state: this.state,
      samples: this.samples.length,
      failures,
      failureRate: this.samples.length > 0 ? failures / this.samples.length : 0,
      probeInFlight: this.state === 'half-open' && this.probeInFlight,
      openRemainingMs: this.state === 'open'
        ? Math.max(0, this.openMs - (now - this.openedAt))
        : 0,
      totalOpens: this.totalOpens,
    };
  }

  // ---------- 内部 ----------

  /**
   * 惰性翻转：open 到期 → half-open（探针位清空待取；判定窗同时清空——
   * 开闸期间窗口冻结，陈旧样本不再参与 half-open 之后的任何判定）。
   */
  private refreshState(now: number): void {
    if (this.state === 'open' && now - this.openedAt >= this.openMs) {
      this.state = 'half-open';
      this.probeInFlight = false;
      this.samples = [];
    }
  }

  /** 时间窗结算：按龄期驱逐（t + windowMs ≤ now 视为出窗）。 */
  private settleByTime(now: number): void {
    while (this.samples.length > 0) {
      const head = this.samples[0];
      if (head && head.t + this.windowMs <= now) this.samples.shift();
      else break;
    }
  }

  /** 样本窗结算：超出 maxSamples 甩最旧尾。 */
  private trimToCap(): void {
    while (this.samples.length > this.maxSamples) this.samples.shift();
  }

  private countFailures(): number {
    let n = 0;
    for (const s of this.samples) if (s.failed) n++;
    return n;
  }

  /** 开闸评估（仅 closed）：最小样本门 + 严格大于阈值。 */
  private evaluateOpen(now: number): void {
    if (this.state !== 'closed') return;
    if (this.samples.length < this.minSamples) return;
    if (this.countFailures() / this.samples.length > this.threshold) {
      this.state = 'open';
      this.openedAt = now;
      this.probeInFlight = false;
      this.totalOpens++;
    }
  }
}

/** 数值参数兜底：非有限/非正数退默认（构造期静默钳制，运行期不再判）。 */
function positiveOr(v: number | undefined, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  return fallback;
}
