# budget-enforce-notes.md — §29.4-2 预算准入闸门 enforce 态（壳层侧）实现笔记

> 2026-10-16，v0.9.0 批（`feat/budget-enforce` 分支，子智能体 C）。本文是「影子预算
> 闸门补上可开关拦截」的实现笔记与拍板记录：开关语义、fail-open 双保险、审计行、
> bus 不加新事件的拍板、day-remaining（Retry-After）算法。
> 事实来源：DESIGN.md §29.4-2（契约面，冻结勿改）、契约桩 `src/types.ts`
> AdmissionGate 三型 / `src/gateway.ts` 准入前单次裁决（均不在本批所有权内，只消费）、
> 实现面 `src/index.ts`（parseBudgetEnforce / admissionGateIo / createBudgetAdmissionGate）、
> `src/budget.ts`（msUntilLocalDayReset）；机检 `tests/p8/budget-enforce.test.mjs`。

---

## 1. 开关语义（缺省关 = 行为零变化）

- 配置键：`budgetEnforce`（壳层配置顶层键，与 `port`/`upstreams` 平级）。
  **缺省 false**——不写该键即影子期现状（只告警不拦截），行为与 v0.8.0 逐位一致。
- 解析从宽（`parseBudgetEnforce`，queueDeadlineMode 三元先例的布尔版）：
  **`true` / `'true'` → on；其余一律 off**——含键缺失、`false`、`'false'`、`'1'`、
  `1`。拍板理由：拦截是破坏性能力，宁可不拦、不可误拦（配置手滑写 `'1'` 不该开出闸）。
- 接线（`apply` 内）：on 时网关 primary 就绪后**恰一次**
  `started.setAdmissionGate?.(gate)`（client 模式复用既有网关无此方法，`?.` 防）；
  off 时 `setAdmissionGate` **从不被调**，闸门 seam 保持缺省直通（契约桩缺省行为）。
  网关启动失败降级（g=null）无对象可装，闸门随 §12.4 一并缺席。
- dispose 顺序：ctx.effect 清理链在**网关 drain 之前** `setAdmissionGate(undefined)`
  拆除——排水期新请求按 DRAIN 帧答而非预算拦（幂等：从未安装时为无害 no-op）。
- ~~当前壳层 BudgetManager 未接限额配置（dayLimit/taskLimit 缺省 null → check 恒
  allowed），故**本批开关 on 也不会实际拦截**——拦截生效还差限额进配置（后续批）~~
  **已销账（v0.10.0，`feat/budget-limits`）**：`budget` 组（dayLimitTokens/
  taskLimitTokens/weights）已进配置直连 BudgetManager 构造，enforce 全链路真实
  生效；且带 persistPath=logDir/budget-day.json（重启清账绕限额旁路已关）。见
  `docs/budget-limits-notes.md`。

## 2. fail-open 双保险（§12.4）

预算核对绝不反噬转发桥，两层各自兜底：

1. **壳层闸门内**（`createBudgetAdmissionGate`）：整体 try/catch，任何异常
   （budget.check 抛错、审计写炸）→ stderr + 返回 `undefined` = 放行；
2. **网关侧**（冻结的契约桩，gateway.ts 准入前单次裁决）：verdict `undefined` /
   gate 抛错 → 同样 fail-open 放行。

任一层失效另一层仍保「请求照常走完」；测试 ④ 与 ⑥ 的抛错路各证一层。

## 3. 审计行与影子通道的关系

- **影子告警通道照旧保留**（enforce 态也在）：telemetry 桥处 `shadowBudgetCheck`
  的超限上升沿——bus `'budget':'near-limit'` + `BUDGET_WARN` 壳层审计行 + stderr
  ——一字未动。上升沿语义（恰一次、日切复位后可再告）全部由影子通道承担。
- **新增**：每次拦截（非上升沿）一行壳层审计 `BUDGET_BLOCK`
  （`agentos-shell.ndjson`，照 BUDGET_WARN 形状带 `reason`/`day`/`taskId`/`task`）。
  「每次」是有意的：与 BUDGET_WARN 的上升沿互补——前者数次数（每被拒请求一行，
  供对账/容量复盘），后者管状态翻转（防刷屏）。网关侧每笔拦截另有既有
  `REQUEST outcome=BUDGET_BLOCKED` 行（契约桩行为，带 upstream/identity）。
- 拒绝响应本身 = 契约帧：503 + `X-AgentOS-Error: BUDGET_BLOCKED` +
  `retry-after`（秒，ceil）+ body `error.{code,detail,retryAfterMs}`；
  `verdict.reason` 进 detail（缺省用契约 doc）。

## 4. 拍板：bus 不加新事件

**不加** `'budget':'blocked'` 之类的总线事件。理由：拦截与告警在此场景是同一事实
的两面（check 同一入口），上升沿告警已由影子通道承担；按次发总线事件会在持续
超限期间随请求量刷屏（dsh-notify 等订阅方会被灌爆）。要数拦截次数，看
`BUDGET_BLOCK` 审计行或网关 `REQUEST outcome=BUDGET_BLOCKED` 计数即可。

## 5. day-remaining（Retry-After）算法

`retryAfterMs` = **到下一次本地午夜日切的毫秒**——预算窗 = 本地日（与
`BudgetManager` 的 `localDayKey` 同一口径：注入时钟的 Date **本地**字段，不用 UTC；
日切清零是 pause 态唯一恢复路径，故「预算窗重置点」就是本地午夜）：

```
msUntilLocalDayReset(now) = new Date(y, m, day+1, 0,0,0,0).getTime() - now
```

（`budget.ts` 导出的纯函数；`Date(y, m, day+1)` 由 JS 自动处理月/年进位与 DST。）
换算纪律：**向上取整 + ≥1000ms 地板**（`Math.max(1000, Math.ceil(ms))`）——
尾差 <1s 按 1s 答，防 0 秒 Retry-After 让客户端忙转；网关侧再把毫秒换算成秒进
`retry-after` 头（契约桩行为，`Math.max(1, ceil(ms/1000))`）。任务限额触发
（task-limit）时同样按日切毫秒答：任务窗没有独立时钟，拉闸后统一等日切。

## 6. 机检（tests/p8/budget-enforce.test.mjs，11 用例）

① 缺省 off → apply 从不注入闸门（`admissionGateIo` 换间谍核零调用；对象打包因
ESM 导出绑定只读，client.js `__internals` 先例）＋ 开关解析从宽逐键；①b on 注入
恰一次 + dispose 先拆再停；①c client 形状 `?.` 不抛；② day-limit 拦截 + 审计行 +
Retry-After 逐位；②b task-limit + pause 全局闩锁；③ 未超限 undefined；④ 抛错
fail-open（闸门内层）；⑤ 日切复位恢复放行 + 23:59 恰 60000 + ⑤b 午夜前 500ms
地板恰 1000；⑥ 网关 seam 集成（startGateway port:0 + 恒拒 gate → 503 契约帧 +
`X-AgentOS-Error`/`retry-after` 头 + body.error.code、上游零打击零网络；不带
retryAfterMs 无该头；抛错 gate 照常走完；`setAdmissionGate(undefined)` 拆除照常；
`REQUEST outcome=BUDGET_BLOCKED` 审计对照）。

## 7. 已知边界（给后续批）

- ~~限额未进配置（见 §1 末条）——enforce 全链路要真实生效需后续批把
  dayLimit/taskLimit 接进壳层配置（BudgetManager 构造参数已备好）~~
  **已销账（v0.10.0）**：`budget` 组进配置 + admin 热切两键
  （budget.dayLimitTokens/taskLimitTokens）+ persistPath，见
  `docs/budget-limits-notes.md`。
- 网关侧 seam 位于 dedup 在途合并**之后**：dedup leader 命中后再被闸门拦时，
  该指纹的 leader 不 settle（窗口 2s 惰性过期，follower 等 admission 超时后
  fallback 重走闸门同样被拦）——冻结区行为，实际影响仅「同指纹重试多等一拍」，
  待闸门真上量时再评估是否把 seam 前移（网关侧所有权）。
- §14.2 upstream 拒绝启用（key 缺失）在 seam **之前**短路——被禁 upstream 的
  请求轮不到预算闸（先答 503 UPSTREAM_FAILED），语义顺序合理，测试 ⑥ 因自备
  DS_KEY 而不受影响。
