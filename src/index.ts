/**
 * index.ts — dsh-plugin-agentos 插件壳 v2：buildSys 总接线（设计书 §13.1/§13.2）。
 *
 * v0.7.0 起在 P1 网关壳之上总装全部子系统（每件独立 try/catch fail-open，§12.4
 * ——任一子系统失败降级为 status 红灯 + stderr，绝不炸宿主）：
 *   1. 网关内核（v1 原样）——startGateway + /agentos/status 诊断路由；
 *   2. 数据内核三桥（§29.4 P8 壳层桥接）——gw.telemetry.events 八事件 →
 *      AgentosBus 'gateway' 频道全量镜像；admission admitted → DeliveryLedger.
 *      commit / usage → deliver / left broken → break（§29.4-4 对账三事实）；
 *      红灯判据（§29.4-18）：
 *      admission timeout/backpressure 且 sess: 身份 → RedLightBoard.mark；
 *   3. 工具注册（§8.1 壳后半）——ctx.tools.register 原始 definition 形状，
 *      console＿＊ 随 console 子系统（feat/p4-console 合并）；
 *   4. steer 回投（§8.3）——console 完成回调 → agents.get(sessionId).steer
 *      （v4 source 'plugin:dsh-plugin-agentos'），会话已归档自动降级；
 *   5. workspace 生命周期（§8.2 F12）——session-activity 上报在途 job
 *      （互锁，返回形状 E13 真机核验）；session-stop → console 收尾强杀；
 *   6. 任务管理器（§10）——TaskPublisher 五源聚合 + 1s tick（无订阅者 5s 降频）
 *      + /agentos/tasks{,/stream,/action} 三路由（Bearer=cfg.adminToken）；
 *      动作面：kill-subagent 借 agents 句柄 cancel（best-effort）；中断/暂停受理
 *      的 §6 pendingSignal 语义随 E13 真机核验接线（现为明确 reason 的 ok:false）；
 *   7. AGENTS 纪律段（§30-P3）——经 ctx.systemPrompt.section 注入（模块开关可摘挂）；
 *   8. /agentos/status 扩展：subsystems 视图（各子系统存活/水位/订阅数）。
 *
 * 可选依赖纪律（2026-10-11 实炸教训）：cordis 4 ctx 是代理——未进 inject 的
 * 服务属性访问直接抛 without-inject。本壳 inject 保持为空，一切服务经
 * ctx.get(name) 探测（无提供方得 undefined，子系统跳过）；事件用 ctx.on
 *（cordis 事件 API 不属于服务，dsh-notify 同款先例）。
 * ⚠️ traced 代理调用面（2026-12-27 真机根因批补记）：ctx.get 返回的服务值本身
 * 也是 traced 代理——若服务方法内部读取「点号子服务」属性（如 connection 的
 * this.authentication），该读取会按调用方 defSite 做服务 locate；本壳 inject:[]
 * 未声明子服务时抛 without-inject。对策：经 Symbol.for('cordis.original') 逃逸
 * 口拆原始实例再调方法（见 statusAccessView ②）。
 */
import { request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { defaultConfig, HEALTH_PATH, normalizeConfig, PLUGIN_ID, startGateway, VERSION } from './gateway/core.js'
import { unwrapVolatileConfig } from './gateway/schema.js'
import type { GatewayConfig, StartedGateway, UpstreamConfig } from './types.js'
import { AgentosBus } from './governance/events.js'
import { DeliveryLedger } from './governance/reconcile.js'
import { AuditLog } from './governance/stats.js'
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
import { buildDisciplineSection } from './governance/discipline.js'
import { isSafeUpstreamAlias } from './upstream/routes.js'
import { applyPatchTo, loadUpstreamOverride, mergeUpstreamOverride, overridePath, sanitizePatch, saveUpstreamOverride, upstreamDetails, validateEntry } from './upstream/upstream-admin.js'
import type { UpstreamPatch } from './upstream/upstream-admin.js'
import { loadMixState, mixOverridePath, mergeMixImport, saveMixState, sanitizeModels, MIX_DEFAULT_CONCURRENCY, MIX_MAX_CONCURRENCY, MIX_PROVIDER_ID } from './mix/store.js'
import { MixScheduler } from './mix/scheduler.js'
import { createMixAdapter } from './mix/adapter.js'
import type { DshLlmRuntime, LlmRuntimeFace } from './mix/adapter.js'
import type { MixStatusView, MixUpstream } from './mix/types.js'
import { createConsoleTools } from './tools/console-tools.js'
import { steerCompletion, createArchiveWiring } from './tools/lifecycle.js'
import type { SteerPayload } from './tools/lifecycle.js'
import type { RawToolDef } from './tools/types.js'
// execmem：三级短会话与分层记忆（v0.24.0；设计书 docs/session-memory-master-design.md P1）
import { normalizeExecmemConfig } from './execmem/config.js'
import type { ExecmemConfig } from './execmem/config.js'
import { ExecutionRegistry } from './execmem/registry.js'
import { MemoryStore } from './execmem/memory.js'
import { createExecmemPersistence } from './execmem/persist.js'
import type { ExecmemPersistence } from './execmem/persist.js'
import { EXECPMEM_DOMAIN_SPEC } from './execmem/schemas.js'
import { registerL3Preset } from './execmem/preset.js'
import { DelegateEngine } from './execmem/delegate.js'
import { probeSessionQuery } from './execmem/sessionquery.js'
import type { SessionQueryFace } from './execmem/sessionquery.js'
import { createExecmemRoutes, EXECPMEM_TREE_PATH, EXECPMEM_TRANSCRIPT_PATH, EXECPMEM_ACTION_PATH } from './execmem/routes.js'
import { createExecmemTools } from './tools/execmem-tools.js'
import type { AgentPresetsFace, SubagentRuntimeFace } from './execmem/types.js'
import { MODULE_NAMES, isModuleName, loadModuleStates, saveModuleStates } from './governance/modules.js'
import type { ModuleName, ModulesStore, ModuleStates } from './governance/modules.js'
import { errText } from './util/err.js'
import { createTaskActions } from './shell/task-actions.js'
import {
  asStorageFacility, isInitialized, markInitialized, syncTable,
  readUpstreamPatches, readMixUpstreams, readModuleStates, moduleStatesRecord,
  UPSTREAMS_DOMAIN_SPEC, MIX_DOMAIN_SPEC, MODULES_DOMAIN_SPEC, MODULES_STATES_KEY,
} from './governance/state-storage.js'
import type { StorageDomainFacility, StorageDomainHandle, StateDomainSpec } from './governance/state-storage.js'

export { defaultConfig, HEALTH_PATH, normalizeConfig, PLUGIN_ID, startGateway, VERSION } from './gateway/core.js'
// P2-4 配置体系官方化：Config = schemastery Standard Schema（加载期形状校验 +
// 设置页 volatile 投影；归一/防御/拒启机检仍单源 normalizeConfig，双层不冲突）。
// Config 的值/类型两义随本再导出同时出门（schema.ts 同名 const + type）。
export { Config, unwrapVolatileConfig } from './gateway/schema.js'
export type { GatewayConfig, StartedGateway } from './types.js'

export const name = PLUGIN_ID
/** 可选依赖一律 ctx.get 探测（inject 置空——见文件头「实炸教训」）。 */
export const inject: readonly string[] = []

/** 允许宿主注入的最小结构面（cordis WebRoute 等价）。 */
export interface WebRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  /**
   * P2-1（dsh 0.2.2-rc.2 升级指南 connection-page-peer）：路由准入策略显式声明。
   * 0.2.2 起 webServer.register 接受 `auth: 'anonymous' | 'required' | 'deny'`
   * （或同步选择器），**缺省 required**——无 webserver/authorize 决策时 required
   * 直接 503。本插件路由全部自鉴权（Bearer 恒时比对 / Origin 同源 / Host 回环
   * 硬锚 / connection 裁决），不依赖宿主凭据墙 ⇒ 一律显式 'anonymous'（免宿主
   * 凭据；活动 Connection 的来源策略仍适用——官方语义，防线叠加不冲突）。
   * 0.2.1 系列无此字段：register 实现只读 kind/path/handler、路由对象原样入表
   * （dsh-host-webserver 0.2.1 lib/index.js `table.set(route.path, route)` 实证，
   * 无字段校验）——多出的 auth 键被忽略，现版本零行为变化。
   */
  auth?: 'anonymous' | 'required' | 'deny'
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

/**
 * apply — cordis 插件入口。一切子系统 fail-open；清理统一注册进单一
 * ctx.effect（内部按依赖序手工逆排：事件退订 → tick → 路由 → 网关 drain）。
 */
export function apply(ctx: HostContext, config: unknown): void {
  // AG-9：清理闸。startGateway 是异步的——「清理先跑、started.then / ctx.inject
  // 后兑现」的窗口真实存在：telemetry 桥会挂上已 close 的网关。清理体首行置
  // true，全部晚到回调（started.then / ctx.inject·mountOnService 急挂 + mix
  // 注册器自身）开头短路。唯一例外：
  // 给 gw 赋值的第一个 then 不短路——dispose 体要 await started 拿到网关引用
  // 才能关闭它。
  let disposed = false
  // P2-4：经 cordis 加载链进场时 config 是 Config schema 输出（volatile 键为稳定
  // 引用）——先解包成普通快照再喂 normalizeConfig（§14.3 快照消费，不做白名单外
  // 热切）。直接调 apply 的裸 config（测试/假宿主）原样通过，行为逐字不变。
  const rawUnwrapped = unwrapVolatileConfig(config)
  const cfg: GatewayConfig = normalizeConfig(rawUnwrapped)
  // execmem 配置域直读（v0.24.0）：normalizeConfig 是逐键白名单（§14 冻结区零触碰），
  // 不认识 execmem 键——从解包快照直读原始域喂 normalizeExecmemConfig（execmem 域
  // 自己的缺省/防御唯一事实源，execmem/config.ts 头注）。schema 形状层声明见
  // gateway/schema.ts（volatile → 设置页表单；loose 失败回退 undefined = 全缺省）。
  const execmemNorm = normalizeExecmemConfig(
    rawUnwrapped !== null && typeof rawUnwrapped === 'object' && !Array.isArray(rawUnwrapped)
      ? (rawUnwrapped as Record<string, unknown>)['execmem']
      : undefined,
  )
  for (const line of execmemNorm.invalid) stderr(`execmem config ignored: ${line}`)
  const execmemCfg: ExecmemConfig = execmemNorm.config

  // ============ P2-5：结构化状态官方 storageDomain 通道（可选能力，缺席全回退） ============
  // 三领域 agentos_upstreams / agentos_mix / agentos_modules（spec、schema 与迁移
  // 策略见 governance/state-storage.ts；官方依据 kb storage.md + dsh-storage-domain
  // 0.2.1-rc.5 实核）。探测整体 try 包裹（ctx.get 经 cordis 代理可能抛 without-inject）；
  // 缺席/形状漂移 → undefined = 完全回退自写文件通道，行为与迁移前一致。
  let storageFacility: StorageDomainFacility | undefined
  try { storageFacility = asStorageFacility(ctx.get('storageDomain')) } catch { /* 受限宿主形态 → 文件通道 */ }
  // 启动闸：storage 在场时网关启动等 attach 落定（权威覆盖值先合并、unit 构建才
  // 吃到 baseConcurrency 等启动期键）；缺席 = 立即兑现（旧时序不变）。attach 挂起
  // 由 5s 超时 fail-open 兜底（见 §9+ 接线），绝不把网关扣为人质。
  let markStateReady!: () => void
  const stateReady = new Promise<void>((resolve) => { markStateReady = resolve })
  /** 覆盖合并恰一次（boot 闸 / 超时兜底 / 缺席旧路径共用；幂等闸防双合并）。 */
  let upstreamMerged = false
  const mergeOverrideOnce = (patches: Record<string, UpstreamPatch>): void => {
    if (upstreamMerged) return
    upstreamMerged = true
    for (const line of mergeUpstreamOverride(cfg, patches)) stderr(line)
  }
  //  pristine 配置快照：晚到 attach 的热 reconcile 用它重置文件 patch 触过的字段
  //（防「文件旧值已合并、领域新值缺该键」的残值污染）。纯 JSON 克隆，零语义改动。
  const pristineUpstreams = JSON.parse(JSON.stringify(cfg.upstreams)) as Record<string, UpstreamConfig>
  /** 三领域运行态句柄（null = 该状态仍走自写文件通道；逐领域独立降级）。 */
  const storageState: {
    upstreams: StorageDomainHandle | null
    mix: StorageDomainHandle | null
    modules: StorageDomainHandle | null
  } = { upstreams: null, mix: null, modules: null }

  // ============ 0-) 上游覆盖合并（v0.19.0：面板「上游」页栏的持久化） ============
  // <logDir>/agentos-upstreams.json（与 agentos-modules.json 同款运行目录状态文件
  // 先例）：启动时读覆盖 patch 合并进 cfg.upstreams（**原对象字段赋值**——startGateway
  // 不克隆 cfg，数据面逐请求现读这些对象，启动后面板热改同对象即对新请求生效）。
  // 缺 logDir = 纯内存；文件损坏/未知 alias → 响亮告警不拒启（§12.4 fail-open）。
  const overrideFile = overridePath(cfg.logDir)
  const upstreamOverrideLoaded = loadUpstreamOverride(overrideFile)
  const upstreamOverridePatch: Record<string, UpstreamPatch> = upstreamOverrideLoaded.upstreams
  for (const line of upstreamOverrideLoaded.invalid) stderr(`upstream override ignored: ${line}`)
  // P2-5：storage 在场时合并推迟到 attach 落定（领域快照可能比旧文件新——权威值
  // 由 boot 闸合并）；缺席 = 立即合并（迁移前语义原样）。
  if (storageFacility === undefined) mergeOverrideOnce(upstreamOverridePatch)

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

  // ---- P2-5 持久化通道出口（热改路径共用：改完即持久化、重启回读一致） ----
  // storage 在场 → 领域写链为权威（syncTable diff：删缺席键/put 变更键，官方托管
  // 串行化），**同时镜像写旧自写文件**——旧文件保留不删且保鲜，宿主日后撤掉
  // storage 服务时回退读到的仍是现值。领域写被拒 → 按既有 persist-FAILED 语义
  // 上抛（镜像仍尽力落盘）；缺席 → 原自写函数原样（现有测试锁定）。
  const saveOverrideChannel = async (patches: Record<string, UpstreamPatch>): Promise<void> => {
    const d = storageState.upstreams
    if (d === null) return saveUpstreamOverride(overrideFile, patches)
    let storageErr: unknown = null
    try { await syncTable(d.table('overrides'), new Map(Object.entries(patches))) } catch (e: unknown) { storageErr = e }
    try { await saveUpstreamOverride(overrideFile, patches) } catch (e: unknown) {
      if (storageErr === null) stderr(`upstream override file mirror failed (${errText(e)}) — storage domain authoritative`)
    }
    if (storageErr !== null) throw storageErr
  }
  const saveMixChannel = async (upstreams: Map<string, MixUpstream>): Promise<void> => {
    const d = storageState.mix
    if (d === null) return saveMixState(mixOverride, upstreams)
    let storageErr: unknown = null
    try { await syncTable(d.table('upstreams'), upstreams) } catch (e: unknown) { storageErr = e }
    try { await saveMixState(mixOverride, upstreams) } catch (e: unknown) {
      if (storageErr === null) stderr(`mix state file mirror failed (${errText(e)}) — storage domain authoritative`)
    }
    if (storageErr !== null) throw storageErr
  }
  // 模块开关板保存是同步 boolean 语义（切换绝不阻断）：领域写链异步——入队即回
  // true（dispose 经 Domain.close() drain 落盘），失败响亮 stderr（§12.4 同哲学）。
  // 文件镜像同步照写（logDir 未配置时镜像静默失败，storage 仍承担持久化）。
  const saveModulesChannel = (store: ModulesStore): boolean => {
    const fileOk = saveModuleStates(store)
    const d = storageState.modules
    if (d === null) return fileOk
    void d.table('states').put(MODULES_STATES_KEY, moduleStatesRecord(store.states)).catch((e: unknown) => {
      stderr(`modules state storage persist failed (${errText(e)}) — file mirror ${fileOk ? 'ok' : 'also failed'}`)
    })
    return true
  }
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
        await saveMixChannel(mixUpstreams)
      } catch (e: unknown) {
        persisted = false
        stderr(`mix state persist failed (${errText(e)}) — in-memory only`)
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
      return { ok: false, reason: errText(e) }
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
      mixFace.note = `register-failed: ${errText(e)}`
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
    return saveModulesChannel(modStore)
  }
  /**
   * 纪律段子开关出口（此处先声明占位——动作面在 §7 定义但调用发生在
   * apply 完成后，无 TDZ 问题）。undefined = 纪律段尚未挂载（systemPrompt 缺席）。
   */
  const disciplineFace: { switch?: (v: boolean) => { ok: boolean; note?: string } } = {}

  // ============ 1) 网关内核（v1 原样） ============
  let gw: StartedGateway | null = null
  // P2-5 boot 闸：storage 在场时等 attach 落定再启动（权威覆盖先合并，unit 构建
  // 吃到 baseConcurrency 等启动期键）；缺席 = stateReady 已同步兑现，时序如旧。
  // disposed 闸：清理先于闸兑现时不再起网关（AG-9 同哲学；dispose 体 await started
  // 得 null 即无网关可关）。
  const started: Promise<StartedGateway | null> = stateReady
    .then(() => (disposed ? null : startGateway(cfg)))
    .then((g) => {
      if (g === null) return null
      gw = g
      stderr(`gateway ${g.mode} on port ${g.port} (plugin=${name} v${VERSION})`)
      return g
    })
    .catch((e: unknown) => {
      stderr(`gateway failed to start: ${errText(e)} — degraded (§12.4), see /agentos/status`)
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
      stderr(`gateway disable-on-boot failed: ${errText(e)} (§12.4 fail-open)`)
    }
  })

  // ============ 2) 数据内核（bus/ledger——构造恒成功，桥接随网关） ============
  const bus = new AgentosBus()
  const ledger = new DeliveryLedger(
    cfg.logDir !== undefined ? { path: join(cfg.logDir, 'delivery.ndjson') } : {},
  )
  try { ledger.loadExisting() } catch { /* 损坏台账按内核语义空账，壳层不因恢复失败炸宿主 */ }

  // 壳层审计通道（AuditLog 同类复用）：落 MODULE_TOGGLE 等壳层事件行；独立文件
  // agentos-shell.ndjson 防与网关 scheduler.ndjson 双写交叉。logDir 未配置 →
  // 纯内存模式（recent/stats 仍计数，§13.2「无配置不报错」口径）。
  const shellAudit = new AuditLog(cfg.logDir, {
    fileName: 'agentos-shell.ndjson',
    // v0.20.1 DOC-2：壳层审计同源轮转上限（audit.maxFileBytes 配置面）
    ...(cfg.audit.maxFileBytes !== undefined ? { maxFileBytes: cfg.audit.maxFileBytes } : {}),
  })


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
  // P3-6 披露面：mountOnService 各急挂面的成功挂载标记（label → mounted）。
  // 一次性挂载是注释明示的有意取舍（服务重建的再挂接交给宿主重载插件），但
  // 「重建后功能消失」此前无从判读——status subsystems.mounts 段如实披露。
  const mountFaces = new Map<string, boolean>()
  const mountOnService = (svcName: string, label: string, mount: (instance: unknown) => void): void => {
    let mounted = false
    const run = (): void => {
      // AG-9：清理后才到场的服务不再挂载（ctx.inject 晚到回调——路由/工具/纪律段
      // 挂上已卸载的壳层 = 泄漏，宿主重载插件时会与重挂的注册撞具名路由）。
      if (disposed) return
      const s = ctx.get(svcName)
      if (s === undefined || s === null || mounted) return
      mounted = true // 一次性：服务重建的再挂接交给宿主重载插件（重复注册会撞具名路由契约）
      try { mount(s); mountFaces.set(label, true) } catch (e: unknown) {
        stderr(`${label} failed: ${errText(e)} (§12.4 fail-open)`)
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
        stderr(`${label}: ctx.inject rejected — not mounted (${errText(e)})`)
      }
    } else {
      stderr(`no ${svcName} service — ${label} not mounted (host?)`)
    }
  }

  // ============ 3b) 设置表单接入（P2-4 配置体系官方化；可选依赖 fail-open） ============
  // 官方形态（KB reference/subsystems/settings.md + cookbook/adding-a-settings-card.md）：
  // SettingsForms 从本插件导出的 Config schema **自动投影 .volatile() 字段**成设置页
  // 表单（按 profile 条目 id 命名空间；role('secret') 脱敏；写入经全量 Config 校验 +
  // 修订号冲突检测后由 ConfigEditor 持久化进 profile patch）——表单本身无需插件注册，
  // 声明 volatile 字段即接入（schema.ts）。此处只做三件可选接线，缺席一切照旧：
  //  1. ctx.get('settings') 探测（mountOnService：在场即挂、晚到急挂、真缺席跳过）；
  //  2. configure({auto:true}) 显式认领自动页策略（官方缺省即 true；显式注册换取
  //     disposer 卫生——卸载即撤策略，防 presentations 表跨重载残留）；
  //  3. 'loader/volatile-update' 监听：表单改动提交进运行引用后如实披露——本网关
  //     按 §14.3 收窄定版不做白名单外热切，运行值保持到重启/重载（快照消费）。
  // 清理走独立 ctx.effect（不触碰 §12 既有清理序）。
  let settingsOff: (() => void) | null = null
  mountOnService('settings', 'settings forms', (svcInstance) => {
    const svc = svcInstance as { configure?: (presentation: { auto?: boolean }) => unknown }
    if (typeof svc.configure !== 'function') {
      stderr('settings service has no configure — forms rely on schema projection only (fail-open)')
      return
    }
    const off = svc.configure({ auto: true })
    if (typeof off === 'function') settingsOff = off as () => void
    stderr('settings forms wired (volatile Config fields projected; secret fields redacted)')
  })
  let offVolatileUpdate: (() => void) | null = null
  try {
    const off = ctx.on('loader/volatile-update', (paths: unknown) => {
      const keys = Array.isArray(paths) ? paths.map((p) => Array.isArray(p) ? p.join('.') : String(p)).join(', ') : ''
      stderr(`config form updated${keys !== '' ? ` (${keys})` : ''} — running gateway keeps current values until restart/reload (§14.3 hot-update whitelist unchanged)`)
    })
    offVolatileUpdate = typeof off === 'function' ? off as () => void : null
  } catch (e: unknown) {
    stderr(`volatile-update wiring failed: ${errText(e)} (§12.4 fail-open)`)
  }
  // async 形态：既有假宿主清理链按 `off().catch(…)` 消费（alias-guard/dispose 等），
  // 同步返回 undefined 会炸链且漏掉后续网关 drain（悬空监听）。
  ctx.effect(() => async () => {
    if (settingsOff !== null) { try { settingsOff() } catch { /* 已被宿主先行卸载 */ } settingsOff = null }
    if (offVolatileUpdate !== null) { try { offVolatileUpdate() } catch { /* 忽略 */ } offVolatileUpdate = null }
  })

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
      stderr(`steer completion failed: ${errText(e)}`)
    }
  }

  // ============ 4b) console 子系统（§8：P4 内核 + C8 台账 + F12/F9） ============
  let consoleHost: ConsoleHost | null = null
  let consoleLedger: ShellLedger | null = null
  try {
    consoleLedger = new ShellLedger(cfg.logDir !== undefined ? { path: join(cfg.logDir, 'shells.json') } : {})
    consoleHost = new ConsoleHost({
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
    stderr(`console subsystem init failed: ${errText(e)} (§12.4 fail-open)`)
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

  // ============ 5) workspace 生命周期（F12 互锁 + disposed 级联） ============
  const archiveWiring = createArchiveWiring({
    consoleHost: consoleHost === null ? null : {
      sessionActivityProbe: (sessionId) => consoleHost!.sessionActivityProbe(sessionId),
      beginArchiveDrain: (sessionId) => { consoleHost!.beginArchiveDrain(sessionId) },
      killSession: (sessionId) => { consoleHost!.killSession(sessionId) },
    },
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
    stderr(`workspace lifecycle wiring failed: ${errText(e)} (§12.4 fail-open)`)
  }

  // ============ 5b) execmem：三级短会话与分层记忆（v0.24.0，设计书 session-memory-master-design.md P1） ============
  // 四平面落地子集：执行平面（DelegateEngine + ExecutionRegistry：任务单/spawn 零继承
  // 委托/三竞速等待/结算管线）、记忆平面（MemoryStore M1 + 胶囊 M0）、宿主适配平面
  // （服务面全结构化鸭子探测，零 import）、存储（官方 agentos_execmem 领域 + 文件镜像
  // 双通道，execmem/persist.ts）。客户端投影平面 P4 再说——P1 兜底 = 胶囊带原生会话
  // id，Desktop 手动打开完整会话核对原文（§8.1「先提供打开完整会话兜底」）。
  // 双闸语义（§11）：配置 execmem.enabled（产品开关，缺省关，真机验收后开）× 模块板
  // execmem（运行开关，缺开，admin API module-on/off 可关断/重开——面板 chip 已于
  // v0.17.0 撤下、随 P4 再投影）——任一不过 → 结构化拒绝，绝不炸宿主。
  let execmemEngine: DelegateEngine | null = null
  let execmemPresetRegistered = false
  let execmemPresetDisposer: (() => Promise<void>) | null = null
  let execmemDomain: StorageDomainHandle | null = null
  let execmemToolsRegistered = false
  let execmemRegisterTool: ((def: RawToolDef) => void) | null = null
  let execmemStore: { persist: ExecmemPersistence; registry: ExecutionRegistry; memory: MemoryStore } | null = null

  /** 领域打开超时兜底（§9+ attach 同款 5s fail-open 口径；绝不把壳扣为人质）。
   *  修复批 C2/C6：超时拒绝后底层 open 若晚落定，句柄经 onLate 显式 close（不丢弃
   *  泄漏——attachStorage 晚到句柄先例同款）；timer unref（bootTimer 仓库先例）。 */
  const execmemOpenWithTimeout = <T>(p: Promise<T>, ms: number, what: string, onLate?: (v: T) => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let timedOut = false
      const t = setTimeout(() => { timedOut = true; reject(new Error(`${what} 超时（${ms}ms）`)) }, ms)
      t.unref()
      p.then((v) => {
        clearTimeout(t)
        if (timedOut) {
          if (onLate !== undefined) { try { onLate(v) } catch { /* 尽力而为 */ } }
          return
        }
        resolve(v)
      }, (e: unknown) => {
        clearTimeout(t)
        if (!timedOut) reject(e instanceof Error ? e : new Error(String(e)))
      })
    })

  // ---- L3 只读预设注册（agentPresets 晚激活经 mountOnService；注册失败 → 引擎
  //      isPresetRegistered 恒 false → agentos_delegate 结构化拒绝，fail-open）----
  if (execmemCfg.enabled) {
    mountOnService('agentPresets', 'execmem L3 preset register', (svcInstance) => {
      const face = svcInstance as AgentPresetsFace
      if (face === null || typeof face !== 'object' || typeof face.register !== 'function') {
        stderr('agentPresets service has no register — execmem L3 preset not mounted (§12.4 fail-open)')
        return
      }
      // 修复批 C5：走 preset.ts 的 registerL3Preset 统一出口（壳层与测试同一注册路径）。
      void registerL3Preset(face, { presetId: execmemCfg.presetId, allowTools: execmemCfg.readOnlyTools })
        .then((dispose) => {
          if (disposed) { void dispose().catch(() => { /* 尽力而为 */ }); return }
          execmemPresetDisposer = dispose
          execmemPresetRegistered = true
          stderr(`execmem L3 preset registered: ${execmemCfg.presetId}（只读封套: ${execmemCfg.readOnlyTools.join(',')}）`)
        })
        .catch((e: unknown) => {
          stderr(`execmem L3 preset registration failed: ${errText(e)} — agentos_delegate 结构化拒绝直到修复（§12.4）`)
        })
    })
  } else {
    stderr('execmem disabled by config (execmem.enabled=false，§11 缺省关/真机验收后开) — L3 预设与 agentos_delegate 不挂载')
  }

  /** execmem 工具注册（与 §6 tools 挂载双向握手：谁后到谁触发；enabled 才注册）。 */
  const registerExecmemTools = (): void => {
    if (execmemToolsRegistered || execmemRegisterTool === null || execmemEngine === null || !execmemCfg.enabled) return
    execmemToolsRegistered = true
    for (const def of createExecmemTools({
      engine: execmemEngine,
      // 模块板运行开关（admin API 关掉 = 结构化拒绝 EXECMEM_MODULE_DISABLED，重开即恢复）。
      isEnabled: () => modEnabled('execmem'),
      // P2 记忆回想面：memory_search/memory_read 消费同一 M1 库（引擎就绪 ⇒ store 已就绪）。
      memory: execmemStore !== null ? execmemStore.memory : null,
      // Nit 修复（2026-12-27）：transcript 档层级渲染依赖（L2 = 二级上下文会话如实区分）。
      registry: execmemStore !== null ? execmemStore.registry : null,
      // P2-B：transcript 档消费宿主会话查询（缺席 = 结构化降级，不炸）。
      getSessionQuery: (): SessionQueryFace | null => {
        try {
          return probeSessionQuery(ctx.get('sessionQuery'))
        } catch { return null }
      },
      // §6.9 P5：转录保留期（null = 无限期；过期 → 懒标 transcript-expired + 拒绝核对）。
      transcriptRetentionDays: execmemCfg.transcriptRetentionDays,
      log: stderr,
    })) {
      execmemRegisterTool(def)
    }
    stderr('execmem tools registered: agentos_delegate')
  }

  // ---- 异步初始化：领域打开 → 双通道持久化 → 装载 → 重启对账（interrupted）→ 引擎 ----
  // fire-and-forget + disposed 闸（AG-9 同哲学）：清理先跑的窗口里 open 落定即自关领域。
  // 修复批 B[4]：enabled=false 不初始化（不 open 领域、不装载、不建引擎——省 IO 且
  // status 计数不再易误读为「已启用」；启用走配置 volatile 变更 → 重启/重载生效，§14.3）。
  void (async (): Promise<void> => {
    if (!execmemCfg.enabled) {
      stderr('execmem disabled — init skipped（存储不装载、引擎不建；启用后重启/重载生效）')
      return
    }
    try {
      if (storageFacility !== undefined && !disposed) {
        try {
          const handle = await execmemOpenWithTimeout(
            storageFacility.open(EXECPMEM_DOMAIN_SPEC),
            5_000,
            'agentos_execmem open',
            // 修复批 C2：超时后晚落定的句柄显式关闭（不泄漏宿主资源）。
            (late) => { void late.close().catch(() => { /* 尽力而为 */ }) },
          )
          if (disposed) { await handle.close().catch(() => { /* 尽力而为 */ }); return }
          execmemDomain = handle
        } catch (e: unknown) {
          stderr(`execmem domain open failed (${errText(e)}) — 回落文件通道（§12.4）`)
          execmemDomain = null
        }
      }
      if (disposed) return
      const persist = createExecmemPersistence({ logDir: cfg.logDir, domain: execmemDomain, log: stderr })
      const loaded = persist.load()
      for (const line of loaded.invalid) stderr(`execmem state ignored: ${line}`)
      const registry = new ExecutionRegistry(persist, execmemCfg.maxRecords, stderr)
      const memory = new MemoryStore(persist, execmemCfg.maxRecords, stderr)
      registry.hydrate(loaded.executions)
      memory.hydrate(loaded.memory)
      execmemStore = { persist, registry, memory }
      execmemEngine = new DelegateEngine({
        config: execmemCfg,
        registry,
        memory,
        getSubagents: (): SubagentRuntimeFace | null => {
          try {
            const s = ctx.get('subagents') as SubagentRuntimeFace | null | undefined
            if (s === null || s === undefined || typeof s !== 'object') return null
            return typeof s.startActivation === 'function' ? s : null
          } catch { return null }
        },
        isPresetRegistered: () => execmemPresetRegistered,
        // P2-B：宿主会话查询服务现取（转录锚点/限定原文消费；鸭子探测，缺席诚实降级）。
        getSessionQuery: (): SessionQueryFace | null => {
          try {
            return probeSessionQuery(ctx.get('sessionQuery'))
          } catch { return null }
        },
        log: stderr,
      })
      stderr(`execmem ready: 装载 ${String(loaded.executions.length)} 条执行记录 / ${String(loaded.memory.length)} 个记忆节点（source=${loaded.source}，enabled=${String(execmemCfg.enabled)}）`)
      registerExecmemTools()
    } catch (e: unknown) {
      stderr(`execmem init failed: ${errText(e)} — 子系统降级，网关与其他子系统不受影响（§12.4/设计书 §3.3.7）`)
    }
  })()

  // ============ 6) 工具注册（console＿＊ 随 P4） ============
  // E14 D1b（v0.11 中批⑪）：注册工具名收集——/agentos/status 的 doctor.toolNames
  // 视图数据源，doctor 重名检测从「退化常真断言」升级为真核对。
  const registeredToolNames: string[] = []
  mountOnService('tools', 'tools registration', (svcInstance) => {
    const toolsSvc = svcInstance as ToolsService
    if (typeof toolsSvc.register !== 'function') {
      stderr('tools service has no register — console＿＊ tools not mounted')
      return
    }
    // v0.17.0 逐工具 fail-open：一件被宿主拒不再拖垮整批（桌面 stderr 被丢弃，
    // 故障不可见；headless 才暴露）。成功/拒绝都落 stderr 供 headless 复核。
    const registerOne = (def: RawToolDef): void => {
      try {
        toolsSvc.register(def)
        registeredToolNames.push(def.name)
      } catch (e: unknown) {
        stderr(`tool ${def.name} registration rejected by host: ${errText(e)} (§12.4 fail-open per-tool)`)
      }
    }
    // execmem（5b）双向握手：tools 挂载先到 → 交出 registerOne 等引擎就绪；
    // 引擎先就绪（init 先落定）→ registerExecmemTools 内部短路，init 完成回调再接。
    execmemRegisterTool = registerOne
    registerExecmemTools()
    if (trackedConsoleHost !== null) {
      const consoleTools = createConsoleTools({
        consoleHost: trackedConsoleHost,
        onNotify: onConsoleNotify,
        // v0.12.0：console 子模块开关（面板关掉 = 工具结构化拒绝，重开即恢复）。
        isEnabled: () => modEnabled('console'),
      })
      for (const def of consoleTools) registerOne(def)
    }
    if (registeredToolNames.length > 0) {
      stderr(`tools registered: ${registeredToolNames.join(',')}`)
    }
  })

  // ============ 7) 任务管理器（§10：五源 + tick + 三路由） ============
  const taskmgrOffs: Array<() => void> = []
  // P4：execmem 客户端投影路由注销面（tree/transcript/action；仅 enabled 时挂载）。
  const execmemRouteOffs: Array<() => void> = []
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
        stderr(`session titles fold failed (fail-open, 回退 #短id): ${errText(e)}`)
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
        } else if (name === 'discipline') {
          const r = disciplineFace.switch?.(v)
          if (r === undefined) note = 'discipline-not-mounted'
          else if (!r.ok) return { ok: false, ...(r.note !== undefined ? { reason: r.note } : {}) }
          else if (r.note !== undefined) note = r.note
        }
        // taskmgr/console：消费点直读 modEnabled（tick/工具），无独立动作。
      } catch (e: unknown) {
        return { ok: false, reason: errText(e) }
      }
      const saved = setModuleState(name, v)
      if (!saved) note = [note, 'persist-failed (in-memory only)'].filter(Boolean).join('; ')
      try { shellAudit.write({ event: 'MODULE_TOGGLE', module: name, enabled: v }) } catch { /* 审计失败不阻断 */ }
      bus.publish('control', 'module', { module: name, enabled: v })
      stderr(`module ${name} -> ${v ? 'on' : 'off'}${note !== undefined ? ` (${note})` : ''}`)
      return { ok: true, ...(note !== undefined ? { reason: note } : {}) }
    }
    const taskActions = createTaskActions({
      applyModuleSwitch,
      getGateway: () => gw,
      upstreams: cfg.upstreams,
      upstreamOverridePatch,
      overrideFile,
      // P2-5：落盘出口走通道（storage 在场 = 领域权威 + 文件镜像；缺席 = 旧自写）。
      saveOverride: saveOverrideChannel,
      mixImport,
      mixFace,
      mixUpstreams,
      mixScheduler,
      mixOverride,
      saveMix: saveMixChannel,
      agentsGet: agentsFace.get,
      stderr,
    })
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
          stderr(`taskmgr route register failed (${String(r.path)}): ${errText(e)}`)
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
        void publisher.refresh().catch(() => { /* 五源抖动吸收，下一 tick 重试 */ })
      }
    }, 1_000)
    tick.unref?.()
    taskmgrTick = tick
  } catch (e: unknown) {
    stderr(`taskmgr subsystem failed: ${errText(e)} (§12.4 fail-open)`)
  }

    // ---- P4 execmem 客户端投影路由（tree/transcript/action；仅 execmem.enabled 挂载——
    //      关闭 = 零路由面。token 容器与 taskmgr 共享（taskRouteOpts）：生成态回灌后
    //      三路由同受 Bearer 保护。引擎/存储走 getter 现取——路由先挂、init 后落定，
    //      窗口期 503 如实（§12.4 fail-open）。 ----
    if (execmemCfg.enabled) {
      mountOnService('webServer', 'execmem route register', (svcInstance: unknown) => {
        const ws = svcInstance as WebServerService
        if (typeof ws.register !== 'function') {
          stderr('webServer service has no register — execmem routes not mounted')
          return
        }
        const execmemRoutes = createExecmemRoutes({
          getEngine: () => execmemEngine,
          getStore: () => (execmemStore !== null ? { registry: execmemStore.registry, memory: execmemStore.memory } : null),
          getSessionQuery: (): SessionQueryFace | null => {
            try { return probeSessionQuery(ctx.get('sessionQuery')) } catch { return null }
          },
          // §6.9 P5：转录保留期（null = 无限期；过期 → 懒标 transcript-expired + 拒绝核对）。
          transcriptRetentionDays: execmemCfg.transcriptRetentionDays,
          log: stderr,
        }, taskRouteOpts)
        for (const r of execmemRoutes.routes) {
          try { execmemRouteOffs.push(ws.register(r)) } catch (e: unknown) {
            stderr(`execmem route register failed (${String(r.path)}): ${errText(e)}`)
          }
        }
        stderr(`execmem routes mounted: ${EXECPMEM_TREE_PATH} ${EXECPMEM_TRANSCRIPT_PATH} ${EXECPMEM_ACTION_PATH}`)
      })
    }

  // ============ 8) AGENTS 纪律段（§30-P3：enforce 才注入；v0.12.0 可运行时开关） ============
  try {
    const section = buildDisciplineSection({
      upstreamNames: Object.keys(cfg.upstreams),
      // P2-B：execmem 启用才注入记忆规则行（§6.8.1 静态使用规则；配置变更重启/重载生效）。
      memoryRules: execmemCfg.enabled,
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
      stderr('discipline section injected')
      return disciplineOff === null ? { ok: true, note: 'disposer-unavailable (removal needs restart)' } : { ok: true }
    }
    const unmountDiscipline = (): { ok: boolean; note?: string } => {
      if (disciplineOff === null) return { ok: false, note: 'disposer-unavailable (removal needs restart)' }
      try { disciplineOff() } catch (e: unknown) {
        disciplineOff = null
        return { ok: false, note: `disposer-threw: ${errText(e)}` }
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
    stderr(`discipline section failed: ${errText(e)} (§12.4 fail-open)`)
  }

  // ============ 9+) P2-5：storageDomain attach（boot 闸 / 晚激活 / 损坏隔离） ============
  // 逐领域独立 open：一个损坏（invalid-record / version-mismatch / malformed-medium）
  // 只降级它自己回文件通道，其余照常（官方「其他单元隔离」口径）。首次 attach 从
  // 自写文件基线一次性导入（global 标记防重复导入——旧文件保留不删，空表 ≠ 未导入）；
  // 已初始化领域 = 权威快照，就地 reconcile 内存态（热改语义：数据面逐请求现读活对象）。
  let storageAttached = false
  /** upstreams reconcile：boot 闸路径换 patch 表待合并；热路径重置 pristine 后落权威值。 */
  const reconcileUpstreams = (patches: Record<string, UpstreamPatch>): void => {
    const touched = new Set([...Object.keys(upstreamOverridePatch), ...Object.keys(patches)])
    for (const k of Object.keys(upstreamOverridePatch)) delete upstreamOverridePatch[k]
    for (const [k, v] of Object.entries(patches)) upstreamOverridePatch[k] = v
    if (!upstreamMerged) return // boot 闸路径：attach 落定后 mergeOverrideOnce 统一合并（unit 未构建）
    // 热路径（晚到 attach / 超时兜底后 attach 才落定）：网关已起——文件 patch 已
    // 合并进活对象，先重置 pristine 配置值再落领域权威 patch（防旧值残留）；
    // key 池重建交 rebuildUpstreamKeys（重置冷却态，reconcile 期可接受）。
    const g = gw
    for (const alias of touched) {
      if (!isSafeUpstreamAlias(alias) || !Object.hasOwn(cfg.upstreams, alias)) continue
      const u = cfg.upstreams[alias]
      const pristine = pristineUpstreams[alias]
      if (u === undefined || pristine === undefined) continue
      for (const k of Object.keys(u)) {
        if (!Object.hasOwn(pristine, k)) delete (u as unknown as Record<string, unknown>)[k]
      }
      Object.assign(u, JSON.parse(JSON.stringify(pristine)) as Record<string, unknown>)
      const patch = patches[alias]
      if (patch !== undefined) applyPatchTo(u, patch)
      if (g !== null && typeof g.rebuildUpstreamKeys === 'function') {
        try { g.rebuildUpstreamKeys(alias) } catch { /* 尽力而为 */ }
      }
    }
    stderr('state storage: upstream overrides reconciled from domain (baseConcurrency applies next restart)')
  }
  /** mix reconcile：全量表就地替换 + 限流器同步 + 清退者 drop（选择器广播刷新）。 */
  const reconcileMix = (entries: Map<string, MixUpstream>): void => {
    const prev = [...mixUpstreams.keys()]
    mixUpstreams.clear()
    for (const [p, u] of entries) {
      mixUpstreams.set(p, u)
      mixScheduler.setLimit(p, u.concurrency)
    }
    for (const p of prev) if (!entries.has(p)) mixScheduler.dropProvider(p)
    try { mixFace.replace?.() } catch { /* 尽力而为 */ }
  }
  /** modules reconcile：逐键比对落值 + 运行时效果（不持久化——值来自存储；非用户切换不落审计）。 */
  const reconcileModules = (states: ModuleStates): void => {
    for (const n of MODULE_NAMES) {
      const v = states[n]
      if (modStore.states[n] === v) continue
      modStore.states[n] = v
      if (n === 'gateway') {
        const g = gw
        // 网关未起：boot 钩子（started.then）读 modEnabled 应用关态，无需动作。
        if (g !== null && typeof g.setEnabled === 'function') {
          try { g.setEnabled(v) } catch (e: unknown) { stderr(`state storage: gateway reconcile failed (${errText(e)})`) }
        }
      } else if (n === 'discipline') {
        try { disciplineFace.switch?.(v) } catch (e: unknown) { stderr(`state storage: discipline reconcile failed (${errText(e)})`) }
      }
      // taskmgr/console：消费点直读 modEnabled，无独立动作。
      stderr(`state storage: module ${n} reconciled -> ${v ? 'on' : 'off'}`)
    }
    modStore.loaded = true
  }
  const attachStorage = async (): Promise<void> => {
    const facility = storageFacility
    if (facility === undefined || storageAttached || disposed) return
    storageAttached = true
    const openOne = async (spec: StateDomainSpec): Promise<StorageDomainHandle | null> => {
      try { return await facility.open(spec) } catch (e: unknown) {
        stderr(`state storage: open ${spec.name} failed (${errText(e)}) — file channel retained (§12.4 fail-open)`)
        return null
      }
    }
    const [du, dm, dmod] = await Promise.all([
      openOne(UPSTREAMS_DOMAIN_SPEC), openOne(MIX_DOMAIN_SPEC), openOne(MODULES_DOMAIN_SPEC),
    ])
    if (disposed) {
      // AG-9：清理先跑、open 后兑现——不 engage，直接释放已开单元。
      for (const d of [du, dm, dmod]) if (d !== null) { try { await d.close() } catch { /* 尽力而为 */ } }
      return
    }
    if (du !== null) {
      try {
        if (!isInitialized(du)) {
          await syncTable(du.table('overrides'), new Map(Object.entries(upstreamOverridePatch)))
          await markInitialized(du)
          stderr('state storage: agentos_upstreams imported from legacy file (file retained as mirror)')
        } else {
          const { patches, invalid } = readUpstreamPatches(du)
          for (const line of invalid) stderr(`state storage: upstream record ignored: ${line}`)
          reconcileUpstreams(patches)
        }
        storageState.upstreams = du
      } catch (e: unknown) {
        stderr(`state storage: upstreams engage failed (${errText(e)}) — file channel`)
        try { await du.close() } catch { /* 尽力而为 */ }
      }
    }
    if (dm !== null) {
      try {
        if (!isInitialized(dm)) {
          await syncTable(dm.table('upstreams'), mixUpstreams)
          await markInitialized(dm)
          stderr('state storage: agentos_mix imported from legacy file (file retained as mirror)')
        } else {
          const { upstreams, invalid } = readMixUpstreams(dm)
          for (const line of invalid) stderr(`state storage: mix record ignored: ${line}`)
          reconcileMix(upstreams)
        }
        storageState.mix = dm
      } catch (e: unknown) {
        stderr(`state storage: mix engage failed (${errText(e)}) — file channel`)
        try { await dm.close() } catch { /* 尽力而为 */ }
      }
    }
    if (dmod !== null) {
      try {
        if (!isInitialized(dmod)) {
          await dmod.table('states').put(MODULES_STATES_KEY, moduleStatesRecord(modStore.states))
          await markInitialized(dmod)
          stderr('state storage: agentos_modules imported from legacy file (file retained as mirror)')
        } else {
          const states = readModuleStates(dmod)
          if (states === undefined) stderr('state storage: modules states record missing — defaults kept')
          else reconcileModules(states)
        }
        storageState.modules = dmod
      } catch (e: unknown) {
        stderr(`state storage: modules engage failed (${errText(e)}) — file channel`)
        try { await dmod.close() } catch { /* 尽力而为 */ }
      }
    }
  }
  if (storageFacility !== undefined) {
    // boot 闸：attach 落定 → 合并权威覆盖 → 放行网关启动。5s 超时 fail-open：
    // open 挂起（后端介质异常等）不扣网关人质——先按文件基线启动，attach 晚到
    // 再走热 reconcile。attachStorage 内部全 try/catch，boot 链 rejection 仅兜底。
    const boot = (async () => {
      await attachStorage()
      mergeOverrideOnce(upstreamOverridePatch)
    })()
    const bootTimer = setTimeout(() => {
      if (!upstreamMerged) {
        stderr('state storage: attach timeout (5s) — booting on file channel (storage may engage later)')
        mergeOverrideOnce(upstreamOverridePatch)
      }
      markStateReady()
    }, 5_000)
    bootTimer.unref?.()
    void boot.then(
      () => { clearTimeout(bootTimer); markStateReady() },
      (e: unknown) => {
        stderr(`state storage: attach failed (${errText(e)}) — file channel`)
        mergeOverrideOnce(upstreamOverridePatch)
        clearTimeout(bootTimer)
        markStateReady()
      },
    )
  } else {
    markStateReady()
    // 晚激活兼容（E14 desktop 时序先例）：storageDomain 可能晚于本壳到场——
    // ctx.inject 等到场再 attach（导入当前内存态 = 最新值；此后保存走领域）。
    try {
      ctx.inject?.(['storageDomain'], () => {
        if (disposed || storageAttached) return
        try { storageFacility = asStorageFacility(ctx.get('storageDomain')) } catch { return }
        if (storageFacility !== undefined) void attachStorage()
      })
    } catch { /* inject 不可用 → 维持缺席跳过（fail-open） */ }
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
        }
        if (p.action === 'timeout' || p.action === 'backpressure') {
          // v0.21.1 键空间修复（§29.4-18 落地对账）：网关身份键恒 ext:/hdr:/pfx:
          // /rt: 四前缀（scheduler.identityOf），会话盐键是 pfx:<hash>:sess:<sha16>
          // ——sha16 不可逆，与面板行键 sess:<uuid>（aggregate 种子键）永不相交。
          // 旧判据 p.identityKey.startsWith('sess:') 恒假 ⇒ redBoard.mark /
          // bus.publish('taskmgr','red') 从不触发，面板「阻塞态」整链死代码
          // （DESIGN 标「已落地」与真机键形态缺对账）。现按载荷 sessionKey
          // （会话盐头原文 = dsh 会话 id，面板行键同域）构造行键；头缺席
          // （pi-ai 直连等）时无行键可归属，不置红（不误挂别的行——与旧实际
          // 行为一致：旧代码本就从未触发）。
          const rowKey = typeof p.sessionKey === 'string' && p.sessionKey !== ''
            ? 'sess:' + p.sessionKey
            : null
          if (rowKey !== null) {
            redBoard.mark(rowKey, p.action === 'backpressure' ? 'backpressure' : 'queue-timeout', typeof p.code === 'string' ? p.code : undefined)
            bus.publish('taskmgr', 'red', { key: rowKey, reason: p.action })
          }
        }
      })
      offUsage = ev.on('usage', (p) => {
        bus.publish('gateway', 'usage', p as unknown)
        try { ledger.deliver(p.id) } catch { /* 对账面失败不阻断转发 */ }
      })
      offRest = [
        ev.on('status429', (p) => { bus.publish('gateway', 'status429', p as unknown) }),
        ev.on('circuit', (p) => { bus.publish('gateway', 'circuit', p as unknown) }),
        ev.on('dedup', (p) => { bus.publish('gateway', 'dedup', p as unknown) }),
        ev.on('cache', (p) => { bus.publish('gateway', 'cache', p as unknown) }),
        ev.on('cache_migrate', (p) => { bus.publish('gateway', 'cache_migrate', p as unknown) }),
        ev.on('cache_churn', (p) => { bus.publish('gateway', 'cache_churn', p as unknown) }),
      ]
      stderr('gateway telemetry bridges mounted (bus/ledger/redlight)')
    } catch (e: unknown) {
      stderr(`telemetry bridge failed: ${errText(e)} (§12.4 fail-open)`)
    }
  })

  // ============ 11) /agentos/status（v1 原样 + subsystems 视图） ============
  // ledger 段全量视图（v0.7.1 收口批）：只在既有段内**加字段**（消费兼容
  // ——既有形状不动），取数 fail-open（视图故障降级为缺字段，不炸 status 路由）。
  /** ledger 段补对账合计（§29.4-4 reconcileReport 全局 totals）。 */
  const ledgerReconcileView = (): Record<string, unknown> => {
    try { return { reconcile: ledger.reconcileReport().totals } } catch { return {} }
  }
  /**
   * connection 晚到订阅（2026-12-27 真机排查批新增）：启动窗口内 connection 服务
   * 与插件的到场时序不定（激活由服务可用性驱动），即探落空时订阅晚到，到场即存
   * connSvc 供 ② 消费；never-arrives 宿主（standalone 网关）维持 ③ 兜底（零回归）。
   * ⚠️ 根因更正（2026-12-27 真机 A/B 探针实证，此前「打包 Desktop 插件视野看不到
   * connection」为误诊）：服务始终可见——strict ctx.get 命中、晚到订阅正常触发、
   * store impl fiber ACTIVE。真正断的是**调用面**：ctx.get 返回 cordis traced 代理，
   * 经代理调 admit() 时 this 被重定向到插件 defSite，其内部 `this.authentication`
   * 读取命中 associate 重定向（全局 props 表登记了 connection.authentication 服务）
   * → 按插件视野 locate（inject:[] 未声明该服务）→ 抛 without-inject → 被 ② catch
   * 吞 → 落穿 ③ readonly → 剥 token → 面板 C-1 自举链死。修法见 ②：cordis.original
   * 逃逸口拆原始实例再调。
   */
  let connSvc: { admit?: (r: unknown) => unknown; requestRejection?: (r: unknown) => unknown } | null = null
  try {
    const injectProp = (ctx as { inject?: unknown }).inject
    if (typeof injectProp === 'function') {
      ;(injectProp as (deps: readonly string[], cb: () => void) => unknown).call(ctx, ['connection'], () => {
        try {
          const s = ctx.get('connection') as typeof connSvc
          if (s !== undefined && s !== null && typeof s === 'object') connSvc = s
        } catch { /* 探测抛错 → 维持 ③ 兜底 */ }
      })
    }
  } catch { /* inject 属性不可访问（受限宿主形态）→ 维持 ③ 兜底 */ }
  /**
   * AG-4：/agentos/status 读面三档闸。status 经 webServer.register 挂载，**不在
   * dsh 认证墙内**（KB web-server.md + AGENTS 0.2.0 实测）——此前无鉴权回吐生成态
   * admin token（subsystems.taskmgr.token，C-1 面板自举通道），任意本地无凭据进程
   * 裸 GET 即得 token → 直达 taskmgr 动作口（杀 agent/热改上游），且无
   * 动作口同款 Origin/Host 硬锚（DNS rebinding 场景浏览器可读）。三档：
 *   - 'full'：请求方已持有效秘密——① agentos Bearer（taskmgr 回灌 token 恒时
 *     比对，e14 D1 探活/已自举面板同款）或 ② 宿主浏览器会话（ctx.connection
 *     裁决：0.2.2-rc.2+ 为 admit(request) → { peer } | { rejection }（connection-
 *     page-peer 迁移，真机 app.asar 实证）；≤0.2.1 旧宿主为 requestRejection。
 *     Host/Origin 围栏 + dsh-auth cookie 校验——面板同源 fetch 自动带 cookie，
 *     C-1 自举通道不死）。
 *   - 'denied'：connection 在场且裁决拒绝（映射 401）。
 *   - 'readonly'：connection 服务缺席 / 无裁决 API / 调用抛错 / 裁决形状漂移（假宿主、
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
    // ② 宿主连接认证。裁决 API 双形态（2026-12-27 真机验收实炸修复）：
    // 0.2.2-rc.2 connection-page-peer 迁移删除 requestRejection、改用 admit(request)
    // → { peer } | { rejection: 401|403|503 }（真机 app.asar 类型实证）；≤0.2.1 旧
    // 宿主仍是 requestRejection（返回 undefined = 放行）。admit 优先；两者皆无/抛错/
    // 形状漂移 → 不猜权限，落穿 ③（回环硬锚 + 剥 token）。
    // 调用面根因修正（2026-12-27 真机 A/B 探针实证）：ctx.get/晚到订阅返回的是
    // cordis traced 代理——直接调代理的 admit() 会在其内部 `this.authentication`
    // 读取处抛 without-inject（associate 重定向把该属性读折回插件 defSite 的
    // locate，而 inject:[] 政策未声明 connection.authentication；宿主核心消费方
    // 因声明了该 inject 而不炸）。经 cordis.original 逃逸口拆出原始实例再调
    // （原始实例属性读走自身数据属性、不过代理陷阱，真机实证 {rejection:401}
    // 正常返回）；逃逸口缺席/非对象（假宿主桩、未来 cordis 形态变化）回退代理
    // 直调——旧行为原样（抛错 → 落穿 ③，零回归）。整段 try 包裹不炸 status。
    try {
      // connSvc = 晚到订阅成果；缺席回退即探（两者同形：traced 代理）。
      const traced = (connSvc !== null ? connSvc : ctx.get('connection')) as {
        admit?: (r: unknown) => unknown
        requestRejection?: (r: unknown) => unknown
      } | null | undefined
      if (traced !== null && typeof traced === 'object') {
        const original = (traced as Record<symbol, unknown>)[Symbol.for('cordis.original')]
        const conn = (typeof original === 'object' && original !== null ? original : traced) as {
          admit?: (r: unknown) => unknown
          requestRejection?: (r: unknown) => unknown
        }
        if (typeof conn.admit === 'function') {
          const verdict = conn.admit(req) as { peer?: unknown; rejection?: unknown } | null | undefined
          if (verdict !== null && typeof verdict === 'object') {
            if (verdict.peer !== undefined && verdict.peer !== null) return 'full'
            if (typeof verdict.rejection === 'number') return 'denied'
          }
        } else if (typeof conn.requestRejection === 'function') {
          return conn.requestRejection(req) === undefined ? 'full' : 'denied'
        }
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
    // P2-1：自鉴权路由（AG-4 三档闸在 handler 内）——显式匿名准入，不依赖宿主
    // 凭据墙（0.2.2 缺省 required 无决策即 503；0.2.1 忽略本字段，见 WebRoute 注）。
    auth: 'anonymous',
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
      // P3-10：method 闸（对齐动作口/网关 admin 口「鉴权后 405」的写法——防线
      // 对称）。status 是只读端点：GET/HEAD 放行（HEAD 响应体由 node 自动剥），
      // 其余 405。
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeJson(405, { ok: false, plugin: name, error: 'method-not-allowed (status is GET/HEAD only)' })
        return
      }
      const g = gw ?? await started.catch(() => null)
      if (!g) {
        writeJson(503, { ok: false, plugin: name, version: VERSION, degraded: true, reason: 'gateway failed to start (§12.4 fail-open): provider 可直连上游' })
        return
      }
      const health = await fetchJson(g.port, HEALTH_PATH)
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
        // P2-5（additive）：结构化状态持久化通道披露——storage = 官方 storageDomain
        // 权威 + 旧文件镜像；file = 自写文件（服务缺席/损坏隔离降级）。
        stateStorage: {
          upstreams: storageState.upstreams !== null ? 'storage' : 'file',
          mix: storageState.mix !== null ? 'storage' : 'file',
          modules: storageState.modules !== null ? 'storage' : 'file',
        },
        // v0.14.0 面板设置页「运行时调参」读面：热切键现值（调度键经 adminSnapshot
        // ——client 模式/旧版缺席）。客户端以「有键才显示现值」降级渲染，不炸面板。
        runtime: (() => {
          const snap = g !== null && typeof g.adminSnapshot === 'function' ? g.adminSnapshot() : null
          return snap !== null ? {
            rpm: typeof snap.rpm === 'number' ? snap.rpm : null,
            queueDeadlineMode: typeof snap.queueDeadlineMode === 'string' ? snap.queueDeadlineMode : null,
            reserveSlotForHigh: typeof snap.reserveSlotForHigh === 'boolean' ? snap.reserveSlotForHigh : null,
            queueFullRatio: typeof snap.queueFullRatio === 'number' ? snap.queueFullRatio : null,
            concurrency: typeof snap.concurrency === 'number' ? snap.concurrency : null,
            aimdMin: typeof snap.aimdMin === 'number' ? snap.aimdMin : null,
            aimdMax: typeof snap.aimdMax === 'number' ? snap.aimdMax : null,
            gatewayEnabledSnapshot: snap.enabled === true,
          } : {}
        })(),
        // E14 D1b（v0.11 中批⑪）：doctor 视图工具名回显（注册清单原样，重复
        // 本身就是 doctor 要抓的信号——不在这里去重）。
        doctor: { toolNames: [...registeredToolNames] },
        subsystems: {
          bus: bus.snapshot(),
          ledger: { mounted: true, ...(cfg.logDir !== undefined ? { path: join(cfg.logDir, 'delivery.ndjson') } : {}), ...ledgerReconcileView() },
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
          discipline: modEnabled('discipline') ? 'active' : 'off',
          // execmem（5b，v0.24.0）：三级短会话与记忆子系统披露面（设计书 §12 可观测性
          // ——记录/记忆计数、在途并发、预设与存储通道实况；敏感正文不进诊断）。
          execmem: {
            configEnabled: execmemCfg.enabled,
            moduleEnabled: modEnabled('execmem'),
            presetRegistered: execmemPresetRegistered,
            toolsRegistered: execmemToolsRegistered,
            // 修复批 B-N2：disabled 时如实报 'disabled'（未装载任何通道，不误读为 file/memory-only）。
            storage: !execmemCfg.enabled ? 'disabled'
              : execmemDomain !== null ? 'domain'
                : cfg.logDir !== undefined ? 'file' : 'memory-only',
            inFlight: execmemEngine !== null ? execmemEngine.stats().inFlight : 0,
            records: execmemStore !== null ? execmemStore.registry.stats().total : 0,
            memories: execmemStore !== null ? execmemStore.memory.stats().total : 0,
            // 修复批 D1：注册表状态分布（DESIGN §32.10 承诺面——stats().byStatus 实现在册此前未消费）。
            registryStates: execmemStore !== null ? execmemStore.registry.stats().byStatus : {},
          },
          // P3-6（披露面）：mountOnService 一次性挂载取舍的实况（服务重建后不重挂
          // 是注释明示的有意取舍，现网 dsh 不重建这些服务）——三急挂面当前挂载态
          // 在此如实披露，服务重建后「功能消失」可从 status 直接判读而非靠猜。
          // webServer 两条路由（taskmgr/status）取与：任一未挂即 false。
          mounts: {
            tools: mountFaces.get('tools registration') === true,
            webServer: mountFaces.get('taskmgr route register') === true
              && mountFaces.get('/agentos/status register') === true,
            systemPrompt: mountFaces.get('discipline section') === true,
          },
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
      for (const off of offRest) { try { off() } catch { /* 忽略 */ } }
      if (offAdmission) { try { offAdmission() } catch { /* 忽略 */ } }
      if (offUsage) { try { offUsage() } catch { /* 忽略 */ } }
      // AG-8：1s tick 停摆 + SSE 连接面清理（ping 定时器 + publisher 订阅）——
      // 此前两者均悬空（apply 头注声称「清理序含 tick」实为空头支票）。
      if (taskmgrTick !== null) { clearInterval(taskmgrTick); taskmgrTick = null }
      if (taskRoutesRef !== null) { try { taskRoutesRef.dispose() } catch { /* 尽力而为 */ } }
      for (const off of taskmgrOffs) { try { off() } catch { /* 忽略 */ } }
      for (const off of execmemRouteOffs) { try { off() } catch { /* 忽略 */ } }
      if (consoleHost !== null) { try { consoleHost.dispose() } catch { /* 尽力而为 */ } }
      // execmem（5b）：预设注销 + 镜像保鲜收口 + 领域写链 drain/释放（disposed 闸已
      // 短路晚到 init；init 若落在 open 之后的窗口会自关领域——不留悬空领域句柄）。
      // 修复批 B[5]：persist.close 做文件镜像最终保鲜（写链逐次保存已镜像，此处收口）。
      // 工具注销沿仓库先例（console＿＊ 同模式）：注册归宿主 tools 服务生命周期。
      if (execmemPresetDisposer !== null) { try { await execmemPresetDisposer() } catch { /* 尽力而为 */ } }
      if (execmemStore !== null) { try { await execmemStore.persist.close() } catch { /* 尽力而为 */ } }
      if (execmemDomain !== null) { try { await execmemDomain.close() } catch { /* 尽力而为 */ } }
      if (statusUnregister) { try { statusUnregister() } catch { /* 已被宿主先行卸载 */ } }
      const g = gw ?? await started.catch(() => null)
      if (g) {
        await g.close().catch(() => { /* 尽力而为 */ })
      }
      // P2-5：领域写链 drain + 单元释放（Domain.close 幂等；排队中的保存在释放前
      // 持久化——重启回读一致的收口点）。fail-open：关闭失败不阻断其余清理。
      for (const d of [storageState.upstreams, storageState.mix, storageState.modules]) {
        if (d !== null) { try { await d.close() } catch { /* 尽力而为 */ } }
      }
      // P3-5（卸载卫生）：壳层审计通道冲刷落盘——AuditLog.dispose 循环冲到缓冲
      // 清空（网关侧 audit 在网关 disposeAll 有对称调用，唯独壳层实例此前漏挂）。
      // 卸载瞬间缓冲尾行（MODULE_TOGGLE 等）不再丢；fail-open。
      try { await shellAudit.dispose() } catch { /* 尽力而为 */ }
      try { bus.dispose() } catch { /* 忽略 */ }
    }
  })
}
