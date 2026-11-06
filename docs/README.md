# docs/ 编号导读

> 按序阅读路径：**设计 → 集成与规格 → 实现笔记 → 验收 → 史档**。编号即推荐阅读顺序，
> 每篇只依赖它前面的篇目（无需回跳）。文件名保持历史原样未重命名（内部互引已大量存在），
> 顺序由本索引定义。

## 第一段：设计（语义的唯一事实来源）

| # | 文件 | 回答什么问题 |
|---|---|---|
| 000 | [`../DESIGN.md`](../DESIGN.md) | 全部语义条款。v2.4，唯一语义事实来源：§5 网关语义、§14 配置契约、§19 Retry-After 三态、§27 验收矩阵、§29–30 规划。**改语义先改这里** |
| 001 | [`../设计说明.md`](../设计说明.md) | 设计 ↔ 代码对照：每条语义落在哪个文件哪个函数 |

## 第二段：集成与规格

| # | 文件 | 回答什么问题 |
|---|---|---|
| 002 | [`INTEGRATION.md`](INTEGRATION.md) | 与已退役 legacy 实现的语义差异清单、集成操作基准 |
| 003 | [`kb-integration-notes.md`](kb-integration-notes.md) | dsh 宿主 API 的精确事实核查（P3–P8 备料；来源 = dsh-plugin-dev-kb 官方文档镜像）——宿主到底提供什么、签名是什么 |
| 004 | [`p2-spec.md`](p2-spec.md) | 令牌桶 / 熔断器 / AIMD 三模块的 API 契约、参数缺省、测试 ↔ 设计条款对照 |

## 第三段：实现笔记（按施工批次排序）

| # | 文件 | 回答什么问题 |
|---|---|---|
| 005 | [`telemetry-notes.md`](telemetry-notes.md) | 遥测层字段契约：usage 适配映射、事件清单、缓存遥测、多 key 视图 |
| 006 | [`p2b-notes.md`](p2b-notes.md) | P2 机制补全批的设计决策：DESIGN 未定死参数的拍板及理由 |
| 007 | [`rt3-notes.md`](rt3-notes.md) | §19 网关侧 Retry-After 三态协调（absorb/park/passthrough）的实现与拍板 |
| 008 | [`budget-limits-notes.md`](budget-limits-notes.md) | 预算限额进配置 + admin 热切：接线口径与「重启清账绕限额」旁路的关闭 |
| 009 | [`budget-enforce-notes.md`](budget-enforce-notes.md) | 预算闸门 enforce 态：开关语义、fail-open 双保险、day-remaining 算法 |
| 010 | [`shadow-seq-notes.md`](shadow-seq-notes.md) | E15 累计判据 dump 序列聚合机检：口径拍板与保守性论证 |

## 第四段：验收与史档

| # | 文件 | 回答什么问题 |
|---|---|---|
| 011 | [`e-series-device-checklist.md`](e-series-device-checklist.md) | 真机验收执行单：desktop 重启后逐格执行 E 系验收 |
| 012 | [`e-gates.md`](e-gates.md) | 把执行单落成可执行套件（`scripts/e-gates/`）：跑脚本 + 人工观察 |
| 013 | [`m3-m8-live-pack.md`](m3-m8-live-pack.md) | M3/M8-live 切换包（本机定制，待确认执行）——patch 层热更 provider |
| 014 | [`CHANGELOG-legacy.md`](CHANGELOG-legacy.md) | 已退役 legacy 实现的发行史存档（TS 版现行发行史在 [`../CHANGELOG.md`](../CHANGELOG.md)） |

## 仓库根还有两份非 docs 文档

- [`../AGENTS.md`](../AGENTS.md)——给 coding agent 的仓库说明书（构建/自检/挂载/红线）；
- [`../README.md`](../README.md) / [`../README.en.md`](../README.en.md)——用户向门面
  （安装/功能/配置/出网透明表/已知边界）。
