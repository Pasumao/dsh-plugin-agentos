/**
 * gateway/capacity-probe.ts — 容量探测（设计书 §29.4-13，boot-time probing）
 *
 * 设计条款：DESIGN.md §29.4-13（启动探测请求测 RTT/首 token 延迟反推初始 sem；
 * E3-b 冷启动超标则上调优先级）、§5.5（AIMD 初始按经验填，探测值上线后替代——
 * 探测失败回退经验初值，故本函数绝不 throw）、§24（默认 off——boot 期外部
 * 副作用交运维显式开启；探测请求走被探测 upstream 自己的池与桶，与
 * big/little 分派无关）。
 *
 * 行为定版（架构师拍板契约）：
 *  - 默认只发 GET {baseUrl}{path}（默认 /models）测 RTT——boot 期外部副作用
 *    保守，不发 chat 请求；
 *  - 仅当 model 与 apiKey 同时在场才追加最小 chat 探测测 TTFT（POST，
 *    max_tokens=1；TTFT 以响应头到达时刻近似——max_tokens=1 体积极小）；
 *  - requests 次探测，间隔 intervalMs；单次超时 AbortController；
 *  - 绝不 throw：全失败返回 { ok:false, error }（调用方回退经验初值）；
 *  - suggestedSem = RTT P50 经验映射的纯函数（映射表见 semForRttP50 注释，
 *    可经 opts.semMap 整体覆盖）。
 *
 * 零依赖：默认传输用 node:http/https 手写最小 GET/POST（不引 undici 等包）；
 * fetchImpl 可注入（测试/自定义传输）。
 */
import http from 'node:http'
import https from 'node:https'
import { performance } from 'node:perf_hooks'

/** 探测结果（suggestedSem 供 §5.5 初始 sem；探测失败时调用方回退经验初值）。 */
export interface ProbeResult {
  /** 至少一次探测成功（RTT 或 TTFT 任一）。 */
  ok: boolean
  /** 成功 GET 往返耗时样本 ms（失败样本不掺入——P50 只反映成功路径）。 */
  rttMs: number[]
  /** TTFT 样本 ms；未启用 chat 探测（model/apiKey 缺一）时为 null；
   *  启用但全失败时为空数组。 */
  ttftMs: number[] | null
  /** RTT P50 经验映射的建议初始 sem；无成功 RTT 样本时为 null。 */
  suggestedSem: number | null
  /** ok=false 时的失败摘要（截前 4 条，供日志/doctor 直读）。 */
  error?: string
}

/** 注入式传输的最小响应面（探测只关心状态码与到达时刻）。 */
export interface ProbeFetchResponse {
  ok: boolean
  status: number
}

/** 注入式传输：签名对齐 fetch 的可用子集（method/headers/body/signal）。 */
export type ProbeFetchImpl = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<ProbeFetchResponse>

export interface ProbeCapacityOptions {
  /** 上游 base URL（如 https://api.deepseek.com——尾部斜杠归一）。 */
  baseUrl: string
  /** RTT 探测路径（默认 '/models'）。 */
  path?: string
  /** chat 探测路径（默认 '/chat/completions'；仅 model+apiKey 在场时使用）。 */
  chatPath?: string
  /** Bearer key（有则随 GET/POST 携带 Authorization；与 model 同时在场才开 TTFT 探测）。 */
  apiKey?: string
  /** 探测模型名（与 apiKey 同时在场才开 TTFT 探测）。 */
  model?: string
  /** 探测次数（默认 2；钳制 1–16，防误配打爆上游）。 */
  requests?: number
  /** 单次超时 ms（默认 5000，AbortController 硬切）。 */
  timeoutMs?: number
  /** 两次探测间隔 ms（默认 200；0 = 不间隔）。 */
  intervalMs?: number
  /** 传输注入（默认 node:http/https 手写最小实现）。 */
  fetchImpl?: ProbeFetchImpl
  /** RTT P50 → sem 映射整体覆盖（默认 semForRttP50）。 */
  semMap?: (rttP50Ms: number) => number
}

/**
 * RTT P50 → 建议初始 sem 的经验映射表（§29.4-13 反推规则，E15 影子期校准）：
 *   P50 < 150ms → 8（本机/近机房快通道）
 *   P50 < 400ms → 6
 *   P50 < 1000ms → 4
 *   P50 < 2500ms → 2
 *   否则        → 1（远端慢通道，保守起步）
 * 纯函数、无状态；边界为左闭右开（恰等于阈值落下一档）。
 */
export function semForRttP50(rttP50Ms: number): number {
  if (rttP50Ms < 150) return 8
  if (rttP50Ms < 400) return 6
  if (rttP50Ms < 1000) return 4
  if (rttP50Ms < 2500) return 2
  return 1
}

/**
 * 容量探测主入口（§29.4-13）。绝不 throw——网络/协议层一切失败都折算进
 * error 摘要；调用方（boot 接线）对 ok=false 回退经验初值。
 */
export async function probeCapacity(opts: ProbeCapacityOptions): Promise<ProbeResult> {
  const base = (opts.baseUrl || '').replace(/\/+$/, '')
  const path = opts.path ?? '/models'
  const chatPath = opts.chatPath ?? '/chat/completions'
  const requests = clampInt(opts.requests, 1, 16, 2)
  const timeoutMs = positiveOr(opts.timeoutMs, 5000)
  const intervalMs = nonNegativeOr(opts.intervalMs, 200)
  const doFetch = opts.fetchImpl ?? defaultFetch
  const chatProbe = typeof opts.model === 'string' && opts.model !== ''
    && typeof opts.apiKey === 'string' && opts.apiKey !== ''

  const rttMs: number[] = []
  const ttftMs: number[] | null = chatProbe ? [] : null
  const errors: string[] = []

  for (let i = 0; i < requests; i++) {
    if (i > 0 && intervalMs > 0) await sleep(intervalMs)
    // —— GET RTT 探测（默认面，boot 期外部副作用保守）——
    const headers: Record<string, string> = {}
    if (opts.apiKey) headers['authorization'] = `Bearer ${opts.apiKey}`
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    const t0 = performance.now()
    try {
      const res = await doFetch(base + path, { method: 'GET', headers, signal: ctrl.signal })
      if (res.ok) rttMs.push(performance.now() - t0)
      else pushError(errors, `GET ${path} -> HTTP ${res.status}`)
    } catch (e: unknown) {
      pushError(errors, `GET ${path} failed: ${errMsg(e)}`)
    } finally {
      clearTimeout(timer) // 定时器回收：不让悬挂 timer 拖住测试进程退出
    }
    // —— 最小 chat 探测测 TTFT（仅 model+apiKey 同时在场）——
    if (ttftMs) {
      const body = JSON.stringify({ model: opts.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 })
      const ctrl2 = new AbortController()
      const timer2 = setTimeout(() => ctrl2.abort(), timeoutMs)
      const t1 = performance.now()
      try {
        const res = await doFetch(base + chatPath, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'authorization': `Bearer ${opts.apiKey ?? ''}`,
          },
          body,
          signal: ctrl2.signal,
        })
        if (res.ok) ttftMs.push(performance.now() - t1)
        else pushError(errors, `POST ${chatPath} -> HTTP ${res.status}`)
      } catch (e: unknown) {
        pushError(errors, `POST ${chatPath} failed: ${errMsg(e)}`)
      } finally {
        clearTimeout(timer2)
      }
    }
  }

  const ok = rttMs.length > 0 || (ttftMs !== null && ttftMs.length > 0)
  if (!ok) {
    return {
      ok: false,
      rttMs,
      ttftMs,
      suggestedSem: null,
      error: errors.length > 0 ? errors.slice(0, 4).join('; ') : 'all probes failed',
    }
  }
  const suggestedSem = rttMs.length > 0
    ? (opts.semMap ? opts.semMap(p50(rttMs)) : semForRttP50(p50(rttMs)))
    : null
  return { ok: true, rttMs, ttftMs, suggestedSem }
}

// ---------- 内部 ----------

/**
 * 默认传输：node:http/https 手写最小 GET/POST（零依赖）。
 * 响应头到达即 resolve（body 丢弃——探测只要状态与到达时刻，TTFT 以此近似）。
 */
function defaultFetch(url: string, init: {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  signal: AbortSignal
}): Promise<ProbeFetchResponse> {
  return new Promise<ProbeFetchResponse>((resolve, reject) => {
    let u: URL
    try {
      u = new URL(url)
    } catch {
      reject(new Error(`invalid probe url: ${url}`))
      return
    }
    const mod = u.protocol === 'https:' ? https : http
    let settled = false
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }
    const req = mod.request(u, { method: init.method, headers: init.headers }, (res) => {
      const status = res.statusCode ?? 0
      res.resume() // 丢弃 body（连接复用友好；探测不读内容）
      done(() => resolve({ ok: status >= 200 && status < 300, status }))
    })
    req.on('error', (e: Error) => done(() => reject(e)))
    const onAbort = (): void => {
      req.destroy(new Error('probe aborted (timeout)'))
    }
    if (init.signal.aborted) onAbort()
    else init.signal.addEventListener('abort', onAbort, { once: true })
    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

function pushError(errors: string[], msg: string): void {
  if (errors.length < 16) errors.push(msg) // 摘要截尾：error 字段只取前 4 条
}

/** 下 P50（中位数取低半——样本数为偶数时取中间偏小者；确定性优先）。 */
function p50(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms))
}

function clampInt(v: number | undefined, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback
  return Math.min(max, Math.max(min, n))
}

function positiveOr(v: number | undefined, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  return fallback
}

function nonNegativeOr(v: number | undefined, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
  return fallback
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}
