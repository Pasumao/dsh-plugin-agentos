/**
 * index.ts — dsh-plugin-agentos 插件壳 v2：buildSys 总接线（设计书 §13.1/§13.2）。
 *
 * v0.7.0 起在 P1 网关壳之上总装全部子系统（每件独立 try/catch fail-open，§12.4
 * ——任一子系统失败降级为 status 红灯 + stderr，绝不炸宿主）：
 *   1. 网关内核（v1 原样）——startGateway + /agentos/status 诊断路由；
 *   2. 数据内核三桥（§29.4 P8 壳层桥接）——gw.telemetry.events 八事件 →
 *      AgentosBus 'gateway' 频道全量镜像；admission admitted → DeliveryLedger.
 *      commit / usage → deliver / left broken → break（§29.4-4 对账三事实）；
 *      usage canonical → BudgetManager.record（§17 权重记账，taskId=身份键）+
 *      budget.check 影子闸门（§29.4-2，只告警不拦截：超限上升沿恰一次发
 *      bus 'budget':'near-limit' + BUDGET_WARN 壳层审计行 + stderr）+ 预算
 *      准入闸门（v0.9.0 §29.4-2 enforce 态：budgetEnforce=true 才经
 *      StartedGateway.setAdmissionGate 注入，超限停准入 503 BUDGET_BLOCKED
 *      宁停不超 + 每次拦截 BUDGET_BLOCK 审计行；缺省 false 不安装，行为与
 *      影子期逐位一致）；红灯判据（§29.4-18）：
 *      admission timeout/backpressure 且 sess: 身份 → RedLightBoard.mark；
 *   3. mem 池注册表（§9.4）——按会话 cwd 惰性建池（root=<cwd>/.agent-mem），
 *      配额取 §14.1 mem 归一键；scratchJobsDir 供 console jobsDirOf（seam）；
 *   4. 工具注册（§9.2/§8.1 壳后半）——ctx.tools.register 原始 definition 形状，
 *      mem＿＊ 九件即刻注册；console＿＊ 随 console 子系统（feat/p4-console 合并）；
 *   5. steer 回投（§8.3）——console 完成回调 → agents.get(sessionId).steer
 *      （v4 source 'plugin:dsh-plugin-agentos'），会话已归档自动降级；
 *   6. workspace 生命周期（§8.2 F12/§9.3-3）——session-activity 上报在途 job
 *      （互锁，返回形状 E13 真机核验）；session-stop → console 收尾 + mem
 *      gcSession 整空间清扫（「归档即释放」实现点）；
 *   7. 任务管理器（§10）——TaskPublisher 六源聚合 + 1s tick（无订阅者 5s 降频）
 *      + /agentos/tasks{,/stream,/action} 三路由（Bearer=cfg.adminToken）；
 *      动作面：kill-subagent 借 agents 句柄 cancel（best-effort）；中断/暂停受理
 *      的 §6 pendingSignal 语义随 E13 真机核验接线（现为明确 reason 的 ok:false）；
 *   8. C7 哨兵（§29.3）——五项核对（防抖/去重/恢复），告警走 stderr + 总线
 *      'sentinel' 频道（dsh-notify 通道随 P3 接管之日接线）；instance-count
 *      为真核对（checkInstanceCount 周期探活 §5.9，v0.7.1 收口批去恒真桩）；
 *   9. AGENTS 纪律段（§30-P3）——enforce 才经 ctx.systemPrompt.section 注入；
 *  10. /agentos/status 扩展：subsystems 视图（各子系统存活/水位/订阅数）。
 *
 * 可选依赖纪律（2026-10-11 实炸教训）：cordis 4 ctx 是代理——未进 inject 的
 * 服务属性访问直接抛 without-inject。本壳 inject 保持为空，一切服务经
 * ctx.get(name) 探测（无提供方得 undefined，子系统跳过）；事件用 ctx.on
 *（cordis 事件 API 不属于服务，dsh-notify 同款先例）。
 */
import { request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { defaultConfig, HEALTH_PATH, normalizeConfig, PLUGIN_ID, startGateway, VERSION } from './gateway/core.js'
import type { GatewayConfig, StartedGateway } from './types.js'
import type { AdmissionGate, AdmissionGateContext, AdmissionGateVerdict } from './types.js'
import { AgentosBus } from './governance/events.js'
import { BudgetManager, DEFAULT_USAGE_WEIGHTS, msUntilLocalDayReset } from './governance/budget.js'
import type { UsageWeights } from './governance/budget.js'
import { DeliveryLedger } from './governance/reconcile.js'
import { AuditLog } from './governance/stats.js'
import { MemPool } from './mem/pool.js'
import { ConsoleHost } from './console/host.js'
import { ShellLedger } from './console/ledger.js'
import { RedLightBoard } from './taskmgr/redlight.js'
import { TaskPublisher } from './taskmgr/publisher.js'
import { createTasksRoutes, eqConstantTime, hostIsLoopback } from './taskmgr/route.js'
import { normalizeSchedulerStats } from './taskmgr/normalize.js'
import { TokenAttributor } from './taskmgr/attribute.js'
import type { AttributionSnapshot } from './taskmgr/attribute.js'
import { TASKS_PATH, TASKS_STREAM_PATH, TASKS_ACTION_PATH } from './taskmgr/types.js'
import type { TaskActionRequest, TaskActionResult, TaskSources, TaskSessionSeed, TaskConsoleSeed } from './taskmgr/types.js'
import { Sentinel, checkInstanceCount } from './governance/sentinel.js'
import { buildDisciplineSection } from './governance/discipline.js'
import { isSafeUpstreamAlias } from './upstream/routes.js'
import { applyPatchTo, loadUpstreamOverride, mergeUpstreamOverride, overridePath, sanitizePatch, saveUpstreamOverride, upstreamDetails, validateEntry } from './upstream/upstream-admin.js'
import type { UpstreamPatch } from './upstream/upstream-admin.js'
import { loadMixState, mixOverridePath, mergeMixImport, saveMixState, sanitizeModels, MIX_DEFAULT_CONCURRENCY, MIX_MAX_CONCURRENCY, MIX_PROVIDER_ID } from './mix/store.js'
import { MixScheduler } from './mix/scheduler.js'
import { createMixAdapter } from './mix/adapter.js'
import type { DshLlmRuntime, LlmRuntimeFace } from './mix/adapter.js'
import type { MixStatusView } from './mix/types.js'
import { createMemTools } from './tools/mem-tools.js'
import { createConsoleTools } from './tools/console-tools.js'
import { steerCompletion, createArchiveWiring } from './tools/lifecycle.js'
import type { SteerPayload } from './tools/lifecycle.js'
import type { RawToolDef } from './tools/types.js'
import { MODULE_NAMES, isModuleName, loadModuleStates, saveModuleStates } from './governance/modules.js'
import type { ModuleName, ModulesStore } from './governance/modules.js'

export { defaultConfig, HEALTH_PATH, normalizeConfig, PLUGIN_ID, startGateway, VERSION } from './gateway/core.js'
export type { AdmissionGate, AdmissionGateContext, AdmissionGateVerdict, GatewayConfig, StartedGateway } from './types.js'

export const name = PLUGIN_ID
/** 可选依赖一律 ctx.get 探测（inject 置空——见文件头「实炸教训」）。 */
export const inject: readonly string[] = []

/** 允许宿主注入的最小结构面（cordis WebRoute 等价）。 */
export interface WebRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

export interface WebServerService {
  register(route: WebRoute): () => void
}

/** cordis Context 消费面：effect + get（可选服务探测）+ on（事件订阅）+ inject（晚激活等挂）。 */
export interface HostContext {
  effect(callback: () => void | Promise<void> | (() => unknown) | Promise<() => unknown>): unknown
  get(name: string): unknown
  /** cordis 事件订阅（返回退荐函数；事件不属于服务，无需 inject——dsh-notify 先例）。 */
  on(event: string, listener: (payload: unknown) => unknown): unknown
  /**
   * cordis 运行时注入（ephemeral fiber）：deps 全部可用后回调一次；服务一直缺席
   * 则回调永不执行（不炸宿主）。用于「服务晚于本壳激活」的急挂型子系统。
   */
  inject?(deps: readonly string[], callback: () => void): unknown
}

/** 诊断端点路径（宿主 webServer 侧；不在 dsh 认证墙内——AG-4 起自带三档读面闸，token 段仅对持有效秘密的请求方披露）。 */
export const STATUS_PATH = '/agentos/status'

const stderr = (line: string): void => { process.stderr.write(`[agentos] ${line}\n`) }

/** 拉网关 JSON 端点（GET，可选 Bearer），失败归一 null。导出供单测注入断连假件（AG-10）。 */
export function fetchJson(port: number, path: string, token?: string, timeoutMs = 1500): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        timeout: timeoutMs,
        headers: typeof token === 'string' && token !== '' ? { authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) }
          catch { resolve(null) }
        })
        // AG-10：响应开始后 socket 中断走**响应对象**的 'error'（Node http 语义）
        // ——无监听即向宿主进程抛未捕获 'error' 事件 = uncaughtException。dispose
        // 期间 g.close() 与在途健康检查天然构成断连窗口，命中即崩宿主。resolve 幂等
        //（Promise 首次生效），与 end/timeout 路径竞态无害。
        res.on('error', () => resolve(null))
      },
    )
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
    req.end()
  })
}

// ---------- loop-lag 单项核对（sentinel 哨兵用，v0.10.0 换数据源） ----------

/** loop-lag E8 阈值（health self.p95 上限，ms）——哨兵口径原样保留（本批只换数据源不换阈值）。 */
export const LOOP_LAG_P95_MAX_MS = 250

/**
 * loop-lag 单项核对工厂（v0.10.0 审计欠账销账：旧实现读不存在的 `/scheduler/self`
 * 恒 null → 恒报「loop lag unknown」→ E8 阈值告警永不出）。改读 health 端点
 * （HEALTH_PATH，无需 token——壳层 gatewayHealth 项同款先例）：health 响应的
 * `self` 字段 = SelfHealth snapshot（`p50/p95/p99` 直通，gateway.ts health 路由
 * 既有形状）。语义：
 *   - 网关缺席（portOf → null）→ ok（'gateway absent'，维持原口径）；
 *   - 取到 p95 数 → 与 E8 阈值比对（超阈 ok:false「建议 standalone」）；
 *   - 取不到（fetch 失败 / self 缺失 / p95 非有限数）→ **无法判定不误报**
 *     （ok:true + unknown detail——沿用 instance-count 探活失败同款纪律）。
 * fetch 注入 seam 供单测假件零网络；生产缺省壳层 fetchJson。
 */
export function createLoopLagCheck(deps: {
  /** 取当前网关端口；null = 网关缺席（降级态）。 */
  portOf: () => number | null
  /** health JSON 拉取（缺省壳层 fetchJson；单测注入假件）。 */
  fetch?: (port: number, path: string) => Promise<Record<string, unknown> | null>
}): () => Promise<{ ok: boolean; detail: string }> {
  const fetchJsonLike = deps.fetch ?? ((port: number, path: string) => fetchJson(port, path))
  return async (): Promise<{ ok: boolean; detail: string }> => {
    const port = deps.portOf()
    if (port === null) return { ok: true, detail: 'gateway absent' }
    const h = await fetchJsonLike(port, HEALTH_PATH)
    const lag = (h?.['self'] as Record<string, unknown> | undefined)?.['p95']
    if (typeof lag !== 'number' || !Number.isFinite(lag)) {
      return { ok: true, detail: 'loop lag unknown (health self.p95 unavailable)' }
    }
    return lag <= LOOP_LAG_P95_MAX_MS
      ? { ok: true, detail: `loop p95 ${lag.toFixed(1)}ms` }
      : { ok: false, detail: `loop p95 ${lag.toFixed(1)}ms > ${LOOP_LAG_P95_MAX_MS}ms（E8 阈内建议 standalone）` }
  }
}

// ---------- 宿主服务结构面（全部可选；ctx.get 探测） ----------

interface ToolsService {
  register(def: RawToolDef): unknown
}
interface SystemPromptService {
  section(s: { name: string; order: number; text: string }): unknown
}
/** dsh agents 注册表消费面（steer 回投/结束子会话；方法级防御）。 */
interface AgentsService {
  get(id: string): { steer(message: unknown): unknown; cancel?(cause?: unknown, opts?: unknown): unknown } | undefined
  list?(): Array<Record<string, unknown>>
}
/** dsh sessionQuery 消费面（§10.1 会话行；字段级防御）。 */
interface SessionQueryService {
  listSessions(): Promise<Array<Record<string, unknown>>>
  /** 批量标题折叠（v0.12.0 可视化批：面板人读标题；缺席 = 回退名，不报错）。 */
  readTitleSnapshots?(sessionIds: readonly string[]): Promise<Array<Record<string, unknown>>>
}

/** 从杂形会话/agent 记录里抠会话 id（E13 前字段名防御）。 */
function sessionIdLike(o: unknown): string | null {
  if (o === null || typeof o !== 'object') return null
  const r = o as Record<string, unknown>
  const direct = r.sessionId ?? (r.header as Record<string, unknown> | undefined)?.id ?? r.id
  return typeof direct === 'string' && direct !== '' ? direct : null
}

// ---------- §29.4-2 预算准入闸门（v0.9.0 enforce 态，壳层侧） ----------

/**
 * budgetEnforce 开关解析（缺省 false = 影子只告警，行为零变化）。布尔解析从宽
 * （queueDeadlineMode 三元先例的布尔版）：`true` / `'true'` → on，其余——含
 * 键缺失、false、'false'、'1'、1——一律 off（宁可不拦，不可误拦）。客户端配置
 * 表单说明：`budgetEnforce`（boolean，缺省 false）——「预算准入拦截开关：开启后
 * token 预算用尽的身份在网关准入前被拒（503 BUDGET_BLOCKED，Retry-After=到当日
 * 预算窗重置）；关闭则只告警不拦截（影子闸门）」。
 */
export function parseBudgetEnforce(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false
  const v = (raw as Record<string, unknown>)['budgetEnforce']
  return v === true || v === 'true'
}

/** parseBudgetLimits 解析结果：invalid 非空 = 有键被「响亮忽略」（apply 侧统一落 stderr）。 */
export interface ParsedBudgetLimits {
  dayLimitTokens?: number
  taskLimitTokens?: number
  weights?: Partial<UsageWeights>
  invalid: string[]
}

/**
 * budget.* 限额组解析（v0.10.0 契约桩）：顶层键 `budget`（与 budgetEnforce 平级），
 * 形状 { dayLimitTokens?, taskLimitTokens?, weights? }——键名与 BudgetManagerOptions
 * 逐字对齐，零转译。从宽忽略 + invalid 清单，**不拒启**：预算是保护性功能，配置
 * 手滑炸掉插件（网关缺席）违背 §12.4；与 parseBudgetEnforce「宁可不拦、不可误拦」
 * 同哲学（非法 = 不限额，响亮忽略——stderr 告警兜住「配了限额却没拦」的静默失效）。
 *   - budget 缺失 / 非对象（含 null/数组）→ 全不限额，invalid 空（缺省静默零告警）；
 *   - dayLimitTokens/taskLimitTokens：正有限 number → Math.floor（token 为整数）；
 *     显式 null → 不限额（合法的显式关，不算 invalid）；≤0/NaN/Infinity/string/
 *     其他类型 → 忽略（=不限）+ 键名进 invalid（'1' 不做字符串数字化——同
 *     parseBudgetEnforce 拍板：配置手滑不该开出闸）；
 *   - weights：缺失/显式 null → 用默认权重（同 limits 的显式关语义，不算 invalid）；
 *     非对象（含数组）→ 整组忽略 + 'weights' 进 invalid；逐键仅收
 *     DEFAULT_USAGE_WEIGHTS 四键中 number/有限/≥0 者（构造器同款合并语义），非法
 *     值与未知键都以 `weights.<key>` 进 invalid（构造器静默忽略未知键，配置层
 *     响亮忽略防拼写错静默走默认）。
 */
export function parseBudgetLimits(raw: unknown): ParsedBudgetLimits {
  const out: ParsedBudgetLimits = { invalid: [] }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const o = raw as Record<string, unknown>
  const numKey = (key: 'dayLimitTokens' | 'taskLimitTokens', v: unknown): void => {
    if (v === undefined || v === null) return
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      out[key] = Math.floor(v)
      return
    }
    out.invalid.push(key)
  }
  numKey('dayLimitTokens', o['dayLimitTokens'])
  numKey('taskLimitTokens', o['taskLimitTokens'])
  const w = o['weights']
  if (w === undefined || w === null) return out
  if (typeof w !== 'object' || Array.isArray(w)) {
    out.invalid.push('weights')
    return out
  }
  const collected: Partial<UsageWeights> = {}
  for (const [k, v] of Object.entries(w as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && k in DEFAULT_USAGE_WEIGHTS) {
      collected[k as keyof UsageWeights] = v
    } else {
      out.invalid.push(`weights.${k}`)
    }
  }
  if (Object.keys(collected).length > 0) out.weights = collected
  return out
}

/**
 * 闸门安装/拆除出口。打包成对象是因为 ESM 导出绑定只读——tests/p8 换间谍核验
 * 「缺省 off 时 setAdmissionGate 从未被调」（client.js `__internals` 先例）；
 * 生产代码只调用、不重写成员。两动作都 `?.` 防：setAdmissionGate 仅 primary 态
 * 实现，client 模式复用既有网关时缺省（§29.4-2 契约桩）。
 */
export const admissionGateIo = {
  /** 注入闸门（budgetEnforce=true 且网关 primary 就绪后恰一次）。 */
  install(g: StartedGateway, gate: AdmissionGate): void {
    g.setAdmissionGate?.(gate)
  },
  /** 拆除闸门（undefined = 恢复直通；dispose 链在网关 drain 之前调用）。 */
  uninstall(g: StartedGateway): void {
    g.setAdmissionGate?.(undefined)
  },
}

/** 闸门依赖注入面（budget.check 契约原样；audit 取 write 同形即可）。 */
export interface BudgetGateDeps {
  /** 准入判定（壳层传 `budget.check` 的绑定——与影子闸门同一 BudgetManager、同一身份键口径）。 */
  budget: Pick<BudgetManager, 'check'>
  /** 壳层审计（AuditLog 同形，落 agentos-shell.ndjson；测试用捕获桩）。 */
  audit: { write(entry: Record<string, unknown>): void }
  /** 注入时钟（缺省 Date.now；日切毫秒计算用——日语义见 budget.ts）。 */
  now?: () => number
}

/**
 * 影子预算告警通道工厂（§29.4-2 影子态，v0.10.0 从 apply 内联闭包提取为导出件
 * ——注入时钟的日切恢复/闩锁清除可直接单测，接线行为逐位不变）：超限**上升沿**
 * 恰一次发 BUDGET_WARN 壳层审计 + stderr + bus 'budget':'near-limit'；日切回
 * allowed 清闩后可再告（同一上升沿语义）；整体 try/catch fail-open（§12.4）。
 */
export interface ShadowBudgetCheckDeps {
  /** 准入判定（壳层传 `budget.check` 的绑定——与 enforce 闸门同一 BudgetManager）。 */
  budget: Pick<BudgetManager, 'check'>
  /** 壳层审计（AuditLog 同形；测试用捕获桩）。 */
  audit: { write(entry: Record<string, unknown>): void }
  /** 总线出口（壳层传 bus.publish 绑定；测试用捕获桩）。 */
  publish: (channel: 'budget', type: 'near-limit', data: unknown) => void
  /** stderr 行出口（测试可静默捕获）。 */
  log: (line: string) => void
}

export function createShadowBudgetCheck(deps: ShadowBudgetCheckDeps): (identityKey: string) => void {
  let warnLatched = false
  return (identityKey: string): void => {
    try {
      const r = deps.budget.check(identityKey)
      if (r.allowed) {
        warnLatched = false
        return
      }
      if (warnLatched) return
      warnLatched = true
      const data = {
        reason: r.reason ?? ('day-limit' as const),
        day: r.day,
        taskId: r.task.taskId,
        task: r.task,
      }
      try { deps.audit.write({ event: 'BUDGET_WARN', ...data }) } catch { /* 审计失败不阻断（§12.4） */ }
      deps.log(`budget near-limit (shadow, warn-only §29.4-2): ${JSON.stringify(data)}`)
      deps.publish('budget', 'near-limit', data)
    } catch (e: unknown) {
      deps.log(`budget shadow check failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
    }
  }
}

/**
 * budget 限额 admin 热切注册出口（§29.4-16 + StartedGateway.registerAdminApplier
 * seam，v0.10.0）：注册 `budget.dayLimitTokens` / `budget.taskLimitTokens` 两键进
 * /scheduler/admin/config 白名单（注册即入名单，拒绝文案为注册表实时清单）。
 * 打包成对象与 admissionGateIo 同理由（ESM 导出绑定只读——tests 换间谍核调用；
 * 生产只调用不重写成员）。`?.` 防 client 模式（无该 seam 静默跳过）。applier 值
 * 语义：正有限 number → Math.floor 后 setLimits（热切值是运行时语义不回写配置
 * 文件，seam 注释）；其余一律 throw（网关侧该键 207 rejected、原值不变）。
 * weights 刻意不进热切：日中改记账口径毁当日台账单位、对账（§29.4-4）失真
 * ——weights 只重启生效（架构师拍板）。「超预算降 batch」不做：暂停受理单路。
 */
export const budgetAdminIo = {
  /** 注册两键（网关 primary 就绪后一次；与 budgetEnforce 无关恒注册——影子态也要能热调限额）。 */
  register(g: StartedGateway, budget: Pick<BudgetManager, 'setLimits'>): void {
    g.registerAdminApplier?.('budget.dayLimitTokens', (v: unknown) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        throw new Error('budget.dayLimitTokens must be a positive finite number')
      }
      budget.setLimits({ dayLimitTokens: Math.floor(v) })
    })
    g.registerAdminApplier?.('budget.taskLimitTokens', (v: unknown) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        throw new Error('budget.taskLimitTokens must be a positive finite number')
      }
      budget.setLimits({ taskLimitTokens: Math.floor(v) })
    })
  },
}

/**
 * 预算准入闸门工厂（§29.4-2「预算用尽即断流，宁停不超」的壳层执行件）：
 *   - allowed → undefined（放行，AdmissionGate 契约的省写形态）；
 *   - !allowed → { allowed:false, reason, retryAfterMs }，retryAfterMs = 到本地
 *     午夜日切的毫秒（唯一恢复路径是日切清零，见 budget.ts 状态机）向上取整且
 *     ≥1000 地板（<1s 的尾差按 1s 答，防 0 秒 Retry-After 让客户端忙转）；
 *   - 每次拦截写一行 BUDGET_BLOCK 壳层审计（照 BUDGET_WARN 形状带
 *     reason/day/taskId/task）；bus 不加新事件（防刷屏——上升沿语义已由影子
 *     通道的 near-limit 承担，拍板见 docs/budget-enforce-notes.md）；
 *   - 整体 try/catch fail-open（§12.4）：任何异常 stderr + undefined 放行，与
 *     网关侧的调用兜底双保险。
 */
export function createBudgetAdmissionGate(deps: BudgetGateDeps): AdmissionGate {
  const gate = (gctx: AdmissionGateContext): AdmissionGateVerdict | undefined => {
    try {
      const r = deps.budget.check(gctx.identity)
      if (r.allowed) return undefined
      const data = {
        reason: r.reason ?? ('day-limit' as const),
        day: r.day,
        taskId: r.task.taskId,
        task: r.task,
      }
      try { deps.audit.write({ event: 'BUDGET_BLOCK', ...data }) } catch { /* 审计失败不阻断（§12.4） */ }
      const resetMs = msUntilLocalDayReset(deps.now?.() ?? Date.now())
      return {
        allowed: false,
        reason: data.reason,
        retryAfterMs: Math.max(1000, Math.ceil(resetMs)),
      }
    } catch (e: unknown) {
      stderr(`budget admission gate check failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
      return undefined
    }
  }
  return gate
}

/**
 * apply — cordis 插件入口。一切子系统 fail-open；清理统一注册进单一
 * ctx.effect（内部按依赖序手工逆排：事件退订 → 哨兵/tick → 路由 → 预算闸门
 * 拆除 → 网关 drain）。
 */
export function apply(ctx: HostContext, config: unknown): void {
  // AG-9：清理闸。startGateway 是异步的——「清理先跑、started.then / ctx.inject
  // 后兑现」的窗口真实存在：telemetry 桥会挂上已 close 的网关、sentinel 起一条
  // 未 unref 的永久巡检链、预算闸门装上又拆。清理体首行置 true，全部晚到回调
  // （六个 started.then + 两个 ctx.inject + mix 注册器自身）开头短路。唯一例外：
  // 给 gw 赋值的第一个 then 不短路——dispose 体要 await started 拿到网关引用
  // 才能关闭它。
  let disposed = false
  const cfg: GatewayConfig = normalizeConfig(config)
  // §29.4-2 预算 enforce 开关（缺省 false = 影子只告警不拦截，行为零变化）；
  // on 才向网关注入准入闸门（下文 §29.4-2 小节），off 时 setAdmissionGate 从不被调。
  const budgetEnforce = parseBudgetEnforce(config)
  // v0.10.0 预算限额进配置：顶层 `budget` 组（与 budgetEnforce 平级；config 是
  // unknown，取键前 object 防御）。invalid 非空逐键 stderr **响亮忽略不拒启**
  // （§12.4：预算是保护性功能，配置手滑不限额而非炸插件——同 parseBudgetEnforce
  // 「宁可不拦、不可误拦」哲学，stderr 兜住「配了限额却没拦」的静默失效）。
  const budgetRaw = config !== null && typeof config === 'object' && !Array.isArray(config)
    ? (config as Record<string, unknown>)['budget']
    : undefined
  const budgetLimits = parseBudgetLimits(budgetRaw)
  if (budgetLimits.invalid.length > 0) {
    stderr(`budget config invalid, ignored — unlimited: ${budgetLimits.invalid.join(', ')}`)
  }

  // ============ 0-) 上游覆盖合并（v0.19.0：面板「上游」页栏的持久化） ============
  // <logDir>/agentos-upstreams.json（与 agentos-modules.json 同款运行目录状态文件
  // 先例）：启动时读覆盖 patch 合并进 cfg.upstreams（**原对象字段赋值**——startGateway
  // 不克隆 cfg，数据面逐请求现读这些对象，启动后面板热改同对象即对新请求生效）。
  // 缺 logDir = 纯内存；文件损坏/未知 alias → 响亮告警不拒启（§12.4 fail-open）。
  const overrideFile = overridePath(cfg.logDir)
  const upstreamOverrideLoaded = loadUpstreamOverride(overrideFile)
  const upstreamOverridePatch: Record<string, UpstreamPatch> = upstreamOverrideLoaded.upstreams
  for (const line of upstreamOverrideLoaded.invalid) stderr(`upstream override ignored: ${line}`)
  for (const line of mergeUpstreamOverride(cfg, upstreamOverridePatch)) stderr(line)

  // dsh provider 目录带出（面板「上游」页栏预填源；v0.19.0）：best-effort 读
  // LlmRuntime.listConfigurableProviders()（cordis 服务名 'llm'；缺席/未挂/形状
  // 漂移 → 空表，面板回退手填）。只取面板要用的字段（provider/displayName/
  // defaultBaseURL/nativeAuth.env），不透传其余目录元数据；每次 status 现读
  //（llm 服务可能晚于本壳挂载）。
  const providersView = (): Array<{ provider: string; displayName: string; defaultBaseURL: string | null; keyEnvs: string[] }> => {
    try {
      const llm = ctx.get('llm') as { listConfigurableProviders?: () => unknown } | null | undefined
      const list = llm !== null && typeof llm === 'object' && typeof llm.listConfigurableProviders === 'function'
        ? llm.listConfigurableProviders()
        : null
      if (!Array.isArray(list)) return []
      const out: Array<{ provider: string; displayName: string; defaultBaseURL: string | null; keyEnvs: string[] }> = []
      for (const raw of list) {
        if (raw === null || typeof raw !== 'object') continue
        const e = raw as Record<string, unknown>
        if (typeof e.provider !== 'string' || e.provider === '') continue
        const native = (e.nativeAuth ?? null) as Record<string, unknown> | null
        out.push({
          provider: e.provider,
          displayName: typeof e.displayName === 'string' ? e.displayName : e.provider,
          defaultBaseURL: typeof e.defaultBaseURL === 'string' ? e.defaultBaseURL : null,
          keyEnvs: native !== null && Array.isArray(native.env)
            ? native.env.filter((x): x is string => typeof x === 'string')
            : [],
        })
      }
      return out
    } catch {
      return []
    }
  }

  // ============ 0-+ 混合通道（v0.20.0）：dsh 模型配置导入 + 虚拟 provider ============
  // 「上游」= 用户在 dsh 已配置的模型 provider（qwen/glm/…，llm-pi-ai.providers）。
  // 面板「导入」= 现读 ctx.llm.listProviders() 快照进 <logDir>/agentos-mix.json
  // （启用/并发/autoModel 是用户决策，随刷新保留）；执行 = 虚拟 provider
  // `agentos-mix`（会话右下角「AgentOS 混合通道」分组）进程内委托 ctx.llm.stream，
  // key 留在 dsh credentials、协议转换复用 pi-ai——本插件零协议零 key。
  const mixOverride = mixOverridePath(cfg.logDir)
  const mixLoaded = loadMixState(mixOverride)
  for (const line of mixLoaded.invalid) stderr(`mix state ignored: ${line}`)
  const mixUpstreams = mixLoaded.upstreams
  const mixScheduler = new MixScheduler()
  for (const [p, u] of mixUpstreams) mixScheduler.setLimit(p, u.concurrency)
  // AG-29/P3-27：注册态绑定 llm 实例身份 + 在刷护栏——mixFace.registered 此前是
  // 一次性标志，llm 服务重建（cordis inject「服务变化即重跑回调」）后旧注册随旧
  // 服务消亡、新注册永不发生（面板 registered:true 与真值翻转，replace 静默吃
  // REGISTRATION_DISPOSED）。registeredOnLlm 记注册所挂实例，实例变了才重挂；
  // registering 挡探测+inject 同 tick 双入口竞态（输家此前会覆盖 note 残留）。
  // AG-30：release = registerAdapter 的 disposer——注册 effect 挂在 **llm 服务
  // 自己的 ctx**（dsh-llm lib/index.js registerAdapter = this.ctx.effect(...)，
  // 实证），不随本插件卸载——插件重载后旧闭包实例继续接单、重注册恒
  // DUPLICATE_ADAPTER。清理面显式释放。
  const mixFace: { registered: boolean; note: string; replace: (() => void) | null; release: (() => void) | null } = {
    registered: false,
    note: 'llm-absent',
    replace: null,
    release: null,
  }
  let mixRegisteredOnLlm: unknown = null
  let mixRegistering = false
  /**
   * dsh provider 目录现读。AG-6：`listProviders()` 实况只回 `{id,name}`
   * （dsh-llm lib/index.js listProviders = adapters.map(({provider}) => ({...provider}))，
   * 注册时仅存 id/name——旧注释假设的 id/name/baseUrl/models|getModels 形状在
   * 任何 dsh-llm 版本都不成立）。模型目录逐 provider 走 **LlmRuntime.listModels(
   * provider)**（异步既有 API，dsh-llm lib/types/index.d.ts LlmRuntime:367
   * `listModels(provider: string): Promise<LlmModelInfo[]>` 实证，pi-ai adapter
   * 实装）——面板 sources.models 从此显示真实目录数（此前恒 0，是导入链断裂的
   * 唯一征兆）。单 provider 目录失败 = 该家按 0 计，不拖垮整表（fail-open）。
   */
  const mixProvidersOf = async (): Promise<Array<{ provider: string; displayName: string; baseUrl: string | null; models: number }>> => {
    try {
      const llm = ctx.get('llm') as { listProviders?: () => unknown; listModels?: (provider: string) => Promise<unknown>; listConfigurableProviders?: () => unknown } | null | undefined
      const list = llm !== null && typeof llm === 'object' && typeof llm.listProviders === 'function'
        ? llm.listProviders()
        : null
      const listModels = llm !== null && typeof llm === 'object' && typeof llm.listModels === 'function'
        ? llm.listModels.bind(llm)
        : null
      if (!Array.isArray(list)) return []
      const out: Array<{ provider: string; displayName: string; baseUrl: string | null; models: number }> = []
      for (const raw of list) {
        if (raw === null || typeof raw !== 'object') continue
        const e = raw as Record<string, unknown>
        if (typeof e['id'] !== 'string' || e['id'] === '' || e['id'] === MIX_PROVIDER_ID) continue
        let models = 0
        if (listModels !== null) {
          try { models = sanitizeModels(await listModels(e['id'])).length } catch { models = 0 }
        }
        out.push({
          provider: e['id'],
          displayName: typeof e['name'] === 'string' && e['name'] !== '' ? e['name'] : e['id'],
          baseUrl: typeof e['baseUrl'] === 'string' ? e['baseUrl'] : null,
          models,
        })
      }
      return out
    } catch {
      return [] // 目录现读失败 = 空表（fail-open，面板可重试导入）
    }
  }
  /** 导入/刷新：现读 dsh provider 目录合并进混合上游（用户决策字段保留；消失者清退）。
   *  v0.20.1 D1(B)/C-4：合并按 provider 粒度逐字段 diff——**目录缺席字段保留旧值**。
   *  此前 baseUrl/models 由执行宿主的目录快照整表覆写：目录视图缺该 provider 的
   *  模型/baseUrl 时（headless 视角 / 内建占位 provider），手填上游被静默抹成
   *  models:[]/baseUrl:null，autoModel 残留指向空表 → 下一 turn MIX_NO_MODEL
   *  连锁故障。现口径：目录**有值**才刷新（displayName 非空 / baseUrl 非空串 /
   *  models 消毒后非空），目录空值一律保留本地现值——「目录刷新」不再能破坏
   *  手工增量。合并逻辑抽为纯函数 mergeMixImport（mix/store.ts，单测锁定）。 */
  const mixImport = async (): Promise<{ ok: boolean; imported?: number; reason?: string; warning?: string }> => {
    try {
      const llm = ctx.get('llm') as { listProviders?: () => unknown; listModels?: (provider: string) => Promise<unknown>; listConfigurableProviders?: () => unknown } | null | undefined
      if (llm === null || typeof llm !== 'object' || typeof llm.listProviders !== 'function') {
        return { ok: false, reason: 'llm service absent (dsh llm 未挂载)' }
      }
      const list = llm.listProviders()
      if (!Array.isArray(list)) return { ok: false, reason: 'listProviders returned non-array' }
      // AG-6：逐 provider 现读模型目录（LlmRuntime.listModels，异步）。旧实现直接
      // 把 listProviders() 喂给 mergeMixImport 并假设条目自带 models/getModels——
      // 该字段在任何 dsh-llm 版本都不存在 ⇒ 导入上游 models 恒 [] ⇒ 选择器只剩
      // auto 且 auto 恒 MIX_NO_MODEL（主链路静默断裂）。listModels 失败 = 该家按
      // 空表合并（保留旧值口径不变），不拖垮整次导入。
      const listModels = typeof llm.listModels === 'function' ? llm.listModels.bind(llm) : null
      const enriched = await Promise.all(list.map(async (raw) => {
        if (raw === null || typeof raw !== 'object') return raw
        const e = raw as Record<string, unknown>
        if (typeof e['id'] !== 'string' || e['id'] === '' || e['id'] === MIX_PROVIDER_ID) return raw
        if (listModels === null) return raw
        try {
          return { ...e, models: await listModels(e['id']) }
        } catch {
          return { ...e, models: [] }
        }
      }))
      const { imported, entries, retired } = mergeMixImport(enriched, mixUpstreams)
      // AG-31：清退交叉核对——「适配器路由瞬时缺席」（llm 服务重建/适配器重挂
      // 窗口）不等于「目录删除」，直接清退会把用户决策字段（concurrency/
      // autoModel）一并冲掉并落盘。被清退者再查 listConfigurableProviders（第二
      // 目录源），在场者保留旧条目；两个目录都查不到才真清退。目录查询面缺席
      // （旧宿主形态）时退一步：listProviders 整表为空 = 疑似瞬时视图，跳过清退。
      let retiredFinal = retired
      const confIds = new Set<string>()
      let confReadable = false
      if (retired.length > 0 && typeof llm.listConfigurableProviders === 'function') {
        try {
          const conf = llm.listConfigurableProviders() as unknown
          if (Array.isArray(conf)) {
            confReadable = true
            for (const c of conf) {
              if (c === null || typeof c !== 'object') continue
              const ce = c as Record<string, unknown>
              const id = typeof ce['id'] === 'string' ? ce['id'] : typeof ce['provider'] === 'string' ? ce['provider'] : null
              if (id !== null) confIds.add(id)
            }
          }
        } catch { confReadable = false }
      }
      if (retired.length > 0) {
        if (confReadable) {
          const rescued = retired.filter((p) => confIds.has(p)) // 第二目录仍在场 = 瞬时缺席，保留旧条目
          retiredFinal = retired.filter((p) => !confIds.has(p)) // 两目录都缺席 = 真删除
          for (const p of rescued) {
            const prev = mixUpstreams.get(p)
            if (prev !== undefined) entries.set(p, prev)
          }
        } else if (list.length === 0) {
          retiredFinal = []
          for (const [p, u] of mixUpstreams) entries.set(p, u)
          stderr('mix-import: directory returned empty view — retirement skipped (transient? AG-31)')
        }
      }
      mixUpstreams.clear()
      for (const [p, u] of entries) {
        mixUpstreams.set(p, u)
        mixScheduler.setLimit(p, u.concurrency)
      }
      for (const p of retiredFinal) mixScheduler.dropProvider(p)
      let persisted = true
      try {
        await saveMixState(mixOverride, mixUpstreams)
      } catch (e: unknown) {
        persisted = false
        stderr(`mix state persist failed (${String((e as Error)?.message ?? e)}) — in-memory only`)
      }
      // AG-6：回执响亮警告——models 均空 = auto 无模型可选（下一 turn 必
      // MIX_NO_MODEL）；面板 sources.models 同步可见非零/零。
      let warning: string | undefined
      if (imported > 0 && [...entries.values()].every((u) => u.models.length === 0)) {
        warning = '全部导入上游的模型目录为空（llm.listModels 缺席或返回空）——auto 将无法选模'
        stderr(`mix-import WARNING: ${warning}`)
      }
      stderr(`mix-import: ${imported} provider(s) from dsh llm directory${retiredFinal.length > 0 ? `, ${retiredFinal.length} retired` : ''}${persisted ? '' : ' (persist FAILED)'}`)
      return { ok: true, imported, ...(warning !== undefined ? { warning } : {}) }
    } catch (e: unknown) {
      return { ok: false, reason: String((e as Error)?.message ?? e) }
    }
  }
  /** 虚拟 provider 注册（llm 服务在/晚挂均可；动态 import dsh-llm，包缺席 fail-open 禁用）。 */
  const tryRegisterMixAdapter = async (): Promise<void> => {
    if (disposed) return
    const llm = ctx.get('llm') as Partial<LlmRuntimeFace> | null | undefined
    if (llm === null || typeof llm !== 'object' || typeof llm.registerAdapter !== 'function' || typeof llm.stream !== 'function') {
      return // 还没挂：等 ctx.inject 急挂或下次探测
    }
    // AG-29：同一 llm 实例已注册 = 幂等返回；实例身份变了（服务重建）才重挂。
    if (mixFace.registered && mixRegisteredOnLlm === llm) return
    // P3-27：启动探测 + ctx.inject 同 tick 双入口——在刷期间后到者直接让路
    //（此前输家会把 note 覆盖成 DUPLICATE_ADAPTER 残留）。
    if (mixRegistering) return
    mixRegistering = true
    try {
      const rt: DshLlmRuntime | null = await import('@deepseek-ai/dsh-llm').catch(() => null)
      if (rt === null) {
        mixFace.note = 'dsh-llm-unresolvable (@deepseek-ai/dsh-llm 未安装?)'
        stderr(`mix channel disabled: ${mixFace.note}`)
        return
      }
      const llmStream = (llm.stream as (o: Record<string, unknown>) => AsyncIterable<unknown>).bind(llm)
      const adapter = createMixAdapter(
        { upstreams: () => mixUpstreams, scheduler: mixScheduler, llmStream, stderr },
        rt,
      )
      const handle = (llm as LlmRuntimeFace).registerAdapter([MIX_PROVIDER_ID], adapter)
      mixFace.registered = true
      mixRegisteredOnLlm = llm
      mixFace.note = 'registered'
      mixFace.replace = () => {
        try { handle.replace([MIX_PROVIDER_ID]) } catch {
          // AG-29：注册已随旧 llm 实例消亡——翻回未注册态，下一轮探测/inject 重挂
          //（模型目录本就动态现读，replace 失败不另外告警）。
          if (mixRegisteredOnLlm === llm) {
            mixFace.registered = false
            mixRegisteredOnLlm = null
          }
        }
      }
      mixFace.release = () => {
        // AG-30：显式释放注册（handle 即 disposer）——插件卸载路径调用，防止
        // 注册 effect 挂在 llm 服务 ctx 上跨插件重载存续（旧闭包继续接单）。
        mixFace.registered = false
        mixRegisteredOnLlm = null
        try { (handle as unknown as () => void)() } catch { /* 已随旧实例释放 */ }
      }
      stderr('mix adapter registered: provider "agentos-mix"（会话右下角出现「AgentOS 混合通道」）')
    } catch (e: unknown) {
      mixFace.note = `register-failed: ${String((e as Error)?.message ?? e)}`
      stderr(`mix adapter register failed: ${mixFace.note}`)
    } finally {
      mixRegistering = false
    }
  }
  void tryRegisterMixAdapter()
  try {
    // AG-9：晚到注入回调开头短路——清理后 llm 服务才到场时不再注册适配器
    //（旧注册挂 llm 服务 ctx 不随本插件卸载，泄漏一条永远接单的闭包）。
    ctx.inject?.(['llm'], () => { if (!disposed) void tryRegisterMixAdapter() })
  } catch { /* 注入失败 = 维持首次探测结果（fail-open） */ }
  /** P3-29：readonly 档的混合通道摘要（无 sources/upstreams 拓扑，仅注册态）。 */
  const mixRegisteredView = async (): Promise<{ registered: boolean; note: string; upstreamCount: number }> => ({
    registered: mixFace.registered,
    note: mixFace.note,
    upstreamCount: mixUpstreams.size,
  })
  /** status 载荷的混合通道段（面板「上游」页读面；AG-6 起 sources 模型数走异步目录现读）。 */
  const mixStatusView = async (): Promise<MixStatusView> => ({
    registered: mixFace.registered,
    note: mixFace.note,
    sources: await mixProvidersOf(),
    upstreams: [...mixUpstreams.values()].map((u) => ({
      ...u,
      stats: mixScheduler.snapshot()[u.provider] ?? {
        busy: 0, requests: 0, ok: 0, errors: 0, aborted: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, lastUsedAt: 0,
      },
      bound: mixScheduler.boundCount(u.provider),
    })),
  })

  // ============ 0) 子模块开关板（v0.12.0：面板可视化开关的宿主状态机） ============
  // 状态持久化 <logDir>/agentos-modules.json（logDir 未配置 = 纯内存，重启回全开）。
  // 装载 fail-open：文件缺失/损坏/非法键 → 缺省全起 + 诊断字段（status 路由可见）。
  // 各消费点直读 modEnabled（tick/工具/池/闸门/纪律段），gateway 项经启动态应用。
  const modStore: ModulesStore = loadModuleStates(cfg.logDir !== undefined ? join(cfg.logDir, 'agentos-modules.json') : undefined)
  if (modStore.invalid.length > 0) {
    stderr(`modules state invalid keys ignored: ${modStore.invalid.join(', ')}`)
  }
  if (modStore.loaded) {
    const off = MODULE_NAMES.filter((n) => !modStore.states[n])
    if (off.length > 0) stderr(`modules disabled by persisted state: ${off.join(', ')}`)
  }
  const modEnabled = (n: ModuleName): boolean => modStore.states[n]
  const setModuleState = (n: ModuleName, v: boolean): boolean => {
    modStore.states[n] = v
    return saveModuleStates(modStore)
  }
  /**
   * 纪律段子开关出口（§9 块回填；此处先声明占位——动作面在 §7 定义但调用发生在
   * apply 完成后，无 TDZ 问题）。undefined = 纪律段尚未挂载（systemPrompt 缺席）。
   */
  const disciplineFace: { switch?: (v: boolean) => { ok: boolean; note?: string } } = {}

  // ============ 1) 网关内核（v1 原样） ============
  let gw: StartedGateway | null = null
  const started: Promise<StartedGateway | null> = startGateway(cfg)
    .then((g) => {
      gw = g
      stderr(`gateway ${g.mode} on port ${g.port} (mode=${cfg.gateway.mode}, plugin=${name} v${VERSION})`)
      return g
    })
    .catch((e: unknown) => {
      stderr(`gateway failed to start: ${String((e as Error)?.message ?? e)} — degraded (§12.4), see /agentos/status`)
      return null
    })

  // v0.12.0：持久化的网关关态在启动后应用（面板关掉的网关跨重启保持关闭；
  // 关 = 拒新调度 503 GATEWAY_DISABLED，面板可随时再开）。
  void started.then((g) => {
    if (disposed || g === null || modEnabled('gateway')) return
    try {
      g.setEnabled?.(false)
      stderr('gateway starts disabled (persisted admin switch; panel/tasks action can re-enable)')
    } catch (e: unknown) {
      stderr(`gateway disable-on-boot failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
    }
  })

  // ============ 2) 数据内核（bus/budget/ledger——构造恒成功，桥接随网关） ============
  const bus = new AgentosBus()
  const ledger = new DeliveryLedger(
    cfg.logDir !== undefined ? { path: join(cfg.logDir, 'delivery.ndjson') } : {},
  )
  try { ledger.loadExisting() } catch { /* 损坏台账按内核语义空账，壳层不因恢复失败炸宿主 */ }
  // v0.10.0 限额进配置：dayLimitTokens/taskLimitTokens/weights 来自 budget 配置组
  // （有则传无则不传——exactOptionalPropertyTypes 条件展开）。persistPath =
  // logDir/budget-day.json（同 DeliveryLedger 的 logDir 口径）——当日台账跨重启
  // 延续，**关闭「重启清账绕限额」旁路**（重启后用量仍在，下一次 check 自然复闩；
  // pause 恢复唯一路径仍是日切）。logDir 未配置 = 纯内存（与 ledger/shellAudit
  // 「无配置不报错」口径一致）。
  const budgetPersistPath = cfg.logDir !== undefined ? join(cfg.logDir, 'budget-day.json') : undefined
  const budget = new BudgetManager({
    onPause: (s) => {
      stderr(`budget pause: ${JSON.stringify(s)}`)
      bus.publish('budget', 'pause', s as unknown)
    },
    ...(budgetLimits.dayLimitTokens !== undefined ? { dayLimitTokens: budgetLimits.dayLimitTokens } : {}),
    ...(budgetLimits.taskLimitTokens !== undefined ? { taskLimitTokens: budgetLimits.taskLimitTokens } : {}),
    ...(budgetLimits.weights !== undefined ? { weights: budgetLimits.weights } : {}),
    ...(budgetPersistPath !== undefined ? { persistPath: budgetPersistPath } : {}),
  })

  // 壳层审计通道（AuditLog 同类复用）：落 BUDGET_WARN 等壳层事件行；独立文件
  // agentos-shell.ndjson 防与网关 scheduler.ndjson 双写交叉。logDir 未配置 →
  // 纯内存模式（recent/stats 仍计数，§13.2「无配置不报错」口径）。
  const shellAudit = new AuditLog(cfg.logDir !== undefined ? join(cfg.logDir, 'agentos-shell.ndjson') : undefined,
    // v0.20.1 DOC-2：壳层审计同源轮转上限（audit.maxFileBytes 配置面）
    cfg.audit.maxFileBytes !== undefined ? { maxFileBytes: cfg.audit.maxFileBytes } : {})

  // §29.4-2 影子预算闸门（E15 影子期口径：**只告警不拦截**）——网关事件三桥处
  // （admission 已 commit / usage 已 record+deliver）对身份键调 budget.check；
  // BudgetManager 本无「near-limit」档（check 只判超限），故告警=超限上升沿：
  //   - 上升沿恰一次：check 判超限即闩锁 pause（trip 内 onPause 亦恰一次），此后
  //     恒 allowed=false 且不再重复 trip——闩锁只在 allowed→false 边界发一次
  //     bus 'budget':'near-limit' + BUDGET_WARN 审计行 + stderr；日切自动复位
  //     （回 allowed 清闩）后再超限可再告（同一上升沿语义）；
  //   - 防刷屏由 BudgetManager 既有 flag/pause 上升沿一次语义兜底，无独立定时器；
  //   - 整体 try/catch fail-open（§12.4）：影子核对任何失败只落 stderr，绝不反噬
  //     转发桥。限额未配置（缺省 dayLimit/taskLimit=null）时 check 恒 allowed，
  //     本闸门零输出——缺省行为不变。（v0.10.0：闭包提取为 createShadowBudgetCheck
  //     导出件——注入时钟的日切恢复/闩锁清除可直接单测，接线逐位不变。）
  const shadowBudgetCheck = createShadowBudgetCheck({
    budget,
    audit: shellAudit,
    publish: (channel, type, data) => bus.publish(channel, type, data),
    log: stderr,
  })

  // ---- §29.4-2 预算准入闸门（v0.9.0 enforce 态）----
  // 网关准入前按身份键裁决（与影子闸门同一 BudgetManager、同一 identityKey 口径），
  // 超限 → 503 BUDGET_BLOCKED 契约帧 + Retry-After（宁停不超）；影子告警通道照旧
  // （near-limit 上升沿仍由上方 shadowBudgetCheck 在 telemetry 桥承担）。闸门本体
  // fail-open 与审计细节见 createBudgetAdmissionGate 头注。
  const budgetGateRaw = createBudgetAdmissionGate({ budget, audit: shellAudit })
  // v0.12.0：budget 子模块开关直读（面板关掉 = 闸门直通，影子告警同关；重开即恢复）。
  const budgetAdmissionGate: AdmissionGate = (gctx) => (modEnabled('budget') ? budgetGateRaw(gctx) : undefined)
  // enforce 开 on 才安装（缺省 off → setAdmissionGate 从未被调，闸门 seam 保持
  // 缺省直通）。网关降级（g=null）无对象可装，闸门随 §12.4 一并缺席；安装失败
  // 只落 stderr 不反噬宿主。`?.` 在 admissionGateIo 内防 client 模式（无此方法）。
  if (budgetEnforce) {
    void started.then((g) => {
      if (disposed || g === null) return
      try {
        admissionGateIo.install(g, budgetAdmissionGate)
        stderr('budget admission gate installed (budgetEnforce=true, §29.4-2 宁停不超; retry-after=到本地午夜日切)')
      } catch (e: unknown) {
        stderr(`budget admission gate install failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
      }
    })
  }

  // ---- §29.4-16 budget 限额 admin 热切注册（v0.10.0）----
  // 与 budgetEnforce **无关恒注册**——影子态也要能热调限额（E15 影子期调参通道）。
  // 热切值是运行时语义不回写配置文件（seam 注释）；weights 只重启生效不进热切
  // （日中改记账口径毁对账单位，架构师拍板）；「超预算降 batch」不做、暂停受理单路。
  // 点号键 budget.dayLimitTokens/taskLimitTokens 与内置四键无路由冲突。client 模式
  // （无 registerAdminApplier 方法）budgetAdminIo 内 `?.` 静默跳过。
  void started.then((g) => {
    if (disposed || g === null) return
    try {
      budgetAdminIo.register(g, budget)
      stderr('budget admin hot-switch registered: budget.dayLimitTokens / budget.taskLimitTokens (POST /scheduler/admin/config; runtime-only, not persisted to config file)')
    } catch (e: unknown) {
      stderr(`budget admin hot-switch registration failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
    }
  })

  // mem 池注册表（§9.4：按 cwd 惰性建池；两内核互不 import，此处桥接）
  const memPools = new Map<string, MemPool>()
  const memPoolFor = (cwd: string): MemPool | null => {
    // v0.12.0：mem 子模块开关（面板关掉 = 不再建新池；既有池的归档 GC 照常）。
    // 工具侧经 pool===null 自然落到 MEM_DISABLED 降级，console jobsDirOf 落 fallbackRoot。
    if (!modEnabled('mem')) return null
    try {
      const key = cwd
      const found = memPools.get(key)
      if (found !== undefined) return found
      // AG-25：孤儿回收的存活判定 = 本进程当前 agents 活会话（探测失败 = null，
      // 下面的首扫跳过——宁漏勿删；同 cwd 多会话共享同池，活会话页面得以保留）。
      let aliveAtBoot: ReadonlySet<string> | null = null
      try {
        const list = agentsSvc()?.list?.() ?? null
        if (Array.isArray(list)) {
          const ids = new Set<string>()
          for (const a of list) {
            const sid = sessionIdLike(a.session ?? a)
            if (sid !== null) ids.add(sid)
          }
          aliveAtBoot = ids
        }
      } catch { aliveAtBoot = null }
      const pool = new MemPool({
        root: join(cwd, '.agent-mem'),
        workingSetMB: cfg.mem.sessionWorkingSetMB,
        poolLimitMB: cfg.mem.poolLimitMB,
        scratchTtlH: cfg.mem.scratchTTLh,
        aliveSessions: () => aliveAtBoot ?? new Set<string>(),
      })
      memPools.set(key, pool)
      // AG-25：启动路径接线（§9.3-7 崩溃窗口残留此前永久累积）——池首建即清扫
      // 一次（台账 ∪ 磁盘 − 活会话；fail-open 不反噬工具路径；AG-9 disposed 闸：
      // 清理后迟到的建池不再扫）。
      if (!disposed && aliveAtBoot !== null) {
        try {
          const r = pool.reclaimOrphans()
          if (r.ok && r.reclaimed.length > 0) stderr(`mem reclaimOrphans: ${r.reclaimed.length} session dir(s), ${r.freedBytes}B freed (cwd=${cwd})`)
        } catch (e: unknown) {
          stderr(`mem reclaimOrphans failed: ${String((e as Error)?.message ?? e)} (fail-open)`)
        }
      }
      return pool
    } catch (e: unknown) {
      stderr(`mem pool create failed for cwd: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
      return null
    }
  }
  const memGcSession = (sessionId: string): void => {
    for (const pool of memPools.values()) {
      try { pool.gcSession(sessionId) } catch { /* 单池失败不连坐 */ }
    }
    bus.publish('mem', 'gc-session', { sessionId })
  }

  // 红灯板（§29.4-18 判据在桥接处；板与 publisher 共享）
  const redBoard = new RedLightBoard()

  // ============ 3) 宿主服务探测（全部可选；晚激活兼容） ============
  // 2026-10-21 真机修正（E14 D1/D2 404）：desktop 启动时序下宿主服务（webServer/
  // tools/systemPrompt/…）可能晚于本壳激活——apply 时刻 ctx.get 得 undefined 时
  // 「缺席」与「尚未到场」不可区分。读取型用途改惰性 getter（用时现取）；急挂型
  // 用途（工具注册/路由挂载/纪律段）走 mountOnService：已在则立即挂、缺席则
  // ctx.inject 等到场再挂、真缺席维持跳过（§12.4 fail-open 语义不变）。
  const agentsSvc = (): AgentsService | undefined => ctx.get('agents') as AgentsService | undefined
  const sessionQuerySvc = (): SessionQueryService | undefined => ctx.get('sessionQuery') as SessionQueryService | undefined
  const mountOnService = (svcName: string, label: string, mount: (instance: unknown) => void): void => {
    let mounted = false
    const run = (): void => {
      // AG-9：清理后才到场的服务不再挂载（ctx.inject 晚到回调——路由/工具/纪律段
      // 挂上已卸载的壳层 = 泄漏，宿主重载插件时会与重挂的注册撞具名路由）。
      if (disposed) return
      const s = ctx.get(svcName)
      if (s === undefined || s === null || mounted) return
      mounted = true // 一次性：服务重建的再挂接交给宿主重载插件（重复注册会撞具名路由契约）
      try { mount(s) } catch (e: unknown) {
        stderr(`${label} failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
      }
    }
    run()
    if (mounted) return
    // ctx.inject 经代理访问可能抛 without-inject（假宿主/受限宿主）——探测本身要安全。
    let injectFn: ((deps: readonly string[], cb: () => void) => unknown) | undefined
    try {
      const v = (ctx as { inject?: unknown }).inject
      if (typeof v === 'function') injectFn = v.bind(ctx)
    } catch { /* inject 属性不可访问（未进名单的宿主形态）→ 维持缺席跳过 */ }
    if (injectFn !== undefined) {
      try { injectFn([svcName], run) } catch (e: unknown) {
        stderr(`${label}: ctx.inject rejected — not mounted (${String((e as Error)?.message ?? e)})`)
      }
    } else {
      stderr(`no ${svcName} service — ${label} not mounted (host?)`)
    }
  }

  // ============ 4) steer 回投（§8.3；console 完成回调的出口） ============
  const agentsFace = {
    get: (id: string) => {
      try { return agentsSvc()?.get(id) } catch { return undefined }
    },
  }
  const onConsoleNotify = (payload: unknown): void => {
    try {
      const p = payload as SteerPayload
      consoleJobIndex.delete(p.job?.id ?? '')
      const out = steerCompletion(p, agentsFace)
      bus.publish('console', 'job-complete', { id: p.job?.id, delivered: out.delivered, reason: out.reason })
      if (!out.delivered) stderr(`console job ${p.job?.id} result kept on disk (session gone): ${p.job?.logPath ?? ''}`)
    } catch (e: unknown) {
      stderr(`steer completion failed: ${String((e as Error)?.message ?? e)}`)
    }
  }

  // ============ 4b) console 子系统（§8：P4 内核 + C8 台账 + F12/F9） ============
  // sessionId→cwd 学习表：console 日志落 mem scratch（§9.4 咬合）需会话 cwd；
  // 两个工具族的 execute 都会回报（onSessionSeen），首用后 jobsDirOf 即可桥接；
  // 未学习到的会话回退 fallbackRoot（host 契约：null → fallback）。
  // P3-21：学习表有界（LRU 512）——此前永不淘汰，长驻进程随会话数线性涨。
  const sessionCwd = new Map<string, string>()
  const onSessionSeen = (sessionId: string, cwd: string): void => {
    if (sessionCwd.has(sessionId)) sessionCwd.delete(sessionId)
    sessionCwd.set(sessionId, cwd)
    while (sessionCwd.size > 512) {
      const oldest = sessionCwd.keys().next()
      if (oldest.done === true) break
      sessionCwd.delete(oldest.value)
    }
  }
  let consoleHost: ConsoleHost | null = null
  let consoleLedger: ShellLedger | null = null
  try {
    consoleLedger = new ShellLedger(cfg.logDir !== undefined ? { path: join(cfg.logDir, 'shells.json') } : {})
    consoleHost = new ConsoleHost({
      jobsDirOf: (sessionId) => {
        const cwd = sessionCwd.get(sessionId)
        if (cwd === undefined) return null
        return memPoolFor(cwd)?.scratchJobsDir(sessionId) ?? null
      },
      fallbackRoot: cfg.logDir !== undefined ? join(cfg.logDir, 'console-jobs') : join(tmpdir(), 'agentos-console-jobs'),
      maxJobs: cfg.console.maxJobs,
      resultRetentionH: cfg.console.resultRetentionH,
      archiveBlockMaxMs: cfg.console.archiveBlockMaxMs,
      ledger: consoleLedger,
    })
    consoleHost.boot() // C8/F9：收割上个 boot 的孤儿壳（§8.2）
    stderr(`console subsystem ready (maxJobs=${cfg.console.maxJobs}, retention=${cfg.console.resultRetentionH}h)`)
  } catch (e: unknown) {
    consoleHost = null
    consoleLedger = null
    stderr(`console subsystem init failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
  }

  /** console job 索引（§10.1 console 列数据源：queued/running 都计在途）。 */
  const consoleJobIndex = new Map<string, string>()
  /** 包一层 run/status 维护在途索引（sync 完成即除名；async 终态经 status/onNotify 除名）。 */
  const trackedConsoleHost = consoleHost === null ? null : {
    run: async (spec: {
      sessionId: string;
      command: string;
      mode?: 'sync' | 'async' | 'async-notify';
      consoleName?: string;
      timeoutMs?: number;
      tailLines?: number;
    }, onComplete?: (payload: unknown) => void) => {
      const res = await consoleHost!.run(spec, onComplete as never)
      if (res.accepted === true) consoleJobIndex.set(res.jobId, spec.sessionId)
      return res
    },
    status: (jobId: string, since?: number) => {
      // AG-22 ③：console_status 对过期 job 直接 throw——走不到 done 分支，索引条目
      // 幽灵残留。throw 前先除名（该 job 已不在 host 表 = 不可能在途）。
      let r: ReturnType<NonNullable<typeof consoleHost>['status']>
      try {
        r = consoleHost!.status(jobId, since)
      } catch (e) {
        consoleJobIndex.delete(jobId)
        throw e
      }
      if (r.done) consoleJobIndex.delete(jobId)
      return r
    },
  }

  // ============ 5) workspace 生命周期（F12 互锁 + §9.3-3 归档 GC + disposed 级联） ============
  const archiveWiring = createArchiveWiring({
    consoleHost: consoleHost === null ? null : {
      sessionActivityProbe: (sessionId) => consoleHost!.sessionActivityProbe(sessionId),
      beginArchiveDrain: (sessionId) => { consoleHost!.beginArchiveDrain(sessionId) },
      killSession: (sessionId) => { consoleHost!.killSession(sessionId) },
    },
    memGcSession,
  })
  const sessionOfPayload = (payload: unknown): string | null => {
    if (payload !== null && typeof payload === 'object') {
      const r = payload as Record<string, unknown>
      const sid = sessionIdLike(r) ?? sessionIdLike(r.session)
      if (sid !== null) return sid
    }
    return null
  }
  let offActivity: unknown = null
  let offStop: unknown = null
  let offDisposed: unknown = null
  try {
    offActivity = ctx.on('workspace/session-activity', async (payload: unknown, next?: () => Promise<readonly unknown[]>) => {
      // cordis waterfall 契约：监听器必须调用并 await next()，其返回值与 next()
      // 的结果拼接成数组返回；不调 next 会否决整条链（含注册表兜底 []），本监听器
      // 的返回值直接成为询问结果。旧实现漏调 next 且通常返回 undefined，令
      // dsh-workspace 在 activity.length 处抛 TypeError，所有会话归档请求一律以
      // gateway/internal 失败（GUI 端只 console.warn，表现为点归档毫无反应）。
      const rest = (await next?.()) ?? []
      const sid = sessionOfPayload(payload)
      if (sid === null) return rest
      const probe = archiveWiring.onSessionActivity(sid)
      if (probe.blocked) {
        // F12：在途 job 以标准 family 形状（数组元素 { kind, items }）前插上报，
        // 非空数组令注册表以 workspace/session-active 拒绝归档（互锁真正生效）。
        return [{ kind: 'agentos-in-flight-jobs', items: probe.jobs }, ...rest]
      }
      return rest
    })
    offStop = ctx.on('workspace/session-stop', (payload: unknown) => {
      const sid = sessionOfPayload(payload)
      if (sid !== null) archiveWiring.onSessionStop(sid)
    })
    // §8.2 生命周期：会话销毁（非归档路径）→ 托管 shell 级联 kill（防僵尸）
    offDisposed = ctx.on('session/disposed', (payload: unknown) => {
      const sid = sessionOfPayload(payload)
      if (sid !== null) {
        try { consoleHost?.killSession(sid) } catch { /* 尽力而为 */ }
        for (const [jobId, owner] of consoleJobIndex) {
          if (owner === sid) consoleJobIndex.delete(jobId)
        }
      }
    })
  } catch (e: unknown) {
    stderr(`workspace lifecycle wiring failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
  }

  // ============ 6) 工具注册（§9.2 mem＿＊ 九件；console＿＊ 随 P4） ============
  // E14 D1b（v0.11 中批⑪）：注册工具名收集——/agentos/status 的 doctor.toolNames
  // 视图数据源，doctor 重名检测从「退化常真断言」升级为真核对。
  const registeredToolNames: string[] = []
  mountOnService('tools', 'tools registration', (svcInstance) => {
    const toolsSvc = svcInstance as ToolsService
    if (typeof toolsSvc.register !== 'function') {
      stderr('tools service has no register — mem＿＊/console＿＊ tools not mounted')
      return
    }
    const memTools = createMemTools({ memPoolFor: (cwd) => memPoolFor(cwd), onSessionSeen })
    // v0.17.0 逐工具 fail-open：一件被宿主拒不再拖垮整批——v0.16.0 及以前 rc.3 宿主
    // 对 mem_alloc 缺 output 抛 TypeError，整批十件静默未挂（桌面 stderr 被丢弃，
    // 故障不可见；headless 才暴露）。成功/拒绝都落 stderr 供 headless 复核。
    const registerOne = (def: RawToolDef): void => {
      try {
        toolsSvc.register(def)
        registeredToolNames.push(def.name)
      } catch (e: unknown) {
        stderr(`tool ${def.name} registration rejected by host: ${String((e as Error)?.message ?? e)} (§12.4 fail-open per-tool)`)
      }
    }
    for (const def of memTools) registerOne(def)
    if (trackedConsoleHost !== null) {
      const consoleTools = createConsoleTools({
        consoleHost: trackedConsoleHost,
        onNotify: onConsoleNotify,
        onSessionSeen,
        // v0.12.0：console 子模块开关（面板关掉 = 工具结构化拒绝，重开即恢复）。
        isEnabled: () => modEnabled('console'),
      })
      for (const def of consoleTools) registerOne(def)
    }
    if (registeredToolNames.length > 0) {
      stderr(`tools registered: ${registeredToolNames.join(',')}`)
    }
  })

  // ============ 7) 任务管理器（§10：六源 + tick + 三路由） ============
  const taskmgrOffs: Array<() => void> = []
  // AG-8：tick 句柄与 taskRoutes 提升到 apply 作用域——dispose 体要 clearInterval
  //（1s 聚合循环永不自停 = HMR/重挂载一次漏一条常驻循环）并调 taskRoutes.dispose()
  //（SSE ping 链与 publisher 订阅全靠它清理）。try 块内赋值，块内失败保持 null。
  let taskmgrTick: ReturnType<typeof setInterval> | null = null
  let taskRoutesRef: import('./taskmgr/route.js').TasksRoutes | null = null
  // v0.20.1 C-1/D2a：taskmgr 鉴权 token 容器 + 生成态回灌旗标（§11 status 视图
  // 同读——声明在 try 块外以跨段可见；赋值在 try 块内路由工厂挂载处）。
  const taskRouteOpts: import('./taskmgr/route.js').TasksRouteOptions =
    cfg.adminToken !== undefined ? { token: cfg.adminToken } : {}
  // AG-11：动作口 token-pending 闸——生成态回灌前（及 degraded / client 模式
  // 永不回灌形态）动作口 503 token-pending（GET/SSE 读面照常，与 status
  // readonly 档同口径）；token 回灌后本闸恒 false，正常 Bearer 鉴权接管。
  taskRouteOpts.tokenPending = (): boolean => taskRouteOpts.token === undefined
  let taskmgrGeneratedToken: string | null = null
  try {
    // ---- 会话标题折叠缓存（v0.12.0 可视化批）：人读标题由 session/title 事件折叠 ----
    // v4 header 无 title 字段（persistence catalog 实核），旧 `header.title` 恒缺失 →
    // 面板全是 #id8。readTitleSnapshots 要读全量日志折叠，故：只折活跃候选（sessions()
    // 内圈定）、命中缓存不重折（TTL 60s，含负缓存防「无标题会话」每 tick 重折）、
    // 单次批量上限 TITLE_BATCH、整体 fail-open（缺 = 回退名，绝不炸聚合）。
    const titleCache = new Map<string, { title: string | null; at: number }>()
    const TITLE_TTL_MS = 60_000
    const TITLE_BATCH = 32
    // P3-21：标题缓存有界——条目带 TTL 但 Map 本体此前永不收缩（每个出现过的
    // 会话一条，长驻进程线性涨）。超 256 条先清过期，仍超则按插入序丢最旧。
    const TITLE_CACHE_CAP = 256
    let titleApiWarned = false
    const fillTitles = async (rows: TaskSessionSeed[], candidates: ReadonlySet<string>): Promise<void> => {
      const q = sessionQuerySvc()
      if (!q || typeof q.readTitleSnapshots !== 'function') {
        if (!titleApiWarned) {
          titleApiWarned = true
          stderr('session titles: sessionQuery.readTitleSnapshots unavailable — 面板标题回退 #短id（0.2.1-rc.3 应有该 API，见排障手册）')
        }
        return
      }
      const now = Date.now()
      const missing: TaskSessionSeed[] = []
      for (const row of rows) {
        if (row.sessionId === undefined || !candidates.has(row.sessionId)) continue
        const hit = titleCache.get(row.sessionId)
        if (hit !== undefined && now - hit.at < TITLE_TTL_MS) {
          if (hit.title !== null) row.title = hit.title
          continue
        }
        missing.push(row)
      }
      if (missing.length === 0) return
      const ids = missing.slice(0, TITLE_BATCH).map((r) => r.sessionId)
      try {
        const results = await q.readTitleSnapshots(ids)
        const byId = new Map<string, string | null>()
        for (const res of results) {
          if (res === null || typeof res !== 'object' || res.status !== 'fulfilled') continue
          const sid = typeof res.sessionId === 'string' ? res.sessionId : null
          if (sid === null) continue
          const value = res.value as Record<string, unknown> | undefined
          const snap = value?.title as Record<string, unknown> | undefined
          byId.set(sid, typeof snap?.title === 'string' && snap.title !== '' ? snap.title : null)
        }
        for (const row of missing) {
          const cached: { title: string | null; at: number } = { title: byId.get(row.sessionId) ?? null, at: now }
          titleCache.set(row.sessionId, cached)
          if (cached.title !== null) row.title = cached.title
        }
        if (titleCache.size > TITLE_CACHE_CAP) {
          for (const [k, v] of titleCache) {
            if (titleCache.size <= TITLE_CACHE_CAP) break
            if (now - v.at >= TITLE_TTL_MS) titleCache.delete(k)
          }
          while (titleCache.size > TITLE_CACHE_CAP) {
            const oldest = titleCache.keys().next()
            if (oldest.done === true) break
            titleCache.delete(oldest.value)
          }
        }
      } catch (e: unknown) {
        stderr(`session titles fold failed (fail-open, 回退 #短id): ${String((e as Error)?.message ?? e)}`)
      }
    }
    // ---- v0.14.2 会话级 token 归因（插件层方案，根因三：identity 键 pfx: 与会话键
    // sess: 不相交 ⇒ 会话 tokensTotal 恒 null ⇒ 会话卡/通道矩阵 tok/s 恒 0）。
    // 每帧（aggregate 内 Promise.all 之后）观察一次：pfx 增量分摊给运行中会话
    // （1 个 = 全额，N 个 = 均摊标共享；精确 sess: 台账在聚合层优先）。----
    const tokenAttributor = new TokenAttributor()
    let runningSessionIds: string[] = [] // sessions() 每帧刷新（status==='running'）
    let lastStatsIdentityTokens: Record<string, number> | null = null // schedulerStats() 每帧缓存
    let lastAttribution: AttributionSnapshot = { cumulative: {}, sharedSessionIds: new Set() }
    const sources: TaskSources = {
      async sessions(): Promise<TaskSessionSeed[]> {
        const rows: TaskSessionSeed[] = []
        const live = new Map<string, 'running' | 'idle'>()
        try {
          const list = agentsSvc()?.list?.() ?? []
          for (const a of list) {
            const sid = sessionIdLike(a.session ?? a)
            if (sid === null) continue
            live.set(sid, a.status === 'running' ? 'running' : 'idle')
          }
        } catch { /* agents 不可用 → ghost 推导 */ }
        // 标题折叠候选：live agent 的会话 + 桌面当前打开的会话（record.live）——
        // 归档历史会话不折（readTitleSnapshots 要读全量日志，语料大时贵；它们默认
        // 被面板「只看活跃」过滤隐藏，人读场景不需要）。
        const titleCandidates = new Set<string>()
        // 短 id：剥 `session-` 前缀再截 8 位（0.2.1-rc.3 实测 id 形如 `session-<uuid>`，
        // 直接截前 8 位得 "#session-"，毫无分辨力——可视化批沙箱实测修）
        const shortName = (sid: string): string => `#${sid.replace(/^session-/, '').slice(0, 8)}`
        const cwdOf = (header: Record<string, unknown> | undefined): string | null =>
          typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : null
        try {
          const records = (await sessionQuerySvc()?.listSessions()) ?? []
          const childrenOf = new Map<string, number>()
          for (const rec of records) {
            const header = rec.header as Record<string, unknown> | undefined
            const parent = typeof header?.parentSession === 'string' ? header.parentSession
              : typeof rec.parentSessionId === 'string' ? rec.parentSessionId : null
            const self = sessionIdLike(rec)
            if (parent !== null && self !== null && parent !== self) {
              childrenOf.set(parent, (childrenOf.get(parent) ?? 0) + 1)
            }
          }
          for (const rec of records) {
            const sid = sessionIdLike(rec)
            if (sid === null) continue
            const header = rec.header as Record<string, unknown> | undefined
            const parent = typeof header?.parentSession === 'string' ? header.parentSession
              : typeof rec.parentSessionId === 'string' ? rec.parentSessionId : null
            const st = live.get(sid)
            if (st !== undefined || rec.live === true) titleCandidates.add(sid)
            rows.push({
              sessionId: sid,
              name: typeof header?.title === 'string' && header.title !== '' ? header.title : shortName(sid),
              title: null,
              workspace: cwdOf(header),
              status: st ?? 'ghost',
              parentSessionId: parent,
              children: childrenOf.get(sid) ?? 0,
              lastTokens: null, // E15 影子期从身份/usage 账本补（TaskTokensSeed 源）
            })
          }
        } catch { /* sessionQuery 不可用 → 仅活 agent 行 */ }
        for (const [sid, status] of live) {
          if (!rows.some((r) => r.sessionId === sid)) {
            titleCandidates.add(sid)
            rows.push({ sessionId: sid, name: shortName(sid), title: null, workspace: null, status, parentSessionId: null, children: 0, lastTokens: null })
          }
        }
        // v0.14.1（2026-10-30 ghost 剔除）：ghost（历史归档）会话**不进 wire**——
        // 客户端 v0.13.0 起「已结束会话一律不显示」，ghost 行在 wire 上是纯开销：
        // 641 行里 637 行 ghost，全量帧 256KB、每条 SSE 新连接连发两帧、delta 引擎
        // 每秒对全量行做 JSON 指纹。会话存在性/children 统计仍用全量 records（上方
        // childrenOf 不受影响），只是不再把 ghost 行发给客户端。
        const activeRows = rows.filter((r) => r.status !== 'ghost')
        await fillTitles(activeRows, titleCandidates)
        runningSessionIds = activeRows
          .filter((r) => r.status === 'running' && typeof r.sessionId === 'string')
          .map((r) => r.sessionId as string)
        return activeRows
      },
      async schedulerStats() {
        if (gw === null) return null
        // v0.13.0：归一化后再进聚合——原样透传是接线 bug（端点顶层 identities 是
        // 台账快照 {modes,top,tracked} 不是 Record，per-row 在途/排队恒 0）；
        // normalize 同时带出身份累计 token（identityTokens → tokensTotal → 客户端 tok/s）。
        const raw = (await fetchJson(gw.port, '/scheduler/stats', cfg.adminToken)) as unknown
        const seed = normalizeSchedulerStats(raw)
        if (seed !== null) lastStatsIdentityTokens = seed.identityTokens ?? {}
        return seed
      },
      attributedTokens() {
        // 归因观察点：aggregate 在 Promise.all（sessions + schedulerStats）之后调本源，
        // 此时 runningSessionIds / lastStatsIdentityTokens 均为本帧值。网关未起/无数据
        // → 不观察（基线不动，恢复后首帧按首见处理，不产生虚假增量）。
        if (lastStatsIdentityTokens === null) return lastAttribution ? { cumulative: { ...lastAttribution.cumulative }, sharedSessionIds: lastAttribution.sharedSessionIds } : null
        lastAttribution = tokenAttributor.observe({
          identityTokens: lastStatsIdentityTokens,
          runningSessionIds,
        })
        return { cumulative: { ...lastAttribution.cumulative }, sharedSessionIds: lastAttribution.sharedSessionIds }
      },
      consoleJobs(): TaskConsoleSeed[] {
        const rows: TaskConsoleSeed[] = []
        for (const sessionId of consoleJobIndex.values()) {
          rows.push({ sessionId, status: 'running' })
        }
        return rows
      },
      memStat() {
        if (memPools.size === 0) return null
        const sessions: Record<string, { bytes: number; limitBytes?: number }> = {}
        let poolLimitBytes = 0
        for (const pool of memPools.values()) {
          try {
            const s = pool.stat()
            for (const [sid, v] of Object.entries(s.sessions)) {
              const prev = sessions[sid]?.bytes ?? 0
              // P3-18：行级分母 = 该会话所属池自身的 limit（Σ 各池 limit 会稀释
              // 多池时的行级占用率；单池时与 Σ 相等，行为不变）。
              sessions[sid] = { bytes: prev + v.bytes, limitBytes: s.poolLimitBytes }
            }
            poolLimitBytes += s.poolLimitBytes
          } catch { /* 单池失败不连坐 */ }
        }
        return { sessions, poolLimitBytes: poolLimitBytes > 0 ? poolLimitBytes : cfg.mem.poolLimitMB * 1_048_576 }
      },
      recentTokens() { return [] }, // E15 校准后接身份/usage 账本
    }
    const publisher = new TaskPublisher({ sources, reds: redBoard })
    // v0.12.0 子模块开关板：控制面四动作（gateway-on/off、module-on/off）的执行体。
    // 语义：改状态 → 落地运行时效果 → 持久化（fail-open）→ 审计 + 总线广播。
    // 回执 ok:true + reason = 带提示的成功（如 disposer-unavailable / persist-failed）。
    const applyModuleSwitch = (name: ModuleName, v: boolean): { ok: boolean; reason?: string } => {
      let note: string | undefined
      try {
        if (name === 'gateway') {
          const g = gw
          if (g !== null && typeof g.setEnabled === 'function') {
            g.setEnabled(v)
            if (g.mode !== 'primary') note = 'gateway-not-primary (client mode: real switch lives in primary instance)'
          } else {
            note = 'gateway-absent-or-legacy (state persisted; applies next start)'
          }
        } else if (name === 'sentinel') {
          if (sentinel !== null) { if (v) sentinel.start(); else sentinel.stop() }
          else note = 'sentinel-not-mounted'
        } else if (name === 'discipline') {
          const r = disciplineFace.switch?.(v)
          if (r === undefined) note = 'discipline-not-mounted'
          else if (!r.ok) return { ok: false, ...(r.note !== undefined ? { reason: r.note } : {}) }
          else if (r.note !== undefined) note = r.note
        }
        // taskmgr/console/mem/budget：消费点直读 modEnabled（tick/工具/池/闸门），无独立动作。
      } catch (e: unknown) {
        return { ok: false, reason: String((e as Error)?.message ?? e) }
      }
      const saved = setModuleState(name, v)
      if (!saved) note = [note, 'persist-failed (in-memory only)'].filter(Boolean).join('; ')
      try { shellAudit.write({ event: 'MODULE_TOGGLE', module: name, enabled: v }) } catch { /* 审计失败不阻断 */ }
      bus.publish('control', 'module', { module: name, enabled: v })
      stderr(`module ${name} -> ${v ? 'on' : 'off'}${note !== undefined ? ` (${note})` : ''}`)
      return { ok: true, ...(note !== undefined ? { reason: note } : {}) }
    }
    const taskActions = {
      async execute(req: TaskActionRequest): Promise<TaskActionResult> {
        // ---- v0.12.0 控制面四动作（key = 'gateway' 或模块名）----
        if (req.action === 'gateway-on' || req.action === 'gateway-off') {
          return { ...applyModuleSwitch('gateway', req.action === 'gateway-on'), action: req.action, key: req.key }
        }
        if (req.action === 'module-on' || req.action === 'module-off') {
          if (!isModuleName(req.key)) return { ok: false, action: req.action, key: req.key, reason: 'unknown-module' }
          return { ...applyModuleSwitch(req.key, req.action === 'module-on'), action: req.action, key: req.key }
        }
        // ---- v0.14.0 运行时调参（admin-set；白名单 = HTTP /scheduler/admin/config 键面）----
        // 预算两键走壳层自有 BudgetManager.setLimits（免 HTTP 免 token）；调度键经
        // StartedGateway.adminApply 进程内直调 applier 注册表（HTTP admin 在缺省
        // 不配 adminToken 时 401，面板调参由此桥承担）。值语义与 HTTP 热切一致：
        // 运行时值不回写配置文件，重启回配置文件值。
        if (req.action === 'admin-set') {
          const key = req.key
          const value = req.value
          if (key === 'budget.dayLimitTokens' || key === 'budget.taskLimitTokens') {
            if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
              return { ok: false, action: req.action, key, reason: 'value must be a non-negative finite number' }
            }
            const n = Math.floor(value)
            try {
              // 0 = 不限（面板语义：清空/0 → null；n>0 → 日加权 token 限额）
              if (key === 'budget.dayLimitTokens') budget.setLimits({ dayLimitTokens: n === 0 ? null : n })
              else budget.setLimits({ taskLimitTokens: n === 0 ? null : n })
              stderr(`admin-set ${key} -> ${n === 0 ? 'unlimited' : n} (shell BudgetManager)`)
              return { ok: true, action: req.action, key }
            } catch (e: unknown) {
              return { ok: false, action: req.action, key, reason: String((e as Error)?.message ?? e) }
            }
          }
          const SCHEDULER_KEYS = ['rpm', 'queueDeadlineMode', 'reserveSlotForHigh', 'queueFullRatio', 'concurrency', 'gateway.enabled']
          if (!SCHEDULER_KEYS.includes(key)) {
            return { ok: false, action: req.action, key, reason: 'key-not-whitelisted' }
          }
          const g = gw
          if (g === null || typeof g.adminApply !== 'function') {
            return { ok: false, action: req.action, key, reason: 'gateway-absent-or-legacy (client mode / pre-0.14)' }
          }
          try {
            const r = g.adminApply({ [key]: value })
            if (r.rejected[key] !== undefined) {
              return { ok: false, action: req.action, key, reason: r.rejected[key] }
            }
            stderr(`admin-set ${key} -> ${JSON.stringify(value) ?? 'null'} (gateway bridge)`)
            return { ok: true, action: req.action, key }
          } catch (e: unknown) {
            return { ok: false, action: req.action, key, reason: String((e as Error)?.message ?? e) }
          }
        }
        // ---- v0.19.0 上游热改（upstream-set；key = upstream alias）----
        // 先在候选对象上校验（不污染现值），过验后字段赋值热切（数据面转发路径
        // 逐请求现读 cfg.upstreams[alias] 活对象，新请求即用新值；在途跑完旧值）
        // + 覆盖文件落盘（重启保持）。新增/删除上游不在键面（unit 启动构建，
        // 只能改配置文件 + 重启）。内联 key 只进覆盖文件（0600），绝不进 stderr。
        if (req.action === 'upstream-set') {
          const alias = req.key
          // AG-5：alias 安全闸先行——`cfg.upstreams[alias]` 裸查走原型链，`__proto__`
          // 命中访问器过掉 undefined 守卫后 applyPatchTo 把可控字段写上原型（进程级
          // 污染）；`constructor` 落进覆盖文件持久化并造出无鉴权转发路由。一律拒绝。
          if (!isSafeUpstreamAlias(alias)) {
            return { ok: false, action: req.action, key: alias, reason: 'invalid-upstream-alias' }
          }
          const u = cfg.upstreams[alias]
          if (u === undefined || !Object.hasOwn(cfg.upstreams, alias)) {
            return { ok: false, action: req.action, key: alias, reason: 'unknown-upstream' }
          }
          const g = gw
          if (g === null || g.mode !== 'primary') {
            return { ok: false, action: req.action, key: alias, reason: 'gateway-not-primary (client mode or still starting)' }
          }
          if (req.value === undefined || req.value === null || typeof req.value !== 'object' || Array.isArray(req.value)) {
            return { ok: false, action: req.action, key: alias, reason: 'patch must be an object' }
          }
          const sanitized = sanitizePatch(req.value)
          if (sanitized.patch === undefined) return { ok: false, action: req.action, key: alias, reason: sanitized.error ?? 'invalid patch' }
          const patch = sanitized.patch
          if (Object.keys(patch).length === 0) return { ok: false, action: req.action, key: alias, reason: 'empty patch' }
          const candidate = { ...u }
          applyPatchTo(candidate, patch)
          const entryError = validateEntry(candidate)
          if (entryError !== null) return { ok: false, action: req.action, key: alias, reason: entryError }
          applyPatchTo(u, patch)
          upstreamOverridePatch[alias] = { ...(upstreamOverridePatch[alias] ?? {}), ...patch }
          let persisted = true
          try {
            await saveUpstreamOverride(overrideFile, upstreamOverridePatch)
          } catch (e: unknown) {
            persisted = false
            stderr(`upstream override persist failed (${String((e as Error)?.message ?? e)}) — hot-applied only`)
          }
          stderr(`upstream-set ${alias} fields=${Object.keys(patch).join(',')} (${persisted ? 'hot-applied + persisted' : 'hot-applied, persist FAILED'})`)
          return { ok: true, action: req.action, key: alias }
        }
        // ---- v0.20.0 混合通道（mix-import / mix-upstream-set）----
        // 导入 = 现读 dsh provider 目录（key 留在 dsh credentials，本插件不经手）；
        // 上游设置 = 启用/并发/autoModel 白名单三键，热改 + 落盘 + 触发选择器刷新
        // （handle.replace → llm/adapters-updated）。模型列表随导入刷新，面板不逐键改。
        if (req.action === 'mix-import') {
          const r = await mixImport()
          // 选择器刷新只在导入成功后广播——失败的导入什么都没改，不该触发
          // adapters-updated（总校验 P3）。
          if (!r.ok) return { ok: false, action: req.action, key: req.key, reason: r.reason ?? 'import failed' }
          mixFace.replace?.()
          // AG-6：models 均空时回执带 warning（面板可见的响亮警告，不再静默 ok）。
          return { ok: true, action: req.action, key: req.key, ...(r.warning !== undefined ? { warning: r.warning } : {}) }
        }
        if (req.action === 'mix-upstream-set') {
          const provider = req.key
          const u = mixUpstreams.get(provider)
          if (u === undefined) return { ok: false, action: req.action, key: provider, reason: 'unknown-mix-upstream (先执行导入)' }
          if (req.value === undefined || req.value === null || typeof req.value !== 'object' || Array.isArray(req.value)) {
            return { ok: false, action: req.action, key: provider, reason: 'patch must be an object' }
          }
          const v = req.value as Record<string, unknown>
          // 两遍式：先全键校验、后逐键落内存（与 upstream-set / upstream-admin
          // 同纪律）。此前边校验边改内存，前面的键已翻转、后面的键校验失败时
          // 留下「内存已变、盘未落、调用方收到失败」的脏态（总校验 P2）。
          let enabled: boolean | undefined
          let concurrency: number | undefined
          let autoModel: string | null | undefined
          if (v['enabled'] !== undefined) {
            if (typeof v['enabled'] !== 'boolean') return { ok: false, action: req.action, key: provider, reason: 'enabled must be boolean' }
            enabled = v['enabled']
          }
          if (v['concurrency'] !== undefined) {
            if (typeof v['concurrency'] !== 'number' || !Number.isInteger(v['concurrency']) || v['concurrency'] < 1) {
              return { ok: false, action: req.action, key: provider, reason: 'concurrency must be an integer >= 1' }
            }
            concurrency = Math.min(v['concurrency'], MIX_MAX_CONCURRENCY)
          }
          if (v['autoModel'] !== undefined) {
            if (v['autoModel'] !== null && typeof v['autoModel'] !== 'string') {
              return { ok: false, action: req.action, key: provider, reason: 'autoModel must be a string or null' }
            }
            autoModel = v['autoModel'] === null || v['autoModel'] === '' ? null : v['autoModel']
            // P3-26：autoModel 须在当前模型表内（此前无校验 + 执行期静默回退首
            // 模型——写坏决策无感知）。null = 清除（恢复纯首模型语义，放行）。
            if (autoModel !== null && !u.models.some((m) => m.id === autoModel)) {
              return { ok: false, action: req.action, key: provider, reason: `autoModel "${autoModel}" not in models（先重新导入刷新模型表）` }
            }
          }
          if (enabled !== undefined) u.enabled = enabled
          if (concurrency !== undefined) {
            u.concurrency = concurrency
            mixScheduler.setLimit(provider, concurrency)
          }
          if (autoModel !== undefined) u.autoModel = autoModel
          let persisted = true
          try {
            await saveMixState(mixOverride, mixUpstreams)
          } catch (e: unknown) {
            persisted = false
            stderr(`mix state persist failed (${String((e as Error)?.message ?? e)}) — hot-applied only`)
          }
          mixFace.replace?.()
          stderr(`mix-upstream-set ${provider} fields=${Object.keys(v).join(',')} (${persisted ? 'hot-applied + persisted' : 'hot-applied, persist FAILED'})`)
          return { ok: true, action: req.action, key: provider }
        }
        if (req.action === 'kill-subagent') {
          const child = typeof req.childSessionId === 'string' && req.childSessionId !== ''
            ? req.childSessionId
            : (req.key.startsWith('sess:') ? req.key.slice(5) : null)
          if (child === null) return { ok: false, action: req.action, key: req.key, reason: 'missing-child-session' }
          try {
            const handle = agentsFace.get(child)
            if (handle !== undefined && typeof handle.cancel === 'function') {
              handle.cancel('agentos-taskmgr:kill-subagent')
              return { ok: true, action: req.action, key: req.key }
            }
            return { ok: false, action: req.action, key: req.key, reason: 'agent-not-live' }
          } catch (e: unknown) {
            return { ok: false, action: req.action, key: req.key, reason: String((e as Error)?.message ?? e) }
          }
        }
        // 中断/暂停受理：§6 pendingSignal 语义与 nice+10 的接线随 E13 真机核验
        // （丢失批次同口径）；此处显式 ok:false 让面板呈灰而非误报成功。
        return { ok: false, action: req.action, key: req.key, reason: 'pending-E13' }
      },
    }
    // v0.20.1 C-1/D2a：token 容器（taskRouteOpts）已在 §7 块外声明——route 层每请求
    // 惰性重读 opts.token；下方 started.then 回灌生成态 adminToken 后，生成态部署的
    // taskmgr 三路由即刻受 Bearer 保护（此前 cfg.adminToken undefined ⇒ 不鉴权裸奔）。
    const taskRoutes = createTasksRoutes(publisher, taskActions, taskRouteOpts)
    taskRoutesRef = taskRoutes
    // v0.20.1 C-1/D2a：生成态 admin token 回灌——startGateway 确认 primary 后经
    // StartedGateway.adminToken 交回壳层，写入 taskRouteOpts（route 层每请求重读）
    // ⇒ 未配 adminToken 的部署 taskmgr 三路由也即刻受 Bearer 保护。client 模式 /
    // 启动失败不回灌。面板自举：生成 token 经 /agentos/status 的
    // subsystems.taskmgr.token 段披露（仅回灌态披露；配置态 adminToken 不经
    // status 复读），lib/client.js 首次轮询自举后带 Bearer 重连 SSE/动作口。
    void started.then((g) => {
      if (disposed || g === null || g.mode !== 'primary') return
      const t = g.adminToken
      if (typeof t === 'string' && t.length > 0 && taskRouteOpts.token === undefined) {
        taskRouteOpts.token = t
        taskmgrGeneratedToken = t
        stderr('taskmgr routes: generated admin token fed back — Bearer auth enforced (v0.20.1 C-1)')
      }
    })
    const wsRegisterRoutes = (svcInstance: unknown): void => {
      const ws = svcInstance as WebServerService
      if (typeof ws.register !== 'function') {
        stderr('webServer service has no register — taskmgr routes not mounted')
        return
      }
      for (const r of taskRoutes.routes) {
        try { taskmgrOffs.push(ws.register(r)) } catch (e: unknown) {
          stderr(`taskmgr route register failed (${String(r.path)}): ${String((e as Error)?.message ?? e)}`)
        }
      }
      stderr(`taskmgr routes mounted: ${TASKS_PATH} ${TASKS_STREAM_PATH} ${TASKS_ACTION_PATH}`)
    }
    mountOnService('webServer', 'taskmgr route register', wsRegisterRoutes)
    // 1s tick（无订阅者 5s 降频，§10.2）；v0.12.0：taskmgr 模块关 = tick 停（面板
    // 路由仍在——控制面动作还要走它；重开模块后下一 tick 自动恢复刷新）。
    // AG-8：句柄提升作用域（taskmgrTick）——dispose 体 clearInterval（此前永不
    // 清理：HMR/重挂载一次漏一条常驻聚合循环，每 1s listSessions 全语料 + fetchJson）。
    let tickCount = 0
    // AG-22 ①②：在途 console job 每 tick 对账——终态（含被归档降级、无人轮询的
    // plain async）与已过期（status throw）一律除名。offset 取 MAX_SAFE_INTEGER =
    // 只 open+fstat+close 不读内容（零拷贝对账）。面板「在途」列不再虚高。
    const sweepConsoleIndex = (): void => {
      if (consoleHost === null) return
      for (const jobId of [...consoleJobIndex.keys()]) {
        try {
          const r = consoleHost!.status(jobId, Number.MAX_SAFE_INTEGER)
          if (r.done) consoleJobIndex.delete(jobId)
        } catch {
          consoleJobIndex.delete(jobId)
        }
      }
    }
    const tick = setInterval(() => {
      tickCount += 1
      sweepConsoleIndex()
      if (modEnabled('taskmgr') && (publisher.subscriberCount() > 0 || tickCount % 5 === 0)) {
        void publisher.refresh().catch(() => { /* 六源抖动吸收，下一 tick 重试 */ })
      }
    }, 1_000)
    tick.unref?.()
    taskmgrTick = tick
  } catch (e: unknown) {
    stderr(`taskmgr subsystem failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
  }

  // ============ 8) C7 哨兵（§29.3：只告警不自愈） ============
  const sentinelAlerts: Sentinel.Alert[] = []
  let sentinel: Sentinel | null = null
  try {
    sentinel = new Sentinel({
      checks: {
        gatewayHealth: async () => {
          const g = gw
          if (g === null) return { ok: false, detail: 'gateway not started (degraded)' }
          const h = await fetchJson(g.port, HEALTH_PATH)
          return h !== null ? { ok: true, detail: `health ok (mode=${String(h['mode'] ?? 'unknown')})` } : { ok: false, detail: `health unreachable on :${g.port}` }
        },
        instanceCount: async () => {
          // §29.3 实例数核对（v0.7.1 收口批由恒真桩改真核对）：周期探活本配置
          // 端口 health，按 §5.9 探活语义判「第二实例在场」（判定语义与 fetch
          // 注入 seam 见 sentinel.ts checkInstanceCount 头注；探活失败=无法
          // 判定不误报；防抖/去重/恢复沿用 Sentinel 状态机）。§5.9 启动路径
          // 单例强制仍是第一道闸，此处是周期复核。
          const g = gw
          return checkInstanceCount({
            port: cfg.port,
            healthPath: HEALTH_PATH,
            selfMode: g === null ? 'absent' : g.mode,
            pluginId: name,
          })
        },
        takeoverMap: async () => ({ ok: true, detail: 'not-taken-over（P3 接管前 provider 直连，无清单可核）' }),
        loopLag: createLoopLagCheck({ portOf: () => (gw === null ? null : gw.port) }),
        rssFd: async () => {
          const rss = process.memoryUsage().rss
          const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.()?.length ?? 0
          const mb = Math.round(rss / 1_048_576)
          return mb <= 1_536
            ? { ok: true, detail: `rss ${mb}MB, handles ${handles}` }
            : { ok: false, detail: `rss ${mb}MB > 1.5GB 预算（§29.3-C9）` }
        },
      },
      intervalMs: 60_000,
      alert: (entry) => {
        sentinelAlerts.push(entry)
        if (sentinelAlerts.length > 256) sentinelAlerts.shift()
        stderr(`sentinel ${entry.kind}: ${entry.item} — ${entry.detail}`)
        bus.publish('sentinel', entry.kind, entry as unknown)
      },
    })
    void started.then((g) => {
      if (disposed || g === null || sentinel === null) return
      // v0.12.0：sentinel 子模块开关（持久化关态 = 不启动周期巡检；面板可再开）。
      if (!modEnabled('sentinel')) {
        stderr('sentinel not started (module disabled by persisted state)')
        return
      }
      void sentinel.checkOnce().catch(() => { /* 首轮失败留给周期 */ })
      sentinel.start()
    })
  } catch (e: unknown) {
    stderr(`sentinel init failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
  }

  // ============ 9) AGENTS 纪律段（§30-P3：enforce 才注入；v0.12.0 可运行时开关） ============
  try {
    const section = buildDisciplineSection({
      mode: cfg.gateway.mode,
      upstreamNames: Object.keys(cfg.upstreams),
    })
    // v0.12.0 纪律段运行时开关：保存服务引用与注销器——面板 module-off 即摘段、
    // module-on 即重挂（section() 返回值非函数的宿主形态降级为「重启生效」，回执注明）。
    let systemPromptSvc: SystemPromptService | null = null
    let disciplineOff: (() => void) | null = null
    const mountDiscipline = (): { ok: boolean; note?: string } => {
      if (systemPromptSvc === null) return { ok: false, note: 'systemPrompt-service-absent' }
      if (disciplineOff !== null) return { ok: true, note: 'already-mounted' }
      if (section === null) return { ok: false, note: 'section-unavailable' }
      const off = systemPromptSvc.section(section)
      disciplineOff = typeof off === 'function' ? (off as () => void) : null
      stderr(`discipline section injected (mode=${cfg.gateway.mode})`)
      return disciplineOff === null ? { ok: true, note: 'disposer-unavailable (removal needs restart)' } : { ok: true }
    }
    const unmountDiscipline = (): { ok: boolean; note?: string } => {
      if (disciplineOff === null) return { ok: false, note: 'disposer-unavailable (removal needs restart)' }
      try { disciplineOff() } catch (e: unknown) {
        disciplineOff = null
        return { ok: false, note: `disposer-threw: ${String((e as Error)?.message ?? e)}` }
      }
      disciplineOff = null
      stderr('discipline section removed (module-off)')
      return { ok: true }
    }
    /** 面板动作面出口（module-on/off 的 discipline 分支用）。 */
    const disciplineSwitch = (v: boolean): { ok: boolean; note?: string } => (v ? mountDiscipline() : unmountDiscipline())
    mountOnService('systemPrompt', 'discipline section', (svcInstance) => {
      const spSvc = svcInstance as SystemPromptService
      if (section === null || typeof spSvc.section !== 'function') {
        stderr('systemPrompt service has no section — discipline not mounted')
        return
      }
      systemPromptSvc = spSvc
      if (modEnabled('discipline')) mountDiscipline()
      else stderr('discipline section skipped (module disabled by persisted state)')
    })
    // 挂到动作面可达的壳层记录（applyModuleSwitch 闭包引用）。
    disciplineFace.switch = disciplineSwitch
  } catch (e: unknown) {
    stderr(`discipline section failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
  }

  // ============ 10) 网关事件三桥（P8 壳层桥接；primary 态才有 telemetry） ============
  let offAdmission: (() => void) | null = null
  let offUsage: (() => void) | null = null
  let offRest: Array<() => void> = []
  void started.then((g) => {
    // AG-9：清理后兑现不再挂桥——挂上已 close 的网关 = 退订器悬空（offRest 等
    // 已被清理体快照遗漏）且事件永不再来。
    if (disposed) return
    const ev = g?.telemetry?.events
    if (!ev) return
    try {
      offAdmission = ev.on('admission', (p) => {
        bus.publish('gateway', 'admission', p as unknown)
        if (p.action === 'admitted') {
          try { ledger.commit(p.id, p.upstream) } catch { /* 对账面失败不阻断转发 */ }
          // 影子预算闸门（§29.4-2，只告警不拦截）：准入侧 check 上升沿告警
          if (modEnabled('budget')) shadowBudgetCheck(p.identityKey)
        }
        if ((p.action === 'timeout' || p.action === 'backpressure') && p.identityKey.startsWith('sess:')) {
          redBoard.mark(p.identityKey, p.action === 'backpressure' ? 'backpressure' : 'queue-timeout', typeof p.code === 'string' ? p.code : undefined)
          bus.publish('taskmgr', 'red', { key: p.identityKey, reason: p.action })
        }
      })
      offUsage = ev.on('usage', (p) => {
        bus.publish('gateway', 'usage', p as unknown)
        if (p.usage !== null) {
          try { budget.record(p.identityKey, p.usage) } catch { /* 预算记账失败不阻断 */ }
        }
        try { ledger.deliver(p.id) } catch { /* 同上 */ }
        // 影子预算闸门（§29.4-2，只告警不拦截）：记账后 check，超限上升沿告警
        if (modEnabled('budget')) shadowBudgetCheck(p.identityKey)
      })
      offRest = [
        ev.on('status429', (p) => { bus.publish('gateway', 'status429', p as unknown) }),
        ev.on('circuit', (p) => { bus.publish('gateway', 'circuit', p as unknown) }),
        ev.on('dedup', (p) => { bus.publish('gateway', 'dedup', p as unknown) }),
        ev.on('cache', (p) => { bus.publish('gateway', 'cache', p as unknown) }),
        ev.on('cache_migrate', (p) => { bus.publish('gateway', 'cache_migrate', p as unknown) }),
        ev.on('cache_churn', (p) => { bus.publish('gateway', 'cache_churn', p as unknown) }),
      ]
      stderr('gateway telemetry bridges mounted (bus/budget/ledger/redlight)')
    } catch (e: unknown) {
      stderr(`telemetry bridge failed: ${String((e as Error)?.message ?? e)} (§12.4 fail-open)`)
    }
  })

  // ============ 11) /agentos/status（v1 原样 + subsystems 视图） ============
  // budget/ledger 段全量视图（v0.7.1 收口批）：只在既有段内**加字段**（消费兼容
  // ——既有形状不动），取数 fail-open（视图故障降级为缺字段，不炸 status 路由）。
  /** budget 段全量：当日已用/限额/剩余 + 暂停态（§29.4-2 快照关键字段）。 */
  const budgetStatusView = (): Record<string, unknown> => {
    try {
      const s = budget.snapshot()
      return {
        state: s.state,
        pausedReason: s.pausedReason,
        day: s.day,
        limits: s.limits,
        trips: s.trips,
        tasksTracked: s.tasks.length,
        persist: s.persist, // v0.10.0 加字段（既有形状不动）：persistPath 接线可观测（enabled=true = 旁路已关）
      }
    } catch { return {} }
  }
  /** ledger 段补对账合计（§29.4-4 reconcileReport 全局 totals）。 */
  const ledgerReconcileView = (): Record<string, unknown> => {
    try { return { reconcile: ledger.reconcileReport().totals } } catch { return {} }
  }
  /**
   * AG-4：/agentos/status 读面三档闸。status 经 webServer.register 挂载，**不在
   * dsh 认证墙内**（KB web-server.md + AGENTS 0.2.0 实测）——此前无鉴权回吐生成态
   * admin token（subsystems.taskmgr.token，C-1 面板自举通道），任意本地无凭据进程
   * 裸 GET 即得 token → 直达 taskmgr 动作口（杀 agent/热改预算/改上游），且无
   * 动作口同款 Origin/Host 硬锚（DNS rebinding 场景浏览器可读）。三档：
 *   - 'full'：请求方已持有效秘密——① agentos Bearer（taskmgr 回灌 token 恒时
 *     比对，e14 D1 探活/已自举面板同款）或 ② 宿主浏览器会话（ctx.connection.
 *     requestRejection：Host/Origin 围栏 + dsh-auth cookie 恒时校验，KB
 *     web-server.md cordis-surface 实证——面板同源 fetch 自动带 cookie，
 *     C-1 自举通道不死）。
 *   - 'denied'：connection 在场且裁决拒绝（拒绝码原样映射 401/403）。
 *   - 'readonly'：connection 服务缺席 / 无 requestRejection / 调用抛错（假宿主、
 *     headless 形态）时的降级——载荷照旧但**剥 token 段**（裸 GET 拿不到 token，
 *     加粗要求的最底线），另套 Host 回环硬锚（hostIsLoopback：无 Origin 的 GET
 *     锚不到 Origin，只锚 Host——rebinding 域名直接 401）。
   * 残余风险（与 commit message 同步）：'readonly' 档载荷仍披露拓扑（上游/provider
   * 清单，审计 P3 既有口径）；宿主 cookie 被本机他进程窃取的场景与 dsh 认证墙同级，
   * 超出本插件防线。
   */
  const statusAccessView = (req: IncomingMessage): 'full' | 'readonly' | 'denied' => {
    // 桩/退化防御：headers 缺席（旧测试直调 handler 喂 {}）按「无法核验」落
    // readonly（剥 token 读面）——真实 HTTP 请求恒有 headers。
    const headers: IncomingMessage['headers'] = req.headers ?? {}
    // ① 有效 agentos Bearer 直通（先于 connection——探活/脚本无需浏览器会话）。
    const tk = taskRouteOpts.token
    if (typeof tk === 'string' && tk !== '') {
      const header = headers.authorization
      if (typeof header === 'string') {
        const m = /^Bearer\s+(.+)$/i.exec(header.trim())
        const presented = m?.[1]
        if (presented !== undefined && eqConstantTime(presented, tk)) return 'full'
      }
    }
    // ② 宿主连接认证。ctx.get 经 cordis 代理可能抛 without-inject（文件头「实炸
    // 教训」）——探测整体 try 包裹；requestRejection 返回 undefined = 放行。
    try {
      const conn = ctx.get('connection') as { requestRejection?: (r: unknown) => unknown } | null | undefined
      if (conn !== null && typeof conn === 'object' && typeof conn.requestRejection === 'function') {
        return conn.requestRejection(req) === undefined ? 'full' : 'denied'
      }
    } catch { /* connection 探测失败 → 落 readonly 降级（不炸 status） */ }
    // ③ 降级读面：Host 回环硬锚（rebinding/伪造域 401），其余剥 token 放行。
    // Host 头整体缺席（HTTP/1.1 非法形态，仅桩请求可见）= 无从核验 → readonly
    //（token 仍剥），不误伤直调 handler 的既有消费方。
    if (typeof headers.host !== 'string' || headers.host === '') return 'readonly'
    return hostIsLoopback(req) ? 'readonly' : 'denied'
  }
  // 晚激活兼容（2026-10-21 真机修正）：webServer 可能晚于本壳激活，经
  // mountOnService 等到场再挂；真缺席维持不挂（诊断改走网关端点）。
  let statusUnregister: (() => void) | null = null
  mountOnService('webServer', '/agentos/status register', (svcInstance) => {
    const ws = svcInstance as WebServerService
    statusUnregister = ws.register({
    kind: 'exact',
    path: STATUS_PATH,
    handler: async (req, res) => {
      const writeJson = (status: number, body: unknown): void => {
        if (res.headersSent) { try { res.end() } catch { /* 忽略 */ } return }
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      // AG-4：读面闸先行——denied 在一切载荷（含 503/502 降级帧）之前 401，
      // 不给无凭据探测者任何状态预言机。
      const view = statusAccessView(req)
      if (view === 'denied') {
        writeJson(401, { ok: false, plugin: name, error: 'unauthorized (status requires loopback + browser session or admin Bearer)' })
        return
      }
      const g = gw ?? await started.catch(() => null)
      if (!g) {
        writeJson(503, { ok: false, plugin: name, version: VERSION, degraded: true, reason: 'gateway failed to start (§12.4 fail-open): provider 可直连上游' })
        return
      }
      const health = g.mode === 'primary' ? await fetchJson(g.port, HEALTH_PATH) : await fetchJson(g.port, HEALTH_PATH)
      if (!health) {
        writeJson(502, { ok: false, plugin: name, version: VERSION, mode: g.mode, port: g.port, reason: 'gateway health probe failed' })
        return
      }
      writeJson(200, {
        ok: true,
        plugin: name,
        version: VERSION,
        shellMode: g.mode,
        gateway: health,
        // v0.12.0 面板控制面视图（additive 字段，旧消费方不受影响）：
        // gatewayEnabled = 网关管理员开关现值；modules = 七模块启停态；
        // modulesPath/persisted = 开关板持久化诊断。
        gatewayEnabled: typeof g.isEnabled === 'function' ? g.isEnabled() : null,
        // v0.13.0 面板设置页视图（additive）：通道信息卡——配置并发（=通道数基准）、
        // AIMD 区间（热身/收缩边界）、upstream 数与网关模式；改并发需改 profile 配置
        // 并重启（无热切键），面板只读展示。
        gatewayConfig: {
          concurrency: cfg.gateway.concurrency,
          minConcurrency: cfg.gateway.minConcurrency,
          maxConcurrency: cfg.gateway.maxConcurrency,
          mode: cfg.gateway.mode,
          port: cfg.port,
          upstreams: Object.keys(cfg.upstreams).length,
          // v0.19.0 面板「上游」页栏读面：单 upstream 明细（§14.2 脱敏——只回
          // env 名与 hasInlineKey 布尔，内联 key 绝不出门）+ dsh provider 目录
          // 带出（best-effort：llm 服务缺席/未挂 → 空表，面板回退手填）。
          // P3-29：明细与 provider/mix 目录属部署拓扑——仅 full 档披露（readonly
          // 档降级为计数，AG-4 残余风险①收口）。
          ...(view === 'full'
            ? { upstreamDetails: upstreamDetails(cfg), providers: providersView() }
            : { upstreamCount: Object.keys(cfg.upstreams).length }),
          // v0.20.0 面板「上游」页读面：混合通道段（dsh provider 导入源 + 混合上游
          // 运行视图；registered/note 供面板诊断虚拟 provider 注册态）。
          // AG-6：sources 模型数走异步目录现读（llm.listModels）。P3-29：readonly
          // 档只给 registered/note + upstreams 计数（拓扑与统计视图不出门）。
          ...(view === 'full'
            ? { mix: await mixStatusView() }
            : { mixSummary: await mixRegisteredView() }),
        },
        modules: { ...modStore.states } as Record<ModuleName, boolean>,
        modulesState: { path: modStore.path ?? null, loaded: modStore.loaded, invalid: modStore.invalid },
        // v0.14.0 面板设置页「运行时调参」读面：热切键现值（调度键经 adminSnapshot
        // ——client 模式/旧版缺缺席；预算两键直读壳层 BudgetManager 现值）。
        // 客户端以「有键才显示现值」降级渲染，不炸面板。
        runtime: (() => {
          let limits: { dayLimitTokens: number | null; taskLimitTokens: number | null } = { dayLimitTokens: null, taskLimitTokens: null }
          try { limits = budget.snapshot().limits } catch { /* 保持缺省（不限） */ }
          const snap = g !== null && typeof g.adminSnapshot === 'function' ? g.adminSnapshot() : null
          return {
            ...(snap !== null ? {
              rpm: typeof snap.rpm === 'number' ? snap.rpm : null,
              queueDeadlineMode: typeof snap.queueDeadlineMode === 'string' ? snap.queueDeadlineMode : null,
              reserveSlotForHigh: typeof snap.reserveSlotForHigh === 'boolean' ? snap.reserveSlotForHigh : null,
              queueFullRatio: typeof snap.queueFullRatio === 'number' ? snap.queueFullRatio : null,
              concurrency: typeof snap.concurrency === 'number' ? snap.concurrency : null,
              aimdMin: typeof snap.aimdMin === 'number' ? snap.aimdMin : null,
              aimdMax: typeof snap.aimdMax === 'number' ? snap.aimdMax : null,
              gatewayEnabledSnapshot: snap.enabled === true,
            } : {}),
            budgetDayLimitTokens: limits.dayLimitTokens,
            budgetTaskLimitTokens: limits.taskLimitTokens,
          }
        })(),
        // E14 D1b（v0.11 中批⑪）：doctor 视图工具名回显（注册清单原样，重复
        // 本身就是 doctor 要抓的信号——不在这里去重）。
        doctor: { toolNames: [...registeredToolNames] },
        subsystems: {
          bus: bus.snapshot(),
          budget: { mounted: true, ...budgetStatusView() },
          ledger: { mounted: true, ...(cfg.logDir !== undefined ? { path: join(cfg.logDir, 'delivery.ndjson') } : {}), ...ledgerReconcileView() },
          memPools: memPools.size,
          console: { mounted: consoleHost !== null, activeJobs: consoleJobIndex.size },
          // auth：taskmgr 鉴权是否启用（v0.20.1 C-1：生成态网关 token 回灌后也启用
          // ——读活 token 容器而非 cfg.adminToken）。token 字段仅在「生成态回灌」且
          // 读面为 full（有效 Bearer / 宿主浏览器会话，AG-4）时披露（面板自举通道
          // ——同源轮询持 cookie 可读；配置态 adminToken 属部署私密，不经 status
          // 复读，客户端 token 仍走配置注入；readonly 降级档剥 token——裸 GET 无凭
          // 据拿不到）。e-gates §D2 的 SKIP 口径随 v0.20.1 升级为 ENFORCED。
          taskmgr: {
            mounted: taskmgrOffs.length > 0,
            auth: typeof taskRouteOpts.token === 'string' && taskRouteOpts.token !== '',
            ...(view === 'full' && taskmgrGeneratedToken !== null ? { token: taskmgrGeneratedToken } : {}),
            reds: redBoard.list().length,
            refreshPaused: !modEnabled('taskmgr'),
          },
          sentinel: { mounted: sentinel !== null, active: sentinel?.activeItems() ?? [], alerts: sentinelAlerts.length },
          discipline: cfg.gateway.mode,
        },
      })
    },
  })
  })

  // ============ 12) effect 生命周期（依赖序手工逆排） ============
  ctx.effect(() => {
    return async () => {
      // AG-9：清理闸置位——晚到的 started.then / ctx.inject 回调全部短路。
      disposed = true
      // AG-30：显式释放 mix 适配器注册（effect 挂在 llm 服务 ctx，不随本插件
      // 卸载——不释放则旧闭包实例跨重载继续接单，重注册恒 DUPLICATE_ADAPTER）。
      mixFace.release?.()
      for (const off of [offActivity, offStop, offDisposed]) {
        if (typeof off === 'function') { try { off() } catch { /* 已被宿主先行卸载 */ } }
      }
      if (typeof sentinel !== 'undefined' && sentinel !== null) { try { sentinel.stop() } catch { /* 尽力而为 */ } }
      for (const off of offRest) { try { off() } catch { /* 忽略 */ } }
      if (offAdmission) { try { offAdmission() } catch { /* 忽略 */ } }
      if (offUsage) { try { offUsage() } catch { /* 忽略 */ } }
      // AG-8：1s tick 停摆 + SSE 连接面清理（ping 定时器 + publisher 订阅）——
      // 此前两者均悬空（apply 头注声称「清理序含 tick」实为空头支票）。
      if (taskmgrTick !== null) { clearInterval(taskmgrTick); taskmgrTick = null }
      if (taskRoutesRef !== null) { try { taskRoutesRef.dispose() } catch { /* 尽力而为 */ } }
      for (const off of taskmgrOffs) { try { off() } catch { /* 忽略 */ } }
      if (consoleHost !== null) { try { consoleHost.dispose() } catch { /* 尽力而为 */ } }
      if (statusUnregister) { try { statusUnregister() } catch { /* 已被宿主先行卸载 */ } }
      const g = gw ?? await started.catch(() => null)
      if (g) {
        // §29.4-2：先拆预算闸门再 drain——排水期新请求按 DRAIN 帧答而非预算拦
        // （幂等：影子期/降级态从未安装时为无害 no-op）。
        try { admissionGateIo.uninstall(g) } catch { /* 尽力而为 */ }
        await g.close().catch(() => { /* 尽力而为 */ })
      }
      try { bus.dispose() } catch { /* 忽略 */ }
    }
  })
}

/** Sentinel 告警类型重导出（本文件 alert 回调引用用）。 */
declare namespace Sentinel {
  export type Alert = import('./governance/sentinel.js').SentinelAlert
}
