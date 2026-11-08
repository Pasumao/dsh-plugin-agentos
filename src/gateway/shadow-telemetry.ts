/**
 * gateway/shadow-telemetry.ts — A2 影子模式遥测（telemetry-notes §9）
 *
 * 设计条款：telemetry-notes §9（依据 DESIGN §29.1-A2：shadow = sem=∞ 纯代理 +
 * 全遥测；§27-E15：真实并发轨迹 → 回写 §14 默认配置）。**输入为既有 admission
 * 事件流，零新增 emit、零调度逻辑改动**（gateway/core.ts 挂载 ≤10 行，集中一处）。
 *
 * 采集面四项（§9.1，E15 用途见各字段注释）：
 *  ① fan-out 分布：同 identityKey 5s 滑动窗到达数直方，桶 1 / 2-4 / 5-9 / 10+；
 *     窗口过期惰性关闭分桶（静默期后读数即全量），开窗 ≤1024 防桶爆炸；
 *  ② 前缀类塌缩率（F7 实测）：滚动 256 请求窗内 pfx: 档 identityKey 去重数 /
 *     总请求数（趋 0 = 高度塌缩）；
 *  ③ 并发轨迹：**不采样而是事件流重建**——记录 admitted(+1)/left(−1) 事件点，
 *     profile() 时按 1s 栅格重放出在途曲线，环形 300 点 ≈ 5 分钟；
 *  ④ loop tax：**只引用不重造**——loopLagSource 直通 SelfHealth 的 loopLagMs
 *     （§29.3-C9）。
 *
 * 口径（§9.1 尾注）：到达口径 = admission 的 queued / backpressure（被背压
 * 拒绝的需求也算 fan-out 分母）；在途口径 = admitted / left（每 dispatched
 * 请求恰一次，计数恒平衡）。
 *
 * 纪律：**绝不 setInterval**（时间轴全部由事件时刻 + 注入时钟在 profile() 读时
 * 重建，测试确定性）；enforce 双保险——shadow:false 的实例 attach 不订阅、
 * profile 恒返回全空剖面（零采集零开销）。
 */
import type { GatewayEvents, AdmissionEventPayload, IdentityMode } from './events.js'

/** fan-out 直方（§9.1-①；键 = 桶名，值为当前活跃窗内落该桶的 identityKey 数）。 */
export interface FanoutHistogram {
  '1': number
  '2-4': number
  '5-9': number
  '10+': number
}

/** 影子剖面（纯数据快照，JSON 可序列化；E15 报告直用）。 */
export interface ShadowProfile {
  shadow: boolean
  /** §9.1-① fan-out 分布 → §14 baseConcurrency / burst 经验值。 */
  fanout: {
    /** 滑动窗长 ms（5000）。 */
    windowMs: number
    /** 当前活跃（未过期）分桶窗数（≤1024，防爆上限）。 */
    activeWindows: number
    histogram: FanoutHistogram
  }
  /** §9.1-② 前缀类塌缩率 → M3 定版前 F7 的连续观测。 */
  prefixCollapse: {
    /** 滚动窗容量（256 请求）。 */
    windowSize: number
    /** 当前窗内请求总数。 */
    samples: number
    /** 窗内 pfx 档 identityKey 去重数。 */
    distinctPfxKeys: number
    /** 去重数 / 总请求数（0–1；趋 0 = 高度塌缩；空窗为 0）。 */
    collapseRate: number
  }
  /** §9.1-③ 并发轨迹（事件流重放）→ C 经验值、sem 上限拍板。 */
  trajectory: {
    /** 栅格步长 ms（1000）。 */
    intervalMs: number
    /** 覆盖跨度 ms（300 点 ≈ 5 分钟）。 */
    spanMs: number
    /** 在途曲线（旧 → 新，最多 300 点；第 i 点 = 第 i 秒栅格末的在途数）。 */
    values: number[]
    /** 读时全局在途（admitted−left 推导 ≡ scheduler.inFlight）。 */
    inFlightNow: number
  }
  /** §9.1-④ loop tax（ms）——loopLagSource 直通，只引用不重造（§29.3-C9）。 */
  loopTaxMs: number | null
  /** 快照时刻（注入时钟口径）。 */
  collectedAt: number
}

export interface ShadowTelemetryOptions {
  /** 影子开关（false = enforce 双保险：不订阅、不采集、剖面恒空）。 */
  shadow: boolean
  /** loopLag 直通源（§29.3-C9 SelfHealth 的 loopLagMs；缺省剖面记 null）。 */
  loopLagSource?: () => number | null
  /** 时钟注入（默认 Date.now；测试用假时钟保证窗口/栅格语义可控）。 */
  clock?: () => number
}

/** fan-out 滑动窗长 ms（§9.1-①）。 */
const FANOUT_WINDOW_MS = 5000
/** 开窗上限（§9.1-①「开窗 ≤1024 防桶爆炸」；超限甩最旧窗）。 */
const FANOUT_MAX_WINDOWS = 1024
/** 单窗时间戳上限（突发刷单键时的内存护栏；桶判定只需量级）。 */
const FANOUT_MAX_ARRIVALS = 1024
/** 塌缩率滚动窗容量（§9.1-②）。 */
const COLLAPSE_WINDOW = 256
/** 轨迹点数 / 栅格步长（§9.1-③：300 点 ≈ 5 分钟）。 */
const TRAJ_POINTS = 300
const TRAJ_INTERVAL_MS = 1000
/** 轨迹事件环容量（5 分钟内事件超此数时重放退化近似——base 钳 0）。 */
const TRAJ_RING_CAP = 8192

/** 轨迹增量点（t = 事件时刻_ms，d = admitted +1 / left −1）。 */
interface DeltaPoint { t: number; d: number }

/** 定容事件环（满则甩最旧；items() 按时间升序快照）。 */
class DeltaRing {
  private readonly buf: Array<DeltaPoint | undefined>
  private head = 0
  private count = 0

  constructor(private readonly cap: number) {
    this.buf = new Array<DeltaPoint | undefined>(cap)
  }

  push(t: number, d: number): void {
    this.buf[(this.head + this.count) % this.cap] = { t, d }
    if (this.count < this.cap) this.count++
    else this.head = (this.head + 1) % this.cap
  }

  items(): DeltaPoint[] {
    const out: DeltaPoint[] = []
    for (let i = 0; i < this.count; i++) {
      const p = this.buf[(this.head + i) % this.cap]
      if (p) out.push(p)
    }
    return out
  }
}

/**
 * ShadowTelemetry — 影子遥测采集器（telemetry-notes §9 字面规格）。
 *
 * 用法：`mode === 'shadow'` 时 `new ShadowTelemetry({ shadow: true,
 * loopLagSource: () => health.snapshot().loopLagMs }).attach(scheduler.events)`；
 * enforce 态恒不构造（gateway/core.ts 侧）；本类再做 shadow:false 双保险。
 */
export class ShadowTelemetry {
  private readonly shadow: boolean;
  private readonly loopLagSource: (() => number | null) | undefined;
  private readonly nowFn: () => number;

  /** ① fan-out 分桶窗：identityKey → 窗内到达时刻表（Map 序 = LRU 序）。 */
  private readonly fanout = new Map<string, number[]>();
  /** ② 塌缩率滚动窗：到达记录（key + 档位），容量 256。 */
  private readonly collapse: Array<{ key: string; mode: IdentityMode }> = [];
  /** ③ 轨迹增量环 + 在途计数（admitted/left 事件流重建，不采样）。 */
  private readonly ring = new DeltaRing(TRAJ_RING_CAP);
  private inFlight = 0;
  private detach: (() => void) | null = null

  constructor(opts: ShadowTelemetryOptions) {
    this.shadow = opts.shadow === true
    this.loopLagSource = opts.loopLagSource
    this.nowFn = opts.clock ?? Date.now
  }

  /** 挂上网关事件流（只消费 admission，零新增 emit；幂等——重复挂载先解旧）。 */
  attach(events: GatewayEvents): void {
    this.detach?.()
    this.detach = null
    if (!this.shadow) return // enforce 双保险：不订阅 = 零采集零开销
    const onAdmission = (p: AdmissionEventPayload): void => { this.onAdmission(p) }
    const off = events.on('admission', onAdmission)
    this.detach = off
  }

  /** 解挂（随网关 dispose；不重置已采状态——剖面在 dispose 后仍可读）。 */
  dispose(): void {
    this.detach?.()
    this.detach = null
  }

  /**
   * 纯数据快照（JSON 可序列化、深拷贝、读时惰性关窗）。
   * shadow:false 恒返回全空剖面（enforce 双保险）。
   */
  profile(): ShadowProfile {
    const now = this.nowFn()
    if (!this.shadow) return emptyProfile(now)
    return {
      shadow: true,
      fanout: this.fanoutProfile(now),
      prefixCollapse: this.collapseProfile(),
      trajectory: this.trajectoryProfile(now),
      loopTaxMs: this.loopLagSource ? this.loopLagSource() : null,
      collectedAt: now,
    }
  }

  // ---------- 内部：事件入口 ----------

  private onAdmission(p: AdmissionEventPayload): void {
    const now = this.nowFn()
    if (p.action === 'queued' || p.action === 'backpressure') {
      // 到达口径（§9.1）：被背压拒绝的需求也算 fan-out / 塌缩率分母。
      this.recordFanout(p.identityKey, now)
      this.collapse.push({ key: p.identityKey, mode: p.identityMode })
      if (this.collapse.length > COLLAPSE_WINDOW) this.collapse.shift()
    } else if (p.action === 'admitted') {
      this.inFlight += 1
      this.ring.push(now, 1)
    } else if (p.action === 'left') {
      this.inFlight = Math.max(0, this.inFlight - 1) // 计数恒平衡（§9.1）；防御性钳 0
      this.ring.push(now, -1)
    }
    // 'timeout'：排队超时未入在途，不触碰任何口径。
  }

  // ---------- 内部：① fan-out ----------

  private recordFanout(key: string, now: number): void {
    let window_ = this.fanout.get(key)
    if (window_) {
      this.fanout.delete(key) // 刷新 LRU 序（Map 尾 = 最近活跃）
    } else if (this.fanout.size >= FANOUT_MAX_WINDOWS) {
      const oldest = this.fanout.keys().next().value
      if (oldest !== undefined) this.fanout.delete(oldest)
      window_ = undefined
    }
    if (!window_) window_ = []
    this.fanout.set(key, window_)
    window_.push(now)
    if (window_.length > FANOUT_MAX_ARRIVALS) window_.shift()
    this.sweepFanout(now)
  }

  /** 惰性关窗：窗内过期时间戳剔除，空窗删除（静默期后读数即全量）。 */
  private sweepFanout(now: number): void {
    for (const [key, stamps] of this.fanout) {
      while (stamps.length > 0 && (stamps[0] ?? now) <= now - FANOUT_WINDOW_MS) stamps.shift()
      if (stamps.length === 0) this.fanout.delete(key)
    }
  }

  private fanoutProfile(now: number): ShadowProfile['fanout'] {
    this.sweepFanout(now)
    const histogram: FanoutHistogram = { '1': 0, '2-4': 0, '5-9': 0, '10+': 0 }
    for (const stamps of this.fanout.values()) {
      const n = stamps.length
      if (n <= 1) histogram['1']++
      else if (n <= 4) histogram['2-4']++
      else if (n <= 9) histogram['5-9']++
      else histogram['10+']++
    }
    return { windowMs: FANOUT_WINDOW_MS, activeWindows: this.fanout.size, histogram }
  }

  // ---------- 内部：② 塌缩率 ----------

  private collapseProfile(): ShadowProfile['prefixCollapse'] {
    const pfx = new Set<string>()
    for (const r of this.collapse) {
      if (r.mode === 'pfx') pfx.add(r.key)
    }
    const samples = this.collapse.length
    return {
      windowSize: COLLAPSE_WINDOW,
      samples,
      distinctPfxKeys: pfx.size,
      collapseRate: samples === 0 ? 0 : pfx.size / samples,
    }
  }

  // ---------- 内部：③ 并发轨迹（事件流重放，不采样） ----------

  private trajectoryProfile(now: number): ShadowProfile['trajectory'] {
    const interval = TRAJ_INTERVAL_MS
    const horizonStart = now - (TRAJ_POINTS - 1) * interval
    // 取视野内增量（环内乱序防御：升序排序后重放）。
    const items = this.ring.items().filter((p) => p.t >= horizonStart && p.t <= now)
    items.sort((a, b) => a.t - b.t)
    let sum = 0
    for (const p of items) sum += p.d
    // 视野起点基线 = 当前在途 − 视野内净增量（环未溢出时严格精确）；
    // 溢出（5 分钟内事件 > 环容量）时 base 可能失真——钳 0 退化近似。
    let base = this.inFlight - sum
    if (base < 0) base = 0
    const values = new Array<number>(TRAJ_POINTS)
    let cur = base
    let li = 0
    for (let i = 0; i < TRAJ_POINTS; i++) {
      const gridT = horizonStart + i * interval
      while (li < items.length) {
        const p = items[li]
        if (!p || p.t > gridT) break
        cur += p.d
        li++
      }
      values[i] = cur
    }
    return { intervalMs: interval, spanMs: TRAJ_POINTS * interval, values, inFlightNow: this.inFlight }
  }
}

/** 全空剖面（shadow:false 的 enforce 双保险返回值）。 */
function emptyProfile(now: number): ShadowProfile {
  return {
    shadow: false,
    fanout: { windowMs: FANOUT_WINDOW_MS, activeWindows: 0, histogram: { '1': 0, '2-4': 0, '5-9': 0, '10+': 0 } },
    prefixCollapse: { windowSize: COLLAPSE_WINDOW, samples: 0, distinctPfxKeys: 0, collapseRate: 0 },
    trajectory: { intervalMs: TRAJ_INTERVAL_MS, spanMs: TRAJ_POINTS * TRAJ_INTERVAL_MS, values: [], inFlightNow: 0 },
    loopTaxMs: null,
    collectedAt: now,
  }
}
