# 集成与验收手册（TS 重写版）

> 本文是 dsh-plugin-agentos 集成阶段的操作基准。
> 语义事实来源：本仓库 [`../DESIGN.md`](../DESIGN.md)（v2.4）；
> 行为基线：已退役的 legacy 实现（发行史见 [`CHANGELOG-legacy.md`](CHANGELOG-legacy.md)）。

## 分工与文件归属（严禁越界修改）

> 路径口径（2026-11-08 P3-4 注）：下表是 TS 移植当时的分工实录；v0.20.7 结构批
> 已把 src/ 顶层按域重排（kernel/upstream/governance/gateway/shell），现行路径以
> 括注为准——`routes.ts`→`src/upstream/routes.ts`、`retry.ts`→`src/kernel/retry.ts`、
> `stats.ts`→`src/governance/stats.ts`、`scheduler.ts`/`proxy.ts`→`src/kernel/`、
> `gateway.ts`→`src/gateway/core.ts`。

| 子智能体 | 文件（移植当时 → 现行） | 提交身份 |
|---|---|---|
| 契约/骨架 | `src/types.ts` `tsconfig.json` `package.json` | 主智能体 |
| A 内核基础 | `src/errors.ts` `routes.ts`→`upstream/routes.ts` `retry.ts`→`kernel/retry.ts` `stats.ts`→`governance/stats.ts` | subagent-A |
| B 调度核心 | `src/scheduler.ts`→`kernel/scheduler.ts` `proxy.ts`→`kernel/proxy.ts` | subagent-B |
| C 网关壳+测试 | `src/gateway.ts`→`gateway/core.ts` `gateway/index.ts` `index.ts` `scripts/*.mjs` | subagent-C |

跨模块签名改动必须先改 `src/types.ts`（唯一契约基准）。

## 集成步骤

1. ✅ 三个子智能体提交完成后：`git log --oneline` 确认 4+ 个提交齐全。（已完成）
2. ✅ `npm run build`（= `tsc -p tsconfig.json`）→ 必须零错误。（2026-10-11 复验通过，exit 0）
3. ✅ `npm run selfcheck` / `npm run smoke` → 对齐 JS 版断言基线
   （JS 版：selfcheck 15 项、smoke 22 项；TS 版允许少量 `t.skip` 但须注明原因）。（此前已全绿）
4. ✅ agentos-sim 驱动冒烟（零 dsh 依赖内核的可测性红利，§13.4 / §24.4）：
   ```bash
   # 1) 起 mock 上游 + TS 网关
   node WORKSPACE/agentos-sim/mock-upstream.mjs --port 9001 &
   DS_KEY=x node dist/gateway/index.js --config agentos.config.json
   # 2) E2-a 信号量场景
   node WORKSPACE/agentos-sim/loadgen.mjs --run scenarios/E2a_semaphore.mjs \
     --target http://127.0.0.1:8391/deepseek-main --out reports/E2a-ts.json
   node WORKSPACE/agentos-sim/assert.mjs --exp E2-a --mock http://127.0.0.1:9001 --report reports/E2a-ts.json
   ```
5. ✅ 全绿后合并提交并汇报与 JS 版的语义差异清单。（已完成）

## E2-a 回归结果（宿主接入改造后，2026-10-11）

- 结论：**PASS**（assert 7/7 项判定通过，exit 0）。
- 证据：16/16 请求成功；mock 在途峰值 4 = sem 设定值；mock 429 差值并发域/速率域均 0；
  交互空闲档 P95 附加 190ms < 2000ms（满载档 2938ms，§15.3 属预期非缺陷）。
- 产物：`reports/E2a-ts-2026-10-11.report.json`、`reports/E2A-verdict.json`、
  `reports/E2a-stats.json`、`reports/E2a-gwstats.json`。
- 流程：mock(9001) + standalone 网关(8391) 后台起 → loadgen → assert → 杀进程（核对 PID）。

## 已知契约要点（集成 review 清单）

- 总尝试 ≤6 不变量：normalizeConfig 拒绝违规配置 + selfcheck 机检。
- Gate1 重试不重新入队/不重新等桶（v1.3-R1）。
- 错误码头：`X-AgentOS-Error` 全路径携带；BACKPRESSURE=429+大 Retry-After；DRAIN=503。
- identityOf 三档：`x-agentos-identity` > `x-deepseek-harness-session-id` > prefix 哈希 16 hex。
- shadow 态 sem=Infinity（纯代理+全遥测）；`X-AgentOS-Mode: fail-open`。
- P1 参数决策：watchdog 豁免 +1000ms、回声窗 60s、E[service] 冷启动 30s、
  DRR 重插 Map 尾、accept-encoding 强制 identity、429 域归因 Retry-After ≤1.5s。
