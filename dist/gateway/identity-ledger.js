/** 台账容量（§3：超限按 lastSeen 最旧驱逐）。 */
const LEDGER_CAP = 1024;
/** top 视图条数（§3：按请求数前 16）。 */
const TOP_N = 16;
/**
 * IdentityLedger — B3 per-identity 记账器。
 * 挂 GatewayEvents 消费 admission/status429/usage 三类事件（订阅拓扑见 §2.3），
 * snapshot() 输出 §5.1 identities 段。E5 验收数据源 + P5 任务管理器行数据源（§3）。
 */
export class IdentityLedger {
    nowFn;
    map = new Map();
    unsub = null;
    constructor(opts = {}) {
        this.nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    }
    /** 订阅事件流（幂等：重复挂载不重复订阅、不重复记账）。 */
    attach(events) {
        if (this.unsub !== null)
            return;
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
    snapshot(queuedProvider) {
        const modes = { ext: 0, hdr: 0, pfx: 0, rt: 0 };
        const top = [];
        for (const e of this.map.values()) {
            modes[e.mode] += e.requests; // 到达口径：requests 即到达数（queued+backpressure，§3）
            top.push(this.project(e, queuedProvider));
        }
        top.sort((a, b) => (b.requests - a.requests) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        return { modes, top: top.slice(0, TOP_N), tracked: this.map.size };
    }
    // ---- 事件消费 ----
    onAdmission(p) {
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
                if (p.code === 'QUEUE_TIMEOUT')
                    e.queueTimeout++;
                else
                    e.admissionTimeout++;
                break;
            case 'backpressure':
                e.requests++; // 被背压拒绝的需求也算到达（§3「两处数字可差被拒数」）
                e.backpressure++;
                break;
            case 'left':
                e.inFlight = Math.max(0, e.inFlight - 1); // 封 0 防脏 left 击穿平衡
                if (p.outcome !== undefined)
                    e.outcomes[p.outcome] = (e.outcomes[p.outcome] ?? 0) + 1;
                break;
        }
    }
    onStatus429(p) {
        // 身份归属走载荷可选字段（本批对 events.ts 的可选扩展，已声明）；缺席时无法
        // 归属到身份，跳过 per-identity 记账（台账纪律：宁缺不错，不造合成身份桶）。
        if (p.identityKey === undefined)
            return;
        const e = this.touch(p.identityKey, p.identityMode ?? null);
        if (p.action === 'absorbed')
            e.absorbed429++;
        else
            e.passthrough429++;
    }
    onUsage(p) {
        const e = this.touch(p.identityKey, p.identityMode);
        e.usageRequests++;
        if (!p.usagePresent)
            e.usageAbsent++; // §5.11-3：不可识别计 absent，可告警不崩溃
        const u = p.usage;
        if (u === null)
            return;
        if (u.input !== null)
            e.tokens.input += u.input;
        if (u.output !== null)
            e.tokens.output += u.output;
        if (u.cacheRead !== null)
            e.tokens.cacheRead += u.cacheRead;
        if (u.cacheWrite !== null)
            e.tokens.cacheWrite += u.cacheWrite;
    }
    // ---- 内部 ----
    /**
     * 取条目（不存在则建；容量满先驱逐 lastSeen 最旧），并翻新 lastSeen。
     * modeHint：事件载荷带的档位（admission/usage 契约字段）；null（status429 无
     * 档位字段）时按键前缀推导，再兜底 rt 档（identityOf 的最退化档，§5.3）。
     */
    touch(key, modeHint) {
        const t = this.nowFn();
        let e = this.map.get(key);
        if (e === undefined) {
            if (this.map.size >= LEDGER_CAP)
                this.evictOldest();
            e = {
                key,
                mode: modeHint ?? modeOf(key) ?? 'rt',
                requests: 0,
                admitted: 0,
                queueTimeout: 0,
                admissionTimeout: 0,
                backpressure: 0,
                absorbed429: 0,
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
    /** 容量满驱逐：扫全表取 lastSeen 最小者（O(n)，仅在越界插入时触发）。 */
    evictOldest() {
        let oldestKey = null;
        let oldestSeen = Infinity;
        for (const [k, e] of this.map) {
            if (e.lastSeen < oldestSeen) {
                oldestSeen = e.lastSeen;
                oldestKey = k;
            }
        }
        if (oldestKey !== null)
            this.map.delete(oldestKey);
    }
    /** 台账条目 → 快照视图（深拷贝；queuedMs 零样本时整个缺席）。 */
    project(e, queuedProvider) {
        const queuedRaw = queuedProvider?.(e.key);
        const queued = typeof queuedRaw === 'number' && Number.isFinite(queuedRaw) && queuedRaw > 0
            ? Math.floor(queuedRaw)
            : 0;
        const view = {
            key: e.key,
            mode: e.mode,
            requests: e.requests,
            admitted: e.admitted,
            queueTimeout: e.queueTimeout,
            admissionTimeout: e.admissionTimeout,
            backpressure: e.backpressure,
            absorbed429: e.absorbed429,
            passthrough429: e.passthrough429,
            outcomes: { ...e.outcomes },
            inFlight: Math.max(0, e.inFlight),
            queued,
            tokens: { ...e.tokens },
            usageRequests: e.usageRequests,
            usageAbsent: e.usageAbsent,
        };
        if (e.queuedMsSamples > 0)
            view.queuedMs = { samples: e.queuedMsSamples, total: e.queuedMsTotal };
        return view;
    }
}
/** 档位推导：身份键前缀（ext:/hdr:/pfx:/rt:）→ 档位；无可识别前缀 → null。 */
function modeOf(key) {
    const i = key.indexOf(':');
    if (i <= 0)
        return null;
    const head = key.slice(0, i);
    if (head === 'ext' || head === 'hdr' || head === 'pfx' || head === 'rt')
        return head;
    return null;
}
