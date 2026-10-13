/**
 * gateway/identity-ledger.ts — B3 身份台账（契约：docs/telemetry-notes.md §3 / §5.1 identities 段）
 *
 * 职责：把 identityOf 三档身份**消费**起来（identityOf 本体在 scheduler.ts，归 A，
 * 本模块只挂 GatewayEvents 记账，不动调度）：
 *  - admission（到达口径）：queued/backpressure 也计 requests（被背压拒绝的需求也算
 *    到达——与 scheduler 入队口径的 identityModes 可差被拒数，§3）；admitted →
 *    admitted+1 且 inFlight+1；left → inFlight−1（每 dispatched 请求恰一次 left，
 *    计数恒平衡，§25-E5 公平可见性）；timeout 按 code 分流：QUEUE_TIMEOUT →
 *    queueTimeout，其余（ADMISSION_TIMEOUT / 缺 code）→ admissionTimeout；
 *    backpressure → backpressure+1；queued/admitted 附 queuedMs 时累计排队样本
 *    （可选扩展字段 queuedMs，契约外新增已声明）；
 *  - status429：absorbed → absorbed429+1，passthrough → passthrough429+1；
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
import type { GatewayEvents, IdentityMode } from './events.js';
/** IdentityMode 从 events.js 原样 re-export（契约：events.ts 定版，不改名）。 */
export type { IdentityMode } from './events.js';
/** per-identity tokens 累计（canonical 四列；total 不入身份视图，§5.1 字段表）。 */
export interface IdentityTokens {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}
/** 台账单身份视图（§5.1 identities.top 字段表逐字段对齐 + 1 个可选扩展字段）。 */
export interface IdentityView {
    key: string;
    mode: IdentityMode;
    requests: number;
    admitted: number;
    queueTimeout: number;
    admissionTimeout: number;
    backpressure: number;
    absorbed429: number;
    passthrough429: number;
    /** left 事件 outcome 分布（ReleaseOutcome / key-exhausted 等）。 */
    outcomes: Record<string, number>;
    /** admitted−left（下限 0）；每 dispatched 请求恰一次 left 保证平衡（§25-E5）。 */
    inFlight: number;
    /** 快照时刻排队数（queuedProvider 注入实时值；未注入恒 0）。 */
    queued: number;
    tokens: IdentityTokens;
    usageRequests: number;
    usageAbsent: number;
    /**
     * 可选扩展字段（契约外新增，已向架构师声明）：queued/admitted 附 queuedMs 的
     * 排队样本聚合——samples 条样本共 total ms；零样本时字段整个缺席
     * （exactOptionalPropertyTypes 纪律）。
     */
    queuedMs?: {
        samples: number;
        total: number;
    };
}
/** identities 快照段（§5.1 顶层 identities 字段表）。 */
export interface IdentitiesSnapshot {
    /** 档位计数（到达口径 = Σ top 外全台账 requests，含被背压拒绝，§3）。 */
    modes: Record<IdentityMode, number>;
    /** 按请求数前排身份（≤16；同数按键名升序保证确定性）。 */
    top: IdentityView[];
    /** 台账活跃身份数（≤1024；桶爆炸哨兵）。 */
    tracked: number;
}
/**
 * IdentityLedger — B3 per-identity 记账器。
 * 挂 GatewayEvents 消费 admission/status429/usage 三类事件（订阅拓扑见 §2.3），
 * snapshot() 输出 §5.1 identities 段。E5 验收数据源 + P5 任务管理器行数据源（§3）。
 */
export declare class IdentityLedger {
    private readonly nowFn;
    private readonly map;
    private unsub;
    constructor(opts?: {
        now?: () => number;
    });
    /** 订阅事件流（幂等：重复挂载不重复订阅、不重复记账）。 */
    attach(events: GatewayEvents): void;
    /**
     * 台账快照（纯数据深拷贝，JSON 可序列化）。queuedProvider：快照时刻的
     * 「身份 → 队列中请求数」实时扫描 seam（§3 公平可见性；不传则各身份 queued=0）。
     */
    snapshot(queuedProvider?: (identityKey: string) => number): IdentitiesSnapshot;
    private onAdmission;
    private onStatus429;
    private onUsage;
    /**
     * 取条目（不存在则建；容量满先驱逐 lastSeen 最旧），并翻新 lastSeen。
     * modeHint：事件载荷带的档位（admission/usage 契约字段）；null（status429 无
     * 档位字段）时按键前缀推导，再兜底 rt 档（identityOf 的最退化档，§5.3）。
     */
    private touch;
    /** 容量满驱逐：扫全表取 lastSeen 最小者（O(n)，仅在越界插入时触发）。 */
    private evictOldest;
    /** 台账条目 → 快照视图（深拷贝；queuedMs 零样本时整个缺席）。 */
    private project;
}
