/**
 * scheduler.ts — 信号量 + 三队列 + DRR 调度核心（TS 移植版）
 *
 * 设计条款：DESIGN.md §5.2（信号量+三队列+DRR+starve/aging+自适应deadline+
 * T1 硬顶 watchdog）、§5.3（identityOf 三档）、§5.5（AIMD 简版/429 吸收）、
 * §5.12（指纹回声窗口：只提级、不豁免尝试计数）、§12.4（fail-open）、A2（shadow 档）。
 * 行为参照：plugins/dsh-plugin-agentos/lib/gateway/scheduler.js（逐语义对照）。
 *
 * P1 参数决策（设计说明.md P1 参数决策表，原样保留）：
 *   - watchdog 豁免窗（队首 + 满载时豁免一次）：固定 +1000ms（精细估计留 P2 延迟通道）
 *   - 指纹回声窗口：60s；凡 QUEUE_TIMEOUT 即记
 *   - E[service] 冷启动估计：30s（滚动窗口 32 的成功样本很快替代）
 *   - DRR：子队列放行后重插 Map 尾（保持 items 引用不变，插入序即轮询序）
 *   - starveN = 8 / agingPromoteMs = 30000（batch 防饿死双参数，§5.2）
 *   - AIMD：successStreak = 20 加性增；并发域 429 / 超时乘减 ×0.5（minC 封底）
 *   - BACKPRESSURE Retry-After 下限 15000ms（> dsh maxDelayMs 10s，促放弃/分批，§5.12）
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
import { GatewayError } from './errors.js';
import { CircuitBreaker } from './circuit.js';
import { TokenBucket } from './tokenbucket.js';
import { AimdController } from './aimd.js';
import { GatewayEvents } from './gateway/events.js';
import type {
  Classify429Input,
  RatePenalty,
  RateWindowCalibration,
  TokenRateControl,
} from './aimd.js';
import type { CircuitSnapshot } from './circuit.js';
import type { TokenBucketSnapshot } from './tokenbucket.js';
import type { CacheSnapshot } from './gateway/cache-telemetry.js';
import type { IdentitiesSnapshot } from './gateway/identity-ledger.js';
import type {
  IdentityMode,
} from './gateway/events.js';
import type {
  LatencyReport,
  Priority,
  ReleaseMeta,
  ReleaseOutcome,
  SchedulerStats,
  SchedulableRequest,
  UpstreamUsageTotals,
  UsageRecentEntry,
} from './types.js';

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
 * identityOf 三档自动择优（§5.3）：
 *   1. explicit：x-agentos-identity 显式逃生门头（哈希摘要后入键，ext:*）
 *   2. header：x-deepseek-harness-session-id 会话头（hdr:*）
 *   3. prefix：messages 前缀哈希（调用方取前缀传入；pfx:*）；前缀为空串时
 *      退化为路由档 rt:<remoteAddress>（JS 版 route 档的对应物）。
 * 与 JS 版差异：返回键字符串本身（契约）；JS 的 mode 计数由键前缀恢复。
 */
export function identityOf(
  headers: Record<string, string | string[] | undefined>,
  remoteInfo: { address?: string },
  prefix: string,
): string {
  const explicit = getHeader(headers, 'x-agentos-identity');
  if (explicit !== '') return 'ext:' + sha16(explicit);
  const session = getHeader(headers, 'x-deepseek-harness-session-id');
  if (session !== '') return 'hdr:' + sha16(session);
  if (prefix !== '') return 'pfx:' + sha16(prefix);
  return 'rt:' + (remoteInfo.address ?? 'unknown');
}

/** 优先级提级（回声提级用）：batch→normal→high；high 到顶。 */
function promote(prio: Priority): Priority {
  const i = PRIORITIES.indexOf(prio);
  const j = Math.max(0, i - 1);
  const out = PRIORITIES[j];
  return out ?? prio;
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
  result: undefined | 'dispatched' | 'error' | 'aborted';
  resolveGate: () => void;
  rejectGate: (err: unknown) => void;
}

/** 单个 upstream 的调度单元：独立 sem + 独立队列 + 独立熔断/令牌桶/AIMD（§5.8「CPU 插槽」）。 */
class Unit {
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
  lastDispatchAt: number | null = null;
  absorbed429 = 0;
  passthrough429 = 0;
  stats = { admitted: 0, rejected: 0, queueTimeout: 0, admissionTimeout: 0 };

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
      aimd: { successStreak: number; latencyTargetMs: number | null; settlementMs: number };
    },
    hooks: { onBucketAvailable: (unit: Unit) => void },
  ) {
    this.id = id;
    this.shadow = mode === 'shadow';
    this.sem = { current: this.shadow ? Infinity : concurrency };
    this.minC = minC;
    this.maxC = maxC;
    this.circuit = new CircuitBreaker({
      windowMs: p2.circuit.windowMs,
      failureRateThreshold: p2.circuit.failRatio,
      openMs: p2.circuit.openMs,
    });
    this.bucket = p2.rpm === null
      ? null
      : new TokenBucket(p2.rpmBurst ?? concurrency, p2.rpm / 60, {
          onAvailable: () => hooks.onBucketAvailable(this),
        });
    this.aimd = new AimdController({
      minC,
      maxC,
      initialC: concurrency,
      successStreak: p2.aimd.successStreak,
      latencyTargetMs: p2.aimd.latencyTargetMs,
      settlementMs: p2.aimd.settlementMs,
      shadow: this.shadow,
      onApply: (sem, why) => {
        if (this.shadow) return; // 防御：shadow 只遥测（控制器侧已不调，双保险）
        this.sem.current = sem;
        this.aimdTrack.push({ t: Date.now(), sem, why });
      },
    });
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
    this.aimdTrack.push({ t: Date.now(), sem: this.sem.current, why: 'init' });
  }

  /** enforce 态有效并发 = aimd.sem（惰性结算）；shadow = ∞。 */
  semLimit(): number {
    return this.shadow ? Infinity : this.aimd.sem;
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

  /**
   * 自适应 deadline（§5.2）：arrivedAt + admissionTimeoutMs（基项）+
   * (queueAhead / sem) × E[service]。不越 T1 硬顶（onTick 另判 deadlineMs）。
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
  /** T1 硬顶 watchdog（watchdog，从到达起算；不覆盖 T2 在途——T2 由 proxy killAfterMs 管）。 */
  deadlineMs: number;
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
   * B3 身份台账（statsSnapshot 挂载 identities 段；实例由 gateway 注入并自行
   * attach 到 events。结构化注入：本模块不 import 实现类，测试可注入 fake）。
   */
  identityLedger?: { snapshot(queuedProvider?: (identityKey: string) => number): IdentitiesSnapshot };
  /** C10 缓存遥测（statsSnapshot 挂载 cache 段；attach 由 gateway 负责）。 */
  cacheTelemetry?: { snapshot(): CacheSnapshot };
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
  /** 指纹回声窗口：fingerprint → 过期时间（QUEUE_TIMEOUT 记录；60s 窗，P1 决策）。 */
  private readonly echo = new Map<string, number>();
  private readonly queuedSamples: number[] = []; // 最近 256 条排队耗时（stats 用）
  private readonly identityModeCounts: Record<string, number> = {};
  private draining = false;
  private inFlight = 0;
  private readonly startedAt = Date.now();
  private readonly tickTimer: NodeJS.Timeout;

  // ---- P1 参数（设计说明.md 决策表，原样保留）----
  private readonly starveN = 8;            // batch 防饿死：每放行 8 个非 batch 强制放 1 个 batch
  private readonly agingPromoteMs = 30000; // batch 等待 30s 提为 normal（保留 arrivedAt）
  private readonly queueMax = 64;          // 结构性防死锁（§7-2）
  private readonly echoWindowMs = 60000;   // 指纹回声窗口 60s
  private readonly defaultServiceMs = 30000; // E[service] 冷启动估计
  private readonly watchdogWaiveMs = 1000; // watchdog 豁免窗：队首 + 满载豁免一次 +1000ms
  private readonly backpressureRetryAfterMs = 15000; // > dsh maxDelayMs 10s，促放弃（§5.12）
  private readonly drainMs = 30000;        // 优雅停机排水预算（§13.2）

  constructor(upstreams: string[], concurrency: number, opts: SchedulerOptions) {
    this.opts = opts;
    // minC/maxC 决策：契约只传基础并发，TS 版按 1 / 2×base 定界（JS 版来自
    // normalizeConfig 的 minConcurrency/maxConcurrency，语义等价：AIMD 在界内逼近）。
    const minC = 1;
    const maxC = Math.max(2, concurrency * 2);
    const p2 = {
      rpm: opts.rpm ?? null,
      rpmBurst: opts.rpmBurst ?? null,
      circuit: opts.circuit ?? { windowMs: 60_000, failRatio: 0.5, openMs: 30_000 },
      aimd: opts.aimd ?? { successStreak: 20, latencyTargetMs: 350, settlementMs: 5_000 },
    };
    const hooks = { onBucketAvailable: (unit: Unit) => this.pump(unit) };
    for (const id of upstreams) {
      const ov = opts.perUpstreamRpm?.[id];
      const uP2 = ov ? { ...p2, rpm: ov.rpm, rpmBurst: ov.rpmBurst } : p2;
      this.units.set(id, new Unit(id, opts.mode, concurrency, minC, maxC, uP2, hooks));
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
    const item: QItem = {
      identity: req.identity,
      ...(req.id !== undefined ? { id: req.id } : {}),
      prio: req.priority,
      prioExplicit,
      arrivedAt: req.enqueueTs, // 重入不重置（T1 从首次到达起算）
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
    unit.lastDispatchAt = Date.now();
    this.inFlight++;
    this.events.emit('admission', {
      id: req.id ?? '', upstream, action: 'admitted',
      identityKey: req.identity, identityMode: modeOfKey(req.identity),
      queuedMs: Date.now() - item.arrivedAt,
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
    unit.busy--;
    unit.completed++;
    this.inFlight--;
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
        t: Date.now(), id: meta.id ?? '', upstream,
        identityKey: meta.identity, identityMode: modeOfKey(meta.identity),
        vendor: meta.vendor ?? 'unknown',
        input: u?.input ?? null, output: u?.output ?? null, cacheRead: u?.cacheRead ?? null,
        usagePresent: present,
      });
      if (this.usageRecent.length > 32) this.usageRecent.pop();
    }
    switch (outcome) {
      case 'ok':
        unit.serviceMs.push(unit.lastDispatchAt !== null ? Date.now() - unit.lastDispatchAt : 0);
        if (unit.serviceMs.length > 32) unit.serviceMs.shift();
        unit.circuit.record('ok');
        unit.aimd.recordSuccess();
        break;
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
        break; // 纯记账
    }
    this.pump(unit);
  }

  /**
   * Gate1 窗口内上游 429：归因（§5.5 头优先 + 启发式兜底）后分流——
   * 并发域 → aimd 控制器乘减 sem；速率域 → 对称小 AIMD 罚令牌桶（经
   * rateControl 适配面，floor 单位换算在适配层）。归因决策与证据由控制器
   * 留痕（describe().attributions）。retryAfterMs=null 且无 hint 时按无头
   * 启发式处理（与 P1「亚秒/无头按并发域」的口径在 classify429 内统一）。
   */
  absorb429(upstream: string, retryAfterMs: number | null, hint?: { headers?: Record<string, string>; bucketBottomed?: boolean }): void {
    const unit = this.unitOf(upstream);
    if (!unit) return;
    unit.absorbed429++;
    const input: Classify429Input = { retryAfterMs };
    if (hint?.headers !== undefined) input.headers = hint.headers;
    if (hint?.bucketBottomed !== undefined) input.bucketBottomed = hint.bucketBottomed;
    unit.aimd.report429(input, unit.rateControl);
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
   */
  private pump(unit: Unit): void {
    while (unit.busy < this.effectiveSemLimit(unit)) {
      const item = this.pickNext(unit);
      if (!item) return;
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
      const queuedMs = Date.now() - item.arrivedAt;
      this.queuedSamples.push(queuedMs);
      if (this.queuedSamples.length > 256) this.queuedSamples.shift();
      item.result = 'dispatched';
      item.resolveGate();
    }
  }

  private pickNext(unit: Unit): QItem | null {
    const q = unit.queues;
    // starve：连续 starveN 个非 batch 放行后强制放行一个 batch（若在等）。
    const batchQ = q.batch;
    if (batchQ.size > 0 && unit.dispatchesSinceBatch >= this.starveN) {
      unit.dispatchesSinceBatch = 0;
      return this.popDrr(batchQ);
    }
    for (const prio of PRIORITIES) {
      const qMap = q[prio];
      if (!qMap) continue;
      const item = this.popDrr(qMap);
      if (item) {
        if (prio !== 'batch') unit.dispatchesSinceBatch++;
        else unit.dispatchesSinceBatch = 0;
        return item;
      }
    }
    return null;
  }

  /** DRR：取 Map 首个非空子队列的队首；子队列重插 Map 尾（保持 items 引用不变）。 */
  private popDrr(qMap: Map<string, QItem[]>): QItem | null {
    for (const [key, items] of qMap) {
      if (items.length === 0) { qMap.delete(key); continue; }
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

  private onTick(): void {
    const now = Date.now();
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
      // watchdog：自适应 deadline 与 deadlineMs 硬顶（T1，从到达起算；§5.2/§18）。
      for (const prio of PRIORITIES) {
        const qMap = unit.queues[prio];
        if (!qMap) continue;
        for (const items of [...qMap.values()]) {
          for (const item of items) {
            const hardDeadline = item.arrivedAt + this.opts.deadlineMs;
            if (now > hardDeadline) { this.timeout(unit, item, 'ADMISSION_TIMEOUT'); continue; }
            if (now > item.deadline) {
              // 队首且满载 → 豁免一次（§5.2）：固定 +1000ms 豁免窗（P1 决策）；
              // 在途剩余时长的精细估计随 P2 延迟通道（E[service] 分位数）完善。
              if (!item.deadlineWaived && this.isHeadOfQueue(unit, item) && unit.busy >= this.effectiveSemLimit(unit)) {
                item.deadlineWaived = true;
                item.deadline += this.watchdogWaiveMs;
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
            it.prio = 'normal';
            unit.removeItem(it);
            unit.pushItem(it, true);
          }
        }
      }
    }
  }

  private isHeadOfQueue(unit: Unit, item: QItem): boolean {
    const arr = unit.queues[item.prio]?.get(item.identity);
    return arr != null && arr[0] === item && unit.queueLen() > 0;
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
    this.echo.set(item.identity, Date.now() + this.echoWindowMs);
    if (this.echo.size > 1024) {
      const expired = [...this.echo.entries()].filter(([, exp]) => exp < Date.now());
      for (const [k] of expired.slice(0, this.echo.size - 1024)) this.echo.delete(k);
    }
    const waited = Date.now() - item.arrivedAt;
    item.result = 'error';
    item.rejectGate(new GatewayError(code, `queued request timed out (waited ${waited}ms)`, {
      context: { waitedMs: waited, queueLen: unit.queueLen() },
    }));
  }

  /** 回声提级（§5.12）：explicit 档不提级；只改优先级、不豁免尝试计数。 */
  private applyEcho(item: QItem): void {
    if (item.prioExplicit) return;
    const exp = this.echo.get(item.identity);
    if (exp !== undefined && exp > Date.now()) item.prio = promote(item.prio);
  }

  /** 优雅停机：停收新请求；等在途归零或超时（§13.2，P1 默认 30s）。 */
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
        sem: u.sem.current,
        queues: {
          high: totalOf(u.queues.high),
          normal: totalOf(u.queues.normal),
          batch: totalOf(u.queues.batch),
        },
        stats: {
          admitted: u.stats.admitted,
          completed: u.completed,
          rejected: u.stats.rejected,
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
      upstreams[id] = view;
    }
    void this.queuedSamples; // P50/P95 明细由 stats 模块（C9）消费，见 AuditLog/SelfHealth
    void this.startedAt;
    // ---- §5.1 顶层段（只增不减：identities/identityModes/usage/cache）----
    const out: SchedulerStats = { upstreams };
    out.identityModes = { ...this.identityModeCounts };
    out.usage = { upstreams: Object.fromEntries(this.usageTotals), recent: [...this.usageRecent] };
    if (this.opts.identityLedger !== undefined) {
      out.identities = this.opts.identityLedger.snapshot((key) => this.queuedCountOf(key));
    }
    if (cacheSnap !== null) out.cache = cacheSnap;
    return out;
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
