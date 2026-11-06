/**
 * types.ts — dsh-plugin-agentos 全模块共享类型契约（唯一基准）。
 *
 * 本文件是三个实现模块（routes/errors/retry · scheduler/proxy/stats ·
 * gateway/shell）之间的接口契约。任何跨模块签名改动必须先改这里。
 * 语义以本仓库 DESIGN.md（v2.3）为准；
 * 已退役的 legacy 实现（行为参照）发行史见 docs/CHANGELOG-legacy.md。
 *
 * 跨模块类型以 type-only import 引用（编译期 only，零运行时依赖）：
 * CanonicalUsage/UsageVendor（B4 适配层）、GatewayEvents（进程内事件流）、
 * CacheSnapshot/CacheUpstreamView（C10）、IdentitiesSnapshot（B3）。
 */
import type { CanonicalUsage, UsageVendor } from './gateway/usage-adapter.js';
import type { GatewayEvents } from './gateway/events.js';
import type { CacheSnapshot, CacheUpstreamView } from './gateway/cache-telemetry.js';
import type { IdentitiesSnapshot } from './gateway/identity-ledger.js';

// ---------- 配置（设计书 §14 全表） ----------

/** C10 缓存遥测 per-upstream 累计（§5.1 usage.upstreams.<id>，usage 事件驱动）。 */
export interface UpstreamUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  requests: number;
  usageAbsent: number;
}

/** §5.1 usage.recent 逐请求条目（≤32，新→旧）。 */
export interface UsageRecentEntry {
  t: number;
  id: string;
  upstream: string;
  identityKey: string;
  identityMode: string;
  vendor: string;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  usagePresent: boolean;
}

export interface GatewayConfig {
  port: number;
  /** upstream alias → 配置；路径寻址按 /<alias>/... 解析（§5.1） */
  upstreams: Record<string, UpstreamConfig>;
  /** P2.5 池表（§14 pools；空对象 = 行为与无池一致） */
  pools: Record<string, PoolConfig>;
  /** §14 routing：池路由全局参数（workStealMaxShare 喂 PoolManager 借用上限，§5.8.2） */
  routing: { escalateAfterRetries: number; workStealMaxShare: number };
  /** §5.6 令牌桶：per-upstream RPM（§14 默认 240）；null = 桶停用 */
  rpm: number | null;
  /** §5.6 burst；null = 派生默认 gateway.concurrency */
  rpmBurst: number | null;
  /** §5.7 熔断器参数 */
  circuit: { windowMs: number; failRatio: number; openMs: number };
  /** §5.5 AIMD 三通道参数（latencyTargetMs null = 延迟通道停用；350 = M9 定版） */
  aimd: { successStreak: number; latencyTargetMs: number | null; settlementMs: number };
  gateway: {
    /** shadow = sem/queue 全部无穷大，纯代理 + 全遥测（A2） */
    mode: 'shadow' | 'enforce';
    /** 并发信号量（每 upstream，enforce 态生效） */
    concurrency: number;
    /** 自适应 deadline 基项 ms（§5.2：到达→放行的排队等待估计基项；§19 重入不重置）。
     *  高-2 批定版：本键只承载估计基项，不再承载网关侧先杀 race（准入超时裁决
     *  交还调度核 watchdog，见 gateway.ts 排队准入注释）。 */
    admissionTimeoutMs: number;
    /** T1 准入硬顶 ms（到达→放行的总排队等待硬顶，从到达起算；调度核 watchdog 触顶
     *  出 503 ADMISSION_TIMEOUT + Retry-After，§5.2/§5.12）。由旧一键双义的
     *  gateway.deadlineMs 拆分而来（旧键兼容映射两键并响亮告警，见 normalizeConfig）。 */
    queueHardCapMs: number;
    /** T2 在途看门狗 ms（转发期硬顶；触顶 504 WATCHDOG，§5.12）。deadlineMs 拆分后的 T2 键。 */
    watchdogMs: number;
    drainMs: number;
    /** deadline 对照开关（§30-P2 丢失件恢复，v0.8.0）：fixed = P1 固定 +1000ms 豁免；
     *  adaptive = E[service] 在途剩余精细豁免（E4 对照口径；缺省 fixed 保持现状） */
    queueDeadlineMode: 'fixed' | 'adaptive';
    /**
     * AOSched-3（v0.15.0）调度策略档：'guardian'（缺省）= v2 守门人零变化；
     * 'filler' = 填泵人（AIMD 不乘减 + 初始填满 maxC + WFQ/vruntime 选源 +
     * EMA 观测分类）。见 SCHEDULER-V3-DESIGN.md（2026-10-30 压测诊断驱动）。
     */
    policy: 'guardian' | 'filler';
    /** §18 starve 强推高优先预留位（§30-P2 丢失件恢复，v0.8.0；默认 false 行为中性） */
    reserveSlotForHigh: boolean;
    /** §19/§5.12 park 水位门（v0.9.0 三态协调）：重入队后水位 (queueLen+1)/queueMax
     *  ≥ 此比值 → 429 不再吸收/park 而透传。0<r≤1，非法回缺省（normalize 层宽松）。 */
    queueFullRatio: number;
    /**
     * §19/§5.12（v0.9.0）：每 upstream 排队上限（结构性防死锁，§7-2；与 BACKPRESSURE
     * 及 park 水位判定的 queueMax 同源同值）。缺省 64（v0.9.0 前硬编码值，行为不变）；
     * smoke/测试经 gateway.queueMax 收紧以构造「重入队即满水位」。
     */
    queueMax: number;
    /**
     * §5.5 AIMD 并发下界（v0.11 中批⑧：原硬编码 1）。int ≥1；缺省 1 行为零变化。
     * normalizeConfig 机检：minConcurrency > maxConcurrency 拒启（同 deadlineMs 族）。
     */
    minConcurrency: number;
    /**
     * §5.5 AIMD 并发上界（v0.11 中批⑧：原硬编码 max(2, 2×concurrency)）。int ≥1；
     * 配置缺席/非法时由 normalizeConfig 物化为派生值（行为零变化）。
     */
    maxConcurrency: number;
    /**
     * §15-7 响应字节上限（高-1 专项批）：单次上游响应累计字节数（SSE 按流累计）
     * 超过即中止转发并产出 KILLED_OVERSIZE。缺省 52428800（50MB，§15-7 口径）；
     * 非法值响亮忽略回缺省（normalize 层宽解析，不拒启）。
     */
    maxResponseBytes: number;
  };
  retry: {
    gate1MaxAttempts: number;
    /** 总尝试 ≤6 是不变量，normalizeConfig 必须机检（§5.12） */
    maxTotalAttempts: number;
    absorb429Max: number;
  };
  /** C10 缓存遥测时序参数（telemetry-notes §5.4） */
  cacheTelemetry: { bucketMs: number; bucketCount: number; dropRatio: number; minSamples: number };
  /** §29.4-14 请求指纹去重窗口（首版仅非流式；只合并在途不缓存结果） */
  dedup: { enabled: boolean; windowMs: number };
  /** §29.4-13 容量探测（默认 off——boot 期外部副作用交运维显式开启） */
  capacityProbe: {
    enabled: boolean;
    requests: number;
    timeoutMs: number;
    intervalMs: number;
    model?: string;
    chatPath?: string;
  };
  adminToken?: string;
  logDir?: string;
  /** §14.1 mem：内存池配额（P6；壳层按会话 cwd 惰性建池时映射为 MemPoolOptions）。 */
  mem: { poolLimitMB: number; sessionWorkingSetMB: number; scratchTTLh: number };
  /** §14.1 console：托管池参数（P4；映射为 ConsoleHostOptions，F11/F12 同源）。 */
  console: { maxJobs: number; resultRetentionH: number; archiveBlockMaxMs: number };
  /**
   * §5.11（v0.11.1 低⑰）：usageInjection 配置口。'auto' = 对 stream:true 请求做
   * 白名单注入（injectUsage 三守卫：对象体/stream===true/stream_options 缺失才补
   * include_usage，messages 永不动）；'off'（缺省）= 零变化（不注入）。
   * 非法值响亮忽略回 'off'（warnConfig 通道，不拒启）。
   */
  usageInjection: 'auto' | 'off';
  /**
   * §5.3（v0.11.1 低⑱）：identity.mode 身份档选择口。'auto'（缺省）= 现四档
   * +会话盐自动择优（explicit → header → prefix → route，零变化）；'explicit'/'header'/
   * 'prefix' = 只取对应单档，该档缺席时退化 route 档（rt:<remoteAddress>）。
   * 非法值响亮忽略回 'auto'（warnConfig 通道，不拒启）。
   */
  identity: { mode: 'auto' | 'explicit' | 'header' | 'prefix' };
  /**
   * §13（v0.20.1 DOC-2）：审计日志轮转配置面。maxFileBytes = 单文件字节上限，
   * 超限单代轮转（rename 为 .1，机制 0.14.4 已在 AuditLog 落地——本键把网关侧
   * 构造的 opts 接上）。缺省 undefined = AuditLog 内建 16MiB；数字 = 自定上限
   * （≥1 整数，非法值响亮忽略回内建缺省）；null = 关闭轮转（单文件无限增长，
   * 运维显式接管裁剪时用）。作用于网关 scheduler.ndjson 与壳层 agentos-shell.ndjson。
   */
  audit: { maxFileBytes?: number | null };
}

/** §14 pools.<id>：池别名 → 池配置（members 必须都在 upstreams 注册，校验失败拒启）。 */
export interface PoolConfig {
  members: string[];
  /** 'big'|'little'|null（同构池缺省 null，§5.8.2） */
  class?: 'big' | 'little' | null;
  /** 绑定表持久化文件名（相对 logDir；缺省首池 pool.json、多池 pool.<id>.json；null = 不持久化） */
  persistPath?: string | null;
  affinity?: 'session-chain' | 'prefix-hash';
  prefixBytes?: number;
  /** θ（默认 0.8） */
  loadMargin?: number;
  /** 有界负载阈值（默认 1.25） */
  boundedLoad?: number;
}

/** §14.1 upstreams[].retry：per-upstream Gate1 覆盖（§5.13；解析见 upstream-policy.ts）。 */
export interface UpstreamRetryOverride {
  /** 覆盖全局尝试数（口径与 gate1DecideEx 一致：本实现内 = 总尝试数，设计书 §14.1 措辞为重试次数——偏差在 E11 校准时统一）。 */
  maxRetries?: number;
  /** 覆盖全局可重试码集（400..599 整数；空数组 = 全部不可重试，合法）。 */
  retryableCodes?: number[];
}

export interface UpstreamConfig {
  baseUrl: string;
  /**
   * key 二选一：`apiKey` 内联明文（本地测试便捷形态，配置文件直读零环境依赖）
   * 或 `apiKeyEnv` 环境变量名（§14.2 密文纪律首选）。两者都缺 → 该 upstream
   * 拒绝启用（§14.2：调度端点 503 UPSTREAM_FAILED 响亮失败，不炸宿主）。
   */
  apiKey?: string;
  /** env 变量名；与 apiKey 至少配一个，均缺失时该 upstream 拒绝启用（§14.2） */
  apiKeyEnv: string;
  /**
   * §29.4-15 多 key 故障轮转：env 变量名数组（归一口径 keys = apiKeyEnvs ?? [apiKeyEnv]，
   * 内联 apiKey 在场时单 key 优先）。只做故障轮转不做负载轮转（§29.4-15）；全部
   * env 均缺值时回退单 key 判定（全缺 → 拒绝启用）。实现：src/keys.ts KeyPool。
   */
  apiKeyEnvs?: string[];
  /** §14.1 per-upstream Gate1 覆盖（缺省键回退全局 retry；域机检 §5.12）。 */
  retry?: UpstreamRetryOverride;
  /** §14 per-upstream RPM 覆盖；null = 该 upstream 桶停用（缺省 undefined = 回退全局）。 */
  rpm?: number | null;
  /** §14 per-upstream burst 覆盖；null = 派生该 upstream 并发。 */
  rpmBurst?: number | null;
  defaultPriority?: Priority;
  /** big.LITTLE 分档（§5.8：'big'|'little'；缺省未分档） */
  class?: 'big' | 'little';
  /**
   * 可选路径重写（OpenAI 兼容上游版本前缀不同时用，如 GLM）：
   * rest 前缀 from → to（仅替换一次前缀，其余部分原样透传）。
   * 例：GLM `https://open.bigmodel.cn` + rewrite { from:'/v1', to:'/api/paas/v4' }
   * ⇒ /v1/chat/completions → /api/paas/v4/chat/completions。
   */
  rewrite?: { from: string; to: string };
  /**
   * §14.1（v0.11 中批④）：per-upstream 初始并发（AIMD 起点，缺省 undefined =
   * 回退 gateway.concurrency）。int ≥1 且落在 [gateway.minConcurrency,
   * gateway.maxConcurrency] 界内才收；越界/形状非法 = 响亮忽略不收（同
   * per-upstream retry/rpm 覆盖先例，绝不拒启）。
   */
  baseConcurrency?: number;
  /**
   * §6.3（v0.11 中批④）：per-upstream killAfterMs watchdog 硬顶（缺省 undefined
   * = 回退 gateway.watchdogMs（高-2 批由 deadlineMs 拆分更名）。int > 0 且 ≥
   * gateway.admissionTimeoutMs 才收
   * （低于准入预算的 watchdog 无意义——响亮忽略不收，绝不拒启）。
   */
  killAfterMs?: number;
  /**
   * §13.2（v0.11 中批④）：per-upstream 优雅停机排水预算（缺省 undefined = 回退
   * gateway.drainMs）。网关停机窗口取 max(全局, 各 upstream 配置)——网关只有全局
   * inFlight 计数，per-upstream 值的语义是「该 upstream 的排水预算」下界。int > 0。
   */
  drainMs?: number;
}

export type Priority = 'high' | 'normal' | 'batch';

// ---------- 错误契约（§5.12 / B5） ----------

export type ErrorCode =
  | 'QUEUE_TIMEOUT'
  | 'ADMISSION_TIMEOUT'
  | 'BACKPRESSURE'
  | 'DRAIN'
  | 'UPSTREAM_FAILED'
  | 'GATE1_EXHAUSTED'
  | 'PRIMITIVE_BROKEN'
  | 'WATCHDOG'
  | 'BUDGET_BLOCKED'
  // §15-7 响应字节超限（高-1 专项批）：资源保护击杀，非中断——同请求重试必然
  // 再次超限（计费已发生），retryable=false；缓冲路径 502 错误帧，SSE 路径为
  // 已透出部分 + 流内中止帧（proxy.ts / DESIGN §5.2 注记）。
  | 'KILLED_OVERSIZE'
  // v0.12.0 管理员开关：网关被面板/admin 关闭时拒收新调度（可逆——重新开启即
  // 恢复；与 DRAIN 的区别 = 不停机不关端口，属运行态而非停机态）。
  | 'GATEWAY_DISABLED';

/** 机器可读码头：响应头 X-AgentOS-Error + 结构化 body */
export interface ErrorFrame {
  status: number;
  code: ErrorCode;
  detail: string;
  retryAfterMs?: number;
  fingerprint?: string;
}

/** GatewayError 类本体由 errors.ts 实现，实现必须 implements ErrorFrame 并 extends Error。 */
export interface IGatewayError extends Error, ErrorFrame {}

// ---------- routes（§5.1 / B6） ----------

export interface ParsedPath {
  kind: 'upstream' | 'passthrough';
  alias?: string;
  rest: string;
}

/** alias 注册表 + 路径寻址（实现见 routes.ts） */
export declare class UpstreamRegistry {
  constructor(upstreams: Record<string, UpstreamConfig>);
  resolve(alias: string): UpstreamConfig | undefined;
  parsePath(pathname: string): ParsedPath;
  enabled(alias: string): boolean;
}

// ---------- retry（§5.13 Gate1/Gate2 / B7） ----------

export interface Gate1Decision {
  action: 'retry' | 'terminal';
  delayMs: number;
  reason: string;
}

export declare function gate1Decide(status: number, attempt: number, maxAttempts: number): Gate1Decision;
/** Gate2：终态帧加工（响应体/码头改写） */
export declare function gate2TerminalFrame(status: number, body: unknown): { status: number; body: unknown };

// ---------- proxy（§5.13 / §6 / §5.11） ----------

export interface ForwardOnceArgs {
  upstream: UpstreamConfig;
  apiKey: string;
  method: string;
  targetUrl: string;
  headers: Record<string, string>;
  body: Buffer | null;
  deadlineMs: number;
  signal?: AbortSignal;
  /**
   * §15-7 响应字节上限（高-1 专项批）：响应累计字节（SSE 按流累计）超过即中止
   * 转发（上游 destroy）并产出 KILLED_OVERSIZE。缺省/非法 = 不限（fail-open
   * 直通等旧调用点不传此键，行为零变化）。
   */
  maxResponseBytes?: number;
  /**
   * §5.2 流式透传 seam（高-1 专项批）：SSE 真 pipe——仅当上游响应为
   * text/event-stream 且 2xx 时逐块回调（首块随上游首字节透出）；info 携带响应
   * 头定版（已剥 hop-by-hop/content-length），回调方须在首块前写头。缺省 = 纯
   * 缓冲（旧行为）；非 SSE / 非 2xx 恒不回调（Gate1 重试语义不变）。
   */
  onChunk?: (chunk: Buffer, info: { status: number; headers: Record<string, string> }) => void;
}

export interface ForwardResult {
  status: number;
  headers: Record<string, string>;
  /** 非流式：完整 body；流式交给 tap 管道 */
  body: Buffer;
}

export declare function forwardOnce(args: ForwardOnceArgs): Promise<ForwardResult>;
/** Gate1 重试循环：slot 内自旋，不重新入队（v1.3-R1） */
export declare function forwardWithRetry(args: ForwardOnceArgs, maxAttempts: number): Promise<ForwardResult>;

// ---------- scheduler（§5.2 / §5.3 / §5.5） ----------

export interface SchedulableRequest {
  identity: string;
  priority: Priority;
  /**
   * AOSched-3（v0.15.0）：优先级是否显式声明（请求头 x-agentos-priority 或
   * upstream defaultPriority）。false 时 filler 档可按该身份的 EMA(serviceMs)
   * 观测自动浮沉分类（<3s → high，>20s → batch，带间滞回）。缺省 undefined
   * 视同 true（不观测重分类，v2 行为零变化）。
   */
  priorityExplicit?: boolean;
  enqueueTs: number;
  /** 请求 id（usage/admission 事件关联键；缺省事件载荷 id 为空串）。 */
  id?: string;
  /**
   * §19/§5.12 park 冷却门（v0.9.0 三态协调）：不早于此时刻放行（pump 跳过、
   * 不占资源、不队首悬挂其它身份）。缺省 undefined = 无冷却门（既有行为）。
   */
  notBefore?: number;
}

/**
 * §19/§5.12 Retry-After 三态协调决策（v0.9.0，scheduler.absorb429 返回值；
 * 语义拍板见 docs/p2b-notes.md §3 与 docs/rt3-notes.md）：
 *   absorb       = 吸收预算内（attemptsUsed < absorbMax）→ 网关立即重排队重试；
 *   park         = 预算耗尽且重入队后水位 (queueLen+1)/queueMax < queueFullRatio
 *                  → 挂 notBefore 冷却门排队消化（parkMs = clamp(上游头, 500ms, 30s)，
 *                  无头取 500ms 地板）；
 *   passthrough  = 预算耗尽且水位 ≥ queueFullRatio → 透传 429（surfaced Retry-After
 *                  = max(上游头, 熔断开闸剩余冷却)，两者皆缺为 null = 不带头）。
 * 三态都跑 aimd.report429 归因（处置与归因正交）；domain = classify429 归因域。
 */
export interface Absorb429Decision {
  action: 'absorb' | 'park' | 'passthrough';
  /** park 档的冷却时长 ms（clamp [500,30000] 后值）；非 park 档恒 null。 */
  parkMs: number | null;
  /** 建议对客户端/事件 surface 的 Retry-After ms；absorb 恒 null、park = parkMs、
   *  passthrough = max(上游头, 熔断剩余冷却)（两者皆缺 → null）。 */
  surfacedRetryAfterMs: number | null;
  /** classify429 归因域（'rate'|'concurrency'）；归因前异常时缺省。 */
  domain?: string;
}

/** release 携带的请求级遥测 meta（usage/left 事件数据源，telemetry-notes §2.2）。 */
export interface ReleaseMeta {
  id?: string;
  identity?: string;
  stream?: boolean;
  /** canonical 归一 usage（tap/非流式旁路产物）。 */
  usage?: CanonicalUsage | null;
  usagePresent?: boolean;
  vendor?: UsageVendor;
  ttftMs?: number | null;
  simCache?: 'HIT' | 'MISS' | null;
}

export interface SchedulerStats {
  upstreams: Record<string, {
    busy: number;
    sem: number;
    queues: Record<Priority, number>;
    /** v0.9.0 起补 §19 三态 429 计数（absorbed429 既有计数的快照化 + parked/passthrough 新增）。 */
    stats: { admitted: number; completed: number; rejected: number; absorbed429: number; parked429: number; passthrough429: number };
    /** §5.7 熔断器快照（P2 起挂载） */
    circuit?: { state: 'closed' | 'open' | 'half-open'; samples: number; failures: number; totalOpens: number };
    /** §5.6 令牌桶快照（rpm 未配置时缺省） */
    bucket?: { rate: number; burst: number; tokens: number; starved: boolean };
    /** §5.5 AIMD 视图（P2 起挂载） */
    aimd?: { current: number; min: number; max: number; streak: number; medianMs: number | null; attributions: number };
    /** §5.1 per-upstream usage 累计（本网关记账，usage 事件驱动） */
    usage?: UpstreamUsageTotals;
    /** C10 per-upstream 命中率视图（cacheTelemetry 注入后挂载） */
    cache?: CacheUpstreamView;
    /**
     * v0.16.0 Bug A：秒桶环形（3×1s）区间峰值——自当前秒起至多回看 3s 内
     * 「三队列深度合计」的最大值。点采样（queues）对 1-3s 排队尖峰必然混叠
     * （2026-10-31 十并发实证：真峰 9，1Hz 面板只见 2-3）；本值由 pushItem
     * 持续记录（队列深度只在入队时增长，峰值必在 push 瞬间取得），**读取
     * 不消费**——statsSnapshot 多读者（/scheduler/stats、/health、memberRecords
     * 路由决策）互不偷峰值，衰减靠环形过期（>3s 旧桶不计）。
     */
    queuesPeak?: number;
    /** v0.16.0 Bug A：同 queuesPeak 口径的「在途＋等待」（busy+queueLen）区间峰值。 */
    pressurePeak?: number;
    /**
     * v0.16.0 Bug B：per-upstream 生成速率 EMA（tok/s per slot）——近期完成
     * 请求 output ÷ serviceMs 的指数滑动平均（α=0.25，与 Unit.identityEma 同参）。
     * usage 只在请求收尾一次性落账 ⇒ 逐秒真实速率原理上不可得；本估计 × 当前
     * 在途数 ≈ 瞬时生成速率（客户端呈现，宿主只出 per-slot 值，聚合层 busy
     * 加权平均）。无完成样本（output=0 或 svcMs=0 不喂样）→ 字段缺席。
     */
    estOutputTokPerSecPerSlot?: number;
    /** v0.16.0 Bug B：EMA 喂样累计数（>0 = estOutputTokPerSecPerSlot 有效）。 */
    estOutputTokSamples?: number;
    /** v0.16.0 Bug B：最近一次喂样的注入时钟时刻 ms（客户端新鲜度判定，>120s 旧值不用）。 */
    estOutputTokSampledAt?: number;
  }>;
  /** B3 身份台账段（identityLedger 注入后挂载；telemetry-notes §5.1） */
  identities?: IdentitiesSnapshot;
  /** 档位计数（入队口径，§5.3「档位全链路可见」） */
  identityModes?: Record<string, number>;
  /** §5.1 usage 段（per-upstream 累计 + 最近 ≤32 逐请求环，新→旧） */
  usage?: { upstreams: Record<string, UpstreamUsageTotals>; recent: UsageRecentEntry[] };
  /** C10 缓存遥测段（cacheTelemetry 注入后挂载） */
  cache?: CacheSnapshot;
  /** §30-P2 恢复（v0.8.0）：per-identity 轮询核对段（identityDispatchSnapshot，常驻） */
  identityDispatch?: IdentityDispatchSnapshot;
  /**
   * §5.2（v0.11 中批⑦）：排队耗时分位段（放行时刻采样，环形 256 条）。
   * p50/p95 口径与 SelfHealth.pct 一致（floor(n·p) 夹末位）；无样本 = 0/0/0。
   */
  queue?: { samples: number; p50Ms: number; p95Ms: number };
}

/** §30-P2 恢复（v0.8.0）：per-identity 轮询核对条目（E5 公平性验收数据源）。 */
export interface IdentityDispatchEntry {
  /** 当前排队数（瞬时，跨 unit 汇总）。 */
  queued: number;
  /** 累计放行数（进程生命周期；同优先级各键应趋均衡——DRR 核对判据）。 */
  dispatched: number;
}

/**
 * §30-P2 恢复（v0.8.0）：per-identity 轮询核对视图（scheduler.identityDispatchSnapshot）。
 * 键 = `prio|mode|identityKey`（mode ∈ ext|hdr|pfx|rt 由键前缀恢复；B 档 pfx:* 的
 * identityKey 即前缀类哈希——粒度是「类」不是「会话」，§5.3）。1024 键上限；
 * truncated 为超限丢弃量（放行键按事件计、排队键按键计），仅作上限观测非精确键数。
 */
export interface IdentityDispatchSnapshot {
  entries: Record<string, IdentityDispatchEntry>;
  /** 收录条目数（≤1024）。 */
  total: number;
  /** 超 1024 上限的丢弃量（见上）。 */
  truncated: number;
}

/** release 的结果信号（§5.7 反馈分类；缺省 'ok' 兼容旧调用）。 */
export type ReleaseOutcome = 'ok' | 'timeout-kill' | 'upstream-5xx' | 'gate2-broken' | 'rate-limited';

/** TTFT 样本（§5.5：仅首次成功响应的首 content token 时刻；错误/429 不入样本）。 */
export interface LatencyReport { ttftMs: number | null; streaming: boolean }

export declare function identityOf(headers: Record<string, string | string[] | undefined>, remoteInfo: { address?: string }, prefix: string): string;

/** 三队列 + DRR + starve/aging + 自适应 deadline + watchdog（§5.2，实现见 scheduler.ts） */
export declare class LlmScheduler {
  constructor(upstreams: string[], concurrency: number, opts: {
    mode: 'shadow' | 'enforce';
    admissionTimeoutMs: number;
    /** T1 准入硬顶（从到达起算；§5.2。高-2 批由 deadlineMs 拆分更名） */
    queueHardCapMs: number;
    /** §5.6 令牌桶（P2）；null = 停用 */
    rpm?: number | null;
    rpmBurst?: number | null;
    /** §5.7 熔断器（P2） */
    circuit?: { windowMs: number; failRatio: number; openMs: number };
    /** §5.5 AIMD 三通道（P2） */
    aimd?: { successStreak: number; latencyTargetMs: number | null; settlementMs: number };
    /** §30-P2 恢复（v0.8.0）：deadline 对照开关，缺省 'fixed' = P1 现状（+1000ms 豁免） */
    queueDeadlineMode?: 'fixed' | 'adaptive';
    /** §30-P2 恢复（v0.8.0）：§18 starve 强推预留位，缺省 false */
    reserveSlotForHigh?: boolean;
    /** §19/§5.12（v0.9.0）：park 水位门 0<r≤1，缺省 0.9；可经 admin 热切 */
    queueFullRatio?: number;
    /** §19/§5.12（v0.9.0）：每 upstream 排队上限（BACKPRESSURE 同源），缺省 64 */
    queueMax?: number;
    /** §14.1（v0.11 中批④）：per-upstream 初始并发覆盖（id → 值；未列回退 concurrency） */
    perUpstreamConcurrency?: Record<string, number>;
    /** §5.5（v0.11 中批⑧）：AIMD 并发下界，缺省 1（原硬编码值） */
    minConcurrency?: number;
    /** §5.5（v0.11 中批⑧）：AIMD 并发上界，缺省 max(2, 2×base)（原硬编码式） */
    maxConcurrency?: number;
    /** 时钟注入（缺省 Date.now；tests/sched/ 全确定单测 seam） */
    now?: () => number;
  });
  /** 进程内事件流（八事件，telemetry-notes §2.2；消费者由 gateway attach）。 */
  readonly events: GatewayEvents;
  /** 获得执行名额；enforce 态排队，shadow 态直通 */
  acquire(upstream: string, req: SchedulableRequest): Promise<void>;
  /**
   * 原语结束；outcome 决定 §5.7/§5.5 反馈分类（缺省 'ok'）。meta 在场时
   * 发 usage/left 事件并累计 §5.1 usage 段（每 ok 请求恰一条 usage 事件）。
   */
  release(upstream: string, outcome?: ReleaseOutcome, meta?: ReleaseMeta): void;
  /**
   * §19/§5.12 Retry-After 三态协调（v0.9.0）：归因（classify429，三态都跑）+
   * 三态裁决——预算内 absorb / 预算耗尽且水位 <queueFullRatio park（含 parkMs 与
   * surfaced 建议）/ 水位 ≥ 阈 passthrough。预算由调用方传入（调度核不自己数）。
   */
  absorb429(upstream: string, retryAfterMs: number | null, hint?: { headers?: Record<string, string>; bucketBottomed?: boolean; attemptsUsed?: number; absorbMax?: number }): Absorb429Decision;
  /** §19（v0.9.0）：熔断开闸剩余冷却 ms（closed/half-open 态 0）——passthrough surfaced Retry-After 供数。 */
  circuitRemainingMs(upstream: string): number;
  /** §5.5 通道二采样（tap 的 ttfbMs；成功逻辑请求恰一条） */
  reportLatency(upstream: string, sample: LatencyReport): void;
  statsSnapshot(): SchedulerStats;
  /** §30-P2 恢复（v0.8.0）：per-identity 轮询核对视图（statsSnapshot.identityDispatch 同源） */
  identityDispatchSnapshot(): IdentityDispatchSnapshot;
  /** §30-P2 恢复（v0.8.0）+ §19（v0.9.0 queueFullRatio）：热切开关现值（只读视图） */
  adminConfigSnapshot(): { queueDeadlineMode: 'fixed' | 'adaptive'; reserveSlotForHigh: boolean; queueFullRatio: number };
  /**
   * §29.4-16 / §30-P2 恢复（v0.8.0）：注册 admin 配置热切 applier（/scheduler/admin/config
   * 键白名单 → 注册表；v0.9.0 起四键 rpm / queueDeadlineMode / reserveSlotForHigh /
   * queueFullRatio，非法值 throw）。
   */
  registerAdminAppliers(map: Map<string, (v: unknown) => void>): void;
  dispose(): void;
}

// ---------- stats（§11 / C9） ----------

export declare class AuditLog {
  constructor(logDir: string | undefined, opts?: { flushEveryMs?: number; maxBuffered?: number });
  write(entry: Record<string, unknown>): void;
  dispose(): Promise<void>;
}

export declare class SelfHealth {
  /** 事件循环滞后采样；P50/95/99 */
  tick(): void;
  snapshot(): { p50: number; p95: number; p99: number };
}

// ---------- gateway / shell ----------

export interface StartedGateway {
  port: number;
  mode: 'primary' | 'client';
  close(): Promise<void>;
  /** 进程内事件流（primary 态暴露；client 模式复用既有网关时缺省）。 */
  telemetry?: { events: GatewayEvents };
  /**
   * v0.20.1 C-1/D2a：生效 admin token（primary 态暴露——生成态回传自动生成的
   * UUID，配置态回传 cfg/env 提供值；client 模式缺省）。壳层用它为 taskmgr 三
   * 路由补 Bearer 鉴权（生成态此前不回灌 ⇒ taskmgr 以「未配 token = 不鉴权」
   * 缺省裸奔）。密文纪律不变：消费方仍不得写日志/面板（§14.2）。
   */
  adminToken?: string;
  /**
   * §29.4-2 预算准入闸门 seam（v0.9.0）：壳层注入身份级预算闸（budget enforce），
   * 每请求准入前调用一次；undefined = 拆除闸门（恢复直通）。仅 primary 态实现；
   * client 模式复用既有网关时缺省（调用侧用 `?.`）。缺省（未注入）= 无闸门直通。
   */
  setAdmissionGate?(gate: AdmissionGate | undefined): void;
  /**
   * §29.4-16 admin 热切扩展 seam（v0.10.0 契约桩）：壳层注册自定义热切键进
   * /scheduler/admin/config 键白名单（如 budget.dayLimitTokens / budget.taskLimitTokens），
   * 注册即入白名单（207 收敛 / ADMIN_CONFIG 审计行复用内置键纪律）；fn 抛错 =
   * 该键逐条拒绝、其余不受影响。仅 primary 态实现；client 模式复用既有网关时
   * 缺省（调用侧 `?.`）。热切值是运行时语义，不回写配置文件。
   */
  registerAdminApplier?(key: string, fn: (v: unknown) => void): void;
  /**
   * v0.12.0 管理员开关 seam：off = 拒收**新**调度请求（503 GATEWAY_DISABLED，
   * 在途跑完为止；可逆，不关端口不停机）。primary 态实现；client 模式复用既有
   * 网关时为 no-op（真开关在 primary 实例，调用侧按 mode 判别）。开关状态不回写
   * 配置文件（运行时语义）；持久化由壳层 modules 开关板承担（agentos-modules.json）。
   */
  setEnabled?(v: boolean): void;
  /** v0.12.0：管理员开关读面（true = 接收调度请求）。primary 之外的形态恒 true。 */
  isEnabled?(): boolean;
  /**
   * v0.14.0 面板调参桥：进程内直调 /scheduler/admin/config 同款 applier 注册表
   * （免 HTTP + 免 adminToken——挂载态缺省不配 token，HTTP admin 401 不可用，
   * 面板设置页的运行时调参走此口）。entries = { key: value }；语义与 HTTP 路由
   * 逐位一致：逐键 try/catch、单键拒绝不影响他键、落 ADMIN_CONFIG 审计行（via
   * 'shell-bridge'）。仅 primary 态实现；client 模式缺省（调用侧 `?.`）。
   */
  adminApply?(entries: Record<string, unknown>): { applied: string[]; rejected: Record<string, string> };
  /**
   * v0.14.0 面板调参读面：热切键现值快照（scheduler.adminConfigSnapshot + rpm
   * 现值 + enabled 旗标）。仅 primary 态实现；client 模式缺省（调用侧 `?.`）。
   */
  adminSnapshot?(): Record<string, unknown> | null;
}

// ---------- 预算准入闸门 seam（§29.4-2，v0.9.0 契约桩） ----------

/** 闸门入参（准入前快照；identity 为已解析身份键 ext:/hdr:/pfx:/rt:）。 */
export interface AdmissionGateContext {
  upstream: string;
  identity: string;
  priority: Priority;
}

/** 闸门裁决。allowed=false → 停准入（BUDGET_BLOCKED 契约帧，宁停不超）。 */
export interface AdmissionGateVerdict {
  allowed: boolean;
  /** 拒绝时的 Retry-After 毫秒（换算秒进响应头；缺省不带）。 */
  retryAfterMs?: number;
  /** 拒绝原因（进 detail 与审计；缺省用契约 doc）。 */
  reason?: string;
}

/**
 * 闸门函数形态：返回 undefined = 放行（等价 allowed:true 的省写）；抛错由网关侧
 * fail-open 吞掉放行（§12.4：预算核对绝不反噬转发桥）。
 */
export type AdmissionGate = (ctx: AdmissionGateContext) => AdmissionGateVerdict | undefined;

/** normalizeConfig：默认值合并（§14）+ 总尝试 ≤6 不变量机检 */
export declare function normalizeConfig(partial: unknown): GatewayConfig;
export declare function startGateway(cfg: GatewayConfig): Promise<StartedGateway>;
