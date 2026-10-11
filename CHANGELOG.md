# Changelog

## 0.3.0（正名：接管 `dsh-plugin-agentos` 名号，吸收 legacy 语义文档）

用户拍板「旧版删掉、只留 TS 版、名字正常叫」后的正名批次：

- **包名与插件 id**：`dsh-plugin-agentos-ts` → `dsh-plugin-agentos`（package.json `name`、
  cordis.patch.yml `id`/`name`、`PLUGIN_ID`、selfcheck/smoke 断言口径同步）。
  ⚠️ identityOf 的 messages 前缀与单例探活识别面随之变化——与其他实现不再互认 foreign
  属预期（legacy 已删，无共存方）。
- **语义文档吸收自 legacy 仓（删除前迁出）**：`DESIGN.md`（v2.3，唯一语义事实来源）与
  `设计说明.md` 落仓库根；`docs/` 新增 `kb-integration-notes.md`（dsh 宿主 API 事实）、
  `p2b-notes.md`（机制拍板）、`telemetry-notes.md`（遥测契约）、`p2-spec.md`、
  `CHANGELOG-legacy.md`（legacy 发行史存档）；`LICENSE`（MIT）随迁。
- **文档全面改指仓库内路径**：README/INTEGRATION/types.ts 原先指向
  `../dsh-plugin-agentos/DESIGN.md` 的引用改为仓库内相对路径。
- 目录同步改名 `plugins/dsh-plugin-agentos-ts` → `plugins/dsh-plugin-agentos`；
  desktop profile 依赖与 bundles 条目同步更新。

## 0.2.2（整体校对：身份档/429 纪律/自健康接线/资源与配置修正）

卸载旧版 JS 插件、TS 版独占 Desktop 挂载后的首轮整体校对（逐文件），8 项修复：

- **身份档失真（§5.3）**：调度协调器把 upstream alias 当 `identityOf` 的 messages
  前缀传入——同 upstream 全部匿名请求塌缩为同一身份，per-identity DRR 公平与回声
  提级全部失真。改为从请求体解析 `JSON.stringify(messages).slice(0,512)`（JS 版同语义）。
- **429 重试纪律（§5.13）**：`forwardWithRetry` 的返回条件写成 `status!==429 && !retryable`，
  429 反而落进 slot 内退避重试（最长 30s×次数，恰与吸收循环相抵）。改为 429 立即
  返回协调器；smoke C3 口径同步修正（README「已知张力」第一条就此销案）。
- **SelfHealth 双重驱动**：内部 1s 定时器（autoStart 默认开）+ 网关 250ms 外部 tick
  同时采样，lag=实际间隔−1000ms 恒为负，自健康数据全成噪声。改为 autoStart:false
  + intervalMs 对齐外部拍频；dispose 补 `health.dispose()`。
- **常量漂移**：routes.ts 的 `PLUGIN_ID` 停留在旧插件名 `dsh-plugin-agentos`（探活
  契约 §5.9 的识别面！）、ADMIN_PATHS 列的是 JS 版路径。修正为 TS 实际值
  （'/ts' 后缀 + /scheduler/stats、/drain），gateway.ts 改从 routes.ts 导入
  HEALTH_PATH/PLUGIN_ID/SCHEDULED_PATH（单一事实来源，消除双份副本）。
- **悬挂计时器**：准入兜底（默认 120s）与 watchdog 兜底（默认 600s）的 race 计时器
  不 unref——每个正常完成的请求都留一个悬挂引用，高流量堆积、standalone CLI 退出
  被拖最长 deadlineMs。改用 unref 形态（活着照常触发，不阻退出）。
- **/drain 401 误用契约码**：鉴权失败原先打 `x-agentos-error: PRIMITIVE_BROKEN`
  （污染 doctor 错误分类），改 plain 401 JSON。
- **CLI DS_KEY 双语义防御**：DS_KEY 同时是 config-JSON 注入通道与默认 apiKeyEnv 名；
  装的是裸 API key 时 JSON.parse 即崩。改降级空配置 + stderr 警告。
- **挂载配置**：cordis.patch.yml 的 upstream 从 agentos-sim mock（127.0.0.1:9001 +
  DS_KEY）改为真机端点（https://api.deepseek.com + DEEPSEEK_API_KEY）；env 缺失按
  §14.2 响亮拒绝（503）。跑 sim 时临时改回，勿留 mock 地址上真机。
- 429 协调器 Retry-After 优先取 proxy 层已解析值（支持 HTTP-date 形态）。

## 0.2.1（修复 Desktop 启动即崩）

- 修复 dsh Desktop 0.2.0-rc.2 上挂载即整机崩溃（回落无插件模式、知识库等全部失效）的两个根因：
  1. `ctx.webServer` 属性访问在 cordis 4 代理上抛 `cannot get property "webServer"
     without inject`（连存在性探测都不允许）——改用知识库官方可选依赖姿势
     `ctx.get('webServer')`（无提供方得 undefined），插件激活不再炸宿主；
  2. `package.json` 声明 `dsh.client` 却无 `exports["./client"]` bundle，拖垮必需插件
     client-modules（`declares dsh.client but exports no "./client" bundle`）——删除该
     声明（本插件纯 host 侧，无客户端面）。
- `shell-check` 假宿主改为忠实模拟 cordis 代理（`get`/`effect` 之外属性访问一律抛
  without-inject），堵住「本地全绿、真宿主即炸」的测试盲区；断言 13 → 17 项
  （新增 S0 假宿主忠实性 ×3、S4c 路由未注册）。
- README「宿主差异备忘」修正：Desktop 宿主其实提供 webServer（同 boot 内硬 inject 的
  JS 版激活成功可证）；补记与 JS 版同端口互斥（8391 互认 foreign，§5.9 拒接管）。

## 0.2.0（宿主接入）

- 新增 dsh 插件壳：`inject=['webServer']` + `/agentos/status` 诊断路由 + effect 优雅停机 + §12.4 降级（`npm run shellcheck` 10 项断言）。
- 新增 standalone 网关 CLI（`bin: agentos-gateway`，可被 agentos-sim 直接驱动，E2-a 实测 PASS）。
- `package.json` 增加 `peerDependencies: @deepseek-ai/cordis ^4.0.4`，通过 dsh 0.2.0-rc.2 插件兼容闸门。
- keywords 补 `dsh-plugin`，description 补充 dsh 插件用途说明；README 新增「相关插件」引流段。

## 0.1.0（内核 TS 重写）

- 以纯 TypeScript 重写 dsh-plugin-agentos 内核：并发信号量、三队列 DRR（starve-aging / 自适应 deadline / watchdog / AIMD / 回声窗）、Gate1-2 透明重试、错误契约 8 码、单例与优雅停机。
- 零运行时依赖（仅 `node:` 内置模块）；devDependencies 仅 typescript + @types/node。
- 机检基线：`npm run selfcheck` 13 项、`npm run smoke` 29 项断言全绿。
