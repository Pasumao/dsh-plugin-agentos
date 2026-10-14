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
 *   §10.2 行结构        会话名│状态│父+N子│在途│排队│slot占用条│内存条│最近token
 *   §10.2 分级渲染 F5   identityClass='session'（头档）→ per-session 行 + 中断按钮；
 *                       'prefix'|'route' → per-class/per-route 行，中断按钮隐藏
 *                      （而非点了报错）；「结束子代理」不依赖网关身份，始终可用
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

/** 全量快照帧（seq 单调递增；客户端首连/重连收全量）。 */
export interface TaskSnapshot {
  seq: number;
  ts: number;
  full: true;
  rows: TaskRow[];
  reds: RedEntry[];
  /** 池级视图（顶部合计条）。 */
  totals: { inFlight: number; queued: number; slotUsed: number; slotCap: number };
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

/** §10.2 管理动作（route.ts POST /agentos/tasks/action {action, key}）。 */
export type TaskAction = 'interrupt' | 'pause-admission' | 'kill-subagent';

/** 动作请求体。 */
export interface TaskActionRequest {
  action: TaskAction;
  /** 行键（sess:<id>）。 */
  key: string;
  /** kill-subagent 可选指定子会话 id；缺省 = 该行全部子代理。 */
  childSessionId?: string;
}

/** 动作结果（统一 JSON；执行在壳层——本契约只定 wire）。 */
export interface TaskActionResult {
  ok: boolean;
  action: TaskAction;
  key: string;
  /** 失败原因（如 session-not-live / unsupported-identity-class）。 */
  reason?: string;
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
}

/** schedulerStats() 种子（网关 stats 的最小面）。 */
export interface SchedulerStatsSeed {
  upstreams: Record<string, { busy: number; sem: { current: number }; queues: { high: number; normal: number; batch: number } }>;
  identities?: Record<string, { inFlight: number; queued: number }>;
}

/** consoleJobs() 种子。 */
export interface TaskConsoleSeed {
  sessionId: string;
  status: 'queued' | 'running';
}

/** memStat() 种子。 */
export interface TaskMemSeed {
  sessions: Record<string, { bytes: number }>;
  poolLimitBytes: number;
}

/** recentTokens() 种子（identityKey → 最近 usage 合计）。 */
export interface TaskTokensSeed {
  /** 网关身份键（sess:<id> / pfx:<key>）。 */
  identityKey: string;
  tokens: number;
}
