# P2 叶子模块规格书：令牌桶 / 熔断器 / AIMD 三通道控制器

> 本文是 `src/gateway/{token-bucket,circuit-breaker,aimd}.ts` 三模块的 API 契约、
> 参数默认值、测试 ↔ 设计条款对照与集成接入坐标。机制语义的唯一事实来源是
> [`DESIGN.md`](../DESIGN.md)（§5.5 / §5.6 / §5.7 / §14 / §28-F13）；本文只回答
> 「签名长什么样、默认值多少、哪条测试验证哪条款、将来挂到哪里」。
>
> 三模块为调度内核**叶子模块**：互相之间零 import、不 import 仓库内其他模块、
> 零运行时依赖、只用 Node 内置；全部时间经构造参数注入时钟（`now?: () => number`，
> 默认 `Date.now`），无后台定时器（补币/恢复/状态翻转/窗口结算全为惰性判定），
> 单测完全确定（`tests/p2/`，node:test + node:assert/strict，零新依赖）。

---

## 1. API 契约

### 1.1 令牌桶 `TokenBucket`（`src/gateway/token-bucket.ts`，DESIGN §5.6）

RPM 维度限流，与并发信号量在 dispatch 处**串联（AND）**（§5.6；§5.2 原子双条件）。

```ts
class TokenBucket {
  constructor(opts?: TokenBucketOptions)
  get ratePerSec(): number            // 当前速率 tokens/s（§5.6 rate = RPM/60）
  get capacity(): number              // 桶容量 = burst
  get tokenCount(): number            // 对时后的当前令牌数（惰性补币，封顶 capacity）
  tryTake(n?: number): boolean        // 取 n（默认 1）枚；桶空 → false（排队语义在调用方）
  onRate429(input?: Rate429Input): void  // 速率域 429：对称小 AIMD（§5.5 F13，见下）
  setRpm(rpm: number): void           // 热更（§14.3 热更语义）；恢复封顶随之重置
  snapshot(): { ratePerSec, tokens, capacity }   // 对齐 types.ts UpstreamStats.bucket
  trace(): BucketTraceEvent[]         // 轨迹留痕（§5.5 F13「轨迹同样留痕」，E3-c 读这里）
}
```

**对称小 AIMD（§5.5 末段 F13）**，由 `onRate429({ retryAfterS })` 承载：

- **减半**：`rate ← max(rate × 0.5, rateFloor)`。`rateFloor` 默认 `1/60` tokens/s（= 1 RPM）。
- **窗边界校准恢复**：有 `Retry-After` 头 → 恢复点 = `now + Retry-After×1000`；
  无头 → 窗宽按「相邻两次速率域 429 的观察间隔」估计；无历史 → 退回 60s 默认窗
  （`rate = RPM/60` 的自然分钟窗）。到点恢复 = `rate ← min(rate × 2, initialRate)`
  （与减半对称的加倍，一步一窗）。
- 速率域 429 **不动 sem**（§5.5「RPM 型 429 一律给 sem 减半会误伤」）——归因判定
  在 retry 模块（classify429），本模块只消费归因结果。
- 轨迹事件 `why`：`init` / `rate-halved`（含 prevRate/windowMs/note）/ `rate-floor`（触底留痕）/ `recovered`。

### 1.2 熔断器 `CircuitBreaker`（`src/gateway/circuit-breaker.ts`，DESIGN §5.7）

```ts
class CircuitBreaker {
  constructor(opts?: CircuitBreakerOptions)
  get state(): 'closed' | 'open' | 'half-open'   // open→half-open 惰性翻转（冷却期满）
  tryAcquire(): boolean
  //   closed → true；open 且冷却未满 → false；open 冷却期满/half-open → 仅单探针 true
  onSuccess(): void   // 只对经 tryAcquire 放行的请求调用；half-open 探针成功 → closed+清窗
  onFailure(): void   // half-open 探针失败 → 立即重回 open（冷却重启）；
                      // closed 下记样本并判定：失败率 > failRatio 且样本 ≥ minSamples → open
  snapshot(): { state, openedAt, samples, failures, failureRatio }
  //   对齐 types.ts UpstreamStats.circuit（{ state, openedAt }）；openedAt 供调用方
  //   计算「冷却期 Retry-After = 剩余 openMs」（§5.12 retryAfterHeader）
  trace(): CircuitTraceEvent[]   // closed→open→half-open→closed 全迁移留痕（E3-d 读这里）
}
```

- 滑动窗口为「时间窗（windowMs）+ 容量窗（windowSamples）」双上限滚动：超龄淘汰 +
  超量挤最老。**判定口径：失败率严格大于 failRatio 才开闸**（§5.7「> 50%」）。
- **方向差异（§5.7 明示）**：HiveMind open 时 fail-closed（503 砸脸）；本方案 open
  时「**排队不转发**」（fail-closed 于上游、fail-open 于用户）——排队/重试语义由
  调用方实现，本模块只给 tryAcquire 判决与状态。open 期间的 onSuccess/onFailure
  反馈被防御性忽略（open 下没有放行，无可反馈对象）。
- half-open 单探针：`probeInFlight` 占位，探针结果（onSuccess/onFailure）直接定态，
  不走失败率判定。

### 1.3 AIMD 三通道控制器 `AimdController`（`src/gateway/aimd.ts`，DESIGN §5.5）

```ts
class AimdController {
  constructor(opts?: AimdOptions)
  get sem(): number          // 当前准入并发（整数）——控制器持闸门直接引用，直接 apply
  view(): { current, min, max, initial }   // 对齐 types.ts UpstreamStats.sem
  // 通道一（错误，立即生效）
  onConcurrency429(): void            // 并发域 429 → sem = max(minC, floor(sem×β))
  onTimeout(): void                   // 超时（T2 watchdog）→ 同上乘减
  onRate429(bucket?, retryAfterS?): void  // 速率域 429：不动 sem；委托 bucket.onRate429（F13）
  onNonCongestionFailure(): void      // 5xx/网络错误：不减（非拥塞信号），只断成功连击
  // 通道二（延迟，窗口化结算）
  recordBacklog(depth: number): void  // 队列积压观测（集成方周期性喂三队列总长）
  settle(): SettleResult               // 显式结算；窗界亦被任何公开调用惰性触发
  // 通道三（成功，计数）
  recordSuccess(latencyMs?: number | null): void
  //   延迟样本入窗 + 连击 +1；连击满 且 延迟达标 → sem=min(maxC, sem+1) + onExpand 回调
  applyLimits({ minC?, maxC? }): void // 热更（§14.3）；越界立即夹逼 + notify
  trace(): AimdTraceEvent[]           // sem 全程轨迹（形状对齐 P1 aimdTrack { t, sem, why }）
}
```

三通道语义（§5.5 定版）：

| 通道 | 触发 | 动作 | 备注 |
|---|---|---|---|
| 一（错误） | 并发域 429 / 超时 | `sem = max(minC, floor(sem×β))` 立即生效 | 连击清零；5xx/网络错误**不减** |
| 二（延迟） | 结算窗（settlementMs）内 TTFT **median** > latencyTargetMs **且** 队列积压增速为正 | 同上乘减 | **双条件门控**；仅延迟超标 → 只记日志容忍（trace `latency-tolerated`），防止与 429 通道互打架 |
| 三（成功） | 连续 successStreak 次成功 **且** 延迟达标（当窗 median ≤ L_target） | `sem = min(maxC, sem+1)` + `onExpand(newSem)` notify | 加性增双条件；L_target=null 时延迟门视为达标（§14 待 M9） |

采样口径（§5.5，由调用方与控制器共同保证）：

- 每**逻辑请求**一条延迟：流式 = 首次**成功**响应首个 content token 字节时刻 − 放行
  时刻（TTFT）；非流式退化为总时延。调用方算好传入 `recordSuccess(latencyMs)`。
- Gate1 窗口内被重试掉的失败尝试、错误帧、429 响应**一律不进控制器**（API 表面即
  边界：失败只走三个 failure 入口，不产生延迟样本）；`latencyMs=null` 也不入窗。
- 统计量 **median**（均值被长尾污染），偶数个取中间两数平均。
- 通道三延迟门需当窗 ≥1 条样本（无证据不得宣称延迟达标）；L_target=null 豁免。
- 结算窗内无样本 → 跳过判定仅翻窗（不推进 sem）。

`SettleResult`：`{ settled, medianMs, latencyOver, backlogGrowing, reduced }`。
积压增速为正 = 结算时刻最新 `recordBacklog` 观测 > 窗初观测（窗初在每次结算时翻新）。

---

## 2. 参数表（DESIGN 默认值）

### 2.1 TokenBucket（TokenBucketOptions）

| 参数 | 默认 | 出处 | 说明 |
|---|---|---|---|
| `rpm` | 240 | §14 `rpm: 240` | `rate = rpm/60` tokens/s |
| `burst` | `baseConcurrency`（4） | §14 `rpmBurst: null` = 派生默认；§5.6 `burst = C` | 桶容量即突发额度 |
| `baseConcurrency` | 4 | §14 `baseConcurrency: 4` | 仅 burst 为 null 时消费 |
| `rateFloor` | 1/60 tokens/s（=1 RPM） | §5.5 F13 `max(rate×0.5, floor)` 的 floor；**数值 DESIGN 未定死** | 防速率击穿到 0；见 §4 决策 D1 |
| `now` | `Date.now` | 实现约定 | 注入时钟 |

### 2.2 CircuitBreaker（CircuitBreakerOptions）

| 参数 | 默认 | 出处 | 说明 |
|---|---|---|---|
| `windowMs` | 60 000 | §14 `circuit.windowMs: 60000`；§5.7 正文「60s 窗口」 | 时间窗 |
| `failRatio` | 0.5 | §14 / §5.7「失败率 > 50%」 | **严格大于**才开闸 |
| `openMs` | 30 000 | §14 `circuit.openMs: 30000`；§5.7 正文「open 30s」 | §5.7 两处口径取 DESIGN 定版 30s，**不取** HiveMind 10s |
| `windowSamples` | 20 | §5.7 HiveMind 参照「20 样本窗」（唯一采纳项） | 容量窗 |
| `minSamples` | 5 | §5.7 未定死 | 开闸最小样本量，防单发偶发失败开闸；见 §4 决策 D2 |
| `now` | `Date.now` | 实现约定 | 注入时钟 |

> §5.7 两处口径对照：正文 = 60s 窗 / 0.5 / 30s（→ §14 配置默认）；括号内 HiveMind
> 参照 = 20 样本窗 / 50% / 10s 冷却 / 半开单探针。实现取**可配参数**：窗口同时受
> windowMs（时间）与 windowSamples=20（容量）双上限；阈值 0.5；冷却 30s（DESIGN
> 定版优先于 HiveMind 参照）；半开单探针采纳。与 `types.ts` 的 `CircuitConfig`
> （windowMs/failRatio/openMs 三键）对齐：windowSamples/minSamples 为模块级补充
> 参数，将来若要进配置表由集成者在 PR 里扩 `CircuitConfig`。

### 2.3 AimdController（AimdOptions）

| 参数 | 默认 | 出处 | 说明 |
|---|---|---|---|
| `minC` | 1 | §5.5 `minC=1` | 乘减下限（夹逼） |
| `maxC` | 8 | §14 `maxConcurrency: 8` | 扩容上限（夹逼） |
| `initialC` | 4 | §5.5「初始按经验填 4」 | 初始准入并发 |
| `beta` | 0.5 | §5.5 伪码 `floor(sem×β)` + P1 实现口径 ×0.5；**β 数值未单列配置键** | 乘减系数；见 §4 决策 D3 |
| `successStreak` | 20 | §14 `aimd.successStreak: 20`；§5.5「连续 20 次成功」 | 通道三连击阈值 |
| `latencyTargetMs` | null | §14 `latencyTargetMs: null`（待 M9 经验值） | 通道二判据 + 通道三延迟门；null = 通道二停用 |
| `settlementMs` | 5 000 | §14 `settlementMs: 5000`；§5.5「每 5s 墙钟」 | 通道二结算窗 |
| `onExpand` | 无 | §5.5「扩容 notify_all() 唤醒等待者」 | 扩容回调（含热更夹逼触发） |
| `now` | `Date.now` | 实现约定 | 注入时钟 |

---

## 3. 测试 ↔ 设计条款对照

运行：`npm run build && node --test "tests/p2/*.test.mjs"`（36 条全绿，约 0.1s，
零真实时间流逝——全部经注入时钟）。

### 3.1 `tests/p2/token-bucket.test.mjs`（10 条）

| 测试 | 验证条款 |
|---|---|
| rate = RPM/60：240 RPM → 4 tokens/s，按时间线性补币 | §5.6 `rate = RPM/60` |
| burst 派生：rpmBurst=null → capacity = baseConcurrency；显式 burst 覆盖 | §5.6 `burst = C`；§14 `rpmBurst: null` 派生语义 |
| 补币封顶：令牌数不超过 burst | §5.6 突发额度上限 |
| 速率域 429 → `rate ← max(rate×0.5, floor)`，不动桶容量 | §5.5 F13 对称小 AIMD 减半支 |
| floor：减半触底后不再下降（trace 记 rate-floor） | §5.5 F13 floor 子句 |
| Retry-After 窗边界校准：恢复点 = now + Retry-After，恢复 = ×2 封顶初始速率 | §5.5 F13「恢复按上游 Retry-After 给出的窗边界直接校准」 |
| 无头估计：按观察到的 429 间隔估计窗宽；无历史退回 60s 默认窗 | §5.5 F13「无头时按观察到的 429 间隔估计」 |
| 轨迹留痕：init / rate-halved / recovered 全记录 | §5.5 F13「轨迹同样留痕」 |
| tryTake 返回布尔（dispatch 原子双条件的桶半边） | §5.2 dispatch 原子双条件；§5.6「桶空则入队」（入队在调用方） |
| 热更 setRpm：速率立即生效，恢复封顶随之重置 | §14.3 热更语义 |

### 3.2 `tests/p2/circuit-breaker.test.mjs`（12 条）

| 测试 | 验证条款 |
|---|---|
| 初始 closed：一律放行 | §5.7 状态机初态 |
| 窗口失败率 > 50% → open（含恰好 50% 不开的严格大于边界） | §5.7「60s 窗口失败率 > 50% → open」 |
| 开闸最小样本量：窗口样本不足时不因 100% 失败开闸 | §5.7 未定死细节（§4 决策 D2） |
| open 时 tryAcquire 一律拒绝 | §5.7 方向差异：「排队不转发」由调用方实现，本模块只给判定 |
| openMs 冷却：30s 内保持 open，期满惰性翻转 half-open | §5.7「open 30s」→「half-open」 |
| 半开单探针：同刻只放行一个探针 | §5.7「half-open 放单探针」 |
| 探针成功 → closed：清窗重计，无历史包袱 | §5.7「探针成功恢复」 |
| 探针失败 → 立即重回 open，冷却重启 | §5.7 探针失败支路 |
| 窗口滚动（时间窗）：超龄样本滚出 | §5.7 滑动窗口语义 |
| 窗口滚动（容量窗）：超量淘汰最老 | §5.7 HiveMind「20 样本窗」采纳 |
| 快照与轨迹：snapshot 形状对齐 types.ts，trace 记录全状态迁移 | types.ts `UpstreamStats.circuit`；E3-d 验收读 trace |
| 配置默认值：无参构造 = §14（60s 窗 / 0.5 / 30s）+ 20 样本窗 | §14 `circuit.*`；§5.7 HiveMind 口径采纳范围 |

### 3.3 `tests/p2/aimd.test.mjs`（14 条）

| 测试 | 验证条款 |
|---|---|
| 默认值 minC=1 / maxC=8 / 初始 4 | §5.5 `minC=1, maxC=…`；§14 |
| 通道一（并发域 429）：`sem = max(minC, floor(sem×β))`，minC 夹逼 | §5.5 通道一 |
| 通道一（超时）：同样乘减 | §5.5 通道一「429 / 超时 → 乘减」 |
| 速率域 429 不动 sem：委托令牌桶（Retry-After 透传），委托留痕 | §5.5「RPM 型 429 不动 sem，收紧令牌桶」；F13 |
| 5xx/网络错误：不减 sem，只断连击 | §5.5「5xx/网络错误：不减（非拥塞信号）」 |
| 通道三：连续 successStreak 次成功 → +1 + notify 扩容回调，maxC 封顶 | §5.5 通道三；「扩容 notify_all()」 |
| 通道三 × 通道二联合门控：延迟不达标时连击满也不扩容 | §5.5「与通道三联合门控，双条件同时满足才 +1」 |
| 通道二双条件门控：median 超标 + 积压增速为正才乘减；缺一只容忍记日志 | §5.5 通道二双条件门控；「延迟小幅超标但队列稳定/下降时只记日志容忍」 |
| median 而非均值（长尾样本不污染判定） | §5.5「统计量用 median（均值被长尾污染）」 |
| 失败尝试不入样本（失败路径不产生延迟样本） | §5.5 采样口径「Gate1 窗口内被重试掉的失败尝试…一律不入样本」 |
| 窗口化结算：settlementMs 窗界由注入时钟惰性触发 | §5.5 通道二「窗口化结算，每 5s 墙钟」 |
| L_target=null：通道二停用、通道三延迟门视为达标 | §14 `latencyTargetMs: null`（待 M9）；P1 行为兼容 |
| min/max 夹逼与热更 applyLimits | §5.5 min/max；§14.3 热更 |
| 轨迹留痕：`{ t, sem, why }` 全程（init/三通道/委托） | §5.5「容量轨迹全程留痕」 |

---

## 4. DESIGN 未定死的实现决策

| # | 决策 | 取值 | 理由 |
|---|---|---|---|
| D1 | F13 减半地板 `rateFloor` 数值 | 1/60 tokens/s（= 1 RPM） | DESIGN 只给 `max(rate×0.5, floor)` 未定 floor 值。取速率域最保守但仍可滴水的绝对下限；可配，M7 实测后可调 |
| D2 | 熔断开闸最小样本量 `minSamples` | 5 | DESIGN 只说「失败率 > 50%」；若 1/1 = 100% 即开闸，单发偶发失败就熔断，与「防重试**风暴**」意图不符。5 样本足以区分噪声与持续风暴；可配 |
| D3 | 乘减系数 β | 0.5 | §5.5 伪码写 `floor(sem×β)` 未给数值；P1 `_aimdSignal()` 已拍 ×0.5（429/超时减半），P2 与 P1 口径对齐 |
| D4 | F13 恢复动作 | ×2 加倍/窗，封顶 initialRate | 「对称小 AIMD」的对称支路：减半的逆操作；一步一窗防报复性反弹；封顶初始速率防超配 |
| D5 | 无头时窗宽估计 | 相邻两次速率域 429 的观察间隔；无历史退 60s | §5.5 F13「无头时按观察到的 429 间隔估计」的具体化；60s = RPM 分钟窗的自然宽度 |
| D6 | 通道二结算驱动方式 | 惰性结算：任何公开调用先对窗界，到界即结算；另留 `settle()` 显式驱动 | DESIGN 说「每 5s 墙钟」未规定驱动者；惰性化让模块零定时器、测试确定，集成方也可选择定时调 `settle()` |
| D7 | 积压增速口径 | 最新 `recordBacklog` 观测 > 窗初观测（结算时翻新窗初） | §5.5「队列积压增速为正」的最小可实现口径：结算期首尾两点比较；比拟合斜率简单且抗抖动 |
| D8 | 通道三延迟门的最小证据 | 当窗 ≥1 条延迟样本（L_target 非 null 时） | 无样本时无法断言「延迟达标」，不得扩容；L_target=null（M9 前）不受此限 |
| D9 | L_target=null 时通道三延迟门 | 视为达标（连击单独决定扩容） | §14 null = 待 M9 经验值；若 null 拦死扩容，P1 已有的成功通道会被 P2 倒退性禁用 |
| D10 | 连击在「延迟门拦截扩容」时保留 | 保留不清零 | 拦截原因是延迟而非成功中断；清零会让扩容对延迟恢复的响应多等一整轮连击，无机制收益 |
| D11 | 熔断 open 期的成功/失败反馈 | 忽略 | open 下 tryAcquire 全拒绝，没有放行就没有可反馈的结果；防御调用方错序 |
| D12 | half-open 的 `openedAt` | 保留最近一次 open 时刻 | types.ts 口径 closed 时为 null；half-open 保留便于 stats 观测「距上次开闸多久」 |
| D13 | 轨迹容量 | 不截尾（返回全量副本），截尾交给调用方 | P1 stats 层已有 `slice(-20)` 惯例；叶子模块不藏信息，由集成方决定展示窗口 |

另：`setRpm`/`applyLimits` 热更接口对应 §14.3「热更（下一次请求生效）」语义；
`aimd.*` 在 §14.3 热更清单内，`rpm` 未被显式列出但同属调度活对象参数，接口预留。

---

## 5. 给集成者的接入坐标（对应 `设计说明.md`「P2+ 接入点」）

> 本节是 TODO 坐标的落实说明。三模块均为叶子，接入时由集成者在
> `lib/gateway/scheduler.js`（或其 TS 后继 `src/gateway/scheduler.ts`）完成接线。

### 5.1 令牌桶 → dispatch 原子双条件（§5.2 / §5.6）

- **位置**：`scheduler.js` `pump()`（P1 实况）/ `dispatchLoop`（DESIGN §5.2 伪码）的
  放行条件处：`busy < sem.current`（P1 现状）扩为
  `busy < sem.current && unit.bucket.tryTake()`——**原子双条件**（§5.2 定序：桶等待
  与排队等待都在 sem 之外；两条件同帧判定，不得先占 slot 再等桶）。
- **构造**：每个 `Unit` 一个桶：`new TokenBucket({ rpm: cfg.rpm, burst: cfg.rpmBurst, baseConcurrency: unit 当前 C })`（§5.8：per-upstream 独立桶）。
- **R1 条款同时生效**（`retry.js` 头注释）：Gate1 重试在 slot 内自旋，**不重新等桶**；
  桶不可用 → 退队首不计尝试（v1.3-R1）。
- **429 处理路径**：classify429（retry 模块，R2 归因）判为速率域 →
  `unit.aimd.onRate429(unit.bucket, retryAfterS)`（一条调用同时完成「不动 sem +
  委托桶减半 + 委托留痕」）；桶的恢复校准是惰性的，无需定时器。

### 5.2 熔断器 → `pump` 前检查（§5.7）

- **位置**：`scheduler.js` `Unit` 加 `circuit` 成员；`pump()` 取队首前（或
  `tryAcquire` 失败即整体不入 dispatch）检查 `unit.circuit.tryAcquire()`：
  - `false` → 请求留在队列（**排队不转发**，方向差异条款），watchdog/T1 照常管它；
  - `true` → 放行转发；上游响应落定后调 `circuit.onSuccess()` / `onFailure()`
    （只对放行请求调；Gate1 重试的中间失败算不算「熔断失败样本」由集成者定——
    建议：最终结果成功则 onSuccess，最终失败且码属失败样本口径（如 5xx/超时）
    则 onFailure，与 §5.5 非拥塞不减 sem 的口径分开）。
- **open 期 Retry-After**（§5.12 `retryAfterHeader`）：`snapshot().openedAt` →
  剩余冷却 = `openMs − (now − openedAt)`。
- **stats**：`statsSnapshot()` 的 `upstreams.<id>.circuit` 从 null 换成
  `circuit.snapshot()`（types.ts 形状已备）；`bucket` 同理换 `bucket.snapshot()`。

### 5.3 AIMD → 三通道接线（§5.5）

- **构造**：`Unit` 持 `new AimdController({ minC, maxC, initialC: baseConcurrency,
  successStreak, latencyTargetMs, settlementMs, onExpand: (s) => this._notifyAll(unit) })`；
  P1 `_aimdSignal()` 的 sem 直改逻辑迁移为控制器调用（shadow 态仍由 Unit 层只记账）。
- **通道一**：放行结果落定处——并发域 429 → `onConcurrency429()`；T2 watchdog kill →
  `onTimeout()`；5xx/网络/客户端断开 → `onNonCongestionFailure()`；速率域 429 →
  `onRate429(unit.bucket, retryAfterS)`（见 5.1）。
- **通道三**：逻辑请求成功且 tap 拿到 TTFT（`SseTap.ttfbMs`，P1 已采样）→
  `recordSuccess(ttftMs)`；非流式传总时延；tap 没采到传 `null`/缺省（不入窗但计连击）。
- **通道二**：`recordBacklog(unit.queueLen())` 在 pump/tick 处喂积压；结算由集成者
  二选一：定时器每 `settlementMs` 调 `settle()`，或完全依赖惰性结算（有流量即有结算）。
- **验收挂点**：E3-a/b（错误/成功通道收敛）、E3-c（双域 429 归因：并发域看 sem 轨迹、
  速率域看 `bucket.trace()`）、E3-d（熔断 `circuit.trace()`）、E3-e（纯延迟劣化不回
  429 时 sem 仍须收敛——通道二 `latency-settlement` 轨迹 + median 双条件）。
  各 trace() 即断言数据源。
