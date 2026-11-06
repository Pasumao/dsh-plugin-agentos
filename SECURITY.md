# SECURITY.md — 安全与凭据边界

> 本插件是 LLM 调度网关：它**经手请求与凭据的路由**，因此把凭据与出网边界写在最前面。
> 用户向速览在 [`README.md`](README.md)「出网透明表」；本文是展开版。

## 凭据处理

- **首选姿势（`apiKeyEnv`）**：upstream 配置只写凭据**引用名**（`ctx.credentials` 的 ref
  或同名环境变量），插件按请求经 credentials 解析——**明文不落本插件的任何文件**。
- **内联 `apiKey` 仅限本地测试**：明文会随配置文件落盘（profile 层或 standalone config），
  请勿在共享环境或入库文件使用。
- **落盘文件与权限**：面板覆盖面写 `agentos-upstreams.json`（0600）；admin 令牌写
  `<logDir>/gateway-token.txt`——两者都**不得提交入库**（`.gitignore` 已覆盖
  `gateway-token.txt` 与真实上游配置 `agentos.config.glm.json`；请核对你的 profile 层
  配置不被任何仓库跟踪）。
- 面板/status 的明细接口对凭据值脱敏（key 值不出门）。
- 通知类兄弟插件（dsh-notify）对子进程环境变量做 KEY/SECRET/TOKEN/PASSWORD 清洗；本插件
  不派生携带凭据的子进程。

## 出网边界（与 README 出网透明表同源）

- 调度转发：**仅**发往用户配置的 upstream `baseUrl`，携带该 upstream 的凭据。
- 容量探测：默认关；显式开启后发往同一批 upstream（默认 `GET /models` 测 RTT）。
- 混合通道：进程内委托 `ctx.llm.stream`，**密钥不出 dsh credentials**，本插件不经手。
- 其余网络行为仅 127.0.0.1 loopback（单例探活、面板数据）与本地日志目录落盘。
- **无遥测上传、无版本检查、无硬编码第三方端点**（源码可 grep 复核）。

## 管理面

- `POST /scheduler/admin/config`、`/drain` 等写操作要求 **loopback + Bearer**
  （令牌在 `<logDir>/gateway-token.txt`）。
- `GET /scheduler/stats` 只读无鉴权（与已退役 legacy 版一致；网关绑定 loopback——请勿
  把网关端口向局域网转发/映射）。
- 网关关闭态（面板/admin 热切键 `gateway.enabled`）拒收新调度请求并回 503
  `GATEWAY_DISABLED`。

## 已知风险与使用边界

- 网关是**并发放大器**：`gateway.concurrency` 乘 upstream 数 = 你对账号的真实并发压力，
  按上游套餐设置，勿用本插件压测你不拥有的服务。
- 混合通道复用 dsh 既有 provider 链路，其行为边界（协议转换、重试、区域可用性）由宿主
  dsh 决定，本插件仅改写 provider/model 选择。

## 报告漏洞

请勿以公开 issue 提交可利用细节。优先通过 GitHub 的私密漏洞报告（Security Advisories →
Report a vulnerability）联系维护者；确认后随下一个补丁版本致谢发布。受支持版本 = 最新
tag（见 [`CHANGELOG.md`](CHANGELOG.md)）。
