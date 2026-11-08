/**
 * mix/scheduler.ts — 混合通道轻调度器（v0.20.0）。
 *
 * 有意不做成第二个 LlmScheduler（三队列/DRR/AIMD 是 HTTP 网关核的事）：混合通道
 * 的执行走进程内委托 ctx.llm.stream，本调度器只承担四件事——
 *   1. per-upstream 并发信号量（acquire/release；面板可热改 limit）；
 *   2. 会话绑定表（选特定模型 ⇒ session 绑上游；后续 auto 请求优先走绑定，
 *      TTL 6h + LRU 512，绑定上游禁用即失效回退 auto）；
 *   3. auto 选源（启用上游中「余量比 busy/limit 最小」者；平手轮转防黏死）；
 *   4. per-upstream 运行统计（面板「上游」页展示；进程生命周期，不持久化）。
 */
import type { MixUpstreamStats } from './types.js'

const BIND_TTL_MS = 6 * 60 * 60 * 1000
const BIND_MAX = 512

interface Slot {
  limit: number;
  busy: number;
  /** FIFO 等位项（acquire 挂起者；reject 供 dropProvider flush 等位者用）。 */
  waiters: Array<{ resolve: () => void; reject: (e: unknown) => void }>;
}

function emptyStats(): MixUpstreamStats {
  return { busy: 0, requests: 0, ok: 0, errors: 0, aborted: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, lastUsedAt: 0 }
}

export class MixScheduler {
  private readonly slots = new Map<string, Slot>();
  private readonly bindings = new Map<string, { provider: string; at: number }>();
  private readonly counters = new Map<string, MixUpstreamStats>();

  /** 面板热改并发（limit 收紧不影响在途，只影响后续放行）。 */
  setLimit(provider: string, limit: number): void {
    const slot = this.slots.get(provider) ?? { limit, busy: 0, waiters: [] }
    slot.limit = Math.max(1, Math.floor(limit))
    this.slots.set(provider, slot)
    // 仅在「上限被抬高且有空位」时唤醒等位者，且 busy 同步 +1（抬高容量无
    // release 对价，名额凭空多出须记账）。不能借 pump 唤醒——pump 是 release
    // 语义，无等位者时会 busy-1，setLimit 借道它每次泄漏一个名额，并发上限
    // 静默放大（0.20.1 总校验 P1-1：limit=2 实证跑出 4 在途）。
    while (slot.busy < slot.limit && slot.waiters.length > 0) {
      const next = slot.waiters.shift()
      if (next === undefined) break
      slot.busy += 1
      next.resolve()
    }
  }

  /** 获得执行名额（排队等待信号量）。 */
  acquire(provider: string): Promise<void> {
    const slot = this.slots.get(provider) ?? { limit: 1, busy: 0, waiters: [] }
    this.slots.set(provider, slot)
    if (slot.busy < slot.limit) {
      slot.busy += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => { slot.waiters.push({ resolve, reject }) })
  }

  /** 归还名额并唤醒下一位（无论成败都必须调用——用 try/finally 保证）。 */
  release(provider: string): void {
    const slot = this.slots.get(provider)
    if (slot === undefined) return
    this.pump(provider)
  }

  /** 名额流转：优先转给队首等位者，否则归还池子。 */
  private pump(provider: string): void {
    const slot = this.slots.get(provider)
    if (slot === undefined) return
    const next = slot.waiters.shift()
    if (next !== undefined) {
      next.resolve() // 名额直接移交（busy 不减——release 的退出对价即 waiter 的入场）
      return
    }
    if (slot.busy > 0) slot.busy -= 1
  }

  /** 显式选择（右下角选具体模型）→ 记会话绑定。 */
  bind(sessionId: string | undefined, provider: string): void {
    if (sessionId === undefined || sessionId === '') return
    if (this.bindings.has(sessionId)) this.bindings.delete(sessionId)
    this.bindings.set(sessionId, { provider, at: Date.now() })
    while (this.bindings.size > BIND_MAX) {
      const oldest = this.bindings.keys().next()
      if (oldest.done === true) break
      this.bindings.delete(oldest.value)
    }
  }

  /** auto 请求的绑定解析（过期/绑定上游已禁用 → null 回退 auto 选源）。 */
  resolveBinding(sessionId: string | undefined, enabledProviders: ReadonlySet<string>): string | null {
    if (sessionId === undefined || sessionId === '') return null
    const hit = this.bindings.get(sessionId)
    if (hit === undefined) return null
    if (Date.now() - hit.at > BIND_TTL_MS) {
      this.bindings.delete(sessionId)
      return null
    }
    if (!enabledProviders.has(hit.provider)) return null
    // LRU 刷新（get+delete+set）
    this.bindings.delete(sessionId)
    this.bindings.set(sessionId, hit)
    return hit.provider
  }

  /**
   * 绑定表失效清理（上游被删时调用）。
   * 删 slot 前必须 flush 等位者：resolver 挂在被删的 slot 数组里，直接 delete
   * 会让排队中的 acquire promise 永不 settle（adapter 的 aborted 复查永远执行
   * 不到，会话 turn 挂死——0.20.1 总校验 P1-2 实证）。此处以拒绝 flush：错误沿
   * `await acquire` 抛出，llm.stream 折叠成 finish error，调用方看到上游已消失。
   */
  dropProvider(provider: string): void {
    const slot = this.slots.get(provider)
    this.slots.delete(provider)
    this.counters.delete(provider)
    if (slot !== undefined) {
      for (const w of slot.waiters) {
        w.reject(new Error(`混合上游 "${provider}" 已被移除，排队中的请求中止（MIX_NO_UPSTREAM）`))
      }
      slot.waiters = []
    }
    for (const [session, hit] of [...this.bindings]) {
      if (hit.provider === provider) this.bindings.delete(session)
    }
  }

  /**
   * auto 选源：启用上游中「余量比 busy/limit」最小者；平手（差 < 1e-9）用
   * reservoir sampling（1/ties 概率换当前者）等概率打散，避免排序稳定导致
   * 永远命中第一个。全部上游都比必有剩余更满时，仍返回余量最小者（调用方
   * acquire 排队即可）。
   */
  pickAuto(enabled: readonly string[]): string | null {
    if (enabled.length === 0) return null
    let best: string | null = null
    let bestRatio = Number.POSITIVE_INFINITY
    let ties = 0
    for (const p of enabled) {
      const slot = this.slots.get(p)
      const ratio = slot === undefined ? 0 : slot.limit > 0 ? slot.busy / slot.limit : 1
      if (ratio < bestRatio - 1e-9) {
        best = p
        bestRatio = ratio
        ties = 1
      } else if (Math.abs(ratio - bestRatio) <= 1e-9) {
        ties += 1
        // 平手：以 1/ties 概率换成当前者（等价等概率轮转，且 O(1)）
        if (Math.random() < 1 / ties) best = p
      }
    }
    return best
  }

  private counter(provider: string): MixUpstreamStats {
    let c = this.counters.get(provider)
    if (c === undefined) {
      c = emptyStats()
      this.counters.set(provider, c)
    }
    return c
  }

  /** 请求开始（选中即记；lastUsedAt 供面板排活跃；busy 由信号量槽位单源维护）。 */
  markStart(provider: string): void {
    const c = this.counter(provider)
    c.requests += 1
    c.lastUsedAt = Date.now()
  }

  /** P3-19：aborted 独立计（不计 ok 不计 errors）；cache 字段照 TokenUsage 三字段口径。 */
  markDone(provider: string, ok: boolean, aborted: boolean, inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0): void {
    // 在途期间上游被 dropProvider 清退：记账跳过，不复活幽灵条目（counter 若
    // 在此重建，清退上游的统计会残留在 snapshot 里直到进程结束）。
    if (!this.slots.has(provider)) return
    const c = this.counter(provider)
    if (aborted) c.aborted += 1
    else if (ok) c.ok += 1
    else c.errors += 1
    c.inputTokens += inputTokens
    c.outputTokens += outputTokens
    c.cacheReadTokens += cacheReadTokens
    c.cacheWriteTokens += cacheWriteTokens
  }

  /** 统计快照（busy 从信号量槽位取——名额占用的单一事实源）。 */
  snapshot(): Record<string, MixUpstreamStats> {
    const out: Record<string, MixUpstreamStats> = {}
    for (const [p, c] of this.counters) {
      out[p] = { ...c, busy: this.slots.get(p)?.busy ?? 0 }
    }
    for (const [p, slot] of this.slots) {
      if (out[p] === undefined) {
        out[p] = { ...emptyStats(), busy: slot.busy }
      }
    }
    return out
  }

  /** 该上游的在绑会话数（面板「上游」页；P3-15：过期绑定不入数并顺手清除——
   *  TTL 过期条目要等 resolveBinding 触碰才删，此前 boundCount 恒计入虚高）。 */
  boundCount(provider: string): number {
    const now = Date.now()
    let n = 0
    for (const [session, hit] of this.bindings) {
      if (now - hit.at > BIND_TTL_MS) {
        this.bindings.delete(session)
        continue
      }
      if (hit.provider === provider) n += 1
    }
    return n
  }
}
