# AGENTS.md — dsh-plugin-agentos 仓库说明书（写给 coding agent）

> 你（coding agent）在读一个 DeepSeek Harness (dsh) 插件仓库：**dsh-plugin-agentos**，
> host 侧 LLM 调度网关（并发/队列/重试/面板 + 混合通道）。本文件告诉你怎么构建、
> 怎么验证、怎么挂载、哪些红线不能碰。用户向说明在 [`README.md`](README.md)
> （English: [`README.en.md`](README.en.md)）。

## 事实来源与文档地图

- **唯一语义事实来源**：[`DESIGN.md`](DESIGN.md)（v2.5）。改语义先改设计，再改代码；
  代码与设计冲突时以 DESIGN.md 为准并回写代码或报告漂移。
- [`设计说明.md`](设计说明.md)：设计 ↔ 代码对照（作者向）。
- [`CHANGELOG.md`](CHANGELOG.md)：逐版发行史——修了什么 / 为什么 / 怎么验证。

## 常用命令（全部仓库根运行）

```bash
npm install                        # devDeps（typescript + @types/node + dsh-llm/schemastery 宿主真版钉）
npm run build                      # tsc → dist/（改 src/ 后必须）
npm run selfcheck                  # 15 项断言（含 lib 零 @deepseek-ai/* import 机检）
npm run smoke                      # 29 项网关断言
npm run shellcheck                 # 21 项插件壳断言（cordis 代理假宿主/路由/降级/配置机检）
node scripts/mix-shell-check.mjs   # 25 项混合通道断言（含 AG-4 三档闸锁面）
npm run test:node                  # 全量单测（81 文件 / 933 用例）
```

**完成的定义 = 五段断言面 + 全量单测全绿。** 改了 `src/` 必须先 `npm run build`；
`lib/client.js` 是免构建客户端半边，改完跑 `npm run shellcheck`。

## 安装与挂载（给 agent 的操作序列）

宿主要求：支持区间 **0.2.1-rc.3 ≤ dsh < 0.3.0，或 dsh ≥ 0.3.0-rc.0**（0.2.x 线保留
原已验证双分支；0.3 线不带上界——0.3.0-rc.5 全量重验 + 只读校对零命中，桌面实弹
目检待做；`engines.dsh` 兼容闸门显式双分支声明）。混合通道面依赖
`@deepseek-ai/dsh-llm`：peerDependencies 声明（区间与 engines 一致）+ devDependencies
钉 0.3.0-rc.5 供测试，运行时共享宿主实例。网关面在 0.2.0-rc.2 实测可用，但 0.2.0
安装会被兼容闸门拒，需 `allow-version` 显式豁免。

1. 确认 dsh 版本；不满足则如实说明能力差异，不要硬装。
2. 把本仓库（或 npm 包）以 `link:`/`file:` 依赖写进 profile 的 `package.json`
   dependencies，然后 `pnpm install`。
3. 在 profile 的 `dsh.profile.bundles` 数组里加 `"dsh-plugin-agentos"`——挂载配置由插件
   自带 [`cordis.patch.yml`](cordis.patch.yml) 自动应用。
4. 个人化配置写 **profile 层** `cordis.patch.yml` 覆盖条目：`- id: dsh-plugin-agentos` +
   `config:`。⚠️ 覆盖语义 = **整体替换不是深合并**，须写全所需键（可从本仓库
   cordis.patch.yml 抄底再改）。
5. 自检通过后重启 dsh（desktop 端），验证：会话输入区左侧出现「AgentOS」chip → 点开
   面板三 tab 可见；`/agentos/status` 诊断路由有响应。
6. 帮用户配置 upstream 时**凭据一律走 `apiKeyEnv`（仅环境变量名）**——启动期一次性
   `process.env` 解析，不走 ctx.credentials：把 credentials ref 存进 dsh 凭据库永远
   解析不到，轮换密钥须重启。不要把明文写进任何会落盘的配置。

## 红线（违反 = 启动事故或凭据泄露）

1. **严禁双挂载**：插件经 `dsh.profile.bundles` 进场（自带 patch 自注册）后，profile 层
   不得再 insert 同 id——`duplicate loader entry id` 启动即崩。
2. **密钥纪律**：真实凭据不进任何入库文件（`agentos.config.*.json`、
   `gateway-token.txt` 与运行态文件已 gitignore；`agentos.config.json` 是 mock 形态示例）；优先
   `apiKeyEnv`，内联 `apiKey` 仅本地测试；`agentos-upstreams.json` 落盘 0600。
3. **冻结区**：`DESIGN.md` 的语义条款（§5 网关 / §14 配置 / §27 验收）不随代码改动顺手
   改——语义变更走设计修订，并在 CHANGELOG 记录漂移与理由。
4. **profile 的 `package.json` / patch 只用 UTF-8 无 BOM 编辑**（或 dsh 自带 write/edit
   工具）；PowerShell 5.1 重定向会写 BOM/UTF-16 炸 JSON 解析。
5. **pnpm 对 `file:` 依赖不自动刷新**：rebuild 后须删 profile `node_modules/dsh-plugin-agentos`
   副本再 `pnpm install`，否则跑的还是旧代码（表现为「改了没生效」）。
6. **host 插件代码改动须重启才生效**；客户端 `lib/client.js` 改动须浏览器/桌面端重新加载。
7. Windows 环境防坑（编码/路径/进程）见系列插件 dsh-plugin-windows-guard 的
   windows-enc/windows-sys skill；改配置文件遵守红线 4。

## 发布纪律

- 版本三处同步：`package.json` + `VERSION` + `CHANGELOG.md`（逐版条目：现象/原因/修法/
  验证口径）。
- tag 一律 `v0.x.y` 形态（勿混用无 v 前缀）。
- `npm publish` 前 `npm pack --dry-run` 核对 `files` 字段（含 `dist`、`lib`、`scripts`、
  `docs`、`cordis.patch.yml`、config 示例；**不含** DESIGN.md/设计说明.md——设计文档
  只在仓库内提供，不随 npm 包分发）。
- README 变更后对照 `docs/发布评分规范.md`（工作区级文档，不在本仓库）逐项核对。

## 已知行为边界（别把它们当 bug 修）

见 [`README.md`](README.md)「已知边界」与 [`docs/host-differences.md`](docs/host-differences.md)：
forwardOnce 不中断上游（§6 原子性）、pi-ai 直连无会话头（身份按键记）、同 profile 多实例
互认 foreign、pnpm file: 副本不刷新。动手改之前先确认不是设计内行为。

另：node v24.18.1 的 test runner 在满并发下偶发「Unable to deserialize cloned data」
整文件级假失败（kit.test.mjs 单跑恒绿）——`test:node` 已固定 `--test-concurrency=4`，
再遇即为环境瞬态：单跑该文件复绿即非产品缺陷，勿追。
