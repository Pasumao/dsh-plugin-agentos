/**
 * gateway.ts — HTTP 网关组装面：配置归一化、路由分发、单例保证、生命周期协调
 * （设计书 §5.4 优先级、§5.9 单例+TOCTOU、§5.10 直通、§12.4 fail-open、
 *   §12.3-7 admin 回环+Bearer、§13.2 优雅停机 drain、§14 配置全表）
 *
 * 请求生命周期：
 *   arrive → 路径寻址（/<alias>/...）→ 排队（scheduler.acquire，显式
 *   X-AgentOS-Priority 头 > upstream defaultPriority > normal）
 *   → 转发（proxy.forwardWithRetry，Gate1 重试保 slot）→ release
 *   429 不走 Gate1 重试通道：三态协调（§19/§5.12，v0.9.0）——预算内吸收重排队
 *   （≤retry.absorb429Max）、预算耗尽且重入队水位未满则 park（notBefore 冷却门
 *   排队消化）、队列将满则透传 + surfaced Retry-After = max(上游头, 熔断剩余冷却)。
 *   首次到达时间在循环外捕获：吸收/park/升级重入不重置 T1（从首次到达起算）。
 *
 * fail-open（§12.4 模式一）：调度子系统异常（非契约错误帧）时跳过排队直接
 * 转发——宁超发不卡死；响应带 `X-AgentOS-Mode: fail-open`；
 * SIM_FAULT=sched-error:1.0 环境变量为 E10 注入钩子。
 *
 * 零依赖：只 import node: 内置模块；scheduler/proxy/stats 以动态 import
 * 惰性加载（配置层可独立加载测试，内核未编译齐全时 normalizeConfig 仍可用）。
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  Absorb429Decision,
  AdmissionGate,
  ErrorCode,
  ErrorFrame,
  GatewayConfig,
  Priority,
  ReleaseMeta,
  StartedGateway,
  UpstreamConfig,
} from '../types.js'

// AG-32：VERSION 单一事实源 = package.json——scripts/gen-version.mjs 在 build 前
// 生成 src/version.gen.ts（gitignore，勿手改），此后发版改 package.json 即可，
// status/面板/CLI 横幅消费的常量不再可能漂移（此前停在 0.20.2 与 0.20.4 脱节）。
import { VERSION } from '../version.gen.js'
export { VERSION }
// 常量单一事实来源 = routes.ts（避免各模块自持副本漂移——0.2.1 前 routes.ts
// 的 PLUGIN_ID 曾停留旧插件名 'dsh-plugin-agentos'）。再导出维持 gateway 模块
// 对外面（shell index.ts / CLI / selfcheck·smoke 从 gateway.js 取）。
export { HEALTH_PATH, PLUGIN_ID } from '../upstream/routes.js'
import { HEALTH_PATH, PLUGIN_ID, SCHEDULED_PATH } from '../upstream/routes.js'
import { resolveRetryPolicy, resolveRpmPolicy } from '../upstream/upstream-policy.js'
import { resolvePoolPersistPaths } from '../upstream/pool-persist.js'
import { DEFAULT_RETRYABLE_CODES } from '../kernel/retry.js'

const HOST = '127.0.0.1' // 只绑回环（§12.3-7）
const MAX_BODY_BYTES = 16 * 1024 * 1024
const PRIORITIES: readonly string[] = ['high', 'normal', 'batch']
const AUDIT_TIMER_MS = 250

/** 契约错误码 → HTTP 状态（§5.12 错误语义映射，v1 精简表）。 */
// REQUEST_OVERSIZE（P3）：请求体超 MAX_BODY_BYTES 的专用码——此前挂 ADMISSION_TIMEOUT
// （503 + Retry-After 的准入超时契约行）污染准入超时对账口径（E11 格 2）。该码不在
// types.ts ErrorCode 11 码契约面（禁区面），故 FRAME_STATUS 键类型放宽为 string 直挂
// 413；ERROR_CONTRACT（errors.ts）不收录——它只经 frameOf 出帧，无 Retry-After 语义。
const FRAME_STATUS: Record<string, number> = {
  QUEUE_TIMEOUT: 503,
  ADMISSION_TIMEOUT: 503,
  BACKPRESSURE: 429,
  BUDGET_BLOCKED: 503,
  DRAIN: 503,
  UPSTREAM_FAILED: 502,
  GATE1_EXHAUSTED: 502,
  PRIMITIVE_BROKEN: 502,
  KILLED_OVERSIZE: 502,
  WATCHDOG: 504,
  GATEWAY_DISABLED: 503,
  REQUEST_OVERSIZE: 413,
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * upstream 上游路径解析：可选 rewrite 前缀替换（仅替换一次，其余原样透传）。
 * GLM 例：rewrite { from:'/v1', to:'/api/paas/v4' } ⇒
 * /v1/chat/completions → /api/paas/v4/chat/completions。
 */
function upstreamPathOf(upstream: UpstreamConfig, rest: string): string {
  const rw = upstream.rewrite
  if (rw !== undefined && (rest === rw.from || rest.startsWith(rw.from + '/'))) {
    return rw.to + rest.slice(rw.from.length)
  }
  return rest
}

function intOr(v: unknown, fallback: number, min = 1): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback
  return n < min ? Math.max(fallback, min) : n
}

/**
 * normalizeConfig 响亮忽略通道（v0.11 中批④）：形状/域非法的配置值逐键 stderr
 * 告警后忽略（回退全局缺省），绝不静默钳制、也绝不拒启——与「非法响亮忽略
 * 不拒启」口径（§14.1 机检清单）一致；拒启仅保留给跨键不变量机检。
 */
function warnConfig(msg: string): void {
  try { process.stderr.write(`agentos config: ${msg}\n`) } catch { /* 忽略 */ }
}

/** identityOf 键前缀 → 事件档位枚举（telemetry-notes §2.2；rt: 兜底）。 */
function identityModeOf(k: string): 'ext' | 'hdr' | 'pfx' | 'rt' {
  return k.startsWith('ext:') ? 'ext' : k.startsWith('hdr:') ? 'hdr' : k.startsWith('pfx:') ? 'pfx' : 'rt'
}

/** 中位数（PROBE 审计行用；空数组 null）。 */
function medianOf(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? (s[mid] ?? 0) : Math.round(((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2)
}

/**
 * normalizeConfig：§14 配置项全表的默认值与形状归一（插件壳把宿主传入的
 * config 浅合并到默认值上），并对总尝试 ≤6 不变量做机检（§5.12）：
 * 违规配置直接拒绝启动，绝不静默钳制（静默 = 验收口径漂移）。
 */
export function normalizeConfig(partial: unknown): GatewayConfig {
  const raw = isObj(partial) ? partial : {}
  const g = isObj(raw['gateway']) ? raw['gateway'] : {}
  const r = isObj(raw['retry']) ? raw['retry'] : {}
  const rt = isObj(raw['routing']) ? raw['routing'] : {}
  const ci = isObj(raw['circuit']) ? raw['circuit'] : {}
  const ai = isObj(raw['aimd']) ? raw['aimd'] : {}

  const upstreams: Record<string, UpstreamConfig> = {}
  if (isObj(raw['upstreams'])) {
    for (const [alias, u] of Object.entries(raw['upstreams'])) {
      if (!isObj(u)) continue
      const uc: UpstreamConfig = {
        baseUrl: typeof u['baseUrl'] === 'string' ? u['baseUrl'] : '',
        apiKeyEnv: typeof u['apiKeyEnv'] === 'string' ? u['apiKeyEnv'] : '',
      }
      // 内联 key（本地测试便捷形态，优先于 env；§14.2 首选仍是 apiKeyEnv）
      if (typeof u['apiKey'] === 'string' && u['apiKey'] !== '') uc.apiKey = u['apiKey']
      // §29.4-15 多 key 故障轮转：env 名数组（归一口径 keys = apiKeyEnvs ?? [apiKeyEnv]；
      // 形状非法/全空 → 不收，回退单 key 判定）
      if (Array.isArray(u['apiKeyEnvs'])) {
        const envs = (u['apiKeyEnvs'] as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '')
        if (envs.length > 0) uc.apiKeyEnvs = envs
      }
      // §14.1 per-upstream Gate1 覆盖（§5.13）：形状合法才收；域机检（§5.12/§5.13）
      // 在消费侧 resolveRetryPolicy——但启动期就消费（startGateway 构造期校验），
      // 越界配置照样拒启，不满足「绝不静默钳制」的相反面。
      const ovRaw = isObj(u['retry']) ? u['retry'] : undefined
      if (ovRaw !== undefined) {
        const ov: import('../types.js').UpstreamRetryOverride = {}
        const mr = ovRaw['maxRetries']
        if (typeof mr === 'number' && Number.isInteger(mr) && mr >= 0) ov.maxRetries = mr
        if (Array.isArray(ovRaw['retryableCodes'])) {
          const codes = (ovRaw['retryableCodes'] as unknown[]).filter(
            (x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 400 && x < 600,
          )
          ov.retryableCodes = codes
        }
        if (ov.maxRetries !== undefined || ov.retryableCodes !== undefined) uc.retry = ov
      }
      // §14 per-upstream RPM 覆盖：数值或显式 null（undefined = 回退全局；null = 停用/派生）
      const uRpm = u['rpm']
      if (uRpm === null) uc.rpm = null
      else if (typeof uRpm === 'number' && Number.isFinite(uRpm) && uRpm > 0) uc.rpm = Math.floor(uRpm)
      const uBurst = u['rpmBurst']
      if (uBurst === null) uc.rpmBurst = null
      else if (typeof uBurst === 'number' && Number.isFinite(uBurst) && uBurst > 0) uc.rpmBurst = Math.floor(uBurst)
      if (u['defaultPriority'] === 'high' || u['defaultPriority'] === 'normal' || u['defaultPriority'] === 'batch') {
        uc.defaultPriority = u['defaultPriority']
      }
      // big.LITTLE 分档（§5.8）：'big'|'little'；其余值忽略（未分档）。
      if (u['class'] === 'big' || u['class'] === 'little') {
        uc.class = u['class']
      }
      // 可选路径重写（GLM 等版本前缀不同的 OpenAI 兼容上游）：from/to 必须以 / 开头。
      const rwFrom = u['rewrite'] !== null && isObj(u['rewrite']) ? u['rewrite']['from'] : undefined
      const rwTo = u['rewrite'] !== null && isObj(u['rewrite']) ? u['rewrite']['to'] : undefined
      if (typeof rwFrom === 'string' && typeof rwTo === 'string' && rwFrom.startsWith('/') && rwTo.startsWith('/')) {
        uc.rewrite = { from: rwFrom, to: rwTo }
      }
      // §14.1（v0.11 中批④）per-upstream baseConcurrency/killAfterMs/drainMs：
      // 形状/域非法 → 响亮忽略不收（回退全局，同 retry/rpm 覆盖先例），绝不拒启。
      // 与 min/max 界与 admissionTimeoutMs 的交叉校验在 cfg 组装后统一做（见下）。
      const uBase = u['baseConcurrency']
      if (typeof uBase === 'number' && Number.isInteger(uBase) && uBase >= 1) uc.baseConcurrency = uBase
      else if (uBase !== undefined) warnConfig(`upstreams.${alias}.baseConcurrency: 非法值（需 ≥1 整数）— 忽略，回退 gateway.concurrency`)
      const uKill = u['killAfterMs']
      if (typeof uKill === 'number' && Number.isInteger(uKill) && uKill > 0) uc.killAfterMs = uKill
      else if (uKill !== undefined) warnConfig(`upstreams.${alias}.killAfterMs: 非法值（需 >0 整数 ms）— 忽略，回退 gateway.watchdogMs`)
      const uDrain = u['drainMs']
      if (typeof uDrain === 'number' && Number.isInteger(uDrain) && uDrain > 0) uc.drainMs = uDrain
      else if (uDrain !== undefined) warnConfig(`upstreams.${alias}.drainMs: 非法值（需 >0 整数 ms）— 忽略，回退 gateway.drainMs`)
      upstreams[alias] = uc
    }
  }

  // ---- P2.5 池表（§14 pools）：members 必须都在 upstreams 注册（校验失败拒启）----
  const pools: GatewayConfig['pools'] = {}
  if (isObj(raw['pools'])) {
    for (const [poolId, p] of Object.entries(raw['pools'])) {
      if (!isObj(p)) continue
      const members = Array.isArray(p['members']) ? p['members'].filter((x): x is string => typeof x === 'string') : []
      for (const member of members) {
        if (!Object.hasOwn(upstreams, member)) {
          throw new Error(`pools.${poolId}: member "${member}" not in upstreams registry (§14)`)
        }
      }
      if (members.length === 0) {
        throw new Error(`pools.${poolId}: members must be a non-empty array of upstream aliases (§14)`)
      }
      const pc: GatewayConfig['pools'][string] = { members }
      if (p['class'] === 'big' || p['class'] === 'little' || p['class'] === null) pc.class = p['class']
      if (p['affinity'] === 'session-chain' || p['affinity'] === 'prefix-hash') pc.affinity = p['affinity']
      if (typeof p['prefixBytes'] === 'number' && Number.isFinite(p['prefixBytes']) && p['prefixBytes'] > 0) pc.prefixBytes = Math.floor(p['prefixBytes'])
      if (typeof p['loadMargin'] === 'number' && Number.isFinite(p['loadMargin']) && p['loadMargin'] > 0 && p['loadMargin'] <= 1) pc.loadMargin = p['loadMargin']
      if (typeof p['boundedLoad'] === 'number' && Number.isFinite(p['boundedLoad']) && p['boundedLoad'] >= 1) pc.boundedLoad = p['boundedLoad']
      if (typeof p['persistPath'] === 'string' || p['persistPath'] === null) pc.persistPath = p['persistPath']
      pools[poolId] = pc
    }
  }

  const rpmRaw = raw['rpm']
  const rpm: number | null = rpmRaw === null
    ? null
    : (typeof rpmRaw === 'number' && Number.isFinite(rpmRaw) && rpmRaw > 0 ? Math.floor(rpmRaw) : 240)
  const burstRaw = raw['rpmBurst']
  const rpmBurst: number | null = typeof burstRaw === 'number' && Number.isFinite(burstRaw) && burstRaw > 0
    ? Math.floor(burstRaw)
    : null
  const latRaw = ai['latencyTargetMs']
  const latencyTargetMs: number | null = latRaw === null
    ? null
    : (typeof latRaw === 'number' && Number.isFinite(latRaw) && latRaw > 0 ? Math.floor(latRaw) : 350)

  const cfg: GatewayConfig = {
    port: intOr(raw['port'], 8391, 0),
    upstreams,
    pools,
    // §5.8.2 workStealMaxShare：借用并发上限份额（0,1]；缺省 0.25（§14）
    routing: {
      escalateAfterRetries: intOr(rt['escalateAfterRetries'], 2),
      workStealMaxShare: typeof rt['workStealMaxShare'] === 'number'
        && Number.isFinite(rt['workStealMaxShare']) && rt['workStealMaxShare'] > 0 && rt['workStealMaxShare'] <= 1
        ? rt['workStealMaxShare']
        : 0.25,
    },
    rpm,
    rpmBurst,
    circuit: {
      windowMs: intOr(ci['windowMs'], 60_000),
      failRatio: typeof ci['failRatio'] === 'number' && Number.isFinite(ci['failRatio']) && ci['failRatio'] > 0 && ci['failRatio'] < 1 ? ci['failRatio'] : 0.5,
      openMs: intOr(ci['openMs'], 30_000),
    },
    aimd: {
      successStreak: intOr(ai['successStreak'], 20),
      latencyTargetMs,
      settlementMs: intOr(ai['settlementMs'], 5_000),
    },
    gateway: {
      mode: g['mode'] === 'shadow' ? 'shadow' : 'enforce',
      concurrency: intOr(g['concurrency'], 4),
      admissionTimeoutMs: intOr(g['admissionTimeoutMs'], 120_000),
      // ---- 高-2 专项批：T1/T2 双义键拆分（§5.2/§5.12）----
      // 旧 gateway.deadlineMs 一键双义（T1 准入硬顶 vs T2 在途看门狗）拆为两键：
      //   queueHardCapMs = T1（到达→放行总排队硬顶，调度核 watchdog）；
      //   watchdogMs     = T2（转发期硬顶，504 WATCHDOG）。
      // 旧键兼容映射 = 同时喂两键（拆分前两键恒等值，行为不变），并响亮告警；
      // 新键显式在场时优先于旧键（新键缺席才落旧键值）。缺省均 600_000（原缺省）。
      queueHardCapMs: g['queueHardCapMs'] !== undefined
        ? intOr(g['queueHardCapMs'], 600_000)
        : intOr(g['deadlineMs'], 600_000),
      watchdogMs: g['watchdogMs'] !== undefined
        ? intOr(g['watchdogMs'], 600_000)
        : intOr(g['deadlineMs'], 600_000),
      drainMs: intOr(g['drainMs'], 30_000),
      // §30-P2 丢失件恢复（v0.8.0）：对照开关缺省 fixed = P1 现状行为不变
      queueDeadlineMode: g['queueDeadlineMode'] === 'adaptive' ? 'adaptive' : 'fixed',
      // AOSched-3（v0.15.0）：策略档缺省 guardian（v2 零变化）；'filler' = 填泵人
      //（无限临界资源公理；AIMD 不乘减 + 初始填满 maxC + WFQ 选源 + EMA 观测分类）。
      policy: (() => {
        const p = g['policy']
        if (p === 'filler') return 'filler' as const
        if (p === 'guardian' || p === undefined || p === null) return 'guardian' as const
        warnConfig(`gateway.policy: 非法值 ${JSON.stringify(p)}（需 'guardian'|'filler'）— 忽略，回缺省 'guardian'（AOSched-3）`)
        return 'guardian' as const
      })(),
      reserveSlotForHigh: g['reserveSlotForHigh'] === true,
      // §19/§5.12 park 水位门（v0.9.0 契约桩）：0<r≤1；非法回缺省 0.9
      //（normalize 层宽松缺省，同 dropRatio 先例；热切层才逐条拒绝）。
      queueFullRatio: (() => {
        const q = g['queueFullRatio']
        return typeof q === 'number' && Number.isFinite(q) && q > 0 && q <= 1 ? q : 0.9
      })(),
      // §19/§5.12（v0.9.0）：每 upstream 排队上限（BACKPRESSURE 与 park 水位同源）。
      // 缺省 64 = v0.9.0 前调度核硬编码值，缺省行为零变化；smoke 场景 C 经此收紧
      // 为 1 构造「重入队即满水位」。
      queueMax: intOr(g['queueMax'], 64, 1),
      // §15-7 响应字节上限（高-1 专项批）：单次上游响应累计字节（SSE 按流累计）
      // 超限即中止转发并产出 KILLED_OVERSIZE。缺省 52428800（50MB，§15-7 口径）；
      // 非法值响亮忽略回缺省（warnConfig 通道，绝不拒启——同中批④ 宽解析口径）。
      maxResponseBytes: (() => {
        const v = g['maxResponseBytes']
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v)
        if (v !== undefined) warnConfig(`gateway.maxResponseBytes invalid (${String(v)}); using default 52428800 (§15-7)`)
        return 52_428_800
      })(),
      // §14.1（v0.11 中批⑧）AIMD 并发界：min 缺省 1（原硬编码）；max 缺席/非法时
      // 物化为原派生式 max(2, 2×concurrency)（缺省行为零变化）。
      minConcurrency: intOr(g['minConcurrency'], 1, 1),
      maxConcurrency: intOr(g['maxConcurrency'], Math.max(2, intOr(g['concurrency'], 4) * 2), 1),
    },
    retry: {
      gate1MaxAttempts: intOr(r['gate1MaxAttempts'], 2),
      maxTotalAttempts: intOr(r['maxTotalAttempts'], 6),
      absorb429Max: intOr(r['absorb429Max'], 2, 0),
    },
    // ---- C10 缓存遥测时序参数（telemetry-notes §5.4）----
    cacheTelemetry: (() => {
      const c = isObj(raw['cacheTelemetry']) ? raw['cacheTelemetry'] : {}
      const dr = c['dropRatio']
      return {
        bucketMs: intOr(c['bucketMs'], 10_000),
        bucketCount: intOr(c['bucketCount'], 30),
        dropRatio: typeof dr === 'number' && Number.isFinite(dr) && dr > 0 && dr < 1 ? dr : 0.5,
        minSamples: intOr(c['minSamples'], 8, 0),
      }
    })(),
    // ---- §29.4-14 请求指纹去重窗口（默认 on；首版仅非流式）----
    dedup: (() => {
      const d = isObj(raw['dedup']) ? raw['dedup'] : {}
      const wm = d['windowMs']
      return {
        enabled: d['enabled'] !== false,
        windowMs: typeof wm === 'number' && Number.isFinite(wm) && wm >= 0 ? Math.floor(wm) : 2_000,
      }
    })(),
    // ---- §29.4-13 容量探测（默认 off——boot 期外部副作用交运维显式开启）----
    capacityProbe: (() => {
      const c = isObj(raw['capacityProbe']) ? raw['capacityProbe'] : {}
      const out: GatewayConfig['capacityProbe'] = {
        enabled: c['enabled'] === true,
        requests: intOr(c['requests'], 2),
        timeoutMs: intOr(c['timeoutMs'], 5_000),
        intervalMs: intOr(c['intervalMs'], 200, 0),
      }
      if (typeof c['model'] === 'string' && c['model'] !== '') out.model = c['model']
      if (typeof c['chatPath'] === 'string' && c['chatPath'] !== '') out.chatPath = c['chatPath']
      return out
    })(),
    // ---- §14.1 mem：内存池配额（P6 壳层建池映射；v0.7.0 起常驻归一）----
    mem: (() => {
      const m = isObj(raw['mem']) ? raw['mem'] : {}
      return {
        poolLimitMB: intOr(m['poolLimitMB'], 4_096),
        sessionWorkingSetMB: intOr(m['sessionWorkingSetMB'], 512),
        scratchTTLh: intOr(m['scratchTTLh'], 24),
      }
    })(),
    // ---- §14.1 console：托管池（P4 ConsoleHost 选项源；F11/F12 默认同源）----
    console: (() => {
      const c = isObj(raw['console']) ? raw['console'] : {}
      return {
        maxJobs: intOr(c['maxJobs'], 6),
        resultRetentionH: intOr(c['resultRetentionH'], 23),
        archiveBlockMaxMs: intOr(c['archiveBlockMaxMs'], 600_000),
      }
    })(),
    // ---- §5.11（v0.11.1 低⑰）usageInjection：'auto' 开白名单注入，'off'（缺省）
    // 零变化；非法值响亮忽略回 'off'（不拒启，同 maxResponseBytes 宽解析口径）。
    usageInjection: (() => {
      const v = raw['usageInjection']
      if (v === 'auto') return 'auto'
      if (v === 'off' || v === undefined || v === null) return 'off'
      warnConfig(`usageInjection: 非法值 ${JSON.stringify(v)}（需 'auto'|'off'）— 忽略，回缺省 'off'（§5.11）`)
      return 'off'
    })(),
    // ---- §5.3（v0.11.1 低⑱）identity.mode：'auto'（缺省）四档+会话盐自动择优零变化；
    // 'explicit'|'header'|'prefix' 强制单档（该档缺席退化 route 档）；非法值响亮
    // 忽略回 'auto'。
    identity: (() => {
      const io = isObj(raw['identity']) ? raw['identity'] : {}
      const m = io['mode']
      if (m === 'auto' || m === undefined || m === null) return { mode: 'auto' as const }
      if (m === 'explicit' || m === 'header' || m === 'prefix') return { mode: m }
      warnConfig(`identity.mode: 非法值 ${JSON.stringify(m)}（需 'auto'|'explicit'|'header'|'prefix'）— 忽略，回缺省 'auto'（§5.3）`)
      return { mode: 'auto' as const }
    })(),
    // ---- §13（v0.20.1 DOC-2）audit：审计轮转配置面——此前 AuditLog 轮转机制
    // （maxFileBytes 单代 .1）在 0.14.4 已落地但网关构造不传 opts，键面缺失。
    // undefined = AuditLog 内建 16MiB；正整数 = 自定；null = 关闭轮转。
    audit: (() => {
      const a = isObj(raw['audit']) ? raw['audit'] : {}
      const v = a['maxFileBytes']
      // undefined（键缺席）与 null（显式关轮转）是两种语义，不得归一——此前把
      // null 并进 undefined 使「null=关闭轮转」契约不可达（0.20.1 总校验 P0-2 连带）。
      if (v === null) return { maxFileBytes: null }
      if (v === undefined) return {}
      if (typeof v === 'number' && Number.isFinite(v) && v >= 1) return { maxFileBytes: Math.floor(v) }
      warnConfig(`audit.maxFileBytes: 非法值 ${JSON.stringify(v)}（需正整数或 null）— 忽略，回内建缺省 16MiB（§13）`)
      return {}
    })(),
  }
  const adminToken = raw['adminToken']
  if (typeof adminToken === 'string' && adminToken !== '') cfg.adminToken = adminToken
  const logDir = raw['logDir']
  if (typeof logDir === 'string' && logDir !== '') cfg.logDir = logDir

  // 高-2 专项批：旧双义键 gateway.deadlineMs 在场 → 响亮告警（兼容映射已在上方
  // 落两键；此处只提示迁移，不拒启、不改值——绝不静默钳制的告警面）。
  if (isObj(raw['gateway']) && raw['gateway']['deadlineMs'] !== undefined) {
    warnConfig('gateway.deadlineMs: 一键双义键已拆分废弃 — 请改用 gateway.queueHardCapMs（T1 准入硬顶）/ gateway.watchdogMs（T2 在途看门狗）；旧值已同时映射两键')
  }
  // ---- 不变量机检（§5.12 / selfcheck 断言面）----
  if (cfg.retry.maxTotalAttempts > 6) {
    throw new Error(
      `config violates total-attempt invariant: maxTotalAttempts ${cfg.retry.maxTotalAttempts} > 6 (§5.12)`,
    )
  }
  if (cfg.retry.gate1MaxAttempts < 1 || cfg.retry.gate1MaxAttempts > cfg.retry.maxTotalAttempts) {
    throw new Error(
      `config violates gate1 bound: gate1MaxAttempts ${cfg.retry.gate1MaxAttempts} must be in [1, maxTotalAttempts ${cfg.retry.maxTotalAttempts}] (§5.12)`,
    )
  }
  if (cfg.gateway.queueHardCapMs < cfg.gateway.admissionTimeoutMs) {
    throw new Error('gateway.queueHardCapMs (T1 admission hard cap) must be >= gateway.admissionTimeoutMs (§5.2)')
  }
  // §14.1（v0.11 中批⑧）：AIMD 并发界不变量——min > max 拒启（同 deadlineMs 族
  // 机检先例；静默交换/钳制会让容量口径漂移，验收不可复现）。
  if (cfg.gateway.minConcurrency > cfg.gateway.maxConcurrency) {
    throw new Error(
      `config violates concurrency bounds: gateway.minConcurrency ${cfg.gateway.minConcurrency} > gateway.maxConcurrency ${cfg.gateway.maxConcurrency} (§5.5/§14.1)`,
    )
  }
  // §14.1（v0.11 中批④）：per-upstream 三键与全局界的交叉校验（响亮忽略不收，
  // 回退全局值；绝不拒启）。baseConcurrency 越出 [min,max] = AIMD 起点落在界外；
  // killAfterMs < admissionTimeoutMs = watchdog 比准入预算还短（无意义且会破坏
  // T1 ≥ 准入预算的排序）——两者都不收。
  for (const [alias, u] of Object.entries(cfg.upstreams)) {
    if (u.baseConcurrency !== undefined
      && (u.baseConcurrency < cfg.gateway.minConcurrency || u.baseConcurrency > cfg.gateway.maxConcurrency)) {
      delete u.baseConcurrency
      warnConfig(`upstreams.${alias}.baseConcurrency: 越出 [gateway.minConcurrency=${cfg.gateway.minConcurrency}, gateway.maxConcurrency=${cfg.gateway.maxConcurrency}] — 忽略，回退 gateway.concurrency`)
    }
    if (u.killAfterMs !== undefined && u.killAfterMs < cfg.gateway.admissionTimeoutMs) {
      const kill = u.killAfterMs
      delete u.killAfterMs
      warnConfig(`upstreams.${alias}.killAfterMs: ${kill}ms < gateway.admissionTimeoutMs=${cfg.gateway.admissionTimeoutMs}ms — 忽略，回退 gateway.watchdogMs`)
    }
  }
  return cfg
}

/** 单例探活：识别「应答方是否本方案网关」（§5.9）。 */
async function probeExisting(port: number): Promise<{ kind: 'ours' | 'foreign'; version?: string } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${HEALTH_PATH}`, { signal: AbortSignal.timeout(500) })
    if (!res.ok) return null
    const body: unknown = await res.json().catch(() => null)
    const plugin = isObj(body) ? body['plugin'] : undefined
    if (plugin !== PLUGIN_ID) return { kind: 'foreign' }
    const v = isObj(body) ? body['version'] : undefined
    const version = typeof v === 'string' ? v : undefined
    const out: { kind: 'ours' | 'foreign'; version?: string } = { kind: 'ours' }
    if (version !== undefined) out.version = version
    return out
  } catch {
    return null
  }
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * 不阻退出的 delay：兜底 race（准入超时 / watchdog）专用。普通 delay 的
 * setTimeout 会持有事件循环引用直到触发（默认 120s/600s）——每个已正常完成的
 * 调度请求都留一个悬挂计时器，高流量下堆积、standalone CLI 收尾被拖住最长
 * deadlineMs。unref 后进程活着照常触发、不拖退出，语义不变。
 */
const delayUnref = (ms: number) => new Promise<void>((r) => {
  const t = setTimeout(() => r(), ms)
  t.unref?.()
})

/**
 * §5.3 prefix 档身份源 + P2.5 池路由共用：请求体 messages 一次解析。
 * prefix = `JSON.stringify(messages).slice(0, 512)`（与 JS 版同语义）；
 * 解析失败得 messages=null / prefix=''（→ rt: 档 + 池不绑定）。
 * 0.2.1 前误传 upstream alias 作前缀——同 upstream 全部匿名请求塌缩为同一身份，
 * per-identity DRR 公平与回声提级全部失真。
 */
function parseBodyMessages(body: Buffer): { messages: unknown; prefix: string; stream: boolean } {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'))
    const rec = parsed as { messages?: unknown; stream?: unknown } | null
    const messages = rec?.messages ?? null
    return { messages, prefix: JSON.stringify(messages ?? '').slice(0, 512), stream: rec?.stream === true }
  } catch {
    return { messages: null, prefix: '', stream: false }
  }
}

/**
 * 身份塌缩修复（2026-10-30）网关侧会话盐头读取：`x-agentos-session`
 * （首选）与 `x-deepseek-harness-session-id`（兼容，pool.ts SESSION_HEADER 同名）。
 * 返回头原文（pool.ts 盐子键同口径，不哈希）；两头俱缺 → ''（行为与现状逐位一致）。
 */
function sessionSaltOf(headers: IncomingMessage['headers']): string {
  const a = headers['x-agentos-session']
  if (typeof a === 'string' && a !== '') return a
  const b = headers['x-deepseek-harness-session-id']
  if (typeof b === 'string' && b !== '') return b
  return ''
}

/** 错误帧码头 + 结构化 body（§5.12 机器可读错误契约）。 */
function frameOf(e: unknown): ErrorFrame | null {
  const code = (e as { code?: unknown } | null)?.code
  if (typeof code === 'string' && Object.hasOwn(FRAME_STATUS, code)) {
    const c = code as ErrorCode
    const detail = (e as { detail?: unknown }).detail
    const retryAfterMs = (e as { retryAfterMs?: unknown }).retryAfterMs
    const frame: ErrorFrame = {
      status: FRAME_STATUS[c] ?? 500,
      code: c,
      detail: typeof detail === 'string' ? detail : String((e as Error)?.message ?? c),
    }
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)) frame.retryAfterMs = retryAfterMs
    return frame
  }
  return null
}

function writeFrame(res: ServerResponse, frame: ErrorFrame): void {
  if (res.headersSent) {
    try { res.end() } catch { /* 客户端已断 */ }
    return
  }
  const headers: Record<string, string | number> = {
    'content-type': 'application/json',
    'x-agentos-error': frame.code,
  }
  if (frame.retryAfterMs !== undefined) {
    headers['retry-after'] = String(Math.max(1, Math.ceil(frame.retryAfterMs / 1000)))
  }
  res.writeHead(frame.status, headers)
  res.end(JSON.stringify({ error: { code: frame.code, detail: frame.detail, retryAfterMs: frame.retryAfterMs ?? null } }))
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > MAX_BODY_BYTES) {
        const err: Error & { code?: string } = new Error('request body exceeds 16MB')
        err.code = 'REQUEST_OVERSIZE' // P3：专用码 413——不再冒用 ADMISSION_TIMEOUT 污染准入超时对账
        // pause 而非 destroy：destroy 会让 413 帧永远发不出去（客户端只见连接
        // 重置）；背压暂停消费 → 上层出 413 帧后 res.end，由 http server 收尾
        // 连接（请求未读完时响应结束 = 非 keep-alive 关闭）。
        req.pause()
        reject(err)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', (e) => reject(e))
  })
}

function parseRetryAfterMs(headers: Record<string, string>): number | null {
  const v = headers['retry-after']
  if (v === undefined) return null
  const s = Number(v)
  return Number.isFinite(s) ? Math.max(0, Math.round(s * 1000)) : null
}

/**
 * upstream 鉴权 key 解析（§29.4-15 多 key 归一口径 + §14.2 密文纪律）：
 * 内联 `apiKey` 优先（单 key 便捷形态），否则 `apiKeyEnvs ?? [apiKeyEnv]`
 * 逐个读环境变量（缺值/空值跳过）。返回空数组 = 无可用 key（调用方按 §14.2
 * 拒绝启用该 upstream）。value 只在内存流转，绝不进审计/日志/错误响应。
 *
 * AG-14 口径诚实化（cordis.patch.yml「经 ctx.credentials 按请求解析」承诺的
 * 实况边界）：本解析读的是**进程环境（process.env）**，不是 dsh credentials
 * provider 存储——apiKeyEnv 若指向存进凭据库的 ref（同名进程环境变量不存在）
 * 将永远解析不到（该 upstream 503 UPSTREAM_FAILED 响亮失败，不静默）。key 清单
 * 在网关启动时一次性解析进 KeyPool（env 变化需重启，见 keyPools 构建处）；
 * ctx.credentials 接线需要壳层把服务实例注入 GatewayConfig（types.ts 契约 +
 * index.ts 组装面均不在本批边界），当前未接——yml 注释口径的最终对齐由契约
 * 面批次统一处理。
 */
function keyEntriesOf(upstream: UpstreamConfig): Array<{ name: string; value: string }> {
  if (typeof upstream.apiKey === 'string' && upstream.apiKey !== '') {
    return [{ name: 'inline', value: upstream.apiKey }]
  }
  const names = upstream.apiKeyEnvs ?? (upstream.apiKeyEnv !== '' ? [upstream.apiKeyEnv] : [])
  const out: Array<{ name: string; value: string }> = []
  for (const n of names) {
    const v = process.env[n]
    if (typeof v === 'string' && v !== '') out.push({ name: n, value: v })
  }
  return out
}

function apiKeyOf(upstream: UpstreamConfig): string | undefined {
  return keyEntriesOf(upstream)[0]?.value
}

/** 直通（§5.10）：纯转发，不排队不计数不重试，仅审计。 */
function rawPassthrough(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: UpstreamConfig,
  upstreamPath: string,
  audit: { write(entry: Record<string, unknown>): void },
): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    try {
      const url = new URL(upstream.baseUrl)
      const isTls = url.protocol === 'https:'
      const transport = isTls ? httpsRequest : httpRequest
      const apiKey = apiKeyOf(upstream) ?? ''
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase()
        if (typeof v !== 'string') continue
        if (lk === 'host' || lk === 'connection' || lk === 'transfer-encoding' || lk === 'content-length'
          || lk === 'accept-encoding' || lk.startsWith('x-agentos-')) continue
        headers[k] = v
      }
      headers['host'] = url.host
      if (apiKey !== '') headers['authorization'] = `Bearer ${apiKey}`
      headers['accept-encoding'] = 'identity'
      const up = transport(
        {
          hostname: url.hostname,
          port: url.port || (isTls ? 443 : 80),
          path: upstreamPath,
          method: req.method,
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers)
          upRes.pipe(res)
          upRes.on('end', () => {
            audit.write({ event: 'PASSTHROUGH', path: upstreamPath, status: upRes.statusCode })
            finish()
          })
          upRes.on('error', () => { try { res.end() } catch { /* 忽略 */ } finish() })
        },
      )
      up.on('error', () => {
        // AG-17：中途上游错误时响应头可能已随 upRes 首块转发（headersSent）——
        // 此时 writeHead 抛 ERR_HTTP_HEADERS_SENT 被吞，客户端悬挂到超时。
        // 头未出 → 正常出 502 错误帧；头已出 → 就地收尾（无法再改状态码，
        // 只能结束响应防悬挂）。
        try {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' })
            res.end('{"error":{"code":"UPSTREAM_FAILED"}}')
          } else if (!res.writableEnded) {
            res.end()
          }
        } catch { /* 忽略 */ }
        finish()
      })
      req.pipe(up)
    } catch {
      try { res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"error":{"code":"UPSTREAM_FAILED"}}') } catch { /* 忽略 */ }
      finish()
    }
  })
}

/** §14 默认（缺省）配置，测试与文档引用用。 */
export function defaultConfig(): GatewayConfig {
  return normalizeConfig({})
}

/**
 * startGateway：唯一组装入口（插件壳与 standalone CLI 共用）。
 * - 单例（§5.9）：先探活，是本方案网关 → 转客户端模式；
 *   TOCTOU（F4）：listen 撞 EADDRINUSE ≠ 探活失败，二次探活 5×100ms；
 *   异己进程占用 → 拒绝接管，绝不 +1 换端口（双网关 = 静默失效复活）。
 */
export async function startGateway(cfg: GatewayConfig): Promise<StartedGateway> {
  // ---- admin token（§14.2 密文纪律：token 只进 stderr 与运行目录文件）----
  // v0.20.1 D2b：token 值可早生成（纯内存 UUID，isAdminRequest 闭包消费），但
  // stderr 自曝与 gateway-token.txt 落盘必须晚于「确认本进程是 primary」——
  // 此前生成+落盘先于 §5.9 单例探活，共享 logDir 下每个 client-mode boot 都会
  // 覆写主实例的真实 token 文件（凭文件调 admin 口 401）。落盘点移至 listen
  // 确认 listening 之后（两条 client 路径——探活命中 / EADDRINUSE 二次探活——
  // 都在落盘之前 return，主实例 token 文件不再被从进程覆写）。
  let adminToken = cfg.adminToken ?? process.env.AGENTOS_ADMIN_TOKEN ?? ''
  if (adminToken === '') adminToken = randomUUID()

  // ---- 单例探活（§5.9）----
  const existing = await probeExisting(cfg.port)
  if (existing?.kind === 'ours') {
    process.stderr.write(`[agentos] gateway already running on port ${cfg.port} (v${existing.version ?? '?'}) — client mode\n`)
    return { port: cfg.port, mode: 'client', close: async () => { /* 复用既有网关，无事可做 */ } }
  }
  if (existing?.kind === 'foreign') {
    throw new Error(`port ${cfg.port} occupied by a non-agentos process; refusing to take over (§5.9)`)
  }

  // ---- 惰性加载并行模块（scheduler/proxy/stats/pool；契约见 types.ts）----
  const schedulerMod = await import('../kernel/scheduler.js')
  const proxyMod = await import('../kernel/proxy.js')
  const statsMod = await import('../governance/stats.js')
  const poolMod = await import('../upstream/pool.js')
  const keysMod = await import('../upstream/keys.js')
  const ledgerMod = await import('./identity-ledger.js')
  const cacheMod = await import('./cache-telemetry.js')
  const shadowMod = await import('./shadow-telemetry.js')
  const shadowReportMod = await import('./shadow-report.js')
  const dedupMod = await import('./dedup.js')
  const probeMod = await import('./capacity-probe.js')

  // §14 per-upstream RPM 覆盖：仅在 upstream 显式给出 rpm/rpmBurst 时逐池解析
  //（未列出的 upstream 回退全局 rpm/rpmBurst，§14）
  const perUpstreamRpm: Record<string, { rpm: number | null; rpmBurst: number | null }> = {}
  for (const [alias, u] of Object.entries(cfg.upstreams)) {
    if (u.rpm !== undefined || u.rpmBurst !== undefined) {
      perUpstreamRpm[alias] = resolveRpmPolicy(
        {
          ...(u.rpm !== undefined ? { rpm: u.rpm } : {}),
          ...(u.rpmBurst !== undefined ? { rpmBurst: u.rpmBurst } : {}),
        },
        { rpm: cfg.rpm, rpmBurst: cfg.rpmBurst },
      )
    }
  }
  // §14.1（v0.11 中批④）per-upstream baseConcurrency：仅在 upstream 显式给出时收集
  //（未列出的 upstream 回退全局 gateway.concurrency；界内性已由 normalizeConfig 校验）。
  const perUpstreamConcurrency: Record<string, number> = {}
  for (const [alias, u] of Object.entries(cfg.upstreams)) {
    if (u.baseConcurrency !== undefined) perUpstreamConcurrency[alias] = u.baseConcurrency
  }
  // ---- 遥测消费者构造（B3/C10；先于 scheduler——statsSnapshot 组装需要引用）----
  const identityLedger = new ledgerMod.IdentityLedger()
  const cacheTelemetry = new cacheMod.CacheTelemetry({
    bucketMs: cfg.cacheTelemetry.bucketMs,
    bucketCount: cfg.cacheTelemetry.bucketCount,
    dropRatio: cfg.cacheTelemetry.dropRatio,
    minSamples: cfg.cacheTelemetry.minSamples,
  })
  /** §29.4-16 热更键 → applier 注册表（v0.8.0 调度批次填充：rpm/queueDeadlineMode/reserveSlotForHigh）。 */
  const adminConfigAppliers = new Map<string, (v: unknown) => void>()
  // v0.12.0 管理员开关：网关启停（off = 拒收**新**调度请求 503 GATEWAY_DISABLED，
  // 在途请求不受影响跑完为止；与 drain 的区别 = 不停机不关端口，面板随时可再开）。
  let disabled = false
  const scheduler = new schedulerMod.LlmScheduler(Object.keys(cfg.upstreams), cfg.gateway.concurrency, {
    mode: cfg.gateway.mode,
    admissionTimeoutMs: cfg.gateway.admissionTimeoutMs,
    queueHardCapMs: cfg.gateway.queueHardCapMs,
    rpm: cfg.rpm,
    rpmBurst: cfg.rpmBurst,
    circuit: cfg.circuit,
    aimd: cfg.aimd,
    // §30-P2 恢复（v0.8.0）：对照开关与预留位随配置进核（缺省 fixed/false 零变化）
    queueDeadlineMode: cfg.gateway.queueDeadlineMode,
    reserveSlotForHigh: cfg.gateway.reserveSlotForHigh,
    // §19 三态协调（v0.9.0）：park 水位门与排队上限随配置进核（缺省 0.9/64 零变化）
    queueFullRatio: cfg.gateway.queueFullRatio,
    queueMax: cfg.gateway.queueMax,
    // §14.1（v0.11 中批④⑧）：per-upstream baseConcurrency 覆盖 + AIMD 并发界进核
    //（缺省 1 / max(2,2×C) = 原硬编码值，缺省行为零变化）。
    ...(Object.keys(perUpstreamConcurrency).length > 0 ? { perUpstreamConcurrency } : {}),
    minConcurrency: cfg.gateway.minConcurrency,
    maxConcurrency: cfg.gateway.maxConcurrency,
    // AOSched-3（v0.15.0）：策略档进调度核（缺省 guardian 零变化）。
    policy: cfg.gateway.policy,
    identityLedger,
    cacheTelemetry,
    ...(Object.keys(perUpstreamRpm).length > 0 ? { perUpstreamRpm } : {}),
  })
  // §29.4-16/§30-P2 恢复 seam：调度核注册热更 applier（rpm/queueDeadlineMode/
  // reserveSlotForHigh；非法值 applier 内 throw，路由逐条拒绝 207 收敛）。
  scheduler.registerAdminAppliers(adminConfigAppliers)
  // v0.20.1 DOC-2：轮转上限配置面接通（audit.maxFileBytes；undefined = AuditLog
  // 内建 16MiB 缺省，null = 关闭轮转）。
  const audit = new statsMod.AuditLog(cfg.logDir, cfg.audit.maxFileBytes !== undefined ? { maxFileBytes: cfg.audit.maxFileBytes } : {})
  // ---- AG-26：DeliveryLedger break 事实接线（三事实对账缺一补齐）----
  // 此前全 src 无 ledger.break( 调用：壳层主实例（index.ts）桥接 commit/deliver
  // 后，非 ok 请求在台账恒 open（重启后 stale），「上游已计费但 dsh 没收到结果」
  // 候选集被无交付请求淹没——对账信号失真。壳层实例在本批边界外不可动，网关侧
  // 建补账实例：persistKinds=['break'] 只把 break 落进**同一个** delivery.ndjson
  // （壳层落 commit/deliver，事实流水聚合不重复；append-only + 幂等 apply，重启
  // loadExisting 重放可复原全集），内存视图由下方事件桥自建（本进程账，经
  // /scheduler/stats 的 deliveryLedger 段可查）。break 时机 = 无交付离场：
  //   timeout-kill（watchdog 击杀 §6.3）/ gate2-broken（PRIMITIVE_BROKEN /
  //   KILLED_OVERSIZE，§6.4 原语异常终止——reconcile 头注钦点的 break 上游来源）
  //   / GATE1_EXHAUSTED（传输层耗尽，连接未成）；upstream-5xx 与 429 透传有终态
  //   响应交付，不 break（留 open→stale 候选，由 usage join 判定是否真计费）。
  const reconcileMod = await import('../governance/reconcile.js')
  const ledgerBreak = new reconcileMod.DeliveryLedger({
    ...(cfg.logDir !== undefined ? { path: join(cfg.logDir, 'delivery.ndjson') } : {}),
    persistKinds: ['break'] as const,
  })
  scheduler.events.on('admission', (p) => {
    if (p.action === 'admitted') {
      try { ledgerBreak.commit(p.id, p.upstream) } catch { /* 对账面失败不阻断转发 */ }
    }
  })
  scheduler.events.on('usage', (p) => {
    try { ledgerBreak.deliver(p.id) } catch { /* 同上 */ }
  })
  // P1 修复（v0.14.3）：启动即落盘运行时有效配置（normalizeConfig 后的最终值）。
  // 此前 NDJSON 无处可查有效配置（含热切换前基线），「deadline≥120s 却大量超时」
  // 这类问题只能存疑。不含 key/baseUrl 等敏感字段（§14.2 脱敏纪律）。
  audit.write({
    event: 'CONFIG',
    gateway: {
      mode: cfg.gateway.mode,
      concurrency: cfg.gateway.concurrency,
      minConcurrency: cfg.gateway.minConcurrency,
      maxConcurrency: cfg.gateway.maxConcurrency,
      admissionTimeoutMs: cfg.gateway.admissionTimeoutMs,
      queueHardCapMs: cfg.gateway.queueHardCapMs,
      watchdogMs: cfg.gateway.watchdogMs,
      queueMax: cfg.gateway.queueMax,
      queueFullRatio: cfg.gateway.queueFullRatio,
      queueDeadlineMode: cfg.gateway.queueDeadlineMode,
      policy: cfg.gateway.policy,
      rpm: cfg.rpm,
      rpmBurst: cfg.rpmBurst,
    },
    upstreams: Object.keys(cfg.upstreams),
  })
  // v0.12.0 管理员开关热切键：gateway.enabled（与 budget.* 同走 /scheduler/admin/config，
  // loopback+Bearer；非法值 throw → 路由 207 rejected）。布尔从宽：true/'true' 开，
  // false/'false' 关，其余拒绝。
  adminConfigAppliers.set('gateway.enabled', (v: unknown) => {
    if (typeof v !== 'boolean' && v !== 'true' && v !== 'false') {
      throw new Error('gateway.enabled must be boolean or "true"/"false"')
    }
    const enable = v !== false && v !== 'false'
    if (disabled === !enable) return
    disabled = !enable
    audit.write({ event: 'GATEWAY_TOGGLE', enabled: enable, via: 'admin-config' })
  })
  // SelfHealth 由本网关的 healthTimer 统一驱动（250ms 拍）：autoStart 必须
  // 关——否则内部 1s 定时器与外部 250ms tick 双重采样，lag=实际间隔−1000ms
  // 恒为负，自健康数据全成噪声（0.2.1 校对发现）。intervalMs 与外部拍频一致。
  const health = new statsMod.SelfHealth({ autoStart: false, intervalMs: AUDIT_TIMER_MS })
  const healthTimer = setInterval(() => { try { health.tick() } catch { /* 忽略 */ } }, AUDIT_TIMER_MS)
  healthTimer.unref?.() // P3：health 采样拍不阻进程退出（dispose 有 clearInterval，unref 只防泄漏窗内拖住退出）

  // ---- 遥测接线（telemetry-notes §2.3 拓扑 + §6.2 直连）----
  identityLedger.attach(scheduler.events)
  cacheTelemetry.attach(scheduler.events)
  // A2 影子遥测：仅 shadow 态挂载（enforce 恒 null 零开销，§9.2）；loop tax 引用
  // SelfHealth 的 P95（§29.3-C9 直通，不重造采样）。
  const shadowTelemetry = cfg.gateway.mode === 'shadow'
    ? new shadowMod.ShadowTelemetry({ shadow: true, loopLagSource: () => health.snapshot().p95 })
    : null
  shadowTelemetry?.attach(scheduler.events)
  // E15 影子期工具链（§27-E15）：shadow 态周期落盘剖面快照 + 判据结果到
  // logDir/shadow-profile.json（temp+rename 原子写；失败 fail-open 只 stderr 告警；
  // logDir 缺省 = no-op。enforce 态恒不挂——shadowTelemetry 为 null 即不构造）。
  const shadowDumper = shadowTelemetry
    ? shadowReportMod.startShadowProfileDumping({ telemetry: shadowTelemetry, logDir: cfg.logDir })
    : null
  // §6.2：审计直连挪到构造期——消除「首个管理面请求前无审计行」窗口。
  audit.followEvents(scheduler.events)
  // §29.4-14 去重窗口（非流式在途合并）；dedup 事件经 scheduler.events 出（指纹合并遥测）。
  const dedup = cfg.dedup.enabled
    ? new dedupMod.DedupWindow({ windowMs: cfg.dedup.windowMs, events: scheduler.events })
    : null
  let dedupMerged = 0
  /** §29.4-13 容量探测结果（/scheduler/stats 顶层 probes 视图）。 */
  const probeResults = new Map<string, import('./capacity-probe.js').ProbeResult>()

  // ---- §29.4-15 多 key 故障轮转（KeyPool）+ 有效并发 ≤ 可用 key 数（sem 上限，仅多 key）----
  // key 值经 keyEntriesOf 在网关启动时一次性解析（env 变化需重启；§14.2 语义）。
  // 审计事件只带 env 变量名（name），绝不带 value。单 key upstream 同样建池
  // （KeyPool 单 key 逐位退化现状：pick 恒返回唯一 key，事件仅是附加遥测）；
  // sem 上限仅 enforce 态 + **多 key** upstream 设置（shadow 态纯代理不封顶，§5.8.2/A2）。
  // v0.15.1 修正（2026-10-31 真机实锤）：单 key upstream 不再 setSemCap——单 key 的
  // activeCount() 恒返 1，照设会把 effectiveSemLimit 钳到 min(concurrency, 1)=1，整网关
  // 任意时刻在途 ≤1（10 子代理全串行、面板「只有一个核心」、36 请求 44% 失败的真根因；
  // v0.14.3–v0.15.0 三轮修复均未触及此层）。单 key 回落 unit.semLimit()（=concurrency/
  // AIMD 管），与 keys.ts 细则 3「单 key 时网关行为与无池现状完全一致」的本意对齐；
  // 多 key 档封顶语义原样保留（failover 粗保护；「每 key≈1 并发」假设偏紧 + per-key 429
  // 冷却会临时缩 cap，已登记 DESIGN §29.5-㉔ 待 P3 重审）。
  const keyPools = new Map<string, import('../upstream/keys.js').KeyPool>()
  for (const [alias, u] of Object.entries(cfg.upstreams)) {
    const keys = keyEntriesOf(u)
    if (keys.length === 0) continue
    const kp = new keysMod.KeyPool({
      keys,
      onEvent: (e) => {
        audit.write({
          event: e.type, upstream: alias, key: e.key,
          ...(e.from !== undefined ? { from: e.from } : {}),
          ...(e.detail !== undefined ? { detail: e.detail } : {}),
        })
      },
    })
    keyPools.set(alias, kp)
    // §29.4-15（v0.15.1 修正）：sem 封顶只适用多 key 档。单 key 的 activeCount() 恒 1，
    // 旧无条件写法把 enforce 网关有效并发钳到 1（详见上方块注）；单 key 不封顶，
    // 放行闸门回落 unit.semLimit()（concurrency/AIMD）。
    if (keys.length > 1 && cfg.gateway.mode === 'enforce') scheduler.setSemCap(alias, () => kp.activeCount())
  }
  /** /scheduler/stats 的 keys 视图（§29.4-15）：仅多 key upstream 暴露（不含 value）。 */
  const keysView = (): Record<string, import('../upstream/keys.js').KeySnapshot[]> => {
    const out: Record<string, import('../upstream/keys.js').KeySnapshot[]> = {}
    for (const [alias, kp] of keyPools) {
      const snap = kp.snapshot()
      if (snap.length > 1) out[alias] = snap
    }
    return out
  }

  // ---- P2.5 池路由（§5.8）：池表空 = 行为与无池一致；绑定表按池各落各文件 ----
  //（§14 pools.persistPath：显式 string 优先 / 显式 null 不持久化 / 缺省单池
  // pool.json、多池 pool.<id>.json 防互踩；解析见 pool-persist.ts，0.5.0 起
  // 多池不再共用首池单文件）
  const poolEntries = Object.entries(cfg.pools)
  const perPool: Record<string, string> = {}
  for (const e of resolvePoolPersistPaths(
    poolEntries.map(([id, p]) => ({
      poolId: id,
      ...(p.persistPath !== undefined ? { persistPath: p.persistPath } : {}),
    })),
    cfg.logDir,
  )) {
    if (e.path !== null) perPool[e.poolId] = e.path
  }
  const poolPersist: import('../upstream/pool.js').PoolPersistOptions | undefined =
    Object.keys(perPool).length > 0 ? { perPool } : undefined
  const poolMgr = new poolMod.PoolManager({
    pools: poolEntries.map(([id, p]) => ({
      id,
      members: p.members,
      class: p.class ?? null,
      ...(p.affinity !== undefined ? { affinity: p.affinity } : {}),
      ...(p.prefixBytes !== undefined ? { prefixBytes: p.prefixBytes } : {}),
      ...(p.loadMargin !== undefined ? { loadMargin: p.loadMargin } : {}),
      ...(p.boundedLoad !== undefined ? { boundedLoad: p.boundedLoad } : {}),
    })),
    escalateAfterRetries: cfg.routing.escalateAfterRetries,
    workStealMaxShare: cfg.routing.workStealMaxShare,
    onWarn: (msg: string) => process.stderr.write(`[agentos] pool: ${msg}\n`),
    ...(poolPersist !== undefined ? { persist: poolPersist } : {}),
  })
  if (poolEntries.length > 0) void poolMgr.load().catch(() => { /* load 契约：损坏以空表启动，绝不拒启 */ })
  /** 成员池类回退：upstream.class ?? 所属池 class（§5.8.2 类型路由分档）。 */
  const memberClassOf = (id: string): 'big' | 'little' => {
    const direct = cfg.upstreams[id]?.class
    if (direct !== undefined) return direct
    for (const [pid, p] of poolEntries) {
      if (p.members.includes(id) && p.class != null) return p.class
      void pid
    }
    return 'little'
  }
  /** 池成员实况快照（§5.8.3：路由/升级/work-steal 判定的数据源）。 */
  const memberRecords = () => {
    const st = scheduler.statsSnapshot().upstreams
    return Object.keys(cfg.upstreams).map((id) => {
      const u = cfg.upstreams[id]
      return {
        id,
        class: memberClassOf(id),
        semCurrent: st[id]?.sem ?? 1,
        busy: st[id]?.busy ?? 0,
        queueLen: st[id] ? st[id].queues.high + st[id].queues.normal + st[id].queues.batch : 0,
        breakerOpen: st[id]?.circuit?.state === 'open',
        inRegistry: u !== undefined && apiKeyOf(u) !== undefined,
      }
    })
  }

  let draining = false
  let inFlight = 0
  let closed = false
  // §29.4-2 预算准入闸门 seam（v0.9.0）：壳层经 StartedGateway.setAdmissionGate 注入；
  // 缺省 undefined = 无闸门直通（行为与 v0.8.0 逐位一致）。
  let admissionGate: AdmissionGate | undefined

  const server: Server = createServer((req, res) => {
    handleRequest(req, res).catch((e: unknown) => {
      const frame = frameOf(e)
      if (frame) {
        writeFrame(res, frame)
        audit.write({ event: 'HANDLER_ERROR', code: frame.code, detail: frame.detail })
      } else {
        if (!res.headersSent) {
          try {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: 'PRIMITIVE_BROKEN', detail: String((e as Error)?.message ?? e) } }))
          } catch { /* 客户端已断 */ }
        } else {
          try { res.end() } catch { /* 同上 */ }
        }
        audit.write({ event: 'HANDLER_ERROR', detail: String((e as Error)?.message ?? e) })
      }
    })
  })

  const drain = async (): Promise<void> => {
    if (draining) return
    draining = true
    audit.write({ event: 'drain-begin', inFlight })
    const t0 = Date.now()
    // §13.2（v0.11 中批④）：停收新请求（draining 闸门）→ 等在途归零 → close。
    // 排水窗 = max(gateway.drainMs, 各 upstream 配置的 per-upstream drainMs)——
    // 网关只有全局 inFlight 计数，per-upstream 值的语义是「该 upstream 的排水预算」
    // 下界（缺省无覆盖时与原行为逐位一致）。
    let drainBudgetMs = cfg.gateway.drainMs
    for (const u of Object.values(cfg.upstreams)) {
      if (u.drainMs !== undefined && u.drainMs > drainBudgetMs) drainBudgetMs = u.drainMs
    }
    while (inFlight > 0 && Date.now() - t0 < drainBudgetMs) await delay(20)
    // AG-16：排水预算封顶——预算耗尽仍有活跃连接（SSE 长流可拖满 watchdogMs
    // 600s），server.close() 会继续等所有连接自然结束，§13.2「排水预算」实际
    // 不封顶停机时长。强制断开全部活动连接让 close 回调即刻兑现；预算内自然
    // 归零则不惊动任何在途（行为与原实现逐位一致）。
    const forced = inFlight > 0
    if (forced) {
      audit.write({ event: 'drain-force', inFlight })
      try { server.closeAllConnections() } catch { /* Node <18.2 无此 API：退回等待 close 回调 */ }
    }
    await new Promise<void>((resolve) => { server.close(() => resolve()) })
    audit.write({ event: 'drain-end', inFlight, elapsedMs: Date.now() - t0, ...(forced ? { forced: true } : {}) })
  }

  const disposeAll = async (): Promise<void> => {
    if (closed) return
    closed = true
    clearInterval(healthTimer)
    try { health.dispose() } catch { /* autoStart=false 时无内部定时器，防御性 */ }
    try { shadowTelemetry?.dispose() } catch { /* 忽略 */ }
    try { shadowDumper?.stop() } catch { /* 忽略 */ }
    await drain()
    await audit.dispose().catch(() => { /* 尽力而为 */ })
    await poolMgr.dispose().catch(() => { /* 绑定表 flush 尽力而为 */ })
    try { scheduler.dispose() } catch { /* 忽略 */ }
  }

  // ---- HTTP 路由（§5.1 / §5.10 / §12.3-7）----

  const isAdminRequest = (req: IncomingMessage): boolean => {
    const ra = req.socket.remoteAddress ?? ''
    const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1'
    if (!loopback) return false // §12.3-7：admin 只回环
    // AG-12：恒时比较（此前 `===` 逐字节短路，理论上可被计时侧信道逐位猜 token
    // ——回环+UUID 下实际可利用性低，属零成本加固）。timingSafeEqual 要求两缓冲
    // 等长否则 throw：先各自 sha256 成定长摘要再比，不泄漏原长度、对任意输入形状
    // 安全（比「先比长度再逐字节」少一个长度侧信道口子，代价每侧一次哈希）。
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const a = createHash('sha256').update(header).digest()
    const b = createHash('sha256').update(`Bearer ${adminToken}`).digest()
    return timingSafeEqual(a, b)
  }

  function writeJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) { try { res.end() } catch { /* 忽略 */ } return }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    const method = (req.method ?? 'GET').toUpperCase()

    if (pathname === HEALTH_PATH) {
      writeJson(res, 200, {
        ok: true,
        plugin: PLUGIN_ID,
        version: VERSION,
        mode: cfg.gateway.mode,
        enabled: !disabled, // v0.12.0 管理员开关视图（additive 字段）
        scheduler: scheduler.statsSnapshot(),
        self: health.snapshot(),
      })
      return
    }

    if (pathname === '/scheduler/stats') {
      // 只读遥测端点：无鉴权（与 JS 版 gateway.js 行为一致；agentos-sim probe/assert 直接拉取）。
      // 写操作（/drain）才要求 loopback + Bearer（§12.3-7）。
      const snap = scheduler.statsSnapshot()
      writeJson(res, 200, {
        scheduler: snap,
        self: health.snapshot(),
        inFlight,
        affinity: poolEntries.length > 0 ? poolMgr.affinityView() : undefined,
        keys: keysView(),
        dedupHits: dedupMerged,
        // §5.1 顶层段（与 snap 内同源；消费方按 telemetry-notes 顶层字段直读）
        identities: snap.identities,
        identityModes: snap.identityModes,
        usage: snap.usage,
        cache: snap.cache,
        // §5.2（v0.11 中批⑦）：排队耗时分位段顶层直读（与 snap.scheduler 内同源）
        queue: snap.queue,
        probes: Object.fromEntries(probeResults),
        // AG-26：交付对账段（网关侧补账实例的本进程视图；break 事实经此可查，
        // 壳层主实例的跨进程账仍在 /agentos/status 的 ledger 段）。取数 fail-open。
        deliveryLedger: (() => {
          try {
            return { snapshot: ledgerBreak.snapshot(), reconcile: ledgerBreak.reconcileReport().totals }
          } catch { return undefined }
        })(),
      })
      return
    }

    if (pathname === '/drain') {
      // 鉴权失败不走 8 码契约（auth 不是网关调度错误；0.2.1 前误用
      // PRIMITIVE_BROKEN 码头，会污染 doctor 的错误分类），plain 401。
      if (!isAdminRequest(req)) { writeJson(res, 401, { error: { code: 'UNAUTHORIZED', detail: 'admin requires loopback + Bearer token (§12.3-7)' } }); return }
      if (method !== 'POST') { writeJson(res, 405, { error: 'POST only' }); return }
      writeJson(res, 202, { status: 'draining', inFlight })
      void drain().then(() => disposeAll()).catch(() => { /* 尽力而为 */ })
      return
    }

    if (pathname === '/scheduler/admin/config') {
      // §29.4-16 配置热校验（P2 丢失件恢复桩，v0.8.0 调度批次接线 appliers）：
      // loopback + Bearer 同 /drain；键白名单 + applier 注册表——未注册键逐条拒绝、
      // 不整体失败；行为在桩态恒为「无 applier」＝全部 rejected，行为中性。
      if (!isAdminRequest(req)) { writeJson(res, 401, { error: { code: 'UNAUTHORIZED', detail: 'admin requires loopback + Bearer token (§12.3-7)' } }); return }
      if (method !== 'POST') { writeJson(res, 405, { error: 'POST only' }); return }
      let body: Record<string, unknown> | null = null
      try { body = JSON.parse((await readRawBody(req)).toString('utf8') || '{}') as Record<string, unknown> } catch { body = null }
      if (body === null || typeof body !== 'object') { writeJson(res, 400, { error: { code: 'BAD_BODY', detail: 'body must be a JSON object of { key: value }' } }); return }
      const applied: string[] = []
      const rejected: Record<string, string> = {}
      for (const [k, v] of Object.entries(body)) {
        const fn = adminConfigAppliers.get(k)
        // 拒绝文案 = 注册表实时清单（内置四键 + 壳层 registerAdminApplier 扩展键），
        // 免得每加一个热切键这里再漂移一次（v0.9.0 文案漏 queueFullRatio 的教训）。
        if (fn === undefined) { rejected[k] = `not in whitelist or no applier registered（白名单：${[...adminConfigAppliers.keys()].sort().join('/') || '（空）'}）`; continue }
        try { fn(v); applied.push(k) } catch (e) { rejected[k] = String((e as Error)?.message ?? e) }
      }
      audit.write({ event: 'ADMIN_CONFIG', applied, rejected })
      writeJson(res, Object.keys(rejected).length > 0 ? 207 : 200, { applied, rejected })
      return
    }

    // /<alias>/... 路径寻址（§5.1）
    const m = /^\/([^/]+)((?:\/.*)?)$/.exec(pathname)
    const alias = m?.[1]
    const rest = m?.[2]
    if (alias === undefined || rest === undefined || rest === '') {
      writeJson(res, 404, { error: { code: 'NOT_FOUND', detail: `no route for ${pathname}` } })
      return
    }
    // AG-5：数据面 alias 裸查加 Object.hasOwn——alias 来自 URL 原始串，裸查走原型
    // 链：`/__proto__/v1/...` 命中 Object.prototype 过掉 undefined 守卫、
    // `/constructor/...` 命中构造函数对象（叠加覆盖文件污染即成转发到攻击者 URL
    // 的无鉴权路由）。own-property 限定后这些路径回落 404，真实上游不受影响。
    const upstream = Object.hasOwn(cfg.upstreams, alias) ? cfg.upstreams[alias] : undefined
    if (upstream === undefined) {
      // v0.20.1 A-D2：池 id 路径寻址——§5.8.3「路径 alias 命中池表同样走池」。
      // 此前 upstream 注册表 404 先于池解析，PoolManager.pickPool 的 viaAlias 分支
      // 不可达（池路由唯一入口 = 成员路径 + x-agentos-pool 头）。alias 非上游但
      // 命中池表 → 放行进调度协调器（成员经 resolvePoolForRequest 的 viaAlias
      // 分支采纳；占位 upstream 仅在池解析 degenerate 失败时被 fail-open 引用，
      // new URL('') 抛错由 fail-open catch 收敛为 502 UPSTREAM_FAILED）。
      const poolAlias = poolEntries.some(([id]) => id.toLowerCase() === alias.toLowerCase())
      const scheduledPath = method === 'POST' && (rest === SCHEDULED_PATH || rest.endsWith(SCHEDULED_PATH))
      if (!poolAlias || !scheduledPath) {
        writeJson(res, 404, { error: { code: 'NOT_FOUND', detail: poolAlias ? `pool alias ${alias} only supports the scheduled endpoint (POST ${SCHEDULED_PATH})` : `unknown upstream ${alias}` } })
        return
      }
      const placeholder: UpstreamConfig = { baseUrl: '', apiKeyEnv: '' }
      await runScheduled(req, res, alias, placeholder, method, rest)
      return
    }
    if (apiKeyOf(upstream) === undefined) {
      writeFrame(res, { status: 503, code: 'UPSTREAM_FAILED', detail: `upstream ${alias} disabled: neither apiKey nor env ${upstream.apiKeyEnv || '(unset)'} present (§14.2)` })
      return
    }

    // §5.10 直通：仅 POST /v1/chat/completions 进调度，其余一律直通（rewrite 照常生效）。
    const scheduled = method === 'POST' && (rest === SCHEDULED_PATH || rest.endsWith(SCHEDULED_PATH))
    if (!scheduled) {
      await rawPassthrough(req, res, upstream, upstreamPathOf(upstream, rest), audit)
      return
    }

    await runScheduled(req, res, alias, upstream, method, rest)
  }

  /** 调度端点协调器：池路由 → 排队 → 转发（Gate1）→ 429 归因吸收 → 升级 → release。 */
  async function runScheduled(req: IncomingMessage, res: ServerResponse, alias: string, upstream: UpstreamConfig, method: string, rest: string): Promise<void> {
    if (draining) {
      writeFrame(res, { status: 503, code: 'DRAIN', detail: 'gateway is draining (§13.2)' })
      return
    }
    // v0.12.0 管理员开关：off = 拒收新调度（身份解析/入队/dedup 之前短路，零副作用）。
    // 与 DRAIN 的区别：drain 是停机前排水（关端口），disabled 是可逆运行态开关。
    if (disabled) {
      audit.write({ event: 'REQUEST', outcome: 'GATEWAY_DISABLED', upstream: alias })
      writeFrame(res, { status: 503, code: 'GATEWAY_DISABLED', detail: 'gateway disabled by operator (admin switch, v0.12.0)' })
      return
    }

    let body = await readRawBody(req)
    // §5.11（v0.11.1 低⑰）usageInjection='auto'：流式请求白名单注入
    // stream_options.include_usage（injectUsage 三守卫：对象体/stream===true/
    // stream_options 缺失；messages 永不动）。'off'（缺省）零变化。注入在去重
    // 指纹与转发之前——指纹与上游所见 body 对注入口径一致。
    if (cfg.usageInjection === 'auto') {
      try {
        const injected = proxyMod.injectUsage(JSON.parse(body.toString('utf8')))
        if (injected !== null) body = Buffer.from(JSON.stringify(injected), 'utf8')
      } catch { /* 非 JSON/解析失败 → 原样转发（注入绝不影响转发，§5.11-3） */ }
    }
    const parsed = parseBodyMessages(body)
    /** 请求 id（usage/admission/status429 事件关联键；审计行形状不变）。 */
    const requestId = randomUUID()

    // ---- P2.5 池路由（§5.8.3）：resolve 先于身份合成；迁移事件落审计 ----
    let effectiveAlias = alias
    let routedPoolId: string | null = null
    let bindingKey: string | null = null
    if (poolEntries.length > 0) {
      poolMgr.updateMembers(memberRecords())
      const decision = poolMgr.resolvePoolForRequest(
        req.headers as Record<string, string | string[] | undefined>,
        parsed.messages,
        alias,
      )
      routedPoolId = decision.poolId
      bindingKey = decision.bindingKey
      for (const ev of decision.events) audit.write({ event: 'cache_migrate', ...ev })
      const member = decision.memberId
      // 成员采纳判定用 keyEntriesOf 口径（内联 apiKey / 多 key 任一可用即可，
      // 0.4.2 起内联 key 的池成员此前会被误拒——0.5.0 修复）。
      // v0.20.1 A-D2：pool 侧成员 id 恒小写归一（PoolManager 构造/updateMembers
      // toLowerCase），混合大小写 upstream 别名时 cfg.upstreams[member] 直查会 miss
      // → 成员采纳失败、调度 acquire 打池 id 炸 UPSTREAM_FAILED。先精确后小写
      // 解析回 cfg.upstreams 实键（大小写保持）。
      const memberKey = member !== null
        ? (cfg.upstreams[member] !== undefined
          ? member
          : Object.keys(cfg.upstreams).find((k) => k.toLowerCase() === member.toLowerCase()))
        : undefined
      const memberUpstream = memberKey !== undefined ? cfg.upstreams[memberKey] : undefined
      if (memberKey !== undefined && memberUpstream !== undefined && apiKeyOf(memberUpstream) !== undefined) {
        effectiveAlias = memberKey
      }
      // 池不可用/成员全灭 → 回退路径寻址的 alias（§14：alias 寻址回退）。
    }
    // let 而非 const：work-steal 改派（§5.8.2）会整体换 effectiveAlias，转发
    // 目标与 key 必须随之重取（见下方改派块）。
    let effectiveUpstream = cfg.upstreams[effectiveAlias] ?? upstream

    // §5.4 优先级判定：显式头 > upstream defaultPriority > normal（升级可提 high）。
    // AOSched-3（v0.15.0）：头值 'io' 为 'high' 的显式别名（IO 最高优先级公理，
    // SCHEDULER-V3-DESIGN §2.2 声明通道）；仅头声明算 priorityExplicit=true——
    // defaultPriority 是运营缺省而非逐请求意图，仍可被 filler 观测分类浮沉。
    const prioHeader = req.headers['x-agentos-priority']
    const prioHeaderNorm = typeof prioHeader === 'string' ? (prioHeader === 'io' ? 'high' : prioHeader) : undefined
    const prioExplicit = typeof prioHeaderNorm === 'string' && PRIORITIES.includes(prioHeaderNorm)
    let priority: Priority = prioExplicit
      ? (prioHeaderNorm as Priority)
      : (effectiveUpstream.defaultPriority ?? 'normal')

    // §5.4 A′-2（v0.11.1 低⑲）：X-AgentOS-Role 头最小消费——透传记录进 REQUEST
    // 审计行 role 旁注（priority 旁），不参与调度/路由/优先级判定；无头时
    // roleField 为空对象、审计行形状逐位不变（零变化）。
    const roleHeader = req.headers['x-agentos-role']
    const agentosRole = typeof roleHeader === 'string' && roleHeader !== '' ? roleHeader : undefined
    const roleField: Record<string, unknown> = agentosRole === undefined ? {} : { role: agentosRole }

    // ---- work-steal 网关侧真实改派（§5.8.2「异步对称性保护」+ §5.8.3 六守卫）----
    // 每请求一次性：只在进入转发循环前评估一次；429 吸收重排队不重新评估
    // （borrow 持续整个逻辑请求生命周期，重排队留在被借成员上，复得逻辑见循环顶）。
    // canSteal 是纯谓词（不写绑定、不计迁移，§5.8.3），本接线同样不触碰
    // setBinding / applyEscalation——真实改派只换 effectiveAlias，绑定表零写入。
    let borrowedPool: string | null = null // 当前持有的借用额度（离场即还）
    let stealPool: string | null = null // 借用来源池；吸收重排队后据此复得额度
    if (poolEntries.length > 0 && routedPoolId !== null
      && priority === 'batch' && req.headers['x-agentos-quality-tolerant'] === '1') {
      // 成员实况快照已由池路由分支 updateMembers 注入（不重复调，§5.8.3）。
      const verdict = poolMgr.canSteal({ poolId: routedPoolId, priority, qualityTolerant: true })
      const bigPoolId = verdict.bigPoolId
      const targetId = verdict.targetMemberId
      const targetUpstream = targetId !== null ? cfg.upstreams[targetId] : undefined
      // 先验目标可转发性、后占额度：acquireBorrow 一旦成功必然改派，杜绝「借而不改」。
      if (verdict.allowed && bigPoolId !== null && targetId !== null
        && targetUpstream !== undefined && apiKeyOf(targetUpstream) !== undefined
        && poolMgr.acquireBorrow(bigPoolId)) {
        const fromAlias = effectiveAlias
        effectiveAlias = targetId // §5.8.2 改派：per-request 一次性借用，不改绑定
        effectiveUpstream = targetUpstream
        // key 不在此处定：转发块每轮按 effectiveAlias 从 KeyPool 现挑（§29.4-15）
        borrowedPool = bigPoolId
        stealPool = bigPoolId
        audit.write({ event: 'work_steal', from: fromAlias, to: effectiveAlias, pool: borrowedPool, borrowed: verdict.borrowed, limit: verdict.borrowLimit })
      } else {
        // 未改派走原路；skip 审计带原因（六守卫 why / 目标不可转发 / 额度竞态）。
        const why = !verdict.allowed ? verdict.why
          : (targetUpstream === undefined || apiKeyOf(targetUpstream) === undefined) ? 'target-unforwardable'
            : 'borrow-race-lost'
        audit.write({ event: 'work_steal_skip', why, from: effectiveAlias, pool: routedPoolId })
      }
    }

    const remoteInfo: { address?: string } = {}
    if (req.socket.remoteAddress !== undefined) remoteInfo.address = req.socket.remoteAddress
    const identityBase = schedulerMod.identityOf(
      req.headers as Record<string, string | string[] | undefined>,
      remoteInfo,
      parsed.prefix, // §5.3：messages 前缀（非 alias）
      cfg.identity.mode, // §5.3（v0.11.1 低⑱）：'auto' 缺省零变化；强制单档时该档缺席退化 rt:*
    )
    // ---- 身份塌缩修复（2026-10-30）：单 key 多会话/多子代理共享系统提示 ⇒
    // messages 前 512 字节全同 ⇒ pfx:<hash> 塌缩为同一身份（实测 163 请求中 153 个
    // 同键），per-identity DRR 公平在最需要它的场景完全失效。会话盐：上述任一
    // 会话头在场且身份档落在 prefix（pfx:*）时，身份键升级为
    // `pfx:<hash>:sess:<sha16(sid)>` —— 与 pool.ts computeKey 盐子键同形态
    //（§5.8.3），scheduler DRR 按完整键串轮询 ⇒ 天然按会话公平；salted 键的
    // modeOfKey / identity-ledger 档位推导均按 pfx: 前缀判档，天然兼容。
    // P3（安全卫生）：sess 后缀哈希化——此前为头原文，identity 键随审计行/
    // identityLedger/stats 外泄原始会话 id；sha16 与 identityOf 的 hdr: 档同宽
    // 同域（同一 sid 在两处派生同哈希），稳定可关联。头缺席时零变化；ext:/hdr:
    // /rt: 档不受影响（auto 档下兼容头已由 identityOf 直接落 hdr:<sha16(sid)>，
    // 本就每会话独立）。
    const sessionSalt = sessionSaltOf(req.headers)
    const identity = sessionSalt !== '' && identityBase.startsWith('pfx:')
      ? `${identityBase}:sess:${createHash('sha256').update(sessionSalt, 'utf8').digest('hex').slice(0, 16)}`
      : identityBase

    const simFault = process.env.SIM_FAULT === 'sched-error:1.0' // E10 注入钩子

    let attempts429 = 0
    let escalated = false // §5.8.2 反馈升级一次性（单向，不重复触发）
    let slotHeld = false
    const hold = () => { if (!slotHeld) { slotHeld = true; inFlight++ } }
    /** §5.8.2 借用离场即还：幂等（就地置空），任何退出路径恰好归还一次。 */
    const returnBorrow = (): void => {
      if (borrowedPool === null) return
      const pool = borrowedPool
      borrowedPool = null
      try { poolMgr.releaseBorrow(pool) } catch { /* 额度记账尽力而为 */ }
    }
    const drop = (outcome: 'ok' | 'timeout-kill' | 'upstream-5xx' | 'gate2-broken' | 'rate-limited' = 'ok', extra?: Omit<ReleaseMeta, 'id' | 'identity'>) => {
      if (!slotHeld) return
      slotHeld = false
      inFlight--
      returnBorrow() // §5.8.2/§5.8.3：借用离场即还（与槽位释放独立，先还额度再放槽）
      // id/identity 恒携带（left 事件与 admitted 对账平衡的必要条件，§3 inFlight）。
      try { scheduler.release(effectiveAlias, outcome, { id: requestId, identity, ...(extra ?? {}) }) } catch { /* 忽略 */ }
      // AG-26：无交付离场 → break 事实（timeout-kill §6.3 / gate2-broken §6.4；
      // GATE1_EXHAUSTED 在其抛出形态 catch 处单补——返回形态的 upstream-5xx 有
      // 终态响应交付，不 break，留 open→stale 候选交 usage join 判定）。
      if (outcome === 'timeout-kill' || outcome === 'gate2-broken') {
        try { ledgerBreak.break(requestId, outcome) } catch { /* 对账面失败不阻断 */ }
      }
    }
    /** 契约错误码 → §5.7 反馈分类（429 不经此路；PRIMITIVE_BROKEN/KILLED_OVERSIZE
     *  视 Gate2 已提交后中止——客户端已见部分响应，重试语义同断流）。 */
    const outcomeOfCode = (code: string): 'ok' | 'timeout-kill' | 'upstream-5xx' | 'gate2-broken' | 'rate-limited' =>
      code === 'WATCHDOG' ? 'timeout-kill'
        : code === 'GATE1_EXHAUSTED' ? 'upstream-5xx'
          : code === 'PRIMITIVE_BROKEN' || code === 'KILLED_OVERSIZE' ? 'gate2-broken' : 'rate-limited'

    // 客户端断开：在途转发尽力完成（abort 只在 watchdog 触发）。
    let clientGone = false
    res.on('close', () => { clientGone = true })

    /**
     * P2.5 反馈升级（§5.8.2）：Gate1 终态失败 → 换 big 成员重发（一次性、单向）。
     * 与 work-steal 的交互（设计内，无需特判，§5.8.2「单向升级不做降级」）：
     * 改派后 currentMemberClass 已是 big → decideEscalation 以 current-not-little
     * 自然拒绝——被借到 big 的请求不再降级、也不再二次升级/二次借用。
     *
     * AG-3 拆分：决策（escalateTarget，无副作用）与生效（commitEscalate，改写
     * alias/upstream/绑定）两步——返回形态的调用点必须「先 drop 旧 alias 的坑位
     * 记账、再 commit 切 alias」（对齐 Gate1 抛出形态的正确顺序）；反序会把
     * drop 的 release 记到新 alias（big busy 计负、little busy 永漏）。
     */
    const escalateTarget = (): { memberId: string; poolId: string; fromPool: string; upstream: UpstreamConfig; priorityAfter: 'high' } | null => {
      if (poolEntries.length === 0 || escalated || routedPoolId === null) return null
      const decision = poolMgr.decideEscalation({
        attempt: cfg.retry.gate1MaxAttempts,
        currentMemberClass: memberClassOf(effectiveAlias),
        bigAvailable: true,
      })
      if (!decision.escalate) return null
      const target = poolMgr.pickEscalateTarget(routedPoolId)
      const targetUpstream = target !== null ? cfg.upstreams[target.memberId] : undefined
      if (target === null || targetUpstream === undefined || apiKeyOf(targetUpstream) === undefined) return null
      return { memberId: target.memberId, poolId: target.poolId, fromPool: routedPoolId, upstream: targetUpstream, priorityAfter: decision.priorityAfter }
    }
    const commitEscalate = (t: NonNullable<ReturnType<typeof escalateTarget>>): void => {
      const migration = poolMgr.applyEscalation({
        key: bindingKey,
        fromPool: t.fromPool,
        fromMember: effectiveAlias,
        toPool: t.poolId,
        toMember: t.memberId,
      })
      if (migration !== null) audit.write({ event: 'cache_migrate', ...migration })
      audit.write({ event: 'escalate', from: effectiveAlias, to: t.memberId, attempt: cfg.retry.gate1MaxAttempts })
      effectiveAlias = t.memberId
      // AG-3：同步换 upstream——下一轮转发按 effectiveUpstream.baseUrl 拼 URL、
      // 按 effectiveAlias 挑 KeyPool；只改 alias 不改 upstream 会把新池的 key
      // 发给旧池的 baseUrl（且 per-upstream retry/killAfterMs 全部错读旧池）。
      effectiveUpstream = t.upstream
      priority = t.priorityAfter
      escalated = true
    }
    const tryEscalate = (): boolean => {
      const t = escalateTarget()
      if (t === null) return false
      commitEscalate(t)
      return true
    }

    // ---- §29.4-14 去重窗口（首版仅非流式；只合并在途，不缓存结果）----
    // 指纹 = 路由后成员 id + 请求体字节摘要（池分支 resolve 先于去重，§5.8.3）。
    // leader 走正常管线，终态回放响应体给 follower；leader 未结算（错误帧/
    // watchdog/429 透传/drain）→ follower 最多等 admissionTimeoutMs 后自转发
    // （fail-open，绝不悬挂；指纹由窗口自身惰性过期清理）。
    let dedupLeader: { settle(result?: unknown): void; fail(err?: unknown): void } | null = null
    if (dedup !== null && !parsed.stream) {
      const fp = createHash('sha256').update(effectiveAlias).update('\u0000').update(body).digest('hex')
      const verdict = dedup.admit(fp, parsed.stream)
      if (verdict.leader) {
        dedupLeader = verdict
      } else {
        dedupMerged++
        const shared = await Promise.race([
          verdict.result.then((v) => ({ kind: 'shared' as const, v })),
          delayUnref(cfg.gateway.admissionTimeoutMs).then(() => ({ kind: 'slow-leader' as const })),
        ]).catch(() => ({ kind: 'slow-leader' as const }))
        if (shared.kind === 'shared' && isObj(shared.v) && typeof (shared.v as { status?: unknown }).status === 'number') {
          const sv = shared.v as { status: number; headers: Record<string, string>; body: Buffer }
          if (!clientGone) {
            const oh: Record<string, string> = { ...sv.headers }
            if (!Object.keys(oh).some((k) => k.toLowerCase() === 'content-type')) oh['content-type'] = 'application/json'
            res.writeHead(sv.status, oh)
            res.end(sv.body)
          }
          audit.write({ event: 'REQUEST', outcome: 'dedup-follower', upstream: effectiveAlias, identity, priority, status: sv.status, ...roleField })
          return
        }
        audit.write({ event: 'DEDUP_FALLBACK', upstream: effectiveAlias, identity })
      }
    }

    // ---- §29.4-2 预算准入闸门 seam（v0.9.0 契约桩）：壳层注入的身份级预算闸 ----
    // 仅在首次准入前调用一次（重排队轮次不复查——请求一旦入场就跑完）。
    // verdict undefined / 抛错 = fail-open 放行（§12.4：预算核对绝不反噬转发桥）；
    // allowed=false → 停准入（宁停不超）：BUDGET_BLOCKED 契约帧 + 审计行。
    if (admissionGate !== undefined) {
      let gate: ReturnType<AdmissionGate>
      try {
        gate = admissionGate({ upstream: effectiveAlias, identity, priority })
      } catch {
        gate = undefined
      }
      if (gate !== undefined && gate.allowed === false) {
        audit.write({ event: 'REQUEST', outcome: 'BUDGET_BLOCKED', upstream: effectiveAlias, identity, priority, ...roleField })
        writeFrame(res, {
          status: 503,
          code: 'BUDGET_BLOCKED',
          detail: gate.reason ?? 'budget exhausted (admission gated, §29.4-2)',
          ...(gate.retryAfterMs !== undefined ? { retryAfterMs: gate.retryAfterMs } : {}),
        })
        return
      }
    }

    // 429 三态协调循环（§19/§5.12，v0.9.0）：吸收 ≤absorb429Max 次；预算耗尽后按
    // 重入队水位裁决 park（冷却门排队消化）/ passthrough（队列将满透传）。
    //（outer 标签：内层 auth-failover 重发循环的 continue 须区分目标）
    // §19 T1 语义修正（设计正确化）：首次到达在循环外捕获一次——吸收/park/升级
    // 重入不重置到达时间，等待始终受自适应 deadline 与 T1 硬顶封顶（调度核注释
    // 「重入不重置」所声明的语义自此在网关侧真实成立；此前每轮 Date.now() 现取
    // 会把 T1 逐轮拉长，属实现偏差。既有吸收重试的 deadline 因此变紧——按 p2b
    // 拍板「等待仍受自适应 deadline 与 T1 硬顶封顶」修正，回归若有挂点修测试）。
    const firstArrivalTs = Date.now()
    // §19 park 冷却门：紧随 park 决策的重入队轮一次性携带（absorb/升级轮不带门）。
    let requeueNotBefore: number | undefined = undefined
    outer: for (;;) {
      if (draining) {
        returnBorrow() // §5.8.2：drain 离场不经 drop，借用随退（恰好归还一次）
        writeFrame(res, { status: 503, code: 'DRAIN', detail: 'gateway is draining (§13.2)' })
        return
      }

      // §5.8.2 borrow 生命周期：429 吸收重排队仍留在被借成员上——上一轮 drop
      // 已随槽位归还额度，此处同步复得（drop→continue→此处之间无 await，无并发
      // 抢窗）。首轮进来 borrowedPool 已在改派处持有，守卫直接跳过；drain 退出
      // 路径在上方已归还且先行 return，不会重复借。复得失败（额度被并发抢光）
      // 按无额度续走，不中断请求，离场也无需再还。
      if (stealPool !== null && borrowedPool === null && poolMgr.acquireBorrow(stealPool)) {
        borrowedPool = stealPool
      }

      // ---- 排队准入（高-2 专项批：准入超时裁决交还调度核，§5.2/§5.12）----
      // 旧实现网关自设 race（firstArrivalTs + admissionTimeoutMs → 503
      // QUEUE_TIMEOUT + retryAfterMs=1000）在合法配置下恒先于调度核 deadline 出手
      //（normalizeConfig 机检 queueHardCapMs ≥ admissionTimeoutMs ⇒ computeDeadline
      // 恒不早于 race 点）⇒ 调度核 watchdog / 队首精细豁免 / ADMISSION_TIMEOUT 码 /
      // 指纹回声记入的集成路径全是死代码。现改为：网关只等 acquire 结算，超时
      // 判决权在调度核 watchdog（onTick 250ms 拍）：
      //   自适应 deadline（±队首豁免一次）触顶 → QUEUE_TIMEOUT（零 token 失败）；
      //   T1 硬顶（queueHardCapMs，从到达起算）先到 → ADMISSION_TIMEOUT
      //   （503 + Retry-After，§5.12 契约行自此真实可达，E11 格 2 恢复）。
      // 两种结算均由调度核 timeout() 统一记 stats / 指纹回声 / admission 事件
      //（race 路径的 echo 记入自此真实成立）；网关只做拒绝帧映射与借用归还。
      // admissionTimeoutMs 自此只余「自适应 deadline 基项」语义（§5.2），不再承载
      // 网关先杀；dedup follower 的 slow-leader race 仍用它（§29.4-14，语义不变）。
      const acquireP = scheduler.acquire(effectiveAlias, {
        id: requestId, // P1 修复（v0.14.3）：透传请求 id——serviceMs 按请求采样 + 事件行可关联
        identity,
        priority,
        priorityExplicit: prioExplicit, // AOSched-3：仅头声明算显式（观测分类的豁免面）
        enqueueTs: firstArrivalTs, // §19：重入不重置（T1 从首次到达起算）
        ...(requeueNotBefore !== undefined ? { notBefore: requeueNotBefore } : {}),
      })
      requeueNotBefore = undefined // §19：冷却门只对紧随 park 决策的这一轮生效
      // acquire 拒绝（DRAIN / BACKPRESSURE / QUEUE_TIMEOUT / ADMISSION_TIMEOUT）：
      // 借用随退（§5.8.2 离场即还；名额未占，无需 release）。
      acquireP.catch(() => { returnBorrow() })
      try {
        await acquireP
      } catch (e) {
        const frame = frameOf(e)
        if (frame === null) throw e
        // P1 修复（v0.14.3）：拒绝帧补 queuedMs（真实等待时长；与调度核 timeout()
        // context.waitedMs 同口径——arrivedAt 即 firstArrivalTs）。此前 QUEUE_TIMEOUT
        // 行恒缺 queuedMs，无法回答「被杀请求等了多久」。
        const wCtx = (e as { context?: unknown } | null)?.context
        const waitedRaw = (wCtx as { waitedMs?: unknown } | undefined)?.waitedMs
        audit.write({ event: 'REQUEST', outcome: frame.code, upstream: effectiveAlias, identity, priority, queuedMs: Date.now() - firstArrivalTs, ...(typeof waitedRaw === 'number' ? { waitedMs: waitedRaw } : {}), ...roleField })
        writeFrame(res, frame)
        return
      }
      hold()
      // §5.2（v0.11 中批⑦）：排队耗时（放行时刻采样；入审计行 queuedMs 字段）。
      const queuedMs = Date.now() - firstArrivalTs

      try {
        if (simFault) throw new Error('SIM_FAULT sched-error')

        // ---- 转发：Gate1 重试在 proxy 内保 slot；watchdog（T2 在途硬顶）在此兜底 ----
        const target = new URL(effectiveUpstream.baseUrl)
        const targetUrl = `${target.protocol}//${target.host}${upstreamPathOf(effectiveUpstream, rest)}`
        const fwdHeaders: Record<string, string> = {}
        const ct = req.headers['content-type']
        if (typeof ct === 'string') fwdHeaders['content-type'] = ct
        fwdHeaders['accept-encoding'] = 'identity'
        const controller = new AbortController()
        // §29.4-15 多 key：每次转发前挑当前可用 key（key 值只在内存；429/401/403
        // 反馈见下方分支）。全灭（多 key 全 disabled/冷却）→ 503 快速失败，不空耗排队。
        const kp = keyPools.get(effectiveAlias)
        let keyPick = kp !== undefined ? kp.pick() : null
        if (kp !== undefined && keyPick === null) {
          drop('rate-limited')
          audit.write({ event: 'REQUEST', outcome: 'KEY_POOL_EXHAUSTED', upstream: effectiveAlias, identity, priority, queuedMs, ...roleField })
          writeFrame(res, { status: 503, code: 'UPSTREAM_FAILED', detail: `upstream ${effectiveAlias} key pool exhausted (all keys cooling down or disabled, §29.4-15)` })
          return
        }
        // §14.1 per-upstream Gate1 覆盖：upstream.retry 在场时逐请求解析；域机检
        // （§5.12/§5.13）在此处，越界配置 throw → HANDLER_ERROR（启动即消费路径，
        // 不满足「绝不静默钳制」的相反面）。无覆盖时与旧行为逐位一致。
        const retryPolicy = resolveRetryPolicy(effectiveUpstream.retry, {
          maxRetries: cfg.retry.gate1MaxAttempts,
          retryableCodes: DEFAULT_RETRYABLE_CODES,
          maxTotalAttempts: cfg.retry.maxTotalAttempts,
        })
        const args = {
          upstream: effectiveUpstream,
          apiKey: keyPick?.value ?? '',
          method,
          targetUrl,
          headers: fwdHeaders,
          body,
          // §6.3（v0.11 中批④）：per-upstream killAfterMs 覆盖（缺省回退全局
          // T2 在途看门狗 gateway.watchdogMs——高-2 批由 deadlineMs 拆分更名）。
          deadlineMs: effectiveUpstream.killAfterMs ?? cfg.gateway.watchdogMs,
          signal: controller.signal,
          // §15-7 响应字节上限（高-1 专项批）：超限中止转发产出 KILLED_OVERSIZE。
          maxResponseBytes: cfg.gateway.maxResponseBytes,
          // §5.2 流式透传红线（高-1 专项批）：SSE 真 pipe——proxy 仅对 isSse+2xx
          // 逐块回调；首块前写头（头定版取 info.headers，已剥 hop-by-hop）。
          // 透出动作只写不收尾（res.end 由终态收口统一做）；回调抛错在 proxy
          // 侧已吞（不影响上游 drain）。非 SSE / 非 2xx 恒不走此回调。
          onChunk: (chunk: Buffer, info: { status: number; headers: Record<string, string> }) => {
            if (!res.headersSent) res.writeHead(info.status, info.headers)
            res.write(chunk)
          },
        }
        // watchdog 用 race 而非只靠 abort：契约允许 proxy 不因 signal 提前返回
        // （§6：signal 只是 clientGone 标记），超时判决权在协调器侧。
        // 内层循环 = §29.4-15 auth failover：401/403 → 停用该 key、换下一可用
        // key 于同一 slot 内重发（Gate1 之外、不重新排队；有界 = 可用 key 数，
        // 全部换尽则把 401/403 照常透传给客户端）。
        // AG-7 终态收口：killTimer（proxy 侧，同用 args.deadlineMs）与 watchdog
        // race 同刻竞速，killed=true = 请求已被 destroy——无论 race 谁先出结果，
        // 终态统一按 §6.3 WATCHDOG 504 收场（finishWatchdog）；fwdP 已由 proxy
        // killed 终止 Gate1 重试，不再有第二发（计费泄漏闭合）。
        const finishWatchdog = (): void => {
          drop('timeout-kill')
          audit.write({ event: 'REQUEST', outcome: 'WATCHDOG', upstream: effectiveAlias, identity, priority, queuedMs, deadlineMs: args.deadlineMs, ...roleField })
          writeFrame(res, { status: 504, code: 'WATCHDOG', detail: `request exceeded watchdogMs=${args.deadlineMs} (T2${effectiveUpstream.killAfterMs !== undefined ? ', per-upstream killAfterMs' : ''})` })
        }
        let r
        for (;;) {
          args.apiKey = keyPick?.value ?? ''
          const fwdP = proxyMod.forwardWithRetry(args, retryPolicy.maxRetries, { retryableCodes: retryPolicy.retryableCodes })
          try {
            const winner = await Promise.race([
              fwdP.then((v) => ({ kind: 'result' as const, v })),
              delayUnref(args.deadlineMs).then(() => ({ kind: 'watchdog' as const })),
            ])
            if (winner.kind === 'watchdog') {
              void fwdP.catch(() => { /* 后台转发结果丢弃 */ })
              finishWatchdog()
              return
            }
            r = winner.v
            if ((r as import('../kernel/proxy.js').ForwardResultDetail).killed === true) {
              // killTimer 微早于 race 定时器：result 形态到手但请求已被 destroy
              //（502/空体的 killed 载荷对客户端无意义）——按 WATCHDOG 同款收场，
              // 不走 5xx 透传/escalate（§6.3 kill 归因；请求已超 T2，重发无意义）。
              finishWatchdog()
              return
            }
          } catch (e) {
            const frame = frameOf(e)
            drop(frame ? outcomeOfCode(frame.code) : 'rate-limited')
            // AG-26：GATE1_EXHAUSTED = 传输层耗尽（连接未成，无交付）→ break 事实。
            if (frame?.code === 'GATE1_EXHAUSTED') {
              try { ledgerBreak.break(requestId, 'GATE1_EXHAUSTED') } catch { /* 对账面失败不阻断 */ }
            }
            // ---- P2.5 反馈升级：Gate1 重试耗尽（抛出形态）→ 换 big 重发一次 ----
            if (frame?.code === 'GATE1_EXHAUSTED' && tryEscalate()) continue outer
            if (frame) {
              audit.write({ event: 'REQUEST', outcome: frame.code, upstream: effectiveAlias, identity, priority, queuedMs })
              writeFrame(res, frame)
              return
            }
            throw e
          }
          if ((r.status === 401 || r.status === 403) && kp !== undefined && keyPick !== null) {
            kp.onAuthFailure(keyPick.name)
            const next = kp.pick()
            if (next !== null && next.value !== keyPick.value) {
              audit.write({ event: 'KEY_FAILOVER_RETRY', upstream: effectiveAlias, from: keyPick.name, to: next.name })
              keyPick = next
              continue
            }
          }
          break
        }

        // ---- 429：三态协调（§19/§5.12，v0.9.0；不走 Gate1 计数，归因与处置
        // 两通道分离 §5.5/§5.7）——absorb 立即重排队 / park 冷却门重入队排队消化 /
        // passthrough 队列将满透传。决策器异常时回退旧两态口径（预算内吸收、
        // 耗尽透传），绝不因调度核故障放大为客户端可见失败。
        if (r.status === 429) {
          // §29.4-15 per-key 429：该 key 进冷却并轮转首选（单 key 退化为仅事件）。
          if (kp !== undefined && keyPick !== null) kp.onRateLimited(keyPick.name)
          // Retry-After 优先取 proxy 层已解析值（支持 HTTP-date 形态），
          // 本地秒数解析仅作兜底。
          const detail = r as { retryAfterMs?: number | null }
          const retryAfterMs = typeof detail.retryAfterMs === 'number'
            ? detail.retryAfterMs
            : parseRetryAfterMs(r.headers)
          let decision: Absorb429Decision
          try {
            decision = scheduler.absorb429(effectiveAlias, retryAfterMs, {
              headers: r.headers,
              bucketBottomed: scheduler.isBucketBottomed(effectiveAlias),
              attemptsUsed: attempts429, // §19：每请求 429 预算由网关传入，调度核不自己数
              absorbMax: cfg.retry.absorb429Max,
            })
          } catch {
            decision = attempts429 < cfg.retry.absorb429Max
              ? { action: 'absorb', parkMs: null, surfacedRetryAfterMs: null }
              : { action: 'passthrough', parkMs: null, surfacedRetryAfterMs: retryAfterMs }
          }
          if (decision.action === 'absorb') {
            attempts429++
            scheduler.events.emit('status429', {
              id: requestId, upstream: effectiveAlias, action: 'absorbed',
              domain: decision.domain ?? 'unclassified', attempt: attempts429, retryAfterMs,
              identityKey: identity, identityMode: identityModeOf(identity),
            })
            drop('rate-limited')
            audit.write({ event: '429_ABSORB', upstream: effectiveAlias, attempt: attempts429, retryAfterMs: retryAfterMs ?? null })
            continue // 吸收：退回队首重排队（无冷却门）
          }
          if (decision.action === 'park') {
            // §19 park 档：notBefore 冷却门重入队排队消化（等待仍受 deadline/T1
            // 硬顶兜底——parked item 真死由 ADMISSION/QUEUE_TIMEOUT 收）。
            const parkMs = decision.parkMs ?? 500
            scheduler.events.emit('status429', {
              id: requestId, upstream: effectiveAlias, action: 'parked',
              ...(decision.domain !== undefined ? { domain: decision.domain } : {}),
              attempt: attempts429, retryAfterMs: parkMs,
              identityKey: identity, identityMode: identityModeOf(identity),
            })
            drop('rate-limited')
            audit.write({ event: '429_PARK', upstream: effectiveAlias, attempt: attempts429, retryAfterMs: retryAfterMs ?? null, parkMs })
            requeueNotBefore = Date.now() + parkMs // 下一轮 acquire 携带 notBefore
            continue
          }
          // passthrough 档：surfaced Retry-After = max(上游头, 熔断开闸剩余冷却)
          //（§19「≥ 当前冷却窗口」；两者皆缺 → null = 不带头，与既有形态一致）。
          const surfaced = decision.surfacedRetryAfterMs
          scheduler.events.emit('status429', {
            id: requestId, upstream: effectiveAlias, action: 'passthrough',
            ...(decision.domain !== undefined ? { domain: decision.domain } : {}),
            attempt: attempts429, retryAfterMs: surfaced,
            identityKey: identity, identityMode: identityModeOf(identity),
          })
          drop('rate-limited')
          const headers: Record<string, string> = { 'content-type': 'application/json' }
          if (surfaced !== null) headers['retry-after'] = String(Math.max(1, Math.ceil(surfaced / 1000)))
          res.writeHead(429, headers)
          res.end(r.body)
          audit.write({ event: 'REQUEST', outcome: '429-passthrough', upstream: effectiveAlias, identity, priority, queuedMs, attempts429, ...roleField })
          return
        }

        // ---- P2.5 反馈升级：Gate1 终态 5xx（返回形态）→ 换 big 重发一次 ----
        // AG-3：drop 必须先于升级生效（对齐 Gate1 抛出形态的正确顺序）——
        // commitEscalate 会改写 effectiveAlias，drop 若在其后会把本轮坑位的
        // release 记到新 alias（big busy 计负、little busy 永漏）。决策先行
        // 保证「确定升级才提前释放」：升级不可行时不提前 drop，落回正常回写
        // 路径按 fwdDetail 补终态记账（行为与原实现逐位一致，不重复释放）。
        if (r.status >= 500) {
          const esc = escalateTarget()
          if (esc !== null) {
            drop('upstream-5xx')
            commitEscalate(esc)
            continue
          }
        }

        // ---- §5.5 通道二采样 + 正常回写（终态反馈按状态分类，§5.7）----
        const fwdDetail = r as import('../kernel/proxy.js').ForwardResultDetail
        scheduler.reportLatency(effectiveAlias, fwdDetail.isSse === true
          ? { ttftMs: fwdDetail.tap?.ttfbMs ?? null, streaming: true }
          : { ttftMs: typeof fwdDetail.serviceMs === 'number' ? fwdDetail.serviceMs : null, streaming: false })
        // usage meta（telemetry-notes §2.2）：usage 事件 = 每 ok 请求恰一条；
        // ttftMs 与 reportLatency 同源（tap.ttfbMs ?? serviceMs）。
        // 高-1 专项批：errorCode 在场（KILLED_OVERSIZE / piped 断流 PRIMITIVE_BROKEN）
        // 时反馈分类按契约码走（均归 gate2-broken，不喂 AIMD 拥塞通道）。
        drop(fwdDetail.errorCode != null ? outcomeOfCode(fwdDetail.errorCode)
          : r.status >= 500 ? 'upstream-5xx' : r.status >= 400 ? 'rate-limited' : 'ok', {
          stream: fwdDetail.isSse === true,
          usage: fwdDetail.canonical ?? null,
          usagePresent: fwdDetail.usagePresent === true,
          vendor: fwdDetail.vendor ?? 'unknown',
          ttftMs: fwdDetail.isSse === true
            ? (fwdDetail.tap?.ttfbMs ?? null)
            : (typeof fwdDetail.serviceMs === 'number' ? fwdDetail.serviceMs : null),
          simCache: fwdDetail.simCache ?? null,
        })
        // ---- 高-1 专项批收口：① SSE 已 pipe（块已随上游首字节透出）——本层只
        // 收尾（终态帧已由 proxy 附流内），绝不重写头/体；② 缓冲路径超限——
        // 按契约出 502 KILLED_OVERSIZE 错误帧（§5.12 风格，writeFrame 统一码头）。
        if (fwdDetail.piped === true) {
          if (!res.writableEnded) res.end()
          if (dedupLeader !== null) { dedupLeader.settle(); dedupLeader = null } // 流式非 leader，防御性归位
          audit.write({
            event: 'REQUEST',
            outcome: fwdDetail.errorCode ?? 'ok',
            upstream: effectiveAlias,
            status: r.status,
            identity,
            priority,
            queuedMs,
            bytes: fwdDetail.tap?.bytes ?? 0,
            stream: true,
            ...(fwdDetail.oversize === true ? { oversize: true, maxResponseBytes: cfg.gateway.maxResponseBytes } : {}),
          })
          return
        }
        if (fwdDetail.errorCode != null && fwdDetail.oversize === true) {
          const code = fwdDetail.errorCode
          audit.write({
            event: 'REQUEST',
            outcome: code,
            upstream: effectiveAlias,
            status: r.status,
            identity,
            priority,
            queuedMs,
            oversize: true,
            maxResponseBytes: cfg.gateway.maxResponseBytes,
          })
          writeFrame(res, { status: FRAME_STATUS[code] ?? 502, code, detail: fwdDetail.error ?? code })
          return
        }
        if (clientGone) { audit.write({ event: 'REQUEST', outcome: 'client-gone', upstream: effectiveAlias, priority, queuedMs }); return }
        const outHeaders: Record<string, string> = { ...r.headers }
        if (!Object.keys(outHeaders).some((k) => k.toLowerCase() === 'content-type')) {
          outHeaders['content-type'] = 'application/json'
        }
        res.writeHead(r.status, outHeaders)
        res.end(r.body)
        // §29.4-14：leader 终态回放（2xx/3xx/4xx 确定性响应；429 透传/watchdog/
        // 错误帧路径不经过此处，follower 走 fail-open 自转发）。
        if (dedupLeader !== null) {
          dedupLeader.settle({ status: r.status, headers: r.headers, body: r.body })
          dedupLeader = null
        }
        // v0.20.1 BUG-3：审计 outcome 按状态分类（同族分类：drop() 侧 4xx 计
        // 'rate-limited'，终态透传侧细分 'upstream-4xx'；E11 只 filter 'ok'
        // 不受影响，消费方枚举 outcome 词表时需含两词）——5xx 透传/4xx 透传
        // 不再计 'ok'（E11 对账 filter outcome==='ok' 不再把失败计成功；status
        // 字段本就在案，outcome 补机器可读分类）。
        audit.write({ event: 'REQUEST', outcome: r.status >= 500 ? 'upstream-5xx' : r.status >= 400 ? 'upstream-4xx' : 'ok', upstream: effectiveAlias, status: r.status, identity, priority, queuedMs, bytes: r.body.length, ...roleField })
        return
      } catch (e) {
        const frame = frameOf(e)
        drop(frame ? outcomeOfCode(frame.code) : 'rate-limited')
        if (!frame) {
          // fail-open（§12.4 模式一）：调度子系统异常 → 直通转发，宁超发不卡死。
          // borrow 已随上方 drop 归还（本分支先 drop 再转发，§5.8.2 离场即还）——
          // fail-open 绕过调度准入，不占用借用语义。
          audit.write({ event: 'FAIL_OPEN', upstream: effectiveAlias, error: String((e as Error)?.message ?? e) })
          await forwardFailOpen(res, effectiveUpstream, apiKeyOf(effectiveUpstream) ?? '', method, rest, body)
          return
        }
        audit.write({ event: 'REQUEST', outcome: frame.code, upstream: effectiveAlias, identity, priority, queuedMs })
        writeFrame(res, frame)
        return
      }
    }
  }

  /** fail-open 直通（最小转发；不占 slot、不重试；带 X-AgentOS-Mode 码头）。 */
  async function forwardFailOpen(
    res: ServerResponse,
    upstream: UpstreamConfig,
    apiKey: string,
    method: string,
    rest: string,
    body: Buffer,
  ): Promise<void> {
    if (res.headersSent || res.writableEnded) return
    try {
      const target = new URL(upstream.baseUrl)
      const r = await proxyMod.forwardOnce({
        upstream,
        apiKey,
        method,
        targetUrl: `${target.protocol}//${target.host}${upstreamPathOf(upstream, rest)}`,
        headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
        body,
        deadlineMs: 600_000,
      })
      if (res.headersSent || res.writableEnded) return
      res.writeHead(r.status, {
        'content-type': r.headers['content-type'] ?? 'application/json',
        'x-agentos-mode': 'fail-open',
      })
      res.end(r.body)
    } catch (e) {
      if (res.headersSent || res.writableEnded) return
      writeFrame(res, { status: 502, code: 'UPSTREAM_FAILED', detail: `fail-open forward failed: ${String((e as Error)?.message ?? e)}` })
    }
  }

  // ---- listen（F4 TOCTOU：EADDRINUSE 二次探活 5×100ms）----
  const listening = await new Promise<'listening' | 'client'>((resolve, reject) => {
    const onError = async (err: NodeJS.ErrnoException): Promise<void> => {
      if (err.code !== 'EADDRINUSE') { reject(err); return }
      for (let i = 0; i < 5; i++) {
        await delay(100)
        const again = await probeExisting(cfg.port)
        if (again?.kind === 'ours') {
          server.close()
          audit.write({ event: 'client-mode-after-addrinuse', port: cfg.port })
          resolve('client')
          return
        }
      }
      reject(err)
    }
    server.once('error', (err) => { void onError(err) })
    server.listen(cfg.port, HOST, () => resolve('listening'))
  })

  if (listening === 'client') {
    clearInterval(healthTimer)
    try { scheduler.dispose() } catch { /* 忽略 */ }
    await audit.dispose().catch(() => { /* 忽略 */ })
    // v0.12.0：client 态（复用既有网关）无服务器可开关——setEnabled 空操作、
    // isEnabled 恒 true（本进程无 disabled 旗标；真开关在 primary 实例）。
    return {
      port: cfg.port,
      mode: 'client',
      close: async () => { /* 复用既有网关 */ },
      setEnabled(_v: boolean): void { /* client 态无本地服务器：no-op（真开关在 primary 实例） */ },
      isEnabled(): boolean { return true },
    }
  }

  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : cfg.port
  audit.write({ event: 'listening', port: actualPort, mode: cfg.gateway.mode })

  // ---- admin token 自曝 + 落盘（v0.20.1 D2b：已确认 primary 才执行）----
  // AG-13：① POSIX mode 0600 在 Windows 被 libuv 忽略（文件保护实际依赖目录
  // ACL——logDir 惯例位于用户/配置目录，继承用户级 ACL）；② logDir 缺省时不再
  // 回退 process.cwd()（网关可能被任意 cwd 启动，token 文件会污染业务目录）——
  // 缺省只走 stderr 自曝（§14.2 的机器可读通道不受影响）。
  if (cfg.adminToken === undefined && process.env.AGENTOS_ADMIN_TOKEN === undefined) {
    process.stderr.write(`[agentos] admin token (auto-generated): ${adminToken}\n`)
    if (cfg.logDir !== undefined) {
      try {
        await writeFile(join(cfg.logDir, 'gateway-token.txt'), adminToken + '\n', { encoding: 'utf8', mode: 0o600 })
      } catch { /* 运行目录不可写时仅 stderr */ }
    }
  }

  // ---- §29.4-13 容量探测（默认 off；boot 期外部副作用交运维显式开启）----
  // fire-and-forget：绝不阻塞就绪、绝不 throw（探测失败回退经验初值，§29.4-13）。
  // 本批只落 probes 视图 + PROBE 审计行，不回写 AIMD 初始 sem（应用策略随 E15 校准）。
  if (cfg.capacityProbe.enabled) {
    void (async () => {
      for (const [alias, u] of Object.entries(cfg.upstreams)) {
        const key = apiKeyOf(u) ?? ''
        const result = await probeMod.probeCapacity({
          baseUrl: u.baseUrl,
          requests: cfg.capacityProbe.requests,
          timeoutMs: cfg.capacityProbe.timeoutMs,
          intervalMs: cfg.capacityProbe.intervalMs,
          ...(key !== '' ? { apiKey: key } : {}),
          ...(cfg.capacityProbe.model !== undefined ? { model: cfg.capacityProbe.model } : {}),
          ...(cfg.capacityProbe.chatPath !== undefined ? { chatPath: cfg.capacityProbe.chatPath } : {}),
        })
        probeResults.set(alias, result)
        audit.write({
          event: 'PROBE', upstream: alias, ok: result.ok,
          rttP50Ms: medianOf(result.rttMs),
          ttftP50Ms: result.ttftMs !== null ? medianOf(result.ttftMs) : null,
          suggestedSem: result.suggestedSem,
          error: result.error ?? null,
        })
        if (cfg.capacityProbe.intervalMs > 0) await delay(cfg.capacityProbe.intervalMs)
      }
    })().catch(() => { /* 探测绝不反噬启动 */ })
  }

  return {
    port: actualPort,
    mode: 'primary',
    close: disposeAll,
    telemetry: { events: scheduler.events },
    // v0.20.1 C-1/D2a：生效 admin token 回灌壳层（壳层用它挂载 taskmgr 三路由的
    // Bearer 鉴权——此前生成态 token 只落 stderr+文件、cfg.adminToken 仍 undefined，
    // taskmgr 路由以「未配 token = 不鉴权」缺省裸奔）。配置态（cfg/env 提供）原样
    // 回传；client 模式不生成也不回传（字段缺席）。
    adminToken,
    // §29.4-2 预算准入闸门 seam（v0.9.0）：壳层注入/拆除身份级预算闸。
    setAdmissionGate(gate: AdmissionGate | undefined): void {
      admissionGate = gate
    },
    // §29.4-16 热切扩展 seam（v0.10.0 契约桩）：壳层注册自定义热切键——写同一
    // 注册表，注册即入白名单（路由拒绝文案为注册表实时清单，不会漂移）。
    registerAdminApplier(key: string, fn: (v: unknown) => void): void {
      adminConfigAppliers.set(key, fn)
    },
    // v0.12.0 管理员开关 seam：壳层/面板经此启停（off = 拒新调度 503
    // GATEWAY_DISABLED，在途跑完；与 setEnabled(false) 等价的热切口在
    // gateway.enabled admin 键，双口写同一 disabled 旗标与审计事件）。
    setEnabled(v: boolean): void {
      const next = v !== false
      if (disabled === !next) return
      disabled = !next
      audit.write({ event: 'GATEWAY_TOGGLE', enabled: next, via: 'shell' })
    },
    isEnabled(): boolean {
      return !disabled
    },
    // v0.14.0 面板调参桥：进程内直调 applier 注册表（/scheduler/admin/config 同款
    // 语义——逐键 try/catch、单键拒绝不影响他键、ADMIN_CONFIG 审计行）。挂载态
    // 缺省不配 adminToken，HTTP admin 401；面板运行时调参走此口免 HTTP 免 token。
    adminApply(entries: Record<string, unknown>): { applied: string[]; rejected: Record<string, string> } {
      const applied: string[] = []
      const rejected: Record<string, string> = {}
      for (const [k, v] of Object.entries(entries)) {
        const fn = adminConfigAppliers.get(k)
        if (fn === undefined) { rejected[k] = `not in whitelist（白名单：${[...adminConfigAppliers.keys()].sort().join('/')}）`; continue }
        try { fn(v); applied.push(k) } catch (e) { rejected[k] = String((e as Error)?.message ?? e) }
      }
      audit.write({ event: 'ADMIN_CONFIG', applied, rejected, via: 'shell-bridge' })
      return { applied, rejected }
    },
    // v0.14.0 面板调参读面：热切键现值（scheduler.adminConfigSnapshot 含 rpm 现值）
    adminSnapshot(): Record<string, unknown> {
      return { enabled: !disabled, ...scheduler.adminConfigSnapshot() }
    },
  }
}
