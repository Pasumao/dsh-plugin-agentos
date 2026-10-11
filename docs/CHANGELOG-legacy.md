# Changelog

## [Unreleased] → 0.2.0（TypeScript 版 + P2 叶子模块）

2026-10-11：**P5/P7 壳后半批次（三并行子智能体，git worktree 隔离）**——① **P5 任务管理器**：`src/taskmgr/` 宿主数据面（wire 契约冻结的 TasksSnapshot/TaskRow、RedLightBoard 限流红灯 10min TTL、createAggregator 会话×网关×console×mem×预算×对账六源聚合、diffRows/diffSys 差量引擎、TaskPublisher 版本管理与零流量抑制、SSE 路由 `/agentos/tasks{,/stream,/action}`，41 断言）+ 免构建 `lib/client.js` 客户端面板（`sidebar.right.pane.tab` keyed-slot 两步挂载、SSE 差量+2s 轮询回退、F5 分级渲染、红灯徽标、interrupt 动作，47 断言）；② **工具面与生命周期**（`src/tools/`）：mem_* 八工具 + console_* 四工具（§9.2/§8.2 原始 ToolDefinition 零依赖形）、`deliverCompletion` steer 回投（v4 source `plugin:dsh-plugin-agentos`、downgraded/agent-absent 降级）、`archiveProbeOf` 归档互锁探针 + `sessionStopGc` 停机双清、274 断言；③ **C7 哨兵** `src/sentinel.ts`（60s 防抖/去重/恢复、gatewayHealthCheck/rssBudgetCheck）+ **AGENTS 纪律段** `src/discipline.ts`（enforce 才注入）；④ **架构师接线**（index.ts 壳后半）：网关事件三桥（usage→budget.record+ledger.deliver、admission admitted→commit/left broken→break、限流→总线 `gateway.pending-signal`）、workspace 生命周期挂接（session-activity 互锁/session-stop GC/session-disposed 杀壳）、mem 池注册表（按会话 cwd 惰性建池、emit→`mem.reclaim`）、console jobsDirOf 进 mem scratch、工具注册、纪律段、哨兵、`/agentos/status` 增 tasks/sentinel 视图；**顺带修复 normalizeConfig 缺 mem/console 归一键的真机阻断隐患**（buildSys 读 `cfg.console.*` 会 TypeError → 整插件静默降级，P4/P8 批次遗留）；⑤ 发布纪律：`.gitattributes`（* text=auto eol=lf，根除 autocrlf 检出噪音）+ selfcheck 第 18 项（lib 零 @deepseek-ai import 机检 + client.js ModuleLoader 形态）。合并回归 **457 断言面全绿**（selfcheck 18 + smoke 27 + node:test 412，基线 310 → 457；新增 tests/p5 + p5b + p5c 三套件）。E12/E13/E14 正式验收待真 dsh。

2026-10-09：源码全面迁移为纯 TypeScript；P2 三个叶子模块先行落地。
2026-10-10：**P2 收尾批次**——机制补全（容量探测/去重窗口/Retry-After 协调/deadline 精细化/reserveSlotForHigh/deadlineMode）+ B3/B4/C10 身份与遥测面 + E2–E10 测试床基线执行（agentos-sim）。全量断言 155（selfcheck 16 + smoke 27 + node:test 112）。
2026-10-10：**P2.5 批次（多 CPU）**——① 池化路由：upstreams 池化 + 缓存亲和绑定（session-chain/prefix-hash + 会话盐子键）+ 有界负载/θ 疏散 + big.LITTLE 反馈升级与 work-steal 借用；② 多 key 故障轮转：同 upstream 多 `apiKeyEnvs`、按 key 独立 AIMD、仅故障轮转（§29.4-15）。合并回归（三方分支 A→B→C 并入 + 架构师解冲突）：selfcheck 17 + smoke 27 + node:test 166 全绿（基线 155 → 210）；另 sim 侧 assert-e6-unit 21 断言。
2026-10-10：**P4/P6/P8 内核批次（三并行子智能体，git worktree 隔离）**——① **P6 内存模块内核** `src/mem/`（§9 首版分期：配额 MEM_OOM / TTL GC / gcSession 归档清扫 / reclaimOrphans 孤儿回收（台账∪磁盘双对照）/ 水位>90% 简化驱逐 / share 引用计数 / persist / 路径逃逸拒绝 / EBUSY 补偿删除队列；377 断言 / 42 用例）；② **P4 console 托管内核** `src/console/`（§8：sync·async·async-notify 三模式 / 持久壳（会话×控制台名）/ 输出落盘轮转 + readSince 增量 / 两段超时 / F11 23h 保留 / C8 shells.json 台账 + bootId 启动收割 / F12 归档互锁 + downgraded / 独立池 CONSOLE_POOL_BUSY / PS 命令 Base64 提交对 CP936 免疫；225 断言 / 28 用例含 5 真进程收割例）；③ **P8 演进项内核**（§29.4-1/2/4）：AgentosBus（7 频道注册表 / 通配订阅 / 有界重放环 / 慢消费者隔离不反噬发布方）+ BudgetManager（日/任务双限额 / §17 计费口径 / 日切可注入时钟 / flag·pause 两态 / 当日台账持久化）+ DeliveryLedger（commit·deliver·break ndjson / 崩溃残余 stale / 对账报告，字段对齐审计行可 join；202 断言 / 30 用例）。架构师合并（A→B→C，仅 package.json exports 一处冲突）+ 接线：插件壳挂系统服务被动面（console 启动即 C8 孤儿收割、ledger loadExisting、`/agentos/status` 暴露 bus/budget/ledger/console 视图），mem 池留待工作区上下文（壳后半）；`test:p2` 更名 `test:node`（收编 p4/p6/p8）。合并回归 **310 断言面全绿**（selfcheck 17 + smoke 27 + node:test 266，基线 210 → 310）。壳后半（mem_*/console_* 工具注册、steer 回投、网关事件→总线桥接、usage→预算供数、账本埋点）随 P5/P7 批次配真 dsh 落地。

### 验收（2026-10-10）

- **E6 正式验收 PASS（5/5 + 2 附证，33/33 零失败、mock 429=0）**：绑定恒定（S1/S2 各绑一员 4 轮不变）、稳态命中率 100%（=直连基线）、同质塌缩疏散 max/mean=1.00（A=10/B=10）、CACHE_MIGRATE 稳态 0→漂移后 1（why=drift，新上游首见 miss + 旧上游探针 MISS 双证据）。E 基线升为 **13 PASS / 0 BLOCKED**（`agentos-sim/reports/E2-E10-RUNLOG.md` §4；判据 CONTRACT v1.2.1）。
- 审计闭环增补：`CACHE_MIGRATE`/`CACHE_CHURN` 审计行（followEvents 增跟，E6 观察项）。

2026-10-10：**P2.5 池化路由**——upstreams 池化 + 缓存亲和绑定（session-chain/prefix-hash + 会话盐子键）+ 有界负载/θ 疏散 + big.LITTLE 反馈升级与 work-steal 借用。全量断言 180（selfcheck 16 + smoke 27 + node:test 137，新增 tests/p25 25 断言）。

### 新增（2026-10-10，P2.5 池化路由；设计书 §5.8，实现级拍板见 §5.8.3 实装注记）

- `src/gateway/pool.ts`（新，零依赖）：`PoolManager` 池路由器——
  - **绑定**：session-chain（`sess:<头>`，缺头降前缀档）/ prefix-hash（`pfx:<sha256(messages 前 N 字节) 前 16 hex>`，messages 异常 → `pfx:null` 不绑定）；带会话头的 prefix 类恒落盐子键 `pfx:<hash>:sess:<sid>`（热类翻转不迁移既有会话）。
  - **放置**：类哈希初选 → 有界负载（最近 64 路由窗 share > boundedLoad × 均值 → 类 hot，滞回解除；hot 每次路由都评估）→ hot 类新键 power-of-two-choices → θ 检查（当选者 busy+queue ≥ loadMargin × sem → 改派池内最空成员）；放置候选 = 可用成员（熔断 open 排除）。
  - **CACHE_MIGRATE**：仅 unbound-failover（绑定成员熔断）/drift（同 sid 换成员，LRU ≤512）/escalate 三类计数并发 `cache_migrate` 事件；首次绑定与疏散不计数（稳态零迁移断言前提）。
  - **持久化**：绑定表 `{version:1,bindings:[{k,member,t}]}` debounce 500ms 落 `logDir/<persistPath>`（null = 不落盘）；损坏/版本不匹配丢全部空表启动绝不拒启；写失败仅告警。
  - **work-steal**：batch + `x-agentos-quality-tolerant:1` 在 little 池拥塞（池总队长 ≥ 池总 sem）且 big 池空闲时一次性借 big，上限 `max(1, floor(workStealMaxShare × C_big))`；不写绑定、不计迁移，离场还额度。
- 配置（§14.1）：`pools` 池表（members/class/affinity/prefixBytes/loadMargin/boundedLoad/persistPath，池级缺省继承 routing；别名冲突/成员未注册/affinity 非法 → 抛错拒启）+ `routing` 补齐 `balance/loadMargin/boundedLoad` 归一 + `upstreams[].apiKeyEnvs` 合并归一透传（`keys = apiKeyEnvs ?? [apiKeyEnv]`，多 key 消费归 B）。
- big.LITTLE 路由：头 `x-agentos-pool` 显式点名池（合法才认）/ 池别名路径寻址；反馈升级——Gate1 耗尽且失败尝试 ≥ `routing.escalateAfterRetries` 且成员属 little 池且存在 big 池 → 换 big 成员重发（prio 提 high、单向、绑定随迁）；429 吸收/park 不计升级阈值。池分支 resolve 先于去重（指纹用路由后成员 id）。
- 遥测：`/scheduler/stats` 顶层 `affinity` 键（`{cacheMigrate, pools:{<id>:{mode,bindings,hotClasses,members}}}`，E6 探测路径）；`events.ts` 增 `cache_migrate` 事件（纯增量，载荷 `{t,pool,key8,from,to,why}`）。
- 测试：`tests/p25/` 25 断言（绑定稳定/热类加盐 E6-b/θ 边际/迁移三类与事件字段/持久化往返与健壮性/升级三态/work-steal 资格与上限/pools 空回归 + apiKeyEnvs 保形），测试端口专用段 21000–21999。

2026-10-10：**P2.5 多 key 故障轮转**（`feat/p25-multi-key` 分支，§29.4-15）——同 upstream 多 `apiKeyEnvs`、按 key 独立 AIMD、仅故障轮转。全量断言 **171**（selfcheck 17 + smoke 27 + node:test 127，其中 p25 新增 15）。

### 新增（2026-10-10，P2.5 多 key）

- `src/gateway/keys.ts`：KeyPool per-key 状态机——`{ envName, state: active|failed|disabled, fails, aimd }`，每 key 独立 AimdController；选 key = active 中 sem 最大（同值取列表序）；failed 复活 = 无 active 且过 60s 冷却窗（`keyReviveAfterMs` 可注短窗）后 fails 清零；`semMax()` = 各 active key sem 最大值（unit.sem 口径，最乐观键决定准入；单 key 退化即现状）；snapshot 只落 env 名（§14.2 脱敏）。
- **归一化**（routes.ts UpstreamRegistry）：`keys = apiKeyEnvs ?? [apiKeyEnv]`；部分 key env 缺失 → 该 key disabled、upstream 照常启用（启动审计 `KEY_DISABLED`）；全部缺失 → 维持现状整 upstream 拒启。`apiKey` = 首个可用 key（passthrough/fail-open/容量探测等无轮转路径不变）。
- **Gate1 轮转**（proxy.ts）：401/403 → markFailed + 立刻换 key 窗口内重试（计入 Gate1 尝试数，无退避；审计 `KEY_FAILOVER` {id, upstream, from, to, status}）；per-key 429（并发域）到地板且有替代 key → 乘减先落账该 key 后换 key 重试；5xx/网络错误不轮转（settle 照常归属当前 key 的 aimd）。多 key 时 401/403 由 `holdClientErrorStatuses` hold 住不提交（Gate1 提交纪律不变），轮转耗尽 `flushHeld` 首次提交；单 key 零感知。
- **settle 归属**（scheduler.ts）：AIMD 信号按 `item.keyEnv` 写对应 key 控制器；sem 回写改 `semTarget()`（= max over active key sems）；`unit.aimd` 别名主 key 控制器（aimdTrack/探测回填/热更语义不变）；热更 min/max 逐 key 夹逼。
- **快速失败**：全 key 冷却中 → 503 `UPSTREAM_UNAVAILABLE` + `retry-after` = 距最近复活点（审计 `KEY_POOL_EXHAUSTED`），未触上游。
- **可观测**：`statsSnapshot().upstreams.<id>.keys = [{env, state, fails, sem}]`（env=变量名，disabled sem=0）；审计新行种 `KEY_FAILOVER`/`KEY_DISABLED`/`KEY_POOL_EXHAUSTED`；字段契约见 `docs/telemetry-notes.md` §7。
- `tests/p25/`（15 断言，端口 22000–22999 专用段）：KeyPool 单元（注入时钟）+ 网关集成（401 轮转/全灭复活窗/per-key 429 归因与地板轮转/5xx 不轮转/keys 视图脱敏/单 key 退化显式断言）；`npm run test:p2` glob 收入。

### 新增（2026-10-10，P2 收尾批次）

**机制补全（P2b，`docs/p2b-notes.md` 有逐项设计依据与参数拍板）**
- `src/gateway/capacity-probe.ts`（§29.4-13）：boot 容量探测——每 upstream 一波并发探测（非流式 max_tokens=1，默认 2 次可配），以「已准入数」反推 AIMD 初始容量下界；失败回退经验初值不阻断启动；`capacityProbe.{enabled,requests,timeoutMs,intervalMs,model}`（默认 false：boot 期外部副作用交运维显式开启）。
- `src/gateway/dedup.ts`（§29.4-14）：请求指纹去重窗口——2s 内字节级相同的**非流式**请求合并转发（只合并在途不缓存结果，§1.4 红线）；可共享终态 = ok/客户端错误/429 原样字节，失败 fail 放 follower 落回普通路径；`dedup.{enabled,windowMs}`。
- **Retry-After 协调三态**（§19/§5.12）：429 消化从「吸收上限耗尽即透传」重写为 absorb（预算内重排队）→ park（预算耗尽且队列水位 < `queueFullRatio`(默认 0.9)，notBefore 冷却门排队消化，节流 clamp(上游头, 500ms, 30s)）→ passthrough（队列将满才 surface，Retry-After ≥ max(上游头, 熔断剩余冷却)）。
- **自适应 deadline 精细化**（§5.2）：watchdog 豁免窗从固定 +1000ms 改为 `max(1000, (waves−1)×E + max(0, E−在途已耗均长))`（位置感知 × 在途剩余，仍豁免一次、受 T1 硬顶封顶）；新增 `deadlineMode: fixed|adaptive`（默认 adaptive）——fixed 为 §4.1 对照模式（平直到期即杀、不做豁免，E4 验收开关），admin 热切键 `queueDeadlineMode`。
- `reserveSlotForHigh`（§18，默认 false）：high 队列非空时扣留 1 slot 只放行 high，不阻塞 high、不消费资源。
- per-identity 轮询核对：DRR 键 = identityOf 档位键（B 档退化为前缀类粒度）核对成立，新增 `identityDispatchSnapshot()` 遥测 getter；§5.13 完整重试策略（抖动 ±25%/Retry-After 下限/>120s 直通/per-upstream 码集）核对齐全并锁行为单测。

**身份与遥测面（B3/B4/C10，`docs/telemetry-notes.md` 有字段契约）**
- `src/gateway/usage-adapter.ts`（B4，§5.11/§17）：usage 字段适配层——DeepSeek 扁平（`prompt_cache_hit/miss_tokens`）/ OpenAI 嵌套（`prompt_tokens_details.cached_tokens`）/ Anthropic / 无缓存字段 / 流式两形态（finish chunk 与空 choices usage chunk）→ canonical `{input, output, cacheRead, cacheWrite}`；累积快照逐字段取 MAX 不取 SUM。
- `src/gateway/events.ts`：网关进程内类型化事件流（usage/admission/status429/circuit/dedup/cache 六类，订阅方异常隔离）——P8 宿主事件总线的地基（P8 才桥接，边界见 notes）；AuditLog/IdentityLedger/CacheTelemetry 均为其订阅方。
- `src/gateway/identity-ledger.ts`（B3 完整消费）：档位分布、per-identity requests/admitted/queueTimeout/**absorbed429/parked429/passthrough429**/tokens、在途/排队（E5 公平验收数据源）、top-16 有界视图。
- `src/gateway/cache-telemetry.ts`（C10 提前落地）：10s×30 桶 5 分钟环形命中率时序（usage cacheRead + `x-sim-cache` 头双源），骤降检测（掉幅 >0.5 且样本 ≥8 可配）→ `CACHE_DROP_ALERT` 审计 + `snapshot.cache.alerting`。
- `statsSnapshot()` 新增顶层 `identities/usage/cache` 与 `upstreams.<id>.{usage,cache,probe}`（既有字段一个未少）；status429 事件按三态各就各位（absorbed/parked 在 absorb429 内、passthrough 在 gateway 实际透传时）。

### 验证（2026-10-10）
- 断言全量 **155**：selfcheck 16 + smoke 27 + node:test 112（p2 36 + p2b 41 + telemetry 35）；合并冲突解决后全绿（B4 字段适配实测夹具 = M1/M2 抓包原样）。
- **E2–E10 测试床基线执行完成**（agentos-sim `reports/E2-E10-RUNLOG.md`，复跑后 **12 PASS** / 1 已知残余 / 1 预期 BLOCKED）：E2-a~d、E3-a/b/d/e、E4、E5、E7+扩展（Gate2 单帧 + PRIMITIVE_BROKEN）、E8（standalone）、E9、E10 PASS。两处 FAIL 根因定位并修复复跑转 PASS：**E5**（测试床会话头补 `x-deepseek-harness-session-id`——网关 identityOf 头档消费字段；B P95 2984→1477ms）、**E4**（`deadlineMode` 对照开关 + T1=135s：fixed 相位平直杀复现波次反例、adaptive 零误杀、watchdog 网关先杀）。E3-c（速率域 429 的 Retry-After ≤1.5s 落入并发域启发式误减 sem）为 §31 已声明的 M7 前残余风险，维持归因记录。

### 变更
- **TS 迁移**：全部实现从手写 JS 移植为 strict TypeScript（`src/*.ts`，nodenext/ES2022）——`src/` 为事实来源，`lib/` 为 tsc 编译产物且照常入库（**挂载零构建不变**）。行为保持移植：37 项既有断言（selfcheck 15 + smoke 22）全绿，导出名/错误消息/JSON 形状不变；保留两处 P1 历史 quirk（`Unit` 读 `cfg.mode`、echo Map undefined 指纹键）。devDependencies 仅 `typescript` + `@types/node`（构建期），零运行时依赖不变。
- 新增 `src/types.ts`（配置/身份/错误/统计类型契约，按实现修订）与 `src/host-types.ts`（宿主 ctx 最小接口，不依赖 cordis 类型包）。
- `npm run build` / `typecheck` / `test:p2`；`npm test` = selfcheck + smoke + p2 单测（73 断言）。

### 新增（P2：三叶子模块 + 调度核心接入）
- `src/gateway/token-bucket.ts`（§5.6 + F13）：RPM 令牌桶，`tryTake()` 原子双条件桶半边；对称小 AIMD（速率域 429 减半 + floor + Retry-After 窗边界校准恢复）。
- `src/gateway/circuit-breaker.ts`（§5.7）：三态熔断（closed/open/half-open 惰性翻转、半开单探针、时间窗 + 20 样本窗双上限）；集成新增 `releaseAcquire()`（半开探测被桶拦截时归还探测位，防探针泄漏）。
- `src/gateway/aimd.ts`（§5.5）：三通道控制器——错误立即乘减 / 延迟通道（TTFT median + 积压增速双条件门控，窗口化结算）/ 成功连击扩容（notify 回调）；速率域信号委托令牌桶；sem 轨迹留痕。
- **调度核心接入**（`scheduler.ts`）：每 upstream 独立 bucket/circuit/aimd（§5.8「CPU 插槽」）；`pump()` 落地 §5.2 原子双条件（`busy < sem && circuit.tryAcquire() && bucket.tryTake()`，资源只在放行时消费、桶空退回队首）；`_p2Signal()` 替换 P1 双通道简版（熔断成败反馈：429/4xx 不反馈——负载与健康两条通道）；`onTick` 喂积压观测 + 兜底 pump（桶补币/熔断冷却是时间驱动）；`gateway.ts` `outcomeOf()` 附 TTFT（§5.5 采样口径：流式 TTFT / 非流式退化为总时延）；shadow 态三模块只遥测不拦路。
- 配置（§14 P2 键）：`rpm=240`、`rpmBurst=null(派生 C)`、`circuit={60s, 0.5, 30s}`；admin/config 热更白名单加 `rpm`（直达 `bucket.setRpm`）；`statsSnapshot()` 增 `bucket/circuit` 快照与轨迹尾（E3-c/d 数据源）。
- 测试：selfcheck 15→16（P2 配置默认值）、smoke 22→27（A6 桶/熔断遥测 + 场景 G：熔断 open→排队零转发→半开探针恢复，含状态机轨迹断言）、P2 单测 36 条——合计 79 断言全绿。
- `tests/p2/`：36 条 node:test 确定性单测（注入时钟），全绿；`docs/p2-spec.md`：API 契约 + 测试 ↔ 设计条款对照 + 集成坐标（D1–D13 实现决策）。
- `docs/kb-integration-notes.md`：dsh 官方知识库调研笔记（P3–P8 阶段宿主 API 备料，逐条标注来源）。

## [0.1.0] — P1 网关 MVP 框架（JS 版，已被 TS 版取代）

首版：项目骨架 + P1 网关内核（对应设计书 [DESIGN.md](DESIGN.md) §30-P1 与五步分解 ①–④ 全部 + ⑤ 插件壳）。

### 新增
- 网关内核（`lib/gateway/`，零 dsh 依赖，可脱离 DSH 独立运行）：
  - `routes.js`（B6）：`/<upstreamId>/v1/*` 路径寻址 + alias 注册表；`/v1/chat/completions` 为唯一调度端点，同 upstream 其余路径直通不占 slot（§5.10）。
  - `errors.js`（B5）：错误分类学 → HTTP 映射契约（§5.12），机器可读码头 `X-AgentOS-Error` + 结构化 body；`BACKPRESSURE` 以 429 + 大 Retry-After 让 dsh retry 主动放弃。
  - `scheduler.js`：信号量（busy < sem 原子放行）+ 三级队列默认退化 B 档 + 队列内 per-identity DRR 轮询 + starveN/aging 防饿死 + 自适应 deadline + `admissionTimeoutMs`（T1 硬顶）+ 指纹回声提级 + 429 吸收重排队（上限 2）+ AIMD 错误/成功双通道（延迟通道 P2）。
  - `retry.js`：Gate1/Gate2 状态机；指数退避 ±25% 抖动、cap 30s、Retry-After 下限、>120s 直通；重试不重新入队/不重新等桶（设计书 §5.13 v1.3-R1 条款）。
  - `proxy.js`：流式 pipe 透传、Gate1 提交纪律（非流式缓冲完整响应）、Gate2 单帧终态 SSE error、pendingSignal（客户端断开后继续 drain 上游）、`killAfterMs`、请求/响应体上限、SSE 旁路抽头（TTFT/usage 嗅探）。
  - `gateway.js` + `stats.js`：单例探活（health 端点 + EADDRINUSE 二次探活）、graceful drain、self-health（loop lag/RSS/chunk 耗时）、fail-open、`/scheduler/stats|self` 与 `admin/config|drain` 路由、ndjson 审计。
  - `index.js`：`createGateway()` 组装面 + standalone CLI 入口（`gateway.standalone`）。
- 插件壳 `lib/index.js`：Config 默认值合并（§14 全表）、启动网关、`/agentos/doctor` 路由、dispose 优雅停机。
- `scripts/selfcheck.mjs`（离线断言，含「总尝试 ≤6」不变量机检）与 `scripts/smoke-gateway.mjs`（内嵌 mock，五场景冒烟）。
- `lib/console.js` / `mem.js` / `events.js`：P4/P6/P8 阶段占位说明。

### 阶段说明
- P1 已含：信号量排队、watchdog、透传、透明重试、错误映射、单例、直通、优雅停机、self-health、loop 预算、standalone 开关、shadow/enforce 双态（shadow = sem ∞ 纯代理 + 全遥测）。
- P2 起：令牌桶、熔断、AIMD 延迟通道、identityOf 头档消费（M3 定版）、完整 tap/注入（B4）。
- P2.5 起：多 upstream 亲和绑定、big.LITTLE、任务管理器 UI（P5）。
