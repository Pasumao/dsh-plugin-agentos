/**
 * schema.ts — P2-4 配置体系官方化：导出符合官方契约的 Config schema（schemastery）。
 *
 * 官方依据（知识库只读参考）：
 *  - `kb/site/develop/basic/config.md`：「在插件中导出一个 Config 类型和同名的
 *    Schemastery schema……不要导出普通对象作为 Config，因为它不满足 Cordis 要求的
 *    Standard Schema 接口」；cordis 加载链 `resolveConfig(runtime, config)` 调
 *    `runtime.Config['~standard'].validate(config)`（cordis 4.0.5 lib/index.js 实证），
 *    校验输出才喂 apply(ctx, config)。
 *  - `kb/site/develop/cordis-tutorial/05-config.md`：「Cordis 本身接受任意 Standard
 *    Schema 验证器」；`.volatile()` 字段是稳定引用，Loader 仅 volatile 变化时把新值
 *    提交进运行引用并发 `loader/volatile-update`，不重挂插件。
 *  - `kb/site/reference/subsystems/settings.md` + `reference/cookbook/adding-a-settings-card.md`：
 *    SettingsForms 从活动 profile 条目投影 volatile Config 字段成表单（普通字段被
 *    排除）；`role('secret')` 阻止值进入表单响应；写入经全量 Config 校验 + 修订号
 *    冲突检测后由 ConfigEditor 持久化进 profile patch。宿主 dsh-settings 0.2.1-rc.2
 *    实证：`schema(entry)` 只认带 `toJSON` 的 schemastery schema，`volatileForm`
 *    只投影 meta.volatile 字段——故官方设置页集成必须走 schemastery。
 *  - `kb/site/develop/basic/publish.md`：「需要与宿主共享实例的 dsh 包同时声明在
 *    peerDependencies 与 devDependencies 中」——schemastery 是宿主 loader
 *    （cordis-plugin-loader 1.0.6）自身的依赖（~3.18.5），任何能加载插件的宿主
 *    必然共享提供，故走 dsh-llm 同款 peer+dev，不引入第三方运行时依赖。
 *
 * 双层契约（与 normalizeConfig 不冲突，§14 冻结语义原样保留）：
 *  - 本 schema 只做**形状层**：类型/结构校验 + volatile/secret 元数据。全部字段
 *    `.loose()`（schemastery 官方宽解析旋钮：校验失败回退而非抛错）且**不设 schema
 *    默认值**——缺省与域防御的唯一事实源仍是 normalizeConfig（§14.1）。loose 失败
 *    回退 undefined ⇒ normalizeConfig 照旧走自己的缺省/告警通道，终值与告警文案
 *    逐键不变（selfcheck/单测锁定面）。
 *  - ⚠️ schemastery 构造器会给 object/dict 自动设 `meta.default={}`、array 设 `[]`
 *    （3.18.5 lib/index.mjs defineMethod 实证）⇒ 缺席键会被物化成空壳、loose 失败
 *    会回退成空壳（双层等价性实测漂移）。故所有复合 schema 显式 `.extra('default', undefined)`
 *    压掉自动默认（与 `.default(undefined)` 同一 meta 写入路径；后者类型层不收
 *    undefined）：缺席保持缺席、非法回退 undefined，物化/缺省全交 normalizeConfig。
 *    根对象保留构造器默认 {}（脏根输入 → 全缺省，与无 schema 时代一致）。
 *  - **响亮忽略型键**（normalizeConfig 会 stderr 告警的键：upstreams 三键 /
 *    gateway.policy / gateway.maxResponseBytes / usageInjection / identity.mode /
 *    audit.maxFileBytes）声明为 `Schema.any()` 原样透传——若用类型化 loose，非法值
 *    会在形状层被抹成 undefined，normalizeConfig 的告警就永不触发（语义漂移）。
 *    any 透传保证非法值原样到达 normalizeConfig，告警逐字不变。
 *  - **逐元素过滤型数组**（pools.members / apiKeyEnvs / retryableCodes）声明为
 *    `array(any)`：normalizeConfig 对元素逐个过滤（混入非法元素时保留合法者），
 *    类型化元素 schema 会把整表打回 undefined（漂移），故元素透传、只校验数组形状。
 *  - 未声明键（如已废弃的 gateway.deadlineMs）经 schemastery object 非 strict 合并
 *    原样透传 ⇒ normalizeConfig 的旧键兼容映射 + 响亮告警不变。
 *  - 不变量机检（maxTotalAttempts≤6 等五条拒启）不在 schema 层做——合法形状但违规
 *    的值原样进 normalizeConfig，照旧 throw 拒启（§5.12/§14.1）。
 *
 * volatile 面（§14.1「物理载体为 dsh 插件 Config（.volatile() 整表标 volatile）」）：
 *  用户可调面（upstreams/gateway/retry/routing/pools/rpm/circuit/aimd/console/
 *  dedup/cacheTelemetry/usageInjection/identity/audit）标 volatile ⇒ 进设置页表单。
 *  生效语义遵守 §14.3 收窄定版：本壳在 apply 期把 volatile 引用解包成快照喂
 *  normalizeConfig（网关重建才生效），表单改动持久化进 profile patch 后**重启/重载
 *  生效**，不做白名单外热切；`loader/volatile-update` 只如实披露（src/index.ts）。
 *  port/adminToken/logDir 保持普通字段：改值走 Loader 原更新流程（插件重载 =
 *  监听重建/鉴权重构，§14.1「改端口需重建监听」）；普通字段不进设置表单，
 *  adminToken 另标 role('secret') 兜底脱敏。
 */
import Schema from '@deepseek-ai/schemastery'

/** 数值键形状层：只校验 number 形状；null/undefined 经 schemastery 可空分支原样
 *  透传（rpm/rpmBurst/latencyTargetMs 的显式 null 语义不变）；域与缺省交 normalizeConfig。 */
const num = () => Schema.number().loose()
/** 字符串键形状层（同上，域白名单交 normalizeConfig）。 */
const str = () => Schema.string().loose()
/** 布尔键形状层。 */
const bool = () => Schema.boolean().loose()
/** 透传键：响亮忽略型/逐元素过滤型/多态键（string|null 等），原样喂 normalizeConfig。 */
const passthrough = () => Schema.any()
/** 元素透传数组：只校验数组形状，元素逐个交 normalizeConfig 过滤。
 *  `.extra('default', undefined)` 压掉 array 构造器自动默认 []（缺席不物化）。 */
const looseArray = () => Schema.array(Schema.any()).loose().extra('default', undefined)

/** per-upstream 形状（§14.1 upstreams.<id>；三预算键透传保告警）。 */
const upstreamEntry = Schema.object({
  baseUrl: str().description('上游基址（必填；空 = 拒绝启用并 doctor 报红，§14.2）'),
  apiKeyEnv: str().description('API key 环境变量名（只存名不存密钥，§14.2）'),
  apiKey: str().role('secret').description('内联 key（仅本地测试；优先于 env；设置页脱敏）'),
  apiKeyEnvs: looseArray().description('多 key 轮转的环境变量名数组（§29.4-15）'),
  retry: Schema.object({
    maxRetries: num().description('Gate1 域总尝试上限覆盖（键名历史遗留，语义=尝试数，§29.5-③）'),
    retryableCodes: looseArray().description('可重试码集覆盖（缺省 [500,502,503,504]）'),
  }).loose().extra('default', undefined).description('per-upstream Gate1 覆盖（§5.13；越界启动期拒启）'),
  rpm: num().description('per-upstream RPM 覆盖（null = 停用/派生）'),
  rpmBurst: num().description('per-upstream burst 覆盖（null = 派生）'),
  defaultPriority: str().description('缺省优先级 high|normal|batch（§5.4）'),
  class: str().description("big.LITTLE 分档 'big'|'little'（§5.8.2）"),
  rewrite: Schema.object({
    from: str(),
    to: str(),
  }).loose().extra('default', undefined).description('路径重写（from/to 须以 / 开头；GLM 版本前缀）'),
  // 响亮忽略型三键（§14.1 中批④）：透传保 normalizeConfig 逐键 stderr 告警。
  baseConcurrency: passthrough().description('初始并发覆盖（≥1 整数且落在 [min,max]；非法响亮忽略回退全局）'),
  killAfterMs: passthrough().description('watchdog 硬顶覆盖 ms（≥ admissionTimeoutMs；非法响亮忽略回退全局）'),
  drainMs: passthrough().description('优雅停机排水预算覆盖 ms（非法响亮忽略回退全局）'),
}).loose().extra('default', undefined)

/** 池形状（§14 pools；members 逐元素过滤 + 注册/非空机检在 normalizeConfig 拒启）。 */
const poolEntry = Schema.object({
  members: looseArray().description('成员 alias 数组（必须都在 upstreams 注册且非空，违规拒启）'),
  class: passthrough().description("'big'|'little'|null（同构池缺省 null）"),
  affinity: str().description('session-chain | prefix-hash（缺省 prefix-hash）'),
  prefixBytes: num().description('前缀哈希长度（缺省 512）'),
  loadMargin: num().description('θ 负载裕量 (0,1]（缺省 0.8）'),
  boundedLoad: num().description('有界负载阈值 ≥1（缺省 1.25）'),
  persistPath: passthrough().description('绑定表落盘路径（相对 logDir；null = 不持久化）'),
}).loose().extra('default', undefined)

/**
 * Config — 官方契约导出（Standard Schema / schemastery）。加载期形状校验 +
 * 设置页 volatile 投影；归一/防御/拒启机检全部委托 normalizeConfig（双层不冲突）。
 * 根 `.loose()`：非对象脏输入回退构造器默认 {} ⇒ normalizeConfig({}) 全缺省（与
 * 无 schema 时代的行为逐字一致，绝不因形状层拒启）。
 */
export const Config = Schema.object({
  // ---- 普通字段（不进设置表单；改值走插件重载）----
  port: num().description('网关端口（占用不 +1，§5.9 探活仲裁；改端口需重建监听 ⇒ 重载生效）'),
  adminToken: str().role('secret').description('管理面 Bearer（可选；未配 = 自动生成回灌面板，§11）'),
  logDir: str().description('落盘根目录（缺省 = 纯内存；审计/台账/开关板/覆盖表）'),
  // ---- volatile 用户可调面（进设置表单；重启/重载生效，§14.3）----
  upstreams: Schema.dict(upstreamEntry).loose().extra('default', undefined).volatile()
    .description('直连上游表（alias → 配置；整表 volatile，§14.1）'),
  pools: Schema.dict(poolEntry).loose().extra('default', undefined).volatile()
    .description('池表（§5.8.3；空表 = 行为与无池一致）'),
  routing: Schema.object({
    escalateAfterRetries: num().description('升级阈值 = Gate1 失败尝试数（缺省 2）'),
    workStealMaxShare: num().description('work stealing 借用份额 (0,1]（缺省 0.25）'),
  }).loose().extra('default', undefined).volatile().description('顶层路由两键（亲和参数只在 pools 池级，⑮ 定版）'),
  rpm: num().volatile().description('全局 RPM（null = 停用速率域；缺省 240）'),
  rpmBurst: num().volatile().description('全局 burst（null = 派生 gateway.concurrency）'),
  circuit: Schema.object({
    windowMs: num(),
    failRatio: num(),
    openMs: num(),
  }).loose().extra('default', undefined).volatile().description('熔断器参数（§5.7）'),
  aimd: Schema.object({
    successStreak: num(),
    latencyTargetMs: num().description('显式 null = 停用延迟通道；缺省 350（M9）'),
    settlementMs: num(),
  }).loose().extra('default', undefined).volatile().description('AIMD 三通道参数（§5.5）'),
  gateway: Schema.object({
    concurrency: num().description('初始并发 sem（AIMD 起点；缺省 4）'),
    admissionTimeoutMs: num().description('自适应 deadline 基项 ms（缺省 120000）'),
    queueHardCapMs: num().description('T1 准入硬顶 ms（机检 ≥ admissionTimeoutMs，违规拒启）'),
    watchdogMs: num().description('T2 在途看门狗 ms（触顶 504 WATCHDOG）'),
    drainMs: num().description('优雅停机排水窗 ms（缺省 30000）'),
    queueDeadlineMode: str().description('fixed | adaptive（缺省 fixed）'),
    // 响亮忽略型：透传保告警。
    policy: passthrough().description("调度策略档 'guardian'|'filler'（缺省 guardian；非法响亮忽略）"),
    reserveSlotForHigh: bool().description('high 扣留 1 slot（§18；缺省 false）'),
    queueFullRatio: num().description('park 水位门 (0,1]（缺省 0.9）'),
    queueMax: num().description('每 upstream 排队上限（≥1；缺省 64）'),
    minConcurrency: num().description('AIMD 并发下界（≥1；min > max 拒启）'),
    maxConcurrency: num().description('AIMD 并发上界（缺省派生 max(2, 2×concurrency)）'),
    maxResponseBytes: passthrough().description('响应字节上限（缺省 52428800；非法响亮忽略回缺省，§15-7）'),
    // 已废弃双义键 deadlineMs 不声明：未声明键原样透传 ⇒ normalizeConfig 兼容映射
    // 两键 + 响亮告警（高-2 拆键语义不变）。
  }).loose().extra('default', undefined).volatile().description('网关参数（§14.1 gateway 块）'),
  retry: Schema.object({
    gate1MaxAttempts: num().description('Gate1 域总尝试上限（机检 ∈ [1, maxTotalAttempts]，违规拒启）'),
    maxTotalAttempts: num().description('端到端总尝试不变量（机检 ≤6，§5.12，违规拒启）'),
    absorb429Max: num().description('429 内部吸收上限（F6；缺省 2）'),
  }).loose().extra('default', undefined).volatile().description('重试域参数（§5.12/§5.13）'),
  cacheTelemetry: Schema.object({
    bucketMs: num(),
    bucketCount: num(),
    dropRatio: num(),
    minSamples: num(),
  }).loose().extra('default', undefined).volatile().description('缓存遥测时序参数（C10）'),
  dedup: Schema.object({
    enabled: bool(),
    windowMs: num(),
  }).loose().extra('default', undefined).volatile().description('请求指纹去重（仅非流式；缺省 on/2000ms，§29.4-14）'),
  console: Schema.object({
    maxJobs: num(),
    resultRetentionH: num(),
    archiveBlockMaxMs: num(),
  }).loose().extra('default', undefined).volatile().description('console 托管池（§8/P4）'),
  // 顶层键（⚠️ 不在 gateway 块内，cordis.patch.yml 注释同款警告）。
  usageInjection: passthrough().volatile().description("usage 注入口 'auto'|'off'（缺省 off；非法响亮忽略，§5.11）"),
  identity: Schema.object({
    mode: passthrough().description("'auto'|'explicit'|'header'|'prefix'（缺省 auto；非法响亮忽略，§5.3）"),
  }).loose().extra('default', undefined).volatile().description('身份档强制（§5.3）'),
  audit: Schema.object({
    maxFileBytes: passthrough().description('审计单文件字节上限（正整数；null = 关轮转；缺席 = 16MiB；非法响亮忽略）'),
  }).loose().extra('default', undefined).volatile().description('审计轮转（§13/DOC-2）'),
  // ---- execmem：三级短会话与分层记忆（v0.24.0；设计修订 = docs/session-memory-master-design.md
  //      §11 配置表。形状层只做类型校验，缺省与域防御唯一事实源 = execmem/config.ts
  //      normalizeExecmemConfig（与网关 §14.1 双层契约同哲学）。⚠️ 总开关 enabled 缺省
  //      false——「升级安装先保持关闭，待真机验收再启用」（§11）；本域不进网关启动闸，
  //      壳层从 raw config 直读（normalizeConfig 白名单不动，冻结区零触碰）。----
  execmem: Schema.object({
    enabled: bool().description('L3 总开关（缺省 false；真机验收后置 true，设计书 §11）'),
    provider: str().description('子代理提供方名（缺省 spawn = 进程内零继承通道）'),
    presetId: str().description('L3 只读预设 id（缺省 agentos-l3-readonly；本插件注册）'),
    readOnlyTools: looseArray().description('只读工具白名单（缺省 read/glob/grep = 能力封套 allow）'),
    model: Schema.object({
      provider: str(),
      model: str(),
      reasoningEffort: str(),
      maxTokens: num(),
    }).loose().extra('default', undefined).description('L3 模型固定（缺席 = 继承父会话选择，§11）'),
    taskTimeoutMs: num().description('任务超时 ms（缺省 300000；调用方单次可覆盖）'),
    maxConcurrentPerRoot: num().description('单根会话并发上限（缺省 2，§10.1 小数值）'),
    maxConcurrentTotal: num().description('全 profile 并发上限（缺省 8，§10.1）'),
    capsuleMaxChars: num().description('胶囊结论硬上限字符（缺省 2000；超出进 M1，§11）'),
    maxSteps: num().description('任务单最大步数提示（null/缺席 = 不写约束段）'),
    maxRecords: num().description('执行记录/记忆节点保有上限（缺省 2000；溢出淘汰最旧终态）'),
    l2Provider: str().description('L2 上下文继承会话的提供方名（缺省 fork = 宿主内置原生 fork 通道，P3；缺席/不继承 → 结构化拒绝）'),
    transcriptRetentionDays: num().description('转录保留天数（§6.9 P5；null/缺席 = 无限期保留——L3 原文默认保留；过期 → 读时懒标 transcript-expired、拒绝原文核对）'),
  }).loose().extra('default', undefined).volatile()
    .description('execmem 配置域（三级短会话与记忆，P1–P3；设计书 session-memory-master-design.md §11）'),
}).loose()

/** Config 输出类型（volatile 键为稳定引用；apply 经 unwrapVolatileConfig 解包）。 */
export type Config = ReturnType<typeof Config>

/** cosmokit volatile 引用协议标记（全局 Symbol 注册表，跨 ESM/CJS 副本可识别——
 *  与 cosmokit isVolatile 同款判定，零依赖结构探测，不 import cosmokit）。 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** 是否 volatile 稳定引用（冻结对象 { get, [cosmokit.volatile.write] }）。 */
export function isVolatileRef(value: unknown): value is { get(): unknown } {
  return typeof value === 'object' && value !== null && VOLATILE_WRITE in value
}

/**
 * unwrapVolatileConfig — 把 Config schema 输出里的 volatile 稳定引用解包成普通
 * 数据快照，喂 normalizeConfig（网关按 §14.3 快照消费，不做白名单外热切）。
 * 直接调 apply 的裸 config（测试/假宿主/无 schema 宿主）是普通对象——原样递归
 * 克隆通过，行为与无本层时逐字一致。引用判定走结构协议（Symbol.for），不依赖
 * cosmokit 实例同一性。
 */
export function unwrapVolatileConfig(value: unknown): unknown {
  if (isVolatileRef(value)) return unwrapVolatileConfig(value.get())
  if (Array.isArray(value)) return value.map((item) => unwrapVolatileConfig(item))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) out[key] = unwrapVolatileConfig(child)
    return out
  }
  return value
}