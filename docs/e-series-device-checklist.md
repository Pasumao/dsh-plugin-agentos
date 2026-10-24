# E 系真机验收执行清单（P1.5 / E11 + E12/E13/E14 备料，v0.5.0）

> 用途：dsh desktop 重启后按本单逐格执行。设计依据：DESIGN.md §5.12（错误映射契约表）、
> §23（验证纪律：mock 自报为裁判）、§27（E11–E14 行）；dsh 宿主事实：`docs/kb-integration-notes.md`
> §1.2（retryPolicy 两层重试 / Retry-After 语义 / maxDelayMs 配套）。
> 本单只列**离线测不了**的格子；网关侧行为已被 node:test/smoke/sim 覆盖的不再重复。

## 0. 前置（一次性）

1. **desktop 挂载刷新**（v0.5.0 副本）：
   `rm -rf "DSH_HOME\profiles\desktop\node_modules\dsh-plugin-agentos"`
   → 在 profile 目录 `pnpm install` → `node WORKSPACE\scripts\check-profile.mjs`（[PASS] 才继续）。
2. **provider 切网关**：目标 provider 的 `baseURL` 改 `http://127.0.0.1:8391/<upstreamId>/v1`
   （§5.1 路径寻址；upstreamId ↔ provider 一一对应）。
3. **dsh 侧重试对齐（§5.12/§19 配套条件，三件必须同改）**：
   - `retryPolicy.maxRetries` → **1**（=dshMaxRetries；维持总尝试 ≤6 的唯一取值）；
   - `retryPolicy.maxDelayMs` → **≥ 35000**（> 网关最大冷却窗 30s，否则 Retry-After 协调半途失效）；
   - 确认 `agent/request-error` waterfall 上没有其他插件接管 retry（kb-integration-notes §1.2）。
4. **测试上游**：mock-upstream 指配（`WORKSPACE\agentos-sim\mock-upstream.mjs`，`--capacity/--fail-rate/--hang-rate`）
   或直接用 GLM 真上游（`agentos.config.glm.json` 形态）。**判数据以 mock 自报
   （`/__stats` billed + request 计数）为准，不信网关自报**（§23 纪律 2）。
5. 启动顺序：mock → 网关（standalone 或插件壳）→ desktop。启动时逐条看 stderr 有无
   `skipping profile bundle`（有 = 兼容闸门拦截，先处理再测）。

## 1. E11 错误码 ↔ dsh retry 逐格映射（P1.5）

> 每格记录四元组：`(网关发出的 HTTP 码 / X-AgentOS-Error 码头, dsh 观察行为, mock 自报尝试数, 判定)`。
> 「预期」列来自 §5.12 契约表；任何一格「意外行为」（如 503 被判致命终结会话）→ 改映射不改 dsh。

| # | 注入手法 | 网关错误 | 预期 dsh 行为 | 特别断言 |
|---|---|---|---|---|
| 1 | mock `--hang-rate 1.0` + 网关 `admissionTimeoutMs=5000` | 503 `QUEUE_TIMEOUT` | 自动重发（retryableCodes 含 TIMEOUT） | 指纹回声提级在审计可见（echo） |
| 2 | 排队深度超 admission 预算（8 并发全 hang，并发 2） | 503 `QUEUE_TIMEOUT`（判据修正 2026-10-21：normalizeConfig 强制 deadline ≥ admission ⇒ 网关 race 恒先杀；`ADMISSION_TIMEOUT` 待高-2 批「race 交还调度核裁决」落地后恢复） | 同上 | Retry-After 头在场（admission race 帧 retryAfterMs=1000） |
| 3 | 先打满 queueMax（64）再发 1 条 | 429 `BACKPRESSURE` | **不被无脑重试**；结构化错误到模型（模型促分批） | mock 收到该请求次数 = 注入次数（无放大） |
| 4 | mock `--fail-rate 0.8` 触发熔断 open | 503 `QUEUE_TIMEOUT`（判据修正 2026-10-21 真机首跑：§5.7 方向差异定版「open 期间排队不转发、fail-open 于用户」（circuit.ts 头注/E3-d 验收原文「open 期间排队不转发而非 503 砸脸」）；open 态排队者由 admission 预算收成 QUEUE_TIMEOUT，`CIRCUIT_OPEN` 契约行在准入路径不可达（全树无 throw 点）——与 `ADMISSION_TIMEOUT` 同族死契约行，回收/取舍归高-2 关联批仲裁） | 自动重发（QUEUE_TIMEOUT 同族） | open 窗内 mock 收到请求 ≈0（排队不转发实证） |
| 5 | 网关 admin/drain 后立刻发请求 | 503 `DRAIN` | 退避自然对齐重启窗 | Retry-After ≥ 剩余排水秒数 |
| 6 | mock capacity 429 + `absorb429Max` 用尽 | 429 + Retry-After | 按头等待重试 | 吸收次数 ≤2（审计 429_ABSORB） |
| 7 | mock `--fail-rate 1.0`（持续 5xx） | 末个上游 5xx **原样透传**（2026-10-15 定版：返回形态不发合成帧，保留上游错误体；抛出形态【传输层耗尽】才发 502 `GATE1_EXHAUSTED`） | dsh 按 5xx 自身 retryableCodes 重发或放弃，**不终结会话** | **总尝试 ≤6**（mock 自报：Gate1 3 次 × dsh ≤2 次） |
| 8 | 持续 QUEUE_TIMEOUT 循环（全 hang + 客户端自动重发脚本） | 503 循环 | dsh 重发链有限 | **总尝试 ≤6**（R2 口径：QUEUE_TIMEOUT 重发计入同一上限） |

**通过标准**：8/8 格行为与预期列一致且两个 ≤6 断言成立 → E11 PASS（P1.5 完成）。
意外格 → 记录 `(码, 实际行为)` 进本文件附表，映射修正后复跑该格。

**顺带 M4 观测**（同轮零成本）：格 6 的 Retry-After 分别设 5s / 35s 各跑一次，
记录 dsh 在 `maxDelayMs=35s` 下是否「≤按头等待 / >放弃」——补 §5.12 配套条件的定量证据。

## 2. E12 mem 模块真机项（P6，内核 377 断言已绿，只补真环境格）

经会话调 `mem_*` 八工具：① 超配额返回 `MEM_OOM`；② 归档会话 → `.agent-mem/sessions/<id>/`
整目录消失；③ `mem_persist` 到工作区正式路径后存活（过 dsh-fs 观察策略）；④
`../` 路径逃逸被拒；⑤ 真实杀毒环境下驱逐 EBUSY → 补偿删除队列生效（启动后补偿清掉）。

## 3. E13 console 托管真机项（P4，内核 225 断言已绿）

① async console 立返 jobId 且不占 LLM slot（/scheduler/stats busy 不变）；
② 完成后 steer 回投到达会话（在途原语期间投递顺延）；③ CP936 环境中文输出不乱码；
④ 与 windows-guard 共治（危险命令仍被拦）；⑤ taskkill 杀 dsh 后无残留 pwsh
（`shells.json` 台账启动收割）；⑥ 归档阻塞窗 10min 超时强杀 + 结果落盘。

## 4. E14 六插件共挂（P7）

启动日志：无 `skipping profile bundle`、无 `duplicate loader entry id`；`/agentos/status`
doctor 视图工具重名检测为空；context-trim 成功门控 agentos 的 AGENTS 纪律段
（enforce 态注入物可被其关闭）；其余五插件功能冒烟（通知/图片工具/表格浮窗/kb 检索）。

## 5. 本轮不做的（有前置依赖，另行安排）

- M3（抓包定 identityOf 头档字段名）/ M8-live（hang mock 实测 dsh 放弃点）：
  需改 live provider 配置并重启，与用户确认后与 E11 同批做。
- E15 影子 3–7 天（≥200 有效请求 + ≥20 个 fan-out≥4 高峰窗）→ E16 终验收。
