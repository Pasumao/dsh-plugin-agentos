/**
 * scheduler.ts — 信号量 + 三队列 + DRR 调度核心（TS 移植版）
 *
 * 设计条款：DESIGN.md §5.2（信号量+三队列+DRR+starve/aging+自适应deadline+
 * T1 硬顶 watchdog）、§5.3（identityOf 四档+会话盐）、§5.5（AIMD 简版/429 吸收）、
 * §5.12（指纹回声窗口：只提级、不豁免尝试计数）、§12.4（fail-open）、A2（shadow 档）。
 * 行为参照：plugins/dsh-plugin-agentos/lib/gateway/scheduler.js（逐语义对照）。
 *
 * P1 参数决策（设计说明.md P1 参数决策表，原样保留）：
 *   - watchdog 豁免窗（队首 + 满载时豁免一次）：固定 +1000ms（fixed 态保留为对照模式）
 *   - 指纹回声窗口：60s；凡排队超时（QUEUE_TIMEOUT / ADMISSION_TIMEOUT）即记
 *   - E[service] 冷启动估计：30s（滚动窗口 32 的成功样本很快替代）
 *   - DRR：子队列放行后重插 Map 尾（保持 items 引用不变，插入序即轮询序）
 *   - starveN = 8 / agingPromoteMs = 30000（batch 防饿死双参数，§5.2）
 *   - AIMD：successStreak = 20 加性增；并发域 429 / 超时乘减 ×0.5（minC 封底）
 *   - BACKPRESSURE Retry-After 下限 15000ms（> dsh maxDelayMs 10s，促放弃/分批，§5.12）
 *
 * §30-P2 丢失件恢复（v0.8.0 批次，2026-10-15；历史依据 docs/p2b-notes.md §4/§5/§3）：
 *   - queueDeadlineMode（缺省 'fixed'）：fixed = P1 现状（队首+满载豁免恰一次 +1000ms，
 *     行为逐位不变，E4 对照口径）；adaptive = 精细豁免 waiveExtensionMs（位置感知
 *     waves × 在途剩余 E[service]，仍豁免一次、T1（queueHardCapMs，从到达起算）
 *     封顶——p2b 原文记 `min(deadline+ext, arrivedAt+admissionTimeoutMs)`，legacy 的
 *     admissionTimeoutMs 即 T1 硬顶；TS 侧 T1 键 = queueHardCapMs（高-2 批由双义键
 *     deadlineMs 拆分更名；normalizeConfig 保证 queueHardCapMs ≥ admissionTimeoutMs），
 *     豁免窗落在 [deadline, arrivedAt+queueHardCapMs) 内）。
 *   - reserveSlotForHigh（缺省 false，§18）：pump 拦截 starveN 强推的 batch 候选——
 *     只剩最后一档空位（busy ≥ sem−1）且 high 在等时扣留该空位给 high。
 *   - identityDispatchSnapshot()：per-identity 轮询核对视图（键 `prio|mode|identityKey`、
 *     1024 上限、B 档前缀类粒度），挂 statsSnapshot 顶层 identityDispatch。
 *   - registerAdminAppliers(map)：§29.4-16 热切 applier（rpm / queueDeadlineMode /
 *     reserveSlotForHigh），非法值 throw（/scheduler/admin/config 逐条拒绝）。
 *   - now() 时钟注入 seam（缺省 Date.now）：调度核单测（tests/sched/）全确定。
 *
 * §19/§5.12 Retry-After 三态协调（v0.9.0 批次，feat/rt3-gateway；施工图
 * docs/p2b-notes.md §3 + docs/rt3-notes.md）：absorb429() 重写为三态决策——
 *   - absorb：吸收预算内（attemptsUsed < absorbMax，预算由 gateway 传入，调度核
 *     不自己数）→ 网关立即重排队重试（F6 既有行为）；
 *   - park：预算耗尽且重入队后水位 (queueLen+1)/queueMax < queueFullRatio → 挂
 *     notBefore 冷却门排队消化（parkMs = clamp(上游头, 500ms, 30s)，无头取 500ms
 *     地板防热循环）；pump/pickNext 对 notBefore 未到期的 item 靠边不占资源、
 *     不队首悬挂其它身份、原序保留；deadline/T1 watchdog 照常兜底真死；
 *   - passthrough：预算耗尽且水位 ≥ queueFullRatio → 透传（surfaced Retry-After =
 *     max(上游头, 熔断开闸剩余冷却 circuitRemainingMs)）。
 *   三态都跑 aimd.report429（429 就是 429——处置与归因正交，§5.5）；absorbed429
 *   计数只在 absorb、parked429 只在 park、passthrough429 只在 passthrough，三态
 *   计数快照进 statsSnapshot().upstreams.<id>.stats。shadow 态（A2 纯代理）永不
 *   park：队列无界、park 的「排队消化」前提不成立，预算耗尽直接透传（两态行为
 *   与 v0.9.0 前逐位一致）——按公式影子队水位恒 ≈0 反而会恒判 park，故此档为
 *   显式拍板而非公式推论（docs/rt3-notes.md §2）。
 *
 * 与 JS 版的接口差异（types.ts 契约所定，语义映射见各方法注释）：
 *   - identityOf 返回 string 键（JS 返回 {key, mode}）；档位可由键前缀恢复
 *     （ext:/hdr:/pfx:/rt:），回声提级的「explicit 不提级」守卫按前缀判断。
 *   - acquire/release 取代 enter/leave；outcome 信号改为：release 视为成功
 *     （加性增通道），absorb429 视为并发域 429（乘减通道）。
 *   - 无 per-item attempts429（契约无 item 透传），429 吸收计数为 per-unit。
 */

import { createHash } from 'node:crypto';
// errors.ts 由并行模块实现（契约：IGatewayError，构造形如 new GatewayError(code, context)）。
import { GatewayError } from '../errors.js';
import { CircuitBreaker } from './circuit.js';
import { TokenBucket } from './tokenbucket.js';
import { AimdController } from './aimd.js';
import { GatewayEvents } from '../gateway/events.js';
import type {
  Classify429Input,
  RatePenalty,
  RateWindowCalibration,
  TokenRateControl,
} from './aimd.js';
import type { CircuitSnapshot } from './circuit.js';
import type { TokenBucketSnapshot } from './tokenbucket.js';
import type { CacheSnapshot } from '../gateway/cache-telemetry.js';
import type { IdentitiesSnapshot } from '../gateway/identity-ledger.js';
import type {
  IdentityMode,
} from '../gateway/events.js';
import type {
  Absorb429Decision,
  LatencyReport,
  Priority,
  ReleaseMeta,
  ReleaseOutcome,
  SchedulerStats,
  SchedulableRequest,
  UpstreamUsageTotals,
  UsageRecentEntry,
} from '../types.js';
import type { IdentityDispatchEntry, IdentityDispatchSnapshot } from '../types.js';

export const PRIORITIES: readonly Priority[] = ['high', 'normal', 'batch'];

/** §5.3 工程卫生：推断值一律 sha256 摘要前 16 hex 再入键（防桶爆炸/防原文泄漏）。 */
function sha16(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
}

/** 事件载荷的档位枚举（identityOf 键前缀恢复，telemetry-notes §2.2）。 */
function modeOfKey(identity: string): IdentityMode {
  if (identity.startsWith('ext:')) return 'ext';
  if (identity.startsWith('hdr:')) return 'hdr';
  if (identity.startsWith('pfx:')) return 'pfx';
  return 'rt';
}

/** 熔断三态迁移归因（why：迁移方向推断；遥测用，审计以 CIRCUIT 行为准）。 */
function circuitWhy(from: string, to: string): string {
  if (from === 'closed' && to === 'open') return 'failure-rate';
  if (from === 'open' && to === 'half-open') return 'open-timeout';
  if (from === 'half-open' && to === 'closed') return 'probe-ok';
  return 'probe-fail';
}

function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string {
  const direct = headers[name];
  if (typeof direct === 'string' && direct !== '') return direct;
  const lower = headers[name.toLowerCase()];
  if (typeof lower === 'string' && lower !== '') return lower;
  return '';
}

/**
 * identityOf 四档+会话盐自动择优（§5.3；identity.mode = 'auto'|'explicit'|'header'|
 * 'prefix' 四档，前缀类档另派生会话盐子键 pfx:<hash>:sess:<sid>）：
 *   1. explicit：x-agentos-identity 显式逃生门头（哈希摘要后入键，ext:*）
 *   2. header：x-deepseek-harness-session-id 会话头（hdr:*）
 *   3. prefix：messages 前缀哈希（调用方取前缀传入；pfx:*）；前缀为空串时
 *      退化为路由档 rt:<remoteAddress>（JS 版 route 档的对应物）。
 * 与 JS 版差异：返回键字符串本身（契约）；JS 的 mode 计数由键前缀恢复。
 *
 * v0.11.1 低⑱：mode 配置口（identity.mode，normalizeConfig 归一后恒为合法枚举）。
 * 'auto'（缺省）= 上述择优序不变（零变化）；'explicit'|'header'|'prefix' = 只取
 * 对应单档，该档缺席时退化 route 档（rt:*，与 auto 内前缀空串退化同一兜底口径）。
 */
export type IdentityModePref = 'auto' | 'explicit' | 'header' | 'prefix';

export function identityOf(
  headers: Record<string, string | string[] | undefined>,
  remoteInfo: { address?: string },
  prefix: string,
  mode: IdentityModePref = 'auto',
): string {
  const routeKey = (): string => 'rt:' + (remoteInfo.address ?? 'unknown');
  if (mode === 'explicit') {
    const explicit = getHeader(headers, 'x-agentos-identity');
    return explicit !== '' ? 'ext:' + sha16(explicit) : routeKey();
  }
  if (mode === 'header') {
    const session = getHeader(headers, 'x-deepseek-harness-session-id');
    return session !== '' ? 'hdr:' + sha16(session) : routeKey();
  }
  if (mode === 'prefix') return prefix !== '' ? 'pfx:' + sha16(prefix) : routeKey();
  const explicit = getHeader(headers, 'x-agentos-identity');
  if (explicit !== '') return 'ext:' + sha16(explicit);
  const session = getHeader(headers, 'x-deepseek-harness-session-id');
  if (session !== '') return 'hdr:' + sha16(session);
  if (prefix !== '') return 'pfx:' + sha16(prefix);
  return routeKey();
}

/** 优先级提级（回声提级用）：batch→normal→high；high 到顶。 */
function promote(prio: Priority): Priority {
  const i = PRIORITIES.indexOf(prio);
  const j = Math.max(0, i - 1);
  const out = PRIORITIES[j];
  return out ?? prio;
}

/**
 * adaptive 态精细豁免窗（§5.2 / p2b-notes §4，legacy 名 `_waiveExtensionMs`）：
 *
 *   E         = mean(serviceMs 滚动窗 32)（无样本 → 冷启动 30s，调用方传入）
 *   elapsed   = mean(now − dispatchedAt)（在途集合已耗均长，Unit.active）
 *   waves     = ceil((ahead + busy + 1) / sem)   // 位置感知（含在途与自身波次）
 *   extension = max(1000, (waves − 1) × E + max(0, E − elapsed))
 *
 * 「剩余估计」= 当前波次在途剩余（E − 已耗均长）+ 后续波次按整 E（保守）；
 * 下限 1000ms（P1 保底：估计趋 0 不得立即再杀）。T1 封顶（不越过
 * arrivedAt + queueHardCapMs）在调用方（onTick）做——本函数只出未封顶值。
 * 纯函数导出：位置/在途两通道的数量行为直接单测（tests/sched/）。
 */
export function waiveExtensionMs(params: {
  eServiceMs: number;
  elapsedMs: number;
  ahead: number;
  busy: number;
  sem: number;
  floorMs?: number;
}): number {
  const floor = params.floorMs ?? 1000;
  const sem = Math.max(1, params.sem);
  const waves = Math.ceil((params.ahead + params.busy + 1) / sem);
  const remaining = Math.max(0, params.eServiceMs - params.elapsedMs);
  return Math.max(floor, (waves - 1) * params.eServiceMs + remaining);
}

/** 队列元素（内部）。fingerprint 即 identity 键（契约无独立指纹字段）。 */
interface QItem {
  identity: string;
  id?: string;
  prio: Priority;
  prioExplicit: boolean; // ext:* 显式档不做回声提级
  arrivedAt: number; // 首次到达；重入队不重置（T1 从首次到达起算，§5.2）
  deadline: number; // 自适应 deadline（可被 +1000ms 豁免一次延长）
  deadlineWaived: boolean;
  agingDone: boolean;
  /**
   * §19 park 冷却门（v0.9.0）：不早于此时刻放行。exactOptionalPropertyTypes
   * 纪律：不置 undefined 字段（缺键 = 无门）。门只作用于本 item——pump 对
   * 未到期门靠边（子队列队首门：门不摘、队不轮），到期由 onTick 兜底唤醒 pump。
   */
  notBefore?: number;
  result: undefined | 'dispatched' | 'error' | 'aborted';
  resolveGate: () => void;
  rejectGate: (err: unknown) => void;
}

/**
 * 单个 upstream 的调度单元：独立 sem + 独立队列 + 独立熔断/令牌桶/AIMD（§5.8「CPU 插槽」）。
 * 导出仅供单测直测（Unit.computeDeadline/meanServiceMs 边界；tests/sched/）——
 * 生产代码一律经 LlmScheduler，不直接构造本类。
 */
export class Unit {
  readonly id: string;
  /** shadow 态 sem=∞（纯代理 + 全遥测，A2）；enforce 态有效并发以 aimd.sem 为准。 */
  sem: { current: number };
  readonly shadow: boolean;
  readonly minC: number;
  readonly maxC: number;
  busy = 0;
  completed = 0;
  /** §5.7 熔断器（每 upstream 独立；open = 排队不转发）。 */
  readonly circuit: CircuitBreaker;
  /** §5.6 令牌桶（rpm 未配置 = null 停用）。 */
  readonly bucket: TokenBucket | null;
  /** §5.5 AIMD 三通道控制器（enforce 态经 onApply 驱动有效并发；shadow 只遥测）。 */
  readonly aimd: AimdController;
  /** 调度策略档（v0.18.0 起留档：Unit.setConcurrency 的 filler 钉核分支判定用）。 */
  readonly policy: 'guardian' | 'filler';
  /** 令牌桶衔接面：aimd 速率域罚/校准 → bucket（floor 单位 tokens/s → tokens/ms）。 */
  readonly rateControl: TokenRateControl | undefined;
  /** 每级：Map<identityKey, QItem[]>（插入序即轮询序——放行后重插到尾部实现 DRR）。 */
  readonly queues: Record<Priority, Map<string, QItem[]>> = {
    high: new Map(), normal: new Map(), batch: new Map(),
  };
  dispatchesSinceBatch = 0;
  readonly aimdTrack: { t: number; sem: number; why: string }[] = [];
  /** 滚动窗口（32）估计 E[service]；冷启动 30s（P1 决策）；仅成功样本（§5.5 采样口径同理）。 */
  readonly serviceMs: number[] = [];
  /**
   * AOSched-3（v0.15.0）filler 档：per-identity 虚拟运行时间（WFQ 记账，按
   * serviceMs/类权重 推进——类权重 high=4 / normal=2 / batch=1，EEVDF 的
   * vruntime 骨干；选源取最小者）与 EMA(serviceMs)（观测分类数据源，α=0.25，
   * 滞回带 [3s, 20s]）。Map 无界风险由 identity 天然收敛（会话数有限）+
   * vruntime 单调无漂移兜底；guardian 档不写不读（零开销零行为变化）。
   */
  readonly vruntime = new Map<string, number>();
  readonly identityEma = new Map<string, number>();
  lastDispatchAt: number | null = null;
  absorbed429 = 0;
  /** §19 park 档计数（v0.9.0）：只在三态决策判 park 时 +1（快照进 statsSnapshot.stats）。 */
  parked429 = 0;
  /** §19 passthrough 档计数（v0.9.0）：决策判 passthrough 时 +1（此前为死字段，快照化后激活）。 */
  passthrough429 = 0;
  stats = { admitted: 0, rejected: 0, queueTimeout: 0, admissionTimeout: 0 };
  /** 注入时钟（LlmScheduler 传入；单测全确定）。 */
  private readonly nowFn: () => number;
  /**
   * 在途集合（§30-P2 恢复，p2b-notes §4）：identity → dispatchedAt[]（FIFO）。
   * pump 放行时记、release 离场时删一笔——adaptive 豁免的 elapsed（在途已耗均长）
   * 估计数据源。release 无 meta（网关准入超时名额归还路径）归因不了该笔：靠
   * per-identity 256 笔上限防漂移堆积（超限丢最老——只影响 elapsed 估计的保守度，
   * 不影响 busy/sem 记账）。
   */
  readonly active = new Map<string, number[]>();
  /**
   * v0.16.0 Bug A：秒桶环形（3×1s）——队列深度 /「在途+等待」压力的区间峰值。
   * 队列深度只在 pushItem 增长（放行净零、release/timeout 为负），压力
   * （busy+queueLen）同构，故峰值必在 push 瞬间取得，pushItem 一处记账即精确。
   * 环按注入时钟的墙钟秒分桶（sec 撞桶用 nowSec−b.sec<3 过滤旧桶）；
   * **读取不消费**——statsSnapshot 多读者互不偷峰值，衰减靠环形过期。
   */
  private readonly queuePeakRing: { sec: number; peak: number }[] = [
    { sec: -1, peak: 0 }, { sec: -1, peak: 0 }, { sec: -1, peak: 0 },
  ];
  private readonly pressurePeakRing: { sec: number; peak: number }[] = [
    { sec: -1, peak: 0 }, { sec: -1, peak: 0 }, { sec: -1, peak: 0 },
  ];

  constructor(
    id: string,
    mode: 'shadow' | 'enforce',
    concurrency: number,
    minC: number,
    maxC: number,
    p2: {
      rpm: number | null;
      rpmBurst: number | null;
      circuit: { windowMs: number; failRatio: number; openMs: number };
      aimd: { successStreak: number; latencyTargetMs: number | null; settlementMs: number; policy: 'guardian' | 'filler' };
    },
    hooks: { onBucketAvailable: (unit: Unit) => void; now: () => number },
  ) {
    this.id = id;
    this.shadow = mode === 'shadow';
    this.sem = { current: this.shadow ? Infinity : concurrency };
    this.nowFn = hooks.now;
    this.minC = minC;
    this.maxC = maxC;
    this.policy = p2.aimd.policy;
    this.circuit = new CircuitBreaker({
      windowMs: p2.circuit.windowMs,
      failureRateThreshold: p2.circuit.failRatio,
      openMs: p2.circuit.openMs,
      now: this.nowFn, // P3：注入时钟贯通熔断器（三态惰性翻转随调度核时钟；缺省 Date.now
      // 不变）——此前未接，测试用假时钟时 open→half-open 的到期翻转永远不发生
      //（tests/sched 的 AG-2 集成用例只能用真实短窗绕开），单测确定性被破坏。
    });
    this.bucket = p2.rpm === null
      ? null
      // v0.20.1 BUG-1 修复：桶量纲是 tokensPerMs（tokenbucket.ts 头注「每秒请求数 ÷
      // 1000 即 tokensPerMs」），RPM→每秒→每毫秒需两步换算 rpm/60/1000。此前只除 60
      // 把「每秒请求数」当 tokensPerMs 喂入，等效 RPM×1000，令牌桶形同虚设
      // （2026-11-01 核验 BUG-1，补丁级实证 /60/1000 后节流恢复）。
      : new TokenBucket(p2.rpmBurst ?? concurrency, p2.rpm / 60 / 1000, {
          onAvailable: () => hooks.onBucketAvailable(this),
          now: hooks.now, // 注入时钟贯通到桶（补币/窗口校准随调度核时钟；缺省 Date.now 不变）
        });
    this.aimd = new AimdController({
      minC,
      maxC,
      initialC: concurrency,
      successStreak: p2.aimd.successStreak,
      latencyTargetMs: p2.aimd.latencyTargetMs,
      settlementMs: p2.aimd.settlementMs,
      policy: p2.aimd.policy,
      shadow: this.shadow,
      onApply: (sem, why) => {
        if (this.shadow) return; // 防御：shadow 只遥测（控制器侧已不调，双保险）
        this.sem.current = sem;
        this.aimdTrack.push({ t: this.nowFn(), sem, why });
      },
    });
    // AOSched-3（v0.15.0）：filler 档控制器初始即 maxC——构造后同步进 unit.sem，
    // 消除「stats sem 与 aimd.current 口径分裂」（2026-10-30 诊断：面板核数与
    // 有效闸门不一致掩盖塌缩）。guardian 档 initialC=concurrency，同步为幂等。
    if (!this.shadow) this.sem.current = this.aimd.sem;
    this.rateControl = this.bucket
      ? {
          applyPenalty: (penalty: RatePenalty) => {
            this.bucket?.applyPenalty(penalty.factor, penalty.floor / 1000); // tokens/s → tokens/ms
          },
          calibrateWindow: (c: RateWindowCalibration) => {
            // 头档：windowMs 即重试窗边界（语义同 retryAfterMs）；估计/默认档按观察窗处理。
            if (c.source === 'retry-after-header') this.bucket?.calibrateWindow({ retryAfterMs: c.windowMs });
            else this.bucket?.calibrateWindow({ observedIntervalMs: c.windowMs });
          },
        }
      : undefined;
    this.aimdTrack.push({ t: this.nowFn(), sem: this.sem.current, why: 'init' });
  }

  /** enforce 态有效并发 = aimd.sem（惰性结算）；shadow = ∞。 */
  semLimit(): number {
    return this.shadow ? Infinity : this.aimd.sem;
  }

  /**
   * v0.18.0 admin `concurrency` 热切（每 upstream 独立执行）：
   * maxC = max(v, minC)（AIMD 上界随核心数走，下界不动）；**filler 档**额外
   * forceC 钉核——上调即时满填（不等 success-streak 逐格爬）、收缩即时让闸门
   * 看到（在途请求不中断，只停新放行）；**guardian 档**只改界，current 仍由
   * AIMD 三通道探测（越界由 applyLimits 夹逼）。
   */
  setConcurrency(v: number): void {
    this.aimd.applyLimits({ maxC: Math.max(v, this.minC) });
    if (this.policy === 'filler') this.aimd.forceC(v, 'admin-concurrency');
  }

  /** AOSched-3 filler：类权重（EEVDF vruntime 推进的分母；见 Unit.vruntime 注）。 */
  static classWeight(prio: Priority): number {
    return prio === 'high' ? 4 : prio === 'normal' ? 2 : 1;
  }

  /** AOSched-3 filler：请求成功离场时推进 vruntime + 更新 EMA（仅 filler 档调用）。 */
  observeCompletion(identity: string, serviceMs: number, prio: Priority): void {
    const w = Unit.classWeight(prio);
    this.vruntime.set(identity, (this.vruntime.get(identity) ?? 0) + Math.max(0, serviceMs) / w);
    const prev = this.identityEma.get(identity);
    this.identityEma.set(identity, prev === undefined ? serviceMs : 0.25 * serviceMs + 0.75 * prev);
  }

  /**
   * AOSched-3 filler：观测分类（入队时，未显式声明优先级的请求）。
   * EMA(serviceMs) < 3s → high（IO 类上浮）；> 20s → batch（长流下沉）；
   * 带间滞回天然防抖；无观测史（冷启动）保持原 prio 不动。
   */
  reclassifyPrio(prio: Priority, identity: string): Priority {
    const ema = this.identityEma.get(identity);
    if (ema === undefined) return prio;
    if (ema < 3000 && prio === 'normal') return 'high';
    if (ema > 20000 && prio === 'normal') return 'batch';
    return prio;
  }

  queueLen(): number {
    let n = 0;
    for (const q of Object.values(this.queues)) {
      for (const items of q.values()) n += items.length;
    }
    return n;
  }

  pushItem(item: QItem, front = false): void {
    const q = this.queues[item.prio];
    let arr = q.get(item.identity);
    if (!arr) { arr = []; q.set(item.identity, arr); }
    if (front) arr.unshift(item);
    else arr.push(item);
    // v0.16.0 Bug A：区间峰值记账（见 queuePeakRing 注）。pump 的「退回队首」
    // 与 aging 提级的 re-push 是同深度恢复，同值重记无害。
    const nowSec = Math.floor(this.nowFn() / 1000);
    const qLen = this.queueLen();
    this.notePeak(this.queuePeakRing, nowSec, qLen);
    this.notePeak(this.pressurePeakRing, nowSec, qLen + this.busy);
  }

  /** 秒桶记账：撞桶清零、取 max（环形 3 桶，sec 用墙钟秒，旧桶由 peakOf 过滤）。 */
  private notePeak(ring: { sec: number; peak: number }[], nowSec: number, value: number): void {
    const b = ring[nowSec % ring.length];
    if (b === undefined) return;
    if (b.sec !== nowSec) { b.sec = nowSec; b.peak = 0; }
    if (value > b.peak) b.peak = value;
  }

  /** 区间峰值读取：环内「新鲜桶」（nowSec−b.sec<3）的 max；读取不消费。 */
  private peakOf(ring: { sec: number; peak: number }[], nowSec: number): number {
    let m = 0;
    for (const b of ring) {
      if (b.sec < 0 || nowSec - b.sec >= ring.length) continue;
      if (b.peak > m) m = b.peak;
    }
    return m;
  }

  /** v0.16.0 Bug A：三队列深度合计的区间峰值（近 ≤3s；statsSnapshot/单测用）。 */
  queuePeak(): number {
    return this.peakOf(this.queuePeakRing, Math.floor(this.nowFn() / 1000));
  }

  /** v0.16.0 Bug A：「在途+等待」（busy+queueLen）的区间峰值（近 ≤3s）。 */
  pressurePeak(): number {
    return this.peakOf(this.pressurePeakRing, Math.floor(this.nowFn() / 1000));
  }

  removeItem(item: QItem): boolean {
    const q = this.queues[item.prio];
    const arr = q.get(item.identity);
    if (!arr) return false;
    const i = arr.indexOf(item);
    if (i === -1) return false;
    arr.splice(i, 1);
    if (arr.length === 0) q.delete(item.identity);
    return true;
  }

  /** E[service]：窗口均值；空窗 → 冷启动估计 30s（P1 决策）。 */
  meanServiceMs(defaultServiceMs: number): number {
    if (this.serviceMs.length === 0) return defaultServiceMs;
    let sum = 0;
    for (const v of this.serviceMs) sum += v;
    return sum / this.serviceMs.length;
  }

  /** 在途集合入册（pump 放行时；p2b-notes §4 `item.dispatchedAt` 的集合化形态）。 */
  markDispatched(identity: string, at: number): void {
    let arr = this.active.get(identity);
    if (!arr) { arr = []; this.active.set(identity, arr); }
    arr.push(at);
    if (arr.length > 256) arr.shift(); // 无 meta release 归因缺失的防漂移上限（见 active 注）
  }

  /** 在途集合离场（release 时；identity 缺席 = 归因不了，跳过——见 active 注）。 */
  markLeft(identity: string | undefined): void {
    if (identity === undefined) return;
    const arr = this.active.get(identity);
    if (!arr || arr.length === 0) return;
    arr.shift();
    if (arr.length === 0) this.active.delete(identity);
  }

  /** 在途已耗均长（elapsed）：mean(now − dispatchedAt)；空在途 → 0（剩余项取满 E）。 */
  meanElapsedMs(now: number): number {
    let sum = 0;
    let n = 0;
    for (const arr of this.active.values()) {
      for (const t0 of arr) {
        sum += Math.max(0, now - t0);
        n++;
      }
    }
    return n === 0 ? 0 : sum / n;
  }

  /**
   * 自适应 deadline（§5.2）：arrivedAt + admissionTimeoutMs（基项）+
   * (queueAhead / sem) × E[service]。不越 T1 硬顶（onTick 另判 queueHardCapMs）。
   */
  computeDeadline(item: QItem, admissionTimeoutMs: number, defaultServiceMs: number): number {
    const e = this.meanServiceMs(defaultServiceMs);
    const ahead = this.queueLen();
    const est = (ahead / Math.max(1, this.semLimit())) * e;
    return item.arrivedAt + admissionTimeoutMs + est;
  }

  estimateWaitMs(admissionTimeoutMs: number, defaultServiceMs: number): number {
    const e = this.meanServiceMs(defaultServiceMs);
    return (this.queueLen() / Math.max(1, this.semLimit())) * e;
  }
}

export interface SchedulerOptions {
  mode: 'shadow' | 'enforce';
  admissionTimeoutMs: number;
  /**
   * T1 准入硬顶 ms（从到达起算；§5.2）。高-2 批由 deadlineMs 拆分更名
   * （queueHardCapMs）；本核内语义不变——watchdog 触顶出 ADMISSION_TIMEOUT。
   */
  queueHardCapMs: number;
  /** §5.6 令牌桶：per-upstream RPM；null = 停用（P2 起默认 240，§14）。 */
  rpm?: number | null;
  /** §5.6 burst；缺省派生 concurrency。 */
  rpmBurst?: number | null;
  /** §5.7 熔断器参数（默认 60s 窗 / 50% / open 30s）。 */
  circuit?: { windowMs: number; failRatio: number; openMs: number };
  /** §5.5 AIMD 三通道参数（默认 streak 20 / L_target 350 / 窗 5s）。 */
  aimd?: { successStreak: number; latencyTargetMs: number | null; settlementMs: number };
  /** §14 per-upstream RPM 覆盖（id → 覆盖值；未列出的 upstream 回退 rpm/rpmBurst）。 */
  perUpstreamRpm?: Record<string, { rpm: number | null; rpmBurst: number | null }>;
  /**
   * §30-P2 恢复（v0.8.0）：deadline 对照开关（§5.2/p2b-notes §4）。缺省 'fixed' =
   * P1 现状（队首+满载豁免恰一次 +1000ms，行为逐位不变）；'adaptive' 启用精细豁免
   * waiveExtensionMs（位置感知 × 在途剩余，T1 封顶）。可经 registerAdminAppliers
   * 的 queueDeadlineMode 键热切（§29.4-16）。
   */
  queueDeadlineMode?: 'fixed' | 'adaptive';
  /** §30-P2 恢复（v0.8.0）：§18 starve 强推预留位，缺省 false 行为不变；可热切。 */
  reserveSlotForHigh?: boolean;
  /**
   * §19/§5.12（v0.9.0）：park 水位门 0<r≤1，缺省 0.9。可经 registerAdminAppliers
   * 的 queueFullRatio 键热切（非法值 throw）。
   */
  queueFullRatio?: number;
  /**
   * §19/§5.12（v0.9.0）：每 upstream 排队上限（结构性防死锁 §7-2；BACKPRESSURE
   * 与 park 水位判定同源同值）。缺省 64（此前硬编码值，缺省行为零变化）；
   * smoke/测试经 gateway.queueMax 收紧构造「重入队即满水位」。
   */
  queueMax?: number;
  /**
   * §14.1（v0.11 中批④）：per-upstream 初始并发覆盖（id → 值；未列出的 upstream
   * 回退构造参数 concurrency）。域合法性（≥1、界内）由 normalizeConfig 负责。
   */
  perUpstreamConcurrency?: Record<string, number>;
  /** §5.5（v0.11 中批⑧）：AIMD 并发下界，缺省 1（原硬编码值，行为零变化）。 */
  minConcurrency?: number;
  /** §5.5（v0.11 中批⑧）：AIMD 并发上界，缺省 max(2, 2×base)（原硬编码式）。 */
  maxConcurrency?: number;
  /**
   * AOSched-3（v0.15.0）：调度策略档。'guardian'（缺省）= v2 守门人语义零变化；
   * 'filler' = 填泵人——AIMD 不再乘减（仅并发域 429 例外）且初始即填满 maxC、
   * 队列内选源由 DRR 轮询换为最小 vruntime（WFQ，服务时间感知）、入队时按
   * per-identity EMA(serviceMs) 观测自动浮沉分类。见 SCHEDULER-V3-DESIGN.md。
   */
  policy?: 'guardian' | 'filler';
  /**
   * B3 身份台账（statsSnapshot 挂载 identities 段；实例由 gateway 注入并自行
   * attach 到 events。结构化注入：本模块不 import 实现类，测试可注入 fake）。
   */
  identityLedger?: { snapshot(queuedProvider?: (identityKey: string) => number): IdentitiesSnapshot };
  /** C10 缓存遥测（statsSnapshot 挂载 cache 段；attach 由 gateway 负责）。 */
  cacheTelemetry?: { snapshot(): CacheSnapshot };
  /** 时钟注入（缺省 Date.now；tests/sched/ 全确定单测的 seam）。 */
  now?: () => number;
}

/**
 * LlmScheduler — 三队列 + DRR + starve/aging + 自适应 deadline + watchdog（§5.2）。
 * acquire() resolve 即「slot 已占」，此后调用方必须恰好 release() 一次；
 * Gate1 重试保持在 slot 内（v1.3-R1：重试不重新入队——重试发生在
 * forwardWithRetry 内部，本调度器对此无感知，slot 不释放）。
 */
export class LlmScheduler {
  private readonly opts: SchedulerOptions;
  /** 进程内事件流（八事件，telemetry-notes §2.2；消费者由 gateway attach）。 */
  readonly events = new GatewayEvents();
  private readonly units = new Map<string, Unit>();
  /** §5.1 usage 段记账：per-upstream 累计（release meta 驱动，ok 请求恰一条）。 */
  private readonly usageTotals = new Map<string, UpstreamUsageTotals>();
  /** §5.1 usage.recent（≤32，新→旧）。 */
  private readonly usageRecent: UsageRecentEntry[] = [];
  /** 熔断三态迁移 diff 缓存（onTick；初值登记不 emit）。 */
  private readonly circuitPrev = new Map<string, string>();
  /**
   * 每 upstream 外部 sem 上限（§29.4-15 多 key：有效并发 ≤ 可用 key 数）。
   * provider 返回 null/非有限数 = 该 upstream 无上限；仅 enforce 态由调用方
   * 设置（shadow 态纯代理，不设 cap——semLimit 本就 ∞，避免误封顶）。
   */
  private readonly semCaps = new Map<string, () => number | null>();
  /**
   * 每 upstream 上一拍有效 sem 上限快照（P2-D 恢复唤醒，2026-11-08）：onTick
   * 采样 effectiveSemLimit，升高即补一拍 pump。多 key 全冷却时 effectiveSemLimit
   * 钳 0 → pump 的 while 恒不进（队列存货滞留）；KeyPool 冷却复活是惰性的
   * （activeCount() 被读到才翻状态），无事件驱动 pump——容量恢复后存货只能等到
   * QUEUE_TIMEOUT 全灭。本采样顺带驱动惰性复活（每拍读一次 activeCount）。
   */
  private readonly prevSemLimits = new Map<string, number>();
  /** 指纹回声窗口：fingerprint → 过期时间（QUEUE_TIMEOUT 记录；60s 窗，P1 决策）。 */
  private readonly echo = new Map<string, number>();
  /**
   * 请求级派发时刻（id → dispatchedAt）。P1 修复（v0.14.3）：serviceMs 采样原用
   * unit.lastDispatchAt（每次 acquire 都刷新），并发>1 时记录的是「任意两次派发的
   * 间隔」而非该请求真实服务时长 → meanServiceMs 失真 → 自适应 deadline/豁免估计
   * 系统性偏差。现按请求 id 记真实派发时刻，release 时消费；无 id/漏记兜底旧行为。
   * 容量保护：>2048 时逐出最旧（release 漏调的有界泄漏兜底）。
   */
  private readonly dispatchTs = new Map<string, number>();
  /**
   * AOSched-3 filler（v0.15.0）：id → {identity, prio}（release 时推进 vruntime
   * 需要类权重；与 dispatchTs 同生命周期：pump 记、release 删、>2048 逐出最旧）。
   */
  private readonly dispatchMeta = new Map<string, { identity: string; prio: Priority }>();
  private readonly queuedSamples: number[] = []; // 最近 256 条排队耗时（stats 用）
  private readonly identityModeCounts: Record<string, number> = {};
  /**
   * v0.16.0 Bug B：per-upstream 生成速率 EMA（tok/s per slot）。近期完成请求
   * output ÷ serviceMs 的指数滑动平均（α=0.25，与 Unit.identityEma 同参）——
   * usage 只在请求收尾一次性落账（GLM 末 chunk），逐秒真实生成速率原理上不可得，
   * 数学拟合是用户拍板口径：瞬时生成速率 ≈ 本 EMA × 当前在途数（客户端呈现，
   * 聚合层按 busy 加权平均成 totals.estOutputTokPerSecPerSlot）。喂样条件
   * usagePresent && output>0 && svcMs>0（0 样本不喂，EMA 不被污染）。
   */
  private readonly outputRateEma = new Map<string, { value: number; samples: number; at: number }>();
  /** 生成速率 EMA 平滑系数（Unit.identityEma 同参）。 */
  private static readonly OUTPUT_RATE_EMA_ALPHA = 0.25;
  /**
   * §30-P2 恢复：per-identity 放行计数（identityDispatchSnapshot 的 dispatched 项）。
   * 键 = `prio|mode|identityKey`；1024 键上限，超限新键的放行只进 truncated 计数。
   */
  private readonly dispatchCounts = new Map<string, number>();
  private dispatchOverCap = 0; // 超 1024 键上限后的放行事件数（truncated 的事件口径项）
  /** §30-P2 恢复：热切开关（构造取配置初值；registerAdminAppliers 运行中改写）。 */
  private deadlineMode: 'fixed' | 'adaptive';
  private reserveHigh: boolean;
  /** AOSched-3（v0.15.0）：调度策略档（缺省 guardian = v2 行为零变化）。 */
  private readonly policy: 'guardian' | 'filler';
  /** 有 per-upstream rpm/rpmBurst 显式覆盖的 upstream（rpm 热切时跳过，§14 覆盖语义）。 */
  private readonly rpmOverridden = new Set<string>();
  /** 有 per-upstream baseConcurrency 显式覆盖的 upstream（concurrency 热切时跳过，§14 覆盖语义）。 */
  private readonly concurrencyOverridden = new Set<string>();
  /** v0.18.0 admin `concurrency` 热切现值（null = 未热切过，面板回配置文件值）。 */
  private hotConcurrency: number | null = null;
  private draining = false;
  private inFlight = 0;
  private readonly now: () => number;
  private readonly startedAt = Date.now();
  private readonly tickTimer: NodeJS.Timeout;

  // ---- P1 参数（设计说明.md 决策表，原样保留）----
  private readonly starveN = 8;            // batch 防饿死：每放行 8 个非 batch 强制放 1 个 batch
  private readonly agingPromoteMs = 30000; // batch 等待 30s 提为 normal（保留 arrivedAt）
  private readonly queueMax: number;       // 结构性防死锁（§7-2；v0.9.0 起可配，BACKPRESSURE 与 park 水位同源）
  private readonly echoWindowMs = 60000;   // 指纹回声窗口 60s
  private readonly defaultServiceMs = 30000; // E[service] 冷启动估计
  private readonly watchdogWaiveMs = 1000; // watchdog 豁免窗：队首 + 满载豁免一次 +1000ms
  private readonly backpressureRetryAfterMs = 15000; // > dsh maxDelayMs 10s，促放弃（§5.12）
  private readonly drainMs = 30000;        // 优雅停机排水预算（§13.2）
  // ---- §19 park 节流边界（p2b-notes §3 拍板）----
  private readonly parkFloorMs = 500;      // 无头/过短冷却地板（防热循环）
  private readonly parkCeilMs = 30000;     // 超长冷却封顶（超长窗口本就该透传，同 gate1 的 >120s 直通同型）
  /**
   * §19 park 水位门（可热切，构造取配置初值）：重入队后水位 (queueLen+1)/queueMax
   * ≥ 此值 → 不 park 改透传。0<r≤1（applier 逐条拒绝非法值）。
   */
  private queueFullRatio: number;

  constructor(upstreams: string[], concurrency: number, opts: SchedulerOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    // §30-P2 恢复：对照开关缺省 fixed / 预留位缺省 false —— 缺省行为零变化。
    this.deadlineMode = opts.queueDeadlineMode ?? 'fixed';
    this.reserveHigh = opts.reserveSlotForHigh === true;
    // AOSched-3（v0.15.0）：策略档缺省 guardian（v2 零变化）。
    this.policy = opts.policy === 'filler' ? 'filler' : 'guardian';
    // §19：水位门缺省 0.9、排队上限缺省 64（= v0.9.0 前硬编码值，缺省行为零变化）。
    this.queueFullRatio = opts.queueFullRatio ?? 0.9;
    this.queueMax = opts.queueMax ?? 64;
    const p2 = {
      rpm: opts.rpm ?? null,
      rpmBurst: opts.rpmBurst ?? null,
      circuit: opts.circuit ?? { windowMs: 60_000, failRatio: 0.5, openMs: 30_000 },
      aimd: { ...(opts.aimd ?? { successStreak: 20, latencyTargetMs: 350, settlementMs: 5_000 }), policy: this.policy },
    };
    const hooks = { onBucketAvailable: (unit: Unit) => this.pump(unit), now: this.now };
    // §5.5（v0.11 中批⑧）：AIMD 并发界可配——min 缺省 1、max 缺省按 base 派生
    // max(2, 2×base)（原硬编码式，缺省行为零变化）。per-upstream baseConcurrency
    //（v0.11 中批④）覆盖该 upstream 的 AIMD 起点；其 base 高于全局 max 时不钳死
    // AIMD 上界（maxC 取两者较大——显式覆盖的容量意图优先于全局界）。
    const minC = opts.minConcurrency ?? 1;
    for (const id of upstreams) {
      const ov = opts.perUpstreamRpm?.[id];
      if (ov !== undefined) this.rpmOverridden.add(id);
      if (opts.perUpstreamConcurrency?.[id] !== undefined) this.concurrencyOverridden.add(id);
      const c0 = opts.perUpstreamConcurrency?.[id] ?? concurrency;
      const maxC = Math.max(opts.maxConcurrency ?? Math.max(2, c0 * 2), c0);
      const uP2 = ov ? { ...p2, rpm: ov.rpm, rpmBurst: ov.rpmBurst } : p2;
      this.units.set(id, new Unit(id, opts.mode, c0, minC, maxC, uP2, hooks));
    }
    this.tickTimer = setInterval(() => this.onTick(), 250);
    this.tickTimer.unref?.();
  }

  private unitOf(upstream: string): Unit {
    return this.units.get(upstream) as Unit;
  }

  /**
   * §29.4-15 多 key：设置/清除（cap=null）某 upstream 的可用 key 数上限。
   * 放行闸门与 watchdog 满载判定都改用 effectiveSemLimit（min(aimd, cap)）。
   */
  setSemCap(upstream: string, cap: (() => number | null) | null): void {
    if (cap === null) this.semCaps.delete(upstream);
    else this.semCaps.set(upstream, cap);
  }

  /** 有效并发上限 = min(unit.semLimit, semCap)（§29.4-15；cap 缺失/非有限数 → 无封顶）。 */
  private effectiveSemLimit(unit: Unit): number {
    const cap = this.semCaps.get(unit.id);
    if (cap === undefined) return unit.semLimit();
    const v = cap();
    if (v === null || !Number.isFinite(v)) return unit.semLimit();
    return Math.min(unit.semLimit(), Math.max(0, Math.floor(v)));
  }

  /**
   * 排队并等待 slot。resolve 即 slot 已占（调用方此后必须 release 一次）。
   * reject 携带 GatewayError（DRAIN / UPSTREAM_FAILED / BACKPRESSURE /
   * QUEUE_TIMEOUT / ADMISSION_TIMEOUT）。
   */
  async acquire(upstream: string, req: SchedulableRequest): Promise<void> {
    if (this.draining) {
      throw new GatewayError('DRAIN', 'gateway draining; new requests not queued', { retryAfterMs: this.drainMs });
    }
    const unit = this.unitOf(upstream);
    if (!unit) {
      throw new GatewayError('UPSTREAM_FAILED', `upstream ${upstream} not registered`);
    }
    if (unit.queueLen() >= this.queueMax) {
      unit.stats.rejected++;
      // 大 Retry-After（> dsh maxDelayMs 默认 10s）→ dsh 放弃重试、错误直达模型（§5.12）。
      const wait = Math.ceil(unit.estimateWaitMs(this.opts.admissionTimeoutMs, this.defaultServiceMs));
      this.events.emit('admission', {
        id: req.id ?? '', upstream, action: 'backpressure',
        identityKey: req.identity, identityMode: modeOfKey(req.identity), code: 'BACKPRESSURE',
      });
      throw new GatewayError('BACKPRESSURE', 'queue full', {
        retryAfterMs: Math.max(this.backpressureRetryAfterMs, wait),
        context: { queueLen: unit.queueLen(), queueMax: this.queueMax, waitEstimateMs: wait },
      });
    }
    const prioExplicit = req.identity.startsWith('ext:');
    // AOSched-3 filler：未显式声明优先级（头/defaultPriority 都没设）的请求按
    // per-identity EMA(serviceMs) 观测浮沉（<3s → high、>20s → batch，带间滞回；
    // 无观测史保持原值）。guardian 档零变化。
    const effectivePrio: Priority = this.policy === 'filler' && req.priorityExplicit !== true
      ? unit.reclassifyPrio(req.priority, req.identity)
      : req.priority;
    const item: QItem = {
      identity: req.identity,
      ...(req.id !== undefined ? { id: req.id } : {}),
      prio: effectivePrio,
      prioExplicit,
      arrivedAt: req.enqueueTs, // 重入不重置（T1 从首次到达起算）
      ...(req.notBefore !== undefined ? { notBefore: req.notBefore } : {}), // §19 park 冷却门（缺键 = 无门）
      deadline: 0,
      deadlineWaived: false,
      agingDone: false,
      result: undefined,
      resolveGate: () => {},
      rejectGate: () => {},
    };
    const mode = req.identity.startsWith('ext:') ? 'explicit'
      : req.identity.startsWith('hdr:') ? 'header'
      : req.identity.startsWith('pfx:') ? 'prefix' : 'route';
    this.identityModeCounts[mode] = (this.identityModeCounts[mode] ?? 0) + 1;
    this.applyEcho(item);
    item.deadline = unit.computeDeadline(item, this.opts.admissionTimeoutMs, this.defaultServiceMs);
    // 注：曾尝试「park 重入队 deadline 基项按重入时刻重算」（v0.14.4 草案），实测
    // 破坏 §5.2 语义——park 循环应被自适应 deadline 以 QUEUE_TIMEOUT 优雅收场
    //（预算内杀），重置后反而熬到 T1 硬顶以 ADMISSION_TIMEOUT 真死（rt3-b/c
    // 断言 + 60s 实跑佐证）。「重入消耗总准入预算」为 §19 刻意设计，已撤回。
    // 先挂 gate resolver 再入队——pump 可能在 push 的同一轮内放行（空载直通）。
    const gate = new Promise<void>((resolve, reject) => {
      item.resolveGate = resolve;
      item.rejectGate = reject;
    });
    unit.pushItem(item);
    this.pump(unit);
    this.events.emit('admission', {
      id: req.id ?? '', upstream, action: 'queued',
      identityKey: req.identity, identityMode: modeOfKey(req.identity),
    });
    await gate;
    // resolve 只在 dispatched 路径发生；error/aborted 走 reject。
    unit.lastDispatchAt = this.now();
    if (item.id !== undefined) this.noteDispatch(item.id, unit.lastDispatchAt);
    this.inFlight++;
    this.events.emit('admission', {
      id: req.id ?? '', upstream, action: 'admitted',
      identityKey: req.identity, identityMode: modeOfKey(req.identity),
      queuedMs: this.now() - item.arrivedAt,
    });
  }

  /**
   * 原语结束：释放 slot、按 outcome 喂 §5.7 熔断反馈与 §5.5 AIMD 通道、pump。
   * 每个 acquire 必须恰好调一次。反馈分类（§5.7）：
   *   ok → circuit 'ok' + aimd 成功通道；timeout-kill → circuit + aimd 超时通道；
   *   upstream-5xx / gate2-broken → circuit 失败 + aimd 非拥塞（不减 sem）；
   *   rate-limited（429 吸收/准入超时名额归还等）→ 纯记账，两通道都不喂
   *   （负载与健康是两条通道，429 归 absorb429 走归因路径）。
   */
  release(upstream: string, outcome: ReleaseOutcome = 'ok', meta?: ReleaseMeta): void {
    const unit = this.unitOf(upstream);
    if (!unit) return;
    // P1 修复（v0.14.3）：优先取本请求的派发时刻（noteDispatch 记录）；漏记兜底
    // unit.lastDispatchAt（旧行为）。无论 outcome 都即时清理，防泄漏。
    const dispTs = meta?.id !== undefined ? this.dispatchTs.get(meta.id) : undefined;
    if (meta?.id !== undefined) {
      this.dispatchTs.delete(meta.id);
      this.dispatchMeta.delete(meta.id);
    }
    unit.busy--;
    unit.completed++;
    this.inFlight--;
    // §30-P2 恢复：在途集合离场（adaptive 豁免的 elapsed 数据源；meta 缺席跳过）。
    unit.markLeft(meta?.identity);
    // ---- 遥测事件（telemetry-notes §2.2）：left 恒发；ok 且 meta.identity 在场
    // 时恰发一条 usage 事件 + §5.1 usage 段累计（每 ok 请求恰一条）。
    this.events.emit('admission', {
      id: meta?.id ?? '', upstream, action: 'left',
      identityKey: meta?.identity ?? '',
      identityMode: meta?.identity !== undefined ? modeOfKey(meta.identity) : 'rt',
      outcome,
    });
    if (outcome === 'ok' && meta?.identity !== undefined) {
      const u = meta.usage ?? null;
      const present = meta.usagePresent === true && u !== null;
      this.events.emit('usage', {
        id: meta.id ?? '', upstream,
        identityKey: meta.identity, identityMode: modeOfKey(meta.identity),
        stream: meta.stream === true, usage: present ? u : null, usagePresent: present,
        vendor: meta.vendor ?? 'unknown', ttftMs: meta.ttftMs ?? null, simCache: meta.simCache ?? null,
      });
      const tot = this.usageTotals.get(upstream)
        ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, requests: 0, usageAbsent: 0 };
      tot.requests++;
      if (!present) tot.usageAbsent++;
      if (u !== null) {
        tot.inputTokens += u.input ?? 0;
        tot.outputTokens += u.output ?? 0;
        tot.cacheReadTokens += u.cacheRead ?? 0;
        tot.cacheWriteTokens += u.cacheWrite ?? 0;
        tot.totalTokens += u.total ?? ((u.input ?? 0) + (u.cacheRead ?? 0) + (u.output ?? 0));
      }
      this.usageTotals.set(upstream, tot);
      this.usageRecent.unshift({
        t: this.now(), id: meta.id ?? '', upstream,
        identityKey: meta.identity, identityMode: modeOfKey(meta.identity),
        vendor: meta.vendor ?? 'unknown',
        input: u?.input ?? null, output: u?.output ?? null, cacheRead: u?.cacheRead ?? null,
        usagePresent: present,
      });
      if (this.usageRecent.length > 32) this.usageRecent.pop();
    }
    switch (outcome) {
      case 'ok': {
        const base = dispTs ?? unit.lastDispatchAt;
        const svcMs = base !== null ? this.now() - base : 0;
        unit.serviceMs.push(svcMs);
        if (unit.serviceMs.length > 32) unit.serviceMs.shift();
        // v0.16.0 Bug B：生成速率 EMA 喂样（per-slot tok/s；0 样本不喂）。
        // svcMs 为 0（无派发时刻兜底路径）跳过——除零失真不进估计。
        if (meta?.usagePresent === true && svcMs > 0) {
          const cu = meta.usage ?? null;
          const out = cu?.output;
          if (typeof out === 'number' && out > 0) {
            const rate = (out / svcMs) * 1000;
            const prev = this.outputRateEma.get(upstream);
            const value = prev === undefined
              ? rate
              : LlmScheduler.OUTPUT_RATE_EMA_ALPHA * rate + (1 - LlmScheduler.OUTPUT_RATE_EMA_ALPHA) * prev.value;
            this.outputRateEma.set(upstream, { value, samples: (prev?.samples ?? 0) + 1, at: this.now() });
          }
        }
        // AOSched-3 filler：v3 记账——vruntime 推进（WFQ/EEVDF 骨干）+ EMA 更新
        // （观测分类数据源）。meta.identity 缺席跳过（与 usage 段同口径）。
        if (this.policy === 'filler' && meta?.identity !== undefined) {
          const dm = meta.id !== undefined ? this.dispatchMeta.get(meta.id) : undefined;
          unit.observeCompletion(meta.identity, svcMs, dm?.prio ?? 'normal');
        }
        unit.circuit.record('ok');
        unit.aimd.recordSuccess();
        break;
      }
      case 'timeout-kill':
        unit.circuit.record('timeout-kill');
        unit.aimd.onTimeout();
        break;
      case 'upstream-5xx':
        unit.circuit.record('upstream-5xx');
        unit.aimd.onNonCongestionFailure();
        break;
      case 'gate2-broken':
        unit.circuit.record('gate2-broken');
        unit.aimd.onNonCongestionFailure();
        break;
      case 'rate-limited':
        // AG-2：探针在上游吃 429/4xx 时网关按 drop('rate-limited') 收场——此前
        // 本分支纯记账不触 circuit，half-open 探针位永不归还（probeInFlight 恒
        // true → 熔断永久卡半开，该 upstream 调度全瘫至重启）。record('rate-limited')
        // 按修复后语义：closed/open 态 no-op（429 不入窗，§5.13 两条通道不变），
        // half-open 态归还探针位放回 half-open（非健康信号不重开，可再次探测）。
        unit.circuit.record('rate-limited');
        break; // 纯记账（不入窗，§5.13）
    }
    this.pump(unit);
  }

  /**
   * §19/§5.12 Retry-After 三态协调（v0.9.0，重写 v0.8.0 前的 void 吸收版）：
   *
   *   ① 归因照旧（§5.5 头优先 + 启发式兜底）——三态都跑 aimd.report429：429 就是
   *      429，处置（吸收/驻留/透传）与归因（并发域乘减 sem / 速率域罚令牌桶）
   *      正交；归因决策与证据由控制器留痕（describe().attributions）。
   *   ② 三态裁决（p2b-notes §3 拍板）：
   *      - absorb：吸收预算内（attemptsUsed < absorbMax；预算由 gateway 传参，
   *        调度核不自己数）→ 网关立即重排队重试（F6 既有行为）；
   *      - park：预算耗尽 且 重入队后水位 (queueLen+1)/queueMax < queueFullRatio
   *        → 挂 notBefore 冷却门排队消化（§19「首选排队消化，429+Retry-After
   *        仅作队列将满时的最后一档」）；parkMs = clamp(retryAfterMs, 500ms,
   *        30s)，无头/过短取 500ms 地板防热循环，30s 封顶（超长冷却本就该透传，
   *        与 Gate1 的 >120s 直通同型）；
   *      - passthrough：预算耗尽 且 水位 ≥ queueFullRatio → 透传；surfaced
   *        Retry-After = max(上游头, 熔断开闸剩余冷却)（两者皆缺 → null，
   *        不带响应头——与透传既有形态一致）。
   *   ③ 计数：absorbed429 只在 absorb、parked429 只在 park、passthrough429 只在
   *      passthrough（后者此前为死字段，快照化激活）；三态计数进 statsSnapshot。
   *   ④ shadow（A2 纯代理）永不 park：队列无界、park 的「排队消化」前提不成立，
   *      预算耗尽直接透传——两态行为与 v0.9.0 前逐位一致。（按公式影子队水位恒
   *      ≈0 反而会恒判 park，故此档是显式拍板而非公式推论，rt3-notes §2。）
   *
   * 未注册 upstream：静默忽略（沿用旧契约），决策回 absorb（调用方网关侧另有
   * 预算守卫兜底，见 gateway 429 分支）。
   */
  absorb429(
    upstream: string,
    retryAfterMs: number | null,
    hint?: { headers?: Record<string, string>; bucketBottomed?: boolean; attemptsUsed?: number; absorbMax?: number },
  ): Absorb429Decision {
    const unit = this.unitOf(upstream);
    if (!unit) return { action: 'absorb', parkMs: null, surfacedRetryAfterMs: null };
    const attemptsUsed = hint?.attemptsUsed ?? 0;
    const absorbMax = hint?.absorbMax ?? Number.POSITIVE_INFINITY;
    const input: Classify429Input = { retryAfterMs };
    if (hint?.headers !== undefined) input.headers = hint.headers;
    if (hint?.bucketBottomed !== undefined) input.bucketBottomed = hint.bucketBottomed;
    // 归因照旧三态都跑（§5.5；report429 返回归因决策，domain 随决策上交调用方）。
    const attribution = unit.aimd.report429(input, unit.rateControl);
    if (attemptsUsed < absorbMax) {
      unit.absorbed429++;
      return { action: 'absorb', parkMs: null, surfacedRetryAfterMs: null, domain: attribution.domain };
    }
    // 预算耗尽：水位判定（口径 = (queueLen+1)/queueMax，把本请求重入队算进去——
    // 队首保留语义下它通常回队首；queueMax 与 BACKPRESSURE 同一个 this.queueMax）。
    const waterLevel = (unit.queueLen() + 1) / this.queueMax;
    if (!unit.shadow && waterLevel < this.queueFullRatio) {
      const parkMs = Math.min(Math.max(retryAfterMs ?? this.parkFloorMs, this.parkFloorMs), this.parkCeilMs);
      unit.parked429++;
      return { action: 'park', parkMs, surfacedRetryAfterMs: parkMs, domain: attribution.domain };
    }
    unit.passthrough429++;
    const circuitMs = unit.circuit.snapshot().openRemainingMs; // closed/half-open 恒 0
    const surfaced = retryAfterMs === null && circuitMs <= 0
      ? null
      : Math.max(retryAfterMs ?? 0, circuitMs);
    return { action: 'passthrough', parkMs: null, surfacedRetryAfterMs: surfaced, domain: attribution.domain };
  }

  /**
   * §19（v0.9.0）：熔断开闸剩余冷却 ms（只读 accessor）——passthrough surfaced
   * Retry-After 供数。closed/half-open 态恒 0（circuit.snapshot 契约）；
   * 未注册 upstream 返回 0（与「无熔断」同义，不放大）。
   */
  circuitRemainingMs(upstream: string): number {
    const unit = this.units.get(upstream);
    if (!unit) return 0;
    return unit.circuit.snapshot().openRemainingMs;
  }

  /** §5.5 通道二采样：tap 的 ttfbMs（成功逻辑请求恰一条；错误/429 不调）。 */
  reportLatency(upstream: string, sample: LatencyReport): void {
    this.unitOf(upstream)?.aimd.recordLatency(sample);
  }

  /** §5.5 归因启发式兜底：该 upstream 令牌桶近期是否触底（无头 429 的速率域信号）。 */
  isBucketBottomed(upstream: string): boolean {
    const unit = this.unitOf(upstream);
    if (!unit || unit.bucket === null) return false;
    return unit.bucket.snapshot().tokens <= 0;
  }

  /**
   * slot 空闲即按「队列间固定优先级 × 队列内 DRR × starveN」放行。
   * P2 起放行前置双闸门（§5.6/§5.7，仅 enforce 态）：
   *   ① 熔断探测位（open 排队不转发；half-open 单探针）→
   *   ② 令牌桶令牌（桶空 → 先归还探测位再退 item，防 half-open 探针泄漏）。
   * 被闸 item 原样退回队首（保留全部预算），资源只在真正放行时消费。
   *
   * §19 park 冷却门（v0.9.0）：notBefore 未到期的 item 由 pickNext/popDrr 在
   * 选源侧跳过（子队列队首门，见 popDrr 注）——门内 item 从不进入本循环，故
   * 无「同一 parked item 反复选中」风险；starveArmed 采样点与本循环不计门内件。
   * 门到期的唤醒由 onTick 兜底（250ms 拍内检测「门已到期但无人驱动 pump」的
   * 静默队列——无 release/acquire/补币事件时不至于悬挂到下一个外部事件）。
   *
   * §18 reserveSlotForHigh（§30-P2 恢复，缺省 false，shadow 不生效）：严格优先级
   * 下「high 在等」时 normal/batch 本就选不上，唯一能越过 high 的非 high 候选是
   * starveN 强推的 batch——只剩最后一档空位（busy ≥ sem−1）且 high 队列非空时
   * 拦下它：退回队首、改放 high 队首（ignoreStarve 防同一 batch 被反复选中）。
   * 扣留判定在熔断/令牌之前——不消费任何资源（探测位/令牌只在真正放行时消费，
   * §5.2 定序兼容）；high 队列空时不扣留；无 high 可放则原样退回等下一次 pump。
   * 与 work-steal 的交互：借用额度（§5.8.2）在池/网关层记账，不改本层
   * effectiveSemLimit；本判定按有效上限 min(aimd.sem, semCap)（§29.4-15）扣留，
   * key 缩容时扣留随之收紧——两机制正交，互不记账。
   */
  private pump(unit: Unit): void {
    while (unit.busy < this.effectiveSemLimit(unit)) {
      // §18 扣留判定要先知道本次 pick 是否 starve 强推——必须在 pickNext 之前
      // 采样（starve 分支会把 dispatchesSinceBatch 清零）。
      const starveArmed = unit.dispatchesSinceBatch >= this.starveN && unit.queues.batch.size > 0;
      let item = this.pickNext(unit);
      if (!item) return;
      if (this.reserveHigh && !unit.shadow && starveArmed && item.prio === 'batch'
        && unit.busy >= this.effectiveSemLimit(unit) - 1
        && unit.queues.high.size > 0) {
        unit.pushItem(item, true); // batch 退回队首（保留全部预算），强推顺延到下一 pump
        item = this.pickNext(unit, { ignoreStarve: true }); // 改放 high 队首（high.size>0 必非 null）
        if (!item) return; // 防御兜底：无 high 可放 → 等下一次 pump（batch 已在队首）
      }
      if (!unit.shadow) {
        if (!unit.circuit.tryAcquireProbe()) {
          unit.pushItem(item, true);
          return;
        }
        if (unit.bucket !== null && !unit.bucket.tryTake()) {
          unit.circuit.releaseAcquire();
          unit.pushItem(item, true);
          return;
        }
      }
      unit.removeItem(item);
      unit.busy++;
      unit.stats.admitted++;
      unit.markDispatched(item.identity, this.now()); // §30-P2：在途集合（elapsed 估计）
      this.bumpDispatch(item.prio, item.identity);    // §30-P2：identityDispatch 计数
      if (this.policy === 'filler' && item.id !== undefined) {
        // AOSched-3：v3 记账离场数据源（与 dispatchTs 同界防泄漏）。
        if (this.dispatchMeta.size > 2048) {
          const oldest = this.dispatchMeta.keys().next().value;
          if (oldest !== undefined) this.dispatchMeta.delete(oldest);
        }
        this.dispatchMeta.set(item.id, { identity: item.identity, prio: item.prio });
      }
      const queuedMs = this.now() - item.arrivedAt;
      this.queuedSamples.push(queuedMs);
      if (this.queuedSamples.length > 256) this.queuedSamples.shift();
      item.result = 'dispatched';
      item.resolveGate();
    }
  }

  /** identityDispatch 放行计数（键 `prio|mode|identityKey`；1024 键上限）。 */
  private bumpDispatch(prio: Priority, identity: string): void {
    const key = `${prio}|${modeOfKey(identity)}|${identity}`;
    const cur = this.dispatchCounts.get(key);
    if (cur !== undefined) {
      this.dispatchCounts.set(key, cur + 1);
      return;
    }
    if (this.dispatchCounts.size >= 1024) {
      this.dispatchOverCap++;
      return;
    }
    this.dispatchCounts.set(key, 1);
  }

  private pickNext(unit: Unit, opts?: { ignoreStarve?: boolean }): QItem | null {
    const now = this.now();
    const q = unit.queues;
    // starve：连续 starveN 个非 batch 放行后强制放行一个 batch（若在等且可放行）；
    // ignoreStarve（§18 扣留路径专用）：防被拦回的同一 batch 立即被再次选中。
    // §19 冷却门：batch 全部队首都在门内时强推不被消费（计数保持，门开后下一拍
    // 再推）——parked item 不吃 starve 强推，也不因此扰动 dispatchesSinceBatch。
    const batchQ = q.batch;
    if (!opts?.ignoreStarve && batchQ.size > 0 && unit.dispatchesSinceBatch >= this.starveN
      && this.hasDispatchableHead(batchQ, now)) {
      unit.dispatchesSinceBatch = 0;
      return this.policy === 'filler' ? this.popVd(batchQ, unit, now) : this.popDrr(batchQ, now);
    }
    for (const prio of PRIORITIES) {
      const qMap = q[prio];
      if (!qMap) continue;
      const item = this.policy === 'filler' ? this.popVd(qMap, unit, now) : this.popDrr(qMap, now);
      if (item) {
        if (prio !== 'batch') unit.dispatchesSinceBatch++;
        else unit.dispatchesSinceBatch = 0;
        return item;
      }
    }
    return null;
  }

  /**
   * AOSched-3 filler（v0.15.0）：最小 vruntime 选源（WFQ/EEVDF 骨干）——在
   * 可放行的子队列队首中选 vruntime 最小者；平手按 Map 迭代序（≈FIFO）。
   * 长服务身份的 vruntime 按真实 serviceMs/类权重推进 → 自然右移，短服务身份
   * 快速轮转（SRTF 倾向）且有公平下界（新身份 vruntime=0 优先 = 新会话加成）。
   * §19 冷却门语义与 popDrr 一致（门内子队列整条跳过）。guardian 档不经过本路径。
   */
  private popVd(qMap: Map<string, QItem[]>, unit: Unit, now: number): QItem | null {
    let bestKey: string | null = null;
    let bestVr = 0;
    for (const [key, items] of qMap) {
      if (items.length === 0) { qMap.delete(key); continue; }
      const head = items[0];
      if (head === undefined) continue;
      if (head.notBefore !== undefined && head.notBefore > now) continue; // §19 冷却门：靠边
      const vr = unit.vruntime.get(key) ?? 0;
      if (bestKey === null || vr < bestVr) { bestKey = key; bestVr = vr; }
    }
    if (bestKey === null) return null;
    const items = qMap.get(bestKey) as QItem[];
    const item = items.shift();
    if (item === undefined) { qMap.delete(bestKey); return null; }
    if (items.length === 0) qMap.delete(bestKey);
    else {
      // 保留 Map 位次（popVd 不依赖轮转序，但维持位次让平手判定稳定 ≈ FIFO）。
      qMap.delete(bestKey);
      qMap.set(bestKey, items);
    }
    return item;
  }

  /** §19：任一子队列队首已过冷却门（可立即放行）？peek 只读，不动 Map 序。 */
  private hasDispatchableHead(qMap: Map<string, QItem[]>, now: number): boolean {
    for (const items of qMap.values()) {
      const head = items[0];
      if (head === undefined) continue;
      if (head.notBefore === undefined || head.notBefore <= now) return true;
    }
    return false;
  }

  /**
   * DRR：取 Map 首个「可放行」子队列的队首；子队列重插 Map 尾（保持 items 引用不变）。
   * §19 park 冷却门（v0.9.0）：子队列队首 notBefore 未到 → 整条子队列本轮跳过
   *（队首门语义：不移出、不占资源、Map 位次不动——其余身份照常轮转，不被队首
   * 悬挂阻塞；门内 item 原序保留在队列里，到期后按原 DRR 位次恢复）。跳过而非
   * 摘出再插回，天然防「同一 parked item 同一轮被反复选中」死循环，DRR 轮转与
   * starve 计数采样点均不被门内 item 扰动（pickNext 只对真放行计数）。
   */
  private popDrr(qMap: Map<string, QItem[]>, now: number): QItem | null {
    for (const [key, items] of qMap) {
      if (items.length === 0) { qMap.delete(key); continue; }
      const head = items[0];
      if (head !== undefined && head.notBefore !== undefined && head.notBefore > now) continue; // §19 冷却门：靠边
      const item = items.shift();
      if (!item) continue;
      if (items.length === 0) qMap.delete(key);
      else {
        // 重插尾部实现轮询（P1 决策：DRR 重插 Map 尾）。
        qMap.delete(key);
        qMap.set(key, items);
      }
      return item;
    }
    return null;
  }

  /**
   * watchdog 拍（§5.2）：deadline/T1 扫描 + 桶补币兜底 + 熔断迁移 diff + aging。
   * 250ms interval 驱动；公开给单测注入时钟后手动驱动（同一代码路径，全确定）。
   */
  onTick(): void {
    const now = this.now();
    for (const unit of this.units.values()) {
      // P2：令牌桶补币兜底（时间驱动事件源，事件驱动 pump 覆盖不到的饥饿恢复）
      // + §5.5 通道二积压增速喂食（双条件门控的 backlog 半边）。
      unit.bucket?.tick();
      unit.aimd.recordBacklog(unit.queueLen());
      // 熔断三态迁移 diff（telemetry-notes §2.2 circuit 事件；初值登记不 emit）。
      const cs = unit.circuit.snapshot().state;
      const prev = this.circuitPrev.get(unit.id);
      if (prev !== cs) {
        this.circuitPrev.set(unit.id, cs);
        if (prev !== undefined) {
          this.events.emit('circuit', { upstream: unit.id, from: prev, to: cs, why: circuitWhy(prev, cs) });
        }
      }
      // watchdog：自适应 deadline 与 queueHardCapMs 硬顶（T1，从到达起算；§5.2/§18）。
      // 高-2 批注：本 watchdog 的结算（QUEUE_TIMEOUT / ADMISSION_TIMEOUT）自
      // 「准入超时裁决交还调度核」起经网关 acquire 拒绝帧真实可达（E11 格 2），
      // 不再只是单测面——网关不再自设 admission race 先杀。
      // §19：parked item（notBefore 门）照常受扫——真死仍由 ADMISSION/QUEUE_TIMEOUT
      // 收（门只推迟放行，不豁免 deadline/T1）。
      let gateExpired = false; // §19：本拍内发现「门已到期」→ 拍末兜底唤醒 pump
      for (const prio of PRIORITIES) {
        const qMap = unit.queues[prio];
        if (!qMap) continue;
        for (const items of [...qMap.values()]) {
          // P3-17（副本迭代）：timeout → removeItem 会 splice 本数组，正序直
          // iterate 时同一身份子队列 ≥2 件同拍到期只有第一件被结算（第二件索引
          // 前移被 for...of 跳过，延后一拍 250ms——下拍自愈但账面 waitedMs 虚高）。
          // 快照副本后逐件结算；已移除件由 timeout 的 result/removeItem 双守卫
          // 幂等吸收（与 aging 段的副本写法同风格）。
          for (const item of [...items]) {
            if (item.notBefore !== undefined && item.notBefore <= now) gateExpired = true;
            const hardDeadline = item.arrivedAt + this.opts.queueHardCapMs;
            if (now > hardDeadline) { this.timeout(unit, item, 'ADMISSION_TIMEOUT'); continue; }
            if (now > item.deadline) {
              // 队首且满载 → 豁免一次（§5.2）。对照开关（§30-P2 恢复，缺省 fixed）：
              //   fixed    = P1 现状：固定 +1000ms，无封顶（行为逐位不变，E4 对照口径）；
              //   adaptive = 精细豁免 waiveExtensionMs（位置感知 waves × 在途剩余
              //              E[service]，仍豁免一次），T1 封顶——豁免只在
              //              [deadline, arrivedAt+queueHardCapMs) 内伸展，「真死」仍由
              //              ADMISSION_TIMEOUT 杀得出（E4 双向验收）。legacy p2b 的
              //              「min(deadline+ext, arrivedAt+admissionTimeoutMs)」中
              //              admissionTimeoutMs 即其 T1 键；TS 侧 T1 键 =
              //              queueHardCapMs（高-2 批由 deadlineMs 拆分更名）。
              //              豁免绝不缩短既有 deadline（已越过 T1 的估计保持原判）。
              if (!item.deadlineWaived && this.isHeadOfQueue(unit, item) && unit.busy >= this.effectiveSemLimit(unit)) {
                item.deadlineWaived = true;
                if (this.deadlineMode === 'adaptive') {
                  const t1 = item.arrivedAt + this.opts.queueHardCapMs;
                  const ext = waiveExtensionMs({
                    eServiceMs: unit.meanServiceMs(this.defaultServiceMs),
                    elapsedMs: unit.meanElapsedMs(now),
                    ahead: this.queueAheadOf(unit, item),
                    busy: unit.busy,
                    sem: this.effectiveSemLimit(unit),
                    floorMs: this.watchdogWaiveMs,
                  });
                  item.deadline = Math.max(item.deadline, Math.min(item.deadline + ext, t1));
                } else {
                  item.deadline += this.watchdogWaiveMs;
                }
              } else {
                this.timeout(unit, item, 'QUEUE_TIMEOUT');
              }
            }
          }
        }
      }
      // aging：batch 等待超 agingPromoteMs → 提为 normal（保留 arrivedAt）。
      const batchQ = unit.queues.batch;
      if (batchQ) {
        for (const items of [...batchQ.values()]) {
          const promoted = items.filter((it) => now - it.arrivedAt > this.agingPromoteMs && !it.agingDone);
          for (const it of promoted) {
            it.agingDone = true;
            // AG-1：必须先 removeItem（按旧 prio 'batch' 定位）再改 prio——
            // removeItem 按 item.prio 找队列，先改 'normal' 会到 normal 里找
            // batch 原件恒 miss → removeItem false 后 pushItem 又插一份 = 同一
            // QItem 双入队，幻影派发 busy++ 无对应 release（信号量坑位泄漏，
            // 容量死亡螺旋）。
            unit.removeItem(it);
            it.prio = 'normal';
            unit.pushItem(it, true);
          }
        }
      }
      // §19 park 冷却门到期兜底唤醒：无 release/acquire/补币事件驱动的静默队列，
      // 门开（notBefore ≤ now）后由本拍 pump 放行（幂等：未到期门在 pickNext 侧照跳）。
      if (gateExpired) this.pump(unit);
      // P2-D（2026-11-08）semCap 恢复唤醒：多 key 全冷却 → effectiveSemLimit=0 →
      // pump 不进循环；KeyPool 冷却复活惰性（activeCount() 被读到才翻状态），无事件
      // 驱动 pump——容量恢复后队列存货只能等到 QUEUE_TIMEOUT 全灭（§19 门唤醒是
      // 「门到期」面，本处是「容量恢复」面，同一兜底拍的两面，互不干扰）。本拍采样
      // 有效上限（顺带驱动惰性复活），较上拍升高即补一拍 pump；与 §19 唤醒同为幂等
      // 调用（pump 按 busy<limit 判定，多余调用无副作用），降低/持平均不动作。
      const semNow = this.effectiveSemLimit(unit);
      const semPrev = this.prevSemLimits.get(unit.id);
      this.prevSemLimits.set(unit.id, semNow);
      if (semPrev !== undefined && semNow > semPrev) this.pump(unit);
    }
  }

  private isHeadOfQueue(unit: Unit, item: QItem): boolean {
    const arr = unit.queues[item.prio]?.get(item.identity);
    return arr != null && arr[0] === item && unit.queueLen() > 0;
  }

  /**
   * 队列位置（adaptive 豁免的 waves 项）：更高优先级全量 + 同级 DRR 序中
   * 本 subqueue 之前的量（Map 插入序 = 当前轮询序，popDrr 放行后重插尾）。
   * 与 computeDeadline 的 queueLen 同为瞬时估计：DRR 轮转语义下同 subqueue
   * 队首豁免场景内 ahead=0，低优先级在本件之后不计——方向保守（低估 ahead
   * 只会缩短豁免窗、提前杀，绝不无限豁免）。
   */
  private queueAheadOf(unit: Unit, item: QItem): number {
    let ahead = 0;
    for (const prio of PRIORITIES) {
      if (prio === item.prio) {
        const qMap = unit.queues[prio];
        if (qMap) {
          for (const [key, items] of qMap) {
            if (key !== item.identity) ahead += items.length;
          }
        }
        break; // 低优先级排在本件之后，不计
      }
      ahead += totalOf(unit.queues[prio]);
    }
    return ahead;
  }

  private timeout(unit: Unit, item: QItem, code: 'QUEUE_TIMEOUT' | 'ADMISSION_TIMEOUT'): void {
    if (item.result !== undefined) return; // 已放行/已终态，不重复结算
    const removed = unit.removeItem(item);
    if (!removed) return;
    if (code === 'QUEUE_TIMEOUT') unit.stats.queueTimeout++;
    else unit.stats.admissionTimeout++;
    this.events.emit('admission', {
      id: item.id ?? '', upstream: unit.id, action: 'timeout',
      identityKey: item.identity, identityMode: modeOfKey(item.identity), code,
    });
    // 指纹回声窗口：记指纹，dsh 重发匹配时提级（§5.12；只改优先级、不豁免尝试计数）。
    this.echo.set(item.identity, this.now() + this.echoWindowMs);
    if (this.echo.size > 1024) {
      const expired = [...this.echo.entries()].filter(([, exp]) => exp < this.now());
      for (const [k] of expired.slice(0, this.echo.size - 1024)) this.echo.delete(k);
    }
    const waited = this.now() - item.arrivedAt;
    item.result = 'error';
    // §5.12 契约：ADMISSION_TIMEOUT → 503 + Retry-After（T1 硬顶真死；值取 1000ms
    // 同旧准入 race 帧，dsh 自动重发语义不变）。高-2 批起本路径经网关交还裁决真实
    // 可达（E11 格 2），Retry-After 契约行自此兑现。
    item.rejectGate(new GatewayError(code, `queued request timed out (waited ${waited}ms)`, {
      ...(code === 'ADMISSION_TIMEOUT' ? { retryAfterMs: 1000 } : {}),
      context: { waitedMs: waited, queueLen: unit.queueLen() },
    }));
  }

  /** 回声提级（§5.12）：explicit 档不提级；只改优先级、不豁免尝试计数。 */
  private applyEcho(item: QItem): void {
    if (item.prioExplicit) return;
    const exp = this.echo.get(item.identity);
    if (exp !== undefined && exp > this.now()) item.prio = promote(item.prio);
  }

  /** 请求级派发时刻登记（P1 修复 v0.14.3；>2048 逐出最旧，release 漏调兜底）。 */
  private noteDispatch(id: string, ts: number): void {
    if (this.dispatchTs.size > 2048) {
      const oldest = this.dispatchTs.keys().next().value;
      if (oldest !== undefined) this.dispatchTs.delete(oldest);
    }
    this.dispatchTs.set(id, ts);
  }

  /**
   * 优雅停机：停收新请求；等在途归零或超时（§13.2，P1 默认 30s）。
   * 时钟刻意用真实 Date.now：drain 等的是真实在途结算（真时钟睡 100ms 轮询），
   * 注入假时钟没有「流逝」语义，混用会让 drain 永不超时。
   */
  async drain(maxWaitMs: number = this.drainMs): Promise<number> {
    this.draining = true;
    const start = Date.now();
    while (this.inFlight > 0 && Date.now() - start < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return this.inFlight;
  }

  dispose(): void {
    clearInterval(this.tickTimer);
  }

  /**
   * schema 对齐 JS 版 statsSnapshot()：upstreams.<id>.busy/sem/queues/stats.admitted。
   * shadow 态 sem = Infinity（A2）。注意：Infinity JSON 序列化为 null——
   * routes 层如需字符串形态可仿 JS 版改写为 'unbounded(shadow)'（本层保持 number 契约）。
   */
  statsSnapshot(): SchedulerStats {
    const upstreams: SchedulerStats['upstreams'] = {};
    const cacheSnap = this.opts.cacheTelemetry?.snapshot() ?? null;
    for (const [id, u] of this.units) {
      const circuit: CircuitSnapshot = u.circuit.snapshot();
      const bucket: TokenBucketSnapshot | null = u.bucket?.snapshot() ?? null;
      const d = u.aimd.describe();
      const view: SchedulerStats['upstreams'][string] = {
        busy: u.busy,
        // v0.20.1 A-D6：sem 显示随 semCap 钳制（§29.4-15「unit.sem=max(active keys)」
        // 显示口径对齐）——调度闸门本就用 effectiveSemLimit（min(aimd, cap)），显示
        // 同源钳制后「禁 1 key 剩 1」的部署面板不再显示未封顶的 AIMD current。
        // shadow 态无 cap（接线仅 enforce），Infinity 语义不变。
        sem: this.effectiveSemLimit(u) < u.sem.current ? this.effectiveSemLimit(u) : u.sem.current,
        queues: {
          high: totalOf(u.queues.high),
          normal: totalOf(u.queues.normal),
          batch: totalOf(u.queues.batch),
        },
        stats: {
          admitted: u.stats.admitted,
          completed: u.completed,
          rejected: u.stats.rejected,
          // §19 三态 429 计数（v0.9.0）：absorbed429 既有计数快照化 + parked/passthrough 新增。
          absorbed429: u.absorbed429,
          parked429: u.parked429,
          passthrough429: u.passthrough429,
        },
      };
      view.circuit = {
        state: circuit.state,
        samples: circuit.samples,
        failures: circuit.failures,
        totalOpens: circuit.totalOpens,
      };
      if (bucket !== null) {
        view.bucket = { rate: bucket.rate, burst: bucket.burst, tokens: bucket.tokens, starved: bucket.starved };
      }
      view.aimd = {
        current: d.current,
        min: d.min,
        max: d.max,
        streak: d.streak,
        medianMs: d.lastSettlement?.medianMs ?? null,
        attributions: d.attributions.length,
      };
      const ut = this.usageTotals.get(id);
      if (ut !== undefined) view.usage = ut;
      const cu = cacheSnap?.upstreams[id];
      if (cu !== undefined) view.cache = cu;
      // v0.16.0 Bug A：区间峰值（读取不消费——多读者互不偷峰值，衰减靠环形过期）。
      view.queuesPeak = u.queuePeak();
      view.pressurePeak = u.pressurePeak();
      // v0.16.0 Bug B：生成速率 EMA（无完成样本 → 缺席，客户端退回窗口均值）。
      const ema = this.outputRateEma.get(id);
      if (ema !== undefined) {
        view.estOutputTokPerSecPerSlot = ema.value;
        view.estOutputTokSamples = ema.samples;
        view.estOutputTokSampledAt = ema.at;
      }
      upstreams[id] = view;
    }
    void this.startedAt;
    // ---- §5.1 顶层段（只增不减：identities/identityModes/usage/cache/identityDispatch）----
    const out: SchedulerStats = { upstreams };
    out.identityModes = { ...this.identityModeCounts };
    out.usage = { upstreams: Object.fromEntries(this.usageTotals), recent: [...this.usageRecent] };
    if (this.opts.identityLedger !== undefined) {
      out.identities = this.opts.identityLedger.snapshot((key) => this.queuedCountOf(key));
    }
    if (cacheSnap !== null) out.cache = cacheSnap;
    // ---- §5.2（v0.11 中批⑦）：排队耗时分位段（queuedSamples 接上消费；
    // 分位公式与 SelfHealth.pct 同式：floor(n·p) 夹末位；无样本 = 0/0/0）----
    if (this.queuedSamples.length > 0) {
      const sorted = [...this.queuedSamples].sort((a, b) => a - b);
      const qof = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
      out.queue = { samples: this.queuedSamples.length, p50Ms: qof(0.5), p95Ms: qof(0.95) };
    } else {
      out.queue = { samples: 0, p50Ms: 0, p95Ms: 0 };
    }
    out.identityDispatch = this.identityDispatchSnapshot(); // §30-P2 恢复（v0.8.0）
    return out;
  }

  /**
   * §30-P2 恢复（v0.8.0）：per-identity 轮询核对视图（E5 公平性验收的核对面）。
   * 键 = `prio|mode|identityKey`（mode 由键前缀恢复：ext/hdr/pfx/rt；B 档 pfx:*
   * 的 identityKey 即前缀类哈希——粒度天然是「类」不是「会话」，§5.3）。
   * queued = 当前排队数（瞬时）；dispatched = 累计放行数（进程生命周期，DRR
   * 公平核对：同优先级各键的 dispatched 应趋均衡）。1024 键上限：放行键超限后
   * 只进 truncated（事件口径）；快照合并排队键再超限时也计 truncated（键口径）。
   */
  identityDispatchSnapshot(): IdentityDispatchSnapshot {
    const CAP = 1024;
    // 排队键收集（跨 unit 汇总；popDrr 语义下同一 identity 只在同一 unit 有意义，
    // 这里仍按键累加以保持视图与 unit 无关）。
    const queued = new Map<string, number>();
    for (const unit of this.units.values()) {
      for (const prio of PRIORITIES) {
        for (const [identity, items] of unit.queues[prio]) {
          if (items.length === 0) continue;
          const key = `${prio}|${modeOfKey(identity)}|${identity}`;
          queued.set(key, (queued.get(key) ?? 0) + items.length);
        }
      }
    }
    const entries: Record<string, IdentityDispatchEntry> = {};
    let size = 0;
    let truncated = this.dispatchOverCap;
    const ensure = (key: string): IdentityDispatchEntry | null => {
      const existing = entries[key];
      if (existing !== undefined) return existing;
      if (size >= CAP) {
        truncated++;
        return null;
      }
      const e: IdentityDispatchEntry = { queued: 0, dispatched: 0 };
      entries[key] = e;
      size++;
      return e;
    };
    for (const [key, n] of queued) {
      const e = ensure(key);
      if (e) e.queued += n;
    }
    for (const [key, n] of this.dispatchCounts) {
      const e = ensure(key);
      if (e) e.dispatched += n;
    }
    return { entries, total: size, truncated };
  }

  /** 热切开关现值（selfcheck / 面板核对用；只读视图，不承载控制）。
   *  v0.14.0 加 rpm 现值：首个「有桶且未被 per-upstream 覆盖」的 unit 桶速率×60000
   *  （v0.20.1 BUG-1：tokensPerMs→RPM 逆换算）
   *  （rpm 热调写的就是这批桶，§14 覆盖过的 upstream 不被全局值冲）；全被覆盖/
   *  无桶 → null（面板显示「—」，热调仍可发，只是无现值可显）。 */
  adminConfigSnapshot(): { queueDeadlineMode: 'fixed' | 'adaptive'; reserveSlotForHigh: boolean; queueFullRatio: number; rpm: number | null; concurrency: number | null; aimdMin: number | null; aimdMax: number | null } {
    let rpm: number | null = null;
    let aimdMin: number | null = null;
    let aimdMax: number | null = null;
    for (const unit of this.units.values()) {
      if (this.concurrencyOverridden.has(unit.id)) continue;
      const view = unit.aimd.view();
      aimdMin = view.min;
      aimdMax = view.max;
      break;
    }
    for (const unit of this.units.values()) {
      if (this.rpmOverridden.has(unit.id)) continue;
      if (unit.bucket === undefined || unit.bucket === null) continue;
      // v0.17.0：rpm 语义恒为整数（config 侧 Math.floor、热切 applier Math.floor）——
      // rate*60 逆换算的浮点尾数（500 → 500.00000000000006）在源头取整，面板现值
      // 不再显示尾数。v0.20.1 BUG-1 修复：桶 rate 是 tokensPerMs，逆换算到 RPM 需
      // ×60000（此前 ×60 与构造期同错，rpm=60 时面板显示 rate:60 而真值 0.06→60）。
      rpm = Math.round(unit.bucket.snapshot().rate * 60000);
      break;
    }
    return { queueDeadlineMode: this.deadlineMode, reserveSlotForHigh: this.reserveHigh, queueFullRatio: this.queueFullRatio, rpm, concurrency: this.hotConcurrency, aimdMin, aimdMax };
  }

  /**
   * §29.4-16 / §30-P2 恢复 + §19（v0.9.0）：注册 admin 配置热切 applier
   * （/scheduler/admin/config 的键白名单 → 本注册表；gateway 构造后调用一次）。
   * 五个键：
   *   rpm                → 全局 RPM 热调：直达各桶 setRate（与构造期同式
   *                        rate=rpm/60/1000——v0.20.1 BUG-1 修复，补齐 tokensPerMs 量纲）。
   *                        per-upstream 显式覆盖（§14）过的 upstream 不被全局值冲掉
   *                        （重启前维持覆盖语义）；桶停用（rpm:null 起步）的 upstream
   *                        不凭空建桶——热更不改变启用面，重启生效。
   *   queueDeadlineMode  → fixed/adaptive 热切：onTick 每拍读取现值，切换即时生效、
   *                        运行中安全（已豁免件不回溯，未豁免件按新模式判定）。
   *   reserveSlotForHigh → §18 预留位开关热切：pump 每次调用读取现值。
   *   queueFullRatio     → §19 park 水位门热切（v0.9.0）：absorb429 每次裁决读取
   *                        现值；0<r≤1，越界 throw（路由逐条拒绝；只影响后续 park
   *                        裁决，不回溯已入队的 parked item）。
   *   concurrency        → v0.18.0 并发热切：Unit.setConcurrency（filler 钉核 /
   *                        guardian 改界）；per-upstream baseConcurrency 覆盖者跳过；
   *                        现值进 adminConfigSnapshot().concurrency（面板「核心数」
   *                        热切行现值源；null = 未热切过）。
   * 非法值一律 throw（HTTP 路由逐条拒绝并以 207 收敛，不整体失败）。
   */
  registerAdminAppliers(map: Map<string, (v: unknown) => void>): void {
    map.set('rpm', (v) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        throw new Error(`rpm must be a positive finite number (got ${String(v)})`);
      }
      const rpm = Math.floor(v);
      for (const unit of this.units.values()) {
        if (this.rpmOverridden.has(unit.id)) continue; // §14 per-upstream 覆盖优先于全局热调
        unit.bucket?.setRate(rpm / 60 / 1000); // v0.20.1 BUG-1：RPM→每秒→tokensPerMs 两步换算
      }
    });
    map.set('queueDeadlineMode', (v) => {
      if (v !== 'fixed' && v !== 'adaptive') {
        throw new Error(`queueDeadlineMode must be 'fixed' or 'adaptive' (got ${String(v)})`);
      }
      this.deadlineMode = v;
    });
    map.set('reserveSlotForHigh', (v) => {
      if (typeof v !== 'boolean') {
        throw new Error(`reserveSlotForHigh must be a boolean (got ${String(v)})`);
      }
      this.reserveHigh = v;
    });
    map.set('queueFullRatio', (v) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 1) {
        throw new Error(`queueFullRatio must be a number in (0,1] (got ${String(v)})`);
      }
      this.queueFullRatio = v;
    });
    // v0.18.0 并发热切：核心数 = 用户按自家上游厂商的真实并发上限填（低并发账号、
    // DeepSeek 可远高于此）——正是最该暴露给面板的键。filler 档即时钉核（forceC：
    // 上调满填 / 收缩停新放行、在途不中断）；guardian 档只改 AIMD 界（探测语义保持）。
    // per-upstream baseConcurrency 显式覆盖过的 upstream 不被全局值冲掉（§14 覆盖
    // 语义，与 rpm 同款）；运行时值不回写配置文件，重启回配置值。
    map.set('concurrency', (v) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) {
        throw new Error(`concurrency must be a positive finite number >= 1 (got ${String(v)})`);
      }
      const c = Math.floor(v);
      for (const unit of this.units.values()) {
        if (this.concurrencyOverridden.has(unit.id)) continue;
        unit.setConcurrency(c);
      }
      this.hotConcurrency = c;
    });
  }

  /** per-identity 排队实时值（identityLedger.snapshot 的 queuedProvider seam，§3 公平可见性）。 */
  private queuedCountOf(key: string): number {
    let n = 0;
    for (const unit of this.units.values()) {
      for (const prio of PRIORITIES) {
        const arr = unit.queues[prio].get(key);
        if (arr !== undefined) n += arr.length;
      }
    }
    return n;
  }
}

function totalOf(q: Map<string, QItem[]>): number {
  let n = 0;
  for (const items of q.values()) n += items.length;
  return n;
}
