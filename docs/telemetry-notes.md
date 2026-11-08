# telemetry-notes.md — 遥测层设计与字段契约（B3 完整消费 / B4 usage 适配 / C10 缓存遥测 / P2.5 多 key 视图）

> 2026-10-10，P2（`feat/b3b4-telemetry` 分支）。本文是 B3/B4/C10 三项的实现笔记与
> 字段契约表：usage 字段适配映射表、事件清单、C10 数据结构、statsSnapshot 新增字段
> 一览（E3-c/d/E5/E6 验收断言数据源）、与 P8 事件总线的衔接 seam。
> 事实来源：DESIGN.md §5.3 / §5.11 / §10-11 / §14 / §16-17 / §29.2-B3/B4 / §29.3-C10；
> 实测数据：`agentos-sim/m-results/M1.raw.json`、`M2.raw.json`（M1-M6-results.md）。

---

## 1. B4 usage 字段适配层（src/gateway/usage-adapter.ts）

### 1.1 canonical 形状与语义

```ts
interface CanonicalUsage {
  input: number | null      // 全价输入 tokens（未命中缓存部分；账单「重算输入」口径）
  output: number | null     // 补全 tokens（含 reasoning——实测 reasoning 已计入 completion_tokens）
  cacheRead: number | null  // 缓存命中输入 tokens；无缓存字段 = null（未知，非 0）
  cacheWrite: number | null // 缓存写入（Anthropic 形态独有；两家 chat completions 均无）
  total: number | null      // 上游自报总数（对账用；缺失时 input+cacheRead+output 兜底）
}
interface UsageMatch { usage: CanonicalUsage; vendor: UsageVendor }
type UsageVendor = 'deepseek-flat' | 'openai-details' | 'openai-plain' | 'anthropic' | 'unknown'
```

### 1.2 字段适配映射表（夹具 = M1/M2 实测原样）

| 输入形态 | 识别依据（优先级从高到低） | input | cacheRead | cacheWrite | vendor | 实测出处 |
|---|---|---|---|---|---|---|
| DeepSeek 扁平 | `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 在场 | `prompt_cache_miss_tokens`（缺失则 `prompt−hit`） | hit | null | `deepseek-flat` | M1 req0/2/3；M2 req1-2 |
| Anthropic | `cache_read_input_tokens` / `cache_creation_input_tokens` 在场 | `input_tokens`（天然不含缓存，原样） | cache_read | cache_creation | `anthropic` | 顺带支持（两家实测无此形态） |
| OpenAI/智谱嵌套 | `prompt_tokens_details.cached_tokens` 在场 | `prompt_tokens − cached_tokens`（OpenAI 语义 prompt **含** cached） | cached | null | `openai-details` | M1 req4-8（ZAI glm-5.3-flash）；DeepSeek 响应同时携带扁平+嵌套，扁平优先 |
| 无缓存字段 | 有 `prompt_tokens`/`completion_tokens` | `prompt_tokens`（保守按全价记账） | **null（未知）** | null | `openai-plain` | smoke/mock 形态 |
| 不可用 | 无任何可识别数字字段 | — 归一为 `null`，调用方计 **usage_absent**（可告警不崩溃，§5.11-3） | | | | |

要点（全部有实测背书，DESIGN §17 矩阵）：

1. **两家 usage 默认必交付**（流式附 finish chunk、非流式必含）→ 抽头纯旁路即可取数，
   注入（`usageInjection`）默认 off 不影响取数。
2. **流式交付形态两种都兼容**（解析在 SseTap，不在本模块）：①两家真实形态 = usage 附在
   **非空 choices 的 finish chunk**；②OpenAI include_usage 规范形态 = **空 choices** 的
   usage chunk。见 `SseTap.offerUsage`。
3. **DeepSeek：`prompt_tokens = hit + miss`**（M2 实测 949 = 768 + 181）→ canonical
   `input` 取 miss（全价口径）；`total_tokens` 自报 950 = 949 + 1。
4. **智谱：无 `prompt_cache_hit_tokens`**，只有嵌套 `cached_tokens`；`reasoning_tokens`
   已计入 `completion_tokens`（M1：completion 16 / reasoning 16 / total 41 = 25+16）→
   output 不再额外加 reasoning。
5. **流式累积快照合并取 MAX 不取 SUM**（`mergeUsage`，§17：SUM 会把 prompt 算两遍——
   HiveMind 真实 bug）。已知边界：逐字段 MAX 对「同流内中途才出现缓存字段」的混合形态
   会保守高估 input（取的是无缓存帧的全价值）——保守高估对预算/对账是安全侧，真实单流
   内形态稳定不受影响。

### 1.3 接入点（proxy.ts，两处旁路 + 一处挂载）

- **流式**：`SseTap._line` → 每帧 `usage` 喂 `offerUsage`（原样存 `usage` 向后兼容 +
  MAX 归一存 `canonical`）。
- **非流式**：`forwardOnce` 非流式 `end` 处，2xx JSON 体 `obj.usage` 喂 `offerUsage`
  （try/catch，解析失败不影响转发）。
- **挂载**：`finish` 时 `kind === 'ok'` 把 `tap.canonical` 写到请求卡 `item.usage`、
  `x-sim-cache` 头写到 `item.simCache`——scheduler.leave 的事件面从这里取数。
- mock 旁路头：上游响应 `x-sim-cache: HIT|MISS` → `SseTap.simCache`（C10 数据源之二，
  真实上游无此头恒 null）。

---

## 2. 网关进程内事件流（src/gateway/events.ts）

### 2.1 边界声明（重要）

**这是网关进程内的轻量类型化 emitter，不是 P8 本体。** P8 的 `agentos.events`
（中断向量表：pendingSignal / console notify / mem 回收，预算管理与 usage 对账，
`src/events.ts`——v0.20.7 结构批后为 `src/governance/events.ts`）**✅ 已落地**（legacy P5/v0.10.0 桥接线——宿主三桥已挂，BUS_CHANNELS 八频道；本段为历史 spec，销账注 2026-11-06）；桥接器形态如原文所述把本事件流转发进宿主总线。**事件载荷
形状（`GatewayEventMap`）即桥接契约**，已随本次定版保持稳定。`dedup` 事件当前无
生产者（P2 去重窗口 §29.4-14 落地时接入，类型先定、事件面不再变）。

### 2.2 事件清单

| 事件 | 生产者（hunk 位置） | 载荷要点 | 消费者 |
|---|---|---|---|
| `usage` | scheduler `_leaveEvent`（每 ok 请求恰一条） | id/upstream/identityKey(哈希)/identityMode/stream/usage(canonical)/usagePresent/vendor/ttftMs/simCache | IdentityLedger、CacheTelemetry、AuditLog(USAGE 行) |
| `admission` | scheduler enter/`_timeout`/`_leaveEvent` | action: `queued`/`admitted`(queuedMs)/`timeout`(code)/`backpressure`/`left`(outcome)；identityKey/identityMode | IdentityLedger |
| `status429` | scheduler absorb429 / `_leaveEvent`(透传) | action: `absorbed`(domain='unclassified'，已分类域见审计 429_ABSORB 行)/`passthrough`(domain=classify429)；attempt/retryAfterMs | IdentityLedger |
| `circuit` | scheduler onTick（熔断三态 diff，trace 尾 why） | upstream/from/to/why | AuditLog(CIRCUIT 行) |
| `dedup` | （无生产者，P2 去重窗口预留） | fingerprint/merged | — |
| `cache` | CacheTelemetry | kind: `observe`(source/hit/cachedTokens/promptTokens/identityMode) / `alert`(dropRatio/baselineRate/recentRate/samples/detail) | AuditLog(仅 alert → CACHE_DROP_ALERT 行) |
| `cache_migrate` | （P2.5 池路由生产，类型先行） | t/pool/key8/from/to/why（计数口径 = 亲和绑定变更，疏散不计入，§7） | CacheTelemetry（迁移计数/环形时序/CACHE_CHURN） |
| `cache_churn` | CacheTelemetry（P2.5 增补） | pool/windowCount/threshold/windowMs/count/detail（滑动 5min 窗同池迁移超阈，上升沿去抖） | P8 桥接 / sentinel |

纪律：同步分发、订阅方异常逐个隔离；载荷只含哈希身份键 / upstream id / 数字——
**永不携带** API key、Authorization 头、提示词与补全内容（§14.2）。

### 2.3 订阅拓扑与 AuditLog seam

```
scheduler（6 处单行 hunk，emit）
   └── GatewayEvents（进程内）
         ├── IdentityLedger.attach   ← admission / status429 / usage（B3 记账）
         ├── CacheTelemetry.attach   ← usage（C10 时序 + 骤降告警）
         └── AuditLog.followEvents   ← usage/circuit/cache（B4/C10 审计行）
```

**seam（唯一妥协点）**：`AuditLog` 在 gateway.ts 构造、`GatewayEvents` 在
LlmScheduler 构造，而 gateway.ts 归并行工作流所有 → 订阅挂在 `handleAdmin`
（stats.ts，首个管理面请求惰性 followEvents，幂等）。后果：**首个管理面请求之前
的 usage/circuit 事件不产生审计行**（statsSnapshot 的 usage 环形与 cache 时序不受
影响——它们在 scheduler 内全量记账）。P8 组装时把 `audit.followEvents(scheduler.events)`
一行挪进 createGateway 即全量覆盖。

---

## 3. B3 identityOf 完整消费（src/gateway/identity-ledger.ts）

identityOf 三档（explicit > header > prefix，route 兜底）本身不动（scheduler.ts，
归 A）；本次把身份**消费**起来：

- **档位可见**：`statsSnapshot.identityModes`（既有，入队口径）+ `identities.modes`
  （台账到达口径，含被 backpressure 拒绝的请求——两处数字可差被拒数）。
- **per-identity 记账**（键 = identityOf 哈希摘要，`ext:/hdr:/pfx:/rt:` + sha256[:16]，
  台账**永不出现**身份原文，§5.3 工程卫生）：requests / admitted / queueTimeout /
  admissionTimeout / backpressure / absorbed429 / passthrough429 / outcomes 分布 /
  tokens（B4 canonical 累计）/ usageAbsent。
- **公平可见性**（§25-E5 验收数据源）：per-identity `inFlight`（admitted−left，每个
  dispatched 请求恰一次 leave 保证平衡）与 `queued`（快照时扫描 scheduler 队列实时值）。
- **有界**：top-N 视图按请求数前 16；台账容量 1024，超限按 lastSeen 最旧驱逐。

**衔接 seam（本次不实现）**：任务管理器归因 UI / 选择性 pendingSignal / 亲和绑定属
P4/P2.5——数据已备好：`identities.top[]`（每身份行 = 任务管理器一行的数据源）+
`usage` 事件（实时流）+ `admission` 事件（限流红灯 SIGXCPU 的触发源，§10.2）。
P4 的选择性中断需要 identityKey → pendingSignal 映射，在 scheduler 侧另行建（消费
同一 identityKey 命名空间，无需改本模块）。

---

## 4. C10 缓存遥测（src/gateway/cache-telemetry.ts）

### 4.1 数据结构（有界环形时序）

```
per-upstream / per-identity-class(档位) 各一套 BucketRing：
  bucketCount=30 × bucketMs=10s = 5 分钟窗（§14 cacheTelemetry 可配）
  每桶：{ samples, hits, cachedTokens, promptTokens }
  写入：period = floor(t/bucketMs)；同桶跨期写入自动清零（环形滚动）
命中率：主口径 = cachedTokens/promptTokens（token 加权，DeepSeek 按 64-token 块计，
  §16-M6）；无 token 分母（仅 x-sim-cache 头源）退化为 hits/samples；都无 → null。
样本判定：usage 带 cacheRead 字段（≠null）或带 x-sim-cache 头才入样；完全无缓存
  信号的响应（openai-plain 且无头）不入样、不稀释命中率。
骤降检测（每次样本后评估 + 快照惰性复评）：
  近窗（3 桶）命中率 < 前窗（6 桶）× (1 − dropRatio 0.5) 且近窗样本 ≥ minSamples 8
  → alert（sticky-but-self-clearing：条件不成立即自灭，count 留痕）
  → cache alert 事件 + AuditLog `CACHE_DROP_ALERT` 行 + snapshot.cache.alerting
命中率骤降 = 亲和坏了或上游缓存策略变了（§11 sentinel 告警源）。
```

### 4.2 验收用途

- **E6（P2.5 亲和验收）持续化**：`snapshot.cache.byIdentityClass[mode]` 给「头档 vs
  前缀档」命中率对比——头档可用后同会话命中率应显著高于前缀档（F7 塌缩对照）；
  per-upstream 时序为 CACHE_MIGRATE 计数持续化预留落点（迁移 = upstream 维度命中率
  骤降的自然特例，告警面已就位，迁移专用计数在 P2.5 补）。
- `snap.cache.alerting` / `upstreams.<id>.cache.alert` = sentinel 轮询的告警标志。

---

## 5. statsSnapshot 新增字段一览表（只增不减；旧消费者不炸——新段全部新增键）

### 5.1 顶层新增（`GET /scheduler/stats`，Bearer 鉴权不变）

| 字段 | 类型 | 语义 | 验收用途 |
|---|---|---|---|
| `identities` | `IdentitiesSnapshot`（optional） | B3 身份台账段 | E5 |
| `identities.modes` | `Record<IdentityMode, number>` | 档位计数（到达口径，含背压拒） | §5.3「档位全链路可见」 |
| `identities.top` | `IdentityView[]`（≤16） | 按请求数前排身份：key(哈希)/mode/requests/admitted/queueTimeout/admissionTimeout/backpressure/absorbed429/passthrough429/outcomes/inFlight/queued/tokens{input,output,cacheRead,cacheWrite}/usageRequests/usageAbsent | **E5**（DRR 公平：各身份 admitted 比例、inFlight/queued 实时）；P5 任务管理器行数据源 |
| `identities.tracked` | `number` | 台账活跃身份数（≤1024） | 桶爆炸哨兵 |
| `usage` | `UsageSnapshot`（optional） | B4 归一 usage 段 | E3-c/d 对账 |
| `usage.upstreams.<id>` | `UpstreamUsageTotals` | inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens/totalTokens/requests/usageAbsent | P8 预算/对账地基 |
| `usage.recent` | `UsageRecentEntry[]`（≤32，新→旧） | t/id/upstream/identityKey/identityMode/vendor/input/output/cacheRead/usagePresent | 逐请求对账抽查 |
| `cache` | `CacheSnapshot`（optional） | C10 缓存遥测段 | **E6** |
| `cache.windowMs/bucketMs/bucketCount/dropRatio/minSamples` | `number` | 时序参数回显 | 配置核对 |
| `cache.upstreams.<id>` | `CacheUpstreamView` | hitRate/samples/hits/cachedTokens/promptTokens/recentHitRate/recentSamples/alert{active,since,count,detail} | **E6**（命中率时序）、sentinel 告警 |
| `cache.byIdentityClass.<mode>` | `{hitRate,samples,hits,cachedTokens,promptTokens}` | 档位命中率（头档 vs 前缀档对照） | **E6** 亲和验收 |
| `cache.alerting` | `string[]` | 告警中 upstream 列表 | sentinel |

### 5.2 `upstreams.<id>` 内新增（optional）

| 字段 | 类型 | 语义 |
|---|---|---|
| `usage` | `UpstreamUsageTotals` | 同 `usage.upstreams.<id>`（就近消费） |
| `cache` | `CacheUpstreamView` | 同 `cache.upstreams.<id>` |

既有字段（busy/sem/queues/aimdTrack/stats/bucket/circuit/circuitTrace/bucketTrace/
identityModes/queuedP50Ms/queuedP95Ms/inFlight/draining/uptimeMs）**一个未动**——
smoke 27 断言全绿即回归验证。

### 5.3 审计 ndjson 新行种（scheduler.ndjson）

| kind | 触发 | 字段 |
|---|---|---|
| `USAGE` | 每 ok 请求（usage 事件） | id/upstream/identityKey/identityMode/stream/vendor/usagePresent/input/output/cacheRead/cacheWrite/total/ttftMs/simCache |
| `CIRCUIT` | 熔断三态迁移 | upstream/from/to/why |
| `CACHE_DROP_ALERT` | 命中率骤降 | upstream/dropRatio/baselineRate/recentRate/samples/detail |

（cache observe 不落行——时序在 statsSnapshot；REQUEST/429_ABSORB/GATE1_RETRY/
PRIMITIVE_BROKEN 等既有行种与格式未动。）隐私：全部行种只含哈希身份键/数字，
**永不落 key / Authorization / 提示词与补全内容**（§14.2）。

### 5.4 配置新增（normalizeConfig，热更语义见 §14.3——本组键随 Config 整表热读）

| 键 | 默认 | 语义 |
|---|---|---|
| `cacheTelemetry.bucketMs` | 10000 | 时序桶粒度 ms |
| `cacheTelemetry.bucketCount` | 30 | 桶数（→ 5 分钟窗） |
| `cacheTelemetry.dropRatio` | 0.5 | 骤降阈值（相对前窗掉幅比例，0<r<1） |
| `cacheTelemetry.minSamples` | 8 | 近窗最小样本数（防小样本误报） |

## 6. 与 P8 事件总线的衔接 seam（汇总）

1. **桥接点**：P8 实现 `agentos.events`（src/events.ts——v0.20.7 结构批后为 src/governance/events.ts，✅ 已落地 2026-10 系列）后，写一个桥接器订阅
   `scheduler.events` 六类事件 → 宿主总线；`GatewayEventMap` 载荷即桥接契约，已定版。
2. **audit 直连**：`handleAdmin` 里的惰性 `audit.followEvents(...)` 挪到 createGateway
   构造期（一行，gateway.ts 归属方执行），消除「首个管理面请求前无审计行」的窗口。
3. **预算管理（P8-2）**：数据源 = `usage` 事件流（或等价轮询 `usage.upstreams`）——
   canonical 口径（input/output/cacheRead 分列）已按账单语义归一，无需再适配。
4. **usage 对账（P8-4）**：`USAGE` 审计行 × 请求 id 已含 upstream/vendor/total——
   「上游已计费但 dsh 没收到结果」的逐条对账以 `REQUEST`（交付状态）+ `USAGE`
   （上游口径）两行 join 即可。
5. **per-identity 命名空间**：P4 选择性中断 / P5 归因直接消费 `identityKey`（哈希摘要）
   与 `identities.top`；映射回 dsh sessionId 需 P4 侧建表（头档时可用
   `x-deepseek-harness-session-id` 原文 → 哈希 对照，网关侧不存原文）。

---

## 7. P2.5 多 key 故障轮转：per-key 字段契约（2026-10-10，`feat/p25-multi-key`）

> 实现落点：`src/gateway/keys.ts`（KeyPool 状态机，本文件与该模块互为字段契约的
> 双向注释）+ `routes.ts` 归一化 + `scheduler.ts` settle 归属与 sem 回写 +
> `proxy.ts` Gate1 轮转。设计依据：DESIGN §29.4-15 / §14.2 / §5.5 / §5.13。

### 7.1 配置与归一化

| 键 | 形状 | 语义 |
|---|---|---|
| `upstreams[].apiKeyEnvs` | `string[]`（≥1 项，非空字符串） | 与现状 `apiKeyEnv` 并存；归一化 `keys = apiKeyEnvs ?? [apiKeyEnv]`（UpstreamRegistry 落地）。**变量名-only**（§14.2） |
| `keyReviveAfterMs`（暂不入 §14.4） | `number`（默认 60000） | failed 后复活冷却窗；测试在 normalizeConfig 产物上就地注 `cfg.keyReviveAfterMs = 300`（同 `cfg.port` 就地改写模式）。合并后由总架构师决定是否转正进 §14.4 对照表 |

归一化规则（UpstreamRegistry）：数组项过滤为非空字符串；**部分** key env 缺失/为空 →
该 key `disabled`、upstream 照常启用（记入 `registry.disabledKeys`，启动时逐条写
`KEY_DISABLED` 审计）；**全部**缺失 → 维持现状语义整 upstream 拒启（`disabled`
map，`missing-api-key-env`，不静默降级为匿名转发——会把 401 误报成上游故障，§14.2）。
`UpstreamEntry.apiKey` = 首个**可用** key，passthrough（§5.10）/fail-open/容量探测
（§29.4-13）等无轮转路径继续消费单值字段。

### 7.2 运行时与轮转语义（契约速查）

- **per-key 状态**：`{ envName, state: 'active'|'failed'|'disabled', fails, aimd }`——
  AIMD 每 key 独立实例；sem/令牌桶/熔断/队列保持 per-upstream 共享（key 不分流并发）。
  Unit 可用 key ≥2 才建 KeyPool；**单 key upstream 恒 null，全链路退化现状**
  （unit.aimd 即唯一 key 的控制器——首个可用 key 直接复用该实例，aimdTrack/探测
  回填/热更语义逐位不变）。
- **选 key**：每次转发尝试前，active 中 `aimd.sem` 最大者（严格大于 ⇒ 同值取列表序）。
- **故障轮转触发面（仅两类，无负载轮转/定期轮转）**：① HTTP 401/403 → 该 key
  `markFailed`，立刻换 key 在本次 Gate1 窗口内重试（计入 Gate1 尝试数，无退避）；
  ② per-key 429（并发域）且该 key aimd 已到地板且存在其他 active key → 乘减先就地
  落账该 key，换 key 立即重试。5xx/网络错误**不轮转**（upstream 级故障，走既有
  Gate1/熔断/AIMD 路径），settle 照常归属当前 key 的 aimd。
- **401/403 的 Gate1 提交纪律适配**：多 key 时 `forwardOnce` 收
  `holdClientErrorStatuses: [401,403]`——这些非流式响应**不向客户端提交**
  （`result.held=true`），交还循环换 key；轮转耗尽由 `flushHeld` 首次提交（客户端
  只见一次写入）。单 key 不注入 hold ⇒ 4xx 立即透传（现状不变）。
- **复活**：仅当无任何 active key 且距 `failedAt` 满冷却窗 → `fails=0` 回 active
  （惰性判定于 pick()；有 active 在时 failed key 不复活、不参与负载分摊）。
- **全灭快速失败**：pick() → null → `key-exhausted` 结果 → 网关回
  **503 UPSTREAM_UNAVAILABLE** + `retry-after` = 距最近复活点（秒上取整），
  未触上游；`LeaveOutcome` 新增 `{ kind: 'key-exhausted' }`（无 AIMD/熔断信号）。
- **unit.sem 口径（§29.4-15 明文）**：`unit.sem.current = 各 active key aimd.sem 的
  最大值`（最乐观键决定准入；`Unit.semTarget()`）；单 key 退化即 `unit.aimd.sem`。
  全灭窗口期 → minC 保守下限（准入不锁死，快速失败仍需 slot 流转）。
- **settle 归属**：AIMD 信号（成功样本/并发域 429/速率域委托/超时/非拥塞失败）写给
  `item.keyEnv`（proxy 每次尝试前落卡）对应的 key 控制器；熔断器与 serviceMs 保持
  per-upstream（5xx 是 upstream 级健康信号）。429 的域归因与 Retry-After 三态协调
  （absorb/park/passthrough）逻辑零改动。

### 7.3 statsSnapshot 新增字段（只增不减）：`upstreams.<id>.keys?: KeySnapshotEntry[]`

| 字段 | 类型 | 语义 |
|---|---|---|
| `keys[].env` | `string` | **环境变量名**（§14.2：绝不出现 key 值） |
| `keys[].state` | `'active' \| 'failed' \| 'disabled'` | per-key 三态 |
| `keys[].fails` | `number` | 累计故障数（401/403 每次 +1；复活清零） |
| `keys[].sem` | `number` | 该 key AIMD 当前 sem；disabled 恒 0 |

单 key upstream：`keys` 恰 1 项且恒 `{ state: 'active', fails: 0, sem: unit.aimd.sem }`
（退化视图，供消费方统一读取）。
`upstreams.<id>.aimdTrack`（既有字段）：多 key 时 = **主 key（首个可用 key）**控制器
的轨迹；全 key 视图在 `keys[].sem`（若需逐 key 完整轨迹再扩 `keys[].trace`，本期不加分
——只增不减纪律下的留白）。

### 7.4 审计 ndjson 新行种（scheduler.ndjson）

| kind | 触发 | 字段 |
|---|---|---|
| `KEY_FAILOVER` | 401/403 标 failed 换 key；429 地板换 key | `id`/`upstream`/`from`(env 名)/`to`(env 名，无替代为 null)/`status`(401\|403\|429) |
| `KEY_DISABLED` | 启动时发现部分 key env 缺失/为空 | `upstream`/`env`/`reason:'missing-or-empty-env'` |
| `KEY_POOL_EXHAUSTED` | 全部 key failed 且在冷却窗内（快速失败前） | `id`/`upstream`/`reviveAfterMs` |

隐私（§14.2）：三行种只含环境变量名/请求 id/数字，**永不落 key 值/Authorization**。

### 7.5 测试端口段与文件

`tests/p25/`（node:test，针对 lib/ 编译产物；`npm run test:p2` glob 已收入）：
`keys-pool.test.mjs`（22000 段声明，纯单元注入时钟）、`failover.test.mjs`
（22100–22199）、`perkey-aimd.test.mjs`（22200–22299）、`keys-stats.test.mjs`
（22300–22399）。网关端口 = 段内随机（防并行测试文件碰撞 → client 模式串线），
假上游 `listen(0)` 与既有测试同款。

---
---

## 8. C10 迁移计数消费（P2.5 增补，cache-telemetry.ts）

> 2026-10-10，`feat/p25-telemetry`。事件契约与测试床对齐口径见 agentos-sim
> `CONTRACT.md` v1.2 §5.1.3（E6 验收的网关侧数据源）。

### 8.1 事件与数据结构

- **输入**：`cache_migrate` 事件（P2.5 池路由生产，events.ts 类型先行——生产者合并前
  消费面已就绪，同 `dedup` 先例）。载荷 `{ t, pool, key8, from, to, why }`；计数口径 =
  **亲和绑定变更**（前缀漂移重绑 / 升级迁移），**有界负载临时疏散不计入**（否则 E6
  稳态零迁移判据 `E6C.steady_migrations_zero` 不成立）。
- **记账**（per-pool，有界）：只增 `total` + 每池最近 32 次迁移环形时序（新→旧，
  `maxRecentMigrations` 可调）；池数 ≤ 8（超限驱逐最旧池）。
- **CACHE_CHURN 告警**（形状与去抖仿 CACHE_DROP_ALERT）：滑动 5min 窗
  （`churnWindowMs`）内同池迁移次数 > `churnThreshold`（默认 10，构造参数可配）→
  发 `cache_churn` 事件（上升沿恰一次；窗口滑出自恢复，可再触发，`count` 留痕）。
  两阈值本轮走 CacheTelemetry 构造参数（normalizeConfig 未加键——热改需经
  scheduler.ts 组装面，属池路由分支领地；默认值对 E6/生产均保守够用）。

### 8.2 出口（只动 cache-telemetry 自己的 getter 与 snapshot 一处组装）

```
snapshot().cache.migrations:
  total                 全池累计迁移数（= Σ pools.*.total，E6 CACHE_MIGRATE 判据源）
  windowMs / threshold  告警参数回显
  churning              告警中的池列表（sentinel 快速面）
  pools.<pool>          { total, windowCount, recent[≤32 新→旧], alert{active,since,count,detail} }
```

scheduler.ts 的 `cache: this.cacheTelemetry.snapshot()` 挂载行**零改动**（视图随
snapshot 自动带出）；stats.ts 零改动。

**审计留痕（合并日增补，架构师）**：`AuditLog.followEvents` 已增跟 `cache_migrate`
→ `CACHE_MIGRATE` 行、`cache_churn` → `CACHE_CHURN` 行（载荷只有池名/key8/成员 id/
数字，§14.2 隐私纪律）——E6 验收观察项「迁移只在 stats/事件流可见」已闭环，sentinel
可直接审计检索迁移历史。测试：`tests/telemetry/cache-migrate.test.mjs`
（事件→计数、环形有界、阈值触发与去抖、窗口滑出恢复、跨池隔离）。

---

## 9. A2 影子模式遥测（src/gateway/shadow-telemetry.ts，新文件）

> 2026-10-10，`feat/p25-telemetry`。依据 DESIGN §29.1-A2（shadow = sem=∞ 纯代理 +
> 全遥测）与 §27-E15（真实并发轨迹 → 回写 §14 默认配置）。**输入为既有 admission
> 事件流，零新增 emit、零调度逻辑改动**（gateway.ts 挂载 ≤10 行，集中一处）。

### 9.1 采集面（shadow 态才挂载，enforce 恒 null 零开销）

| # | 数据 | 实现 | E15 用途 |
|---|---|---|---|
| ① | fan-out 分布 | 同 identityKey 5s 滑动窗到达数直方图，桶 1 / 2-4 / 5-9 / 10+；窗口过期惰性关闭分桶（静默期后读数即全量），开窗 ≤1024 防桶爆炸 | §14 baseConcurrency / burst 经验值 |
| ② | 前缀类塌缩率（F7 实测） | 滚动 256 请求窗内 prefix 档 identityKey 去重数 / 总请求数（趋 0 = 高度塌缩） | M3 定版前 F7 的连续观测 |
| ③ | 并发轨迹 | 每秒采样全局在途（`admitted−left` 推导 ≡ scheduler.inFlight），环形 300 点 ≈ 5 分钟 | C 经验值、sem 上限拍板 |
| ④ | loop tax | **只引用不重造**：`loopLagSource` 直通 SelfHealth 的 loopLagMs（§29.3-C9） | 插件形态 overhead 对照 |

到达口径 = admission 的 `queued` / `backpressure`（被背压拒绝的需求也算 fan-out 分母）；
在途口径 = `admitted` / `left`（每 dispatched 请求恰一次，计数恒平衡）。

### 9.2 挂载与出口

- 挂载（gateway.ts，≤10 行）：`mode === 'shadow'` 时 `new ShadowTelemetry({ shadow: true,
  loopLagSource: () => health.snapshot().loopLagMs }).attach(scheduler.events)`，挂
  `GatewayListenHandle.shadowTelemetry`；enforce 态恒 null（构造亦省）。dispose 随网关。
- 出口 `profile()`：纯数据快照（JSON 可序列化、深拷贝、读时惰性关窗），E15 报告直用；
  `shadow:false` 的实例（enforce 双保险）返回全空剖面。
- 测试：`tests/telemetry/shadow-telemetry.test.mjs`（分桶、窗口过期、塌缩率、环形有界、
  enforce 零采集、loop tax 引用、开窗防爆）。