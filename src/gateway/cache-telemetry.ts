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
import type {
  CacheChurnEventPayload,
  CacheEventPayload,
  CacheMigrateEventPayload,
  GatewayEvents,
  IdentityMode,
  UsageEventPayload,
} from './events.js';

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

/** 单桶计数（内部 + 窗口聚合共用形状）。 */
interface BucketSums {
  samples: number;
  hits: number;
  cachedTokens: number;
  promptTokens: number;
}

/** 有界环形时序（§4.1）：bucketCount × bucketMs，按绝对期号定位、跨期自动清零。 */
class BucketRing {
  readonly buckets: (BucketSums & { period: number })[];
  constructor(private readonly bucketMs: number, bucketCount: number) {
    this.buckets = Array.from({ length: bucketCount }, () => ({
      period: -1,
      samples: 0,
      hits: 0,
      cachedTokens: 0,
      promptTokens: 0,
    }));
  }

  /** 写入一条样本：定位期号槽位，跨期（槽内 period 不符）先清零再累计。 */
  write(t: number, hit: boolean, cachedTokens: number, promptTokens: number): void {
    const period = Math.floor(t / this.bucketMs);
    const n = this.buckets.length;
    const slot = ((period % n) + n) % n;
    const b = this.buckets[slot];
    if (b === undefined) return; // 不可达（slot 由长度取模）；类型守卫
    if (b.period !== period) {
      b.period = period;
      b.samples = 0;
      b.hits = 0;
      b.cachedTokens = 0;
      b.promptTokens = 0;
    }
    b.samples++;
    if (hit) b.hits++;
    b.cachedTokens += cachedTokens;
    b.promptTokens += promptTokens;
  }

  /** 绝对期号区间 [fromPeriod, toPeriod] 内的活数据聚合（槽内期号不符不计）。 */
  sum(fromPeriod: number, toPeriod: number): BucketSums {
    const out: BucketSums = { samples: 0, hits: 0, cachedTokens: 0, promptTokens: 0 };
    for (const b of this.buckets) {
      if (b.period < fromPeriod || b.period > toPeriod) continue;
      out.samples += b.samples;
      out.hits += b.hits;
      out.cachedTokens += b.cachedTokens;
      out.promptTokens += b.promptTokens;
    }
    return out;
  }
}

/** 命中率（§4.1 三级口径）：token 加权 → 头源退化 hits/samples → 都无 null。 */
function rateOf(s: BucketSums): number | null {
  if (s.promptTokens > 0) return s.cachedTokens / s.promptTokens;
  if (s.samples > 0) return s.hits / s.samples;
  return null;
}

/** 告警状态（sticky-but-self-clearing；count 跨 episode 留痕）。 */
export interface CacheAlertState {
  active: boolean;
  /** 本次 episode 起始时刻；未告警为 null。 */
  since: number | null
  /** 历史触发次数（上升沿计数，自灭不清零）。 */
  count: number
  /** 最近一次判定摘要；未告警为 null。 */
  detail: string | null
}

/** cache.upstreams.<id> 视图（§5.1 字段表逐字段对齐）。 */
export interface CacheUpstreamView {
  hitRate: number | null
  samples: number
  hits: number
  cachedTokens: number
  promptTokens: number
  /** 近 3 桶（骤降检测的 recent 窗）命中率与样本数。 */
  recentHitRate: number | null
  recentSamples: number
  alert: CacheAlertState
}

/** cache.byIdentityClass.<mode> 视图（§5.1：档位命中率，E6 亲和验收）。 */
export interface CacheClassView {
  hitRate: number | null
  samples: number
  hits: number
  cachedTokens: number
  promptTokens: number
}

/** 单条迁移记录（cache_migrate 载荷的留存投影，新→旧）。 */
export interface CacheMigrateRecord {
  t: number
  key8: string
  from: string
  to: string
  why: string
}

/** migrations.pools.<pool> 视图（§8.2 字段表）。 */
export interface CachePoolView {
  total: number
  /** 当前 churn 滑窗内迁移数（实时）。 */
  windowCount: number
  /** 最近迁移环形（≤32，新→旧）。 */
  recent: CacheMigrateRecord[]
  alert: CacheAlertState
}

/** cache.migrations 段（§8.2）。 */
export interface MigrationsSnapshot {
  /** 全池累计（= Σ pools.*.total，E6 CACHE_MIGRATE 判据源）。 */
  total: number
  windowMs: number
  threshold: number
  /** 告警中的池列表（sentinel 快速面）。 */
  churning: string[]
  pools: Record<string, CachePoolView>
}

/** cache 快照段（§5.1 cache 段 + §8.2 migrations 段）。 */
export interface CacheSnapshot {
  /** 全窗宽 = bucketMs × bucketCount（回显）。 */
  windowMs: number
  bucketMs: number
  bucketCount: number
  dropRatio: number
  minSamples: number
  upstreams: Record<string, CacheUpstreamView>
  byIdentityClass: Record<IdentityMode, CacheClassView>
  /** 告警中 upstream 列表（sentinel 轮询标志）。 */
  alerting: string[]
  migrations: MigrationsSnapshot
}

/** per-upstream 运行态（内部）。 */
interface UpstreamState {
  ring: BucketRing
  alert: CacheAlertState
}

/** per-pool 运行态（内部）。 */
interface PoolState {
  total: number
  recent: CacheMigrateRecord[]
  window: number[]
  lastSeen: number
  alert: CacheAlertState
}

/** 骤降检测的近窗/前窗桶数（§4.1：近 3 桶 vs 前 6 桶）。 */
const RECENT_BUCKETS = 3;
const BASELINE_BUCKETS = 6;

/**
 * CacheTelemetry — C10 缓存遥测器。attach(events) 挂 GatewayEvents 消费
 * usage / cache(observe) / cache_migrate 三类事件并回发 cache(alert) 与
 * cache_churn；snapshot() 输出 §5.1 cache 段（statsSnapshot 挂载行由架构师接线）。
 */
export class CacheTelemetry {
  private readonly nowFn: () => number;
  private readonly bucketMs: number;
  private readonly bucketCount: number;
  private readonly dropRatio: number;
  private readonly minSamples: number;
  private readonly churnWindowMs: number;
  private readonly churnThreshold: number;
  private readonly maxRecentMigrations: number;
  private readonly maxPools: number;

  private bus: GatewayEvents | null = null;
  private unsub: (() => void)[] | null = null;
  /** 自产 observe 事件的再入防护（emit 同步分发会打回自己的 onCache）。 */
  private inEmit = false;

  private readonly upstreams = new Map<string, UpstreamState>();
  private readonly classes: Record<IdentityMode, BucketRing>;

  private migrationsTotal = 0;
  private readonly pools = new Map<string, PoolState>();

  constructor(opts: CacheTelemetryOptions = {}) {
    this.nowFn = typeof opts.clock === 'function' ? opts.clock : Date.now;
    this.bucketMs = posInt(opts.bucketMs, 10000, 1);
    this.bucketCount = posInt(opts.bucketCount, 30, 1);
    this.dropRatio =
      typeof opts.dropRatio === 'number' && Number.isFinite(opts.dropRatio) && opts.dropRatio > 0 && opts.dropRatio < 1
        ? opts.dropRatio
        : 0.5;
    this.minSamples = posInt(opts.minSamples, 8, 0);
    this.churnWindowMs = posInt(opts.churnWindowMs, 300000, 1);
    this.churnThreshold = posInt(opts.churnThreshold, 10, 0);
    this.maxRecentMigrations = posInt(opts.maxRecentMigrations, 32, 1);
    this.maxPools = posInt(opts.maxPools, 8, 1);
    this.classes = {
      ext: new BucketRing(this.bucketMs, this.bucketCount),
      hdr: new BucketRing(this.bucketMs, this.bucketCount),
      pfx: new BucketRing(this.bucketMs, this.bucketCount),
      rt: new BucketRing(this.bucketMs, this.bucketCount),
    };
  }

  /** 订阅事件流（幂等）。同一 bus 兼作告警回发出口（§2.2 生产者角色）。 */
  attach(events: GatewayEvents): void {
    if (this.unsub !== null) return;
    this.bus = events;
    this.unsub = [
      events.on('usage', (p) => this.onUsage(p)),
      events.on('cache', (p) => this.onCache(p)),
      events.on('cache_migrate', (p) => this.onMigrate(p)),
    ];
  }

  /** 快照（先按当前时钟惰性复评全部 upstream 骤降，§4.1）。纯数据深拷贝。 */
  snapshot(): CacheSnapshot {
    const t = this.nowFn();
    for (const [id, st] of this.upstreams) this.evaluateDrop(t, id, st);
    const p = Math.floor(t / this.bucketMs);
    const windowFrom = p - this.bucketCount + 1; // 全窗 = 最近 bucketCount 个绝对期号
    const recentFrom = p - RECENT_BUCKETS + 1;

    const upstreamViews: Record<string, CacheUpstreamView> = {};
    const alerting: string[] = [];
    for (const [id, st] of this.upstreams) {
      const totals = st.ring.sum(windowFrom, p);
      const recent = st.ring.sum(recentFrom, p);
      upstreamViews[id] = {
        hitRate: rateOf(totals),
        samples: totals.samples,
        hits: totals.hits,
        cachedTokens: totals.cachedTokens,
        promptTokens: totals.promptTokens,
        recentHitRate: rateOf(recent),
        recentSamples: recent.samples,
        alert: { ...st.alert },
      };
      if (st.alert.active) alerting.push(id);
    }

    const byIdentityClass: Record<IdentityMode, CacheClassView> = {
      ext: this.classView(this.classes.ext, windowFrom, p),
      hdr: this.classView(this.classes.hdr, windowFrom, p),
      pfx: this.classView(this.classes.pfx, windowFrom, p),
      rt: this.classView(this.classes.rt, windowFrom, p),
    };

    const pools: Record<string, CachePoolView> = {};
    const churning: string[] = [];
    for (const [name, pool] of this.pools) {
      pools[name] = {
        total: pool.total,
        windowCount: pool.window.length,
        recent: pool.recent.map((r) => ({ ...r })),
        alert: { ...pool.alert },
      };
      if (pool.alert.active) churning.push(name);
    }

    return {
      windowMs: this.bucketMs * this.bucketCount,
      bucketMs: this.bucketMs,
      bucketCount: this.bucketCount,
      dropRatio: this.dropRatio,
      minSamples: this.minSamples,
      upstreams: upstreamViews,
      byIdentityClass,
      alerting,
      migrations: {
        total: this.migrationsTotal,
        windowMs: this.churnWindowMs,
        threshold: this.churnThreshold,
        churning,
        pools,
      },
    };
  }

  // ---- 事件消费 ----

  /**
   * usage 事件 → 样本判定（§4.1）：cacheRead≠null 或 simCache 头在场才入样；
   * hit = cacheRead>0 或头为 HIT；token 数只在 cacheRead 在场时入账
   * （promptTokens 分母 = input+cacheRead = 完整 prompt）。
   */
  private onUsage(p: UsageEventPayload): void {
    const usage = p.usage;
    const cacheRead = usage !== null && usage.cacheRead !== null ? usage.cacheRead : null;
    const hasHeader = p.simCache === 'HIT' || p.simCache === 'MISS';
    if (cacheRead === null && !hasHeader) return; // 完全无缓存信号：不入样不稀释
    const hit = (cacheRead !== null && cacheRead > 0) || p.simCache === 'HIT';
    const source: 'usage' | 'header' = cacheRead !== null ? 'usage' : 'header';
    const cached = cacheRead;
    const prompt = cacheRead !== null ? (usage?.input ?? 0) + cacheRead : null;
    this.ingest(this.nowFn(), p.upstream, p.identityMode, source, hit, cached, prompt);
  }

  /** 外部注入的 observe 事件照常入样；自产 observe（inEmit 期）跳过防重复计数。 */
  private onCache(p: CacheEventPayload): void {
    if (p.kind !== 'observe') return; // alert/cache_churn 不回流（前者正是本模块产出）
    if (this.inEmit) return;
    this.ingest(this.nowFn(), p.upstream, p.identityMode, p.source, p.hit, p.cachedTokens, p.promptTokens);
  }

  /** cache_migrate 事件 → per-pool 计数 + 环形时序 + churn 滑窗（§8.1）。 */
  private onMigrate(p: CacheMigrateEventPayload): void {
    const t = typeof p.t === 'number' && Number.isFinite(p.t) ? p.t : this.nowFn();
    let pool = this.pools.get(p.pool);
    if (pool === undefined) {
      if (this.pools.size >= this.maxPools) this.evictOldestPool();
      pool = { total: 0, recent: [], window: [], lastSeen: t, alert: emptyAlert() };
      this.pools.set(p.pool, pool);
    }
    pool.lastSeen = t;
    pool.total++;
    this.migrationsTotal++;
    pool.recent.unshift({ t, key8: p.key8, from: p.from, to: p.to, why: p.why });
    if (pool.recent.length > this.maxRecentMigrations) pool.recent.length = this.maxRecentMigrations;

    // churn 滑窗：以本条事件时刻为右端的 (t − windowMs, t] 窗，惰性裁剪左端
    pool.window.push(t);
    const lo = t - this.churnWindowMs;
    while (pool.window.length > 0 && (pool.window[0] ?? 0) <= lo) pool.window.shift();
    const windowCount = pool.window.length;
    if (windowCount > this.churnThreshold) {
      if (!pool.alert.active) {
        pool.alert.active = true;
        pool.alert.since = t;
        pool.alert.count++;
        pool.alert.detail = `window=${windowCount} threshold=${this.churnThreshold}`;
        const payload: CacheChurnEventPayload = {
          pool: p.pool,
          windowCount,
          threshold: this.churnThreshold,
          windowMs: this.churnWindowMs,
          count: pool.alert.count,
          detail: pool.alert.detail,
        };
        this.bus?.emit('cache_churn', payload); // 上升沿恰一次；滑出自恢复后可再触发
      }
    } else if (pool.alert.active) {
      pool.alert.active = false; // 窗口滑出：自恢复（count/since 已留痕，since 清位）
      pool.alert.since = null;
      pool.alert.detail = null;
    }
  }

  // ---- 内部 ----

  /** 入样：双环（upstream + 档位）写入 → 发 observe → 该 upstream 骤降复评。 */
  private ingest(
    t: number,
    upstream: string,
    identityMode: IdentityMode,
    source: 'usage' | 'header',
    hit: boolean,
    cachedTokens: number | null,
    promptTokens: number | null,
  ): void {
    // 头源样本不带 token 数：记 0 保持「token 分母恒 0」→ 命中率正确退化 hits/samples
    const cached = typeof cachedTokens === 'number' && Number.isFinite(cachedTokens) && cachedTokens >= 0 ? cachedTokens : 0;
    const prompt =
      typeof promptTokens === 'number' && Number.isFinite(promptTokens) && promptTokens >= 0 ? promptTokens : 0;
    this.upstreamRing(upstream).ring.write(t, hit, cached, prompt);
    this.classes[identityMode].write(t, hit, cached, prompt);

    const observe: Extract<CacheEventPayload, { kind: 'observe' }> = {
      kind: 'observe',
      upstream,
      source,
      hit,
      cachedTokens,
      promptTokens,
      identityMode,
    };
    this.inEmit = true;
    try {
      this.bus?.emit('cache', observe); // §2.2：observe 由本模块生产（AuditLog 不落行，§5.3）
    } finally {
      this.inEmit = false;
    }

    this.evaluateDrop(t, upstream, this.upstreamRing(upstream));
  }

  /**
   * 骤降检测（§4.1）：近 3 桶命中率 < 前 6 桶 × (1 − dropRatio) 且近窗样本 ≥
   * minSamples → alert（上升沿 emit + sticky）；条件不成立即自灭（count 留痕）。
   * 基线窗无数据（无法比较）或近窗无样本时条件恒不成立。bucketCount < 9 时两窗
   * 重叠（配置边角，默认 30 不受影响）。
   */
  private evaluateDrop(t: number, upstream: string, st: UpstreamState): void {
    const p = Math.floor(t / this.bucketMs);
    const recent = st.ring.sum(p - RECENT_BUCKETS + 1, p);
    const baseline = st.ring.sum(p - RECENT_BUCKETS - BASELINE_BUCKETS + 1, p - RECENT_BUCKETS);
    const recentRate = rateOf(recent);
    const baselineRate = rateOf(baseline);
    const shouldAlert =
      recent.samples >= this.minSamples &&
      recentRate !== null &&
      baselineRate !== null &&
      recentRate < baselineRate * (1 - this.dropRatio);
    if (shouldAlert) {
      if (!st.alert.active) {
        st.alert.active = true;
        st.alert.since = t;
        st.alert.count++;
        st.alert.detail = `recent=${fmt(recentRate)} baseline=${fmt(baselineRate)} samples=${recent.samples}`;
        const payload: Extract<CacheEventPayload, { kind: 'alert' }> = {
          kind: 'alert',
          upstream,
          dropRatio: this.dropRatio,
          baselineRate: baselineRate ?? 0,
          recentRate: recentRate ?? 0,
          samples: recent.samples,
          detail: st.alert.detail,
        };
        this.bus?.emit('cache', payload); // 上升沿恰一次；AuditLog → CACHE_DROP_ALERT 行（§2.3）
      }
    } else if (st.alert.active) {
      st.alert.active = false; // 自灭：条件不成立即清（count 留痕，since/detail 清位）
      st.alert.since = null;
      st.alert.detail = null;
    }
  }

  /** upstream 环惰性建（每 upstream 一套 30 桶；上向量级 = 活跃 upstream 数）。 */
  private upstreamRing(upstream: string): UpstreamState {
    let st = this.upstreams.get(upstream);
    if (st === undefined) {
      st = { ring: new BucketRing(this.bucketMs, this.bucketCount), alert: emptyAlert() };
      this.upstreams.set(upstream, st);
    }
    return st;
  }

  /** 池数超限驱逐：lastSeen 最旧的池整体出账（§8.1「池数 ≤8 驱逐最旧」）。 */
  private evictOldestPool(): void {
    let oldestName: string | null = null;
    let oldestSeen = Infinity;
    for (const [name, pool] of this.pools) {
      if (pool.lastSeen < oldestSeen) {
        oldestSeen = pool.lastSeen;
        oldestName = name;
      }
    }
    if (oldestName !== null) this.pools.delete(oldestName);
  }

  private classView(ring: BucketRing, from: number, to: number): CacheClassView {
    const s = ring.sum(from, to);
    return {
      hitRate: rateOf(s),
      samples: s.samples,
      hits: s.hits,
      cachedTokens: s.cachedTokens,
      promptTokens: s.promptTokens,
    };
  }
}

// ---------- 小工具 ----------

function emptyAlert(): CacheAlertState {
  return { active: false, since: null, count: 0, detail: null };
}

function posInt(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function fmt(v: number | null): string {
  return v === null ? 'null' : v.toFixed(4);
}
