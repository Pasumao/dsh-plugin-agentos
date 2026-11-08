/**
 * budget-gates.ts — §29.4-2 预算准入闸门（壳层执行件，v0.20.7 从 index.ts 拆出）。
 *
 * 内容：budgetEnforce 开关与 budget.* 限额组解析（响亮忽略不拒启）、影子预算
 * 告警通道工厂、enforce 准入闸门工厂、闸门安装/拆除与 admin 热切的 Io 出口
 * （打包成对象 = ESM 导出绑定只读，tests/p8 换间谍核验）。
 * index.ts 对本文件全部导出做再导出，dist/index.js API 面不变。
 */
import { BudgetManager, DEFAULT_USAGE_WEIGHTS, msUntilLocalDayReset } from '../governance/budget.js'
import type { UsageWeights } from '../governance/budget.js'
import type { AdmissionGate, AdmissionGateContext, AdmissionGateVerdict, StartedGateway } from '../types.js'
import { errText } from '../util/err.js'

const stderr = (line: string): void => { process.stderr.write(`[agentos] ${line}\n`) }

// ---------- §29.4-2 预算准入闸门（v0.9.0 enforce 态，壳层侧） ----------

/**
 * budgetEnforce 开关解析（缺省 false = 影子只告警，行为零变化）。布尔解析从宽
 * （queueDeadlineMode 三元先例的布尔版）：`true` / `'true'` → on；合法显式关 =
 * false / 'false' / 显式 null（同 parseBudgetLimits 的显式 null 口径）；键缺失 =
 * 缺省静默。其余（'on'、1、'1'、对象、数组等）= 非法值 → **响亮忽略**（P2-B，
 * 2026-11-08，DESIGN §14.1 响亮忽略清单明文含 budgetEnforce 非法值）：行为仍按
 * off 处理（宁可不拦，不可误拦），但必出一行 stderr 告警——此前静默回 false，
 * `budgetEnforce: "on"` 配了限额却真拦不了一点且零告警。客户端配置
 * 表单说明：`budgetEnforce`（boolean，缺省 false）——「预算准入拦截开关：开启后
 * token 预算用尽的身份在网关准入前被拒（503 BUDGET_BLOCKED，Retry-After=到当日
 * 预算窗重置）；关闭则只告警不拦截（影子闸门）」。
 */
export function parseBudgetEnforce(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false
  const v = (raw as Record<string, unknown>)['budgetEnforce']
  if (v === true || v === 'true') return true
  if (v === undefined) return false // 键缺失 = 缺省，静默（缺省零告警口径不变）
  if (v === false || v === 'false' || v === null) return false // 合法显式关
  // P2-B 响亮忽略：非法值一行告警后按 false 处理（行为不变、必出告警）。
  const shown = typeof v === 'string' ? `'${v}'` : String(v)
  stderr(`budgetEnforce: invalid value ${shown}, ignored (§14.1 loud-ignore) — treated as false (shadow warn-only)`)
  return false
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
      deps.log(`budget shadow check failed: ${errText(e)} (§12.4 fail-open)`)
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
      stderr(`budget admission gate check failed: ${errText(e)} (§12.4 fail-open)`)
      return undefined
    }
  }
  return gate
}
