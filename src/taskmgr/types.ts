/**
 * taskmgr/types.ts — P5 任务管理器 wire 契约（设计书 §10 + §29.4-18）。
 *
 * 本文件是**架构师冻结契约**：aggregate/delta/publisher/route/redlight 按此实现；
 * `lib/client.js` 客户端面板消费同一 wire（本文件即双方协议，字段改动 = 破坏性）。
 * （2026-10-13 勘误横幅：P5 批次 2026-10-11 丢失，自 v0.7.0 起按本契约重建。）
 *
 * 条款 ↔ 契约对照（DESIGN §10 / §29.4-18）：
 *   §10.1 数据源（六源聚合，事件驱动不轮询——轮询节奏由壳层 publisher 承担）
 *     会话列表/状态   ctx.sessionQuery.listSessions() + ctx.agents.list()/roots()
 *     子代理树        父子关系由壳层注入（agents ownership / session header 谱系）
 *     在途/排队/容量  网关 GET /scheduler/stats（upstreams.<id>.busy/sem/queues）
 *     console job     ConsoleHost.listJobs()
 *     内存用量        MemPool.stat()（pool.json 同源）
 *     限流红灯        scheduler admission 事件（backpressure/timeout）→ §29.4-18
 *   §10.2 行结构        会话卡片（可视化批 v0.12.0）：行1 态chip+标题(session/title
 *                       折叠)+阻塞徽章；行2 工作区徽章(header.cwd)+短会话id+子代理数；
 *                       行3 在途│排队│slot占用条│内存条│最近token；行4 动作按钮
 *   §10.2 状态细分      客户端 sessionState 五态：阻塞(红灯)>运行中(在途>0/running)>
 *                       就绪(排队>0)>挂起(live 空闲)>已结束(ghost)；默认只看活跃，
 *                       chips 单态过滤；prefix/route 档入底部折叠区不参与过滤
 *   §10.2 分级渲染 F5   identityClass='session'（头档）→ per-session 行 + 中断按钮；
 *                       'prefix'|'route' → per-class/per-route 行，中断按钮隐藏
 *                      （而非点了报错）；「结束子会话」不依赖网关身份，始终可用
 *   §10.2 管理动作      interrupt（→ §6 pendingSignal 语义）/ pause-admission
 *                       （nice+10）/ kill-subagent（借父句柄——壳层职责）
 *   §29.4-18 红灯       admission backpressure/timeout 且 sess: 身份 → 置红
 *                       10min TTL；恢复自然到期，不主动撤红（面板自解释）
 *   §10.2 刷新          快照 + 差量两帧型；无变化零流量；1s 心跳兜底（publisher）
 *
 * 零依赖纪律：仅 node: 内置类型；不 import 内核其他模块。
 */

/** 路由路径（route.ts 注册用；客户端面板 hard-code 同值）。 */
export const TASKS_PATH = '/agentos/tasks' as const;
/** SSE 差量流（持流 route；比 registerUpgrade 简单，KB 无先例约束——选实现简单的）。 */
export const TASKS_STREAM_PATH = '/agentos/tasks/stream' as const;
/** 管理动作 POST 端点。 */
export const TASKS_ACTION_PATH = '/agentos/tasks/action' as const;

/** §10.2 身份档（F5 分级渲染维度；与网关 identityOf 档位同词汇）。 */
export type TaskIdentityClass = 'session' | 'prefix' | 'route';

/** 行状态：running/idle 来自 agent.status；'ghost' = 会话存在但无活 agent。 */
export type TaskRowStatus = 'running' | 'idle' | 'ghost';

/** 单行（§10.2 行结构；wire 字段名全小写驼峰，客户端按此渲染）。 */
export interface TaskRow {
  /** 行键：session 档 = `sess:<sessionId>`；prefix 档 = `pfx:<classKey>`；
   *  route 档 = `route:<upstreamId>`。红灯与 action 请求都用行键。 */
  key: string;
  identityClass: TaskIdentityClass;
  /** session 档：会话 id；其他档 null。 */
  sessionId: string | null;
  /** 显示名（会话名 / class 键 / upstream id）。 */
  name: string;
  /** session 档：折叠出的会话标题（session/title 事件；无折叠 null）。
   *  人读主字段——客户端优先渲染 title，缺失回退 name（§10.2 v0.12.0 可视化批）。 */
  title: string | null;
  /** session 档：会话工作区（header.cwd，绝对路径；fork 继承；未知 null）。
   *  客户端取 basename 做工作区徽章、tooltip 显全路径。 */
  workspace: string | null;
  status: TaskRowStatus;
  /** 父会话 id（子代理行有值；顶级 null）。 */
  parentSessionId: string | null;
  /** 直接子代理数（「父+N子」列）。 */
  children: number;
  /** 在途请求数（该行聚合口径）。 */
  inFlight: number;
  /** 排队数（该行聚合口径）。 */
  queued: number;
  /** slot 占用条（used/cap = busy/sem.current，多 upstream 取合计）。 */
  slot: { used: number; cap: number };
  /** 内存条（字节；session 档取该会话 mem 用量，其他档 0）。 */
  mem: { bytes: number; limitBytes: number };
  /** 最近 token（该行最近一次 usage 的 output+input 合计；无数据 null）。 */
  lastTokens: number | null;
  /** 累计 token（该身份台账 input+output 运行时合计；v0.13.0 additive——客户端
   *  按帧差分得 tok/s，宿主不做速率统计；无数据/网关旧形状 null）。 */
  tokensTotal: number | null;
  /** v0.16.0 additive：累计**生成** token（该身份台账 output 列运行时合计；精确
   *  台账行才携带——归因估读行只有 input+output 合计无法拆分，缺席 = 客户端
   *  回退 tokensTotal 差分）。tok/s headline 口径修正的数据源（1657→167 实证批）。 */
  tokensOutputTotal?: number | null;
  /** v0.14.2 additive：inFlight 来自启发式归因（剩余 slot busy 分给运行会话）——
   *  客户端标「≈」估读。缺席 = 精确值。仅 session 档行会出现。 */
  inFlightEst?: true;
  /** v0.14.2 additive：tokensTotal 来自启发式归因（非网关精确台账）——客户端标
   *  「≈」估读。缺席 = 精确值。仅 session 档行会出现。 */
  tokensEst?: true;
  /** v0.14.2 additive：归因时本帧多个运行会话均摊（tok/s 为共享份额下界）——
   *  客户端标「共享」。缺席 = 单会话归因或精确值。 */
  tokensShared?: true;
  /** 子代理是否 live（幽灵=已结束未归档）。 */
  live: boolean;
}

/** §29.4-18 红灯条目（置红 10min TTL；到期由聚合侧自然淘汰）。 */
export interface RedEntry {
  /** 行键（sess: 身份才有红灯——§29.4-18 判据）。 */
  key: string;
  reason: 'backpressure' | 'queue-timeout';
  /** 置红时刻（注入时钟口径）。 */
  t: number;
  /** TTL 到期时刻（t + 10min）。 */
  until: number;
  /** 采样文案（如「429 BACKPRESSURE ×3」），面板 tooltip。 */
  detail?: string;
}

/** totals 内单 upstream 容量视图（v0.13.0 additive；通道矩阵按 upstream 分组用）。 */
export interface UpstreamTotalsView {
  id: string;
  busy: number;
  /** AIMD 当前并发（动态核心数）。 */
  sem: number;
  queues: { high: number; normal: number; batch: number };
}

/** 全量快照帧（seq 单调递增；客户端首连/重连收全量）。 */
export interface TaskSnapshot {
  seq: number;
  ts: number;
  full: true;
  rows: TaskRow[];
  reds: RedEntry[];
  /** 池级视图（顶部合计条）。 */
  totals: {
    inFlight: number;
    queued: number;
    slotUsed: number;
    slotCap: number;
    /** 三队列深度合计（v0.13.0 additive；概览页队列卡）。 */
    queues: { high: number; normal: number; batch: number };
    /** per-upstream 容量视图（v0.13.0 additive；stats 缺席 = 空数组）。 */
    upstreams: UpstreamTotalsView[];
    /** v0.16.0 additive：三队列深度合计的**区间峰值**（宿主秒桶环形近 ≤3s max，
     *  Σ per-upstream；消 1Hz 点采样混叠——真峰 9 实证批）。无数据缺席。 */
    queuesPeak?: number;
    /** v0.16.0 additive：「在途＋等待」合计的区间峰值（同上口径）；客户端
     *  队列卡头「在途 X ＋ 等待 Y（峰值 Z）」的 Z。无数据缺席。 */
    pressurePeak?: number;
    /** v0.16.0 additive：全池累计**生成** token（Σ per-upstream usage.outputTokens；
     *  客户端池级窗口差分 = 真实平均生成速率兜底副线）。无 usage 数据缺席。 */
    outputTokensTotal?: number;
    /** v0.16.0 additive：全池累计 prompt 输入 token（Σ usage.inputTokens；输入副线）。 */
    inputTokensTotal?: number;
    /** v0.16.0 additive：瞬时生成速率估计的 per-slot 值（per-upstream 生成速率
     *  EMA 的 busy 加权平均，tok/s per slot）；客户端 × slotUsed = 瞬时估计，
     *  EMA 失效（无完成样本/超新鲜度）退回 outputTokensTotal 窗口差分。 */
    estOutputTokPerSecPerSlot?: number;
    /** v0.16.0 additive：估计新鲜度（最新喂样时刻 ms；>120s 旧值客户端不用）。 */
    estOutputTokSampledAt?: number;
  };
}

/** 差量帧（§10.2 无变化零流量——无行变化时 publisher 不发帧）。 */
export interface TaskDelta {
  seq: number;
  ts: number;
  full: false;
  upsert: TaskRow[];
  remove: string[];
  reds: RedEntry[];
  redsClear: string[];
  totals: TaskSnapshot['totals'];
}

/** wire 帧 = 快照 | 差量（SSE data: 一帧一 JSON；心跳注释帧 :ping）。 */
export type TaskWireFrame = TaskSnapshot | TaskDelta;

/**
 * §10.2 管理动作（route.ts POST /agentos/tasks/action {action, key}）。
 * v0.12.0 起扩入控制面四动作（additive，旧客户端不受影响）：
 *   gateway-on / gateway-off —— 网关管理员开关（key 恒 'gateway'）；
 *   module-on / module-off   —— 子模块开关（key = 模块名，见壳层 modules 开关板）。
 * v0.14.0 扩入运行时调参动作：
 *   admin-set                —— 热切键写值（key = 白名单键名，value = 新值；白名单
 *                               由壳层执行体持有：rpm / queueDeadlineMode /
 *                               reserveSlotForHigh / queueFullRatio /
 *                               budget.dayLimitTokens / budget.taskLimitTokens）。
 */
export type TaskAction =
  | 'interrupt'
  | 'pause-admission'
  | 'kill-subagent'
  | 'gateway-on'
  | 'gateway-off'
  | 'module-on'
  | 'module-off'
  | 'admin-set'
  | 'upstream-set'
  | 'mix-import'
  | 'mix-upstream-set';

/** 动作请求体。 */
export interface TaskActionRequest {
  action: TaskAction;
  /** 行键（sess:<id>）；控制面四动作 = 'gateway' 或模块名；admin-set = 白名单键名。 */
  key: string;
  /** kill-subagent 可选指定子会话 id；缺省 = 该行全部子代理。 */
  childSessionId?: string;
  /** admin-set 的新值（JSON 任意；合法性与否由壳层执行体按键校验）。 */
  value?: unknown;
}

/** 动作结果（统一 JSON；执行在壳层——本契约只定 wire）。 */
export interface TaskActionResult {
  ok: boolean;
  action: TaskAction;
  key: string;
  /** 失败原因（如 session-not-live / unsupported-identity-class）。 */
  reason?: string;
  /**
   * 成功但需面板注意的警告（AG-6：mix-import 后模型目录均空 = auto 将无法选模
   * ——此前导入静默 ok，sources.models:0 是唯一征兆）。
   */
  warning?: string;
}

/**
 * 六源聚合的注入面（aggregate.ts 消费；壳层从 dsh ctx / 网关 stats 组装，
 * 单测以 stub 注入——§10.1 全部复用既有能力，本层零 dsh 依赖）。
 */
export interface TaskSources {
  /** 会话行（id/名/父/子数/live——壳层 join sessionQuery + agents）。 */
  sessions(): Promise<TaskSessionSeed[]>;
  /** 网关调度快照（null = 网关未起，slot/在途/排队按 0 处理，不报错）。 */
  schedulerStats(): Promise<SchedulerStatsSeed | null>;
  /** console 在途 job（归属会话聚合「在途」列的 console 侧）。 */
  consoleJobs(): TaskConsoleSeed[];
  /** mem 用量（会话级；无池 null）。 */
  memStat(): TaskMemSeed | null;
  /** 身份台账可选源（最近 token；无则 lastTokens=null）。 */
  recentTokens(): TaskTokensSeed[];
  /** v0.14.2 additive：会话级归因 token 源（identity 键空间与会话不相交时的插件层
   *  启发式分摊——见 attribute.ts；缺省无此源 = 会话 tokensTotal 恒 null）。 */
  attributedTokens?(): AttributedTokensSeed | null;
}

/** attributedTokens() 种子（v0.14.2 additive）。 */
export interface AttributedTokensSeed {
  /** 会话 id → 归因累计 token。 */
  cumulative: Record<string, number>;
  /** 多源共享分摊到的会话 id 集（面板标「共享」）。 */
  sharedSessionIds?: ReadonlySet<string>;
}

/** sessions() 种子行。 */
export interface TaskSessionSeed {
  sessionId: string;
  name: string;
  status: TaskRowStatus;
  parentSessionId: string | null;
  children: number;
  /** 最近 token（壳层从身份台账/usage 侧取；无 null）。 */
  lastTokens?: number | null;
  /** 会话标题（session/title 折叠；壳层缓存批量取；无/未取 null——additive）。 */
  title?: string | null;
  /** 工作区绝对路径（header.cwd；未知 null——additive）。 */
  workspace?: string | null;
}

/** schedulerStats() 种子（网关 stats 的最小面）。
 *  v0.13.0 起 identities 由壳层归一化（normalizeSchedulerStats：台账 top[] →
 *  Record；旧行为直接透传 /scheduler/stats 原始形状是**接线 bug**——台账快照
 *  是 {modes,top,tracked} 不是 Record，per-row 在途/排队恒 0）。 */
export interface SchedulerStatsSeed {
  upstreams: Record<string, {
    busy: number;
    sem: { current: number };
    queues: { high: number; normal: number; batch: number };
    /** v0.16.0 additive：三队列深度合计的区间峰值（秒桶环形近 ≤3s max，消 1Hz 混叠）。 */
    queuesPeak?: number;
    /** v0.16.0 additive：「在途＋等待」的区间峰值（同上口径）。 */
    pressurePeak?: number;
    /** v0.16.0 additive：per-upstream usage 累计两列（Σ 进 totals 池级拆分；旧网关缺席）。 */
    usage?: { inputTokens: number; outputTokens: number };
    /** v0.16.0 additive：per-upstream 生成速率 EMA（tok/s per slot；无完成样本缺席）。 */
    estOutputTokPerSecPerSlot?: number;
    /** v0.16.0 additive：最新喂样时刻 ms（聚合层取 max 作 totals 新鲜度）。 */
    estOutputTokSampledAt?: number;
  }>;
  identities?: Record<string, { inFlight: number; queued: number }>;
  /** 身份累计 token（identityKey → input+output 运行时合计；v0.13.0 additive，
   *  聚合层映射进行 tokensTotal；缺省无该段 = 无 token 数据）。 */
  identityTokens?: Record<string, number>;
  /** v0.16.0 additive：身份累计**生成** token（identityKey → output 列运行时合计；
   *  聚合层映射进行 tokensOutputTotal；缺省 = 旧网关/无 output 数据）。 */
  identityTokensOut?: Record<string, number>;
}

/** consoleJobs() 种子。 */
export interface TaskConsoleSeed {
  sessionId: string;
  status: 'queued' | 'running';
}

/** memStat() 种子。 */
export interface TaskMemSeed {
  /** P3-18：值含会话所属池自身的 limitBytes（行级分母）；缺席回退全局 Σ。 */
  sessions: Record<string, { bytes: number; limitBytes?: number }>;
  /** 全局 Σ各池 limit（兼容兜底分母；行级分母优先用 sessions[].limitBytes）。 */
  poolLimitBytes: number;
}

/** recentTokens() 种子（identityKey → 最近 usage 合计）。 */
export interface TaskTokensSeed {
  /** 网关身份键（sess:<id> / pfx:<key>）。 */
  identityKey: string;
  tokens: number;
}
