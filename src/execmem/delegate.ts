/**
 * execmem/delegate.ts — L3 委托引擎（设计书 §5/§6/§10 → P1 最小纵向闭环）。
 *
 * 执行平面核心：把一次三级委托从任务单构建跑到胶囊回传，全程结构化、
 * 绝不 throw 给宿主（仓库工具纪律；错误以 code+message 结构化返回）。
 *
 * 流水线（§6.5 结算顺序 + §5.6 句柄+等待语义的同步档）：
 *   闸（开关/可用性/零继承核验/并发）→ 注册表 create（queued）
 *   → startActivation（spawn 零继承 + L3 只读预设 + caller 投递 + 模型固定）
 *   → markRunning（补原生会话编号）
 *   → 等待（result / 超时 / 回合中止 三竞速）
 *   → 结算管线：先写 M1 记忆节点（幂等）→ 再落注册表终态（幂等键 runId）
 *     → 组装 M0 胶囊（有界截断）→ 结构化返回
 *
 * 条款对照：
 *   §5.3 L3-session 形态：原生 spawn 子代理（完整会话+持久化+可恢复），
 *        不用 L3-flash（后续优化，不阻塞闭环）；
 *   §5.6 三级会话不能创建四级：L3 预设封套内无委派工具（结构性 enforcement），
 *        startActivation 不传 maxDepth（封套内无委派工具，深度闸无可管对象）；
 *   §5.6 重复等待同一任务返回同一最终胶囊：P1 同步档一次工具调用一结算；
 *        注册表/记忆双幂等键保证重试不重复落账（P2 wait 工具消费同一记录面）；
 *   §10.1 并发：单根 + 全 profile 双闸（配置缺省 2/8；超限结构化拒绝不排队——
 *        P1 宁可让模型稍后重试，不引入等待队列状态机）；
 *   §10.2 取消只表示不再继续调度：超时/中止 → dispose 子会话（cancel），
 *        注册表如实落 failed/cancelled，不谎称回滚；
 *   §10.4 有副作用任务不盲目重放：P1 任务只读封套，重试语义安全；
 *        interrupted 对账在 registry.hydrate（重启路径）。
 *
 * 零依赖：subagents 服务面结构化鸭子探测（types.ts），startActivation 的
 * parent 为不透明透传（exec.agent 原样），不 import 任何宿主实现包。
 *
 * @module execmem/delegate
 */
import type { ExecmemConfig } from './config.js';
import type { ExecutionRegistry } from './registry.js';
import type { MemoryStore } from './memory.js';
import { SESSION_FORMAT_VERSION } from './memory.js';
import { buildTaskTicket, renderTicket } from './ticket.js';
import { buildCapsule, renderCapsule } from './capsule.js';
import { captureTranscriptAnchor, type SessionQueryFace } from './sessionquery.js';
import { TERMINAL_STATUSES } from './types.js';
import type {
  ActivationFace,
  Capsule,
  ExecStatus,
  ExecutionRecord,
  EvidenceRef,
  StartActivationSpecFace,
  SubagentResultFace,
  SubagentRuntimeFace,
} from './types.js';

/** 委托入参（工具面校验后传入；引擎不再做边界校验——边界在工具层）。 */
export interface DelegateInput {
  /** 一句话目的（短标题）。 */
  purpose: string;
  /** 任务正文。 */
  task: string;
  /** 预期输出形式（缺省用固定契约指引）。 */
  expectedOutput?: string;
  /** 给定资料。 */
  givenFacts?: readonly string[];
  /** 单次超时覆盖 ms（§11「长任务显式覆盖」；钳制 [1000, 3600000]）。 */
  timeoutMs?: number;
  /** 生成代理（exec.agent 不透明透传 → startActivation spec.parent）。 */
  parentAgent: unknown;
  /** 根会话编号（exec.agent.session.id；§3.3.1 一个根）。 */
  rootSessionId: string;
  /** 触发工具调用编号（exec.callId；§5.2 originToolCallId）。 */
  originToolCallId: string | null;
  /** 回合取消信号（exec.signal；缺省 = 不中止信号，rc.x 宿主恒带）。 */
  signal?: AbortSignal;
  /** 同步等待档（缺省 true）；false = 异步档：立即回 executionId，agentos_wait 取胶囊（§5.6）。 */
  wait?: boolean;
  /** P3 层级：'L3'（缺省）= 零继承只读短会话；'L2' = 宿主原生 fork 上下文继承会话。
   *  受管子会话内调用时强制 L3（L2 内派 L3；再深拒绝 EXECMEM_DEPTH_LIMIT）。 */
  level?: 'L2' | 'L3';
}

/** P3 调用上下文解析结果（delegate() 解析 → run()/结算管线消费）。 */
interface DelegateContext {
  /** 有效根会话编号（嵌套不改变根，§3.3.1：L2 内派 L3 的根仍是最初 L1）。 */
  rootSessionId: string;
  /** 直接父执行编号（一级根任务 = null；L2 内 L3 = L2 执行编号）。 */
  parentExecutionId: string | null;
  /** 有效层级（调用方是受管子会话时强制 3）。 */
  level: 2 | 3;
  /** 实现形态（与 level 同调：2 ↔ L2-fork，3 ↔ L3-session）。 */
  mode: 'L2-fork' | 'L3-session';
}

/** 委托结局（工具面映射为 {ok:...} 信封；引擎自身不造信封）。 */
export interface DelegateOutcome {
  executionId: string | null;
  /** 结算终态（未启动/被拒 = null；异步受理档 = 'queued'）。 */
  status: ExecStatus | null;
  capsule: Capsule | null;
  /** 胶囊渲染文本（模型可读正文；未启动/异步受理 = null）。 */
  capsuleText: string | null;
  /** 结构化失败（启动被拒/中止/不可用；成功路径 = null）。 */
  error: { code: string; message: string } | null;
  durationMs: number;
  /** 异步受理档（true = 只回了句柄，胶囊由 agentos_wait 取；§5.6）。 */
  async: boolean;
}

/** agentos_wait 结局（§5.6 句柄+等待：重复等待返回同一最终胶囊，不重复执行）。 */
export interface WaitOutcome {
  /** true = 已终态且胶囊可用（在途 promise 或按记录重建）。 */
  settled: boolean;
  executionId: string;
  /** 当前/终态状态（记录不存在 = null）。 */
  status: ExecStatus | null;
  capsule: Capsule | null;
  capsuleText: string | null;
  durationMs: number;
  error: { code: string; message: string } | null;
}

/** agentos_cancel 结局（§10.2 取消只表示不再继续调度，不谎称回滚）。 */
export interface CancelOutcome {
  accepted: boolean;
  executionId: string;
  status: ExecStatus | null;
  /** true = 调用时已终态（no-op，不重复取消）。 */
  alreadySettled: boolean;
  /** §5.5 取消沿任务树向下传播：级联取消的在途子任务数（0 = 无在途子/缺席不落键）。 */
  cascadedChildren?: number;
  error: { code: string; message: string } | null;
}

/** 执行记录对模型/面板的安全视图（agentos_status 消费；不含内部句柄）。 */
export interface ExecutionView {
  readonly executionId: string;
  readonly status: ExecStatus;
  readonly level: number;
  readonly purpose: string;
  readonly taskKind: string;
  readonly executionMode: string;
  /** P3：直接父执行编号（嵌套面包屑/面板祖先链消费；一级根任务 = null）。 */
  readonly parentExecutionId: string | null;
  readonly nativeSessionId: string | null;
  readonly memoryId: string | null;
  readonly memoryUnsealed: boolean;
  readonly stopReason: string | null;
  readonly outcomeNote: string | null;
  readonly createdAt: number;
  readonly settledAt: number | null;
}

/** agentos_status 结局（单条/列表双档）。 */
export interface StatusOutcome {
  found: boolean;
  error: { code: string; message: string } | null;
  execution: ExecutionView | null;
  inFlight: boolean;
  executions: ExecutionView[];
  count: number;
}

/** 在途句柄（异步档的等待/取消消费面；同步档同样经它统一取消源）。 */
interface InFlightHandle {
  readonly executionId: string;
  readonly rootSessionId: string;
  readonly controller: AbortController;
  /** 取消来源（turn = 回合中止；user = agentos_cancel；null = 未取消）。 */
  cancelSource: 'turn' | 'user' | null;
  readonly startedAt: number;
  /** 结算 promise（run() 出口；wait() 竞速消费）。 */
  settlePromise: Promise<DelegateOutcome> | null;
}

/** 引擎依赖（壳层注入；服务面走 getter 以兼容晚激活）。 */
export interface DelegateEngineDeps {
  config: ExecmemConfig;
  registry: ExecutionRegistry;
  memory: MemoryStore;
  /** subagents 服务现取（缺席/形状漂移 → null = EXECMEM_UNAVAILABLE）。 */
  getSubagents: () => SubagentRuntimeFace | null;
  /** L3 预设是否已注册成功（壳层 mountOnService('agentPresets') 落定）。 */
  isPresetRegistered: () => boolean;
  /** 宿主会话查询服务现取（P2-B 转录锚点/限定原文消费；可选——缺席/形状漂移 = null 诚实降级）。 */
  getSessionQuery?: () => SessionQueryFace | null;
  log: (line: string) => void;
}

/** 终态映射（§5.5 词汇 ← SubagentResult.stopReason；rc.4 已移除 structured 通道）。 */
function mapStopReason(stopReason: string): { status: ExecStatus; note: string } {
  switch (stopReason) {
    case 'completed': return { status: 'succeeded', note: '' };
    case 'aborted': return { status: 'cancelled', note: '子会话被取消（外部中止）' };
    case 'max-tokens': return { status: 'partial', note: '子会话触及 token 上限提前收口（输出可能不完整，§5.5 partial 口径）' };
    case 'refusal': return { status: 'failed', note: '子会话拒答（模型拒绝执行任务单）' };
    case 'error': return { status: 'failed', note: '子会话模型/传输失败' };
    default: return { status: 'failed', note: `子会话以未知停止原因收口：${stopReason}` };
  }
}

/** 从 SubagentResult.output 抽全文文本块（空内容消息已被宿主跳过；无文本 = 空串）。 */
function extractText(output: readonly { type: string; text?: string }[]): string {
  const parts: string[] = [];
  for (const block of output) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 错误码 → 面向模型的修复指引（§5 错误契约：结构化、可行动）。 */
const ERROR_HINTS: Record<string, string> = {
  EXECMEM_DISABLED: 'execmem 总开关未启用（配置 execmem.enabled=true 后重启/重载生效，§11 真机验收口径）',
  EXECMEM_MODULE_DISABLED: 'execmem 子模块已被关闭（AgentOS 管理 API 可重新开启，无需重启）',
  EXECMEM_UNAVAILABLE: '宿主子代理或预设服务缺席/形状漂移——本宿主形态不支持三级短会话（L3 与记忆系统降级，网关不受影响，§3.3.7）',
  EXECMEM_NO_SESSION: 'agentos_delegate 须在会话内调用（执行记录归属根会话，§3.3.1）',
  EXECMEM_CONCURRENCY: '并发上限已满（单根或全局）——稍后重试，或等待在途任务结算',
  EXECMEM_PROVIDER_INVALID: '配置的子代理提供方违反零继承约束（须 inheritsParentContext=false 的 spawn 类通道）',
  EXECMEM_START_FAILED: '子代理启动被宿主拒绝（详见 message 内宿主错误码；多为模型路由/预设/容量问题）',
  EXEC_ABORTED: '本回合已中止——子会话已取消，注册表落 cancelled 记录（不谎称回滚，§10.2）',
  EXEC_CANCELLED: '已经 agentos_cancel 取消——子会话已 dispose，注册表如实落 cancelled（不谎称回滚，§10.2）',
  EXECMEM_EXECUTION_NOT_FOUND: '执行编号不存在（从未创建，或已被保留策略淘汰，§6.9）',
  EXECMEM_CROSS_ROOT: '跨根访问拒绝：该执行不属于当前会话任务树（§3.3.1/§10.3 根边界）',
  EXECMEM_CANCEL_NOT_IN_FLIGHT: '记录非终态但无在途句柄（异常窗口）——下次启动对账会标 interrupted（§10.4），不凭空取消',
  EXECMEM_INTERNAL: '委托引擎内部错误（结构化收口，未炸宿主；详见 message）',
  EXECMEM_DEPTH_LIMIT: '层级闸拒绝：层级固定三级——L2 不得再派 L2、受管子会话不得再向下委托（§3.2 非目标/§10.1 最大深度 1 次子派生）',
  EXECMEM_L2_UNAVAILABLE: '配置的 L2 提供方不是上下文继承通道（inheritsParentContext 必须 true；缺省 fork = 宿主内置原生 fork，实核唯一继承型提供方）',
};
// 注：EXECMEM_RESULT_REJECTED（启动后结果通道故障）不走本表——其 message 由
// settleNoOutput 携带具体拒绝原因（outcomeNote 恒非空），无静态指引可给（校对批 B-N1：不留死条目）。

/** 结构化失败结局工厂。 */
function failure(code: string, extra?: { executionId?: string | null; durationMs?: number }): DelegateOutcome {
  return {
    executionId: extra?.executionId ?? null,
    status: null,
    capsule: null,
    capsuleText: null,
    error: { code, message: ERROR_HINTS[code] ?? code },
    durationMs: extra?.durationMs ?? 0,
    async: false,
  };
}

/** 取消结算口径（回合中止 vs 用户取消——如实区分来源，§10.2 不谎称回滚）。 */
function abortSettlement(cancelSource: 'turn' | 'user' | null): { stopReason: string; note: string; code: string } {
  return cancelSource === 'user'
    ? {
      stopReason: 'user-cancelled',
      note: '经 agentos_cancel 用户取消——子会话已 dispose（取消只表示不再继续调度，不谎称回滚，§10.2）',
      code: 'EXEC_CANCELLED',
    }
    : {
      stopReason: 'EXEC_ABORTED',
      note: '回合中止——子会话已取消（取消只表示不再继续调度，§10.2）',
      code: 'EXEC_ABORTED',
    };
}

/** 证据坐标（§6.3：会话级 + P2-B 起的消息级 seq 锚点；锚点缺席 = null 诚实降级）。 */
function sessionEvidence(childSessionId: string, purpose: string, partial: boolean, anchorSeq: number | null): EvidenceRef {
  return {
    kind: 'native-session',
    sourceSessionId: childSessionId,
    capturedFormatVersion: SESSION_FORMAT_VERSION,
    sourceEventSeq: anchorSeq,
    note: `三级短会话完整转录${partial ? '（任务单+已执行部分）' : '（任务单+工具流水+最终输出）'}${anchorSeq !== null ? `（至 seq ${anchorSeq}）` : ''}：${purpose}`,
  };
}

/** L3/L2 委托引擎（壳层单例；并发计数为实例态）。 */
export class DelegateEngine {
  private readonly perRoot = new Map<string, number>();
  private inFlightTotal = 0;
  /** 在途句柄表（executionId → handle；异步档 wait/cancel 消费，§5.6）。 */
  private readonly handles = new Map<string, InFlightHandle>();
  /** P3 嵌套映射：受管子会话编号 → 执行编号（markRunning 落定；结算清理移除）。
   *  管子里的 delegate 调用经它解析 parentExecutionId/rootSessionId（§3.3.1 根不随嵌套改变）。 */
  private readonly byChildSession = new Map<string, string>();
  /** P3 在途子任务集：父执行编号 → 子执行编号集（waiting_child 回退判定面，§5.5）。 */
  private readonly childrenByParent = new Map<string, Set<string>>();

  constructor(private readonly deps: DelegateEngineDeps) {}

  /** 在途诊断（/agentos/status 披露面消费）。 */
  stats(): { inFlight: number; perRoot: Record<string, number> } {
    const perRoot: Record<string, number> = {};
    for (const [k, v] of this.perRoot) perRoot[k] = v;
    return { inFlight: this.inFlightTotal, perRoot };
  }

  /** sessionQuery 现取（deps 可选/宿主缺席/形状漂移 → null，诚实降级不炸）。 */
  private currentSessionQuery(): SessionQueryFace | null {
    if (typeof this.deps.getSessionQuery !== 'function') return null;
    try {
      return this.deps.getSessionQuery();
    } catch {
      return null;
    }
  }

  /** 并发闸检查+占位（同步检查-同步占位，防同 tick 双超；结算落定释放）。 */
  private acquire(rootSessionId: string): boolean {
    const cfg = this.deps.config;
    if (this.inFlightTotal >= cfg.maxConcurrentTotal) return false;
    const cur = this.perRoot.get(rootSessionId) ?? 0;
    if (cur >= cfg.maxConcurrentPerRoot) return false;
    this.perRoot.set(rootSessionId, cur + 1);
    this.inFlightTotal += 1;
    return true;
  }

  private release(rootSessionId: string): void {
    const cur = this.perRoot.get(rootSessionId) ?? 0;
    if (cur <= 1) this.perRoot.delete(rootSessionId);
    else this.perRoot.set(rootSessionId, cur - 1);
    this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
  }

  /**
   * 委托一次子会话任务（§5.6 句柄+等待语义；P3 起 L2/L3 双形态）。
   * wait !== false（缺省）= 同步档：等结算完成直接回胶囊；
   * wait === false = 异步档：立即回 executionId 句柄，agentos_wait 取同一胶囊。
   * 任何失败路径都结构化返回（error.code），绝不 throw；注册表记录如实落账。
   * 并发占位持有到结算落定（异步档不提前释放，§10.1 在途=未结算）。
   */
  async delegate(input: DelegateInput): Promise<DelegateOutcome> {
    const startedAt = Date.now();
    const cfg = this.deps.config;

    // ---- 闸 1：产品开关（§11：缺省关，真机验收后开）----
    if (!cfg.enabled) return failure('EXECMEM_DISABLED');

    // ---- 闸 2：宿主服务可用性（晚激活兼容：现取现判）----
    const subagents = this.deps.getSubagents();
    if (subagents === null || typeof subagents.startActivation !== 'function') return failure('EXECMEM_UNAVAILABLE');

    // ---- P3 调用上下文解析（嵌套映射：受管子会话 → 父执行/根继承/强制 L3）----
    const callerSessionId = input.rootSessionId;
    const parentExecId = this.byChildSession.get(callerSessionId);
    let ctx: DelegateContext;
    if (parentExecId !== undefined) {
      const parentExec = this.deps.registry.get(parentExecId);
      // 异常窗口（映射在、记录缺失/已终态）：拒绝而非猜根——防串根（§3.3.1）。
      if (parentExec === undefined || TERMINAL_STATUSES.includes(parentExec.status)) {
        return failure('EXECMEM_DEPTH_LIMIT', { durationMs: Date.now() - startedAt });
      }
      // 层级固定三级（§3.2/§10.1 最大深度 1 次子派生）：受管 L3 会话不得派生
      // （封套本无委派工具，防御闸兜底）；受管 L2 内只能派 L3（请求 L2 同拒）。
      if (parentExec.level === 3 || input.level === 'L2') {
        return failure('EXECMEM_DEPTH_LIMIT', { durationMs: Date.now() - startedAt });
      }
      ctx = {
        rootSessionId: parentExec.rootSessionId,
        parentExecutionId: parentExec.executionId,
        level: 3,
        mode: 'L3-session',
      };
    } else {
      // 修复批 P3-A[1] 持久化兜底：引擎内存映射（byChildSession）重启即空、L2 结算
      // 清理后原生 fork 会话也可能残存——陈旧/续跑的受管子会话调用若被误判为根会话
      // 会根污染（记忆写错根、并发计错域、句柄跨根不可达）。经注册表 nativeSessionId
      // 反查索引（hydrate 随记录持久化重建）识别：命中 = 子会话——非终态 L2 → 继承
      // 根/父并强制 L3（引擎重建窗口）；其余（已终态 L2 / 任何 L3）→ 拒绝，不猜根。
      const nativeRec = this.deps.registry.findByNativeSession(callerSessionId);
      if (nativeRec !== undefined) {
        if (nativeRec.level === 2 && !TERMINAL_STATUSES.includes(nativeRec.status)) {
          ctx = {
            rootSessionId: nativeRec.rootSessionId,
            parentExecutionId: nativeRec.executionId,
            level: 3,
            mode: 'L3-session',
          };
        } else {
          this.deps.log(`execmem 陈旧受管子会话调用拒绝（nativeSessionId ${callerSessionId} → ${nativeRec.executionId} 已终态/层级 ${nativeRec.level}）——不按根会话解析，防根污染`);
          return failure('EXECMEM_DEPTH_LIMIT', { durationMs: Date.now() - startedAt });
        }
      } else {
        const level: 2 | 3 = input.level === 'L2' ? 2 : 3;
        ctx = {
          rootSessionId: callerSessionId,
          parentExecutionId: null,
          level,
          mode: level === 2 ? 'L2-fork' : 'L3-session',
        };
      }
    }

    // ---- 闸 3：提供方核验（L3 零继承必须 false / L2 上下文继承必须 true——两向）----
    const providerName = ctx.level === 2 ? cfg.l2Provider : cfg.provider;
    if (typeof subagents.getProvider === 'function') {
      const provider = subagents.getProvider(providerName);
      if (provider !== undefined) {
        if (ctx.level === 3 && provider.inheritsParentContext === true) {
          this.deps.log(`execmem 提供方 ${providerName} inheritsParentContext=true，违反零继承约束，拒绝委托`);
          return failure('EXECMEM_PROVIDER_INVALID', { durationMs: Date.now() - startedAt });
        }
        if (ctx.level === 2 && provider.inheritsParentContext !== true) {
          this.deps.log(`execmem L2 提供方 ${providerName} 非上下文继承通道（inheritsParentContext≠true），拒绝委托`);
          return failure('EXECMEM_L2_UNAVAILABLE', { durationMs: Date.now() - startedAt });
        }
      }
    }
    // L3 依赖本插件注册的只读预设；L2 预设组装归宿主 manager（fork 提供方 capabilities.agentPreset=false）。
    if (ctx.level === 3 && !this.deps.isPresetRegistered()) return failure('EXECMEM_UNAVAILABLE', { durationMs: Date.now() - startedAt });

    // ---- 闸 4：并发（§10.1 单根 + 全局；嵌套子任务计入同一根）----
    if (!this.acquire(ctx.rootSessionId)) return failure('EXECMEM_CONCURRENCY', { durationMs: Date.now() - startedAt });

    // 修复批 C4：create 入 try——占位与释放严格配平（结构性卫生：抛错路径不泄漏并发位）。
    let record: ExecutionRecord;
    try {
      record = this.deps.registry.create({
        rootSessionId: ctx.rootSessionId,
        parentExecutionId: ctx.parentExecutionId,
        purpose: input.purpose,
        originToolCallId: input.originToolCallId,
        level: ctx.level,
        executionMode: ctx.mode,
        capabilities: {
          ...(ctx.level === 2
            ? { tools: [] as readonly string[], inheritsParentTools: true }
            : { tools: [...cfg.readOnlyTools] }),
          ...(cfg.model !== null ? { model: { provider: cfg.model.provider, model: cfg.model.model } } : {}),
        },
      });
    } catch (e: unknown) {
      this.release(ctx.rootSessionId);
      return {
        executionId: null,
        status: null,
        capsule: null,
        capsuleText: null,
        error: { code: 'EXECMEM_INTERNAL', message: `注册表创建失败：${e instanceof Error ? e.message : String(e)}` },
        durationMs: Date.now() - startedAt,
        async: false,
      };
    }

    // ---- 在途句柄（统一取消源：回合中止与 agentos_cancel 都经 controller）----
    const handle: InFlightHandle = {
      executionId: record.executionId,
      rootSessionId: ctx.rootSessionId,
      controller: new AbortController(),
      cancelSource: null,
      startedAt,
      settlePromise: null,
    };
    this.handles.set(record.executionId, handle);
    const onTurnAbort = (): void => {
      if (handle.cancelSource === null) handle.cancelSource = 'turn';
      handle.controller.abort();
      // §5.5 取消沿任务树向下传播：回合中止同样级联在途子任务（防孤儿背景执行）。
      this.cancelTree(record.executionId);
    };
    if (input.signal !== undefined) {
      if (input.signal.aborted) onTurnAbort();
      else input.signal.addEventListener('abort', onTurnAbort, { once: true });
    }

    const settlePromise = this.run(record, input, cfg, subagents, startedAt, handle, ctx).catch((e: unknown): DelegateOutcome => {
      // run() 内部路径全收口（理论上不拒绝）；防御性兜底——如实落 failed，绝不把异常抛给宿主。
      this.deps.log(`execmem run() 意外拒绝（防御性结算）：${e instanceof Error ? e.message : String(e)}`);
      this.deps.registry.settle(record.executionId, record.runId, {
        status: 'failed',
        stopReason: 'internal',
        outcomeNote: `委托引擎内部错误：${e instanceof Error ? e.message : String(e)}`,
        memoryId: null,
        memoryUnsealed: false,
      });
      return failure('EXECMEM_INTERNAL', { executionId: record.executionId, durationMs: Date.now() - startedAt });
    });
    handle.settlePromise = settlePromise;

    // 并发位与句柄在结算落定后释放（同步/异步两档同一出口；§10.1 在途=未结算）。
    const cleanup = (): void => {
      this.release(ctx.rootSessionId);
      this.handles.delete(record.executionId);
      // P3 嵌套清理：子会话映射移除 + 父任务 waiting_child 回退（无其他在途子时）。
      const cur = this.deps.registry.get(record.executionId);
      const childSession = cur === undefined ? null : cur.nativeSessionId;
      if (childSession !== null) this.byChildSession.delete(childSession);
      if (ctx.parentExecutionId !== null) {
        const set = this.childrenByParent.get(ctx.parentExecutionId);
        if (set !== undefined) {
          set.delete(record.executionId);
          if (set.size === 0) {
            this.childrenByParent.delete(ctx.parentExecutionId);
            this.deps.registry.setStatus(ctx.parentExecutionId, 'running');
          }
        }
      }
      if (input.signal !== undefined) {
        try { input.signal.removeEventListener('abort', onTurnAbort) } catch { /* 信号已失效 */ }
      }
    };
    settlePromise.then(cleanup, cleanup);

    // ---- 异步档：立即回句柄（§5.6「长任务先返回 executionId」）----
    if (input.wait === false) {
      return {
        executionId: record.executionId,
        status: 'queued',
        capsule: null,
        capsuleText: null,
        error: null,
        durationMs: 0,
        async: true,
      };
    }
    return await settlePromise;
  }

  /** 主路径：启动 → 等待 → 结算（并发占位已由 delegate() 持有到结算落定）。 */
  private async run(
    record: ExecutionRecord,
    input: DelegateInput,
    cfg: ExecmemConfig,
    subagents: SubagentRuntimeFace,
    startedAt: number,
    handle: InFlightHandle,
    ctx: DelegateContext,
  ): Promise<DelegateOutcome> {
    const timeoutMs = input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs)
      ? Math.min(3_600_000, Math.max(1_000, Math.trunc(input.timeoutMs)))
      : cfg.taskTimeoutMs;

    // ---- 任务单（§5.4 五要素；渲染文本 = 子代理首条 prompt → 进入子会话转录；P3 层级如实）----
    const ticket = buildTaskTicket({
      purpose: input.purpose,
      task: input.task,
      ...(input.expectedOutput !== undefined ? { expectedOutput: input.expectedOutput } : {}),
      ...(input.givenFacts !== undefined ? { givenFacts: input.givenFacts } : {}),
      allowedTools: ctx.level === 2 ? [] : cfg.readOnlyTools,
      inheritsParentTools: ctx.level === 2,
      ...(cfg.maxSteps !== null ? { maxSteps: cfg.maxSteps } : {}),
      modelPinned: cfg.model !== null,
      timeoutMs,
    });

    // ---- 取消预检（统一句柄信号：回合中止或已发出的用户取消）：已中止 = 不启动子会话 ----
    const signal = handle.controller.signal;
    if (signal.aborted) {
      const abort = abortSettlement(handle.cancelSource);
      this.deps.registry.settle(record.executionId, record.runId, {
        status: 'cancelled',
        stopReason: 'pre-abort',
        outcomeNote: handle.cancelSource === 'user' ? '调用时取消已发出，未启动子会话' : '调用时回合已中止，未启动子会话',
        memoryId: null,
        memoryUnsealed: false,
      });
      return {
        executionId: record.executionId,
        status: 'cancelled',
        capsule: null,
        capsuleText: null,
        error: { code: abort.code, message: ERROR_HINTS[abort.code] ?? abort.note },
        durationMs: Date.now() - startedAt,
        async: false,
      };
    }

    // ---- 启动 spec（§5.3/§5.6：spawn + 预设 + caller 投递 + 模型固定；不传 name——
    //      caller 投递禁止具名（manager 实核 UNSUPPORTED_CAPABILITY））----
    const spec: StartActivationSpecFace = {
      provider: ctx.level === 2 ? cfg.l2Provider : cfg.provider,
      label: promptLabel(input.purpose),
      prompt: [{ type: 'text', text: renderTicket(ticket) }],
      parent: input.parentAgent,
      // 统一句柄信号（回合中止/用户取消都经它；测试/旧桩缺省 exec.signal 也安全）。
      signal,
      delivery: 'caller',
      // P3：L3 带独立只读预设；L2 不传 agentPreset——fork 提供方 capabilities.agentPreset=false，
      // 预设组装归宿主 manager（composeFrom 继承父预设；上下文继承语义正需要它）。
      ...(ctx.level === 3 ? { agentPreset: cfg.presetId } : {}),
      ...(cfg.model !== null
        ? {
          agentOptions: {
            provider: cfg.model.provider,
            model: cfg.model.model,
            ...(cfg.model.reasoningEffort !== undefined ? { reasoningEffort: cfg.model.reasoningEffort } : {}),
            ...(cfg.model.maxTokens !== undefined ? { maxTokens: cfg.model.maxTokens } : {}),
          },
        }
        : {}),
    };

    let activation: ActivationFace;
    try {
      activation = await subagents.startActivation(spec);
      // 结果 promise 可能晚于 dispose 落定/拒绝——立即挂 catch 防未处理拒绝（值忽略）。
      activation.result.catch(() => { /* 超时/中止路径的结果弃值 */ });
    } catch (e: unknown) {
      // 修复批 R4 Minor：启动窗口内取消——宿主契约下 start() 可因 abort 被拒
      // （§32.3 回合中止→cancelled）；此时落 cancelled，不误报 START_FAILED（其指引
      // 「多为模型路由/预设/容量问题」会误导模型）。
      if (signal.aborted) {
        const abort = abortSettlement(handle.cancelSource);
        this.deps.registry.settle(record.executionId, record.runId, {
          status: 'cancelled',
          stopReason: 'start-aborted',
          outcomeNote: handle.cancelSource === 'user'
            ? '启动窗口内用户取消——子代理未启动或已被 dispose（§10.2 取消只表示不再继续调度）'
            : '启动窗口内回合中止——子代理未启动或已被宿主取消（§32.3，取消只表示不再继续调度）',
          memoryId: null,
          memoryUnsealed: false,
        });
        return {
          executionId: record.executionId,
          status: 'cancelled',
          capsule: null,
          capsuleText: null,
          error: { code: abort.code, message: ERROR_HINTS[abort.code] ?? abort.note },
          durationMs: Date.now() - startedAt,
          async: false,
        };
      }
      // SubagentError 族带稳定 code（rc.4 error.ts 实核）；经 unknown 收窄，零依赖不 import。
      const rawCode = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      const code = typeof rawCode === 'string' && rawCode !== '' ? rawCode : 'UNKNOWN';
      const message = e instanceof Error ? e.message : String(e);
      this.deps.registry.settle(record.executionId, record.runId, {
        status: 'failed',
        stopReason: `start-failed:${code}`,
        outcomeNote: `子代理启动被拒（宿主错误码 ${code}）：${message}`,
        memoryId: null,
        memoryUnsealed: false,
      });
      return {
        executionId: record.executionId,
        status: 'failed',
        capsule: null,
        capsuleText: null,
        error: { code: 'EXECMEM_START_FAILED', message: `${ERROR_HINTS['EXECMEM_START_FAILED'] ?? ''}（宿主错误码 ${code}：${message}）` },
        durationMs: Date.now() - startedAt,
        async: false,
      };
    }

    this.deps.registry.markRunning(record.executionId, {
      nativeSessionId: activation.childId,
      nativeAgentId: activation.childId,
    });

    // ---- P3 嵌套登记：子会话映射 + 父任务 waiting_child（§5.5「L2 正在等自己的 L3，
    //      不把等待误记为 executing」；子结算清理时回退 running）----
    this.byChildSession.set(activation.childId, record.executionId);
    if (ctx.parentExecutionId !== null) {
      let set = this.childrenByParent.get(ctx.parentExecutionId);
      if (set === undefined) { set = new Set(); this.childrenByParent.set(ctx.parentExecutionId, set); }
      set.add(record.executionId);
      this.deps.registry.setStatus(ctx.parentExecutionId, 'waiting_child');
    }

    // ---- 等待三竞速：result / 超时 / 取消（§5.6 句柄+等待；同步异步两档同管线）----
    return await this.waitAndSettle(record, activation, timeoutMs, handle, startedAt, cfg, input);
  }

  /** 等待与结算管线（§6.5：先记忆节点 → 再注册表终态 → 最后胶囊）。 */
  private async waitAndSettle(
    record: ExecutionRecord,
    activation: ActivationFace,
    timeoutMs: number,
    handle: InFlightHandle,
    startedAt: number,
    cfg: ExecmemConfig,
    input: DelegateInput,
  ): Promise<DelegateOutcome> {
    const childSessionId = activation.childId;
    const signal = handle.controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const abortPromise = new Promise<'abort'>((resolve) => {
      // 修复批 R4 Minor：监听注册前信号已中止——立即判胜（否则中止事件永不触发，
      // 只能等宿主取消兜底；已落定的 result 仍按竞速次序优先，不受影响）。
      if (signal.aborted) { resolve('abort'); return; }
      onAbort = () => resolve('abort');
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const winner = await Promise.race([activation.result, timeoutPromise, abortPromise]);

      if (winner === 'timeout') {
        await safeDispose(activation, this.deps.log);
        return await this.settleNoOutput(record, childSessionId, input, cfg, startedAt,
          'failed', 'EXEC_TIMEOUT', `任务超时（${Math.round(timeoutMs / 1000)}s 预算）——子会话已取消，未完成部分如实记录（§10.2 不谎称回滚）`);
      }
      if (winner === 'abort') {
        await safeDispose(activation, this.deps.log);
        const abort = abortSettlement(handle.cancelSource);
        return await this.settleNoOutput(record, childSessionId, input, cfg, startedAt,
          'cancelled', abort.stopReason, abort.note);
      }

      // 正常落定：rc.4 语义——子级失败以 stopReason 落定（result 不 reject），
      // 只有基础设施故障才 reject；reject 路径由下方 catch 按启动后失败处理。
      const result = winner as SubagentResultFace;
      const fullText = extractText(result.output ?? []);
      const stopReason = typeof result.stopReason === 'string' ? result.stopReason : 'unknown';
      const mapped = mapStopReason(stopReason);
      const note = mapped.status === 'failed' && typeof result.diagnostic === 'string' && result.diagnostic !== ''
        ? `${mapped.note}；诊断：${result.diagnostic}`
        : mapped.note;
      return await this.settleWithResult(record, childSessionId, input, cfg, startedAt, stopReason, mapped.status, note, fullText);
    } catch (e: unknown) {
      // result promise 拒绝（基础设施故障）：子会话状态未知，dispose 收口后如实落 failed。
      await safeDispose(activation, this.deps.log);
      const message = e instanceof Error ? e.message : String(e);
      return await this.settleNoOutput(record, childSessionId, input, cfg, startedAt,
        'failed', 'RESULT_REJECTED', `子会话结果通道故障（result promise 拒绝）：${message}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) {
        try { signal.removeEventListener('abort', onAbort) } catch { /* 信号已失效 */ }
      }
    }
  }

  /** 有结果结算（成功/部分/拒答等经 stopReason 映射；§6.5 三段管线）。 */
  private async settleWithResult(
    record: ExecutionRecord,
    childSessionId: string,
    input: DelegateInput,
    cfg: ExecmemConfig,
    startedAt: number,
    stopReason: string,
    status: ExecStatus,
    outcomeNote: string,
    fullText: string,
  ): Promise<DelegateOutcome> {
    // ⓪ M2 转录锚点（§6.3 消息级证据坐标；宿主服务缺席/失败 → null 诚实降级会话级）
    const anchorSeq = await captureTranscriptAnchor(this.currentSessionQuery(), childSessionId, this.deps.log);

    // P3 嵌套：根随记录（delegate() 解析的有效根）；祖先链 = [父执行, 自身]；childOf 登记互链。
    const ancestors = record.parentExecutionId !== null
      ? [record.parentExecutionId, record.executionId]
      : [record.executionId];
    const childOf = record.parentExecutionId !== null
      ? { parentExecutionId: record.parentExecutionId, purpose: input.purpose }
      : undefined;

    // ① M1 记忆节点（幂等键 originExecutionId；全文入 summary，胶囊是有界截断）
    const appendResult = await this.deps.memory.append({
      rootSessionId: record.rootSessionId,
      originExecutionId: record.executionId,
      parentMemoryId: null,
      ancestorExecutionIds: ancestors,
      summary: fullText,
      outcome: status,
      evidenceRefs: [sessionEvidence(childSessionId, input.purpose, false, anchorSeq)],
      keywordSource: `${input.purpose}\n${input.task}`,
      settledAt: Date.now(),
      ...(childOf !== undefined ? { childOf } : {}),
    });
    const sealed = appendResult.durable;

    // ② 注册表终态（幂等键 runId；未封存如实标注，§6.5「只有写入成功后才展示有效记忆地址」）
    const settled = this.deps.registry.settle(record.executionId, record.runId, {
      status,
      stopReason,
      outcomeNote: outcomeNote === '' ? null : outcomeNote,
      memoryId: sealed ? appendResult.node.memoryId : null,
      memoryUnsealed: !sealed,
    });

    // ③ M0 胶囊
    return this.finish(settled ?? record, fullText, sealed, startedAt, cfg, null);
  }

  /** 无产出/异常结算（超时/取消/result 拒绝；§6.2 失败也留胶囊与 M1 节点）。 */
  private async settleNoOutput(
    record: ExecutionRecord,
    childSessionId: string,
    input: DelegateInput,
    cfg: ExecmemConfig,
    startedAt: number,
    status: ExecStatus,
    stopReason: string,
    outcomeNote: string,
  ): Promise<DelegateOutcome> {
    // ⓪ M2 转录锚点（同 settleWithResult；取消/超时路径也留可核对锚点）。
    const anchorSeq = await captureTranscriptAnchor(this.currentSessionQuery(), childSessionId, this.deps.log);
    // P3 嵌套：同 settleWithResult 口径（根随记录；祖先链；childOf 登记）。
    const ancestors = record.parentExecutionId !== null
      ? [record.parentExecutionId, record.executionId]
      : [record.executionId];
    const childOf = record.parentExecutionId !== null
      ? { parentExecutionId: record.parentExecutionId, purpose: input.purpose }
      : undefined;
    const appendResult = await this.deps.memory.append({
      rootSessionId: record.rootSessionId,
      originExecutionId: record.executionId,
      parentMemoryId: null,
      ancestorExecutionIds: ancestors,
      summary: '',
      outcome: status,
      evidenceRefs: [sessionEvidence(childSessionId, input.purpose, true, anchorSeq)],
      keywordSource: `${input.purpose}\n${input.task}`,
      settledAt: Date.now(),
      ...(childOf !== undefined ? { childOf } : {}),
    });
    const sealed = appendResult.durable;
    const settled = this.deps.registry.settle(record.executionId, record.runId, {
      status,
      stopReason,
      outcomeNote,
      memoryId: sealed ? appendResult.node.memoryId : null,
      memoryUnsealed: !sealed,
    });
    // 超时 = 域结局（ok:true + failed 胶囊，模型可读可行动）；取消/通道故障 = 工具级失败。
    // 修复批 A[10]/B[10]：结果通道故障用独立码（EXECMEM_START_FAILED 语义是「启动被拒」，不混用）。
    // P2-B：用户取消（agentos_cancel）独立码 EXEC_CANCELLED——与回合中止如实区分。
    const toolError = stopReason === 'EXEC_ABORTED'
      ? { code: 'EXEC_ABORTED', message: outcomeNote }
      : stopReason === 'user-cancelled'
        ? { code: 'EXEC_CANCELLED', message: outcomeNote }
        : stopReason === 'RESULT_REJECTED'
          ? { code: 'EXECMEM_RESULT_REJECTED', message: outcomeNote }
          : null;
    return this.finish(settled ?? record, '', sealed, startedAt, cfg, toolError);
  }

  /** 胶囊组装 + 结局出口（两条结算路径共用）。 */
  private finish(
    finalRecord: ExecutionRecord,
    fullText: string,
    sealed: boolean,
    startedAt: number,
    cfg: ExecmemConfig,
    toolError: { code: string; message: string } | null,
  ): DelegateOutcome {
    const capsule = buildCapsule({
      record: finalRecord,
      fullText,
      sealed,
      durationMs: Date.now() - startedAt,
      maxChars: cfg.capsuleMaxChars,
    });
    return {
      executionId: finalRecord.executionId,
      status: finalRecord.status,
      capsule,
      capsuleText: renderCapsule(capsule),
      error: toolError,
      durationMs: Date.now() - startedAt,
      async: false,
    };
  }

  // ---------------------------------------------------------------------------
  // P2-B 句柄管理面（§5.6 句柄+等待 / §6.7 wait·cancel·status / §10.2 取消契约）
  // ---------------------------------------------------------------------------

  /**
   * 等待既有执行句柄（§5.6：重复等待返回同一最终胶囊，不重复执行、不消费结果）。
   * 在途 = 竞速结算 promise（有界超时）；已终态 = 按记录+记忆节点确定性重建胶囊
   * （重启后仍可取——持久化记录面是重建依据，不依赖内存句柄存活）。
   */
  async wait(executionId: string, rootSessionId: string, timeoutMs?: number): Promise<WaitOutcome> {
    const rec = this.deps.registry.get(executionId);
    if (rec === undefined) {
      return {
        settled: false, executionId, status: null, capsule: null, capsuleText: null, durationMs: 0,
        error: { code: 'EXECMEM_EXECUTION_NOT_FOUND', message: `${ERROR_HINTS['EXECMEM_EXECUTION_NOT_FOUND'] ?? ''}（executionId ${executionId}）` },
      };
    }
    if (rec.rootSessionId !== rootSessionId) {
      return {
        settled: false, executionId, status: rec.status, capsule: null, capsuleText: null, durationMs: 0,
        error: { code: 'EXECMEM_CROSS_ROOT', message: ERROR_HINTS['EXECMEM_CROSS_ROOT'] ?? '跨根访问拒绝' },
      };
    }
    // 等待预算钳制 [100, 600000]，缺省 60s（只读短任务口径；长任务分次再等）。
    const budget = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
      ? Math.min(600_000, Math.max(100, Math.trunc(timeoutMs)))
      : 60_000;
    const handle = this.handles.get(executionId);
    if (handle !== undefined && handle.settlePromise !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), budget); });
      try {
        const winner = await Promise.race([handle.settlePromise, timeoutPromise]);
        if (winner !== 'timeout') {
          const outcome = winner as DelegateOutcome;
          return {
            settled: true,
            executionId,
            status: outcome.status,
            capsule: outcome.capsule,
            capsuleText: outcome.capsuleText,
            durationMs: outcome.durationMs,
            error: outcome.error,
          };
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      const cur = this.deps.registry.get(executionId) ?? rec;
      return { settled: false, executionId, status: cur.status, capsule: null, capsuleText: null, durationMs: 0, error: null };
    }
    // 无在途句柄：终态 → 重建胶囊（确定性：同记录同记忆 ⇒ 同胶囊）。
    if (TERMINAL_STATUSES.includes(rec.status)) {
      const node = rec.memoryId !== null ? this.deps.memory.get(rec.memoryId) : undefined;
      const fullText = node?.summary ?? '';
      const sealed = rec.memoryId !== null && !rec.memoryUnsealed;
      const durationMs = rec.settledAt !== null ? Math.max(0, rec.settledAt - rec.createdAt) : 0;
      const capsule = buildCapsule({
        record: rec,
        fullText,
        sealed,
        durationMs,
        maxChars: this.deps.config.capsuleMaxChars,
      });
      return {
        settled: true, executionId, status: rec.status, capsule,
        capsuleText: renderCapsule(capsule), durationMs, error: null,
      };
    }
    // 非终态且无句柄（异常窗口，如引擎重启间隙）：如实报 pending，下次等待/对账收敛。
    return { settled: false, executionId, status: rec.status, capsule: null, capsuleText: null, durationMs: 0, error: null };
  }

  /**
   * 取消既有执行（§10.2：取消只表示不再继续调度，不谎称已回滚外部副作用）。
   * 在途 = 脉冲句柄 controller（结算管线竞速判胜 → dispose + cancelled 落账）；
   * 已终态 = no-op 如实回执；跨根/不存在 = 结构化拒绝。
   * §5.5 取消沿任务树向下传播：级联取消在途子任务（含已终态父的孤儿在途子——
   * 父结算后子仍可能异步在跑，取消请求语义 = 停掉这棵树的在途工作）。
   */
  async cancel(executionId: string, rootSessionId: string): Promise<CancelOutcome> {
    const rec = this.deps.registry.get(executionId);
    if (rec === undefined) {
      return {
        accepted: false, executionId, status: null, alreadySettled: false,
        error: { code: 'EXECMEM_EXECUTION_NOT_FOUND', message: `${ERROR_HINTS['EXECMEM_EXECUTION_NOT_FOUND'] ?? ''}（executionId ${executionId}）` },
      };
    }
    if (rec.rootSessionId !== rootSessionId) {
      return {
        accepted: false, executionId, status: rec.status, alreadySettled: false,
        error: { code: 'EXECMEM_CROSS_ROOT', message: ERROR_HINTS['EXECMEM_CROSS_ROOT'] ?? '跨根访问拒绝' },
      };
    }
    if (TERMINAL_STATUSES.includes(rec.status)) {
      const cascaded = this.cancelTree(executionId);
      return {
        accepted: true, executionId, status: rec.status, alreadySettled: true, error: null,
        ...(cascaded > 0 ? { cascadedChildren: cascaded } : {}),
      };
    }
    const handle = this.handles.get(executionId);
    if (handle === undefined) {
      return {
        accepted: false, executionId, status: rec.status, alreadySettled: false,
        error: { code: 'EXECMEM_CANCEL_NOT_IN_FLIGHT', message: ERROR_HINTS['EXECMEM_CANCEL_NOT_IN_FLIGHT'] ?? '无在途句柄' },
      };
    }
    if (handle.cancelSource === null) handle.cancelSource = 'user';
    handle.controller.abort();
    const cascaded = this.cancelTree(executionId);
    return {
      accepted: true, executionId, status: rec.status, alreadySettled: false, error: null,
      ...(cascaded > 0 ? { cascadedChildren: cascaded } : {}),
    };
  }

  /** §5.5 取消级联：按父执行编号取消在途子任务（尽力而为；深度固定三级有界递归）。
   *  子任务经各自 abort 竞速落 cancelled；回执只保证信号已发出。 */
  private cancelTree(parentExecutionId: string): number {
    const set = this.childrenByParent.get(parentExecutionId);
    if (set === undefined || set.size === 0) return 0;
    let count = 0;
    for (const childId of [...set]) {
      const childHandle = this.handles.get(childId);
      if (childHandle === undefined) continue;
      if (childHandle.cancelSource === null) childHandle.cancelSource = 'user';
      childHandle.controller.abort();
      count += 1 + this.cancelTree(childId);
    }
    return count;
  }

  /** 执行状态查询（单条/列表双档；只读不启动模型，§6.7 status 面）。 */
  status(executionId: string | null, rootSessionId: string, opts: { limit?: number; status?: ExecStatus } = {}): StatusOutcome {
    const view = (rec: ExecutionRecord): ExecutionView => ({
      executionId: rec.executionId,
      status: rec.status,
      level: rec.level,
      purpose: rec.purpose,
      taskKind: rec.taskKind,
      executionMode: rec.executionMode,
      parentExecutionId: rec.parentExecutionId,
      nativeSessionId: rec.nativeSessionId,
      memoryId: rec.memoryId,
      memoryUnsealed: rec.memoryUnsealed,
      stopReason: rec.stopReason,
      outcomeNote: rec.outcomeNote,
      createdAt: rec.createdAt,
      settledAt: rec.settledAt,
    });
    if (executionId !== null && executionId !== '') {
      const rec = this.deps.registry.get(executionId);
      if (rec === undefined) {
        return {
          found: false, error: { code: 'EXECMEM_EXECUTION_NOT_FOUND', message: `${ERROR_HINTS['EXECMEM_EXECUTION_NOT_FOUND'] ?? ''}（executionId ${executionId}）` },
          execution: null, inFlight: false, executions: [], count: 0,
        };
      }
      if (rec.rootSessionId !== rootSessionId) {
        return {
          found: false, error: { code: 'EXECMEM_CROSS_ROOT', message: ERROR_HINTS['EXECMEM_CROSS_ROOT'] ?? '跨根访问拒绝' },
          execution: null, inFlight: false, executions: [], count: 0,
        };
      }
      return {
        found: true, error: null, execution: view(rec),
        inFlight: this.handles.has(executionId), executions: [], count: 1,
      };
    }
    // 列表档：根内最新优先（createdAt 降序），状态过滤 + 有界返回。
    let list = this.deps.registry.listByRoot(rootSessionId);
    if (opts.status !== undefined) list = list.filter((r) => r.status === opts.status);
    const rawLimit = opts.limit;
    const limit = (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1)
      ? Math.min(Math.trunc(rawLimit), 100) : 20;
    const total = list.length;
    list = list.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    return { found: true, error: null, execution: null, inFlight: false, executions: list.map(view), count: total };
  }
}

/** dispose 预算 ms（修复批 R4 Nit：宿主 dispose 停摆兜底——超时响亮忽略并继续，
 *  不无限挂起同步工具调用；dispose 本就尽力而为，结果已捕获）。 */
const DISPOSE_BUDGET_MS = 5_000;

/** dispose 安全网（teardown 失败/超时响亮忽略——结果已捕获，不被清理失败覆盖）。 */
async function safeDispose(activation: ActivationFace, log: (line: string) => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // dispose() 只调一次（disposeCalls 计数语义）；移入 try——宿主同步抛就地吞掉，
    // 不外逸漂移到调用方 catch 的 RESULT_REJECTED 结算（修复批 R5 Nit）。
    const disposing = activation.dispose();
    // 晚拒绝防未处理告警（预算分支已接管）；race 仍消费原 promise 的早拒绝。
    disposing.catch(() => { /* 预算分支已接管 */ });
    await Promise.race([
      disposing,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`dispose 超出预算（${DISPOSE_BUDGET_MS}ms）`)), DISPOSE_BUDGET_MS);
      }),
    ]);
  } catch (e: unknown) {
    log(`execmem 子会话 dispose 失败/超时（尽力而为）：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 任务单 label（首行化 + 60 字符帽；§5.2 label 短任务标签）。 */
function promptLabel(purpose: string): string {
  const flat = purpose.replace(/\s+/g, ' ').trim();
  return flat.length <= 60 ? flat : `${flat.slice(0, 59)}…`;
}