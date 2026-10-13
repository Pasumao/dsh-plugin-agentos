/**
 * gateway/cache-telemetry.ts — C10 缓存遥测（契约：docs/telemetry-notes.md §4 / §8 / §5.1 cache 段）
 *
 * 职责：有界环形时序上的命中率观测 + 骤降告警 + P2.5 迁移计数/抖动告警。
 * 数据面（§4.1）：
 *  - per-upstream 与 per-identityClass（档位 ext/hdr/pfx/rt）各一套 BucketRing：
 *    bucketCount(30) × bucketMs(10s) = 5 分钟窗（§14 cacheTelemetry 可配，本模块
 *    经构造参数全注入——normalizeConfig 键与组装面归架构师/scheduler 领地）；
 *  - 桶按绝对期号 floor(t/bucketMs) 定位、期号取模落槽；**同槽跨期写入自动清零**
 *    （环形滚动，旧期数据自然出窗）；
 *  - 命中率主口径 = cachedTokens/promptTokens（token 加权，DeepSeek 按 64-token
 *    块计，§16-M6）；无 token 分母（仅 x-sim-cache 头源）退化为 hits/samples；
 *    两者皆无 → null；
 *  - 样本判定：usage 带 cacheRead 字段（≠null）或带 x-sim-cache 头（simCache 字段）
 *    才入样；完全无缓存信号的响应（openai-plain 且无头）不入样、不稀释命中率；
 *    头源样本不带 token 数（cached/prompt 记 0），保证「仅头源」时 token 分母恒 0、
 *    命中率正确退化到 hits/samples；
 *  - 骤降检测（每次样本后评估 + 快照惰性复评）：近 3 桶命中率 < 前 6 桶 ×
 *    (1 − dropRatio) 且近窗样本 ≥ minSamples → alert（sticky-but-self-clearing：
 *    条件不成立即自灭，count 留痕）；上升沿 emit cache alert 事件（AuditLog
 *    CACHE_DROP_ALERT 行由 AuditLog.followEvents 消费，§2.3）。
 * 迁移面（§8）：消费 cache_migrate 事件——per-pool 只增 total + 最近
 * maxRecentMigrations(32) 次环形（新→旧）+ 池数 ≤ maxPools(8) 驱逐 lastSeen 最旧；
 * CACHE_CHURN：churnWindowMs(5min) 滑窗内同池迁移 > churnThreshold(10) → emit
 * cache_churn（上升沿恰一次，窗口滑出自恢复可再触发，count 留痕）。
 *
 * 边界说明：CacheTelemetry 同时是 cache observe 事件的**生产者**（每入样一条，
 * §2.2 事件清单）——自产 observe 经再入防护不重复入样；外部直接注入的 observe
 * 事件（测试 / 未来头源旁路）照常入样。零运行时依赖（只 import type）；时钟经
 * 构造参数注入（clock，先例 aimd.ts）；无后台定时器，全部惰性。
 */
import type { GatewayEvents, IdentityMode } from './events.js';
/** 构造参数（默认值 = telemetry-notes §5.4 / §8.1 拍板值）。 */
export interface CacheTelemetryOptions {
    /** 时序桶粒度 ms，默认 10000（§5.4 cacheTelemetry.bucketMs）。 */
    bucketMs?: number;
    /** 桶数，默认 30（→ 5 分钟窗；§5.4 cacheTelemetry.bucketCount）。 */
    bucketCount?: number;
    /** 骤降阈值（相对前窗掉幅比例，0<r<1），默认 0.5（§5.4）。 */
    dropRatio?: number;
    /** 近窗最小样本数（防小样本误报），默认 8（§5.4）。 */
    minSamples?: number;
    /** churn 滑动窗宽 ms，默认 300000（§8.1 滑动 5min 窗）。 */
    churnWindowMs?: number;
    /** 同池迁移 churn 阈值（严格大于），默认 10（§8.1）。 */
    churnThreshold?: number;
    /** 每池最近迁移环形容量，默认 32（§8.1）。 */
    maxRecentMigrations?: number;
    /** 迁移记账池数上限（超限驱逐 lastSeen 最旧），默认 8（§8.1）。 */
    maxPools?: number;
    /** 时钟注入，默认 Date.now。 */
    clock?: () => number;
}
/** 告警状态（sticky-but-self-clearing；count 跨 episode 留痕）。 */
export interface CacheAlertState {
    active: boolean;
    /** 本次 episode 起始时刻；未告警为 null。 */
    since: number | null;
    /** 历史触发次数（上升沿计数，自灭不清零）。 */
    count: number;
    /** 最近一次判定摘要；未告警为 null。 */
    detail: string | null;
}
/** cache.upstreams.<id> 视图（§5.1 字段表逐字段对齐）。 */
export interface CacheUpstreamView {
    hitRate: number | null;
    samples: number;
    hits: number;
    cachedTokens: number;
    promptTokens: number;
    /** 近 3 桶（骤降检测的 recent 窗）命中率与样本数。 */
    recentHitRate: number | null;
    recentSamples: number;
    alert: CacheAlertState;
}
/** cache.byIdentityClass.<mode> 视图（§5.1：档位命中率，E6 亲和验收）。 */
export interface CacheClassView {
    hitRate: number | null;
    samples: number;
    hits: number;
    cachedTokens: number;
    promptTokens: number;
}
/** 单条迁移记录（cache_migrate 载荷的留存投影，新→旧）。 */
export interface CacheMigrateRecord {
    t: number;
    key8: string;
    from: string;
    to: string;
    why: string;
}
/** migrations.pools.<pool> 视图（§8.2 字段表）。 */
export interface CachePoolView {
    total: number;
    /** 当前 churn 滑窗内迁移数（实时）。 */
    windowCount: number;
    /** 最近迁移环形（≤32，新→旧）。 */
    recent: CacheMigrateRecord[];
    alert: CacheAlertState;
}
/** cache.migrations 段（§8.2）。 */
export interface MigrationsSnapshot {
    /** 全池累计（= Σ pools.*.total，E6 CACHE_MIGRATE 判据源）。 */
    total: number;
    windowMs: number;
    threshold: number;
    /** 告警中的池列表（sentinel 快速面）。 */
    churning: string[];
    pools: Record<string, CachePoolView>;
}
/** cache 快照段（§5.1 cache 段 + §8.2 migrations 段）。 */
export interface CacheSnapshot {
    /** 全窗宽 = bucketMs × bucketCount（回显）。 */
    windowMs: number;
    bucketMs: number;
    bucketCount: number;
    dropRatio: number;
    minSamples: number;
    upstreams: Record<string, CacheUpstreamView>;
    byIdentityClass: Record<IdentityMode, CacheClassView>;
    /** 告警中 upstream 列表（sentinel 轮询标志）。 */
    alerting: string[];
    migrations: MigrationsSnapshot;
}
/**
 * CacheTelemetry — C10 缓存遥测器。attach(events) 挂 GatewayEvents 消费
 * usage / cache(observe) / cache_migrate 三类事件并回发 cache(alert) 与
 * cache_churn；snapshot() 输出 §5.1 cache 段（statsSnapshot 挂载行由架构师接线）。
 */
export declare class CacheTelemetry {
    private readonly nowFn;
    private readonly bucketMs;
    private readonly bucketCount;
    private readonly dropRatio;
    private readonly minSamples;
    private readonly churnWindowMs;
    private readonly churnThreshold;
    private readonly maxRecentMigrations;
    private readonly maxPools;
    private bus;
    private unsub;
    /** 自产 observe 事件的再入防护（emit 同步分发会打回自己的 onCache）。 */
    private inEmit;
    private readonly upstreams;
    private readonly classes;
    private migrationsTotal;
    private readonly pools;
    constructor(opts?: CacheTelemetryOptions);
    /** 订阅事件流（幂等）。同一 bus 兼作告警回发出口（§2.2 生产者角色）。 */
    attach(events: GatewayEvents): void;
    /** 快照（先按当前时钟惰性复评全部 upstream 骤降，§4.1）。纯数据深拷贝。 */
    snapshot(): CacheSnapshot;
    /**
     * usage 事件 → 样本判定（§4.1）：cacheRead≠null 或 simCache 头在场才入样；
     * hit = cacheRead>0 或头为 HIT；token 数只在 cacheRead 在场时入账
     * （promptTokens 分母 = input+cacheRead = 完整 prompt）。
     */
    private onUsage;
    /** 外部注入的 observe 事件照常入样；自产 observe（inEmit 期）跳过防重复计数。 */
    private onCache;
    /** cache_migrate 事件 → per-pool 计数 + 环形时序 + churn 滑窗（§8.1）。 */
    private onMigrate;
    /** 入样：双环（upstream + 档位）写入 → 发 observe → 该 upstream 骤降复评。 */
    private ingest;
    /**
     * 骤降检测（§4.1）：近 3 桶命中率 < 前 6 桶 × (1 − dropRatio) 且近窗样本 ≥
     * minSamples → alert（上升沿 emit + sticky）；条件不成立即自灭（count 留痕）。
     * 基线窗无数据（无法比较）或近窗无样本时条件恒不成立。bucketCount < 9 时两窗
     * 重叠（配置边角，默认 30 不受影响）。
     */
    private evaluateDrop;
    /** upstream 环惰性建（每 upstream 一套 30 桶；上向量级 = 活跃 upstream 数）。 */
    private upstreamRing;
    /** 池数超限驱逐：lastSeen 最旧的池整体出账（§8.1「池数 ≤8 驱逐最旧」）。 */
    private evictOldestPool;
    private classView;
}
