<p align="center">
  <img src="docs/banner.svg" alt="dsh-plugin-agentos banner" width="100%">
</p>

# dsh-plugin-agentos

![License](https://img.shields.io/github/license/Pasumao/dsh-plugin-agentos)
![Stars](https://img.shields.io/github/stars/Pasumao/dsh-plugin-agentos?style=social)
![AI Assisted](https://img.shields.io/badge/AI-Assisted-8A2BE2)
![dsh](https://img.shields.io/badge/dsh-0.2.1--0.3.x-0969da?labelColor=161b22)
![tests](https://img.shields.io/badge/tests-933%20passing-2f6f4f?labelColor=161b22)
![Node](https://img.shields.io/badge/node-%E2%89%A521-0969da?labelColor=161b22)

[**中文**](./README.md) | [English](./README.en.md)

> **把「谁在什么时候能打模型上游」从模型手里收回来。**
> DeepSeek Harness (dsh) host 侧 LLM 调度网关：并发信号量 + 三队列公平调度 + 透明重试，
> 外加一块 Windows 任务管理器风格的实时面板，和一条把 dsh 已配置模型导入为
> 可调度上游的**混合通道**。

纯 TypeScript：网关面零 npm 运行时依赖（仅 `node:` 内置模块）；混合通道面唯一依赖
`@deepseek-ai/dsh-llm`（peerDependencies 声明、区间与 engines.dsh 一致，运行时共享
宿主实例，缺席 fail-open；devDependencies 钉 0.3.0-rc.5 供编译与测试）。设计文档
[`DESIGN.md`](DESIGN.md)（v2.5，唯一语义事实来源）· 代码对照
[`设计说明.md`](设计说明.md) · 逐版发行史 [`CHANGELOG.md`](CHANGELOG.md)。

## 功能

- **调度内核**：全局并发信号量 + high/normal/batch 三队列 DRR 公平调度（starve-aging
  防饿死）+ 自适应 deadline + watchdog；Gate1/Gate2 透明重试，429 吸收/搁置/透传三态
  协调（Retry-After 头优先）；AIMD 自适应伸缩 + 熔断器 + 令牌桶 RPM 限速；错误契约
  10 码（HTTP 状态 + `X-AgentOS-Error` 头/指纹回声双面）。
- **混合通道**：面板一键把 dsh 已配置的模型 provider 导入为可调度上游——模型选择器
  多出「AgentOS 混合通道」分组：`auto` = 智能调度（启用上游间按余量选源，会话绑定
  TTL 6h），选具体模型 = 绑定该上游；执行走进程内委托 `ctx.llm.stream`，协议转换与
  重试全复用 dsh 既有链路，**密钥不出 dsh credentials**（本插件不经手明文）。
- **任务管理器面板**：每核 = 一个并发 slot 的处理器矩阵、利用率/tok/s 滚动图、三队列
  深度、会话台账（每会话在途/排队/tok/s）、网关开/关与子模块运行时开关。
- **工具面**：`console_*` 异步托管 + steer 回投 + AGENTS 纪律段。
- **三级短会话与分层记忆（execmem，v0.24.0 P1–P5）**：`agentos_delegate` 工具把任务委托给
  **AgentOS 子会话**执行、**只回传记忆胶囊**（结论+证据地址+记忆编号），完整执行流水不进主会话
  上下文；执行记录与记忆节点落 `agentos_execmem` 存储域，重启对账、幂等结算。**P1**：缺省
  `level=L3` 三级只读短会话——子会话零继承（只拿任务单）、只读工具封套（缺省 read/glob/grep），
  适合找文件/定位符号/读原文/核对事实。**P2 工具面全量**：`memory_search`/`memory_read`
  （搜回地址 + 按地址读全文，跨根拒绝；read 带 summary/detail/**transcript** 三深度——transcript
  经宿主 `ctx.sessionQuery` 读来源子会话的**有界语义原文窗口**核对原文，原文缺席自动标
  `transcript-missing`）+ `agentos_wait`/`agentos_cancel`/`agentos_status`（delegate `wait:false`
  异步档的句柄管理：重复等待回同一胶囊、取消沿任务树 dispose、状态单条/列表双档）。**P3 L2 原生
  fork**：`level=L2` = 宿主内置 `fork` 提供方的**上下文继承会话**（继承主会话全部上下文与工具面，
  **无需 future-session 插件**；AgentOS 只回收胶囊，return-only）；`L1→L2→L3` 嵌套（根不随嵌套
  改变、深度闸固定三级、waiting_child 生命周期、嵌套记忆链接与重启重建）。**P4 客户端投影**：
  侧栏面板新增「任务与记忆」页签（根选择器/任务树嵌套行/记忆列表/有界原文内联/取消与
  「打开完整会话」跳转）+ 六件工具挂展示元数据 + 三路由（tree/transcript/action，taskmgr 同款
  鉴权）。**P5 保留期**：`execmem.transcriptRetentionDays`（缺省 null = 无限期保留）——过期
  懒标 `transcript-expired`、拒绝原文核对（摘要保留）。总开关缺省**关**
  （真机验收后开，见已知边界）。设计与验收路径：[`docs/session-memory-master-design.md`](docs/session-memory-master-design.md) +
  DESIGN.md 第十部分 §32。
- **出网透明**：仅访问你自己配置的 upstream（见下表），无遥测上传、无版本检查、
  无硬编码第三方端点（源码可 grep 复核），凭据细则见 [`SECURITY.md`](SECURITY.md)。

<!-- 真机截图：放入 docs/screenshots/ 下同名文件即生效
<p align="center">
  <img src="docs/screenshots/01-taskmgr-overview.png" width="100%" alt="任务管理器面板概览">
  <img src="docs/screenshots/02-taskmgr-sessions.png" width="49%" alt="会话台账">
  <img src="docs/screenshots/03-mix-selector.png" width="49%" alt="模型选择器混合通道分组">
</p>
-->

## 安装与接入

- **宿主版本要求**：支持区间 **0.2.1-rc.3 ≤ dsh < 0.3.0，或 dsh ≥ 0.3.0-rc.0**
  （`engines.dsh` 兼容闸门显式双分支声明：0.2.x 线保留原已验证区间；0.3 线不带上界
  ——0.3.0-rc.5 全量重验 + 只读校对零命中，rc.5 官方指南尚未撰写，上界只会是假精度；
  若 0.4 实证破坏再收上界）。混合通道面依赖 `@deepseek-ai/dsh-llm`：peerDependencies
  区间与 engines 一致 + devDependencies 钉 0.3.0-rc.5 供测试，运行时共享宿主实例。
  网关面在 0.2.0-rc.2 实测可用，但 0.2.0 安装会被兼容闸门拒，需 `allow-version`
  显式豁免。
- **获取源码**：`git clone https://github.com/Pasumao/dsh-plugin-agentos.git`；npm 安装：
  `npm i dsh-plugin-agentos`。插件本体经 profile `link:`/`file:` 依赖挂载，见下。
- **插件挂载**：profile 依赖加入本包后，`dsh.profile.bundles` 加 `"dsh-plugin-agentos"`
  ——挂载配置由插件自带 `cordis.patch.yml` 自动应用（中性缺省 + 上游示例）。个人化
  配置在 **profile 层** `cordis.patch.yml` 写 `- id: dsh-plugin-agentos` + `config:`
  覆盖条目（⚠️ 整体替换语义，须写全所需键）。严禁在 profile 层再 insert 同 id
  （双挂载即崩）。
- **standalone**：`DS_KEY=x node dist/gateway/index.js --config agentos.config.json`
  （全局安装后亦可用 bin `agentos-gateway`；示例配置 = mock 形态）。

### 给 AI 的安装说明

dsh 用户的默认姿势就是让 agent 装插件——下面这段可直接复制给你的 coding agent：

```markdown
请阅读 https://github.com/Pasumao/dsh-plugin-agentos 仓库根的 AGENTS.md，
按其中「安装与挂载」一节把 dsh-plugin-agentos 挂进我的 dsh profile：
1. 先确认我的 dsh 版本在 0.2.1-rc.3 ≤ dsh < 0.3.0 或 ≥ 0.3.0-rc.0 区间（不满足则只承诺网关面能力并说明差异）；
2. 把插件以 link:/file: 依赖装进 profile 的 node_modules，
   并在 dsh.profile.bundles 里加 "dsh-plugin-agentos"（严禁再 insert 同 id）；
3. 在插件目录跑 npm install && npm run build && npm run shellcheck 自检通过；
4. 重启 dsh 后验证：会话输入区左侧出现「AgentOS」chip，点开面板三 tab 可见；
5. 帮我把我的模型 provider 配置成可调度 upstream（凭据走 apiKeyEnv 环境变量名，不要明文；
   注意它只在启动期从 process.env 解析一次，存进 dsh 凭据库的 ref 解析不到，轮换密钥须重启）。
```

## 快速开始（开发与验证）

```bash
npm install        # devDeps
npm run build      # tsc → dist/（改 src/ 后必须）
npm run selfcheck  # 15 项离线契约断言
npm run smoke      # 29 项网关集成断言（内嵌 mock 上游）
npm run shellcheck # 21 项插件壳宿主接入断言
node scripts/mix-shell-check.mjs  # 25 项混合通道全链断言（含 AG-4 三档闸锁面）
npm run test:node  # 全量单测（81 文件 / 933 用例；tests/mix/ 为混合通道 25 例）

# standalone 网关
DS_KEY=x node dist/gateway/index.js --config agentos.config.json
```

## 配置要点

| 键 | 缺省 | 说明 |
|---|---|---|
| `upstreams.<alias>.apiKeyEnv` | — | **环境变量名**（启动期一次性 `process.env` 解析，不走 dsh 凭据库——存 credentials ref 永远解析不到；轮换密钥须重启），**推荐**；`apiKey` 内联明文仅本地测试（⚠️ 落盘） |
| `gateway.concurrency` | 4 | 并发 slot 数；**临界资源 = 上游账号真实并发上限，按自家套餐改**（admin 热切键免重启可调） |
| `logDir` | 不配 = 纯内存 | 审计/台账/覆盖文件落盘根目录 |
| `execmem.enabled` | **false** | 三级短会话总开关（v0.24.0）——真机验收（G0 实弹清单 L1–L10）通过后置 true；关闭时 `agentos_delegate` 与 L3 预设都不挂载（零上下文成本） |

完整键面与语义：[`cordis.patch.yml`](cordis.patch.yml) 头注释（随包缺省逐键说明）+
[`DESIGN.md`](DESIGN.md) §14。**单账号纪律**：单 upstream = 单账号一个插槽（并发是
per-upstream 信号量，同账号开两个 alias 会合计超限）；批次优先级在同一 alias 内的
high/normal/batch 子队列照常生效，无需第二个 alias。

## 出网透明表

| 行为 | 出网目标 | 携带凭据 |
|---|---|---|
| 调度转发（核心功能） | **仅你在配置里填写的 upstream baseUrl** | 启动期解析的凭据，随请求发送 |
| 混合通道执行 | **不出网**——进程内委托 dsh 自身 provider 链路 | 密钥不出 dsh credentials |
| 单例探活 / 面板数据 / 审计落盘 | 127.0.0.1 loopback + 本地日志目录 | 无 |

## 实测

- 单测 **933 用例 / 81 文件**全绿（v0.24.0 execmem 批 +140、纪律段 +1），外加断言面四件套：
  selfcheck 15 + smoke 29 + shellcheck 21 + mix-shell-check 25；
- 真实低并发上游账号十并发实测全链调度语义：排队 / 429 吸收 / AIMD 降容 /
  池迁移 / 面板口径；
- agentos-sim 测试床 E2-a 信号量场景 PASS：交互空闲档 P95 附加延迟 **193ms**
  （判据 2000ms）。

## 已知边界（诚实条款）

- 混合通道面已在 dsh 0.2.1-rc.x 与 0.2.2-rc.5 真机验证；0.3.0-rc.5 为构建/全量
  测试重验 + 只读校对零命中（桌面实弹目检待做）（网关面 0.2.0-rc.2 实测可用，
  但 0.2.0 安装会被 engines 兼容闸门拒，需 `allow-version` 显式豁免）。
- pi-ai provider 直连暂不带 `x-agentos-session` 头 ⇒ 该路径会话域公平降级为按身份键
  记（账号域公平不受影响）。
- 同 profile 两个 AgentOS 实例默认同端口互认 foreign，后启动者拒绝接管降级 503
  （多实例并存请改 `port`）。
- pnpm 对 `file:` 依赖不自动刷新副本：源码 rebuild 后须删 profile `node_modules` 副本
  再 `pnpm install`。
- **execmem（v0.24.0）P1 已真机验收、P2 已全量交付**：纸面探针全数通过（G0 报告）+ 真宿主 GUI
  实弹（委托找文件→胶囊回传、future-session 未拦截、记忆/执行落盘、memory_search/read 真宿主跑通，见
  [`docs/execmem-gui-acceptance-2026-12-26.md`](docs/execmem-gui-acceptance-2026-12-26.md)）；P2 交付
  搜回/读全文/跨根拒绝 + **P2-B**：M2 seq 级证据坐标（结算时捕获）、transcript 有界原文窗口
  （`ctx.sessionQuery` 语义文本，缺席诚实降级）、证据失效标记（懒核对）、异步 wait/cancel/status
  句柄面。**P3 已交付**：L2 原生 fork（宿主内置 fork 提供方，无需 future-session）+ L1→L2→L3
  嵌套（根继承/深度闸/waiting_child/嵌套记忆链接）。**P4 数据面+面板页签已交付**（三路由/展示
  元数据/「任务与记忆」页签：根选择器·任务树·记忆·内联原文·取消·跳转）；**P5 已交付**
  （transcriptRetentionDays 保留期懒标 transcript-expired）。**仍缺**：P4 余量后排项（工具行
  toolview、L3 浮窗）、GUI 批量验收（P3 嵌套/P4 面板/P5 保留期待真机）。总开关缺省关，挂载实弹验收后开。
- 其余宿主差异实测备忘（cordis 4 ctx 代理 / dsh.client exports 连带 / Desktop
  webServer）：[`docs/host-differences.md`](docs/host-differences.md)。

## 文档导航

| 文档 | 内容 |
|---|---|
| [`DESIGN.md`](DESIGN.md) | 总设计 v2.5——唯一语义事实来源（§5 网关语义 / §14 配置契约 / §27 验收矩阵 / §32 execmem） |
| [`设计说明.md`](设计说明.md) | 设计 ↔ 代码对照 |
| [`docs/session-memory-master-design.md`](docs/session-memory-master-design.md) | execmem 主设计书（完整方案/理由/验收路径；评审结论并入 DESIGN.md §32） |
| [`docs/execmem-g0-probe-2026-12-26.md`](docs/execmem-g0-probe-2026-12-26.md) | execmem G0 探针报告（纸面结论 + 实弹清单 L1–L10） |
| [`AGENTS.md`](AGENTS.md) | 给 coding agent 的仓库说明书（构建/自检/挂载/红线） |
| [`CHANGELOG.md`](CHANGELOG.md) | 逐版发行史（修了什么 / 为什么 / 怎么验证） |
| [`SECURITY.md`](SECURITY.md) | 凭据与出网安全口径 |
| [`docs/host-differences.md`](docs/host-differences.md) | 宿主差异实测备忘 |

## 相关插件

本插件是 DeepSeek Harness (dsh) 生态的 host 侧调度网关，与下列
已发布插件均**无依赖关系、互不冲突、可同时挂载共存**：它们各自解决通知、开发知识、图片、
表格、Windows 防坑与会话门控问题，而本插件专注 LLM 请求的并发调度层——装上它们之后
再装本插件，agent 打模型上游的排队、限速与开销就有了统一的收口。以下均为
GitHub 用户 [Pasumao](https://github.com/Pasumao) 发布的 dsh 插件：

- [dsh-notify](https://www.npmjs.com/package/dsh-notify) · [GitHub](https://github.com/Pasumao/dsh-plugin-notify) — Windows 停机通知：agent 停止运行（完成/中止/出错/等待选择/会话关闭）时弹原生 toast，零依赖零构建。
- [dsh-plugin-dev-kb](https://www.npmjs.com/package/dsh-plugin-dev-kb) · [GitHub](https://github.com/Pasumao/dsh-plugin-dev-kb) — 插件开发知识库：dsh 官方文档站完整 Markdown 镜像（中英双语）+ 仓库补充参考 + 全量搜索索引。
- [dsh-plugin-image-tools](https://www.npmjs.com/package/dsh-plugin-image-tools) · [GitHub](https://github.com/Pasumao/dsh-plugin-image-tools) — 图片三件套：ask_user_choice 图片选择卡 / show_images 回复内嵌图片 / save_received_images 收图存文件。
- [dsh-plugin-table-zoom](https://www.npmjs.com/package/dsh-plugin-table-zoom) · [GitHub](https://github.com/Pasumao/dsh-plugin-table-zoom) — 表格浮窗：markdown 表格过长/过宽时弹出可拖拽、缩放、平移的浮窗完整查看，一键复制 Markdown。
- [dsh-plugin-windows-guard](https://www.npmjs.com/package/dsh-plugin-windows-guard) · [GitHub](https://github.com/Pasumao/dsh-plugin-windows-guard) — Windows 防坑：编码/路径/进程防坑 skill + 乱码检测、危险命令拦截、编码诊断修复工具。
- [dsh-plugin-context-trim](https://www.npmjs.com/package/dsh-plugin-context-trim) · [GitHub](https://github.com/Pasumao/dsh-plugin-context-trim) — 会话注入门控：按会话取消/恢复插件贡献的 skill、tool、系统提示词段落，零依赖零配置。
- [dsh-plugin-future-session](https://www.npmjs.com/package/dsh-plugin-future-session) · [GitHub](https://github.com/Pasumao/dsh-plugin-future-session) — 现实/未来会话：工具调用 fork 未来会话代执行，只回蒸馏结论（或原文并入），客户端实时同步转录。

---

代码与文档由 AI 辅助生成（DeepSeek Harness coding agent），均经人工审查与实机验证
（设计决策与逐版验收记录见 [`DESIGN.md`](DESIGN.md) 与
[`CHANGELOG.md`](CHANGELOG.md)）；`docs/banner.svg` 为 AI 生成素材。
