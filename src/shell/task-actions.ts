/**
 * task-actions.ts — 面板动作派发链（v0.20.7 从 index.ts apply() 内拆出）。
 *
 * /agentos/tasks/action 的 11 个 action 分支：控制面四动作（gateway/module 开关）、
 * admin-set 运行时调参（预算两键走壳层 BudgetManager、调度键经网关 adminApply 桥）、
 * upstream-set 上游热改（先候选校验后落值 + 覆盖文件落盘）、mix-import /
 * mix-upstream-set 混合通道两键（两遍式校验纪律）、kill-subagent。
 * 依赖全部显式注入（KB practice「显式优于隐式」）；index.ts 不再内联此链。
 */
import type { TaskActionRequest, TaskActionResult } from '../taskmgr/types.js'
import { isModuleName } from '../governance/modules.js'
import type { ModuleName } from '../governance/modules.js'
import type { BudgetManager } from '../governance/budget.js'
import type { StartedGateway, UpstreamConfig } from '../types.js'
import { isSafeUpstreamAlias } from '../upstream/routes.js'
import { applyPatchTo, saveUpstreamOverride, sanitizePatch, validateEntry } from '../upstream/upstream-admin.js'
import type { UpstreamPatch } from '../upstream/upstream-admin.js'
import { saveMixState, MIX_MAX_CONCURRENCY } from '../mix/store.js'
import type { MixUpstream } from '../mix/types.js'
import type { MixScheduler } from '../mix/scheduler.js'
import { errText } from '../util/err.js'

/** 动作链依赖注入面（全部按值/按活引用注入；getGateway 每次调用现读网关现值）。 */
export interface TaskActionsDeps {
  /** 模块开关执行体（index.ts §0 定义：真实启停 + 持久化 + 审计 + 总线广播）。 */
  applyModuleSwitch: (name: ModuleName, v: boolean) => { ok: boolean; reason?: string }
  /** 预算限额热切（admin-set 预算两键）。 */
  budget: Pick<BudgetManager, 'setLimits'>
  /** 网关现值读取（admin-set 调度键桥 / upstream-set primary 判定）。 */
  getGateway: () => StartedGateway | null
  /** 配置态上游表（活对象——upstream-set 热改的就是这里的条目）。 */
  upstreams: Record<string, UpstreamConfig>
  /** 上游覆盖文件内存态 + 落盘路径。 */
  upstreamOverridePatch: Record<string, UpstreamPatch>
  overrideFile: string | null
  /** 混合通道：现读 dsh provider 目录导入 + 注册面 + 上游表 + 并发限流器 + 状态文件路径。 */
  mixImport: () => Promise<{ ok: boolean; imported?: number; reason?: string; warning?: string }>
  mixFace: { replace?: (() => void) | null }
  mixUpstreams: Map<string, MixUpstream>
  mixScheduler: Pick<MixScheduler, 'setLimit'>
  mixOverride: string | undefined
  /** agents 服务面（kill-subagent 取消子会话）。 */
  agentsGet: (id: string) => { cancel?: (reason: string) => void } | undefined
  /** stderr 行出口。 */
  stderr: (line: string) => void
}

export function createTaskActions(deps: TaskActionsDeps): { execute(req: TaskActionRequest): Promise<TaskActionResult> } {
  return {
    async execute(req: TaskActionRequest): Promise<TaskActionResult> {
        // ---- v0.12.0 控制面四动作（key = 'gateway' 或模块名）----
        if (req.action === 'gateway-on' || req.action === 'gateway-off') {
          return { ...deps.applyModuleSwitch('gateway', req.action === 'gateway-on'), action: req.action, key: req.key }
        }
        if (req.action === 'module-on' || req.action === 'module-off') {
          if (!isModuleName(req.key)) return { ok: false, action: req.action, key: req.key, reason: 'unknown-module' }
          return { ...deps.applyModuleSwitch(req.key, req.action === 'module-on'), action: req.action, key: req.key }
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
              if (key === 'budget.dayLimitTokens') deps.budget.setLimits({ dayLimitTokens: n === 0 ? null : n })
              else deps.budget.setLimits({ taskLimitTokens: n === 0 ? null : n })
              deps.stderr(`admin-set ${key} -> ${n === 0 ? 'unlimited' : n} (shell BudgetManager)`)
              return { ok: true, action: req.action, key }
            } catch (e: unknown) {
              return { ok: false, action: req.action, key, reason: errText(e) }
            }
          }
          const SCHEDULER_KEYS = ['rpm', 'queueDeadlineMode', 'reserveSlotForHigh', 'queueFullRatio', 'concurrency', 'gateway.enabled']
          if (!SCHEDULER_KEYS.includes(key)) {
            return { ok: false, action: req.action, key, reason: 'key-not-whitelisted' }
          }
          const g = deps.getGateway()
          if (g === null || typeof g.adminApply !== 'function') {
            return { ok: false, action: req.action, key, reason: 'gateway-absent-or-legacy (client mode / pre-0.14)' }
          }
          try {
            const r = g.adminApply({ [key]: value })
            if (r.rejected[key] !== undefined) {
              return { ok: false, action: req.action, key, reason: r.rejected[key] }
            }
            deps.stderr(`admin-set ${key} -> ${JSON.stringify(value) ?? 'null'} (gateway bridge)`)
            return { ok: true, action: req.action, key }
          } catch (e: unknown) {
            return { ok: false, action: req.action, key, reason: errText(e) }
          }
        }
        // ---- v0.19.0 上游热改（upstream-set；key = upstream alias）----
        // 先在候选对象上校验（不污染现值），过验后字段赋值热切（数据面转发路径
        // 逐请求现读 deps.upstreams[alias] 活对象，新请求即用新值；在途跑完旧值）
        // + 覆盖文件落盘（重启保持）。新增/删除上游不在键面（unit 启动构建，
        // 只能改配置文件 + 重启）。内联 key 只进覆盖文件（0600），绝不进 stderr。
        if (req.action === 'upstream-set') {
          const alias = req.key
          // AG-5：alias 安全闸先行——`deps.upstreams[alias]` 裸查走原型链，`__proto__`
          // 命中访问器过掉 undefined 守卫后 applyPatchTo 把可控字段写上原型（进程级
          // 污染）；`constructor` 落进覆盖文件持久化并造出无鉴权转发路由。一律拒绝。
          if (!isSafeUpstreamAlias(alias)) {
            return { ok: false, action: req.action, key: alias, reason: 'invalid-upstream-alias' }
          }
          const u = deps.upstreams[alias]
          if (u === undefined || !Object.hasOwn(deps.upstreams, alias)) {
            return { ok: false, action: req.action, key: alias, reason: 'unknown-upstream' }
          }
          const g = deps.getGateway()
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
          deps.upstreamOverridePatch[alias] = { ...(deps.upstreamOverridePatch[alias] ?? {}), ...patch }
          let persisted = true
          try {
            await saveUpstreamOverride(deps.overrideFile, deps.upstreamOverridePatch)
          } catch (e: unknown) {
            persisted = false
            deps.stderr(`upstream override persist failed (${errText(e)}) — hot-applied only`)
          }
          deps.stderr(`upstream-set ${alias} fields=${Object.keys(patch).join(',')} (${persisted ? 'hot-applied + persisted' : 'hot-applied, persist FAILED'})`)
          return { ok: true, action: req.action, key: alias }
        }
        // ---- v0.20.0 混合通道（mix-import / mix-upstream-set）----
        // 导入 = 现读 dsh provider 目录（key 留在 dsh credentials，本插件不经手）；
        // 上游设置 = 启用/并发/autoModel 白名单三键，热改 + 落盘 + 触发选择器刷新
        // （handle.replace → llm/adapters-updated）。模型列表随导入刷新，面板不逐键改。
        if (req.action === 'mix-import') {
          const r = await deps.mixImport()
          // 选择器刷新只在导入成功后广播——失败的导入什么都没改，不该触发
          // adapters-updated（总校验 P3）。
          if (!r.ok) return { ok: false, action: req.action, key: req.key, reason: r.reason ?? 'import failed' }
          deps.mixFace.replace?.()
          // AG-6：models 均空时回执带 warning（面板可见的响亮警告，不再静默 ok）。
          return { ok: true, action: req.action, key: req.key, ...(r.warning !== undefined ? { warning: r.warning } : {}) }
        }
        if (req.action === 'mix-upstream-set') {
          const provider = req.key
          const u = deps.mixUpstreams.get(provider)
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
            deps.mixScheduler.setLimit(provider, concurrency)
          }
          if (autoModel !== undefined) u.autoModel = autoModel
          let persisted = true
          try {
            await saveMixState(deps.mixOverride, deps.mixUpstreams)
          } catch (e: unknown) {
            persisted = false
            deps.stderr(`mix state persist failed (${errText(e)}) — hot-applied only`)
          }
          deps.mixFace.replace?.()
          deps.stderr(`mix-upstream-set ${provider} fields=${Object.keys(v).join(',')} (${persisted ? 'hot-applied + persisted' : 'hot-applied, persist FAILED'})`)
          return { ok: true, action: req.action, key: provider }
        }
        if (req.action === 'kill-subagent') {
          const child = typeof req.childSessionId === 'string' && req.childSessionId !== ''
            ? req.childSessionId
            : (req.key.startsWith('sess:') ? req.key.slice(5) : null)
          if (child === null) return { ok: false, action: req.action, key: req.key, reason: 'missing-child-session' }
          try {
            const handle = deps.agentsGet(child)
            if (handle !== undefined && typeof handle.cancel === 'function') {
              handle.cancel('agentos-taskmgr:kill-subagent')
              return { ok: true, action: req.action, key: req.key }
            }
            return { ok: false, action: req.action, key: req.key, reason: 'agent-not-live' }
          } catch (e: unknown) {
            return { ok: false, action: req.action, key: req.key, reason: errText(e) }
          }
        }
        // 中断/暂停受理：§6 pendingSignal 语义与 nice+10 的接线随 E13 真机核验
        // （丢失批次同口径）；此处显式 ok:false 让面板呈灰而非误报成功。
        return { ok: false, action: req.action, key: req.key, reason: 'pending-E13' }
    },
  }
}
