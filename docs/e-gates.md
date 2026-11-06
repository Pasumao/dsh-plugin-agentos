# E 系真机门执行套件（scripts/e-gates/）

> 把 `docs/e-series-device-checklist.md`（执行单）落成**可执行套件**：真机验收从
> 「手抄执行单」变成「跑脚本 + 按提示补人工观察」。全部零依赖 `.mjs`，Windows 优先、
> Git Bash 兼容；测试床 mock 复用 `WORKSPACE\agentos-sim\mock-upstream.mjs`（只读引用）。
>
> 单测：`node --test "tests/e-gates/*.test.mjs"`（54 用例，零网络零真子进程）。

## 与执行单的逐节映射

| 套件脚本 | 执行单章节 | 干什么 | 人工还剩什么 |
|---|---|---|---|
| `scripts/e-gates/preflight.mjs` | §0 前置 | 挂载副本四连 / GLM_API_KEY / 8391 探活 / mock 在位 | 无（全机判；FAIL 修完再走） |
| `scripts/e-gates/e11-cell.mjs` | §1 E11 八格 | 自动装配 mock+standalone 网关、按格注入并驱动流量、采证、记录 | dsh 侧行为观察 + 每格判定 |
| `scripts/e-gates/e14-doctor.mjs` | §4 E14 共挂 | status/tasks/stats 三路由机判 + 工具重名检测 | 启动日志 / context-trim 门控 / 五插件冒烟 |
| `scripts/e-gates/m3-m8-pack.mjs` | §5（M3/M8-live 前置） | 生成 provider 切换包（**只生成不改动**） | 确认候选 → 手工改 live → 重启 |

（E12 mem / E13 console 两节是纯人工观察项，执行单原文照读，无脚本。）

## desktop 重启后的推荐执行顺序

```
0. node scripts/e-gates/preflight.mjs          # §0 自检，PASS 才继续
1. node scripts/e-gates/m3-m8-pack.mjs         # 切换包先备好（rollback/ 在手边）
   #   → 按 CHANGES.md 改 live provider（baseURL/maxRetries/maxDelayMs 三件同改）
2. （如需 M3/M8-live）重启 desktop 前：改完 live 配置、确认 rollback/restore.mjs 可用
3. 重启 desktop；启动时逐条看 stderr：
   无 "skipping profile bundle"、无 "duplicate loader entry id"（E14 人工判据 ①）
4. node scripts/e-gates/e14-doctor.mjs --base http://127.0.0.1:<GUI端口>   # E14 机判（GUI端口=desktop webServer；D3 自动走网关 8391）
5. node scripts/e-gates/e11-cell.mjs --list    # 过一遍八格矩阵
   node scripts/e-gates/e11-cell.mjs --cell 1  # 逐格跑；脚本会停在你面前等人工观察
   ... --cell 8
6. E12/E13 人工项（执行单 §2/§3 原文）
7. M4 观测（执行单 §1 顺带项）：格 6 的 Retry-After 5s/35s 各跑一次
```

> preflight 的 8391 探活若是 SKIP（desktop 未起）属正常——E11 八格用的是独立
> standalone 网关（**8397**，避开 8391：§5.9 单例探活按端口识别，撞口会让
> standalone 降级 client 模式）。E14 doctor 则必须在 desktop 起来之后跑。

## preflight.mjs（§0 前置自检）

```powershell
node scripts/e-gates/preflight.mjs [--profile-dir <dir>] [--mock-path <file>] [--base <url>]
```

只读 + 探活，不改任何东西。逐项 PASS/FAIL/SKIP，有 FAIL 退出码 1：

- **P1a/P1b/P1c** desktop 挂载副本（`~/.dsh/profiles/desktop/node_modules/dsh-plugin-agentos/`）：
  version = 仓库 VERSION / `lib/client.js` 在位（E13 阻断件）/ `cordis.patch.yml` 与仓库一致
  （BOM 与换行归一后逐字节比）。
- **P2** 上游 key 引用 `ZAI_CODING_CN_API_KEY`（env 或 `~/.dsh/.credentials.yaml` ref，
  **值绝不回显**；2026-10-15 定案：挂载 patch 的 `apiKeyEnv` 即此 ref）。缺 = SKIP：
  真上游格会 503 UPSTREAM_FAILED，mock 八格不受影响。
- **P3** 8391 探活：无应答 → SKIP + 启动顺序提示（mock → 网关 → desktop）；
  在位但是别人家的服务 → FAIL（E 系探针会打错门）。
- **P4** mock-upstream 在位（缺省 `WORKSPACE\agentos-sim\mock-upstream.mjs`）。

## e11-cell.mjs（§1 八格装配器）

```powershell
node scripts/e-gates/e11-cell.mjs --list            # 八格矩阵（注入/预期码/mock 参数）
node scripts/e-gates/e11-cell.mjs --cell <1..8> [--gateway <dist/gateway/index.js>]
#   [--mock-port 9001] [--port 8397] [--worksheet <md>] [--no-wait] [--keep]
```

单格流程：起 mock（该格注入参数）→ 写该格临时配置 → 起 standalone 网关 →
自动驱动该格流量计划（读 `X-AgentOS-Error` / `Retry-After` 码头）→ 打印
**dsh 侧人工观察步骤** → 等 Enter → 终采 mock `/__stats` 自报 + 审计
（`scheduler.ndjson`）尾部 → 四元组记录追加进 `reports/e11-worksheet.md`：
`| 时间 | 格号 | 网关码 | 观察到的行为 | mock 尝试数 | ⬜ 待判定 |`。
子进程收割：taskkill `/T /F` 兜底（`--keep` 可留场排查）。

- **gateway dist 路径**：`--gateway` 参数 > `AGENTOS_DIST` 环境变量 >
  `<repo>/dist/gateway/index.js`。worktree 没有 dist 时先 `npm run build` 或传参。
- **判定纪律**（§23）：mock 自报是裁判，网关自报只是轨迹。worksheet 的「判定」列
  恒为待判定——对照执行单预期列人工落笔；8/8 一致 + 两个 ≤6 断言成立 → E11 PASS。
- 意外格 → 记 `(码, 实际行为)` 进执行单附表，改映射后复跑该格。

八格矩阵速览（详见 `--list`，机读事实来源 = `scripts/e-gates/lib/cells.mjs`）：

| # | 注入 | 预期 | 自动驱动 |
|---|---|---|---|
| 1 | mock `--hang-rate 1.0` + 准入 5s | 503 QUEUE_TIMEOUT，同指纹回声提级 | 同 identity 两连发（body 逐发变化避开 dedup 窗） |
| 2 | 深队列全 hang（并发 2/准入 5s/T1 60s） | 503 ADMISSION_TIMEOUT + Retry-After（**高-2 批已落地** 2026-10-24，恢复原契约行；见下方实现者注） | 8 并发 fan-out |
| 3 | 打满 queueMax(64) 再发 1 条 | 429 BACKPRESSURE 无放大 | 65 发填充 + 探针恰 1 发 |
| 4 | mock `--fail-rate 0.8` 熔断 | 503 QUEUE_TIMEOUT（§5.7 定版「open 排队不转发」，`CIRCUIT_OPEN` 行定版回收，见实现者注），open 窗 mock ≈0 | 连发至 open + 窗内探针（前后 /__stats 差值） |
| 5 | admin/drain 后探针 | 503 DRAIN，Retry-After ≥ 剩余排水 | 慢请求占在途 → POST /drain → 探针 |
| 6 | mock capacity 429 + 吸收用尽 | 429 透传 + Retry-After，429_ABSORB ≤上限 | 3 并发打容量 1 |
| 7 | mock `--fail-rate 1.0` | 末个上游 5xx 原样透传（定版），总尝试 ≤6 | 单发（mock received 应 = 3） |
| 8 | QUEUE_TIMEOUT 循环 + 重发链 | 503 循环，总尝试 ≤6（R2） | 装配器自演重发链硬顶 6 作对照 |

### 对执行单表格的解读取舍（实现者注）

- **格 7**：执行单原预期「502 GATE1_EXHAUSTED」。**2026-10-15 架构师定版**（DESIGN
  §5.12「Gate1 耗尽的返回形态」定版注）：持续 5xx 打满 Gate1 = **返回形态**——
  最后一个上游 5xx **原样透传**（无 `X-AgentOS-Error` 码头，审计
  `outcome=ok status=500`），保留上游错误体供模型侧诊断；`502 GATE1_EXHAUSTED` 帧
  只在**抛出形态**（传输层耗尽，无上游响应可透传）在场。契约表同步：`ERROR_CONTRACT`
  与 `FRAME_STATUS` 统一 502、`FRAME_STATUS.PRIMITIVE_BROKEN` 500→502 对齐 §6.4。
  通过判据不变：mock 自报 received=3 + 端到端总尝试 ≤6（与响应形态无关）。
  **判据语义注（2026-10-25，DESIGN §29.5-③ 定版）**：`gate1MaxAttempts` 定版为
  **Gate1 域总尝试上限（非「重试次数」）**——装配配置 `gate1MaxAttempts:3` ⇒ Gate1
  域恰 3 次上游尝试，故「mock received=3」判据与之**相容不改**；`maxTotalAttempts ≤6`
  机检与 R2 计数口径不变。
- **格 2**：**高-2 专项批已落地（2026-10-24）——判据恢复原契约行**。网关准入
  race 已删除（「race 超时交还调度核裁决」：等待终点 = 调度核 watchdog，gateway.ts
  排队准入注释）：深队列成员的自适应 deadline 估计（queueAhead/sem × E[service]）
  越 T1 硬顶 `gateway.queueHardCapMs`（高-2 拆键前键名 deadlineMs）→ 调度核 watchdog
  出 **503 ADMISSION_TIMEOUT + Retry-After（retryAfterMs=1000）**；队首豁免窗内件
  可能先收 QUEUE_TIMEOUT（同族两码并存，主判据 = ADMISSION_TIMEOUT）。
  `ADMISSION_TIMEOUT` 契约行与指纹回声记入（`timeout()` 统一记）自此真实可达。
  （2026-10-21 的「判据修正为 QUEUE_TIMEOUT」注记随本批作废——那是死路径时代的
  权宜口径。）
- **格 4**：执行单原预期「503 CIRCUIT_OPEN + Retry-After」。**2026-10-21 真机首跑
  定论 + 2026-10-24 高-2 批定版回收**：§5.7 方向差异定版明确「open 期间**排队不
  转发**、fail-closed 于上游 / fail-open 于用户」（circuit.ts 头注；E3-d 验收原文
  「open 期间排队不转发而非 503 砸脸」），全树无任何 throw `CIRCUIT_OPEN` 的代码
  路径且**不新造 throw 路径**（定版回收，不再挂「待仲裁」）——open 态排队者由
  调度核 watchdog 收成 QUEUE_TIMEOUT/ADMISSION_TIMEOUT（高-2 起 race 交还裁决，
  帧码随等待时长而定；真机实测：open 时刻起 mock received 零增长）。判据定版为
  503 QUEUE_TIMEOUT + 「open 窗内 mock ≈0」实证。
- **格 5**：DRAIN 帧的 Retry-After = 全量 drainMs（≥ 剩余排水秒数），与执行单断言
  「≥ 剩余」相容；mock 用 `--latency-ms 8000` 占住在途，防止 0 在途时排水提前收摊、
  探针打在已关闭的监听上。
- **格 1/8 的 dedup 规避**：网关默认开 2s 请求指纹去重——同 body 重发会变
  dedup-follower 而非新请求。两格均按发序变化 body、用 `X-AgentOS-Identity` 头保
  指纹同源（回声窗按 identity 记）。
- **端口**：八格网关缺省 8397 ≠ 插件网关 8391（§5.9 单例探活按端口识别，见上）。

## e14-doctor.mjs（§4 E14 机判子集）

```powershell
node scripts/e-gates/e14-doctor.mjs --base http://127.0.0.1:<GUI端口> [--gateway-base http://127.0.0.1:8391] [--token <t>] [--upstream glm-main]
```

token 来源：`--token` > 环境变量 `AGENTOS_ADMIN_TOKEN` > 仓库根 `gateway-token.txt`。

> **双基址（2026-10-21 真机修正）**：`--base` 是宿主 webServer（desktop = GUI 端口，
> 即本会话浏览器地址的 origin）——D1/D2 的 `/agentos/*` 路由挂在宿主 webServer 上；
> `--gateway-base`（缺省 8391）是插件网关——D3 的 `/scheduler/stats` 在那里。旧单基址
> 形态在 desktop 上 D1/D2 恒 404，勿再用 8391 当 `--base`。

- **D1** `/agentos/status` 可达且 `ok=true`（带 Bearer）；
- **D1b** doctor 视图工具重名检测为空（E14 判据）：status 若回显工具名视图则对它做
  duplicate/collision 检测；v0.7.0 的 status 未回显工具名 → 退化为「插件已知工具面
  （mem 九件 + console 两件）内部零重名」+ 注明外部撞名转人工（启动日志无
  `duplicate loader entry id` / `tools registration failed`）；
- **D2** `/agentos/tasks` Bearer 探活：无 token 401 / 有 token 200；v0.20.1 C-1 起生成态
  网关 token **回灌** taskmgr 三路由（StartedGateway.adminToken → 壳层 taskRouteOpts），
  无 token 匿名请求一律 401（含 SSE/动作口；POST 动作口另有 Origin/Host 同源校验，
  跨源浏览器 POST 403——CSRF 防线）。生成 token 经 status `subsystems.taskmgr.token`
  披露供面板自举（仅生成态披露；配置态 adminToken 不经 status 复读）。探活取 token
  顺序不变：`--token` > env `AGENTOS_ADMIN_TOKEN` > status 回读（生成态）；2026-10-21
  的「auth:false 判 SKIP」口径随 v0.20.1 废止——auth:false 仅见于网关未起（degraded）。
- **D3** `/scheduler/stats` 可读且 `upstreams.glm-main` 在场。

**E14 人工清单**（机判之外，缺一不可）：
① 启动日志无 `skipping profile bundle` / 无 `duplicate loader entry id`；
② context-trim 成功门控 agentos 的 AGENTS 纪律段（enforce 态注入物可被其关闭）；
③ 其余五插件功能冒烟（通知 / 图片工具 / 表格浮窗 / kb 检索）。

## m3-m8-pack.mjs（§5 前置：切换包生成器）

```powershell
node scripts/e-gates/m3-m8-pack.mjs                       # 扫描 ~/.dsh 候选并列出（确认用）
node scripts/e-gates/m3-m8-pack.mjs --provider <路径|序号> [--upstream glm-main]
#   产出 <repo>/reports/m3-m8-pack/{CHANGES.md, changes.json, rollback/{backup,manifest}.json, rollback/restore.mjs}
```

- 改什么（执行单 §0-2/§0-3，三件必须同改）：`baseURL` →
  `http://127.0.0.1:8391/<upstreamId>/v1`；`retryPolicy.maxRetries` → **1**；
  `retryPolicy.maxDelayMs` → **35000**（已 ≥35000 不动）。已满足项进 `unchanged`。
- **只生成，不直接改 live 配置**——按 CHANGES.md 手工改，重启生效。
- 🔒 **秘密纪律**：provider 配置里 key 形态字段（apiKey/token/secret/…）在任何产出物
  中都是 `<redacted>`，buildPack 内置泄漏自检（检出即整包拒绝）。因此：
  - `rollback/backup.json` 是**脱敏参考件**，**不可**直接拷回覆盖（会把
    `<redacted>` 写进真配置）；
  - 回滚走 `rollback/restore.mjs`：按 `manifest.json` 对 live 文件做**字段级**逆向
    （只回滚本包动过的字段；当前值 ≠ 包内 after 时逐条报错，确认后 `--force`）。
- 扫描器只认 `.json`、限深 6、跳过 `node_modules/storages/sessions/logs` 等噪音目录；
  候选不在 `~/.dsh` 树内就直接 `--provider <绝对路径>`。

## E7 判据（原子性/流式透传双口径，高-1 专项批 2026-10-24 增补）

DESIGN §25 E7-a/b（原子性与 pendingSignal）判据在 v0.11 高-1 专项批（`forwardOnce`
isSse 真 pipe + `gateway.maxResponseBytes`，DESIGN §5.2 实现注记）后按**缓冲/SSE 双
口径**执行：

**SSE（isSse 真 pipe）口径**：

1. **首字节提前可见**：客户端（或测试注入 `onChunk`）可见首字节 = 上游首块时刻，
   不再是完整响应完成时刻；`tap.ttfbMs` 口径不变。真机观察：流式请求 TTFB 后正文
   增量到达（curl -N 可见逐块输出），而非一次性吐全量。
2. **逐块透传保序**：透出块序 = 上游块序；piped 后 **Gate1 不再重试**（客户端已见
   部分响应）；上游中途断流 → `PRIMITIVE_BROKEN` 流内单帧终态
   （`data: {"error":{"code":"PRIMITIVE_BROKEN",…}}` + `data: [DONE]`），审计
   `outcome=PRIMITIVE_BROKEN`，mock 侧不重发（≤6 不变量天然满足）。
3. **超限中止**（`maxResponseBytes` 缺省 50MB）：已透出部分原样保留 + 流内中止帧
   `data: {"error":{"code":"KILLED_OVERSIZE",…}}` + `data: [DONE]`；响应头已透出
   **不可回补 `X-AgentOS-Error` 码头**——机器可读口径走审计行
   `outcome=KILLED_OVERSIZE`（附 `oversize:true, maxResponseBytes`）；AIMD 归因
   `gate2-broken`（不喂拥塞通道）。单测：`tests/proxy/sse-pipe.test.mjs`。

**缓冲（非 SSE）口径**：

1. **行为零变化主断言**：JSON 响应全量缓冲交付、`onChunk` 恒不触发、Gate1 重试
   语义/429 三态/dedup 逐位不变。
2. **超限中止**：累计体 > `maxResponseBytes` → 直接 **502 `KILLED_OVERSIZE` 错误帧**
   （§5.12 统一码头：`X-AgentOS-Error: KILLED_OVERSIZE` + 结构化 body），
   `retryable=false`（重试必再超限且计费已发生）；审计
   `outcome=KILLED_OVERSIZE`。
3. 配置键 `gateway.maxResponseBytes` 非法值响亮忽略回缺省（50MB，stderr warn），
   不拒启。

**判据联动**：格 1–8 八格矩阵不受影响（全部走缓冲/非 pipe 路径或错误帧路径）；
E7 原子性原判据（abort-at 断开零 abort 全 drain、计费 parity、断流扩展单帧终态）
在 piped 路径以「流内单帧终态」形态延续，判定时以流尾帧 + 审计行（而非响应头
码头）为准。

## 套件自身的质量门

```powershell
node --test "tests/e-gates/*.test.mjs"   # 54 用例（矩阵逐格断言 / worksheet / doctor fake fetch /
                                         # pack 脱敏与还原语义 / preflight / 编排 fake spawn），零网络零真子进程
node scripts/e-gates/preflight.mjs --help   # 各脚本 --help 可自检
npm run selfcheck                            # 仓库既有门（需 dist；worktree 先 npm run build）
```

新增文件全部 UTF-8 无 BOM；套件只加不改（`src/`、`lib/`、既有 `tests/` 零触碰）。
