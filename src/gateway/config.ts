/**
 * config.ts — §14 配置归一（normalizeConfig / defaultConfig + 响亮忽略通道）。
 *
 * 从 gateway/core.ts 拆出（v0.20.7 结构批）：core 保留启动与请求协调，本文件
 * 只管「宿主传入的 partial config → 形状/域校验后的 GatewayConfig」。
 * gateway/core.ts 对本文件两个导出做再导出，维持 dist/gateway/core.js 既有
 * API 面（tests / selfcheck / standalone CLI 直引不变）。
 */
import type { GatewayConfig, UpstreamConfig, UpstreamRetryOverride } from '../types.js';
import { intOr } from '../util/num.js';

/** unknown → 可索引记录形状判定（normalizeConfig 逐键取值的前置闸；core 探活/转发侧共用）。 */
export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * normalizeConfig 响亮忽略通道（v0.11 中批④；P3-11 措辞对齐实况）：**仅 §14.1
 * 「响亮忽略型」清单内**的非法值逐键 stderr 告警后忽略（回退全局缺省，绝不静默
 * 钳制、也绝不拒启）——budget.* 限额组逐键 + budgetEnforce + upstreams.<id> 的
 * baseConcurrency/killAfterMs/drainMs 形状域与越界交叉校验。**其余键（mode/
 * queueDeadlineMode/rpm 等 15+ 键）非法值走 intOr/strOr 宽解析静默回缺省、无告警**
 * （DESIGN §14.1 有意收窄：stderr 告警面只保留预算/上游行为键，防误配刷屏）；
 * 拒启仅保留给跨键不变量机检（§14.1 机检清单五条）。
 */
function warnConfig(msg: string): void {
  try { process.stderr.write(`agentos config: ${msg}\n`) } catch { /* 忽略 */ }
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

/** §14 默认（缺省）配置，测试与文档引用用。 */
export function defaultConfig(): GatewayConfig {
  return normalizeConfig({})
}
