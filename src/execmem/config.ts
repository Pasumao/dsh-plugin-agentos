/**
 * execmem/config.ts — execmem 配置域归一（设计书 §11 配置与默认策略）。
 *
 * 与 normalizeConfig（网关 §14.1）同哲学：本函数是 execmem 域缺省与防御的
 * **唯一事实源**——schema.ts 只做形状层（loose 校验），非法/缺省值原样进来，
 * 这里逐键归一 + 响亮忽略（invalid 行由壳层 stderr 披露），绝不因配置炸宿主。
 *
 * §11 对照：
 *   - L3 总开关 enabled：「升级安装先保持关闭，待真机验收再启用」→ 缺省 **false**；
 *   - L3 工具权限 readOnlyTools：只读白名单（缺省 read/glob/grep——tool-fs 的 read +
 *     tool-fs-search 的 glob/grep；write/edit 挂载但被注册表封套滤除，模型不可见）；
 *   - 单根/单父并发：小数值（缺省每根 2 / 全局 8；真实 Desktop 压测后再调）；
 *   - 任务超时：按只读短任务设置（缺省 300000ms；调用方可单次覆盖）；
 *   - L3 模型：可由用户固定（缺省缺席 = 继承父会话当前选择）；
 *   - 主会话胶囊大小：硬上限 capsuleMaxChars（超出部分进入 M1）；
 *   - 最大层级：固定 3（P1 单级；嵌套随 P3，不开放配置——§3.2 非目标）。
 *
 * @module execmem/config
 */

/** 归一后的 execmem 配置（全字段定型；壳层与引擎只消费本形状）。 */
export interface ExecmemConfig {
  /** L3 总开关（§11：缺省关，真机验收后开）。 */
  readonly enabled: boolean;
  /** 子代理提供方名（spawn = 进程内零继承通道；缺省 'spawn'）。 */
  readonly provider: string;
  /** L3 只读预设 id（本模块注册；缺省 'agentos-l3-readonly'）。 */
  readonly presetId: string;
  /** 只读工具白名单（注册表封套 allow；缺省 ['read','glob','grep']）。 */
  readonly readOnlyTools: readonly string[];
  /** L3 模型固定（缺席 = 继承父会话选择；§11「AgentOS 智能调度，可由用户固定」）。 */
  readonly model: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string; readonly maxTokens?: number } | null;
  /** 任务超时 ms（等待上限；触顶 = 取消子会话 + failed 胶囊，EXEC_TIMEOUT）。 */
  readonly taskTimeoutMs: number;
  /** 单根会话并发上限（§10.1；≥1）。 */
  readonly maxConcurrentPerRoot: number;
  /** 全 profile 并发上限（§10.1；≥1）。 */
  readonly maxConcurrentTotal: number;
  /** 胶囊结论硬上限（字符；超出截断进 M1，§11）。 */
  readonly capsuleMaxChars: number;
  /** 任务单最大步数提示（null = 不写入约束段）。 */
  readonly maxSteps: number | null;
  /** 执行记录/记忆节点保有上限（溢出淘汰最旧终态记录；防注册表无界增长）。 */
  readonly maxRecords: number;
  /** L2 上下文继承会话提供方名（P3；缺省 'fork' = 宿主内置原生 fork 通道，
   *  inheritsParentContext=true 实核；缺席/不继承 → EXECMEM_L2_UNAVAILABLE 结构化拒绝）。 */
  readonly l2Provider: string;
  /** 转录保留天数（§6.9 P5；null = 无限期保留——L3 原文默认保留。
   *  过期 → 读面懒判落 integrity=transcript-expired、拒绝提供原文核对
   *  （摘要/detail 档不受影响；判定纯函数 = execmem/retention.ts）。 */
  readonly transcriptRetentionDays: number | null;
}

/** 归一结果：配置 + 响亮忽略行（壳层 stderr 披露；与 normalizeConfig 同口径）。 */
export interface NormalizeResult {
  readonly config: ExecmemConfig;
  readonly invalid: string[];
}

const DEFAULTS: ExecmemConfig = {
  enabled: false,
  provider: 'spawn',
  presetId: 'agentos-l3-readonly',
  readOnlyTools: ['read', 'glob', 'grep'],
  model: null,
  taskTimeoutMs: 300_000,
  maxConcurrentPerRoot: 2,
  maxConcurrentTotal: 8,
  capsuleMaxChars: 2_000,
  maxSteps: null,
  maxRecords: 2_000,
  l2Provider: 'fork',
  transcriptRetentionDays: null,
};

/** 正整数域校验（含界）；非法 → 缺省 + invalid 行。 */
function intInRange(raw: unknown, key: string, min: number, max: number, fallback: number, invalid: string[]): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < min || raw > max) {
    invalid.push(`${key}=${String(raw)} 非法（须为 [${min}, ${max}] 整数），回退缺省 ${fallback}`);
    return fallback;
  }
  return raw;
}

/** 非空字符串（去首尾空白）；非法 → 缺省 + invalid 行。 */
function nonEmptyStr(raw: unknown, key: string, fallback: string, invalid: string[]): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || raw.trim() === '') {
    invalid.push(`${key}=${String(raw)} 非法（须为非空字符串），回退缺省 ${fallback}`);
    return fallback;
  }
  return raw.trim();
}

/** 工具白名单归一：字符串数组、逐项去重、空表 → 缺省 + invalid 行（封套不可为空集缺省）。 */
function toolList(raw: unknown, invalid: string[]): readonly string[] {
  if (raw === undefined) return DEFAULTS.readOnlyTools;
  if (!Array.isArray(raw) || raw.length === 0) {
    invalid.push(`readOnlyTools=${JSON.stringify(raw)} 非法（须为非空字符串数组），回退缺省`);
    return DEFAULTS.readOnlyTools;
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      invalid.push(`readOnlyTools 含非法项 ${JSON.stringify(item)}（须为非空字符串），逐项跳过`);
      continue;
    }
    const v = item.trim();
    if (!out.includes(v)) out.push(v);
  }
  if (out.length === 0) {
    invalid.push('readOnlyTools 全为非法项，回退缺省白名单');
    return DEFAULTS.readOnlyTools;
  }
  return out;
}

/** 模型固定归一：provider+model 双非空字符串才生效；半截/非法 → 缺席 + invalid 行。 */
function modelBinding(raw: unknown, invalid: string[]): ExecmemConfig['model'] {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    invalid.push(`model=${JSON.stringify(raw)} 非法（须为对象），忽略`);
    return null;
  }
  const o = raw as Record<string, unknown>;
  const provider = typeof o['provider'] === 'string' ? (o['provider'] as string).trim() : '';
  const model = typeof o['model'] === 'string' ? (o['model'] as string).trim() : '';
  if (provider === '' || model === '') {
    invalid.push(`model.provider/model 须同时为非空字符串（收到 ${JSON.stringify(raw)}），忽略模型固定`);
    return null;
  }
  const out: { provider: string; model: string; reasoningEffort?: string; maxTokens?: number } = { provider, model };
  if (typeof o['reasoningEffort'] === 'string' && (o['reasoningEffort'] as string).trim() !== '') {
    out.reasoningEffort = (o['reasoningEffort'] as string).trim();
  }
  if (typeof o['maxTokens'] === 'number' && Number.isInteger(o['maxTokens']) && (o['maxTokens'] as number) > 0) {
    out.maxTokens = o['maxTokens'] as number;
  }
  return out;
}

/**
 * 归一 execmem 配置域（唯一事实源）。raw = schema 形状层输出或裸 config
 * （测试/假宿主直调 apply）；未知键响亮忽略；全部非法值回缺省并留诊断行。
 */
export function normalizeExecmemConfig(raw: unknown): NormalizeResult {
  const invalid: string[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw !== undefined) invalid.push(`execmem=${JSON.stringify(raw)} 非法（须为对象），整域回缺省`);
    return { config: { ...DEFAULTS }, invalid };
  }
  const o = raw as Record<string, unknown>;
  // 未知键响亮忽略（防拼写错静默走缺省——modules.ts 同哲学）。
  const known = new Set(['enabled', 'provider', 'presetId', 'readOnlyTools', 'model', 'taskTimeoutMs', 'maxConcurrentPerRoot', 'maxConcurrentTotal', 'capsuleMaxChars', 'maxSteps', 'maxRecords', 'l2Provider', 'transcriptRetentionDays']);
  for (const k of Object.keys(o)) {
    if (!known.has(k)) invalid.push(`未知键 ${k} 响亮忽略`);
  }
  let enabled = DEFAULTS.enabled;
  if (typeof o['enabled'] === 'boolean') {
    enabled = o['enabled'];
  } else if (o['enabled'] !== undefined) {
    invalid.push(`enabled=${String(o['enabled'])} 非法（须为 boolean），回退缺省 ${DEFAULTS.enabled}`);
  }
  const config: ExecmemConfig = {
    enabled,
    provider: nonEmptyStr(o['provider'], 'provider', DEFAULTS.provider, invalid),
    presetId: nonEmptyStr(o['presetId'], 'presetId', DEFAULTS.presetId, invalid),
    readOnlyTools: toolList(o['readOnlyTools'], invalid),
    model: modelBinding(o['model'], invalid),
    taskTimeoutMs: intInRange(o['taskTimeoutMs'], 'taskTimeoutMs', 1_000, 3_600_000, DEFAULTS.taskTimeoutMs, invalid),
    maxConcurrentPerRoot: intInRange(o['maxConcurrentPerRoot'], 'maxConcurrentPerRoot', 1, 64, DEFAULTS.maxConcurrentPerRoot, invalid),
    maxConcurrentTotal: intInRange(o['maxConcurrentTotal'], 'maxConcurrentTotal', 1, 256, DEFAULTS.maxConcurrentTotal, invalid),
    capsuleMaxChars: intInRange(o['capsuleMaxChars'], 'capsuleMaxChars', 200, 20_000, DEFAULTS.capsuleMaxChars, invalid),
    // maxSteps 缺省 null（不写约束段）；非法值回缺省 null + 响亮忽略（不回退某个魔法数）。
    maxSteps: o['maxSteps'] === undefined || o['maxSteps'] === null
      ? null
      : typeof o['maxSteps'] === 'number' && Number.isInteger(o['maxSteps']) && o['maxSteps'] >= 1 && o['maxSteps'] <= 200
        ? o['maxSteps']
        : (invalid.push(`maxSteps=${String(o['maxSteps'])} 非法（须为 [1,200] 整数或 null），回退缺省 null`), null),
    maxRecords: intInRange(o['maxRecords'], 'maxRecords', 10, 100_000, DEFAULTS.maxRecords, invalid),
    l2Provider: nonEmptyStr(o['l2Provider'], 'l2Provider', DEFAULTS.l2Provider, invalid),
    // transcriptRetentionDays（§6.9 P5）：null/缺席 = 无限期保留（缺省，L3 原文默认保留）；
    // 正整数天数 [1,3650]；非法 → 回缺省 null + 响亮忽略（maxSteps 同款）。
    transcriptRetentionDays: o['transcriptRetentionDays'] === undefined || o['transcriptRetentionDays'] === null
      ? null
      : typeof o['transcriptRetentionDays'] === 'number' && Number.isInteger(o['transcriptRetentionDays']) && o['transcriptRetentionDays'] >= 1 && o['transcriptRetentionDays'] <= 3650
        ? o['transcriptRetentionDays']
        : (invalid.push(`transcriptRetentionDays=${String(o['transcriptRetentionDays'])} 非法（须为 [1,3650] 整数或 null），回退缺省 null`), null),
  };
  // 单根并发不得超全局（机检口径：clamp + 响亮告警，不拒启——fail-open）。
  if (config.maxConcurrentPerRoot > config.maxConcurrentTotal) {
    invalid.push(`maxConcurrentPerRoot(${config.maxConcurrentPerRoot}) > maxConcurrentTotal(${config.maxConcurrentTotal})，per-root 钳制到全局值`);
    return { config: { ...config, maxConcurrentPerRoot: config.maxConcurrentTotal }, invalid };
  }
  return { config, invalid };
}