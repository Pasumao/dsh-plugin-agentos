/**
 * mix/types.ts — 混合通道数据契约（v0.20.0）。
 *
 * 混合通道 = 面板「上游」把用户在 dsh 已配置的模型 provider（qwen/glm/…）导入为
 * 「混合上游」，经虚拟 provider `agentos-mix`（会话右下角可选）自动调度/绑定到
 * 具体上游执行。执行走进程内委托 ctx.llm.stream（改写 provider/model），零协议
 * 转换、零 key 管理（key 留在 dsh credentials，本插件不经手）。
 *
 * 与 HTTP 网关 upstream（agentos.config.json 手填 baseUrl+key，服务外部 OpenAI
 * 客户端）是两个平行面：混合上游不进 HTTP 转发表，只在本模块的调度器里占并发。
 */

/** 单个模型的导入明细（来自 dsh llm 目录，面板只读展示）。 */
export interface MixModelInfo {
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
}

/** 单个混合上游（provider route → agentos 调度条目）。 */
export interface MixUpstream {
  /** dsh provider route id（= 本插件调度命名空间的 alias，如 `zai-coding-cn`）。 */
  provider: string;
  /** 显示名（取 dsh provider displayName，缺省回退 id）。 */
  displayName: string;
  /** 该 route 的 baseURL（仅面板展示用；转发不经此插件）。 */
  baseUrl: string | null;
  /** 导入时的模型列表（选择器条目来源；刷新导入时整体替换）。 */
  models: MixModelInfo[];
  /** 「智能调度」命中该上游时使用的模型 id（缺省回退 models[0].id）。 */
  autoModel: string | null;
  /** 每上游并发上限（信号量；面板可热改，≥1）。 */
  concurrency: number;
  /** 启停（禁用后不出现在选择器，也不接受新调度；绑定它的会话回退 auto）。 */
  enabled: boolean;
}

/** 运行统计（进程生命周期；不持久化）。 */
export interface MixUpstreamStats {
  busy: number;
  requests: number;
  ok: number;
  errors: number;
  /** P3-19：被用户中止的请求数（不计 ok 也不计 errors——此前静默计入 ok）。 */
  aborted: number;
  inputTokens: number;
  outputTokens: number;
  /** P3-19：缓存读/写字段（dsh-llm TokenUsage 计费输入三字段口径，漏计少报）。 */
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 最近一次被选中执行的时刻 ms（0 = 从未）。 */
  lastUsedAt: number;
}

/** 覆盖文件形态（<logDir>/agentos-mix.json；与 agentos-upstreams.json 同款先例）。 */
export interface MixFile {
  kind: 'agentos-mix';
  upstreams: Record<string, MixUpstream>;
}

/** 面板 status 载荷的单条混合上游视图（运行统计已并入）。 */
export interface MixViewEntry extends MixUpstream {
  stats: MixUpstreamStats;
  /** 当前绑定到该上游的会话数。 */
  bound: number;
}

/** 混合通道 status 载荷（面板「上游」页读面）。 */
export interface MixStatusView {
  /** 虚拟 provider 是否已注册进 dsh llm 注册表。 */
  registered: boolean;
  /** 未注册原因（llm-absent / register-failed: … / module-off）。 */
  note: string;
  /** dsh 侧当前已激活的 provider 目录（导入源；每次 status 现读）。 */
  sources: Array<{ provider: string; displayName: string; baseUrl: string | null; models: number }>;
  upstreams: MixViewEntry[];
}

/** mix-upstream-set 动作的面板 patch（白名单逐键；P3-26：补 autoModel——类型
 * 此前与 index.ts 实际白名单漂移，客户端类型面少一键）。 */
export interface MixUpstreamPatch {
  enabled?: boolean;
  concurrency?: number;
  autoModel?: string | null;
}
