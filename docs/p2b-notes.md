# P2 机制补全（P2b 批次）设计决策与实现笔记

> 本文件是子智能体 A（P2 机制补全批次，分支 `feat/p2-mech`）的决策记录：每项机制的
> 设计依据（DESIGN.md §，编号稳定）、实现落点、DESIGN 未定死参数的拍板及理由、
> 测试入口。机制语义的唯一事实来源仍是 [`DESIGN.md`](../DESIGN.md)。

## 0. 批次概览

| # | 机制 | 状态 | 新文件 |
|---|---|---|---|
| 1 | 容量探测（boot-time probing） | ✅ done | `src/gateway/capacity-probe.ts` |
| 2 | 请求指纹去重窗口（仅非流式） | ✅ done | `src/gateway/dedup.ts` |
| 3 | Retry-After 协调（三态） | ✅ done（重写既有 absorb429） | — |
| 4 | 自适应 deadline 精细化 | ✅ done（重写既有固定豁免窗） | — |
| 5 | reserveSlotForHigh | ✅ done | — |
| 6 | per-identity 轮询核对 | ✅ 已实现，补遥测 getter + 单测 | — |
| 7 | 完整透明重试策略核对 | ✅ 四项全在，补锁行为单测 | — |

测试：`tests/p2b/`（node:test，7 文件 43 断言；`npm test` = selfcheck 16 + smoke 27 + p2 36 + p2b 43 = 全绿）。
`package.json` 仅改 `test:p2` 脚本（glob 加 `tests/p2b/*.test.mjs`，一行）。

## 1. 容量探测（§29.4-13、§30-P2、§22「容量探测的延迟反推」）

**落点**：`capacity-probe.ts`（`probeUpstreamCapacity`）+ `gateway.ts`（listen 态 boot
触发，探测失败 catch 兜底不阻断）+ `scheduler.ts` `Unit.applyProbedCapacity()`（以
测量值重建 AIMD 控制器并同步 sem）+ 遥测（`statsSnapshot().upstreams.<id>.probe`）+
审计（`CAPACITY_PROBE` / `CAPACITY_APPLY`）。

**「走被探测 upstream 自己的池与桶」（§5.8.2-3 明文）的实现口径**：boot 期尚无共享
池可借道、也无流量，探测逐 upstream 串行、用自己的 baseUrl/apiKey 发起，结果只作用于
该 upstream 的 Unit（容量归因不跨池）；client 模式（复用既有网关）不重复探测；shadow
态只记录遥测不动 sem。

**DESIGN 未定死参数的拍板**：

| 参数/公式 | 取值 | 理由 |
|---|---|---|
| 探测形状 | 一波 `requests` 个并发请求（非流式、max_tokens=1、逐个错峰 intervalMs） | 并发波才能「反推」容量：全部并发请求都被准入 ⇒ 容量 ≥ 该并发数。串行只能测 RTT，推不出 C |
| 容量公式 | `capacity = admittedCount`（「admitted」= 拿到非 429/非 5xx 的 HTTP 应答，含 400/404 类内容层拒绝），clamp 到 [minConcurrency, maxConcurrency] | 测量下界、保守方向；429=准入层拒绝、5xx/超时=不可用、401/403=凭据无效（都不能证明容量）。探测只应校准经验初值，不得突破 maxC |
| `enabled` 默认 | **false** | boot 期对真实上游发请求是外部副作用（计费 + 启动延迟 ≤ timeoutMs）；保守默认交运维显式开启；探测失败回退经验值不阻断启动（已测） |
| `requests` 默认 | 2（任务指定「默认保守如 2 次」） | — |
| `timeoutMs` 默认 | 5000；`intervalMs` 默认 100 | boot 整体延迟被 timeoutMs 封顶 |
| `model` 默认 | null（探测体不带 model） | 多数上游对缺 model 回 400——按上口径仍算「已准入」；**局限**：若上游先验 model 再查限流，探测会高估（危险方向有界：AIMD 通道一对 429 立即乘减）。建议配置真实 model（M7 后校准） |
| RTT/TTFB 用途 | 只进遥测与审计，**不进** `Unit.serviceMs` | max_tokens=1 的 RTT 与真实生成时长量纲不同，混入会把自适应 deadline 的 E[service] 拉到危险小值 |

**测试**：`tests/p2b/capacity-probe.test.mjs`（8 条：成功→C=测量值；部分 429→C=准入数；
clamp；不可达/401→fellBack；网关集成 sem 替换 + 审计 + stats.probe；失败回退经验值；
默认 disabled 零副作用）。

## 2. 请求指纹去重窗口（§29.4-14）

**落点**：`dedup.ts`（`dedupFingerprint` + `DedupWindow`）+ `gateway.ts`
`runScheduled`（leader/follower 分流、`settleDedup` 终态结算、`followDedup` 共享、
finally 兜底 fail）+ `scheduler.dedupHits` 计数进 `statsSnapshot()` 顶层 +
审计（`DEDUP_LEADER` / `DEDUP_FOLLOW` / `REQUEST outcome=dedup-shared`）。

**语义要点**：
- 指纹 = sha256(upstreamId + method + path + 请求体字节)；头不进指纹。**流式永不合并**
  （`bodyObj.stream === true` 前置短路）；同 upstream 才合并（指纹含 upstreamId）。
- **只合并在途，不缓存结果**（§1.4 非目标「响应复用」红线；§29.4-14 的例外仅覆盖
  字节级相同的合并转发）：complete 后同指纹即新请求；follower 拿的是 leader 的上游
  原样字节（状态码 + 白名单头（剥 hop-by-hop/content-encoding，重算 content-length）+ 体）。
- **可共享终态**：ok / client-error / 429（上游原样非流式字节）；合成 502（Gate1 耗尽，
  attempts 计数因请求而异）、排队失败、fail-open 一律 `fail(fp)` 放 follower 落回各自
  正常路径——不缓存失败。
- 并发竞态：join/complete 单线程事件循环内同步判定；多 follower 共享同一 in-flight
  promise；leader 失败后 follower 的重 join 若抢不到 leader（极窄竞态）则放弃去重走正常路径。
- follower 不进队列不占 slot；客户端断开时静默放弃写回。

**拍板**：`dedup.enabled` 默认 **true**（任务定版）、`windowMs` 默认 2000（§29.4-14
「2s 内」）。TTL 口径 = leader 创建起 2s 内允许吸收 follower；已 settle/过期的指纹
join 回 leader（过期正常放行）。smoke 全部流量为流式，默认开启不影响既有验收。

**测试**：`tests/p2b/dedup.test.mjs`（9 条：多 follower 共享/TTL 过期放行/不缓存结果/
leader 失败 reject/指纹四要素/集成上游只见 1 次且两客户端逐字节相同/流式不合并/
异体不合并/窗后放行）。

## 3. Retry-After 协调（§19 / §5.12，重写 absorb429）

**核对结论**：现实现是「吸收上限耗尽即透传 429」，不是「队列将满才 surface」——缺，
已补。

**落点**：`scheduler.ts` `absorb429()` 重写为三态 `{ action: 'absorb'|'park'|'passthrough' }`
+ `pump()` park 冷却门（`item.notBefore`，靠边不占资源、不队首悬挂阻塞其它身份、按原序
插回）+ `gateway.ts` 429 分支（absorb→continue；park→置 notBefore 后重入队；passthrough
→透传）。`unit.stats` 新增 `parked429` 计数（进 statsSnapshot）。

**三态语义**：
1. **absorb**（预算内，≤ absorb429Max=2）：队首重排队立即再试（F6 既有行为不变）；
2. **park**（预算耗尽 且 重入队后水位 < queueFullRatio）：挂起 notBefore 冷却门后排队
   消化——§19「首选排队消化，429+Retry-After 仅作队列将满时的最后一档」；等待仍受
   自适应 deadline 与 T1 硬顶封顶（真死由 ADMISSION/QUEUE_TIMEOUT 兜底）；
3. **passthrough**（预算耗尽 且 重入队后水位 ≥ queueFullRatio）：透传 429，Retry-After
   = max(上游头, 熔断开闸剩余冷却)——「≥ 当前冷却窗口」。

**F6「吸收上限 2 次防无限内部循环」与本改动的调和**（拍板）：预算耗尽不再直接打脸
客户端，但热循环被四重边界挡住：吸收预算（前 2 次才立即重试）、park 节流（每轮上游
回问间隔 ≥ Retry-After，无头 ≥ 500ms）、deadline/T1 硬顶、队列将满即 surface。

**拍板参数**：`queueFullRatio` 默认 **0.9**（可配，0<r≤1）；水位口径 = (queueLen+1)/queueMax
（把本请求重入队算进去——队首保留语义下它通常回队首）；park 时长 = clamp(Retry-After,
500ms, 30s)（无头 500ms 地板防热循环；30s 封顶与「超长冷却本就该透传」同型，如 gate1
的 >120s 直通）；surfaced Retry-After 的冷却窗口 = 熔断剩余冷却（closed 态为 0）。
**局限**：速率域令牌桶恢复窗在桶内部无外部读数，surfaced 以上游头为准（M7 抓到真实
429 头形态后可校准）。admin 热更白名单（stats.ts，归 B 所有）未加新键——queueFullRatio
/reverseSlotForHigh/capacityProbe/dedup 均无需热切，若需要由主会话合并时统一补。

**smoke C 适配**：场景 C（恒 429）期望「吸收 2 次后透传 429」，在新语义下需「队列将满」
才透传 → `makeGateway(mock, { queueMax: 1 })`（重入队即满水位），既有 4 条断言形态
不变（上游恰收 3 次、客户端 429+Retry-After）。

**测试**：`tests/p2b/retry-after-coordination.test.mjs`（6 条：三态判定/水位口径/surfaced
≥ 熔断剩余冷却/park 节流边界 500ms~30s/端到端排队消化到 T1 硬顶（503 而非 429，park
计数在场）/queueMax=1 端到端透传）。

## 4. 自适应 deadline 精细化（§5.2 + P1 决策表「精细版留 P2 延迟通道」）

**落点**：`scheduler.ts` `onTick()` 豁免分支重写 + `_waiveExtensionMs()` +
`_queueAheadOf()` + `Unit.active` 在途集合（pump/leave 维护）+ `item.dispatchedAt`
（p2b-config.ts 的 SchedulerItem augmentation）。

**新豁免窗公式**（替换 P1 固定 +1000ms）：

```
E         = mean(Unit.serviceMs 滚动窗 32)   （无样本 → cfg.defaultServiceMs）
elapsed   = mean(now − dispatchedAt)  （在途集合）
waves     = ceil((queueAhead + busy + 1) / sem)   // 队列位置感知（含在途与自身波次）
extension = max(1000, (waves − 1) × E + max(0, E − elapsed))
deadline  = min(deadline + extension, arrivedAt + admissionTimeoutMs)   // T1 硬顶封顶
```

- 「剩余估计」= 当前波次在途剩余（E − 已耗均长）+ 后续波次按整 E（保守）；
- 豁免仍**一次**（`deadlineWaived` 不变）；**队列位置感知语义不回退**（computeDeadline
  到达时公式不变，豁免窗的 waves 项继续位置感知）；
- 下限 1000ms（P1 保底：估计趋 0 不得立即再杀）；上限 = T1 硬顶——豁免只在 T1 内
  伸展，「真死」由 ADMISSION_TIMEOUT 杀得出（E4 双向验收）。

**拍板**：同分位（P90）未引入——E4 实验组（本测试形态）已零误杀，P90 留待真实负载
误杀时升级（DESIGN §5.2「若长尾流下仍低估改 P90」的触发条件未出现）。

**测试**：`tests/p2b/adaptive-deadline.test.mjs`（4 条：波次折算 4500 精确值/无样本
defaultServiceMs 与 1000ms 保底/豁免一次 + T1 封顶 + T1 到点真死/E4 集成——4 slot、
700ms 请求、10 排队、冷启动低估（defaultServiceMs=50）→ 全 200 零误杀、在途峰值恰 4、
并静态对照「固定 +1000ms 在同参数下必杀（912+1000 < 队尾放行 2100）」）。

## 5. reserveSlotForHigh（§18，默认 false）

**落点**：`scheduler.ts` `pump()` 资源判定处（先于熔断/令牌——不消费任何资源，§5.2
定序兼容）+ `_pickNext({ ignoreStarve })`。

**实现要点**：严格优先级下「high 在等」时 normal/batch 本就选不上，唯一能越过优先级
的非 high 候选是 **starveN 强推的 batch**——扣留判定拦它：`busy ≥ sem−1` 时把 batch
退回队首、改试 high 队首（ignoreStarve 防同一 batch 被反复选中）；无 high 可放则原样
退回等下一次 pump。high 用满额 sem（扣留的 slot 正是给它的）。空位充足（busy < sem−1）
时批量吞吐不受影响（只扣最后一档）；high 队列空时不扣留（§18「high 队列非空时」字面
语义）；shadow 态不生效。

**拍板**：默认 **false**（§18 明文「是显式配置项而非默认行为」）。**局限说明**：当
starve 强推的 batch 被扣留且无 high 可放时，本轮 pump 结束，batch 的强推顺延到下一次
pump 事件（leave/扩容/tick ≤250ms）——starve 语义被扣留最多推迟一个 pump 周期，无饿死
（batch 另有 agingPromoteMs 提级兜底）。

**测试**：`tests/p2b/reserve-slot.test.mjs`（4 条：true+high 非空→batch 不占最后一
slot 且改放 high/false→行为不变/空位充足不扣/high 空不扣）。

## 6. per-identity 轮询核对（§5.2/§5.3，§30-P2）

**核对结论**：DRR **已按 identityOf 档位粒度**实现——队列结构
`Map<identityKey, SchedulerItem[]>`（identityKey 自带档位前缀 ext:/hdr:/pfx:/rt:）+
`_popDrr` 放行后子队列重插 Map 尾 = 轮询。B 档（无元数据）退化为前缀类粒度轮询，
与 §5.2「降级档按前缀类轮询（粒度是"类"不是"会话"）」一致。本批次只补测试与遥测。

**新增 scheduler 侧导出（stats.ts 归 B 所有，不动它）**：
- `LlmScheduler.identityDispatches: Map<string, number>`（键 = `prio|identityMode|identityKey`，
  1024 键上限防桶爆炸）；
- `LlmScheduler.identityDispatchSnapshot(): { key, prio, mode, identityKey, dispatched }[]`
  （按放行数降序）——E5 burst-vs-trickle 的公平性判据（同优先级各身份键计数趋均匀）
  与档位退化可见性由此直接可判；B 若要在 stats 侧暴露，读此 getter 即可。

**测试**：`tests/p2b/identity-fairness.test.mjs`（3 条：3 类 × 3 请求单 slot 放行序
严格轮转 A,B,C×3（FCFS 会 A,A,A,B,B,B,C,C,C）/档位进键隔离/快照 getter 计数与档位）。

## 7. 完整透明重试策略核对（§30-P2 / §5.13）

**核对结论：四项全部已在实现中，无需补码，只补锁行为单测**（`tests/p2b/retry-strategy.test.mjs`，5 条）：

| §30-P2 项 | 实现落点 | 单测锁点 |
|---|---|---|
| 抖动 | `retry.ts` `backoffDelayMs`：`base×2^k × (0.75+0.5×jitter)` = ±25% | jitter=0 → ×0.75；=1 → ×1.25；2^k 指数底 |
| Retry-After 下限 | `backoffDelayMs`：cap 只约束自身退避，`max(capped, retryAfterMs)` | RA=45s > cap 30s → 45s 胜出；RA < 自身 → max 语义 |
| >120s 直通 | `gate1Decide`：`passThroughAfterS`（默认 120），超阈 `passThrough: true` 不重试 | RA=121s → 直通；恰 120s → 仍重试（「超过」语义） |
| per-upstream 码集 | `routes.ts` `UpstreamRegistry` 解析 `upstreams[].retry` + `proxy.ts` `forwardWithRetry` 消费 `upstream.retry ?? cfg.retry` | 500 ∉ [599] → 1 次即终；500 ∈ [500] 且 maxRetries=1 → 恰 2 次尝试 |

## 8. 跨项工程决策

- **types.ts 归 B 所有，零改动**：P2b 配置键以 `p2b-config.ts` 的交叉类型
  `P2bNormalizedConfig = NormalizedConfig & P2bConfigExtra` 承载（normalizeConfig 运行时
  恒产出，声明返回类型保持 `NormalizedConfig` 不破坏 B 的消费面）；`SchedulerItem` 的
  增量字段（`notBefore`/`dispatchedAt`）以 module augmentation 在同文件声明。
- **stats.ts / proxy.ts 零改动**：dedupHits 与 probe 走 statsSnapshot 的交叉类型局部
  扩展（`StatsSnapshot & { dedupHits }`、`UpstreamStats & { probe }`，运行时多余键无害）；
  admin 热更白名单未加键（无需热切，见 §3）。
- **测试纪律**：全部进程内假上游（listen(0)/文件专用端口段 21000/26000/31000 起，防并行
  测试文件碰撞触发 client 模式串线）；零真实网络、零 8391/9001；假上游清理一律
  try/finally（断言失败不得留下监听句柄挂死 runner）；scheduler 级单测 `t.after(dispose)`
  （tick 不得到处产生异步活动）。
- **lib/ 产物随 src 一起提交**（每次提交前 `npm run build && npm test` 全绿）。
