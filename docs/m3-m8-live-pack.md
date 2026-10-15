# M3/M8-live 切换包（本机定制，待用户确认执行）

> 生成：2026-10-15。依据：`docs/e-series-device-checklist.md` §0-2/§0-3/§5、
> DESIGN §5.1（路径寻址）/§5.12/§19（retry 三件同改）、知识库 `guide/providers.md`
> （patch 层热更：适配器下一次请求重读，provider 配置**无需重启**即生效）。
> m3-m8-pack.mjs 只支持 JSON 形态的 provider 配置；本机实况是 profile patch
> YAML，故本包为**手工定制版**。**本包只描述改法，不直接改 live 配置——
> 切换 = 把 GLM 日常流量改道网关，必须用户点头。**

## 0. 前置（全部满足才动手）

1. desktop 已重启且 agentos **在 bundles 中挂载生效**（v0.7.1 已补；启动 stderr 无
   `skipping profile bundle "dsh-plugin-agentos"`）；
2. `node scripts/e-gates/preflight.mjs` 全 PASS（挂载四连 + key ref + mock 在位）；
3. 网关健康：`curl http://127.0.0.1:8391/__agentos/health` → 200 且
   `upstreams enabled` 含 `glm-main`（`ZAI_CODING_CN_API_KEY` ref 可解析）；
4. 回滚备份已做（见 §3）。

## 1. 改什么（唯一目标文件：`DSH_HOME\profiles\desktop\cordis.patch.yml`）

`llm-pi-ai` 条目的 `zai-coding-cn` provider（现文件 :23-43）**加两个字段**，
models 列表与 apiKeyEnv 原样不动：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      zai-coding-cn:
        models:            # ← 原样不动（glm-5.3 / glm-5.3-flash 两行项）
          ...
        apiKeyEnv: ZAI_CODING_CN_API_KEY          # ← 原样不动
        baseURL: http://127.0.0.1:8391/glm-main/v1   # ← 新增①：切网关（§5.1 路径寻址）
        retryPolicy:                                 # ← 新增②：三件同改（§0-3）
          maxRetries: 1          # = dshMaxRetries：总尝试 ≤6 的唯一取值
          maxDelayMs: 35000      # > 网关最大冷却窗 30s，否则 Retry-After 协调半途失效
```

三点说明：

- **upstreamId ↔ provider 一一对应**：`glm-main`（网关侧，cordis.patch.yml 挂载配置）
  ↔ `zai-coding-cn`（dsh 侧）。`/glm-main/v1` 前缀经网关 rewrite 到
  `/api/coding/paas/v4`（GLM 编码计划端点）。
- **默认模型不动**：`agent-default-model` = `deepseek-account/deepseek-flash`
  （DeepSeek 直连，不过网关）。M3/M8-live 只把 **GLM 路由**改道网关——在 dsh 里
  选 `zai-coding-cn` 的模型发消息即产生网关流量。要连 DeepSeek 也过网关属另一批次
  （网关需先配 deepseek upstream，本包不含）。
- **生效方式**：patch 层 provider 配置热更（providers.md:8/:49），改完下一次请求
  即走新地址，无需重启；但网关本身必须已在跑（desktop 起来即有）。

## 2. 改完即刻核对

1. dsh 里选 `glm-5.3-flash` 发一条「你好」→ 正常回复；
2. `curl -s http://127.0.0.1:8391/scheduler/stats | grep -o '"glm-main"'` 在场，
   `stats.admitted` 计数 +1；
3. 网关审计（`~/.dsh/agentos/scheduler.ndjson` 或 logDir）尾部出现该请求的
   `REQUEST outcome=ok` + `USAGE` 行；
4. **M3 顺带收割**：审计行里该请求的 identity 档位与 identityKey——这就是
   「dsh 实际发送的会话头字段名」的活体证据（identityOf 三档：explicit > header
   > prefix；头档命中 = `x-deepseek-harness-session-id`）。
5. **M8-live 顺带**：`node WORKSPACE\agentos-sim\mock-upstream.mjs` 形态的 hang 注入
   不适用于 live；M8-live 改为网关侧观测——发消息期间
   `curl /scheduler/stats` 看 `queues` 深度与 `busy`，配合 deadlineMs=60000 判断
   dsh 放弃点（E11 格 1/2 的 live 版）。

## 3. 回滚（两步）

```bash
cp "DSH_HOME\profiles\desktop\cordis.patch.yml" \
   "DSH_HOME\profiles\desktop\cordis.patch.yml.bak-pre-m3m8"   # 改前先做
# 回滚 = 用备份覆盖回去（或手工删掉新增的 baseURL / retryPolicy 两块）
```

改坏 YAML 的症状：desktop 下一次请求报 provider 配置解析错——立即还原备份即可，
patch 层热更同样对还原生效。

## 4. 与 E11 的批次关系

E11 八格（mock 注入）**不依赖本包**——八格走 mock 上游（网关 standalone 8397）。
本包解锁的是：E11 格 6 的 M4 顺带观测（真上游 Retry-After 形态）、M3（identityOf
头档定版）、M8-live（dsh 放弃点实测）、以及 E15 影子期的真实流量源。推荐顺序：
先 E11 八格（mock，零风险）→ 用户确认后切本包 → 真上游复跑格 6 → E15 开窗。
