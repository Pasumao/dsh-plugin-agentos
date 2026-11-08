/**
 * gateway/identity-ledger.ts — B3 身份台账（契约：docs/telemetry-notes.md §3 / §5.1 identities 段）
 *
 * 职责：把 identityOf 四档+会话盐身份**消费**起来（identityOf 本体在 scheduler.ts，归 A，
 * 本模块只挂 GatewayEvents 记账，不动调度）：
 *  - admission（到达口径）：queued/backpressure 也计 requests（被背压拒绝的需求也算
 *    到达——与 scheduler 入队口径的 identityModes 可差被拒数，§3）；admitted →
 *    admitted+1 且 inFlight+1；left → inFlight−1（每 dispatched 请求恰一次 left，
 *    计数恒平衡，§25-E5 公平可见性）；timeout 按 code 分流：QUEUE_TIMEOUT →
 *    queueTimeout，其余（ADMISSION_TIMEOUT / 缺 code）→ admissionTimeout；
 *    backpressure → backpressure+1；queued/admitted 附 queuedMs 时累计排队样本
 *    （可选扩展字段 queuedMs，契约外新增已声明）；
 *  - status429：absorbed → absorbed429+1，parked → parked429+1，passthrough →
 *    passthrough429+1（v0.9.0 契约桩扩展三态；parked 缺席时恒 0 不影响既有行）；
 *  - usage：tokens 按 canonical 逐列累计（input/output/cacheRead/cacheWrite，null
 *    不计）、usageRequests 每条 +1、usagePresent=false → usageAbsent+1（§5.11-3
 *    可告警不崩溃）；usage 事件与 outcomes 无关（outcomes 只来自 admission left）。
 *
 * 有界纪律（§3）：台账容量 1024，超限按 lastSeen 最旧驱逐；top 视图按请求数前 16；
 * 身份键只存 identityOf 哈希键（ext:/hdr:/pfx:/rt: 前缀 + sha16），**永不存原文**
 * （§5.3 工程卫生 / §14.2 隐私）。snapshot() 返回纯数据深拷贝（JSON 可序列化），
 * queued 为快照时刻 queuedProvider 注入的实时值（扫描 scheduler 队列的 seam，§3）。
 *
 * 实现纪律：零运行时依赖（只 import type）；时钟经构造参数注入（先例 aimd.ts）；
 * attach 幂等（重复挂载不重复订阅）；无后台定时器，全部惰性记账。
 */
import type { AdmissionEventPayload, GatewayEvents, IdentityMode, Status429EventPayload, UsageEventPayload } from './events.js';
import type { CanonicalUsage } from './usage-adapter.js';

/** IdentityMode 从 events.js 原样 re-export（契约：events.ts 定版，不改名）。 */
export type { IdentityMode } from './events.js';

/** per-identity tokens 累计（canonical 四列；total 不入身份视图，§5.1 字段表）。 */
export interface IdentityTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** 台账单身份视图（§5.1 identities.top 字段表逐字段对齐 + 1 个可选扩展字段）。 */
export interface IdentityView {
  key: string
  mode: IdentityMode
  requests: number
  admitted: number
  queueTimeout: number
  admissionTimeout: number
  backpressure: number
  absorbed429: number
  parked429: number
  passthrough429: number
  /** left 事件 outcome 分布（ReleaseOutcome / key-exhausted 等）。 */
  outcomes: Record<string, number>
  /** admitted−left（下限 0）；每 dispatched 请求恰一次 left 保证平衡（§25-E5）。 */
  inFlight: number
  /** 快照时刻排队数（queuedProvider 注入实时值；未注入恒 0）。 */
  queued: number
  tokens: IdentityTokens
  usageRequests: number
  usageAbsent: number
  /**
   * 可选扩展字段（契约外新增，已向架构师声明）：queued/admitted 附 queuedMs 的
   * 排队样本聚合——samples 条样本共 total ms；零样本时字段整个缺席
   * （exactOptionalPropertyTypes 纪律）。
   */
  queuedMs?: { samples: number; total: number }
}

/** identities 快照段（§5.1 顶层 identities 字段表）。 */
export interface IdentitiesSnapshot {
  /** 档位计数（到达口径 = Σ top 外全台账 requests，含被背压拒绝，§3）。 */
  modes: Record<IdentityMode, number>
  /** 按请求数前排身份（≤16；同数按键名升序保证确定性）。 */
  top: IdentityView[]
  /** 台账活跃身份数（≤1024；桶爆炸哨兵）。 */
  tracked: number
}

/** 台账容量（§3：超限按 lastSeen 最旧驱逐）。 */
const LEDGER_CAP = 1024;
/** top 视图条数（§3：按请求数前 16）。 */
const TOP_N = 16;

/** 台账条目（内部；快照时投影为 IdentityView）。 */
interface LedgerEntry {
  key: string;
  mode: IdentityMode;
  requests: number;
  admitted: number;
  queueTimeout: number;
  admissionTimeout: number;
  backpressure: number;
  absorbed429: number;
  parked429: number;
  passthrough429: number;
  outcomes: Record<string, number>;
  inFlight: number;
  tokens: IdentityTokens;
  usageRequests: number;
  usageAbsent: number;
  queuedMsSamples: number;
  queuedMsTotal: number;
  lastSeen: number;
}

/**
 * IdentityLedger — B3 per-identity 记账器。
 * 挂 GatewayEvents 消费 admission/status429/usage 三类事件（订阅拓扑见 §2.3），
 * snapshot() 输出 §5.1 identities 段。E5 验收数据源 + P5 任务管理器行数据源（§3）。
 */
export class IdentityLedger {
  private readonly nowFn: () => number;
  private readonly map = new Map<string, LedgerEntry>();
  private unsub: (() => void)[] | null = null;

  constructor(opts: { now?: () => number } = {}) {
    this.nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  }

  /** 订阅事件流（幂等：重复挂载不重复订阅、不重复记账）。 */
  attach(events: GatewayEvents): void {
    if (this.unsub !== null) return;
    this.unsub = [
      events.on('admission', (p) => this.onAdmission(p)),
      events.on('status429', (p) => this.onStatus429(p)),
      events.on('usage', (p) => this.onUsage(p)),
    ];
  }

  /**
   * 台账快照（纯数据深拷贝，JSON 可序列化）。queuedProvider：快照时刻的
   * 「身份 → 队列中请求数」实时扫描 seam（§3 公平可见性；不传则各身份 queued=0）。
   */
  snapshot(queuedProvider?: (identityKey: string) => number): IdentitiesSnapshot {
    const modes: Record<IdentityMode, number> = { ext: 0, hdr: 0, pfx: 0, rt: 0 };
    const top: IdentityView[] = [];
    for (const e of this.map.values()) {
      modes[e.mode] += e.requests; // 到达口径：requests 即到达数（queued+backpressure，§3）
      top.push(this.project(e, queuedProvider));
    }
    top.sort((a, b) => (b.requests - a.requests) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return { modes, top: top.slice(0, TOP_N), tracked: this.map.size };
  }

  // ---- 事件消费 ----

  private onAdmission(p: AdmissionEventPayload): void {
    const e = this.touch(p.identityKey, p.identityMode);
    switch (p.action) {
      case 'queued':
        e.requests++;
        break;
      case 'admitted':
        e.admitted++;
        e.inFlight++;
        if (typeof p.queuedMs === 'number' && Number.isFinite(p.queuedMs) && p.queuedMs >= 0) {
          e.queuedMsSamples++;
          e.queuedMsTotal += p.queuedMs;
        }
        break;
      case 'timeout':
        // code 分流（events.ts 契约：QUEUE_TIMEOUT / ADMISSION_TIMEOUT；缺码保守归准入超时）
        if (p.code === 'QUEUE_TIMEOUT') e.queueTimeout++;
        else e.admissionTimeout++;
        break;
      case 'backpressure':
        e.requests++; // 被背压拒绝的需求也算到达（§3「两处数字可差被拒数」）
        e.backpressure++;
        break;
      case 'left':
        e.inFlight = Math.max(0, e.inFlight - 1); // 封 0 防脏 left 击穿平衡
        if (p.outcome !== undefined) e.outcomes[p.outcome] = (e.outcomes[p.outcome] ?? 0) + 1;
        break;
    }
  }

  private onStatus429(p: Status429EventPayload): void {
    // 身份归属走载荷可选字段（本批对 events.ts 的可选扩展，已声明）；缺席时无法
    // 归属到身份，跳过 per-identity 记账（台账纪律：宁缺不错，不造合成身份桶）。
    if (p.identityKey === undefined) return;
    const e = this.touch(p.identityKey, p.identityMode ?? null);
    if (p.action === 'absorbed') e.absorbed429++;
    else if (p.action === 'parked') e.parked429++;
    else e.passthrough429++;
  }

  private onUsage(p: UsageEventPayload): void {
    const e = this.touch(p.identityKey, p.identityMode);
    e.usageRequests++;
    if (!p.usagePresent) e.usageAbsent++; // §5.11-3：不可识别计 absent，可告警不崩溃
    const u: CanonicalUsage | null = p.usage;
    if (u === null) return;
    if (u.input !== null) e.tokens.input += u.input;
    if (u.output !== null) e.tokens.output += u.output;
    if (u.cacheRead !== null) e.tokens.cacheRead += u.cacheRead;
    if (u.cacheWrite !== null) e.tokens.cacheWrite += u.cacheWrite;
  }

  // ---- 内部 ----

  /**
   * 取条目（不存在则建；容量满先驱逐 lastSeen 最旧），并翻新 lastSeen。
   * modeHint：事件载荷带的档位（admission/usage 契约字段）；null（status429 无
   * 档位字段）时按键前缀推导，再兜底 rt 档（identityOf 的最退化档，§5.3）。
   */
  private touch(key: string, modeHint: IdentityMode | null): LedgerEntry {
    const t = this.nowFn();
    let e = this.map.get(key);
    if (e === undefined) {
      if (this.map.size >= LEDGER_CAP) this.evictOldest();
      e = {
        key,
        mode: modeHint ?? modeOf(key) ?? 'rt',
        requests: 0,
        admitted: 0,
        queueTimeout: 0,
        admissionTimeout: 0,
        backpressure: 0,
        absorbed429: 0,
        parked429: 0,
        passthrough429: 0,
        outcomes: {},
        inFlight: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        usageRequests: 0,
        usageAbsent: 0,
        queuedMsSamples: 0,
        queuedMsTotal: 0,
        lastSeen: t,
      };
      this.map.set(key, e);
    }
    e.lastSeen = t;
    return e;
  }

  /** 容量满驱逐：扫全表取 lastSeen 最小者（O(n)，仅在越界插入时触发）。
   * P3：跳过 inFlight>0 的条目——在途会话被驱逐后，后续 left 事件落到
   * 「无条目」路径（inFlight 记账悬空、admitted+left 对账失衡），驱逐只应
   * 选离场干净的条目；全员在途时暂超容（下一个 touch 再试）。 */
  private evictOldest(): void {
    let oldestKey: string | null = null;
    let oldestSeen = Infinity;
    for (const [k, e] of this.map) {
      if (e.inFlight > 0) continue;
      if (e.lastSeen < oldestSeen) {
        oldestSeen = e.lastSeen;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) this.map.delete(oldestKey);
  }

  /** 台账条目 → 快照视图（深拷贝；queuedMs 零样本时整个缺席）。 */
  private project(e: LedgerEntry, queuedProvider?: (identityKey: string) => number): IdentityView {
    const queuedRaw = queuedProvider?.(e.key);
    const queued =
      typeof queuedRaw === 'number' && Number.isFinite(queuedRaw) && queuedRaw > 0
        ? Math.floor(queuedRaw)
        : 0;
    const view: IdentityView = {
      key: e.key,
      mode: e.mode,
      requests: e.requests,
      admitted: e.admitted,
      queueTimeout: e.queueTimeout,
      admissionTimeout: e.admissionTimeout,
      backpressure: e.backpressure,
      absorbed429: e.absorbed429,
      parked429: e.parked429,
      passthrough429: e.passthrough429,
      outcomes: { ...e.outcomes },
      inFlight: Math.max(0, e.inFlight),
      queued,
      tokens: { ...e.tokens },
      usageRequests: e.usageRequests,
      usageAbsent: e.usageAbsent,
    };
    if (e.queuedMsSamples > 0) view.queuedMs = { samples: e.queuedMsSamples, total: e.queuedMsTotal };
    return view;
  }
}

/** 档位推导：身份键前缀（ext:/hdr:/pfx:/rt:）→ 档位；无可识别前缀 → null。 */
function modeOf(key: string): IdentityMode | null {
  const i = key.indexOf(':');
  if (i <= 0) return null;
  const head = key.slice(0, i);
  if (head === 'ext' || head === 'hdr' || head === 'pfx' || head === 'rt') return head;
  return null;
}
