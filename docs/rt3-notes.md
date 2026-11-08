# rt3-notes — §19 网关侧 Retry-After 三态协调（absorb/park/passthrough）决策与实现笔记

> 本文件是子智能体 A（v0.9.0 批次，分支 `feat/rt3-gateway`）的决策记录：施工图 =
> [`p2b-notes.md`](p2b-notes.md) §3（pre-事故 JS 实现拍板记录）+ 任务规格；语义的唯一
> 事实来源仍是 [`DESIGN.md`](../DESIGN.md) §19/:347/:473/:1016。冻结区（DESIGN.md /
> 设计说明.md / CHANGELOG.md / events.ts / identity-ledger.ts / shadow-report.ts 等）
> 零改动——三态所需的契约接缝（`Status429EventPayload.action` 三态、B3 `parked429`、
> `GatewayConfig.gateway.queueFullRatio` normalize）已由 master da01456 契约桩预置，本批
> 纯消费。

## 0. 批次概览

> 路径口径（2026-11-08 P3-4 注）：下表落点为批当时的 src 顶层路径；v0.20.7 结构批
> 后 `src/scheduler.ts`→`src/kernel/scheduler.ts`、`src/gateway.ts`→`src/gateway/core.ts`。

| # | 交付件 | 状态 | 落点 |
|---|---|---|---|
| ① | `absorb429()` 重写为三态决策（返回 `Absorb429Decision`） | ✅ | `src/scheduler.ts`→`kernel/scheduler.ts`（类型进 `src/types.ts`） |
| ② | pump park 冷却门（`item.notBefore`，子队列队首门） | ✅ | `src/scheduler.ts`→`kernel/scheduler.ts` `pickNext`/`popDrr`/`onTick` |
| ③ | T1 重入不重置（先核实后修，见 §3） | ✅ | `src/gateway.ts`→`gateway/core.ts` `runScheduled` |
| ④ | gateway 429 分支三路化 + surfaced Retry-After | ✅ | `src/gateway.ts`→`gateway/core.ts` + `circuitRemainingMs()` accessor |
| ⑤ | admin 热切 `queueFullRatio` applier + selfcheck 机检 | ✅ | `src/scheduler.ts`→`kernel/scheduler.ts` + `scripts/selfcheck.mjs`（并入既有 15 项） |
| ⑥ | smoke 场景 C 适配（`gateway.queueMax: 1`） | ✅ | `scripts/smoke-gateway.mjs` |
| ⑦ | 测试（调度核 6 例 + 端到端 6 例） | ✅ | `tests/sched/scheduler-core.test.mjs`（33-38）+ `tests/p2b/retry-after-coordination.test.mjs`（rt3-a~f，新文件） |

全量验证（提交前实跑）：`build` ✅ → `selfcheck` 15/15 ✅ → `smoke` 29/29 ✅ →
`shellcheck` 17/17 ✅ → `test:node` **619/619**（基线 607 + 新增 12）✅。
唯一一次环境 flake（`tests/stats/audit-log.test.mjs` 自动冲刷断言 0!==1）复跑即绿，
与任务说明的已知 flake 清单相符，未排查。

## 1. 三态语义（实现口径）

```
absorb429(upstream, retryAfterMs, hint { headers, bucketBottomed, attemptsUsed, absorbMax })
  → 归因照旧：三态都跑 aimd.report429（429 就是 429——处置与归因正交，§5.5），
    attribution.domain 随决策上交（gateway 消费进 status429 事件）。
  → ① attemptsUsed < absorbMax                     → absorb（F6 既有立即重排队）
  → ② (queueLen+1)/queueMax < queueFullRatio 且非 shadow → park
       parkMs = clamp(retryAfterMs ?? 500, 500, 30000)（无头/过短取 500ms 地板）
  → ③ 否则                                          → passthrough
       surfacedRetryAfterMs = max(上游头, 熔断开闸剩余冷却)（两者皆缺 → null = 不带头）
```

- **水位口径**：`(unit.queueLen() + 1) / this.queueMax`（把本请求重入队算进去）；
  `queueMax` 与 BACKPRESSURE 同一个 `this.queueMax`（v0.9.0 起经
  `SchedulerOptions.queueMax` 可配，缺省 64 = 此前硬编码值）。
- **计数**：`absorbed429` 只在 absorb（既有计数）、`parked429` 只在 park（新 Unit 字段）、
  `passthrough429` 只在 passthrough（此前是**从未自增的死字段**，本批随快照化激活，
  见 §4-偏差②）；三者快照进 `statsSnapshot().upstreams.<id>.stats`（additive 键，
  `SchedulerStats` 契约同步）。per-identity 归属由既有 B3 台账按 status429 事件记账
  （桩已就位，零改动）。
- **surfaced ≥ 熔断剩余冷却**：新只读 accessor `circuitRemainingMs(alias)`
  （= `unit.circuit.snapshot().openRemainingMs`，closed/half-open 恒 0；circuit.ts
  零改动——snapshot 契约本就供数）。passthrough 响应头与事件 `retryAfterMs` 均改用
  surfaced 值；closed 态下 surfaced === 上游头，与既有透传逐位一致。
- **决策器异常回退**：gateway 对 `absorb429()` 保留 try/catch（旧实现对归因调用吞错），
  异常时回退**旧两态口径**（预算内 absorb / 耗尽 passthrough + 原头透传）——调度核
  故障绝不放大为新的客户端可见失败形态。
- **未知 upstream**：沿用旧契约静默忽略，决策回 `absorb`（gateway 侧预算守卫兜底，
  不可能经此路径打未注册 upstream）。

## 2. shadow 态永不 park（拍板与理由修正）

任务/p2b 记录的理由是「队列无穷大 → 水位恒 0 → 永不 park」——**按公式推不通**：
水位恒 ≈0 恒满足 `水位 < queueFullRatio`，公式反而会**恒判 park**。本批按拍板结论
（「行为与现状一致即可」= A2 纯代理保持 v0.9.0 前的两态 absorb→passthrough）实现为
**显式 shadow 分支**：预算耗尽直接 passthrough，并在此声明理由修正——park 的语义前提
是「排队消化」（给真实队列留排水窗），shadow 队列无界、sem=∞，重入件即刻再打上游，
冷却门形同虚设，故该档对 shadow 无意义。已锁单测（sched 38 shadow 分支 + e2e rt3-f）。

## 3. T1 重入不重置：核实结论与修正

**核实结论：矛盾属实。** `scheduler.ts` 的 `QItem` 注释（`:167`）与 `acquire()` 落码
（`:538`）都声称「arrivedAt 首次到达；重入队不重置（T1 从首次到达起算）」，但
`gateway.ts` `outer:` 循环内每轮 `enqueueTs: Date.now()` 现取——吸收/park/升级每次
重入都把到达时间刷新到当下，T1（`arrivedAt + deadlineMs`）与 gateway 侧准入预算
（每轮整段 `admissionTimeoutMs`）被逐轮拉长，等待封顶实际失效。

**修正**（设计正确化，非行为保真）：
- `firstArrivalTs` 在 `outer:` 循环外捕获一次，每轮 `enqueueTs: firstArrivalTs`；
- gateway 侧准入 race 计时器改为「距首次到达的剩余预算」
  `firstArrivalTs + admissionTimeoutMs - Date.now()`，≤0 走与 delay 触发共用的
  `onAdmissionTimeout()` 立即超时路径（迟到名额归还/借用归还/审计/503 帧两分支同码）。

**影响面**：既有吸收重试的 deadline 变紧（第 k 轮吸收的剩余准入预算 = 总预算 − 已耗），
这正是 p2b 拍板「等待仍受自适应 deadline 与 T1 硬顶封顶」的字面语义。全量回归绿
（smoke 29、node 619），无既有断言因此调整；rt3-b 以真计时器端到端锁定「park 循环
在 firstArrival+admissionTimeoutMs 附近被收，而非逐轮刷新预算」。

## 4. 设计决策与偏差（相对 p2b-notes §3 / 任务规格）

1. **`gateway.queueMax` 配置面**：p2b 拍板的 `makeGateway(mock, { queueMax: 1 })` 在
   TS 配置面落为 **`gateway.queueMax`**（`normalizeConfig` 归一，`intOr(..., 64, 1)`），
   不取 p2b 的顶层键形态——顶层新键会击穿 selfcheck「未知字段不透传」的 15 键形状
   断言；且 queueMax 本就是网关/调度结构参数，归 `gateway` 段与 `queueFullRatio` 同居。
   缺省 64 = v0.9.0 前硬编码值，缺省行为零变化；smoke 场景 C 经
   `makeGateway(mock, { gateway: { ..., queueMax: 1 } })` 收紧构造「重入队即满水位」
   （既有 C1-C4 断言逐位未动）。
2. **`passthrough429` 激活**：Unit 上原有 `passthrough429` 字段但从未自增（死字段）。
   三态计数快照化要求 parked429 在场，单一 park 键会造成 `absorbed/t/passthrough`
   三键中一项永远缺失的不对称；本批让 passthrough 决策同样 +1（可观测遥测 additive
   变化，无控制面影响）。若合并方认为应维持「passthrough 只在 gateway 侧计数」的旧
   意图，删 `scheduler.ts` 一行自增即可（e2e 计数断言需同步）。
3. **status429 事件的 `domain` 升级为真实归因域**：absorbed 档原硬编码
   `'unclassified'`；决策现携带 `classify429` 的真实 domain（'concurrency'/'rate'），
   gateway 透传进事件（absorbed 缺失时回退 'unclassified' 字符串，parked/passthrough
   缺域时按 exactOptionalPropertyTypes 纪律省键）。events.ts（冻结）契约注释本就写
   「已分类域（classify429）」，本批只是让生产端兑现它。
4. **事件发射位置**：设计说明.md 批次映射（pre-事故 JS 版）记「absorbed/parked 在
   `absorb429()` 内发」——TS 版调度核无 requestId/identity 上下文，三态事件统一由
   gateway 发射（与 v0.8.0 前两态实现同构），语义等价、载荷更全。属架构映射差异，
   非语义偏差。
5. **park 冷却门 = 子队列队首门**（实现自定案的 B 选项「pickNext 带排除」变体）：
   `popDrr` 对「队首 notBefore 未到」的子队列**整条跳过**（不移出、Map 位次不动），
   而非把门内件摘出再插回。三个性质免费获得：① 门内件从不进入 pump 放行循环，天然
   无「同一 parked item 同轮反复选中」死循环；② starve 强推与 `dispatchesSinceBatch`
   采样点只对真放行计数，门内件零扰动（batch 全被门住时强推不消费、门开后下一拍兑现，
   已锁单测）；③ 「按原序插回」退化为「根本不动」——同身份 FCFS 原序、跨身份 DRR
   轮转位次原样。代价：同身份后到件即使门更早也要等队首门开（FCFS 语义内，属预期）。
6. **门到期兜底唤醒**：parked item 的复得靠 onTick（250ms 拍）——watchdog 扫描时发现
   「门已到期」即 `pump(unit)`。覆盖无 release/acquire/补币事件的静默队列（否则唯一
   请求 park 后会悬挂到下一个外部事件甚至准入超时）。e2e rt3-e（500ms park 后成功）
   实证该路径。
7. **park 档事件 `retryAfterMs` = parkMs**（钳制后值，非上游原头）——消费方看到的就是
   实际生效的冷却窗；上游原头仍在 `429_PARK` 审计行 `retryAfterMs` 字段留痕。
8. **SchedulerStats.stats 扩键**：`{ admitted, completed, rejected }` + `absorbed429/
   parked429/passthrough429`。任务原文「先看现有 snapshot 对 absorbed429 的挂法，照抄
   形状」——核实结论是 **absorbed429 此前并未挂进任何 snapshot**（纯 Unit 内存字段），
   无形状可抄；按 stats 对象 additive 键处理并在 types.ts 契约同步。

## 5. 测试面

- **tests/sched/scheduler-core.test.mjs（32 → 38，注入时钟/零网络/零真进程）**
  - 33 notBefore 门：pump 跳过门内件（有空位也不放行）/其它身份不被队首悬挂/同身份
    FCFS 原序恢复（P2 门更早也不越过门内的 P1）；
  - 34 parked batch 不吃 starve 强推（identityDispatch dispatched=0）/不挡 normal/门开后强推兑现；
  - 35 deadline/T1 照常兜底：门 60s 未开仍被 QUEUE_TIMEOUT 杀（队首豁免一次语义不变）/
    T1 硬顶先于门到期由 ADMISSION_TIMEOUT 真死；
  - 36 三态①absorb：预算内吸收 + hint 缺省兼容旧两参数调用（tests 30-32 形态）+
    domain 随归因上交 + 未知 upstream 回 absorb；
  - 37 三态②park：clamp 三边界（30s 天花板/窗内原样/500ms 地板+无头地板）+ 水位门
    热切改判（同时锁定分母 = 本 scheduler 的 queueMax=10）+ 非法热切值拒绝 +
    shadow 永不 park；
  - 38 三态③passthrough：surfaced = max(上游头, 熔断剩余)（closed 态 = 上游头；开闸
    后无头 = 30s；45s 头胜出）/两者皆缺 → null/三态计数快照。
- **tests/p2b/retry-after-coordination.test.mjs（新文件，6 例，真计时器端到端）**
  rt3-a queueMax=1 透传（p2b smoke C 拍板形态 + 三态计数 + 审计三行）；
  rt3-b park 循环到 T1 硬顶（503 而非 429、parked 在场、零透传、超时点落在
  firstArrival+admissionTimeout 附近）；rt3-c 地板 500ms e2e；rt3-d 天花板 30s e2e
  （准入预算内不再转发）；rt3-e park 排队消化成功路径（§19 正例）；rt3-f shadow 直通。
  mock 端口 listen(0)、网关 port:0、rpm:null 排除桶噪声、try/finally 全清理
  （tests/p2b 现有命名 = aimd.test.mjs，无撞名）。

## 6. 给合并的注意事项

- **冻结区零改动**（含 `src/gateway/events.ts` 头部第 16 行的两态旧注释——属冻结文件，
  其三态契约注释在 :62-73 已由桩批次写全；`shadow-report.ts` 的 parked 计数恒 0 亦为
  桩批次已登记的预留位，均未动）。
- `types.ts` 的 `SchedulerStats.stats`/`adminConfigSnapshot()`/`SchedulableRequest`/
  `LlmScheduler.absorb429` 为**契约变更点**（全部 additive/可选），若有并行分支也在改
  types.ts，合并时以此文件为准对齐。
- smoke 场景 C 依赖 `gateway.queueMax` 归一键；若后续把 queueMax 改回硬编码，场景 C
  的透传档将退化为 park 循环（C1/C2 会挂）——删键请同步改 smoke。
- T1 修正使「长时间吸收循环」类负载的等待上限变紧；若有运维侧依赖旧宽松行为的外部
  描述（README/运维手册），发布时统一更新（本批冻结区未动，留主会话合并时统一措辞）。
- 版本号未动（0.8.0）；CHANGELOG 未动（冻结区）。
