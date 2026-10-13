/** 有界环形时序（§4.1）：bucketCount × bucketMs，按绝对期号定位、跨期自动清零。 */
class BucketRing {
    bucketMs;
    buckets;
    constructor(bucketMs, bucketCount) {
        this.bucketMs = bucketMs;
        this.buckets = Array.from({ length: bucketCount }, () => ({
            period: -1,
            samples: 0,
            hits: 0,
            cachedTokens: 0,
            promptTokens: 0,
        }));
    }
    /** 写入一条样本：定位期号槽位，跨期（槽内 period 不符）先清零再累计。 */
    write(t, hit, cachedTokens, promptTokens) {
        const period = Math.floor(t / this.bucketMs);
        const n = this.buckets.length;
        const slot = ((period % n) + n) % n;
        const b = this.buckets[slot];
        if (b === undefined)
            return; // 不可达（slot 由长度取模）；类型守卫
        if (b.period !== period) {
            b.period = period;
            b.samples = 0;
            b.hits = 0;
            b.cachedTokens = 0;
            b.promptTokens = 0;
        }
        b.samples++;
        if (hit)
            b.hits++;
        b.cachedTokens += cachedTokens;
        b.promptTokens += promptTokens;
    }
    /** 绝对期号区间 [fromPeriod, toPeriod] 内的活数据聚合（槽内期号不符不计）。 */
    sum(fromPeriod, toPeriod) {
        const out = { samples: 0, hits: 0, cachedTokens: 0, promptTokens: 0 };
        for (const b of this.buckets) {
            if (b.period < fromPeriod || b.period > toPeriod)
                continue;
            out.samples += b.samples;
            out.hits += b.hits;
            out.cachedTokens += b.cachedTokens;
            out.promptTokens += b.promptTokens;
        }
        return out;
    }
}
/** 命中率（§4.1 三级口径）：token 加权 → 头源退化 hits/samples → 都无 null。 */
function rateOf(s) {
    if (s.promptTokens > 0)
        return s.cachedTokens / s.promptTokens;
    if (s.samples > 0)
        return s.hits / s.samples;
    return null;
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
    nowFn;
    bucketMs;
    bucketCount;
    dropRatio;
    minSamples;
    churnWindowMs;
    churnThreshold;
    maxRecentMigrations;
    maxPools;
    bus = null;
    unsub = null;
    /** 自产 observe 事件的再入防护（emit 同步分发会打回自己的 onCache）。 */
    inEmit = false;
    upstreams = new Map();
    classes;
    migrationsTotal = 0;
    pools = new Map();
    constructor(opts = {}) {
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
    attach(events) {
        if (this.unsub !== null)
            return;
        this.bus = events;
        this.unsub = [
            events.on('usage', (p) => this.onUsage(p)),
            events.on('cache', (p) => this.onCache(p)),
            events.on('cache_migrate', (p) => this.onMigrate(p)),
        ];
    }
    /** 快照（先按当前时钟惰性复评全部 upstream 骤降，§4.1）。纯数据深拷贝。 */
    snapshot() {
        const t = this.nowFn();
        for (const [id, st] of this.upstreams)
            this.evaluateDrop(t, id, st);
        const p = Math.floor(t / this.bucketMs);
        const windowFrom = p - this.bucketCount + 1; // 全窗 = 最近 bucketCount 个绝对期号
        const recentFrom = p - RECENT_BUCKETS + 1;
        const upstreamViews = {};
        const alerting = [];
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
            if (st.alert.active)
                alerting.push(id);
        }
        const byIdentityClass = {
            ext: this.classView(this.classes.ext, windowFrom, p),
            hdr: this.classView(this.classes.hdr, windowFrom, p),
            pfx: this.classView(this.classes.pfx, windowFrom, p),
            rt: this.classView(this.classes.rt, windowFrom, p),
        };
        const pools = {};
        const churning = [];
        for (const [name, pool] of this.pools) {
            pools[name] = {
                total: pool.total,
                windowCount: pool.window.length,
                recent: pool.recent.map((r) => ({ ...r })),
                alert: { ...pool.alert },
            };
            if (pool.alert.active)
                churning.push(name);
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
    onUsage(p) {
        const usage = p.usage;
        const cacheRead = usage !== null && usage.cacheRead !== null ? usage.cacheRead : null;
        const hasHeader = p.simCache === 'HIT' || p.simCache === 'MISS';
        if (cacheRead === null && !hasHeader)
            return; // 完全无缓存信号：不入样不稀释
        const hit = (cacheRead !== null && cacheRead > 0) || p.simCache === 'HIT';
        const source = cacheRead !== null ? 'usage' : 'header';
        const cached = cacheRead;
        const prompt = cacheRead !== null ? (usage?.input ?? 0) + cacheRead : null;
        this.ingest(this.nowFn(), p.upstream, p.identityMode, source, hit, cached, prompt);
    }
    /** 外部注入的 observe 事件照常入样；自产 observe（inEmit 期）跳过防重复计数。 */
    onCache(p) {
        if (p.kind !== 'observe')
            return; // alert/cache_churn 不回流（前者正是本模块产出）
        if (this.inEmit)
            return;
        this.ingest(this.nowFn(), p.upstream, p.identityMode, p.source, p.hit, p.cachedTokens, p.promptTokens);
    }
    /** cache_migrate 事件 → per-pool 计数 + 环形时序 + churn 滑窗（§8.1）。 */
    onMigrate(p) {
        const t = typeof p.t === 'number' && Number.isFinite(p.t) ? p.t : this.nowFn();
        let pool = this.pools.get(p.pool);
        if (pool === undefined) {
            if (this.pools.size >= this.maxPools)
                this.evictOldestPool();
            pool = { total: 0, recent: [], window: [], lastSeen: t, alert: emptyAlert() };
            this.pools.set(p.pool, pool);
        }
        pool.lastSeen = t;
        pool.total++;
        this.migrationsTotal++;
        pool.recent.unshift({ t, key8: p.key8, from: p.from, to: p.to, why: p.why });
        if (pool.recent.length > this.maxRecentMigrations)
            pool.recent.length = this.maxRecentMigrations;
        // churn 滑窗：以本条事件时刻为右端的 (t − windowMs, t] 窗，惰性裁剪左端
        pool.window.push(t);
        const lo = t - this.churnWindowMs;
        while (pool.window.length > 0 && (pool.window[0] ?? 0) <= lo)
            pool.window.shift();
        const windowCount = pool.window.length;
        if (windowCount > this.churnThreshold) {
            if (!pool.alert.active) {
                pool.alert.active = true;
                pool.alert.since = t;
                pool.alert.count++;
                pool.alert.detail = `window=${windowCount} threshold=${this.churnThreshold}`;
                const payload = {
                    pool: p.pool,
                    windowCount,
                    threshold: this.churnThreshold,
                    windowMs: this.churnWindowMs,
                    count: pool.alert.count,
                    detail: pool.alert.detail,
                };
                this.bus?.emit('cache_churn', payload); // 上升沿恰一次；滑出自恢复后可再触发
            }
        }
        else if (pool.alert.active) {
            pool.alert.active = false; // 窗口滑出：自恢复（count/since 已留痕，since 清位）
            pool.alert.since = null;
            pool.alert.detail = null;
        }
    }
    // ---- 内部 ----
    /** 入样：双环（upstream + 档位）写入 → 发 observe → 该 upstream 骤降复评。 */
    ingest(t, upstream, identityMode, source, hit, cachedTokens, promptTokens) {
        // 头源样本不带 token 数：记 0 保持「token 分母恒 0」→ 命中率正确退化 hits/samples
        const cached = typeof cachedTokens === 'number' && Number.isFinite(cachedTokens) && cachedTokens >= 0 ? cachedTokens : 0;
        const prompt = typeof promptTokens === 'number' && Number.isFinite(promptTokens) && promptTokens >= 0 ? promptTokens : 0;
        this.upstreamRing(upstream).ring.write(t, hit, cached, prompt);
        this.classes[identityMode].write(t, hit, cached, prompt);
        const observe = {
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
        }
        finally {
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
    evaluateDrop(t, upstream, st) {
        const p = Math.floor(t / this.bucketMs);
        const recent = st.ring.sum(p - RECENT_BUCKETS + 1, p);
        const baseline = st.ring.sum(p - RECENT_BUCKETS - BASELINE_BUCKETS + 1, p - RECENT_BUCKETS);
        const recentRate = rateOf(recent);
        const baselineRate = rateOf(baseline);
        const shouldAlert = recent.samples >= this.minSamples &&
            recentRate !== null &&
            baselineRate !== null &&
            recentRate < baselineRate * (1 - this.dropRatio);
        if (shouldAlert) {
            if (!st.alert.active) {
                st.alert.active = true;
                st.alert.since = t;
                st.alert.count++;
                st.alert.detail = `recent=${fmt(recentRate)} baseline=${fmt(baselineRate)} samples=${recent.samples}`;
                const payload = {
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
        }
        else if (st.alert.active) {
            st.alert.active = false; // 自灭：条件不成立即清（count 留痕，since/detail 清位）
            st.alert.since = null;
            st.alert.detail = null;
        }
    }
    /** upstream 环惰性建（每 upstream 一套 30 桶；上向量级 = 活跃 upstream 数）。 */
    upstreamRing(upstream) {
        let st = this.upstreams.get(upstream);
        if (st === undefined) {
            st = { ring: new BucketRing(this.bucketMs, this.bucketCount), alert: emptyAlert() };
            this.upstreams.set(upstream, st);
        }
        return st;
    }
    /** 池数超限驱逐：lastSeen 最旧的池整体出账（§8.1「池数 ≤8 驱逐最旧」）。 */
    evictOldestPool() {
        let oldestName = null;
        let oldestSeen = Infinity;
        for (const [name, pool] of this.pools) {
            if (pool.lastSeen < oldestSeen) {
                oldestSeen = pool.lastSeen;
                oldestName = name;
            }
        }
        if (oldestName !== null)
            this.pools.delete(oldestName);
    }
    classView(ring, from, to) {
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
function emptyAlert() {
    return { active: false, since: null, count: 0, detail: null };
}
function posInt(value, fallback, min) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.max(min, Math.floor(value));
}
function fmt(v) {
    return v === null ? 'null' : v.toFixed(4);
}
