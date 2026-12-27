/**
 * execmem/types.ts — 三级短会话与分层记忆子系统的结构化契约
 * （设计书 docs/session-memory-master-design.md §5/§6 → P1 最小纵向闭环）。
 *
 * 零依赖惯例（仓库纪律不变）：宿主服务面（subagents/agentPresets/storageDomain）
 * 全部按实核形状手写结构化最小面，不 import 任何 @deepseek-ai/* 实现包；
 * 形状漂移 → undefined/结构化拒绝，绝不炸宿主（§12.4 fail-open 同哲学）。
 *
 * 条款 ↔ 类型对照：
 *   §5.2 执行记录字段        ExecutionRecord（executionId/runId/level/... 至少含）
 *   §5.4 三级任务单          TaskTicket（五要素；渲染进子会话首条 prompt = 进入三级转录）
 *   §5.5 生命周期状态机      ExecStatus（queued→running→settling→终态；interrupted 对账态）
 *   §6.2 记忆胶囊（M0）      Capsule（父会话工具结果；失败/取消也留胶囊；单地址+硬上限）
 *   §6.3 记忆节点（M1）      MemoryNode（永久绑定 executionId；祖先链；证据坐标；integrity）
 *   §6.3 证据坐标            EvidenceRef（P1 = 会话级 sourceSessionId；消息级 seq 坐标 P2）
 *
 * @module execmem/types
 */

/** §5.5 生命周期状态（waiting_child = L2 等自己的 L3，P3 嵌套启用；P1 只走单级路径）。 */
export type ExecStatus =
  | 'queued'
  | 'running'
  | 'waiting_child'
  | 'settling'
  | 'succeeded'
  | 'failed'
  | 'partial'
  | 'cancelled'
  | 'interrupted';

/** 全状态枚举运行时表（领域 schema 校验消费；与 ExecStatus 联合手工同步）。 */
export const EXEC_STATUSES: readonly ExecStatus[] = [
  'queued', 'running', 'waiting_child', 'settling',
  'succeeded', 'failed', 'partial', 'cancelled', 'interrupted',
];

/** 终态集合（§5.5：只有结论、记忆节点和回投记录都准备好才进最终结算态）。 */
export const TERMINAL_STATUSES: readonly ExecStatus[] = ['succeeded', 'failed', 'partial', 'cancelled', 'interrupted'];

/** §5.3/§5.1 实现形态：L3-session = 零继承只读短会话（P1）；L2-fork = 宿主原生 fork
 *  上下文继承会话（P3；内置 fork 提供方代跑历史切分/预设组装，AgentOS 只管句柄与胶囊）。
 *  L3-flash 是后续优化不阻塞闭环。 */
export type ExecutionMode = 'L2-fork' | 'L3-session';

/** §5.2 taskKind：P1 只有普通委托；记忆核对/记忆综合随 P2 工具面扩展。 */
export type TaskKind = 'delegate';

/** §5.2 能力封套：本任务实际获得的工具和权限（不是父任务的权限副本）。 */
export interface ExecutionCapabilities {
  /** 注册表层白名单实际放行的工具名（= L3 只读封套；L2 继承父工具面时为空表）。 */
  readonly tools: readonly string[];
  /** P3：true = L2 原生 fork 继承父会话工具面（AgentOS 不收窄；宿主组装）。 */
  readonly inheritsParentTools?: boolean;
  /** 模型策略（缺省 = 继承父会话当前选择）。 */
  readonly model?: { readonly provider: string; readonly model: string };
}

/** §5.2 执行记录（执行编号与原生会话编号分离；重试换 runId 不换 executionId）。 */
export interface ExecutionRecord {
  /** 稳定任务编号（界面与记忆关联的主键）。 */
  readonly executionId: string;
  /** 当前运行编号（区分重试与恢复；P1 单次运行）。 */
  readonly runId: string;
  /** 一级主会话的原生会话编号（访问边界；不随嵌套改变，§3.3.1）。 */
  readonly rootSessionId: string;
  /**
   * 直接父任务编号。一级根任务（L1 派 L2/L3）：父亲是一级根会话（非执行单元）→ null；
   * P3 嵌套（L2 内派 L3）时指向 L2 的执行编号（§3.3.2 的「一级根任务可以为空」口径）。
   */
  readonly parentExecutionId: string | null;
  /** 层级（P3 起 2|3；层级固定三级——L2 不得再派 L2、L3 不得派生，§3.2/§10.1）。 */
  readonly level: 2 | 3;
  /** 对应 DSH 原生会话编号（spawn 子代理的 childId；启动失败前为 null）。 */
  readonly nativeSessionId: string | null;
  /** 当前 Agent 编号（spawn 进程内子代理与 Session 同编号；用于取消与状态核对）。 */
  readonly nativeAgentId: string | null;
  /** 父会话中触发本任务的工具调用编号（exec.callId；宿主缺省时 null）。 */
  readonly originToolCallId: string | null;
  readonly taskKind: TaskKind;
  readonly status: ExecStatus;
  readonly capabilities: ExecutionCapabilities;
  /** 一句话目的（任务单首行；面板/胶囊/审计的可读锚点）。 */
  readonly purpose: string;
  readonly createdAt: number;
  /** 结算时间（非终态为 null）。 */
  readonly settledAt: number | null;
  /** 结算后对应的记忆节点（M1）；未封存/写入失败为 null（§6.5）。 */
  readonly memoryId: string | null;
  readonly executionMode: ExecutionMode;
  /** 停止原因映射（completed/aborted/error/max-tokens/refusal + 本地 EXEC_TIMEOUT 等）。 */
  readonly stopReason: string | null;
  /** 面向模型/面板的一句话结局说明（失败原因、超时、取消来源等）。 */
  readonly outcomeNote: string | null;
  /** §6.5：记忆写入失败 → true（胶囊标注「未封存」，结算记录保留可重试）。 */
  readonly memoryUnsealed: boolean;
}

/** §6.3 原生证据坐标：P1 存会话级（sourceSessionId + 格式版本）；消息/事件 seq 级坐标随 P2。 */
export interface EvidenceRef {
  /** 证据种类：P1 只有原生会话转录（M3 原文的入口地址）。 */
  readonly kind: 'native-session';
  /** 证据所在原生会话编号（跨会话读取必须走独立坐标，§6.3）。 */
  readonly sourceSessionId: string;
  /** 捕获时会话格式版本（v4 = 4；读取端据此选解码路径）。 */
  readonly capturedFormatVersion: number | null;
  /** P2 起：有界上下文的关键事件 seq（P1 恒 null，不凭标题或下标认定原文）。 */
  readonly sourceEventSeq: number | null;
  /** 可读备注（哪段证据支持哪个结论）。 */
  readonly note?: string;
}

/** §6.3 完整性标记：P1 写入时恒 unverified（原文核对/删除检测随 P2 的 sessionQuery 接线）。 */
export interface MemoryIntegrity {
  /** ok=核对过原文；transcript-missing=原文已不可读（§6.9）；
   *  transcript-expired=超保留期（§6.9 P5，懒判落标记）；unverified=尚未核对。 */
  readonly state: 'ok' | 'transcript-missing' | 'transcript-expired' | 'unverified';
  readonly checkedAt: number | null;
}

/** §6.3 直接子记忆目录条目（P3 嵌套时 L2 登记其 L3 子节点；单级恒空）。 */
export interface MemoryChildEntry {
  readonly memoryId: string;
  readonly executionId: string;
  readonly status: ExecStatus;
  readonly purpose: string;
}

/** §6.3 记忆节点（M1 事件摘要：完整结论 + 关键证据列表 + 直接子任务目录）。 */
export interface MemoryNode {
  /** 稳定地址（不透明、不可猜测；对用户显示短编号，对工具传完整编号）。 */
  readonly memoryId: string;
  /** 摘要修订号（结算后默认不可原地改写；补充理解创建新修订，§6.5）。 */
  readonly revision: number;
  /** 访问边界（§3.3.1 一个根；跨根读取默认拒绝，§10.3）。 */
  readonly rootSessionId: string;
  /** 事情真正发生在哪个执行单元（永久绑定）。 */
  readonly originExecutionId: string;
  /** 上一层事件编号（单级 = null；P3 嵌套 = 父执行单元的记忆节点——子先结算时暂 null，
   *  父节点落定后回填链接（只补链接不改语义，§6.5 修订口径）；向上汇总不丢来源，§3.3.3）。 */
  readonly parentMemoryId: string | null;
  /** 从根到来源节点的完整执行路径（单级 = [originExecutionId]；L2 内 L3 = [L2exec, L3exec]，
   *  根会话不是执行单元不入链，§6.4 面包屑）。 */
  readonly ancestorExecutionIds: readonly string[];
  /** 人类可读完整结论（子会话最终输出全文；胶囊是它的有界截断）。 */
  readonly summary: string;
  /** 结局状态（与执行记录终态一致；失败/取消也留节点，§6.2）。 */
  readonly outcome: ExecStatus;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly childrenIndex: readonly MemoryChildEntry[];
  /** 本地精确搜索索引（P2 memory_search 消费；P1 只写入不读取）。 */
  readonly keywords: readonly string[];
  /** P3 嵌套：子任务的一句话目的（childOf.purpose 落点——父节点回填 childrenIndex
   *  与重启重建都消费；缺席 = 非嵌套子节点）。 */
  readonly originPurpose?: string;
  readonly createdAt: number;
  readonly settledAt: number | null;
  readonly integrity: MemoryIntegrity;
}

/** §5.4 三级任务单（五要素；本身进入三级转录 = 作为子会话首条 prompt 落盘）。 */
export interface TaskTicket {
  /** 要完成的单一件事（一句话目的）。 */
  readonly purpose: string;
  /** 任务正文：单一件事的完整描述。 */
  readonly task: string;
  /** 预期输出形式。 */
  readonly expectedOutput: string;
  /** 明确给出的资料（文件路径、记忆地址、文本片段、用户选择）。 */
  readonly givenFacts: readonly string[];
  /** 工作区（缺省继承父会话当前目录）。 */
  readonly workspace: string | null;
  /** 允许工具（= 注册表封套白名单，只读；inheritsParentTools=true 时仅作记录）。 */
  readonly allowedTools: readonly string[];
  /** P3：true = L2 上下文继承会话（工具面继承父会话，任务单渲染层级如实区分）。 */
  readonly inheritsParentTools: boolean;
  /** 最大步数提示（写进任务单约束子代理规模；宿主层强制随 P2 观察）。 */
  readonly maxSteps: number | null;
  /** 超时与模型策略（记录用；实际执行由 delegate 引擎消费）。 */
  readonly timeoutMs: number;
  /** 模型是否被委派方配置固定（false = 继承父会话选择；任务单如实渲染，修复批 A[11]）。 */
  readonly modelPinned: boolean;
  /** 必须返回的结论、证据地址和失败说明（固定契约段）。 */
  readonly requiredReturn: string;
}

/** §6.2 记忆胶囊（M0）：父会话工具结果里的有界摘要——只保留一个主地址。 */
export interface Capsule {
  /** 结局（中文短标签，胶囊首行）。 */
  readonly label: string;
  /** 一句话目的。 */
  readonly purpose: string;
  /** 来源层级（P3：2 = 二级上下文会话；3 = 三级短会话；渲染来源行如实区分）。 */
  readonly level: 2 | 3;
  /** 结论正文（capsuleMaxChars 硬上限截断；全文在 M1，§11）。 */
  readonly conclusion: string;
  /** 结论是否被截断（true = 超出部分进入 M1）。 */
  readonly truncated: boolean;
  /** 记忆地址（未封存 = null，胶囊文本如实标注）。 */
  readonly memoryId: string | null;
  /** 执行编号（来源可追溯，§3.3.3）。 */
  readonly executionId: string;
  /** 原生会话编号（「打开完整会话」兜底入口，P1 无浮窗）。 */
  readonly nativeSessionId: string | null;
  readonly status: ExecStatus;
  readonly durationMs: number;
  /** 记忆是否已封存（false = 写入失败，可重试结算，§6.5）。 */
  readonly sealed: boolean;
  /** 结局说明（失败原因/超时/取消来源）。 */
  readonly outcomeNote: string | null;
}

// ---------------------------------------------------------------------------
// 宿主服务结构化最小面（零依赖：按 rc.4 源码 + kb 实核形状声明，运行时鸭子探测）
// ---------------------------------------------------------------------------

/** 内容块最小面（子代理最终输出的文本抽取用）。 */
export interface ContentBlockFace {
  readonly type: string;
  readonly text?: string;
}

/** §6.3 SubagentResult 最小面（rc.4 已移除 structured/outputSchema——只读最终输出）。 */
export interface SubagentResultFace {
  readonly output: readonly ContentBlockFace[];
  readonly diagnostic?: string;
  readonly stopReason: string;
}

/** SubagentActivation 最小面（result 结算 + dispose 只释放本次执行）。 */
export interface ActivationFace {
  readonly childId: string;
  readonly name?: string;
  readonly result: Promise<SubagentResultFace>;
  dispose(): Promise<void>;
}

/** SubagentStartRequest 最小面（P1 字段集：spawn 零继承 + caller 投递 + 预设 + 模型覆盖）。 */
export interface StartActivationSpecFace {
  readonly provider: string;
  readonly label: string;
  readonly prompt: readonly ContentBlockFace[];
  /** 生成代理（exec.agent 原样透传；不透明句柄，不做结构假设）。 */
  readonly parent: unknown;
  readonly signal: AbortSignal;
  /** caller 投递 = 只回结果不向父代理注入消息（§5.6 句柄+等待语义的工具侧）。 */
  readonly delivery: 'caller';
  /** 独立预设 id（spawn 专属能力；L3 必传——省略 = 继承父方组装，违反零继承。
   *  P3：L2/fork 通道不传——fork 提供方 capabilities.agentPreset=false，预设组装归宿主
   *  manager composeFrom 继承父预设；形状层可选化如实反映两通道差异，L3 传值由
   *  delegate 条件展开保证 + discipline 机检锁字符串在册）。 */
  readonly agentPreset?: string;
  readonly agentOptions?: {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly maxTokens?: number;
  };
}

/** ctx.subagents 服务最小面（SubagentRuntime 消费子集）。 */
export interface SubagentRuntimeFace {
  startActivation(spec: StartActivationSpecFace): Promise<ActivationFace>;
  getProvider?(name: string): { readonly name: string; readonly inheritsParentContext: boolean } | undefined;
}

/** PresetDefinition 最小面（agent-preset-registry definition.ts 实核形状）。 */
export interface PresetDefinitionFace {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly order?: number;
  readonly plugins: readonly PresetPluginRowFace[];
}

/** 预设置行（EntryOptions 消费子集：name/config + 可选 id/disabled）。 */
export interface PresetPluginRowFace {
  readonly id?: string;
  readonly name: string;
  readonly config?: unknown;
  readonly disabled?: boolean;
}

/** ctx.agentPresets 服务最小面（AgentPresetRegistry 消费子集）。 */
export interface AgentPresetsFace {
  register(definition: PresetDefinitionFace): Promise<() => Promise<void>>;
}