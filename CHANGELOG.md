# Changelog

## 0.11.1（登记簿收官批：文档定版 ③⑤⑩⑫⑬⑮⑳㉑㉒ + 配置口接线 ⑰⑱⑲ — v0.10.0 审计 22 条全清）

> 两线并行（文档批独占 DESIGN.md/docs/，代码批独占 src/tests/scripts/），主会话集成收口。
> 回归 selfcheck 15 + smoke 29 + shellcheck 21 + node:test **714 全绿**（0.11.0 基线 700 → +14）。

- **文档定版批**：③ Gate1 尝试数语义**定版=以实现为准**（`gate1MaxAttempts` = Gate1 域总尝试
  上限，非「重试次数」；§5.12/§5.13/§14/附录 A 统一改写；E11 格 7「mock received=3」判据相容
  不改）；⑤ §14.3 热更矩阵**收窄定版**（admin 封顶 6 键 = 内置 4 + 预算 2，扩面走 §29.4-16
  seam 逐键立项——热更面=验收面，收窄安全侧）；⑩ `gateway.standalone` **降级定版** = CLI
  自托管形态、插件侧无开关（§12.3/§13/§30/§31 全文统一，不留「待实现开关」）；⑫ §14 全表 TS
  键面收尾（`maxResponseBytes` 键行 + 常量值速查段，全部抄自 src 实值）；⑬ 回声键=identity
  定版（不采纳体哈希）、⑮ 顶层→池级无继承链、⑳ adaptive ahead=全队长方向保守（改「队长+busy」
  待 E15 数据）、㉑㉒ 布局数字勘误。
- **配置口接线批（+14 用例）**：⑰ `usageInjection`（顶层 `'auto'|'off'`，缺省 `'off'` 零变化；
  'auto' = 流式请求白名单注入 `stream_options.include_usage`，三守卫复用 `proxy.injectUsage`，
  指纹/转发一致用注入后 body——注入仅流式、dedup 仅非流式，域不相交）；⑱ `identity.mode`
  （`'auto'|'explicit'|'header'|'prefix'`，缺省 `'auto'` 三档择优逐位不变；单档强制该档缺席退化
  rt 档，⚠ 塌缩提示已入 DESIGN §14.1）；⑲ `X-AgentOS-Role` 头最小消费（透传记录进 REQUEST
  审计行 `role` 旁注，无头零变化，不改调度行为）。三键均 normalizeConfig 表驱动 + 非法值
  warnConfig 响亮忽略不拒启；selfcheck 键集表同步。
- **登记簿终态**：v0.10.0 审计 22 条**全部销账**（高①②=0.11.0；中④⑦⑧⑪=0.11.0、③⑤⑩=本批；
  低 9 条=本批）；壳层 AuditLog 落盘路径勘误为唯一保留项（待 stats.ts 构造语义批）。

## 0.11.0（三线并行批合入：高-1 流式透传红线 + 高-2 调度核集成路径 + 中批 ④⑦⑧⑪）

> 架构师切分三专项批并行实现（文件面互斥 + types.ts 错峰调度），主会话集成收口。
> 回归 selfcheck 15 + smoke 29 + shellcheck 21 + node:test **700 全绿**（0.10.1 基线 675 → +25，
> 含 poolpersist B2 一次已核实的 debounce 计时环境 flake，单跑 17/17 绿，非批次引入）。
> **两份登记簿高严重度欠账（①②）本批全部清零**。

- **高-1 流式透传红线（拍板方向：isSse 真 pipe + 字节上限，6 用例）**：`forwardOnce` 双形态——
  isSse+2xx+onChunk 逐块 pipe（首字节=上游首块、不落内存、piped 后不可 Gate1 重试、断流=Gate2
  流内 PRIMITIVE_BROKEN 单帧；超限 destroy 上游 + 流内 KILLED_OVERSIZE 中止帧 + [DONE]，码头
  不可回补故机器口径走审计行）；非 SSE 逐位旧行为；`gateway.maxResponseBytes` 缺省 50MB、
  非法 warnConfig 响亮忽略；`ERROR_CONTRACT.KILLED_OVERSIZE=502`/无 Retry-After/retryable=false；
  AIMD 归因 gate2-broken 不喂拥塞通道；修 settled 后 destroy 二次附帧 bug；DESIGN §5.2/§18 +
  e-gates.md E7 双口径回写。
- **高-2 调度核集成路径（死代码复活，4 用例）**：网关准入 race 删除、排队超时裁决交还调度核
  watchdog——QUEUE_TIMEOUT（自适应 deadline 触顶）与 ADMISSION_TIMEOUT（T1 硬顶）经 acquire
  拒绝帧真实可达（ADMISSION_TIMEOUT 补 Retry-After=1000ms 兑现 §5.12 契约）；echo 记入随调度核
  `timeout()` 统一路径生效（同身份重发提级 e2e）；`deadlineMs` 双义键拆分：`gateway.queueHardCapMs`
  （T1 准入硬顶，缺省 600000，机检 ≥ admissionTimeoutMs 拒启）/ `gateway.watchdogMs`（T2 在途
  看门狗，缺省 600000；per-upstream killAfterMs 覆盖），旧键兼容映射两键 + 响亮告警；
  **E11 定版**：格 2 = 503 ADMISSION_TIMEOUT + Retry-After（豁免窗内件可能先收 QUEUE_TIMEOUT，
  主判据 ADMISSION_TIMEOUT）；格 4 `CIRCUIT_OPEN` 行定版回收（open 排队不转发，不新造 throw 路径）。
- **中批 ④⑦⑧⑪（13 用例）**：④ per-upstream `baseConcurrency`/`killAfterMs`/`drainMs` 进
  normalizeConfig 并真实消费（AIMD 起点 / watchdog 回退 watchdogMs / 停机窗 max(全局,各值)；
  非法/越界响亮忽略回退全局，绝不拒启）；⑦ `queuedSamples` 接上——`statsSnapshot.queue
  {samples,p50Ms,p95Ms}`（SelfHealth 同式）+ `/scheduler/stats` 顶层直读 + REQUEST 审计行补
  priority（全行）/queuedMs（acquire 后）；⑧ `gateway.minConcurrency`（缺省 1）/`maxConcurrency`
  （缺省派生 max(2,2×C)）配置化，**拍板 min>max 拒启**（机检⑤）；⑪ status 增 `doctor.toolNames`
  注册清单视图（不去重——重复即信号），D1b 去退化（视图缺席 FAIL；collision 判据更替为
  duplicate+missing，自回显必含已知名单故旧判据恒误报）。
- **文档与配套**：e-series-device-checklist.md 格 2/格 4 判据定版同步；smoke D 场景 hangMs
  1500→4000（豁免窗下原值卡界）；selfcheck 增新键缺省/映射/机检断言。

## 0.10.1（真机验收修正批：E11/E14 判据修正 + 晚激活兼容 + E15 影子开窗）

> 2026-10-21 真机首跑（desktop E 门验收）暴露的判据与时序问题修正 + E15 影子采集开窗。
> 回归 selfcheck 15 + smoke 29 + shellcheck 21 + node:test **675 全绿**（0.10.0 基线 672 → +3）。

- **晚激活兼容（真机修正 E14 D1/D2 404 根因）**：desktop 启动时序下宿主服务
  （webServer/tools/systemPrompt/…）可能晚于本壳激活，apply 时刻 `ctx.get` 得 undefined
  时「缺席」与「尚未到场」不可区分。`HostContext` 增可选 `inject`（deps 全可用后回调
  一次，服务恒缺席则回调不执行——不炸宿主）；读取型用途改惰性 getter（用时现取），
  急挂型用途（工具注册/路由挂载/纪律段/status 路由）统一走 `mountOnService`：已在则
  立即挂、缺席则 `ctx.inject` 等到场再挂、真缺席维持跳过（§12.4 fail-open 语义不变；
  一次性挂载，服务重建交宿主重载；inject 不可访问/被拒时响亮 stderr 并维持不挂）。
- **E11 判据修正（死契约行回收，docs/e-gates.md）**：格 2 判据改 503 QUEUE_TIMEOUT +
  Retry-After（normalizeConfig 强制 `deadlineMs ≥ admissionTimeoutMs`，§5.2 机检下
  ADMISSION_TIMEOUT 出场窗结构性不存在——原「意外格」注记不成立）；格 4 依 §5.7 定版
  「open 排队不转发、fail-closed 于上游 / fail-open 于用户」改判 503 QUEUE_TIMEOUT +
  「open 窗内 mock ≈0」实证（全树无 throw CIRCUIT_OPEN 路径）。`CIRCUIT_OPEN` /
  `ADMISSION_TIMEOUT` 两条死契约行的回收/实现取舍归高-2 专项批仲裁。
- **E14 doctor 双基址**：`--base` 改指宿主 webServer（desktop = GUI 端口，D1/D2 的
  `/agentos/*` 路由在宿主侧）、`--gateway-base`（缺省 8391）指插件网关（D3
  `/scheduler/stats`）；旧单基址形态在 desktop 上 D1/D2 恒 404。D2 改按 status
  `subsystems.taskmgr.auth` 自报判定，匿名 200 不再误判 FAIL。
- **E15 影子开窗**：新增 `scripts/shadow-capture.mjs`（shadow-profile.json 单拍幂等
  采样器，60s 一拍由 schtasks 调度，`--keep` 滚动保留，源缺席静默容忍）；挂载态
  cordis.patch.yml 显式配 `logDir`（审计/台账/shadow 快照统一落盘，缺省纯内存时
  影子序列无从采样）。
- **版本勘误沿用登记**：VERSION 文件三件套本批随批升 0.10.0 → 0.10.1。

## 0.10.0（预算限额进配置 + sentinel 数据源修复：对照审计首批 + 登记项①清零）

> 子智能体 C（worktree feat/budget-limits）+ 架构师契约桩预提交（master=5361233：
> setLimits / registerAdminApplier seam / parseBudgetLimits / admin 路由白名单文案动态化）
> + 文档与版本收口。本批同时完成 **DESIGN v2.3 ↔ src/ 全量对照审计**（22 条欠账：高×2/
> 中×9/低×11），修 4 条、登记其余（登记簿见 设计说明.md v0.10.0 节）。回归 selfcheck 15 +
> smoke 29 + shellcheck 17 + node:test **672 全绿**（0.9.0 基线 643 → +29）。

- **预算限额进配置（v0.9.0 登记项①清零，25 用例）**：顶层 `budget.{dayLimitTokens,taskLimitTokens,weights}`
  （`parseBudgetLimits` 非法值响亮忽略不拒启、显式 null = 显式关、`'1'` 不做字符串数字化）
  → BudgetManager 构造直传；**persistPath = logDir/budget-day.json 自动接线**（「重启清账
  绕限额」旁路关闭）；admin 热切两键 `budget.dayLimitTokens`/`budget.taskLimitTokens`
  （`StartedGateway.registerAdminApplier` seam + `budgetAdminIo`，与 budgetEnforce 解耦
  恒注册——影子态即 E15 调参通道；非法值 207 逐键拒绝原值不变）；`BudgetManager.setLimits`
  （只改限额不触碰状态机：降额不回溯闩锁、升额不解除 pause、trips 不清、权重刻意不在
  seam、热切值不落盘）；status 视图加 `budget.persist` 字段。**超限行为拍板：暂停准入
  单路（「降 batch」不做）**。
- **sentinel loop-lag 静默失效修复（4 用例）**：旧实现读不存在的 `/scheduler/self` 恒
  unknown → E8 阈值告警永不出；改读 health 端点 `self.p95`（`createLoopLagCheck` 工厂 +
  fetch 注入 seam，`LOOP_LAG_P95_MAX_MS=250`），取不到数不误报口径原样。
- **影子告警可测化**：内联闭包提取为 `createShadowBudgetCheck` 导出工厂（接线行为逐位
  不变，注入时钟直驱单测）。
- **文档勘误**：DESIGN §5.3（预算/台账全档照记 = E15 影子期有意偏差，收窄留 P3）/§11+
  §24.4-C9（`/scheduler/self` 口径统一）/§14.1（预算键条目 + TS 键面勘误横幅）/§29.4-2
  （限额进配置定版注 + 超限拍板）；retry.ts/errors.ts 尝试数语义注释（TS 实况：
  gate1MaxAttempts = Gate1 域**总尝试上限**，非「重试次数」——行为统一连 E11 格7 判据
  属登记项）；events.ts/shadow-report.ts 两处「两态」旧注释改三态；cordis.patch.yml 预算
  配置说明注释块（config 块本身零改动）。
- **已知勘误登记**：VERSION 文件 v0.9.0 发版时漏升（0.8.0 → 本批直跳 0.10.0）；壳层
  AuditLog 实际落盘 `<logDir>/agentos-shell.ndjson/scheduler.ndjson`（目录名带后缀的既有
  怪相——语义无害但与文档「独立文件」不符，修法动 stats.ts 构造语义待拍板，见
  docs/budget-limits-notes.md §7）。

## 0.9.0（§19 三态协调 + E15 序列聚合 + 预算 enforce：登记项清零批）

> 三并行子智能体（worktree 隔离：feat/rt3-gateway / feat/shadow-seq / feat/budget-enforce）
> + 架构师契约桩预提交（master=da01456）与 A→B→C 合并，每支全量回归。v0.8.0 批登记的
> 四项「仍缺」**全部清零**，代码侧自此无已知欠账。回归 selfcheck 15 + smoke 29 +
> shellcheck 17 + node:test **643 全绿**（0.8.0 基线 607 → +36）。

- **§19/§5.12 Retry-After 三态协调（Agent A，12 用例）**：`absorb429()` 重写三态决策器
  （预算内 absorb → 预算耗尽且水位 <`gateway.queueFullRatio`(缺省 0.9) 时 **park**
  （`clamp(上游头,500ms,30s)`，无头 500ms 地板）→ 水位满才 passthrough，surfaced
  Retry-After = max(上游头, 熔断剩余冷却)）；`pump()` 子队列队首冷却门（`item.notBefore`
  整条跳过原序保留，starve/DRR 零扰动，deadline/T1 照兜底）；`circuitRemainingMs()`
  accessor；`gateway.queueMax`/`queueFullRatio` 可配 + admin 热切 applier；status429
  事件 parked 态 + 真实归因域；B3 台账/statsSnapshot 三态计数。**T1 重入不重置修正**：
  旧码逐轮 `Date.now()` 重置到达时间拉长 T1（实现 bug），改 `firstArrivalTs` 一次捕获
  + 准入 race 按剩余预算——设计正确化，既有断言零调整。shadow 永不 park（显式拍板）。
- **E15 dump 序列聚合机检（Agent B，13 用例）**：`aggregateShadowDumps`（重启三信号
  分段/validSamples 序列 max/peakWindows 高峰拍保守累计——永不虚报/gap 只报告不否决/
  乱序稳定排序/同拍折叠）+ `judgeShadowSequence`（序列版判据，阈值复用缺省）+
  `readShadowDumpSequence`（io 注入 fail-open）+ `scripts/shadow-judge.mjs` CLI
  （exit 0 达标 / 1 不达标 / 2 用法错，E15 真机门机判操作面）。
- **§29.4-2 预算准入 enforce（Agent C，11 用例）**：`budgetEnforce` 开关（**缺省 false=
  影子，行为零变化**）→ `setAdmissionGate` 注入网关准入前单次裁决；拦截 = 503
  `BUDGET_BLOCKED` 契约帧（Retry-After=本地日切剩余）+ BUDGET_BLOCK 审计行；
  fail-open 双保险（gate 抛错/返回 undefined 一律放行）；dispose 链先拆闸再停网关。
  注意：壳层 BudgetManager 尚未接限额配置（limit=null 恒放行），开关 on 也不实际拦截，
  限额进配置属后续批。
- **文档**：DESIGN 管理面端点旧口径勘误（无 `/scheduler/self`、drain=`/drain`）、
  §30-P2「三态未回树」回写、§27-E15/§29.4-2 注记；设计说明 v0.9.0 批次映射 +
  登记项清账。

## 0.8.0（P2 调度核恢复 + E15 影子工具链 + 小件收口：审计清单清零批）

> 三并行子智能体（worktree 隔离：feat/p2-sched-core / feat/e15-shadow-kit / feat/small-items）
> + 架构师契约桩预提交（master=e64b471）与 A→B→C 合并。审计（v0.7.1 批）揪出的
> 「横幅外静默丢失件」与可预制残留清单**全部清零**。回归 selfcheck 15 + smoke 29 +
> shellcheck 17 + node:test **607 全绿**（0.7.1 基线 521 → +86：sched 32 / shadow 25 / 小件 29）。

- **P2 调度核恢复（Agent A，32 用例/约 90 断言）**：`src/scheduler.ts`——
  ①`waiveExtensionMs()` 精细豁免（adaptive 态：位置感知 × 在途 E[service] 剩余，
  豁免一次；fixed 态保持 P1 +1000ms 逐字节不变——对照开关缺省 fixed 行为零变化；
  **T1 封顶键定案 = `deadlineMs`**，normalizeConfig 机检 deadlineMs ≥
  admissionTimeoutMs 同源语义）；②`reserveSlotForHigh`（§18 starve 扣留：starveArmed
  先于 pickNext 采样、非 high 候选扣留改放 high 队首；缺省 false）；③
  `identityDispatchSnapshot()`（`prio|mode|identityKey` 键 1024 上限，进
  statsSnapshot.identityDispatch）；④`registerAdminAppliers(map)` 三 applier
  （rpm/queueDeadlineMode 热切/reserveSlotForHigh，非法值 throw）——§29.4-16
  /scheduler/admin/config 路由从桩变活；⑤测试 seam 加法：`now()` 时钟注入贯通
  Unit→TokenBucket、`onTick` 转公开、`Unit` 导出、`adminConfigSnapshot()` 只读面；
  tests/sched 32 用例（DRR 前缀类/echo 提级/absorb429 三态语义/watchdog/T1 边界/
  adaptive 豁免恰一次/扣留/热切）。**遗留**：§19 网关侧 Retry-After 三态协调
  （park/水位）仍未回树，DESIGN §30 已登记随 M7 校准批次补。
- **E15 影子工具链（Agent B，25 用例）**：`src/gateway/shadow-report.ts`——
  `judgeShadowSampleSize` 判据器（≥200 有效样本 + ≥20 高峰窗；**fan-out≥4 按直方桶
  语义定案 `'5-9'+'10+'` 保守读法，永不虚报**）+ `suggestConfigTuning` §14 回写建议器
  （只生成不回写）+ `summarizeShadowBaseline`（流式占比 + 429 三态聚合）+
  `startShadowProfileDumping`（logDir/shadow-profile.json temp+rename 原子落盘，
  影子态才挂、enforce 恒零开销、dispose 收停、fail-open）。**遗留**：status429 事件
  契约仅 absorbed/passthrough 两态（park 只在调度核内），3–7 天累计判据需对 dump
  序列聚合（E15 行已注记）。
- **小件收口（Agent C，29 用例）**：①budget.check 影子闸门（src/index.ts 三桥处
  admit/usage 两点，只告警不拦截：bus `budget/near-limit` + 壳层独立
  `agentos-shell.ndjson` 的 BUDGET_WARN 行；超限上升沿一次，日切复位；限额缺省
  null 零输出；fail-open）——**enforce 拦截闸门仍归 E15 校准**；②/agentos/status
  subsystems 补 budget snapshot 与 ledger reconcile 合计视图（段内加字段）；③
  sentinel instanceCount 恒真桩 → 真核对（探活 127.0.0.1:port/__agentos/health，
  失败=无法判定不误报；本壳 client 态且应答 plugin 吻合 = 第二实例红灯）；④缺失
  专测补齐（AuditLog 批量/背压/行种 + injectUsage F2 红线白名单 + instance-probe）；
  ⑤文档措辞对齐实况（DESIGN「文件锁」→「探活仲裁」4 处、§11 鉴权口径、设计说明
  tests/p25·p5c 勘误注）。
- **已知问题（环境级，复跑即绿）**：高并行 node:test 下偶发 runner IPC 反序列化错
  与 poolpersist B2 tmpdir 竞态（基线树亦复现，非本批引入）。

## 0.7.1（真机门前置修复批：挂载态三连 + E 系执行套件 + 错误契约统一）

> 本批不新增内核能力，全部砸在「真机门到得了」上——审计 + 知识库双路独立复核
> 发现 v0.7.0 之前的 agentos **在 desktop 上从未真正挂载/加载过**（所有「等用户
> 重启」的前提底下还有三层前置缺失），本批一次修平，并交付 E11–E14/M3/M8-live
> 的可执行套件。回归 selfcheck 15 + smoke 29 + shellcheck 17 + node:test 521 全绿
> （0.7.0 基线 467 → +54：e-gates kit）。

- **挂载态三连修（审计 B 双证）**：①desktop profile `dsh.profile.bundles` 补
  `dsh-plugin-agentos`（原 8 项无它——`dependencies`+`node_modules` 在场 ≠ 宿主
  加载；旁证 2026-10-11 crash log 曾以旧名 `dsh-plugin-agentos-ts` 挂载、更名后
  未回挂；`dsh-plugin-context-trim` 同缺同批补入，E14 门控验收依赖它）；
  ②package.json `files` 白名单补 `lib/`——`file:` 打包挂载此前根本不带
  `lib/client.js`；③package.json 补 `exports["./client"]` +
  `dsh.client.platform: "web"`——官方 client-modules 机制的入口声明（KB
  `client-modules.md` + crash log 双证），缺它客户端半边是死代码。
- **错误契约统一（cell-7 裁决）**：DESIGN §5.12 补「Gate1 耗尽的返回形态」定版注
  （2026-10-15）——持续 5xx 打满 Gate1 = **末个上游 5xx 原样透传**（返回形态，
  保留上游错误体；冻结契约表本无 Gate1 耗尽行，「502 GATE1_EXHAUSTED」是实现内部
  表衍生的幻影预期），抛出形态（传输层耗尽）才发 502 帧。实现侧：
  `ERROR_CONTRACT.GATE1_EXHAUSTED` 504→502（原为死元数据，运行时
  `FRAME_STATUS` 一直是 502）、`FRAME_STATUS.PRIMITIVE_BROKEN` 500→502 对齐
  §6.4「记账按 502 归档」；E 系执行单格 7 同步。
- **E 系真机门执行套件（子智能体 C，feat/e-gates-kit 三提交合并，+2844 行）**：
  `scripts/e-gates/`——preflight（挂载副本四连/key ref 探测/8391 探活/mock 在位）、
  e11-cell（八格装配器：自动起 mock+standalone 网关、自动驱动流量、mock 自报+
  审计采集、四元组进 worksheet；端口 8397 避单例探活；格 1/8 dedup 规避、格 2
  deadline 收窗、格 7 返回形态定版）、e14-doctor（/agentos/status doctor+tasks
  路由 Bearer 探活+stats 视图）、m3-m8-pack（JSON 形态切换包生成器，YAML 实况走
  手工定制包 `docs/m3-m8-live-pack.md`）+ `lib/` 四共享模块 +
  `tests/e-gates/` 54 用例 + `docs/e-gates.md`（与执行单逐节映射）。
- **key 引用定案**：挂载 patch `apiKeyEnv` GLM_API_KEY→`ZAI_CODING_CN_API_KEY`
  （该 ref 已在 `.credentials.yaml`，ctx.credentials 按请求解析；三候选 key 对
  coding/normal 端点探针均 200，选名实相符者，免设用户级环境变量）。
  preflight P2 同步为 ref 探测。
- **知识库笔记增补**：`docs/kb-integration-notes.md` 三条（dormant
  settings-driven posture / bundles 挂载事实 / client.js 官方入口硬约束）。
- **审计残留（归 v0.8.0 批次，本批不动）**：P2 静默丢失件（applyConfig 热校验/
  deadlineMode 对照开关+精细豁免/reserveSlotForHigh/identityDispatchSnapshot）、
  budget.check 准入闸门接线、sentinel instanceCount 真核对、scheduler 直接单测、
  E15 影子工具链。

## 0.7.0（P4/P6/P5 内核 + 壳后半总装批次：改名事故丢失件的第二批（收官批）重建）

> 背景接续 0.6.0：本批把勘误横幅所列的**全部剩余丢失件**一次重建完毕——P4 console、
> P6 mem、P5 taskmgr+客户端面板、C7 哨兵、AGENTS 纪律段、tools 壳后半、P8 壳层桥接。
> 三并行子智能体（git worktree 隔离：feat/p4-console / feat/p6-mem / feat/p5-taskmgr）
> + 架构师契约桩预提交与 buildSys 总接线。**回归 selfcheck 15 + smoke 29 + shellcheck 17
> + node:test 467 全绿**（0.6.0 基线 298 → +169：p4 36 / p6 38 / p5 67 / p5b 28）。
> 至此 §29/§30 勘误横幅所列丢失清单全部进树，「以仓库实际文件为准」与文档描述重新一致。

- **P4 console（Agent A，36 用例/228 断言）**：`src/console/`——host（§8.1 三模式/
  持久壳池 pwsh→powershell 候选回退/两段超时 taskkill→grace→/F/独立池
  CONSOLE_POOL_BUSY/F11 23h 保留/F12 归档互锁 probe+drain/会话级联 kill）+ text
  （UTF-8 流式解码/CP936 乱码启发式/tailLines）+ ledger（C8 shells.json 原子写/
  bootId 陈旧判定/reclaimOrphans 跨 boot 收割）。**实弹收获**：PS Base64 提交
  三层闭合少一括号即 MissingEndParenthesisInExpression 静默挂死（真进程测试当场
  抓获）；纯 cmdlet 不设 `$LASTEXITCODE`，哨兵回退 `$?` 两态。真机 E13-⑤/⑥ 待验。
- **P6 mem（Agent B，38 用例/238 断言）**：`src/mem/pool.ts` MemPool——§9.1 布局
  （swap/checkpoints P9 不建）+ §9.2 全 syscall 面（alloc/read/write/free/persist/
  share/retain/release/readShare/gc/gcSession/reclaimOrphans/stat/scratchJobsDir，
  全结构化返回）+ §9.3 P6 分期（配额 MEM_OOM 恰等额放行/write 增量 charge/生命周期
  GC/孤儿台账∪磁盘双对照/水位>90% 简化驱逐）+ E12-⑥ 逃逸三路白名单 + EBUSY 补偿
  删除队列 + pool.json temp+rename。加法式扩展：MEM_IO 码/addRef/diag。
- **P5 taskmgr + C7 + 纪律段 + 客户端面板（Agent C，67 用例/320 断言位）**：
  `src/taskmgr/`（redlight 单灯 10min TTL 惰性过期/aggregate 六源聚合 F5 三档/delta
  零流量差量/publisher 零定时器 tick 面/route 三路由——SSE 订阅先缓冲后全量按
  (ts,seq) 新鲜度补放、Bearer+`?token=` 双通道）+ `src/sentinel.ts` 填实（五项核对
  防抖/去重/恢复跨 stop）+ `src/discipline.ts` 填实（shadow 恒 null 锁死）+
  `lib/client.js` 免构建 ModuleLoader 面板（keyed slot key='agentos-taskmgr'/
  priority=424242 唯一值——同 key 同 priority 撞车=白屏教训；SSE 消费/F5 按钮规则/
  防御式 apply）。
- **架构师接线**：契约桩五件预提交（console/mem/taskmgr types + sentinel/discipline
  骨架）→ `normalizeConfig` 补 §14.1 mem/console 归一键（丢失批次指出的真机阻断
  隐患，selfcheck 键集机检同步）→ tools 壳后半三件（mem＿＊九工具/console＿＊两工具/
  steer 回投+归档互锁 wiring，tests/p5b 28 用例）→ 遗留小项（pool persist
  tmp+rename 原子写统一、affinityView 暴露 borrowed/borrowLimit）→ `index.ts` 壳 v2
  buildSys 总接线：网关事件三桥（八事件→AgentosBus gateway 频道；admission→ledger
  commit/usage→deliver+budget.record/left broken→break）、红灯判据（§29.4-18 sess:
  身份置红）、mem 池注册表（cwd 惰性建池+sessionId→cwd 学习表桥 jobsDirOf→
  scratchJobsDir）、任务管理器三路由+1s tick（无订阅者 5s 降频）、kill-subagent
  best-effort（中断/暂停准入 pending-E13 显式灰）、C7 哨兵 60s 挂载、纪律段 enforce
  注入、/agentos/status subsystems 视图。
- **真机门不变**：E11（P1.5 错误映射）/E12（mem）/E13（console+面板）/E14（共挂）
  等用户重启 desktop（挂载刷新三件套：删 profile 副本→pnpm install→自检）；
  M3/M8-live、E15 影子、P3（E16）照旧按序。

## 0.6.0（遥测层 + P8 数据内核重建批次：改名事故丢失件的第一批重建）

> 背景：2026-10-11 目录改名（dsh-plugin-agentos-ts → dsh-plugin-agentos）经 git-archive
> 迁移丢失旧仓 .git 及 15 个提交，恢复批次（0.5.0）只重建了网关主线；设计文档标记
> 「已落地」的遥测件与 P4–P8 内核实际不在树中（详见 DESIGN.md §29 勘误横幅）。本批按
> 幸存契约（docs/telemetry-notes.md 全文 + DESIGN §29.4）重建第一批，三并行子智能体
> （git worktree 隔离）+ 架构师接线；**回归 selfcheck 15 + smoke 29 + shellcheck 17 +
> node:test 298 全绿**（新增 145 用例：p2b 45 / p8 59 / p2e 39 + 架构接线 e2e 2）。

- **B4 usage 适配层（telemetry-notes §1，Agent A，58 断言）**：`src/gateway/usage-adapter.ts`
  实装 matchUsage 四档识别（deepseek-flat > anthropic > openai-details > openai-plain，
  扁平优先；DeepSeek input=miss 即 949=768+181 口径；OpenAI prompt 含 cached 取差；
  不可识别 → null 计 usage_absent）+ mergeUsage 逐字段 MAX（§17 SUM 双记反例）。
- **B3 身份台账（§3，Agent A，50 断言）**：`src/gateway/identity-ledger.ts`——
  admission/status429/usage 三事件记账（到达口径含背压拒）、inFlight 平衡封底、
  1024 lastSeen 驱逐、top-16、queuedProvider seam（scheduler 队列实时值注入）。
- **C10 缓存遥测（§4/§8，Agent A，72+47 断言）**：`src/gateway/cache-telemetry.ts`——
  BucketRing 30×10s 同槽跨期清零、token 加权三级命中率、样本判定不稀释、骤降
  sticky-self-clearing（CACHE_DROP_ALERT）、cache_migrate per-pool total+32 环形+
  池数 8 驱逐、CACHE_CHURN 滑窗去抖自恢复。
- **P8 数据内核（§29.4-1/2/4，Agent B，59 用例 244 断言）**：`src/events.ts`
  AgentosBus（7 频道/三态 pattern/512 重放环+since 补读/慢消费者隔离不反噬发布方）、
  `src/budget.ts` BudgetManager（日/任务双限额、§17 权重 cacheRead 0.1/cacheWrite 1.25、
  本地时区日切、flag/pause 上升沿恰一次、temp+rename 原子台账）、`src/reconcile.ts`
  DeliveryLedger（commit/deliver/break 三事实 append-only ndjson、崩溃残余 stale、
  per-upstream 对账报告、字段 id/t 对齐审计行可 join）。本批为独立内核（单测锁定），
  壳层事件桥接随后续批次接线。
- **去重窗口/容量探测/影子遥测（§29.4-14/§29.4-13/§9，Agent C，39 用例 163 断言）**：
  `src/gateway/dedup.ts`（2s 指纹窗、stream 恒放行、settle/fail 结算、DEDUP_LEADER_GONE
  不悬挂）、`src/gateway/capacity-probe.ts`（默认仅 GET /models 测 RTT，model+apiKey
  在场才发最小 chat 探 TTFT；绝不 throw；RTT P50→sem 经验映射）、
  `src/gateway/shadow-telemetry.ts`（fan-out 直方/前缀塌缩率/在途轨迹事件流重建 300 点/
  loop tax 直通；enforce 恒空剖面；绝不 setInterval）。
- **网关事件流 + 架构师接线**：`src/gateway/events.ts`（八事件类型映射 = P8 桥接契约 +
  同步分发/订阅方隔离）；scheduler 注入事件流（admission queued/admitted/timeout/
  backpressure/left + circuit 三态 diff + usage 恰一条/ok），release 增 ReleaseMeta
  （SchedulableRequest.id）；proxy SseTap offerUsage/canonical/vendor/simCache + 非流式
  2xx usage 旁路 + x-sim-cache 捕获；stats.ts AuditLog.followEvents（USAGE/CIRCUIT/
  CACHE_DROP_ALERT/CACHE_MIGRATE/CACHE_CHURN 行种，构造期直连消除首请求前盲窗）；
  gateway.ts 组装面：遥测消费者 attach + /scheduler/stats 顶层
  identities/identityModes/usage/cache/dedupHits/probes 段 + per-upstream .usage/.cache
  视图 + **去重窗口接入 runScheduled**（指纹=路由后成员+体哈希；leader 终态回放给
  follower，未结算 follower 最多等 admissionTimeoutMs 后自转发 fail-open）+ status429
  两态事件 + 容量探测 fire-and-forget（默认 off，只落 probes 视图+PROBE 审计行）+
  normalizeConfig 新增 cacheTelemetry/dedup/capacityProbe 三组键（selfcheck 键集机检同步）。
  **行为变更一处：smoke 场景 A 请求体逐条唯一化**（同体并发请求现被去重合并——特性语义，
  6 条同体请求只打上游 1 次）。
- **杂项**：`.gitattributes`（eol=lf）；dist/ 摘出版本库（.gitignore 自始排除，desktop
  file: 挂载消费磁盘态）；DESIGN.md §29/设计说明.md 加「改名事故丢失勘误」横幅；
  VERSION 0.4.2 → 0.6.0（health 端点）。

## 0.5.0（deferred 补齐批次：多 key 轮转 + work-steal 真实改派 + per-upstream 覆盖 + 多池持久化）

三并行子智能体（git worktree 隔离）+ 架构师接线，v0.4.0 批次遗留清单全部落地：

- **`src/keys.ts` KeyPool 多 key 故障轮转（§29.4-15，Agent A，26 用例 122 断言）**：
  `upstreams[].apiKeyEnvs: string[]` 多 env 名（归一口径 keys = apiKeyEnvs ?? [apiKeyEnv]，
  内联 apiKey 在场时单 key 优先）；只做故障轮转不做负载轮转——401/403 → key 永久停用
  （KEY_DISABLED）、429 → key 冷却 60s 并轮转首选（KEY_COOLDOWN/KEY_FAILOVER）、到点惰性
  复活（KEY_REVIVED）、全灭发 KEY_POOL_EXHAUSTED；网关侧接线：每转发前 `pick()`、401/403
  **同 slot 内换 key 重发**（Gate1 之外不重新排队，有界=可用 key 数，全换尽才透传给客户端）、
  429 喂 `onRateLimited`、**enforce 态有效并发 = min(AIMD sem, 可用 key 数)**
  （scheduler.setSemCap；shadow 态不封顶）；单 key upstream 逐位退化现状；审计/事件只带
  env 名绝不带 value；`/scheduler/stats` 新增 `keys` 视图（仅多 key upstream）。
- **work-steal 网关侧真实改派（§5.8.2/§5.8.3，Agent B，7 用例 98 断言端到端）**：
  `poolMgr.canSteal` 六守卫接入 runScheduled——batch 优先级 + `x-agentos-quality-tolerant: 1`
  + little 池拥堵 + 某 big 池全员队空 + 借用额度 < max(1, floor(workStealMaxShare×C_big))；
  先验目标可转发性后占额度（杜绝「借而不改」）；borrow 持续整个逻辑请求生命周期（429 吸收
  重排队同步复得额度）、离场即还（幂等，含 drain/准入超时/acquire 拒绝三条不经 drop 的
  退出路径）；不写绑定、不计 cache_migrate；改派落 work_steal 审计、被拒落 work_steal_skip。
  **顺带修复 0.4.2 缺陷：池成员采纳判定位不认内联 apiKey**（改用 keyEntriesOf 口径）。
- **per-upstream retry/RPM 覆盖 + 多池各自持久化（§14.1/§5.13，Agent C，33 用例 108 断言）**：
  `src/upstream-policy.ts` 纯函数解析 `upstreams[].retry{maxRetries,retryableCodes}` 与
  `rpm/rpmBurst` 覆盖（缺省键回退全局；maxRetries 域 [0,maxTotalAttempts-1] 越界 throw 含
  §5.12；码集 400..599 整数、空数组=全不可重试；null=停用/派生透传）——proxy.forwardWithRetry
  增可选 `policy.retryableCodes`（缺省行为逐位不变）；`src/pool-persist.ts`
  `resolvePoolPersistPaths`（显式 string 优先 / 显式 null 不持久化 / 缺省单池 pool.json、
  多池 pool.<id>.json 防互踩）；pool.ts persist 增第三形态 `perPool`（poolId→绝对路径各落
  各文件：损坏/版本不符只丢该池、按池内容脏检只写脏池、单池写失败不连坐；legacy
  {path}/{path,poolId} 两形态行为一字不改）。gateway 接线：normalizeConfig 新收
  apiKeyEnvs/retry/rpm/rpmBurst + `routing.workStealMaxShare`（0.4.x 起配置面声明但未接线，
  本版起喂 PoolManager）；`/scheduler/stats` 的池绑定表改 perPool 多文件。
- 回归 = build + selfcheck 15 + smoke 29 + shellcheck 17 + node:test **153 套件**全绿
  （基线 87 + keys 26 + wsgw 7 + policy 16 + poolpersist 17）。
- 已知偏差（E11 校准时统一）：`upstreams[].retry.maxRetries` 口径与 `gate1DecideEx` 一致
  （本实现内 = 总尝试数），设计书 §14.1 措辞为「重试次数」——两类口径的全局缺省行为一致
  （=2），显式覆盖时按本实现口径生效。

# Changelog

## 0.4.2（upstreams[].apiKey 内联 key + 真实上游首打）

用户拍板「别搞环境变量，就整个配置文件测试」：

- **`upstreams[].apiKey` 内联明文 key**：与 `apiKeyEnv` 二选一（内联优先），两者皆缺
  仍按 §14.2 拒绝启用（503 响亮失败）。resolve 统一走 `apiKeyOf()`（网关四处
  key 判定位全收敛：路由 503 闸、调度转发、直通、池成员注册表）。normalize 归一：
  空串丢弃。⚠️ 内联 key 会随配置文件落盘（profile 副本/仓库）——本地测试便捷形态，
  生产挂载仍建议 apiKeyEnv。
- **真实上游首打（standalone 网关 + gitignore 的 `agentos.config.glm.json`）**：
  本地测试使用供应商文档中的 OpenAI 兼容端点；凭据只存本机忽略的配置，不入库。旧配置片段：
  `https://open.bigmodel.cn` + rewrite `/v1 → /api/coding/paas/v4` + 模型
  `glm-5.3-flash`（凭据库里的 key 是 enc:v1 加密态不可用；`/api/anthropic` 是
  harness 专用形态，OpenAI 兼容面走 /api/coding/paas/v4）。实测（sem=4）：
  顺序单发 200/4.6s；8 连发 6×200 + 2×503 QUEUE_TIMEOUT（admissionTimeoutMs=10s
  硬顶，排队→放行→超时三级语义逐字复现）；AIMD 延迟通道**实弹触发**——TTFT
  median 5091ms > L_target 350ms 且积压正增 → sem 4→2（双条件门控工作），
  streak=6 被延迟门槛拦住（加性增双门槛工作）；circuit 全程 closed（GLM 未 429，
  sem=4 恰在其 ~5 并发上限内）；零 429/零泄漏（admitted=completed=9）。
- 回归 = build + selfcheck 15 + smoke 29 + shellcheck 17 + node:test 87 套件全绿。
- `agentos.config.glm.json` 已 gitignore（含明文 key，永不入库）；提交面只有
  代码/测试/文档。

## 0.4.1（真机上游切 GLM：rewrite 路径改写 + 单 upstream 4 并发）

用户拍板（2026-10-11）：DeepSeek 200 并发压不出调度语义，测试与真机上游改用 GLM
（低并发账号，网关 4 并发即可真实触发排队/429/AIMD 降容）：

- **`upstreams[].rewrite` 新配置**（OpenAI 兼容上游版本前缀适配）：rest 前缀
  `from → to` 仅替换一次、其余原样透传；调度端点与直通端点同样生效。
  GLM 例：`{ from:'/v1', to:'/api/coding/paas/v4' }` ⇒ 客户端
  `/v1/chat/completions` → 上游 `/api/coding/paas/v4/chat/completions`。
  normalize 归一：from/to 必须以 `/` 开头，非法整体丢弃。
- **cordis.patch.yml 挂载配置切 GLM**：单 upstream `glm-main`（§5.8 并发是
  per-upstream 信号量，同账号多 alias 会合计超限；批次优先级走 unit 内三级子队列）、
  `concurrency: 4`、key = 用户级 env `GLM_API_KEY`、默认编码计划端点
  （普通 key 把 rewrite to 改 `/api/paas/v4`，装反 401/403）。
  GLM 并发超限 429 无 Retry-After 头 → 归因走「无头+桶未触底→并发域」兜底（§5.5），
  恰为期望语义。env 缺失时该 upstream §14.2 拒绝启用（503 响亮失败）。
- **tests/p2d/rewrite.test.mjs**（4 用例，真实 HTTP 双端）：改写命中/无 rewrite
  透传/直通端点改写/前缀不匹配不改写。回归 = build + selfcheck 14 + smoke 29 +
  shellcheck 17 + node:test 87 套件（559 断言）全绿。
- `agentos.config.json`（sim mock 驱动）的 `deepseek-main` 别名沿用不改
  （指向 127.0.0.1:9001 mock，与真机上游无关）。

## 0.4.0（P2 策略完善 + P2.5 多 upstream 内核：三并行子智能体 + 架构师接线）

三个并行子智能体（git worktree 隔离，冻结区零触碰）各交付一个纯内核模块，架构师统一接线
（types.ts 契约扩展 + scheduler 放行闸门 + gateway 协调面）。**回归面 = build 零错 +
selfcheck 13 + smoke 29 + shellcheck 17 + node:test 83 用例（525 断言）全绿**：

- **§5.7 熔断器 `src/circuit.ts`**（Agent A）：三态惰性翻转、时间窗（60s）×样本窗（20）双上限、
  开闸最小样本 5、open 30s → half-open 单探针；反馈分类 429/4xx 显式不入窗
  （「负载与健康是两条通道」可运行时验证）。
- **§5.6 令牌桶 `src/tokenbucket.ts`**（Agent A）：rate=RPM/60、burst=C；对称小 AIMD 执行面
  （applyPenalty 封底 / calibrateWindow 有头直校·无头按观察间隔）；惰性补币 + tick 兜底 +
  onAvailable 唤醒钩子。
- **§5.5 AIMD 三通道 `src/aimd.ts`**（Agent B）：错误通道（并发域 429/超时 ×0.5）、
  延迟通道（TTFT median 每 5s 窗口结算，超标×积压正增长双条件门控）、成功通道（streak 20 +
  延迟达标双门槛）；429 归因（Retry-After ≤1.5s→并发域 / 分钟窗头→速率域 / 无头→令牌桶触底
  启发式，证据留痕）；速率域对称小 AIMD 决策策略（罚 factor+floor / 恢复窗校准）；shadow 态
  只遥测不 apply。
- **§5.8/P2.5 PoolManager `src/pool.ts`**（Agent C）：绑定键 `sess:`/`pfx:`+会话盐子键、
  pow2 放置 + 有界负载疏散滞回 + θ 改派、CACHE_MIGRATE 恰三类计数（首次绑定/疏散/放置不计）、
  反馈升级四条件单向谓词、work-steal 六守卫谓词+借还记账、`{version:1}` 持久化（损坏空表启动
  绝不拒启）、affinityView stats 面。
- **架构师接线**：① scheduler 放行双闸门（熔断探测位→令牌桶→sem，桶拒绝先还探针位防
  half-open 泄漏，被闸 item 原样退回队首）；release 按 outcome 喂反馈分类（watchdog→
  timeout-kill、Gate1 耗尽→upstream-5xx、PRIMITIVE_BROKEN→gate2-broken、429 吸收→纯记账）；
  429 归因入口（头+桶触底启发式喂 classify429）；tick 补桶币+喂积压。② gateway normalizeConfig
  扩 §14 P2 面（pools/routing/rpm/rpmBurst/circuit/aimd，池 members 校验失败拒启）；请求路径
  先池 resolve（§5.8.3 先于身份合成）再排队；SseTap ttfbMs（流式）/serviceMs（非流式）喂
  AIMD 通道二；Gate1 终态失败（返回或抛出形态）触发反馈升级换 big 重发（一次性单向）；
  `/scheduler/stats` 顶层 affinity 键。③ types.ts 契约同步（ReleaseOutcome/LatencyReport/
  SchedulerStats 扩展/PoolConfig；upstream class 修正为 'big'|'little'）。
- **本批明确 deferred**：work-steal 网关侧真实改派（谓词与记账面已就绪）、多 key 轮转
  （keys.ts）、per-upstream retry 码集/rpm 覆盖、多池各自持久化文件。
- selfcheck 随 §14 配置面扩展更新断言口径（defaultConfig 键集 + upstream class='big'）。

## 0.3.0（正名：接管 `dsh-plugin-agentos` 名号，吸收 legacy 语义文档）

用户拍板「旧版删掉、只留 TS 版、名字正常叫」后的正名批次：

- **包名与插件 id**：`dsh-plugin-agentos-ts` → `dsh-plugin-agentos`（package.json `name`、
  cordis.patch.yml `id`/`name`、`PLUGIN_ID`、selfcheck/smoke 断言口径同步）。
  ⚠️ identityOf 的 messages 前缀与单例探活识别面随之变化——与其他实现不再互认 foreign
  属预期（legacy 已删，无共存方）。
- **语义文档吸收自 legacy 仓（删除前迁出）**：`DESIGN.md`（v2.3，唯一语义事实来源）与
  `设计说明.md` 落仓库根；`docs/` 新增 `kb-integration-notes.md`（dsh 宿主 API 事实）、
  `p2b-notes.md`（机制拍板）、`telemetry-notes.md`（遥测契约）、`p2-spec.md`、
  `CHANGELOG-legacy.md`（legacy 发行史存档）；`LICENSE`（MIT）随迁。
- **文档全面改指仓库内路径**：README/INTEGRATION/types.ts 原先指向
  `../dsh-plugin-agentos/DESIGN.md` 的引用改为仓库内相对路径。
- 目录同步改名 `plugins/dsh-plugin-agentos-ts` → `plugins/dsh-plugin-agentos`；
  desktop profile 依赖与 bundles 条目同步更新。

## 0.2.2（整体校对：身份档/429 纪律/自健康接线/资源与配置修正）

卸载旧版 JS 插件、TS 版独占 Desktop 挂载后的首轮整体校对（逐文件），8 项修复：

- **身份档失真（§5.3）**：调度协调器把 upstream alias 当 `identityOf` 的 messages
  前缀传入——同 upstream 全部匿名请求塌缩为同一身份，per-identity DRR 公平与回声
  提级全部失真。改为从请求体解析 `JSON.stringify(messages).slice(0,512)`（JS 版同语义）。
- **429 重试纪律（§5.13）**：`forwardWithRetry` 的返回条件写成 `status!==429 && !retryable`，
  429 反而落进 slot 内退避重试（最长 30s×次数，恰与吸收循环相抵）。改为 429 立即
  返回协调器；smoke C3 口径同步修正（README「已知张力」第一条就此销案）。
- **SelfHealth 双重驱动**：内部 1s 定时器（autoStart 默认开）+ 网关 250ms 外部 tick
  同时采样，lag=实际间隔−1000ms 恒为负，自健康数据全成噪声。改为 autoStart:false
  + intervalMs 对齐外部拍频；dispose 补 `health.dispose()`。
- **常量漂移**：routes.ts 的 `PLUGIN_ID` 停留在旧插件名 `dsh-plugin-agentos`（探活
  契约 §5.9 的识别面！）、ADMIN_PATHS 列的是 JS 版路径。修正为 TS 实际值
  （'/ts' 后缀 + /scheduler/stats、/drain），gateway.ts 改从 routes.ts 导入
  HEALTH_PATH/PLUGIN_ID/SCHEDULED_PATH（单一事实来源，消除双份副本）。
- **悬挂计时器**：准入兜底（默认 120s）与 watchdog 兜底（默认 600s）的 race 计时器
  不 unref——每个正常完成的请求都留一个悬挂引用，高流量堆积、standalone CLI 退出
  被拖最长 deadlineMs。改用 unref 形态（活着照常触发，不阻退出）。
- **/drain 401 误用契约码**：鉴权失败原先打 `x-agentos-error: PRIMITIVE_BROKEN`
  （污染 doctor 错误分类），改 plain 401 JSON。
- **CLI DS_KEY 双语义防御**：DS_KEY 同时是 config-JSON 注入通道与默认 apiKeyEnv 名；
  装的是裸 API key 时 JSON.parse 即崩。改降级空配置 + stderr 警告。
- **挂载配置**：cordis.patch.yml 的 upstream 从 agentos-sim mock（127.0.0.1:9001 +
  DS_KEY）改为真机端点（https://api.deepseek.com + DEEPSEEK_API_KEY）；env 缺失按
  §14.2 响亮拒绝（503）。跑 sim 时临时改回，勿留 mock 地址上真机。
- 429 协调器 Retry-After 优先取 proxy 层已解析值（支持 HTTP-date 形态）。

## 0.2.1（修复 Desktop 启动即崩）

- 修复 dsh Desktop 0.2.0-rc.2 上挂载即整机崩溃（回落无插件模式、知识库等全部失效）的两个根因：
  1. `ctx.webServer` 属性访问在 cordis 4 代理上抛 `cannot get property "webServer"
     without inject`（连存在性探测都不允许）——改用知识库官方可选依赖姿势
     `ctx.get('webServer')`（无提供方得 undefined），插件激活不再炸宿主；
  2. `package.json` 声明 `dsh.client` 却无 `exports["./client"]` bundle，拖垮必需插件
     client-modules（`declares dsh.client but exports no "./client" bundle`）——删除该
     声明（本插件纯 host 侧，无客户端面）。
- `shell-check` 假宿主改为忠实模拟 cordis 代理（`get`/`effect` 之外属性访问一律抛
  without-inject），堵住「本地全绿、真宿主即炸」的测试盲区；断言 13 → 17 项
  （新增 S0 假宿主忠实性 ×3、S4c 路由未注册）。
- README「宿主差异备忘」修正：Desktop 宿主其实提供 webServer（同 boot 内硬 inject 的
  JS 版激活成功可证）；补记与 JS 版同端口互斥（8391 互认 foreign，§5.9 拒接管）。

## 0.2.0（宿主接入）

- 新增 dsh 插件壳：`inject=['webServer']` + `/agentos/status` 诊断路由 + effect 优雅停机 + §12.4 降级（`npm run shellcheck` 10 项断言）。
- 新增 standalone 网关 CLI（`bin: agentos-gateway`，可被 agentos-sim 直接驱动，E2-a 实测 PASS）。
- `package.json` 增加 `peerDependencies: @deepseek-ai/cordis ^4.0.4`，通过 dsh 0.2.0-rc.2 插件兼容闸门。
- keywords 补 `dsh-plugin`，description 补充 dsh 插件用途说明；README 新增「相关插件」引流段。

## 0.1.0（内核 TS 重写）

- 以纯 TypeScript 重写 dsh-plugin-agentos 内核：并发信号量、三队列 DRR（starve-aging / 自适应 deadline / watchdog / AIMD / 回声窗）、Gate1-2 透明重试、错误契约 8 码、单例与优雅停机。
- 零运行时依赖（仅 `node:` 内置模块）；devDependencies 仅 typescript + @types/node。
- 机检基线：`npm run selfcheck` 13 项、`npm run smoke` 29 项断言全绿。
