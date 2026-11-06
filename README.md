# dsh-plugin-agentos

Agent OS 调度网关（并发信号量 / 三队列 DRR / Gate1-2 透明重试 / 错误契约 / 单例 / 优雅停机）+
**混合通道**（v0.20.0：把 dsh 已配置的多家模型 provider 导入为可调度上游，会话右下角可选
「AgentOS 混合通道」分组——「智能调度」在启用上游间自动调度，选具体模型即把当前会话绑定到
该上游）。纯 TypeScript。设计文档 `DESIGN.md`（v2.4，唯一语义事实来源）与代码对照
`设计说明.md` 在**源码仓库**（npm 包内不含这两份内部文档）；发行史存档
[`docs/CHANGELOG-legacy.md`](docs/CHANGELOG-legacy.md)。本插件是 `dsh-plugin-agentos` 名下的
**唯一在维护实现**（旧 legacy 实现已于 2026-10-11 退役删除）。

HTTP 网关面零运行时依赖（仅 `node:` 内置模块）；**混合通道面依赖 `@deepseek-ai/dsh-llm`
（v0.20.0 起，与宿主 dsh 同版本精确锁）**——动态 import + 缺席 fail-open（包不可解析时
混合通道禁用、其余功能不受影响）；devDependencies 仅 typescript + @types/node。

## 安装与接入

- **宿主版本要求**：dsh **0.2.1-rc.x**（混合通道面依赖 `@deepseek-ai/dsh-llm 0.2.1-rc.5`
  精确锁 + peer `@deepseek-ai/cordis ^4.0.4`；网关面在 0.2.0-rc.2 实测可用，混合通道面
  未在 0.2.0 验证）。
- **插件挂载**：profile 依赖加入本包（`file:`/npm 均可）后，`dsh.profile.bundles` 加
  `"dsh-plugin-agentos"`——挂载配置由插件自带 `cordis.patch.yml` 自动应用（中性缺省 +
  上游示例）。个人化配置在 **profile 层** `cordis.patch.yml` 写
  `- id: dsh-plugin-agentos` + `config:` 覆盖条目（⚠️ 语义 = 整体替换不是深合并，
  须写全所需键）。严禁在 profile 层再 insert 同 id（双挂载即崩）。
- **standalone**：`DS_KEY=x node dist/gateway/index.js --config agentos.config.json`
  （全局安装后亦可用 bin `agentos-gateway`；示例配置为 agentos-sim mock 形态）。

### 混合通道（v0.20.0）

- **上游 = dsh 已配置的模型 provider**：面板「上游」页一键「从 dsh 模型配置导入 / 刷新」，
  现读 `ctx.llm.listProviders()` 快照进 `<logDir>/agentos-mix.json`（启用/并发/调度模型
  为用户决策，随刷新保留）；密钥不出 dsh credentials——执行走进程内委托
  `ctx.llm.stream`（仅改写 provider/model），协议转换与重试全复用 dsh 既有链路。
- **会话入口**：虚拟 provider `agentos-mix` 经 `ctx.llm.registerAdapter` 注册，模型选择器
  自动出现「AgentOS 混合通道」分组：`auto` = 智能调度（启用上游间按余量选源，会话绑定优先）；
  `<route>/<模型>` = 选中即把当前会话绑定到该上游（TTL 6h，绑定上游禁用自动回退）。
- **并发归属上游**：每上游独立并发信号量（1–64，面板热改即生效）；网关直连通道
  （HTTP upstream，agentos.config.json 手填 baseUrl+key）的并发仍在设置页，两面平行互不影响。

## 快速开始

```bash
npm install        # devDeps
npm run build      # tsc → dist/
npm run selfcheck  # 15 项断言（§14 机检 / 注入三守卫 / 身份四档 / 自健康）
npm run smoke      # 29 项断言（排队/在途上限/Gate1/429 吸收/watchdog/直通/drain/单例）
npm run shellcheck # 21 项断言（插件壳：cordis 代理假宿主/路由注册/status 诊断/effect 停机/配置机检/desktop 无 webServer 形态/降级）
node scripts/mix-shell-check.mjs  # 23 项断言（混合通道全链：注册/导入/热改/委托/晚挂急挂）
node --test "tests/**/*.test.mjs" # 全量单测（60 文件 / 843 用例；tests/mix/ 为混合通道 18 例）

# standalone 网关（示例配置 = agentos-sim mock 形态，随包分发）
DS_KEY=x node dist/gateway/index.js --config agentos.config.json
```

## agentos-sim 实测（2026-10-09；内部验证记录——agentos-sim 测试床与本机外部路径不随包分发）

E2-a 信号量场景：**PASS**（16/16 成功；mock 在途峰值 4 = sem 设定值，排队生效；
交互空闲档 P95 附加 193ms < 2000ms 判据）。跑法：

```bash
node WORKSPACE/agentos-sim/loadgen.mjs --run scenarios/E2a_semaphore.mjs \
  --target http://127.0.0.1:9001 --gateway http://127.0.0.1:8391/deepseek-main \
  --out reports/E2a-ts-report.json
node WORKSPACE/agentos-sim/assert.mjs --exp E2-a --mock http://127.0.0.1:9001 \
  --gateway http://127.0.0.1:8391/deepseek-main --report reports/E2a-ts-report.json
```

实测产物：`reports/E2a-ts-{report,verdict,gwstats}.json`。

## 结构

| 文件 | 内容（设计条款） |
|---|---|
| `src/types.ts` | 跨模块唯一接口契约（ambient declarations） |
| `src/errors.ts` | 错误契约 11 码 → HTTP + X-AgentOS-Error 码头/指纹回声（§5.12/B5） |
| `src/routes.ts` | alias 注册表 / 路径寻址 / apiKeyEnv 纪律（§5.1/B6、§14.2） |
| `src/retry.ts` | Gate1 全语义决策 + Gate2 终态帧（§5.13/B7） |
| `src/scheduler.ts` | 三队列 DRR / starve-aging / 自适应 deadline / watchdog / 回声窗 / 放行双闸门（熔断→令牌桶）（§5.2/5.3/5.5/5.6/5.7） |
| `src/proxy.ts` | forwardOnce / slot 内自旋重试 / SseTap / injectUsage 三守卫（§5.13/5.11/§6） |
| `src/circuit.ts` | 熔断器：三态惰性翻转 / 时间+样本双窗 / half-open 单探针 / 429-4xx 不反馈（§5.7） |
| `src/tokenbucket.ts` | 令牌桶：rate=RPM/60/1000（tokensPerMs，v0.20.1 BUG-1 量纲修复）、burst=C、对称小 AIMD 罚与恢复窗校准面（§5.6/F13） |
| `src/aimd.ts` | AIMD 三通道：错误/延迟（TTFT median 双条件门控）/成功 + 429 归因（头优先+启发式）（§5.5） |
| `src/pool.ts` | PoolManager：绑定键 sess:/pfx:+盐子键 / pow2+有界负载+θ（绑定命中同样复查——v0.20.1 A-D1，改派即绑定随迁） / CACHE_MIGRATE 四类 / big.LITTLE 升级 / work-steal 谓词 / 池持久化（§5.8/P2.5） |
| `src/modules.ts` | 子模块开关板（v0.12.0）：gateway/taskmgr/console/mem/sentinel/discipline/budget 七模块启停状态 + `<logDir>/agentos-modules.json` temp+rename 原子持久化（fail-open，非法键响亮忽略回缺省） |
| `src/mix/` | **混合通道**（v0.20.0）：store（覆盖文件持久化 + mergeMixImport 导入合并，D1(B) 目录缺席字段保留旧值）/ scheduler（per-upstream 并发信号量 + 会话绑定 TTL 6h + auto 选源）/ adapter（虚拟 provider `agentos-mix`，进程内委托 `ctx.llm.stream`，外层零重试防叠乘）/ types |
| `src/upstream-admin.ts` | HTTP 网关直连 upstream 的面板覆盖面：候选对象先验证后落内存、`agentos-upstreams.json` 原子持久化（0600）、status 明细（key 值不出门） |
| `src/gateway.ts` | normalizeConfig / 单例二次探活 / 429 吸收循环 / 归因喂送 / 反馈升级 / 池路由 / fail-open / drain / admin（§5.4/5.8/5.9/12/13/14） |
| `src/gateway/index.ts` | standalone CLI |
| `src/index.ts` | dsh 插件壳：webServer 可选探测（`ctx.get('webServer')`，无服务得 undefined）+ `/agentos/status` 诊断路由 + effect 优雅停机 + §12.4 降级（`npm run shellcheck` 21 项） |

单元测试（`npm run test:node`，**60 文件 / 843 用例**）：核心调度族 `tests/sched/`
（三队列/watchdog/absorb429）、池族 `tests/p2c/`（PoolManager 18）+ `tests/poolpersist/`、
熔断与桶 `tests/p2a/`（熔断器+令牌桶 40）、AIMD `tests/p2b/`（36）、网关集成
`tests/gateway/`、身份 `tests/identity/`、面板路由 `tests/p5/`、预算 `tests/p8/`、
**混合通道 `tests/mix/`（18 例）**、配置面 `tests/midbatch/`、壳接入 `tests/e-gates/`
等（全目录以 `tests/` 实际为准）。

## 与 legacy 版已声明的语义差异

见 `docs/INTEGRATION.md` 集成清单与各文件头注释；要点：INTERNAL 归并 UPSTREAM_FAILED、
parsePath 不可寻址抛 UnknownRouteError(404)、AuditLog.write 单参形态、identityOf 返回
前缀键、`/scheduler/stats` 只读无鉴权（与 JS 版一致，写操作 /drain 才要 loopback+Bearer）。

## 已知张力（记录在案）

- ~~`proxy.forwardWithRetry` 对 429 也做 slot 内重试~~（0.2.2 已修复：429 立即返回
  协调器走吸收/透传，与 `retry.ts`「429 一律 terminal」及 §5.13 对齐，smoke C3 口径
  同步改回；此条销案留档）。
- `forwardOnce` 的 signal 只标记 clientGone 不中断上游（§6 原子性），watchdog 由协调器
  Promise.race 判 504 WATCHDOG。

## 宿主差异备忘（实测 2026-10-11，0.2.1 修正）

- **cordis 4 的 ctx 是代理：任何未进 `inject` 的属性访问——包括 `ctx.webServer !== undefined`
  这类存在性探测——都直接抛 `cannot get property "webServer" without inject`**（0.2.0 在
  Desktop 0.2.0-rc.2 实炸的根因之一，crash log `dist/index.js:71`）。可选依赖的唯一官方
  姿势（知识库 `develop/framework/service.md` + `cordis-tutorial/03-services.md`）：
  不进 inject，使用点 `ctx.get('webServer')`，无提供方时得 undefined。
- **声明 `dsh.client` 就必须导出 `exports["./client"]` bundle**（知识库
  `reference/subsystems/client-modules.md`），否则拖垮必需插件 client-modules、整个宿主
  启动失败回落无插件模式（0.2.0 实炸根因之二）。本插件纯 host 侧，0.2.1 起不再声明。
- Desktop 宿主**提供** webServer 服务（crash log 佐证：同 boot 内硬
  `inject=['webServer','tools','systemPrompt']` 的 JS 版 dsh-plugin-agentos 激活成功、
  未进 waiting 列表）；知识库 web-server.md「Electron 不使用本服务器」说的是 UI 装载
  方式，不是服务不存在。
- **上游端点示例（0.4.1 起）**：cordis.patch.yml 指向 `open.bigmodel.cn`，
  `upstreams[].rewrite` 把客户端的 `/v1/...` 改写为 GLM 版本路径（默认
  `/api/coding/paas/v4` = 编码计划端点；普通 API key 把 `to` 改成 `/api/paas/v4`，
  装反会 401/403），模型实测可用 `glm-5.3-flash`。key 两种给法（0.4.2 起）：
  `apiKeyEnv: GLM_API_KEY`（密文纪律首选）或 `apiKey` 内联明文（本地测试便捷，
  ⚠️ 随配置落盘）；两者皆缺该 upstream 按 §14.2 拒绝启用、调度端点 503 响亮失败。
  仓库根 `agentos.config.glm.json`（已 gitignore）是 standalone 真机测试配置样例。
  选 GLM 弃 DeepSeek：GLM 账号并发上限低（≈5），网关 4 并发即可真实触发排队/429/AIMD
  ——DeepSeek 200 并发压不出调度语义。单账号只开一个 upstream alias（并发是
  per-upstream 信号量，多 alias 会合计超限）。`agentos.config.json` 的
  `deepseek-main` 是 agentos-sim **mock 驱动**配置，别名沿用。
- **与其它 AgentOS 实例不可同 profile 同时当 primary 挂载**：两个独立实例默认同端口
  8391 且互认对方为 foreign（PLUGIN_ID 相同则不互认——单例探活按 PLUGIN_ID 识别自身），
  后启动者按 §5.9 拒绝接管、降级 503。要多实例并存请改 `port`。
- 宿主实际加载的 desktop profile 是 `~\.dsh\profiles\desktop`（`DeepSeek Harness.exe`
  启动参数第三项），插件以 `file:WORKSPACE/plugins/...` + bundles 挂载。
- **pnpm 对 `file:` 依赖不会自动刷新副本**：源码 rebuild 后需
  `Remove-Item -Recurse -Force node_modules\dsh-plugin-agentos` 再 `pnpm install`。

## v0.13.0 面板可视化重设计：CPU 核心矩阵 + tok/s + 设置页（2026-10-25）

- **面板推倒重设计（Windows 任务管理器隐喻）**，三 tab：
  - **概览**：KPI 行（聚合 tok/s + 核心占用率 + 在途/排队/活跃会话）+ **处理器卡**——
    核心矩阵，每核 = 网关并发信号量一个 slot，忙/闲填充 + 绑定会话 + 该会话 tok/s；
    AIMD 降容/扩容徽章（扩容核虚线边）+ **利用率滚动图**（canvas：占用率面积 +
    tok/s 折线，1s 采样）+ **调度队列卡**（high/normal/batch 三队列深度）。
  - **会话**：活跃四态过滤 + 卡片（增 per-会话 tok/s 与累计 token）；
    **已归档（ghost）会话一律不显示**（v0.13.0 移除「已结束」开关——历史会话不进任何视图）。
  - **设置**（新页，localStorage 持久化）：tok/s 窗口（5/10/30s）、图表历史（1/2/5 分钟）、
    核心列数、动画开关；网关 + 七子模块运行时开关（自头部移入）；处理器信息
    （配置并发/AIMD 区间/上游数/mode/端口/版本，只读——改并发需改 profile 配置重启）。
- **tok/s 数据链**：wire additive 增 `TaskRow.tokensTotal`（身份台账 input+output 累计）、
  `totals.queues`/`totals.upstreams`；客户端 1s 采样滑动窗口差分（`createRateEngine`，
  累计回退防负贡献）+ 历史环（`createHistory`）+ 核心分配（`planCores`，busy = slotUsed
  真实口径）。速率/历史全客户端，宿主不做速率统计。
- **identities 接线 bug 修复（v0.7.0 重建以来）**：壳层原样透传 `/scheduler/stats`，而顶层
  `identities` 是台账快照 `{modes, top, tracked}` 非 Record ⇒ per-row 在途/排队恒 0。
  新增 `src/taskmgr/normalize.ts` 归一化（top[] 摊平 + identityTokens；防御式全收敛）。
  `/agentos/status` additive 增 `gatewayConfig`（设置页处理器信息数据源）。

## v0.12.0 任务管理器面板 + 控制面（2026-10-25）

- **可视化任务管理器修通**：0.7.0 版客户端面板把正文注册进 keyed slot
  `sidebar.right.pane.tab` 但 key 是自造的 `agentos-taskmgr`，且从未注册 tab 类型
  定义——keyed slot 按「tab 类型定义的 id」分发正文（KB sidebar-right 契约），
  无定义即永不分发 = 面板写了但从不渲染。现按文档两步注册：
  `ctx.sidebarRightTabs.register({ id, kind: 'agentos', title, guide })` + 正文
  keyed by 定义 id；另挂 `conversation.input.left` chip（future-session 同款已验证
  挂点）一键 `openTab('agentos')`；guide 入场框让面板出现在侧栏「+」引导页。
- **网关开/关**：gateway 原生管理员开关（`StartedGateway.setEnabled/isEnabled` +
  admin 热切键 `gateway.enabled`）。off = 拒收**新**调度请求（503
  `GATEWAY_DISABLED`，错误契约表已登记；在途跑完；可逆不关端口——与 DRAIN 停机态
  的区别）。面板头部按钮 + `/agentos/tasks/action` 的 `gateway-on|off` 动作 +
  `POST /scheduler/admin/config {"gateway.enabled": false}` 三口同断。
- **子模块开关**：七模块（gateway/taskmgr/console/mem/sentinel/discipline/budget）
  面板 chip 行独立启停，host 侧 `src/modules.ts` 开关板持久化
  `<logDir>/agentos-modules.json`（跨重启保持）；门控点：taskmgr tick、console
  工具（CONSOLE_MODULE_DISABLED）、mem 建池（工具自然落 MEM_DISABLED）、sentinel
  巡检启停、纪律段运行时摘/挂（宿主 section() 返回注销器才可运行时摘，否则注明
  重启生效）、budget 影子+enforce 闸门直通。状态视图在 `/agentos/status` 的
  `gatewayEnabled`/`modules`/`modulesState`（additive 字段）。

## 相关插件

本插件是 DeepSeek Harness (dsh) 生态的 host 侧调度网关，与下列
已发布插件均**无依赖关系、互不冲突、可同时挂载共存**：它们各自解决通知、开发知识、图片、
表格、Windows 防坑与会话门控问题，而本插件专注于 LLM 请求的并发调度层。以下均为
GitHub 用户 [Pasumao](https://github.com/Pasumao) 发布的 dsh 插件：

- [dsh-notify](https://github.com/Pasumao/dsh-notify) — Windows 停机通知：agent 停止运行（完成/中止/出错/等待选择/会话关闭）时弹原生 toast，零依赖零构建。
- [dsh-plugin-dev-kb](https://github.com/Pasumao/dsh-plugin-dev-kb) — 插件开发知识库：dsh 官方文档站完整 Markdown 镜像（中英双语）+ 仓库补充参考 + 全量搜索索引。
- [dsh-plugin-image-tools](https://github.com/Pasumao/dsh-plugin-image-tools) — 图片三件套：ask_user_choice 图片选择卡 / show_images 回复内嵌图片 / save_received_images 收图存文件。
- [dsh-plugin-table-zoom](https://github.com/Pasumao/dsh-plugin-table-zoom) — 表格浮窗：markdown 表格过长/过宽时弹出可拖拽、缩放、平移的浮窗完整查看，一键复制 Markdown。
- [dsh-plugin-windows-guard](https://github.com/Pasumao/dsh-plugin-windows-guard) — Windows 防坑：编码/路径/进程防坑 skill + 乱码检测、危险命令拦截、编码诊断修复工具。
- [dsh-plugin-context-trim](https://github.com/Pasumao/dsh-plugin-context-trim) — 会话注入门控：按会话取消/恢复插件贡献的 skill、tool、系统提示词段落，零依赖零配置。
