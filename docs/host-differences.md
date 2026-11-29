# 宿主差异备忘（实测记录）

> 2026-10-11 实测、0.2.1 修正批沉淀；v0.20.3 门面批自 README 迁入（内容未改，仅搬家）。
> 这些是「设计内行为 / 宿主事实」，动手改代码前先核对不是把它们当 bug 修。

## cordis 4 的 ctx 是代理：未 inject 的属性访问直接抛

**任何未进 `inject` 的属性访问——包括 `ctx.webServer !== undefined` 这类存在性探测——
都直接抛 `cannot get property "webServer" without inject`**（0.2.0 在 Desktop
0.2.0-rc.2 实炸的根因之一，crash log `dist/index.js:71`）。可选依赖的唯一官方姿势
（知识库 `develop/framework/service.md` + `cordis-tutorial/03-services.md`）：
不进 inject，使用点 `ctx.get('webServer')`，无提供方时得 undefined。

## 声明 `dsh.client` 就必须导出 `exports["./client"]`

（知识库 `reference/subsystems/client-modules.md`）否则拖垮必需插件 client-modules、
整个宿主启动失败回落无插件模式（0.2.0 实炸根因之二）。本插件客户端半边由
`exports["./client"]` 指向 `lib/client.js`，并与 `dsh.client` 声明同时提供。

## Desktop 宿主提供 webServer 服务

crash log 佐证：同 boot 内硬 `inject=['webServer','tools','systemPrompt']` 的 JS 版
dsh-plugin-agentos 激活成功、未进 waiting 列表；知识库 web-server.md「Electron 不使用
本服务器」说的是 UI 装载方式，不是服务不存在。

## 上游端点与凭据示例

- 不同供应商的 OpenAI 兼容端点可能要求不同的 rewrite 路径；请以供应商当前文档为准，
  不要把某个账号的编码计划端点当作通用默认值。随包 `cordis.patch.yml` 仅保留
  `example.invalid` 占位与 mock 示例，真实端点写 profile 层覆盖。
- key 两种给法（0.4.2 起）：`apiKeyEnv: <环境变量名>`（凭据纪律首选）或 `apiKey` 内联
  明文（仅本地测试，⚠️ 随配置落盘）；两者皆缺该 upstream 按 §14.2 拒绝启用、调度端点
  503 响亮失败。真实 standalone 配置应使用 `agentos.config.<名称>.json`，已被
  `.gitignore` 覆盖。
- 并发是 per-upstream 信号量；单账号只开一个 upstream alias，多 alias 会合计超限。
  `agentos.config.json` 的 `deepseek-main` 是 agentos-sim **mock 驱动**配置，别名沿用。

## 与其它 AgentOS 实例不可同 profile 同时当 primary 挂载

两个独立实例默认同端口 8391 且互认对方为 foreign（PLUGIN_ID 相同则不互认——单例探活按
PLUGIN_ID 识别自身），后启动者按 §5.9 拒绝接管、降级 503。要多实例并存请改 `port`。

## Desktop 挂载形态与 pnpm 副本行为

- 宿主实际加载的 desktop profile 是 `~\.dsh\profiles\desktop`，插件可用绝对或相对
  `file:` 依赖 + bundles 挂载；仓库内不记录作者本机路径。
- **pnpm 对 `file:` 依赖不会自动刷新副本**：源码 rebuild 后需
  `Remove-Item -Recurse -Force node_modules\dsh-plugin-agentos` 再 `pnpm install`。

## 已知张力（记录在案）

- ~~`proxy.forwardWithRetry` 对 429 也做 slot 内重试~~（0.2.2 已修复：429 立即返回
  协调器走吸收/透传，与 `retry.ts`「429 一律 terminal」及 §5.13 对齐，smoke C3 口径
  同步改回；此条销案留档）。
- `forwardOnce` 的 signal 只标记 clientGone 不中断上游（§6 原子性），watchdog 由协调器
  Promise.race 判 504 WATCHDOG。
