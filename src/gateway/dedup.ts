/**
 * gateway/dedup.ts — 请求指纹去重窗口（设计书 §29.4-14）
 *
 * 设计条款：DESIGN.md §29.4-14（请求指纹去重窗口：2s 内字节级相同请求合并转发，
 * 首版仅非流式——流式 fan-out 双投递复杂度与收益不成比例）、§16-5 红线
 * （禁止网关层语义缓存/响应复用——本模块只合并在途、不缓存结果，settle/fail
 * 后指纹即清，后续同指纹是新请求）、telemetry-notes §2.2（dedup 事件载荷
 * fingerprint/merged，类型先于生产者定版，本文件即首个生产者）。
 *
 * 纪律（架构师拍板契约）：
 *  - stream=true 恒放行为 leader，不入窗、不可被合并（首版仅非流式参与）；
 *  - 只合并在途：leader 在途期间同指纹到达 → follower，等 leader 结果；
 *    settle/fail 即从表中清除——绝不缓存结果（§16-5 红线）；
 *  - follower 绝不悬挂：leader 被清理（settle 之外的窗口过期 / maxTracked
 *    驱逐）而无 settle → 其 follower 的 promise 以 DEDUP_LEADER_GONE 拒绝；
 *  - follower 永不计入指纹占用（同指纹来 100 个 follower，表里仍只有 1 条）；
 *  - 追踪表有界 ≤ maxTracked，超限甩最旧（Map 插入序）；
 *  - 窗口过期惰性清理：不设 setInterval/timer，admit（读+写）时清扫。
 *
 * 零依赖：只 import 本包类型（编译期 only）；风格对齐 src/circuit.ts
 * （时钟注入 + 惰性清扫，不建定时器）。
 */
import type { GatewayEvents } from './events.js'

/** 错误码标记：follower 的 leader 无 settle 消失（窗口过期 / 驱逐）时的拒绝原因。 */
export const DEDUP_LEADER_GONE = 'DEDUP_LEADER_GONE'

/** DEDUP_LEADER_GONE 专用错误（code 字段供结构化判别，message 供审计直读）。 */
export class DedupLeaderGoneError extends Error {
  readonly code: typeof DEDUP_LEADER_GONE = DEDUP_LEADER_GONE
  constructor(fingerprint: string) {
    super(`${DEDUP_LEADER_GONE}: leader for fingerprint ${fingerprint} left the window without settling`)
    this.name = 'DedupLeaderGoneError'
  }
}

/**
 * admit() 结果（可辨识联合，判别键 leader）：
 *  - leader 分支：放行为 leader。settle(result?) / fail(err?) 结算在途指纹——
 *    调用方（网关转发路径）在原语终态时恰好调用其一；重复调用是 no-op。
 *  - follower 分支：合并进在途 leader，result 即 leader 的结果 promise
 *    （settle 值透传 / fail 原样拒绝 / leader 消失 → DEDUP_LEADER_GONE）。
 */
export type AdmitOutcome =
  | {
      leader: true
      /** 结算成功结果并清除指纹（不缓存——后续同指纹是新请求）。 */
      settle: (result?: unknown) => void
      /** 结算失败并清除指纹（err 缺省时以通用 Error 拒绝 follower）。 */
      fail: (err?: unknown) => void
    }
  | {
      leader: false
      /** leader 的结果（与 leader 自己拿到的是同一个值/错误）。 */
      result: Promise<unknown>
    }

export interface DedupWindowOptions {
  /** 去重窗长 ms（默认 2000 = §29.4-14 的 2s）。 */
  windowMs?: number
  /** 追踪表上限（默认 512；超限甩最旧，防指纹爆炸打穿内存）。 */
  maxTracked?: number
  /** 时钟注入（默认 Date.now；测试用假时钟保证窗口语义可控）。 */
  clock?: () => number
  /** 事件流（存在时，每次实际合并 emit 'dedup' 事件，telemetry-notes §2.2）。 */
  events?: GatewayEvents
}

/** 在途 leader 条目（follower 不落表——合并数挂在 leader 条目上）。 */
interface LeaderEntry {
  fingerprint: string
  /** 入窗时刻_ms（窗口过期惰性清理的龄期基准）。 */
  createdTs: number
  /** 已合并 follower 数（dedup 事件载荷的 merged，1 = 首个被合并者）。 */
  merged: number
  /** 已结算标记（settle/fail/清理三处互斥置位，防双重拒绝）。 */
  settled: boolean
  promise: Promise<unknown>
  resolveFn: (v: unknown) => void
  rejectFn: (e: unknown) => void
}

/**
 * DedupWindow — 2s 字节级去重窗口（§29.4-14 字面规格）。
 *
 * admit(fingerprint, stream) 是唯一入口：
 *  - stream=true → 恒 leader（不入窗，settle/fail 为安全 no-op——没有 follower
 *    可结算，首版仅非流式合并）；
 *  - 非流式：先惰性清扫过期项，再查表——命中在途 leader → follower（merged
 *    计数 +1 并 emit 'dedup'）；未命中 → 新 leader（登记 + 超限甩最旧）。
 */
export class DedupWindow {
  private readonly windowMs: number;
  private readonly maxTracked: number;
  private readonly nowFn: () => number;
  private readonly events: GatewayEvents | undefined;
  /** 在途 leader 表（Map 插入序 = 龄期序，超限甩最旧）。 */
  private readonly table = new Map<string, LeaderEntry>()

  constructor(opts: DedupWindowOptions = {}) {
    this.windowMs = positiveOr(opts.windowMs, 2000);
    this.maxTracked = positiveOr(opts.maxTracked, 512);
    this.nowFn = opts.clock ?? Date.now;
    this.events = opts.events;
  }

  /** 准入判定（见类注释）。返回可辨识联合 AdmitOutcome。 */
  admit(fingerprint: string, stream: boolean): AdmitOutcome {
    // 首版仅非流式（§29.4-14）：流式恒放行为 leader，不入窗、不可被合并。
    if (stream) {
      const noop = (): void => undefined
      return { leader: true, settle: noop, fail: noop }
    }
    const now = this.nowFn()
    this.sweepExpired(now)
    const entry = this.table.get(fingerprint)
    if (entry) {
      // follower：合并进在途 leader（不占表位——表里仍只有 leader 这一条）。
      entry.merged += 1
      this.events?.emit('dedup', { fingerprint, merged: entry.merged })
      return { leader: false, result: entry.promise }
    }
    return this.admitLeader(fingerprint, now)
  }

  /**
   * 当前在途指纹数（可观测面，测试/诊断用；读时清扫——过期项不计入）。
   * 本方法为契约外的只读附加面，不参与准入语义。
   */
  pending(): number {
    this.sweepExpired(this.nowFn())
    return this.table.size
  }

  // ---------- 内部 ----------

  /** 新 leader 登记（调用方保证指纹不在表中）。 */
  private admitLeader(fingerprint: string, now: number): AdmitOutcome {
    let resolveFn!: (v: unknown) => void
    let rejectFn!: (e: unknown) => void
    const promise = new Promise<unknown>((res, rej) => {
      resolveFn = res
      rejectFn = rej
    })
    // 防 unhandled rejection：leader 无 follower 时 settle/fail/清理也会结算
    // 这个 deferred——内部挂一个空 catch 兜住（follower await 的仍是原 promise，
    // 拒绝照常送达）。
    void promise.catch(() => {})
    const entry: LeaderEntry = {
      fingerprint,
      createdTs: now,
      merged: 0,
      settled: false,
      promise,
      resolveFn,
      rejectFn,
    }
    // 超限甩最旧（Map 插入序）：被驱逐 leader 视为「无 settle 消失」，
    // 其 follower 立即以 DEDUP_LEADER_GONE 拒绝——绝不悬挂。
    while (this.table.size >= this.maxTracked) {
      const oldest = this.table.keys().next().value
      if (oldest === undefined) break
      this.drop(oldest)
    }
    this.table.set(fingerprint, entry)
    return {
      leader: true,
      settle: (result?: unknown): void => {
        if (entry.settled) return
        entry.settled = true
        if (this.table.get(fingerprint) === entry) this.table.delete(fingerprint)
        resolveFn(result)
      },
      fail: (err?: unknown): void => {
        if (entry.settled) return
        entry.settled = true
        if (this.table.get(fingerprint) === entry) this.table.delete(fingerprint)
        rejectFn(err ?? new Error('dedup: leader failed without a reason'))
      },
    }
  }

  /** 清除指纹并让该 leader 的 follower 以 DEDUP_LEADER_GONE 拒绝。 */
  private drop(fingerprint: string): void {
    const entry = this.table.get(fingerprint)
    if (!entry || entry.settled) return
    entry.settled = true
    this.table.delete(fingerprint)
    entry.rejectFn(new DedupLeaderGoneError(fingerprint))
  }

  /** 窗口过期惰性清扫（龄期 ≥ windowMs 视为过期）。 */
  private sweepExpired(now: number): void {
    for (const [fp, entry] of this.table) {
      if (now - entry.createdTs >= this.windowMs) this.drop(fp)
    }
  }
}

/** 数值参数兜底：非有限/非正数退默认（构造期静默钳制，运行期不再判）。 */
function positiveOr(v: number | undefined, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  return fallback
}
