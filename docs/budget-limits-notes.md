# budget-limits-notes.md — 预算限额进配置 + admin 热切（壳层接线）实现笔记

> 2026-10-20，v0.10.0 批（`feat/budget-limits` 分支）。本文是「BudgetManager 一直
> `new BudgetManager({ onPause })` 不传限额（limit=null 恒放行）、无 persistPath
> （纯内存，重启清账可绕限额）」这笔欠账的销账记录：接线口径、热切键语义、拍板、
> 测试与已知边界。事实来源：契约桩 `src/index.ts`（parseBudgetLimits/budgetAdminIo/
> createShadowBudgetCheck/createLoopLagCheck，v0.10.0 契约桩 + 本批接线；v0.20.7 结构批
> 后预算闸门三件实落 `src/shell/budget-gates.ts`，index 再导出）、
> `src/budget.ts`（setLimits/persistPath，冻结只消费；v0.20.7 结构批后为 `src/governance/budget.ts`）、实现面 `src/index.ts` apply；
> 机检 `tests/p8/budget-limits-config.test.mjs`（25 例）+ `tests/p5/loop-lag-health.test.mjs`（4 例）。

---

## 1. 配置面（与 budgetEnforce 平级的 `budget` 组）

```jsonc
{
  "port": 8391,
  "logDir": "…",
  "budgetEnforce": false,          // v0.9.0：拦截开关（缺省 false 影子）
  "budget": {                       // v0.10.0：限额组（raw = 组对象本身）
    "dayLimitTokens": 2000000,      // 日限额（加权 tokens，Math.floor）
    "taskLimitTokens": 500000,      // 单任务限额
    "weights": { "input": 1, "output": 1, "cacheRead": 0.1, "cacheWrite": 1.25 }
  }
}
```

- 解析（`parseBudgetLimits(raw)`）从宽忽略 + `invalid` 清单，**不拒启**（§12.4）：
  预算是保护性功能，配置手滑炸掉插件（网关缺席）违背 fail-open；非法 = 不限额 +
  stderr 响亮告警（兜住「配了限额却没拦」的静默失效）。与 parseBudgetEnforce
  「宁可不拦、不可误拦」同哲学。
  - `budget` 缺失 / 非对象（null/数组/标量）→ 全不限额，invalid 空（缺省静默）；
  - dayLimitTokens/taskLimitTokens：正有限 number → Math.floor；**显式 null → 不限
    额（合法的显式关，不算 invalid）**；≤0/NaN/Infinity/string/对象 → invalid
    （`'1'` 不做字符串数字化——配置手滑不该开出闸）；
  - weights：缺失/显式 null → 默认权重（不算 invalid）；非对象（含数组）→ 整组
    忽略 + `'weights'` 进 invalid；逐键仅收 DEFAULT_USAGE_WEIGHTS 四键中
    number/有限/≥0 者，非法值与未知键都以 `weights.<key>` 进 invalid（构造器静默
    忽略未知键，配置层响亮忽略防拼写错静默走默认）。
- 接线（apply 内）：`config` 顶层取 `budget` 键（object 防御）→ parseBudgetLimits →
  有则传 BudgetManager 构造（无则不传，exactOptionalPropertyTypes 条件展开）；
  invalid 非空逐键 stderr：`budget config invalid, ignored — unlimited: <keys>`。

## 2. persistPath（关闭「重启清账绕限额」旁路）

- `persistPath = cfg.logDir !== undefined ? join(cfg.logDir, 'budget-day.json') :
  undefined`（与 DeliveryLedger 的 delivery.ndjson 同一 logDir 口径）。构造器
  persistPath 空 = 纯内存不变（与 ledger/shellAudit「无配置不报错」一致）。
- 效果：当日台账（dayUsed + tasks）跨重启延续——重启后用量仍在，下一次 check 自然
  复闩进 pause；**pause 恢复唯一路径仍是日切**（loadExisting 只恢复台账不恢复
  pause 态，语义等价：重启不可能洗掉超限）。
- 可观测：/agentos/status → `subsystems.budget.persist`（v0.10.0 加字段，既有形状
  不动）——`enabled=true` 即旁路已关。

## 3. admin 热切两键（§29.4-16 扩展 seam 的首个壳层消费）

- 键：`budget.dayLimitTokens` / `budget.taskLimitTokens`（点号键，与内置四键
  rpm/queueDeadlineMode/reserveSlotForHigh/queueFullRatio 无路由冲突）。
- **与 budgetEnforce 无关恒注册**——影子态也要能热调限额（E15 影子期调参通道）。
- 值语义：正有限 number → `Math.floor` 后 `budget.setLimits({ … })`；其余一律
  throw → 网关侧该键 207 rejected、原值不变（`budgetAdminIo` 打包件内联校验）。
- **weights 刻意不进热切**（架构师拍板，照办）：日中改记账口径会让当日台账单位
  不一致、对账（§29.4-4）失真——weights 只重启生效。
- **「超预算降 batch」不做**（架构师拍板）：暂停准入单路，setLimits 不触碰状态机——
  降额到已用以下不回溯闩锁（下一次 check 自然 trip）；**升额不解除 pause**（唯一
  恢复路径=日切）；trips 计数不清；null = 显式不限（热切路不收 null，要显式不限
  走配置文件 + 重启）。
- 热切值是运行时语义不回写配置文件（seam 注释）：重启后回到配置文件值。
- 注册出口 = 导出件 `budgetAdminIo.register(g, budget)`（admissionGateIo 同款打包
  理由：ESM 导出绑定只读，tests 换间谍核调用；`?.` 防 client 模式无 seam）。

## 4. 影子通道提取（createShadowBudgetCheck，行为逐位不变）

影子告警闭包（budgetWarnLatched 闩锁 + BUDGET_WARN + bus 'budget':'near-limit'）
从 apply 内联提取为导出工厂：依赖 { budget, audit, publish, log } 全注入，日切
恢复/闩锁清除可注入时钟直驱单测（⑥ 用例）。接线行为逐位不变：上升沿恰一次、
日切回 allowed 清闩后再超限可再告、整体 try/catch fail-open。

## 5. 顺手销账：sentinel loop-lag 静默失效修复

旧实现读**不存在的** `/scheduler/self`（DESIGN :1155 勘误：TS 版无该 HTTP 端点）→
fetchJson 恒 null → 恒报「loop lag unknown (self endpoint shape pending)」→ E8
阈值告警永不出。修复：`createLoopLagCheck`（导出工厂，fetch 注入 seam）改读
health 端点（HEALTH_PATH，无需 token——gatewayHealth 项同款先例）的 `self.p95`
（SelfHealth snapshot 直通）。语义：
- 取到数 → 与 E8 阈值 250ms 比对（`LOOP_LAG_P95_MAX_MS` 导出常量；阈值原样保留，
  本批只换数据源不换阈值）；恰等阈值 = ok（≤ 口径）；
- 取不到（fetch 失败/self 缺失/p95 非有限数）→ ok:true + unknown（无法判定不误报，
  instance-count 探活同款纪律）；detail 删掉「shape pending」；
- 网关缺席 → 'gateway absent'（口径原样）。
真网关集成用例锁数据源形状（health self.p95 非 number 会红——防再漂移）。

## 6. 机检（29 例，全量 643 → 672 全绿）

`tests/p8/budget-limits-config.test.mjs`（25 例）：① parseBudgetLimits 表驱动
（缺组/非对象/正数 floor/显式 null/非法值逐键/weights 合法合并/部分非法/未知键/
非对象 vs null/组合）；② apply 接线（限额进 status 视图 + persist.enabled、零变化
主断言（不带 budget → limits 恒 null）、无 logDir 纯内存、invalid → stderr 恰一行
告警且合法键照收、weights 接线 → 加权记账 120→30）；③ 影子端到端（过线请求自身
200 + BUDGET_WARN 恰一行 + bus 预算频道恰两条 near-limit/pause + 后续请求照常 +
无 BUDGET_BLOCK）；④ enforce 端到端（过线请求原子完成、下一请求 503
BUDGET_BLOCKED + Retry-After≈到本地午夜、BUDGET_BLOCK 每拦一行）；④b task-limit
（reason 进 detail + pause 全局闩锁零用量他身份同拦）；⑤ 热切（applied + snapshot
立即反映 + 小数 floor）；⑤b（207 rejected 原值不变 + 无 token 401）；⑤c（pause 中
升额不复活：state 仍 pause + 仍 503）；⑤d（budgetAdminIo `?.` 防 + applier 值语义
逐条：正数 floor/非法 throw/原值不变）；⑥（影子闩锁跨日切清除 + 上升沿重武装）；
⑦/⑦b setLimits 直测（undefined no-op/null 显式不限/非法兜底不限/weights 不受影响/
snapshot 立即反映/降额不回溯闩锁/升额不解除 pause/trips 不清）；⑧ persistPath
行为（请求记账落 budget-day.json、tasks 键=身份键）。

`tests/p5/loop-lag-health.test.mjs`（4 例）：阈值比对（超阈/低于/恰等）、取不到数
不误报 + shape pending 销账、网关缺席不发 fetch、真网关集成锁 health self.p95 形状。

## 7. 已知边界 / 给后续批

- **壳层审计文件实际路径**（v0.9.0 既有口径，非本批引入，冻结区改不得）：
  index.ts 把 `join(logDir, 'agentos-shell.ndjson')` 当 **logDir** 传给 AuditLog
  （其构造器固定追加 `'scheduler.ndjson'` 文件名，stats.ts 冻结）——实际落盘 =
  `<logDir>/agentos-shell.ndjson/scheduler.ndjson`（**目录**名 agentos-shell.ndjson）。
  与网关 scheduler.ndjson 分属不同目录，无双写交叉；消费方（对账脚本/人查）按此
  实际路径找。若要文件名真叫 agentos-shell.ndjson 需动 stats.ts（冻结），留给
  架构师拍板。
- 热切限额不落盘（运行时语义）：重启后回到配置文件值——运维热调后要持久化需同步
  改配置文件。
- task-limit 触发后的 Retry-After 同样按日切毫秒答（任务窗无独立时钟，v0.9.0
  拍板沿用）。
- E15 影子期判据（shadow-judge）读的 dump 与本批无关；budget 两热切键是 E15 调参
  通道的一部分，真机门验收仍待用户重启 desktop。
