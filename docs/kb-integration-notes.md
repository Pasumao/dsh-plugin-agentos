# dsh 插件知识库集成笔记（P3–P8 备料）

> 目的：为 `DESIGN.md` §30 规划的 P3–P8 阶段核实 dsh 宿主 API 的精确事实。
> 资料来源：`WORKSPACE\plugins\dsh-plugin-dev-kb\`（dsh 官方文档站完整镜像，188 页，
> 以下来源路径均相对 `dsh-plugin-dev-kb/`；中文页优先，与英文页同源）+
> `WORKSPACE\plugins\README.md`（本地插件工程规范）+ `WORKSPACE\AGENTS.md`（0.2.0 实测记录）。
> 核验日期：2026-10-09，dsh 基线 `0.2.0-rc.2`（cordis 4.0.4）。
> 文档站生成区块（`cordis-surface` / `config-catalog`）声明「generated from source」，
> 可视为与源码同步的类型级事实。

---

## 一、P3 接入：provider baseURL / retryPolicy / 系统提示注入 / 事件清单

### 1.1 provider `baseURL` 的位置与热更语义

- provider 路由配置在 **profile 的 `cordis.patch.yml`**（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`），
  条目形如 `- id: llm-pi-ai / config: providers.<路由名>: { apiKeyEnv, api, baseURL, models... }`。
  来源：`kb/site/guide/providers.md`
- 协议字段是 `api`（不是 `protocol`），取值 `openai-completions` / `openai-responses` /
  `anthropic-messages`，一个 provider 只用一种协议。来源：`kb/site/guide/providers.md`
- `baseURL` 是 `PiAiProviderProfile` 的字段（`providers` dict 的 key 即路由名）；
  缺省时回退到已安装 catalog 的端点。`headers` 可配自定义请求头。来源：
  `kb/site/reference/config-catalog.md`（`@deepseek-ai/dsh-llm-pi-ai` 小节，generated from source）
- **热更语义：模型/路由变更在下一次请求时生效，无需重启**——guide 原文「模型变更会在
  下一次请求时生效，不需要重启服务器」「适配器会在下一次请求时重新读取，无需重启任何东西」。
  来源：`kb/site/guide/providers.md`
  → DESIGN M5（baseURL 热切生效）有文档级背书；实测复核仍建议保留，但预期成立。
- 密钥是只写的：存 `$DSH_HOME/.credentials.yaml`，settings 只保留凭据引用；
  网关持有真实 key 时可继续用 `apiKeyEnv` 环境变量引用。来源：`kb/site/guide/providers.md`、
  `kb/site/reference/config-catalog.md`
- 探测模型走 `GET /models`（OpenAI 兼容），失败可手动填模型不阻断——与 DESIGN「网关可选
  提供 `/v1/models`，失败不阻断」一致。注意 guide 明确：**内置 catalog 路由即使 baseURL
  指向网关也由已安装目录作答模型列表**，要探测网关实际模型须用自定义 provider。
  来源：`kb/site/guide/providers.md`
- `compat` 开关（`supportsDeveloperRole` / `maxTokensField` / `thinkingFormat: deepseek`）
  可在路由或模型级纠正网关请求形状——网关接管后若上游是 DeepSeek 需要 `off` 停思考，
  这些开关在网关侧透传时不影响，但直连排障时有用。来源：`kb/site/guide/providers.md`

### 1.2 `retryPolicy` 字段与默认值

- 位置：`PiAiProviderProfile.retryPolicy?: RetryPolicyConfig`（类型定义于
  `packages/llm/llm/src/index.ts`）；「省略时使用 normal 模式重试五次」。
  来源：`kb/site/reference/config-catalog.md`、`kb/site/reference/subsystems/llm-streaming.md`
- 解析后的 `ResolvedRetryPolicy` 是不可变可辨识联合（**路由注册前**解析）：
  - normal mode：`mode: 'normal'` + 有限 `maxRetries` + `retryableCodes` +
    必填 `initialDelayMs` / `maxDelayMs` / `jitterRatio`
  - always mode：`mode: 'always'` + 相同必填退避字段，无有限上限
  来源：`kb/site/reference/subsystems/llm-streaming.md`
- 策略在请求发出时随所选路由捕获（`llmRetryPolicyOf(stream)`），之后释放/替换路由
  不改变进行中失败的恢复策略；`LlmRuntime.providerRetryPolicy(provider)` 可读注册值。
  来源：`kb/site/reference/subsystems/llm-streaming.md`
- 重试决策的另一入口：`agent/request-error` waterfall（listener 返回 `{ kind: 'retry' }`
  接管恢复）——provider 级 retry 之上还有一层 agent-loop 级恢复钩子，agentos 若要实现
  「网关先争取、dsh 后兜底」需注意这两层都会消耗尝试。来源：
  `kb/site/reference/subsystems/core.md`（`agent/request-error` 小节）、
  `kb/site/reference/subsystems/llm-streaming.md`
- **Retry-After**：KB 只记载 `LlmFailure.providerRetryAfterMs` 是「经校验的、提供方请求的
  正数延迟，**不是重试决策**」；「≤ maxDelayMs 按其等待、> maxDelayMs 放弃」的行为
  KB 无直接文字（见「查无记载」节）。DESIGN spike ③ 的该论断需保留 M4 实测。
  来源：`kb/site/reference/subsystems/llm-streaming.md`、`kb/site/reference/persistence-catalog.md`
- 配套注意：provider 级字段还有 `timeoutMs`（HTTP/SDK 超时）、`streamIdleTimeoutMs`
  （单次 stream read 最大空闲）——排队场景下这两个值决定网关排队多久会被 dsh 侧掐断。
  来源：`kb/site/reference/config-catalog.md`

### 1.3 系统提示段落注入的标准通道（AGENTS 纪律段）

- 标准通道是 `ctx.systemPrompt.section()`（服务 `ctx.systemPrompt` — `SystemPrompt`，
  `inject: ['systemPrompt']`）：
  ```ts
  section(section: PromptSection): () => void
  // PromptSection = { name, order, text: string | ((ctx) => string), interpolate?, complete? }
  ```
  注册/注销发 `system-prompt/change`；重名注册抛错；同名作用域段落遮蔽全局。
  来源：`kb/site/reference/subsystems/system-prompt.md`
- 各段先按 `order` 升序、再按 name 代码单元序拼接；官方功能映射表明确：
  「AGENTS.md（根目录）→ 一个读取该文件的 section 提供方」——即 AGENTS 纪律段走
  同一通道是官方认可形态。来源：`kb/site/reference/cookbook/extension-cookbook.md`
- 提示词最终作为 surface 第 0 号节点的派生消息进历史（不是请求字段）；渲染文本变化时
  原地替换。来源：`kb/site/reference/subsystems/system-prompt.md`
- 动态上下文的另一通道 `ctx.systemPrompt.context()`（`PromptContext`，作为持久 user-role
  快照记录进历史）适合「运行时状态快照」而非固定纪律段。来源：同上
- 本地先例核对：`WORKSPACE\plugins\dsh-notify\lib\index.js` 实证
  `inject = ['systemPrompt']` + `ctx.effect(() => ctx.systemPrompt.section({...}))`，
  与 KB 一致。
- 会话粒度门控：`system-prompt/assemble` 是 waterfall，且 dispatch 是 scope-filtered
  （`@deepseek-ai/dsh-scope`）——context-trim 式「按会话取消注入」可走 scope 或 waterfall
  跳过实现。来源：`kb/site/reference/subsystems/system-prompt.md`

### 1.4 宿主侧可监听事件清单（与 agentos 相关的全集）

各事件签名见相应页面的 generated `cordis-surface` 区块：

| 命名空间 | 事件（模式） | 来源 |
|---|---|---|
| `session/*` | `session/created`(emit)、`session/disposed`(emit)、`session/event`(emit)、`session/flush`(parallel) | `kb/site/reference/subsystems/session.md` |
| `agent/*` | `agent/assistant-stream`(emit)、`agent/created`(**serial**)、`agent/disposed`(emit)、`agent/error`(emit)、`agent/inbox/claimed|discarded|inserted`(emit)、`agent/pre-step`(waterfall)、`agent/request`(waterfall)、`agent/request-error`(waterfall)、`agent/status`(emit)、`agent/turn-stopping`(serial) | `kb/site/reference/subsystems/core.md` |
| `agent-loop/*` | `agent-loop/config-start-failed`(emit) | `kb/site/reference/subsystems/core.md` |
| `agent-preset/*` | `agent-preset/selected`(emit) | `kb/site/reference/subsystems/core.md` |
| `api-session/*` | `api-session/activity|added|error|removed|status`(emit) | `kb/site/reference/subsystems/session.md` |
| `tools/*` | `tools/change`(emit)、`tools/pre-execute`(waterfall)、`tools/execute`(waterfall)、`tools/post-execute`(waterfall)、`tools/ptc-dispatch-log`(waterfall)、`tools/result`(emit) | `kb/site/reference/subsystems/tools.md` |
| `llm` | `llm/stream`(waterfall，包住每次流式模型调用，可短路自产 chunks) | `kb/site/reference/subsystems/llm-streaming.md` |
| `system-prompt/*` | `system-prompt/assemble`(waterfall)、`system-prompt/change`(emit) | `kb/site/reference/subsystems/system-prompt.md` |
| `fs/*` | `fs/write-intent`(waterfall)、`fs/edit-intent`(waterfall)、`fs/observed`(emit) | `kb/site/reference/subsystems/filesystem.md` |
| `workspace/*` | `workspace/session-activity`(waterfall)、`workspace/session-stop`(parallel) | `kb/site/reference/subsystems/workspace.md` |
| `settings/*` | `settings/document-updated`(emit) | `kb/site/reference/subsystems/settings.md` |
| `webserver/*` / `connection/*` | `webserver/index-inject`(emit)、`connection/request`(waterfall) | `kb/site/reference/subsystems/web-server.md` |
| `hmr/*`、`plugin-manager/*` | `hmr/change|reload`、`plugin-manager/changed` 等 | `kb/extra/subsystems/boot.zh.md` |

- 事件命名遵循 `namespace/action`；**`turn/*`、`step/*`、`tool/call`、`tool/result`、
  `compaction/*` 是持久化会话事件类型而非 Cordis 事件**——观察它们要监听 `session/event`
  再检查 `event.type`。来源：`kb/site/develop/framework/events.md`
- `agent/status` 只有两态 `'idle' | 'running'`；`disposed` 不是第三态（是事件）。
  来源：`kb/site/reference/subsystems/core.md`
- DESIGN spike ② 的事件清单（`session/created`/`session/disposed`/`agent/created`/
  `agent/disposed`/`agent/status`）全部在 KB 得到确认，签名一致。
- 注意事件模式的语义差别：`agent/created` 是 **serial**（监听器抛错 = 创建失败回滚）、
  `session/created` 的同步抛错会否决并回滚发布——agentos 在这些钩子里只能做轻活，
  重活须转异步。来源：`kb/site/reference/subsystems/core.md`、`kb/site/reference/subsystems/session.md`

---

## 二、P4 异步控制台：工具注册 / 策略钩子 / steer·followup / 生命周期

### 2.1 工具注册 API

- 标准 DSL：`ctx.tools.register(defineTool({ name, description, parameters, output, async execute(args, exec) }))`，
  `inject: ['tools']`；注册基于副作用，dispose 插件 fiber 即注销。`parameters` 是统一的
  `ParameterSchemaSpec` DSL（执行前自动校验，args 类型化）；`output.schema` 用
  `ValueSchemaSpec`（canonical JSON），`output.render(args, value)` 出模型可见内容。
  来源：`kb/site/reference/cookbook/adding-a-tool.md`
- 也接受**原始 JSON Schema `ToolDefinition`**（MCP 工具即如此注册）——本地插件的
  零依赖惯例（不 import `@deepseek-ai/*`）就是用原始 definition 形状。
  来源：`kb/site/reference/cookbook/extension-cookbook.md`、`WORKSPACE\plugins\README.md`
- **注册表是平铺名字**：`register` 的 JSDoc 明确「duplicates within one layer and the
  reserved `run_code` name fail」——无命名空间机制，前缀隔离靠纪律（DESIGN 判断正确）。
  来源：`kb/site/reference/subsystems/tools.md`（`ctx.tools` 小节）
- 长任务：`ctx.jobs.start({ kind, label, owner: exec.agent, run })`，后台分支返回
  `{ kind: 'background', jobId }`；`exec.agent` 上可用 `agent.inject(msg)` 追加持久上下文
  （不唤醒）。来源：`kb/site/reference/cookbook/adding-a-tool.md`
- 工具内提前结束轮次：`exec.concludeTurn()`（仅成功结果上存在）。来源：
  `kb/site/reference/subsystems/tools.md`（`ToolRunContext`）

### 2.2 `tools/pre-execute` 策略钩子与四层钩子分工

执行流水线固定顺序：`tools/pre-execute`（allow/deny/cancel/ask 的可重排 waterfall）
→ 单调 guard → `tools/execute`（环绕包装：超时/重试/指标，仅可换 `exec.signal`）
→ `tools/post-execute`（接受/替换/阻断结果）→ `tools/result`(emit，不可变终态观察)。
来源：`kb/site/reference/subsystems/tools.md`、`kb/site/reference/cookbook/adding-a-tool.md`

- `tools/pre-execute` 签名：`(exec, next) => Promise<PreToolDecision>`；`next()` = 允许，
  不调用 `next()` 返回决策 = 完全接管；`ask` 在无审批支持时退化为拒绝。scope-filtered。
  来源：`kb/site/reference/subsystems/tools.md`
- windows-guard 的危险命令拦截即挂在该钩子——**console 托管以普通工具实现时天然过闸**，
  与 DESIGN「不改它，配合它」一致。来源：`kb/site/reference/cookbook/extension-cookbook.md`
  （权限门禁示例）+ `WORKSPACE\AGENTS.md`
- 需要不可撤销的最终拒绝用 `ctx.tools.guard()`（单调，后续监听器无法 force-allow）。
  来源：`kb/site/reference/subsystems/tools.md`
- 权限/审批示例：`tools/pre-execute` 返回 `ask` 并经 `ctx.approval` 应答。
  来源：`kb/site/reference/cookbook/extension-cookbook.md`

### 2.3 `agent.steer` / `agent.followup` 的准确调用方式

- 获取句柄：**`ctx.agents.get(id)`**（`id` 是 SessionId；无活 agent 返回 `undefined`）。
  来源：`kb/site/reference/subsystems/core.md`（`ctx.agents` — `AgentRegistry`）
- `Agent` 句柄的投递词汇（`packages/core/agent/src/types.ts`，type-equiv 全文在 KB）：
  - `followup(message: UserMessage)` — 排队一个普通后续轮次并唤醒驱动器
  - `steer(message: UserMessage)` — 就近步骤注入；**idle 驱动器直接开新轮，running
    驱动器在下一个步骤边界消费**（与 DESIGN「idle 时开新轮 / running 时排队」一致）
  - `inject(message: UserMessage)` — 只排队上下文到下一 pre-step，**不唤醒**
  - `send(message, target, wakeup)` — 统一原语（target `'next-turn' | 'next-step'`）
  - `cancel(cause, { keepInbox? })`、`whenIdle()`、`runMaintenance(task)`
  来源：`kb/site/reference/subsystems/core.md`（Agent 句柄节）
- `UserMessage` 构造：`createUserMessage({ content: [{ type: 'text', text }], source: {...} })`
  （官方示例用 `source: { kind: 'user' }`）；**会话格式 v4 在消息准入处拒绝退役的
  `{ kind: 'plugin', plugin: '<name>' }` 包装，必须用 `'plugin:<包名>'` 形式**。
  来源：`kb/site/reference/cookbook/extension-cookbook.md`、
  `kb/site/reference/cookbook/adding-a-tool.md`、`WORKSPACE\AGENTS.md`（agents-gen 实测）
- 调用防范：`ctx.agents.get()` 可能返回 undefined（agent 已 dispose）——官方建议
  try/catch 包裹（工具文档对 `exec.agent` 明说）。来源：`kb/site/reference/cookbook/adding-a-tool.md`
- 停止语义：console 托管完成时以「中断」回投 = steer；若会话已归档 steer 无处投递
  （DESIGN 降级路径成立——归档会话的 agent 已从注册表移除，`get()` 返回 undefined）。
- 排队事实持久化：followup/steer 的入队是**持久 inbox 事实**（`agent/inbox/inserted` 等
  事件带 MessageId），followup 不返回输出句柄——「回执只证明入队，不代表轮次结束」。
  来源：`kb/site/reference/subsystems/core.md`

### 2.4 会话/agent 生命周期事件名（DESIGN 依赖项定版）

- `session/created`(emit, payload=Session)、`session/disposed`(emit, payload=Session)；
  `session/created` 同步监听器抛错会**否决并回滚**会话发布。来源：
  `kb/site/reference/subsystems/session.md`
- `agent/created`(**serial**, payload `{ agent, source: SessionStartSource, signal? }`)，
  `source: 'startup' | 'resume' | 'clear' | 'compact'`；`agent/disposed`(emit,
  payload `{ agent }`)；`agent/status`(emit, payload `{ agent, status }`)。来源：
  `kb/site/reference/subsystems/core.md`
- **归档事件**：`workspace/session-activity`(waterfall，归档准入询问——agentos 的在途
  job 在此上报即可阻止归档，实现 DESIGN 的「归档互锁 + 最大阻塞窗」)、
  `workspace/session-stop`(parallel，`archiveSession(id, { stopActivity: true })` 写完归档后
  派发，**「归档」没有第二个独立事后事件**——DESIGN 兼容性分析 #4 的定版正确)。
  来源：`kb/site/reference/subsystems/workspace.md`
- P6 生命周期 GC 挂 `workspace/session-stop`：确认该事件只在 stopActivity 归档时派发、
  监听器拒绝不撤销归档、监听器可 await 自身持久化屏障——mem GC 在此做整空间清扫
  与 DESIGN 假设一致。来源：同上

---

## 三、P5 任务管理器：webServer / slots / sessionQuery / WebSocket

### 3.1 `webServer.register` 路由形状

```ts
type WebRouteKind = 'exact' | 'prefix'
interface WebRoute {
  kind: WebRouteKind
  path: string          // 绝对路径，无尾斜杠
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}
register(route: WebRoute): () => void   // 重复 (kind, path) 抛错
```
- 匹配顺序固定：exact 表 → 最长前缀 → 回退席位（SPA dist 服务器，唯一所有者）。
  handler 拥有完整响应生命周期（可保持打开，如 SSE）。来源：
  `kb/site/reference/subsystems/web-server.md`
- **认证边界**：webserver 载体「不了解任何 harness 概念」；浏览器会话认证由 Connection
  插件施加于 `/api` 共享通道与 index——**插件经 `webServer.register` 挂的路由不在墙内，
  由插件自行鉴权**（与 `WORKSPACE\AGENTS.md` 的 0.2.0 实测一致：`/remote/health` 仅需插件
  自己的 Bearer）。来源：`kb/site/reference/subsystems/web-server.md` + `WORKSPACE\AGENTS.md`
- 服务器还有 `registerFallback(handler)`（回退席位，唯一）与 `tapIndex(transform)`
  （index.html 变换逃生口）；gzip 默认 none。来源：同上

### 3.2 客户端 UI slot 挂载

- 机制：`ctx.slots.inject('<slot-key>', () => ctx.slots.register({ name, id, order, ... }, Component))`
  ——向**他人声明的** slot 贡献必须经 `inject` 等 owner 生命周期，直接 register 未声明
  slot 会在激活时失败。来源：`kb/site/reference/subsystems/slots.md`
- cardinality 四种：`single` / `list`（id+order 定址）/ `keyed`（owner 给 entryKey）/
  `chain`（纯 `select(owner)` 选举，第一个非 null 胜出）；scope 三种：`root` /
  `session-maybe` / `session`。增量贡献用新 list `id` 或新 keyed key。来源：同上
- 当前发布组合的完整 slot 树在 slots.md（`root → main → main.conversation → ...`）；
  任务管理器可用的挂点候选：`rightbar.session` 下的 `sidebar.right.pane.tab`（右侧栏
  标签页）、`sidebar.settings.section`（设置页区块）、`conversation.session.header.actions`
  （会话头按钮）。任务管理器面板作为独立面板时 `shell.overlay` / `shell.bottom` 也在树中。
  来源：`kb/site/reference/subsystems/slots.md`
- 本地插件惯例（免构建 client.js）：`window.__ModuleLoader__.load({ id: '<包名>',
  factory: (require) => {...} })`，`module.exports` 导出 `apply` 与 `inject`；只 require
  react / react/jsx-runtime；chain 条目按 priority 升序选举（要抢默认项前面用负数如 -100）。
  来源：`WORKSPACE\plugins\README.md`
- 官方仓库的 client 产物则是 tsdown `clientBundle` 预设产出的 **lazy-CJS factory** 格式
  （一段脚本向页面模块加载器登记包名与 `factory(require)`）；该预设不在已发布包里，
  仓库外插件要自行复刻。来源：`kb/site/reference/cookbook/adding-a-settings-card.md`
- 客户端标准 props：所有 scope 有 `useSessions` / `useSessionStatus` / `useWorkspaces` /
  `usePanelInfo`；`session` scope 另有 `sessionId` / `useSession` / `useProjection` 等。
  来源：`kb/site/reference/subsystems/slots.md`

### 3.3 `sessionQuery.listSessions()` 与 `ctx.agents.list()/roots()`

- `ctx.sessionQuery`（`SessionQueryEngine`，abstract seam）：
  `listSessions(signal?): Promise<SessionRecord[]>` — 「确定性 newest-first」全语料
  live-preferred 列表；`SessionRecord = { header: SessionHeader, live: boolean,
  persisted: boolean }`。**SessionRecord 本身没有 running/idle 状态**——状态要从
  `ctx.agents.list()` / `roots()`（返回活 `Agent[]`，注册顺序；`agent.status` 读
  `'idle' | 'running'`）对齐。DESIGN 的组合用法（sessionQuery + agents.list/roots）
  是正确分工。来源：`kb/site/reference/subsystems/session-query.md`、
  `kb/site/reference/subsystems/core.md`
- 其他可用查询：`readSurface(id)`（当前模型 surface 快照）、`readTitle(S)`、
  `filterSessions(filters)`、`traceSession(id)`（谱系）、`readEvent`（带上下文窗口）。
  来源：`kb/site/reference/subsystems/session-query.md`
- 子代理控制：`ctx.agents.isOwnedBy(childId, ownerAgent)` 判定运行时所有权；
  DESIGN「结束子代理须借 `ctx.agents.get(父)` 句柄」的方向正确——注册表 API 以
  Agent 句柄为中心。来源：`kb/site/reference/subsystems/core.md`

### 3.4 WebSocket `registerUpgrade`

- API 存在且语义明确：`registerUpgrade(route: WebUpgradeRoute): () => void` —
  「exact-path HTTP upgrade route；重复 path 抛错（一个 socket 只能有一个协议 owner）」；
  handler 拥有协商与 socket 使用；`requestRejection(request)` 可把 Connection 的
  Host/Origin 校验和浏览器认证应用到 upgrade 请求头。来源：
  `kb/site/reference/subsystems/web-server.md`（`ctx.webServer` 小节）
- `WebUpgradeRoute` 的完整字段形状（除 path/handler 语义描述外）KB 未给出
  （见「查无记载」节）。
- **注意**：KB 未记载官方 HMR 浏览器事件流用的是 WebSocket upgrade 还是 SSE——
  web-server.md 只说 route handler 可保持响应打开「e.g. SSE」，HMR 事件流确由插件路由
  承载。DESIGN「registerUpgrade，官方 HMR 同款」的说法中「同款」部分无 KB 依据，
  但 registerUpgrade 本身可用。

---

## 四、P6 内存模块：dsh-fs 沙箱规则与工作区路径

### 4.1 `ctx.fs` 提供方原语与权限闸门

- `ctx.fs`（`FileSystem`，abstract seam）原语：`resolve`（相对路径按 `opts.cwd` 解析成
  稳定 `FsTarget`）、`processPath` / `processPathFromHostPath`、`contains(parent, child)`
  （规范包含判定——**路径逃逸检测用它，不解析 target key**）、`stat` / `lstat`、
  `readText` / `streamText` / `readBytes(maxBytes)` / `readByteRange`、`listDir`、
  `writeText(target, content, expected?, signal?, sandboxPolicy?)`、`editText(...)`。
  来源：`kb/site/reference/subsystems/filesystem.md`
- 写入守卫 `FsWriteIntent`：`createIfAbsent`（目标已存在 → `FS_NOT_OBSERVED`）/
  `replaceIfVersion`（版本不符 → `FS_STALE_VERSION`）；省略 = 无条件覆盖。
  编辑守卫先验版本再匹配。mem_persist 落正式路径可用这两个守卫做存在性断言。
  来源：`kb/site/reference/subsystems/filesystem.md`
- 策略层：`dsh-fs-observation-policy` 经 `fs/write-intent` / `fs/edit-intent`（单槽决策
  waterfall，先到先得）+ `fs/observed`（记录 emit）实现「未观测不能改」闸门；
  所有者 = `exec.agent.session`（WeakMap 键）。**agentos 的 mem_* 工具若走 `ctx.fs`+
  标准工具执行器（`dsh-tool-fs` 同路），自动获得观测守卫与 waterfall 门控**；若自走
  `node:fs` 则绕过全部闸门（零依赖插件的本地方案需自行决定是否接受这一点）。
  来源：`kb/site/reference/subsystems/filesystem.md`
- 错误码体系：`FS_NOT_OBSERVED` / `FS_STALE_VERSION` / `FS_NOT_FOUND` / `FS_TOO_LARGE` 等。
  文件 IO 无超时（「文件 IO 不设超时」节）——与 DESIGN E12 的文件占用重试队列设计相容。
  来源：`kb/site/reference/subsystems/filesystem.md`

### 4.2 进程沙箱（bash/console 侧）

- `SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'`（只管控文件效果；
  网络与进程可见性不在词汇内）；`workspace-write` 允许写工作区根 + 后端承诺的临时区。
  来源：`kb/site/reference/subsystems/sandbox.md`
- 逐调用策略 `SandboxExecutionPolicy = { mode, workspaceRoot, sessionId? }`：
  **`workspaceRoot` 从调用会话的不可变 cwd 派生**；Windows ACL runner 在 Windows 上是
  `partial` 强制（硬链接/读取不受限/AppContainer ACL 边界）——console 托管的子进程
  防逃逸在 Windows 上不能只依赖沙箱声明，与 DESIGN 依赖 windows-guard 共治的判断一致。
  来源：`kb/site/reference/subsystems/sandbox.md`

### 4.3 工作区路径解析

- 工作区身份：`WorkspaceId` 是生成 uuid；**路径唯一性 = `fs.realpath` 规范化后的字符串
  相等**（尾斜杠、`..`、符号链接全解析），存储与 attach 检查都用同一套规范。
  来源：`kb/site/reference/subsystems/workspace.md`
- 会话 cwd 在创建时定死进不可变 `SessionHeader`，新会话 cwd 由 API 网关从所选工作区
  `path` 解析；成员资格 = 账本有 id 且 header 规范 cwd 等于工作区 path。
  来源：`kb/site/reference/subsystems/workspace.md`
- 插件侧取当前会话工作区：`exec?.agent?.session?.header?.cwd`（本地惯例，兜底
  `process.cwd()`）——`.agent-mem/` 根即 `<该 cwd>/.agent-mem/`。要查工作区登记实体用
  `ctx.workspaceRegistry.resolveByPath(path)` / `list()`。来源：
  `WORKSPACE\plugins\README.md`、`kb/site/reference/subsystems/workspace.md`
- 归档即释放的实现点见 §2.4（`workspace/session-stop`）。

---

## 五、配置系统（0.2.0）：Config schema / `.volatile()` / SettingsForms

### 5.1 插件 Config schema 声明

- 导出 `Config` **类型** + 同名 **Schemastery schema**（`Schema.object({...})`）；
  加载时校验并填默认值；改 config 触发插件热替换（HMR 卸旧装新）。不要导出普通对象
  当 schema（不满足 Standard Schema 接口）。来源：`kb/site/develop/basic/config.md`
- 「凡不同部署可能取不同值的参数必须定义为配置字段」是 Harness 成文设计原则——
  agentos 的 sem/队列/重试参数应全部走 Config。来源：`kb/site/develop/basic/config.md`

### 5.2 `.volatile()` 用法与限制

- 用法：`Schema.string().default('Hello').volatile()`；运行时该字段是 `Volatile<T>` 引用，
  **用 `.get()` 读**；变化经 `internal/config` 钩子校验后提交到运行引用，只发一次
  `loader/volatile-update`（参数为变化键路径数组），**插件不重挂载**（`internal/update`
  不触发）。无效候选仅记日志，运行引用保持原值。来源：
  `kb/site/develop/cordis-tutorial/05-config.md`、`kb/site/reference/cookbook/adding-a-settings-card.md`
- **限制（KB 原文）**：「在固定对象路径上声明 volatile 字段，或将整个对象、数组标记为
  volatile。数组、字典、union 或 intersect 分支、lazy、transform 或另一个 volatile 值
  内部的独立引用会被拒绝」——即 **volatile 只能标固定路径字段或整个对象/数组，不能标
  数组元素内部字段**。DESIGN §12 的判断（upstream 池表热更需整表 `.volatile()`）与
  KB 完全一致。来源：`kb/site/develop/cordis-tutorial/05-config.md`
- 值语义：对象/数组 `.get()` 返回脱离输入、递归冻结的快照；函数/类实例/循环引用被拒。
  Loader 比较原始配置时忽略 volatile 字段（仅 volatile 变化不走普通更新流程）。
  来源：`kb/site/develop/cordis-tutorial/05-config.md`

### 5.3 SettingsForms（0.2.0 设置子系统）对插件的影响

- `ctx.settings` 现为 `SettingsForms`：`configure({ auto? })`（注册本实例页面策略，
  `auto` 默认 true）、`describe(options?)`、`update(ns, patch, expectedRevision?)`、
  `replace(ns, section, expectedRevision?)`、`mutate(ns, ops, expectedRevision?)`、
  `prepareDocument()`。表单命名空间 = profile 条目本地 id；**只有 volatile 字段进表单**
  （「普通字段被排除」）；每次写入校验完整 Config 并拒绝过期修订号（乐观并发）。
  来源：`kb/site/reference/subsystems/settings.md`
- `role('secret')` 阻止值进入表单响应；秘密脱敏 + `settings/document-updated`(emit)
  通知刷新。旧 `ctx.settings.register()` / 客户端 `settingsScope` 已不存在（与
  `WORKSPACE\AGENTS.md` 的 0.2.0 重写记录一致）。来源：同上 + `WORKSPACE\AGENTS.md`
- **对 agentos 的含义**：Config 里凡要 GUI 热调的字段（sem 初值、队列参数、路由表）
  声明为 `.volatile()` 即自动获得设置页表单 + 热更，无需自建表单；不想要自动页面时
  `ctx.settings.configure({ auto: false })`。来源：
  `kb/site/reference/subsystems/settings.md`
- 表单即时编辑的端到端流程见 `kb/site/reference/cookbook/adding-a-settings-card.md`
  （声明 volatile 字段 → 唯一条目 id → 验证编辑）。

---

## 六、TS 形态：工具链 / 结构 / peerDependencies

- **官方工具链 = tsc(Project Reference) + tsdown 两段式**：Host 阶段 `tsc -b
  tsconfig.host.json` → `tsdown --env.DSH_BUILD_FACE host`，Client 阶段同理；tsdown 只
  打包前置 tsc 发射到 `lib/types` 的 JS。tsdown 加载 `tsdown.config.ts` 依赖 Node 的
  TypeScript 类型剥离（`--experimental-strip-types` 一族）。来源：
  `kb/site/reference/api-gateway.md`、`kb/extra/development.zh.md`
- **仓库外插件的官方建议**：提供自包含 `prepare` 脚本，「专用的 tsdown 配置可以直接
  转译 `src/`，不用项目引用，也不做类型检查」——即**tsdown 是官方点名的第三方插件
  转译器**。来源：`kb/site/develop/basic/publish.md`
- 官方仓内包结构惯例：`src/index.ts`（服务默认导出或插件 name/inject/apply/Config）、
  `tsconfig.json` extends `tsconfig.base.json`（rootDir src、outDir lib/types）、
  `lib/index.js` + `lib/types/index.d.ts` 双出口；源码相对导入用显式 `.ts` 后缀
  （编译重写为 `.js`）。来源：`kb/site/reference/cookbook/adding-a-package.md`
- package.json 不变式（官方 workspace 门禁强制，第三方可仿）：`type: 'module'`、
  `main: 'lib/index.js'`、exports 双出口、**`@deepseek-ai/cordis` 同时出现在
  peerDependencies 与 devDependencies（同范围）**、每个 dsh peer 在 devDependencies
  镜像、`@deepseek-ai/schemastery` 放 `dependencies`（运行时校验器）。
  来源：`kb/site/reference/cookbook/adding-a-package.md`
- 安装语义：`dsh plugin add` 走 pnpm；「需要与宿主共享实例的 dsh 包同时声明在
  peerDependencies 与 devDependencies 中」——运行时 peer 用安装里已有的副本，
  devDependency 副本供类型检查与独立测试。来源：`kb/site/develop/basic/publish.md`
- 本地工程规范（与 KB 兼容、更严格的落地版）：**lib 零 `@deepseek-ai/*` 运行时 import**
  （插件以 `link:` 装入 profile，Node ESM 按 realpath 解析，外部依赖解析不到）；
  peer 基线 `"@deepseek-ai/cordis": "^4.0.1"`（cordis 4.0.4 满足）；目录名 = npm 包名 =
  插件 id = `dsh-plugin-<kebab>`；bundle patch 的 id/name 都等于包名；客户端半边用
  免构建 `lib/client.js`（ModuleLoader 格式）。来源：`WORKSPACE\plugins\README.md`
- 客户端产物格式：官方 = lazy-CJS factory（`factory(require)` 登记包名）；预设
  `clientBundle` 在仓库内 `packages/client/tsdown.client.ts`，**仓库外要自行复刻**；
  本地插件的免构建手写 `window.__ModuleLoader__.load(...)` 是等价落地。
  来源：`kb/site/reference/cookbook/adding-a-settings-card.md` + `WORKSPACE\plugins\README.md`
- git 安装（`github:you/pkg`）拉源码不跑 build，必须 `prepare` 脚本 + pnpm≥10 的
  `allowBuilds` 授权；或发 npm / tarball 免授权。来源：`kb/site/develop/basic/publish.md`

---

## 七、KB 查无记载（已搜索、未命中）

| 主题 | 搜索过的关键词 | 结论与影响 |
|---|---|---|
| dsh retry 对 `Retry-After` 头的尊重逻辑（≤maxDelayMs 按其等待 / 超限放弃） | `Retry-After`、`retryAfterMs`、`providerRetryAfterMs`、`retryPolicy`（kb/site + kb/extra） | KB 只记载 `providerRetryAfterMs` 是事实载荷「不是重试决策」；具体等待/放弃策略无文字。DESIGN spike ③ 结论仍需 M4 实测；网关侧调大 `maxDelayMs` 的配套条件不受影响 |
| `RetryPolicyConfig` 输入接口的逐字段清单（配置面上怎么写） | `RetryPolicyConfig`、`maxRetries`、`initialDelayMs`（config-catalog 只给引用与解析后联合） | 配置输入字段名以解析后联合反推（normal: `mode/maxRetries/retryableCodes/initialDelayMs/maxDelayMs/jitterRatio`），写配置前建议以 `dsh --dump-config` 或源码复核 |
| `WebUpgradeRoute` 的完整 TS 形状 | `WebUpgradeRoute`（仅 web-server.md 一处 JSDoc） | 语义清楚（exact path + 协商与 socket 所有权 + 重复抛错），字段级形状需读源码或试错 |
| 官方 HMR 浏览器事件流的传输形态（WS upgrade 还是 SSE） | `HMR`、`EventSource`、`text/event-stream`、`WebSocket`、`upgrade`（web-server/client-modules/boot） | KB 只说「HMR 事件流由插件路由承载」「handler 可保持响应打开 e.g. SSE」。DESIGN「registerUpgrade = 官方 HMR 同款」的「同款」无依据；registerUpgrade 本身可用（P5 用 WS 或 SSE 均为合法插件路由形态） |
| provider `baseURL` 热更的边界条件（会话进行中翻 baseURL 的官方保证） | providers.md 通读、`热`、`下一次请求` | KB 明确「下一次请求生效，无需重启」，但未描述「会话进行中」的逐请求快照细节；M5 实测仍值得做 |
| `dsh-notify` 注入段落的 order 取值先例 | （本地源码 `dsh-notify/lib/index.js` 直接核对，非 KB） | KB 不收录单个本地插件实现；order 语义（升序拼接）有记载，具体数值自定 |

---

## 八、对 DESIGN.md 各阶段的落地建议

**P3（DSH 接入）**
- baseURL 切网关用 `providers.<路由>.baseURL + api: 'openai-completions'` 写 profile
  patch；热更语义有文档背书（M5 预期通过），影子模式（E15）期间可先对副本路由验证。
- 准入层对齐：注意 dsh 侧实际有两层重试——provider `retryPolicy`（normal 默认 5 次）
  与 `agent/request-error` waterfall 恢复；把 `dshMaxRetries` 调 1 的落地字段是
  `retryPolicy.maxRetries`，同时留意 `agent/request-error` 上是否有别的插件接管 retry。
- `retryPolicy.maxDelayMs` 必须同步调大到 ≥ 网关最大冷却窗口（KB 证实该字段必填于
  解析联合，默认策略的 10s 上限即 spike ③ 的约束）。
- AGENTS 纪律段：`ctx.systemPrompt.section()`（`inject: ['systemPrompt']`）是官方通道，
  官方功能映射表直接点名「AGENTS.md → section 提供方」；context-trim 门控经
  `system-prompt/assemble` waterfall 或 scope 实现。
- 哨兵（C7）可监听 `agent-loop/config-start-failed`、`plugin-manager/changed`、
  `hmr/reload` 等宿主事件辅助核对实例数与组合状态。

**P4（异步控制台托管）**
- console_* 工具走 `ctx.tools.register`（原始 definition 形状保持零依赖）；长任务
  评估直接用 `ctx.jobs.start({ owner: exec.agent, ... })`——官方后台任务运行时自带
  取消/通知/owner cleanup，可替代自建台账的一部分（C8 仍需保留进程级收割）。
- 完成回投：`ctx.agents.get(sessionId)?.steer(createUserMessage({ content,
  source: { kind: 'plugin:dsh-plugin-agentos' } }))`；source kind 必须用 v4 的
  `'plugin:<包名>'` 形式并在 `MessageSourceMap` 声明。归档竞态：投递前 `get()` 已是
  undefined 即降级落盘，与 DESIGN 一致。
- 归档互锁（F12）：在 `workspace/session-activity` waterfall 前置 `{ kind: '<自定义族>',
  items: [...] }` 实现最大阻塞窗；`workspace/session-stop` 里做阻塞窗超时 kill。

**P5（任务管理器面板）**
- 数据面：`sessionQuery.listSessions()`（newest-first，含 live/persisted 标志）+
  `ctx.agents.list()/roots()` 取 `agent.status`——两表按 sessionId join；
  谱系/标题用 `traceSession` / `readTitle`。
- 路由面：`webServer.register({ kind: 'exact', path: '/agentos/...' , handler })`，
  插件自行 Bearer 鉴权（不在 web 认证墙内）；推送通道 WS（`registerUpgrade`）与 SSE
  （普通 prefix 路由持流）都是合法形态，KB 无官方先例约束，选实现简单的。
- UI 面：右侧栏挂 `sidebar.right.pane.tab`（list/keyed slot）或会话头挂
  `conversation.session.header.actions`；免构建 client.js + `ctx.slots.inject` 是本地
  成熟惯例；slot 组件拿不到 `ctx`，数据经 `inject` factory 闭包投影。

**P6（内存模块）**
- `.agent-mem/` 根 = `exec.agent.session.header.cwd` 下的固定目录；路径合法性判定
  优先复用 `ctx.fs.resolve` + `contains(workspaceRoot, target)`（规范包含，免手写
  realpath 逃逸检查）。
- mem_* 工具二选一：走 `ctx.fs` 原语（自动获得观测守卫/fs/* waterfall/Windows ACL
  沙箱参数），或零依赖直走 `node:fs`（更快但绕过全部闸门，需自检路径白名单）。
  建议：写路径走 `ctx.fs.writeText` + `createIfAbsent`/`replaceIfVersion` 守卫，
  读大文件用 `readBytes(maxBytes)` 防 OOM。
- 生命周期 GC 挂 `workspace/session-stop`（parallel，可 await 清扫）；孤儿回收对照
  `ctx.agents.list()` + `sessionQuery.listSessions({persisted:true})`。
- 注意 Windows 沙箱是 `partial` 强制，文件占用重试队列（E12）保持设计不变。

**P7（兼容性验收）**
- 工具重名检测有硬事实支撑：注册表平铺、同层重名直接抛错——doctor 可用
  `ctx.tools.get(name)` 探测占用，或 try/catch 注册探测。
- 兼容闸门：peer 不满足时 `dsh plugin add` 整体拒绝、启动时跳过 bundle（stderr
  `skipping profile bundle`）——验收脚本照 `WORKSPACE\AGENTS.md` 第 6 条执行。
- context-trim 门控测试：验证本插件三类注入物（skill/tool/系统提示段）都能被其
  影子通道取消——系统提示段确认经 `system-prompt/assemble` waterfall 可作用域跳过。

**P8（事件总线 / 预算管理）**
- usage 数据源有比 SseTap 更正统的插件侧通道：流内 `usage` chunk（`{ type: 'usage',
  usage: TokenUsage }`，在 finish 之前发出）+ `session/event` 的 assistant settlement；
  `TokenUsage` 已拆分 input/output/cacheRead/cacheWrite（缓存命中单独报告）——预算
  管理与 usage 对账可直接消费，无需解析网关字节流（网关侧 SseTap 仍保留用于对账
  交叉验证）。
- 全局挂钩点：`llm/stream` waterfall（包住每次流式调用，可旁路观察不短路）+
  `token-meter`（`ctx.tokenMeter`，含按路由定价与 usage 锚点）——预算管理优先挂在
  这两个官方 seam 上，自建总线只收拢 console notify / mem 回收等插件内部事件。
- `agent/request-error` waterfall 是「超预算暂停准入」的合法拦截位（返回 retry 延后
  或放行终态），配合 `ctx.tools.guard()` 做工具侧节流。

---

## 附：本文事实来源文件总表

- `kb/site/guide/providers.md` — provider 配置/baseURL/api 协议/热更/探测/compat
- `kb/site/reference/config-catalog.md` — `PiAiProviderProfile`/`retryPolicy`/超时字段（generated）
- `kb/site/reference/subsystems/llm-streaming.md` — `ResolvedRetryPolicy`/`LlmFailure`/`usage` chunk/`llm/stream`
- `kb/site/reference/subsystems/core.md` — Agent 句柄/`ctx.agents`/`agent/*` 事件全签名
- `kb/site/reference/subsystems/session.md` — Session API/`session/*`/`api-session/*` 事件
- `kb/site/reference/subsystems/tools.md` — `ToolDefinition`/执行流水线/`tools/*` 事件/`ctx.tools`
- `kb/site/reference/cookbook/adding-a-tool.md` — defineTool 约定/jobs/`agent.inject`
- `kb/site/reference/cookbook/extension-cookbook.md` — 功能→机制映射/权限门禁示例/UI 插件形态
- `kb/site/reference/subsystems/web-server.md` — `WebRoute`/`ctx.webServer`/`registerUpgrade`
- `kb/site/reference/subsystems/slots.md` — slot 声明/生命周期/完整 slot 树
- `kb/site/reference/subsystems/session-query.md` — `SessionRecord`/`listSessions`/查询面
- `kb/site/reference/subsystems/filesystem.md` — `ctx.fs` 原语/写守卫/fs 策略事件
- `kb/site/reference/subsystems/sandbox.md` — `SandboxMode`/逐调用策略/Windows partial
- `kb/site/reference/subsystems/workspace.md` — 工作区实体/realpath 规范/归档事件
- `kb/site/reference/subsystems/system-prompt.md` — `PromptSection`/`ctx.systemPrompt`
- `kb/site/reference/subsystems/settings.md` — `SettingsForms` 全签名
- `kb/site/develop/basic/config.md`、`kb/site/develop/cordis-tutorial/05-config.md`、
  `kb/site/reference/cookbook/adding-a-settings-card.md` — Config schema/`.volatile()`/表单
- `kb/site/develop/basic/publish.md`、`kb/site/reference/cookbook/adding-a-package.md`、
  `kb/site/reference/api-gateway.md`、`kb/extra/development.zh.md` — TS 工具链/包规范
- `kb/extra/subsystems/boot.zh.md` — `ctx.hmr`/`plugin-manager` 事件
- `WORKSPACE\plugins\README.md`、`WORKSPACE\AGENTS.md`、`dsh-notify/lib/index.js` — 本地工程规范与 0.2.0 实测

## 增补（2026-10-15，独立知识库复核——子智能体 B 报告落账）

复核结论：本笔记既有条目无实质性事实错误；以下三点为**补充/更新**：

1. **providers 空 dict = dormant settings-driven posture**：config-catalog
   （PiAiProviderProfile 注释）记载 providers 为空时 provider 处于休眠态，
   settings 段可在运行时供给路由——排障「provider 没生效」时除 patch 层外
   还要查这条通道。
2. **bundles 挂载事实（已修复）**：本笔记成文时假设 agentos 已挂载；复核发现
   desktop profile 的 `dsh.profile.bundles`（8 项）此前**不含**
   `dsh-plugin-agentos`（`dependencies` 有、node_modules 已装 ≠ 宿主加载——
   bundle patch 仅对列入 bundles 的包应用，publish.md:125-127），context-trim
   同缺。2026-10-15 已把两者补入 bundles（v0.7.1 批次）。旁证：桌面端
   crash log（2026-10-11）`client-modules: dsh-plugin-agentos-ts declares
   dsh.client but exports no "./client" bundle` 证明更名前曾以旧名挂载过、
   更名后未回挂。
3. **免构建 client.js 的官方入口硬约束**：`window.__ModuleLoader__.load` 格式
   （本库统一惯例，`plugins/README.md` §137-147）要被官方 client-modules 机制
   加载，package.json **必须**同时有 `dsh.client.platform: "web"` 声明 +
   `exports["./client"]` 指向产物（`reference/subsystems/client-modules.md`）；
   官方服务路径 `/plugins/<pkg>/client.js` 只认 exports 指向的文件。缺任一项
   = `lib/client.js` 是死代码（v0.7.0 及更早的 agentos 即此状态；v0.7.1 补齐，
   同批 `files` 白名单补 `lib/`——`file:` 打包挂载此前根本不带这个文件）。
   附：全局名 `__ModuleLoader__` 在 KB 零命中，属「本地规范 + 官方等价机制」
   三级佐证的推断收敛，正式文档化以待官方 cookbook 补充。
