# dsh-plugin-AgentOS 总体设计书

> **一句话**：把 DSH Desktop 上的多 agent 协作当成一台操作系统来管理——LLM API 并发是 CPU，控制台是异步 I/O，会话面板是任务管理器；核心承诺是**任何负载下（10 个并行子代理、workflow 扇出、多会话）不再出现「超发 → 429/超时 → 重发」的 token 浪费**。
>
> **项目**：`dsh-plugin-agentos`（本仓库；AgentOS 为项目代号，目录/包名按插件规范全小写）。
>
> **本文版本**：**v2.5**（2026-12-26 execmem 并入批：新增第十部分 §32 三级短会话与分层记忆，既有契约零改动；基线 v2.4 全文整理版（2026-10-24）——机制内容代际为设计谱系 v2.3（v2.0 初稿 → v2.1 可行性分析 → v2.2 子智能体思想实验 → v2.3 验证方案回写 + 三轮对标复核）；v2.4 轮按「已完成从简、未完成保详」全文整理：§13.1/§14 按 TS 实况重写、审计登记册入册（§29.5）、路线图定版为批 A–E（§30.1）。完整修订史见**附录 C**。前身 `工作区根目录\DSH_AGENTOS_DESIGN.md`（总整理版 v1.3）及四份前身文档的内容已全部并入本文，工作区原件已退役。
>
> **配套文档**：[`设计说明.md`](设计说明.md)——「设计条款 ↔ 代码文件/函数」对照地图、各版本批次映射、v2.3↔TS 全量审计登记原件（22 条逐条编号）；本仓库 [`README.md`](README.md)——面向使用者的安装与配置。机制语义、设计理由、验收判据**一律以本文为准**。
>
> **环境**：DSH Desktop（0.3.0-rc.5 宿主 peer 要求 cordis ~4.2.1；**实证宿主最高 0.3.0-rc.5**，0.2.0-rc.2 为本文早期基线），工作区 `工作区根目录`，Windows 10，Node ≥ 21（与 engines.node 一致；当前 v24）。
>
> **当前状态速览**（详见 §4 与 §29.5/§30.1）：
> - ✅ **代码侧至 v0.10.0 全部落地**：P0.5 测试床 + E1–E10 基线（13 PASS）+ P1/P2/P2.5 网关全机制 + P4–P8 内核与壳接线（console/mem/taskmgr/遥测/总线/预算/对账/哨兵/纪律段/工具面/客户端面板）——全量回归 **675 测试 + selfcheck 15 + smoke 29 + shellcheck 21 全绿**（675 为历史数，最新见 CHANGELOG/README；672 为 v0.10.0 提交基线，+3 属真机修正批）；
> - ✅ **M 系列完成 5/9**（M1/M2/M6/M7/M9，累计 27 个真实请求；M9 → `aimd.latencyTargetMs=350` 落默认；M7 未触发 429，归因坐实「启发式为主」分支）；
> - 🔶 **真机修正批已完成未发版**（2026-10-21 E14/E11 真机首跑产物：宿主服务晚激活 `mountOnService`/`ctx.inject`、E11 格 2/格 4 死契约行判据修正、e14-doctor 双基址、E15 采样器 `scripts/shadow-capture.mjs`、logDir 挂载配置）——发版收口即**批 A**（§30.1）；
> - ⏸ **剩余卡点集中在用户操作链**：重挂副本 + 重启 desktop → 真机门 E11–E14 + M3/M8-live + E15 影子采样（**批 B**，§30.1）；M3/M4/M5 挂起（需用户确认改 live provider 配置）；
> - 📋 **审计登记 22 条**（高×2 / 中×9 / 低×11；v0.10.0 批内已修 4 条，v2.4 整理清 ⑫/㉑㉒ 文档债）——高-1 流式透传、高-2 调度核死路径各立专项批（**批 C**）；逐条见 §29.5。

> **⚠️ v0.21.0 精简批（2026-11-08）**：移除五个外围子系统——**§9 mem 内存池、A2/E15
> shadow 遥测+报告、§29.4-13 capacity-probe、C7 sentinel 哨兵、§29.4-2 budget 预算闸门**
> （含内核 shadow 纯代理档与 `gateway.mode` / `capacityProbe` / `mem.*` / `budget.*` /
> `budgetEnforce` 配置键、准入闸门 seam 与 `BUDGET_BLOCKED` 错误码、wire 契约
> `TaskRow.mem`）。对应章节/表行已删，历史叙事保留原文（佐证见 git 历史 +
> CHANGELOG 0.21.0）。现存子系统：调度内核、混合通道（§13.5）、console（§8）、
> 任务管理器（§10）、可观测性（§11）、纪律段、dedup（§29.4-14）、红灯（§29.4-18）。

---

## 目录

- **第一部分 总览与现状**
  - [1. 问题定义与实测证据](#1-问题定义与实测证据)
  - [2. OS 概念映射总表](#2-os-概念映射总表)
  - [3. 总体架构：四层防线](#3-总体架构四层防线)
  - [4. 项目状态与材料地图](#4-项目状态与材料地图)
- **第二部分 内核：调度网关**
  - [5. 调度网关 SchedulerGateway](#5-调度网关-schedulergateway)
  - [6. 原子性原则：API 返回即原语](#6-原子性原则api-返回即原语)
  - [7. 死锁与饿死防护](#7-死锁与饿死防护)
- **第三部分 资源子系统**
  - [8. 异步控制台接管（DMA 与中断模型）](#8-异步控制台接管dma-与中断模型)
  - [9. 内存控制模块（工作区即 RAM）](#9-内存控制模块工作区即-ram)
- **第四部分 系统服务**
  - [10. 任务管理器](#10-任务管理器)
  - [11. 可观测性（调度器的 top/htop）](#11-可观测性调度器的-tophtop)
- **第五部分 工程约束与 DSH 集成**
  - [12. 兼容性保证：原生接口规范与零干扰准则](#12-兼容性保证原生接口规范与零干扰准则)
  - [13. 与 DSH 的集成方式：插件形态](#13-与-dsh-的集成方式插件形态)
  - [14. 配置项全表](#14-配置项全表)
  - [15. 边界情况与对策](#15-边界情况与对策)
- **第六部分 副作用与语义研究（含实测）**
  - [16. 缓存命中：不受损，反而受益（M2/M6 实证）](#16-缓存命中不受损反而受益m2m6-实证)
  - [17. 计费与 token 语义（M1 实测矩阵）](#17-计费与-token-语义m1-实测矩阵)
  - [18. 延迟语义：条件式承诺](#18-延迟语义条件式承诺)
  - [19. 与 dsh 内建机制的相互作用](#19-与-dsh-内建机制的相互作用)
- **第七部分 对标调研：两篇论文**
  - [20. SAGA（arXiv 2605.00528）](#20-sagaarxiv-260500528)
  - [21. HiveMind（arXiv 2604.17111）](#21-hivemindarxiv-260417111)
  - [22. 差异化定位与借鉴清单汇总](#22-差异化定位与借鉴清单汇总)
- **第八部分 验证体系与测试床**
  - [23. 三层验证体系与纪律](#23-三层验证体系与纪律)
  - [24. agentos-sim 测试床](#24-agentos-sim-测试床)
  - [25. 仿真层实验 E1–E10](#25-仿真层实验-e1e10)
  - [26. 真实 API 微实验 M1–M9 与实测结论](#26-真实-api-微实验-m1m9-与实测结论)
  - [27. 子系统与端到端实验 E11–E16](#27-子系统与端到端实验-e11e16)
  - [28. 思想实验三轮修订对照表（F1–F13）](#28-思想实验三轮修订对照表f1f13)
- **第九部分 演进路线**
  - [29. 功能模块全景图](#29-功能模块全景图)
  - [30. 分阶段实施 P0.5–P9](#30-分阶段实施-p05p9)
  - [31. 总体风险声明](#31-总体风险声明)
- **第十部分 三级短会话与分层记忆（execmem，v0.24.0）**
  - [32. 三级短会话与分层记忆（execmem）](#32-三级短会话与分层记忆execmem)
- [附录 A. 术语表](#附录-a-术语表)
- [附录 B. 材料与文件索引](#附录-b-材料与文件索引)
- [附录 C. 修订史](#附录-c-修订史)

---

# 第一部分 总览与现状

## 1. 问题定义与实测证据

### 1.1 现象与后果链

模型一次并行发起 10 个 `subagent` 调用，而 API 真实并发容量约 4。后果链：

```
超发（10 并发 > 容量 4）
  → 约 4 个受理成功，其余在 LLM 请求层 429 / 超时
  → dsh-llm-retry 指数退避重试（每次重试重新计费）或直接失败
  → 重发被受理后又被总预算 deadline 掐断（受理即计费、断开不退款）
  → 模型整批重发 → token 双倍浪费
```

### 1.2 E1 基线复现（仿真实测，PASS）

agentos-sim 测试床（§24）对上述问题模型做了机判复现（详见 `agentos-sim/reports/E1-RUNLOG.md`）：

| 轮次 | 设置 | 429 计数 | mock 计费 | 有效交付 | 浪费 | verdict |
|---|---|--:|--:|--:|--:|---|
| 主实验（正式） | mock capacity=4，`fanout(10)` 流式，朴素重试 `{backoffMs:500, factor:2, timeoutMs:4000, deadlineMs:2000}` | **14**（全部并发域，速率域 0） | **1200**（8 个受理 × 150） | 600（4 成功 × 150） | **600 tokens（100% 开销）** | ✅ PASS |
| 对照运行 | 同负载，capacity=0（不限并发） | 0 | 1500 = 10×150 | 1500 | **0** | 附证 |

请求级证据：r1–r4 首批受理成功；r5–r8 前两次 429 后第三次重发被受理（已收 1379–1575 字节流），随即在 2000ms 被总预算 deadline 中止——mock 侧 `clientAborted=4`、每条已全额计费 150、可用交付为 0；r9–r10 三次尝试均 429，deadline 在退避睡眠中到期。

**两条实测洞见**（对问题模型本身的修正）：

1. **「重发被受理后再被中止」是浪费出现的充分条件**。第 1 轮参考参数（backoffMs=400）三次重发全部落在首批槽位释放之前，浪费恒为 0——只有退避序列落进「槽位已释放、deadline 未到」的窗口，浪费才可见。真实世界退避带抖动、多请求相位离散，几乎必然有部分重发落入该窗口，故真实现象是「部分请求双倍计费」，而非全有或全无。调参敏感：backoffMs 400 复现不出浪费、500 可以（重发窗须落进受理-中止窗口）。
2. **浪费依赖上游两条真实语义**：受理即全额计费 + 客户端断开不退款且生成继续跑完。若真实 API 存在排队（而非 429）或按实际生成量计费，浪费形态会不同——此前提留给 E16（真实端到端对照）复核。

### 1.3 为什么现有机制不够

| 现有机制 | 管哪一层 | 为什么不够 |
|---|---|---|
| `dsh-subagent.maxActiveSubagents`（默认 8） | 子代理存活槽位，满载**拒绝不排队** | 只管子代理进程数，不管 LLM 请求本身；父 agent 的请求也不占这个槽 |
| `dsh-llm-retry` | 单请求失败后的重试 | 事后补救：失败已烧一次计费请求；重试流量本身又挤占并发 |
| `workflow` 引擎限额 | 引擎级 `maxConcurrentAgents`（默认 min(16, parallelism−2)，可配）/ `maxTotalAgents` / `maxItemsPerCall` | **有闸门但只管 workflow 自己的子代理数**，不管在途 LLM 请求并发，也不覆盖 subagent 与父会话请求 |
| 模型自己"节制" | 提示层 | 模型看不到上限数值，必然过发 |

**结论：需要一个全局调度点。** 各机制各自为政，就像每个进程自己决定用多少 CPU——必须有一个内核。

### 1.4 目标与非目标

**目标**：

1. **429 型过载**（条件式承诺）：对上游以 429 拒绝的过载——任何负载下在途请求 ≤ 上游真实容量（AIMD 三通道逼近，§5.5），容量域 429 发生率 ≈ 0，消除「超发→429→重发」浪费；对上游「先变慢、不拒绝」的过载由**延迟通道**防御（§5.5）；
2. **瞬态传输/服务错误**（ECONNRESET / 502 / 超时）：排队对此无防御力（错误发生在已取得 slot、已转发之后）——由网关**提交前透明重试**消化（§5.13，Gate1），失败对模型不可见（阻断「模型看到错误→整批重发」放大器）；提交后错误以单帧终态呈现、绝不盲目重发（避免双倍计费，Gate2）；
3. 临时资源（console job、scratch 文件）有生命周期，会话归档即释放；
4. 全部按 dsh 原生插件接口规范实现，**不破坏任何其他插件、不改核心包**；
5. 一切失败模式显式可见（消灭"无告警的静默失效"）。

**非目标（明确不做**；与 §29.4「不加什么」同源互证**）**：文件系统（dsh-fs 已是）、包管理（dshmarket 已是）、技能体系（skill 已是）、会话持久化（v4 格式已是）、ML/预测式调度（AIMD + 探测已够，黑盒调度不可调试）、网关层语义缓存/响应复用（§16-5 红线，除字节级相同去重外）、跨 upstream 主动负载轮转（丢缓存得不偿失）、网关层自动切 provider 故障转移（质量语义不可自动判定）、跨机/多用户形态（本机单用户是既定前提）。

## 2. OS 概念映射总表

| OS 概念 | 本方案对应物 |
|---|---|
| CPU 核数 | API 可接受并发数 C（如 4，AIMD 动态逼近） |
| 进程/线程 | 一次 LLM 请求（父 agent 或任意子代理发出） |
| 信号量 `sem = C` | 在途请求闸门，acquire 才放行（手动计数器 + Condition 实现，见 §5.11 借鉴） |
| 就绪队列 | 本地等待队列（FIFO + 优先级 + per-identity 轮询） |
| FCFS / 多级反馈队列(MLFQ) | 调度策略：交互请求优先，批量子任务靠后（A/A′ 档启用，B 档退化 FCFS） |
| 阻塞/唤醒 | 请求在网关挂起，slot 释放时唤醒队首 |
| 上下文切换开销 | 排队等待时间（prompt 不变，零 token 开销） |
| 优先级继承 | 子任务继承发起者的优先级，防优先级反转（依赖身份档，§7-3） |
| 死锁预防（等待图） | 检测"持有 slot 又等待依赖槽位"的请求链 |
| 令牌桶 | RPM 维度第二道限流（对称小 AIMD 收敛，§5.5） |
| TCP 拥塞控制 (AIMD) | 自适应并发三通道：错误（并发域 429 立即乘减）/ 延迟（E[TTFT] vs L_target 窗口化）/ 成功（加性增）（诚实定位：AIMD-inspired，非 faithful TCP） |
| 熔断器 | API 连续失败短暂"停机"，整队等待而非雪崩 |
| watchdog | 排队超时（自适应 deadline）快速失败并附明确原因 |
| nice 值 | 每请求 priority（父=high，one-shot 子=batch） |
| 信号/中断 | pendingSignal：原语完成后统一交付（§6） |
| 异步 I/O / DMA | console job：发起即返回，完成中断回投（§8） |
| 任务管理器 | 运行中会话总览面板（§10） |
| 进程身份 (pid) | `identityOf(req)` 三档会话身份合成（§5.3） |
| init 锁 / 单例 | 网关单例保证 + standalone 探活仲裁（§5.9） |

## 3. 总体架构：四层防线

```
┌─────────────────────────────────────────────────────────┐
│ L1 提示层（预防过发）                                     │
│   AGENTS.md / skill：「并发上限=N，分批发，续用优先」       │
├─────────────────────────────────────────────────────────┤
│ L2 准入层（进程级闸门）                                   │
│   subagent.maxActiveSubagents ≈ C+2                      │
│   workflow 引擎 maxConcurrentAgents 对齐                  │
├─────────────────────────────────────────────────────────┤
│ L3 内核：调度网关（全局）                                 │
│   http://127.0.0.1:8391/<upstreamId>/v1 ← 所有 LLM 请求   │
│   信号量 + MLFQ + 令牌桶 + AIMD + 原子性 + 熔断 + watchdog │
├─────────────────────────────────────────────────────────┤
│ L4 资源子系统                                            │
│   console 托管池（本地 I/O 资源）                          │
└────────────┬──────────────────────────────────────────────┘
             ▼
      真实 API（DeepSeek / 智谱；千问经用户确认不可用）
```

**关键洞察：只有 L3 是真正"全局"的。** dsh 的槽位是 per-host 的，父 agent 的请求在它之外；把 dsh 所有 provider 的 `baseURL` 指向本地网关后，父 + 子 + workflow + 重试的所有请求都必然经过同一个信号量——等价于"所有系统调用经过内核"。

## 4. 项目状态与材料地图

| 项 | 状态 | 备注 |
|---|---|---|
| 设计定稿 | ✅ v2.4（本文，2026-10-24 全文整理轮） | 机制代际 v2.3 定稿；v2.4 = 状态回写 + TS 键面重写 + 路线图定版（附录 C） |
| P0.5 测试床 + E1 基线 | ✅ 2026-10-09 | agentos-sim 13 场景；E1 复现浪费 600 tokens（100% 开销） |
| P1/P2/P2.5 网关 | ✅ 2026-10-09/10 | 全机制（信号量三队列/AIMD 三通道/熔断/令牌桶/Gate1-2/池化亲和/big.LITTLE/多 key 轮转/Retry-After 三态协调/shadow 双态）；改名事故丢失件已全部回树（v0.8.0/v0.9.0 两批） |
| E2–E10 基线 | ✅ 13 PASS / 0 BLOCKED（2026-10-10） | 唯 E3-c1 为 M7 前已知启发式残余；E8 插件形态对比轮待 P3；RUNLOG 见测试床 |
| M 系列 | ✅ 5/9（M1/M2/M6/M7/M9） | M3/M4/M5/M8-live 挂起待用户（§26）；M7 未触发 429 → 归因「启发式为主」坐实 |
| P4–P8 内核+壳 | ✅ 2026-10-10/11 | console/mem/taskmgr/总线/预算/对账/遥测/哨兵/纪律段/mem＿＊+console＿＊ 工具面/lib/client.js 面板，buildSys 总接线全子系统 fail-open；正式验收随 E12/E13/E14 真机门 |
| 版本批次 v0.6.0–v0.10.0 | ✅ 已发版 | 重建收官（v0.6/v0.7）→ P2 调度面恢复（v0.8）→ Retry-After 三态+shadow 序列+budgetEnforce（v0.9）→ 限额进配置+sentinel 修复（v0.10）；逐版映射见 `设计说明.md` 与 CHANGELOG |
| 真机门 E11–E14 | 🔶 网关侧采证完成 / dsh 侧判定待真机 | E11 格 2/格 4 判据已按真机首跑修正（§27）；e11-worksheet 九行待判定；E14 doctor 双基址修正已备 |
| **真机修正批（未发版）** | 🔶 **代码+文档+测试全绿，待发版收口（批 A）** | mountOnService 晚激活 / E11 判据修正 / doctor 双基址 / shadow-capture.mjs / logDir 配置；全量 675 绿 |
| 审计登记 | 📋 22 条（高×2/中×9/低×11） | v0.10.0 修 4、v2.4 清文档债 3，余 15 条；§29.5 逐条 |
| E15/E16/P3 终验收 | ⏸ 依赖批 B（用户重启链） | §30.1 |

材料地图：本文为唯一设计事实来源，收录了四份前身文档（设计书 v2.2 / 验证方案 / 兼容性分析 / HiveMind 对标复核）与三轮对标复核的全部结论（修订史见附录 C）；代码落点对照见 [`设计说明.md`](设计说明.md)；验证地基见 `工作区根目录\agentos-sim\`（§24）；逐项索引见附录 B。

---

# 第二部分 内核：调度网关

## 5. 调度网关 SchedulerGateway

零依赖 Node 常驻模块（插件内启动，或 standalone 独立进程，§13.4；**网关面零依赖——混合通道面见 §13.5 依赖注记，依赖 `@deepseek-ai/dsh-llm`**），暴露 OpenAI 兼容 `/v1/chat/completions`（及 `/v1/models`），dsh 各 provider 的 `baseURL` 改指网关，网关持真实 API key 转发。

```
请求生命周期（与 §5.2 伪代码一致）：
  arrive → 路径寻址（选 upstream，§5.1）
        → 入队（按优先级 × 队列内 identity 轮询，§5.2）
        → dispatch 原子双条件放行：busy < sem.current && bucket.tryTake()
          （令牌桶等待发生在队列中、不占 slot；sem 只覆盖 upstream 调用窗口）
        → 转发真实 API（原语，§6；Gate1 窗口内重试保持 slot，§5.13）
        → 完成 → sem.release() → 唤醒队首
```

### 5.1 upstream 寻址规范：路径寻址（F3 定版）

**多 upstream 时网关无法从请求分辨目标是谁**（路径、头、key 都可相同）——而 B 档优先级粗分、per-upstream drain、多 key 轮转、任务管理器 per-route 归因全部踩在这块地基上。定版：

```
baseURL = http://127.0.0.1:8391/<upstreamId>/v1
```

- 每 dsh provider 条目 ↔ 网关 upstream 一一对应；`<upstreamId>` 同时就是 **provider 别名**（B 档优先级粗分的载体，alias 可声明默认优先级如 batch）；
- 配套 B6 模块（§29）：路径解析、alias→upstream 映射、doctor 的接管清单核对（每个 alias ↔ baseURL 一致性）；
- 头寻址不用（静态头没法带 upstream 语义还占 A′-2 的位）；未识别路径的直通规则见 §5.10。

### 5.2 信号量 + 多级队列（调度核心）

```js
class LlmScheduler {
  constructor(cfg) {
    this.sem    = cfg.baseConcurrency;   // 初始 = API 并发容量，AIMD 动态调整
    this.busy   = 0;
    this.queues = { high: [], normal: [], batch: [] }; // MLFQ 三级（B 档退化单队列）
    this.bucket = new TokenBucket(cfg.rpm, cfg.rpmBurst);
    this.circuit = new CircuitBreaker(cfg);
  }

  async schedule(req) {
    const prio = req.priority ?? inferPriority(req);   // §5.4
    const item = { req, prio, id: identityOf(req),      // §5.3
                   enqueuedAt: now(), deadline: adaptiveDeadline(item) }; // 下方
    this.queues[prio].push(item);
    return this.dispatchLoop(item);
  }

  async dispatchLoop(item) {
    while (true) {
      this.throwIfAborted(item);              // 客户端断开 → 出队（零成本取消）
      if (now() > item.deadline)              // watchdog：只管"排队中"
        throw new SchedError('QUEUE_TIMEOUT', { waitedMs: ... });
      if (this.busy < this.sem.current && this.bucket.tryTake()) {
        this.busy++;
        try     { return await this.forward(item.req); }  // 原语，见 §6
        finally { this.busy--; this.pump(); }   // release + 唤醒
      }
      await sleep(cfg.tickMs);
    }
  }
}
```

- **事件驱动**：release 时显式唤醒对应优先级队首（`pump()`），tick 只做 watchdog 扫描。
- **队列间固定优先级、队列内 identity 轮询**（复合序，E5 判据依赖）：请求先按优先级入 high/normal/batch，**同级队列内按 identityOf 轮询（DRR）**。batch 级防饿死双参数：`starveN`（默认 8——每放行 8 个更高优先级请求即强制放行 1 个 batch，若在等）+ `agingPromoteMs`（默认 30s——batch 等待超时提升为 normal）。不搞 MLFQ 动态降级（三级固定优先级已够，动态升降级是引入难调试行为的经典陷阱）。
- **流式透传**：`stream:true` 拿到 slot 后直接 pipe，不缓冲整响应。
  > **✅ 实现注记（高-1 专项批，2026-10-24）**：`src/proxy.ts` `forwardOnce` 双形态落地——
  > **isSse（上游 `content-type: text/event-stream` 且 2xx）真 pipe**：经 `args.onChunk`
  > 逐块透出，首字节随上游首块可见（客户端空闲钟自此按 chunk 重置，dsh
  > `streamIdleTimeoutMs=300s` 口径恢复设计前提）；piped 后不可 Gate1 重试（客户端已见
  > 部分响应），中途断流按 Gate2 已提交语义出 `PRIMITIVE_BROKEN` 流内单帧终态。
  > **非 SSE 路径维持全量缓冲**（旧行为逐位不变，Gate1 重试语义原样）；fail-open 直通
  > 不传 `onChunk`，恒缓冲。**响应字节上限** `gateway.maxResponseBytes`（缺省 50MB，
  > §15-7）：SSE 按流累计、非 SSE 按体累计，超限即 destroy 上游产出 `KILLED_OVERSIZE`
  > （502/retryable=false 资源保护非中断）——SSE 路径 = 已透出部分 + 流内中止帧
  > （`data: {"error":{"code":"KILLED_OVERSIZE",…}}` + `data: [DONE]`，响应头已透出
  > 不可回补，机器可读口径走审计行 `outcome=KILLED_OVERSIZE`）；缓冲路径 = 直接 502
  > `KILLED_OVERSIZE` 错误帧（§5.12 统一码头）。piped 形态响应体不落内存（§15-7
  > 「pipe 直转不落内存」），字节账在 `tap.bytes`。
- **透传红线（F2 精确化）**：由"字节级透传"精确化为"**messages 字段冻结 + 顶层字段白名单注入（且仅限流式请求）**"——M2 实测注入 `stream_options.include_usage` 后缓存热命中完全不变（§16）。白名单内容与启用条件见 §5.11。
- **slot 覆盖范围与不变量**：sem 只覆盖 **upstream 调用窗口**——占 slot ⇒ 已放行转发；令牌桶等待与排队等待都在 sem 之外（dispatch 原子双条件，见上方生命周期）；Gate1 重试退避期**保持 slot**（§5.13，保公平位）⇒ `busy ≥ 在途上游数`（退避窗内保守空转，方向安全）。核心不变量：**在途上游请求数 ≤ sem.current 恒成立**（E2-a 以 mock 自报验收）；AIMD 的 sem 是**准入上限**而非在途测量值——在途信号以 429/TTFT 为准，二者不混淆。
- **准入硬顶**：`admissionTimeoutMs`（默认 120s，与 HiveMind admission acquire 超时对齐）= **T1（排队等待）的硬上限，即"从到达起算、到原语放行前的总等待"**——自适应 deadline 可在其内伸展但不得越过它；触顶返回 typed 503 + Retry-After（进 §5.12 映射表）。它同时封顶令牌桶等待（桶等待发生在排队中，不另计时）。**它不覆盖 T2（已放行后的在途执行，由 `killAfterMs` 管，§6/§18）**——两个时限正交，不叠加。配套的最坏墙钟预算表见 §18；客户端侧前提（dsh 愿意等多久）见 M8 与 §18。

**自适应 deadline（E4 验收）**：固定 `queueTimeout` 在深队列下会误杀队尾——4 slot、60s 请求、10 排队时波次放行 t0/t60/t120，队尾 deadline 恰为 t120 被杀。deadline 改为队列位置感知：

```
deadline = now() + queueTimeout + (queueAhead / sem.current) × E[service_time]
```

E 用滚动平均请求时长估计；若长尾流下仍低估（E4 实验组仍有误杀），改用 P90 估计。watchdog 判超时前若请求已在队首且 slot 即将释放，豁免一次（P1 实现拍板固定 +1000ms，基于剩余估计的精细版随 P2 延迟通道，见 `设计说明.md`）。注意 `QUEUE_TIMEOUT` 本身是**零 token 失败**（未打 API，重试再入队 +1 优先级即恢复），真实代价是墙钟延迟与错误噪音，不是计费浪费。

> **ahead 口径注记（⑳，2026-10-25 定版——「全队长、方向保守」）**：实现里 `queueAhead` = 该 upstream 的**全队列长度**（`scheduler.ts` `estimateWaitMs` 读 `queueLen()`，不分优先级、不计在途 busy）——相对「本人所在子队列位置」是**高估**，估计等待偏长 → deadline 偏紧 → 调度核 watchdog 可能偏早出手。这是**方向保守**的有意口径（宁可提前超时可见、不可无限沉默等待），且高估只影响超时时刻不影响正确性；是否改「队长+busy」更精确口径待 E15 影子数据再议，现维持注记定版。精细豁免（v0.8.0 恢复件）的 waves 公式**已**计入 busy（见下方恢复注记），与本口径不矛盾。

> **✅ 恢复注记（2026-10-15，v0.8.0 批次）**：P2 丢失的精细豁免已回树（`src/scheduler.ts` `waiveExtensionMs`）：
> `ext = max(1000, (waves−1)×E + max(0, E−elapsed))`（waves = ceil((ahead+busy+1)/sem)，
> elapsed = 在途集合已耗均长），仍豁免一次、T1（arrivedAt+queueHardCapMs）封顶；对照开关
> `gateway.queueDeadlineMode`（缺省 `fixed` = 上句 P1 现状逐位不变），admin 热切键同名
> （`/scheduler/admin/config`，§29.4-16）。术语对齐：p2b 原文「min(deadline+ext,
> arrivedAt+admissionTimeoutMs)」中的 admissionTimeoutMs 是 legacy T1 键，TS 侧 T1 键 =
> `queueHardCapMs`（高-2 批由双义键 deadlineMs 拆分更名；normalizeConfig 机检 ≥ admissionTimeoutMs）。

**per-identity 公平（E5 验收）**：单 FCFS 下一个会话的 10 连发可占满整队、饿死其他会话。公平轮询的键统一走 `identityOf(req)`（§5.3）——头档按 sessionId 做 DRR 轮询；降级档按前缀类轮询（粒度是"类"不是"会话"）；无任何身份时纯 FCFS。A/A′ 档由 MLFQ + 优先级天然缓解，可延后。

### 5.3 identityOf(req)：会话身份合成器（F1 修订，新模块 B3）

**问题（F1，高严重度——v2.2 内部矛盾）**：v2.2 曾写"B 档默认按 sessionId 轮询"，但 B 档的定义就是"元数据不可用"——pi-ai 路由无逐请求会话头，同一 provider 下父/子请求的 key、路径全同，**DRR 的键不存在**。

**修订**：把"会话身份"抽象成统一接口，**四档实现自动择优（v0.20.1 实况——ext 显式档后加；本节表按原三档立论，ext 档散见 §12.2/§29.4，未入主表属历史欠账，2026-11-06 补记）**，档位进 stats 全链路可见（当前退化到哪级一目了然）：

| 档 | 实现 | 依据与状态 |
|---|---|---|
| ⓪ 显式档（ext） | 调用方显式给定的身份键 | `x-agentos-session` 头 / 显式身份通道（`identity.mode: 'explicit'` 强制档）；v0.11.1 起 identity.mode 四档之一 |
| ① 头档（默认候选） | 消费 `x-deepseek-harness-session-id` 请求头 | `dsh-llm-deepseek` 官方适配器每请求自动带（兼容性分析 #3 实证）；**走此档要求 provider 用 deepseek 路由且网关实现 Anthropic Messages 形状**（A′-1，§12.2）；M3 抓包最终定版 |
| ② 前缀类档 | 512B 前缀哈希桶（`affinity.prefixBytes` 可配） | 粒度粗但零依赖；同工作区共享 AGENTS.md/系统提示时会塌缩成一类（F7，见 §5.8） |
| ③ 路由档 | upstreamId（provider 别名） | 最粗，只够统计与 per-route 归因 |

> **会话盐子键（v0.14.4 起）**：前缀类档派生**会话盐身份** `pfx:<hash>:sess:<sid>`（网关侧 `x-agentos-session` 头 → 盐子键），DRR 按会话公平；宿主侧注入点待 P3 接管层（pi-ai provider 直连暂不带头）。

消费者：DRR 公平（§5.2）、亲和绑定（§5.8）、任务管理器归因与选择性中断（§10）、per-session 记账（§11）。

**工程卫生（HiveMind 实证同构，直接照抄）**：推断值一律哈希摘要（sha256[:16]）再入桶、按 credential 命名空间隔离、长度封顶（身份 128 字符 / hint 512 字符）防桶爆炸；显式/推断两通道用途分离（显式身份才进预算与台账，推断身份只进限速桶）；文档化残余局限并给显式头逃生门。
> **v0.10.0 实现注记（预算/台账档位偏差，有意为之）**：现实现中预算记账（`budget.record`）与 B3 身份台账对 ext:/hdr:/pfx:/rt: **全档照记**——E15 影子期调度遥测需要全档数据，全档记账是采集优先的有意偏差；「显式身份才进预算与台账」的收窄**留待 P3 定版**（届时须拍板：推断键是否限额、pfx 前缀类塌缩误伤问题）。

### 5.4 优先级判定（nice 值从哪来）

**前提约束**：网关在 HTTP 层是"盲代理"。身份可见性决定优先级可见性，分档（依据兼容性分析 spike ① 结论"A′ 路径"）：

**A′-1 档（deepseek 路由 + 会话头在场）**：头档身份可用（但角色仍不可见——每个子代理有自己的 session id，网关不知道父子映射）。按下表判定：

| 请求特征 | 级别 | 理由 |
|---|---|---|
| 会话主 agent 请求 | high | 用户在等回复，交互式进程 |
| continuable 子代理 `send_message` 唤醒 | normal | 半交互 |
| one-shot 子代理请求 | batch | 后台批处理 |
| 已重试 ≥1 次的请求 | 提一级 | 防饿死（"失败者不永远排最后"） |

**A′-2 档（按角色拆 provider 路由 + 路由静态头）**：pi-ai 的 `headers` 是路由级静态值 → 建 `gateway-main`（父会话用，`X-AgentOS-Role: high`）与 `gateway-batch`（one-shot 子代理经 subagent `modelSelectionSettings` 指名，`Role: batch`）两条路由指向同一网关端口、不同**路径**（§5.1）。可靠、零代码侵入，但粒度是"路由"不是"会话"。big.LITTLE 类型路由（§5.8）恰好也是按角色分——两者共用此机制。

**B 档（默认降级设计）**：
- 单队列 FCFS 为主，不猜请求角色（**设计原则：宁可无优先级，不可错优先级**——错误降级交互请求的体验损失与错误提升批量的损失都大于统一 FCFS）；
- 仅保留显式覆盖口：调用方附带 `X-AgentOS-Priority` 头；
- 按 provider 别名粗分：专门跑批的 upstream 别名标 batch——配置级信息，网关可见、可靠；
- MLFQ 三级队列结构保留在代码里但默认退化使用，等元数据通道出现后零改动启用。

### 5.5 自适应并发（AIMD）与 429 归因

固定 C=4 是假设；真实容量随账号、时段浮动。按 TCP 拥塞控制思想逼近（诚实定位：AIMD-inspired——无慢启动、无 RTT 计时、无多阶段状态机；HiveMind 同款自述）。**控制器为三通道**——只有「429 + 成功计数」两类信号时，若上游过载**先变慢、后 429（或干脆不 429）**，控制器完全失明（一直加到 maxC、队列越排越长、用户只见"排长队但没人变快"）。延迟通道补上此盲区（HiveMind 的延迟驱动 AIMD：窗口均延迟 ≤ L_target → +α、> L_target → ×β，已源码核实），本方案采纳并改进量纲：

```
通道一（错误，立即生效）：并发域 429 / 超时 → sem = max(minC, floor(sem × β))      // 乘性减
通道二（延迟，窗口化结算，每 5s 墙钟）：
    E[TTFT] ≤ L_target  → 允许加性增（与通道三联合门控，双条件同时满足才 +1）
    E[TTFT] > L_target  → sem = max(minC, floor(sem × β))                          // 乘性减
通道三（成功，计数）：连续 20 次成功 → sem = min(maxC, sem + 1)                    // 加性增
RPM 型 429:   不动 sem，收紧令牌桶速率（对称小 AIMD，见下）
5xx/网络错误: 不减（非拥塞信号），交给提交前透明重试（§5.13）
```

- **延迟量纲（对 HiveMind 的有意偏离）**：HiveMind 用请求总时延，受输出长度混淆（长回答天然慢）；本方案流式请求以 **TTFT（首 token 时延）**为一级信号——反映上游排队/prefill 负载、与生成长度解耦；非流式退化为总时延。TTFT 样本来自 tap 抽头（§5.11），零额外成本。
- **采样口径**：每**逻辑请求**取一条 TTFT = 首次**成功**响应的首个 content token 字节时刻 − 放行时刻；Gate1 窗口内被重试掉的失败尝试、错误帧、429 响应一律不入样本（5xx 首字节极快，混入会压低均值、掩盖真实慢化——危险方向的偏差）。统计量用 **median**（均值被长尾污染），可加 p90 辅助；与 E4 watchdog 的 service_time 估计（P90）刻意不同——**L_target 管稳态判据（median），deadline 管尾防护（P90）**。
- **与 429 通道的稳态交互**：延迟通道是 429 通道的**补充而非替代**——乘性减仅在「延迟超标 **且** 队列积压增速为正」时触发（双条件门控）；延迟小幅超标但队列稳定/下降时只记日志容忍。否则两控制器指向不同工作点会互打架：延迟通道把 sem 压到低位、429=0 但吞吐腰斩，违背 §18/§1.4。E3-a/E3-e 通过标准据此分域（前者看 429 收敛、后者看纯延迟劣化收敛）。
- **L_target per-upstream 配置**（`aimd.latencyTargetMs`）：默认值来源——M9 先行给经验值（5 个流式小请求的 TTFT median，当天可得），E15 影子期再校准；HiveMind per-provider 形态（Anthropic 3000ms / OpenAI 2000ms）作参考起点。E3-e 的仿真判据不阻塞于 M9/E15：用 mock 相对基线（`latencyTargetMs = 1.5 × mock 基线 TTFT`）。
- 控制器持准入闸门直接引用（算出的整数并发直接 apply，杜绝"建议值没人消费"的断线状态）；扩容 `notify_all()` 唤醒等待者——两条均为 HiveMind 已实现机制的采纳，非本方案创新。
- SAGA 先行指标思想（排队时延增速/在途增速做 429 之前的降档信号）记为 P2 扩展项不进首版——延迟通道已补主盲区，避免过度设计。

`minC=1, maxC=配置上限(如 8)`，初始按经验填 4（容量探测 §29.4-13 上线后由探测值替代）。即使初始值猜错也自动收敛；容量轨迹全程留痕。E3-e 专项验收延迟通道（mock 纯延迟劣化不回 429 → sem 仍须收敛）。

**P2 实现现状（2026-10-09 接入）**：三通道已落地——`scheduler.ts` `_p2Signal()` 分发信号 + `aimd.ts` `AimdController`（TTFT median 入窗、`settlementMs` 惰性窗口结算、`recordBacklog()` 喂积压增速双条件）；速率域 429 委托令牌桶（F13，不动 sem）；sem 视图同步 `unit.sem.current = aimd.sem`（shadow 态恒 ∞ 只遥测）。

**429 归因规则**：RPM 型 429 一律给 sem 减半会误伤。归因依据：优先看上游 429 响应的 `Retry-After` / `X-RateLimit-*` 头（整窗边界、分钟级 Retry-After → 速率域；亚秒级/伴随并发提示 → 并发域）；无头时用启发式（令牌桶近期是否触底）兜底并留归因日志。P1 实现拍板启发式阈值：Retry-After ≤1.5s → 并发域（真实响应头形态待 M7 校准）。**佐证**：HiveMind 对 429 一律砍并发（无归因），在限速域 429 上会误伤并发上限——正是本归因设计要解决的问题（反例证据，E3-c 验收）。

**地基状态**：归因所依赖的响应头形态**尚未实测**——M1–M6 无一项抓过 429 响应头（M7 补此洞，§26）。反例警示：HiveMind 的 rate_limiter 明明解析 retry-after（`update_from_headers`）却仍对 429 一律减半——**「拿到头」≠「做归因」**；本方案的增量在决策规则与接线（E3-c 用 mock 双域 429 验证），但真实收益上限取决于 M7：若两家 429 普遍无头，归因退化为启发式（令牌桶触底信号）为主路径——机制仍优于一律减半，但差异化优势幅度收窄，届时如实降级表述。

**RPM 域对称小 AIMD（F13）**：速率域 429 时 `rate ← max(rate×0.5, floor)`；恢复按上游 Retry-After 给出的窗边界直接校准（有头时用头，无头时按观察到的 429 间隔估计）；轨迹同样留痕。E3-c 附带验收。

### 5.6 令牌桶（RPM 维度）

`rate = RPM/60`，突发 `burst = C`，与并发信号量串联（AND）。桶空则入队。速率参数的动态收敛见 §5.5 对称小 AIMD。**P2 已接入（2026-10-09）**：`scheduler.ts` `pump()` 落地原子双条件 `busy < sem.current && bucket.tryTake()`——先取队首再问资源，桶空时 item 原样退回队首（保留全部预算）；资源只在真正放行时消费（先熔断探测位后桶令牌，桶拒绝时 `releaseAcquire()` 归还探测位防 half-open 探针泄漏）；tick（250ms）兜底 pump 唤醒桶补币（时间驱动事件源，事件驱动 pump 覆盖不到）。

### 5.7 熔断器

60s 窗口失败率 > 50% → open 30s，期间请求直接排队不转发，防重试风暴打穿小容量 API。openMs 后 half-open 放单探针，探针成功恢复。参数可抄 HiveMind 默认（20 样本窗 / 50% 阈值 / 10s 冷却 / 半开单探针）；方向差异：HiveMind open 时 fail-closed（503 砸脸），本方案单用户本地场景**排队不转发**（fail-closed 于上游、fail-open 于用户），E3-d 验收。**P2 已实现（2026-10-09）**：`circuit-breaker.ts`（三态惰性翻转 + 时间窗/20 样本窗双上限 + 开闸最小样本 5 防单发误伤）+ `scheduler.ts` pump 闸门（open 排队不转发）+ `_p2Signal()` 成败反馈（ok→onSuccess；kill-timeout/5xx-final/gate2-broken→onFailure；429 与 4xx 不反馈——负载与健康是两条通道，§5.13）。

### 5.8 多 upstream 调度：缓存亲和与 big.LITTLE

每个 upstream = 一个"CPU 插槽"：**独立的 sem + 独立 AIMD + 独立令牌桶 + 独立队列**（容量、限速、拥塞状态互不牵连）。

#### 5.8.1 同构多 CPU：缓存亲和性（CPU affinity）

场景：两家上游各 4 并发、能力相近。要求：随便分，但**绝不让一个会话的请求漂到另一家**——前缀缓存按账号侧存储（§16-5），跨家跳一次 = 冷缓存全价。

```
绑定规则（sticky routing）——分两档：

头档（A′-1，会话链 ID 可从请求头获得）：
  bindingKey = 会话链 ID
  新会话首次请求 → 按 power-of-two-choices 选最空闲的 upstream，记入绑定表
  后续请求      → 永远走绑定的 upstream（吃热缓存）
  解绑条件（仅二）：
    a) 绑定 upstream 熔断/不可用 → 迁移（记 CACHE_MIGRATE 事件，接受冷缓存代价）
    b) 人工改配置
  绑定表持久化于 pool.json，网关重启不丢

降级档（默认：前缀哈希亲和，512B 可配）：
  bindingKey = hash(请求 messages 前缀的前 N 字节)
  同一会话的连续请求前缀高度重叠 → 哈希自然聚合到同一 upstream
  滑动窗口匹配（最近 K 个前缀哈希 → upstream）兜底哈希漂移
```

- **有界负载**：哈希绑定可能让内容趋同的批量请求系统性偏斜到同一 upstream。对策：每 upstream 维护"已绑定前缀桶数"，哈希落桶时若目标显著超载（如 > 均值 1.25 倍），记录一次显式映射覆盖哈希——等价一致性哈希 + 有界负载（bounded loads），约 20 行。E6-b 验收疏散效果。
- **同质塌缩（F7）**：512B 前缀通常整个落在 system prompt 内——同工作区所有会话共享 AGENTS.md/系统提示 → 前缀哈希全同 → 全绑同一 upstream。有界负载能疏散，但显式映射覆盖的键仍是前缀类——**粒度是"类"不是"会话"**，不达标前加盐打散（E6-b 给数据）。
- **子代理继承表述修正（F7）**：不存在"子代理近似继承父绑定"——one-shot 子代理有自己的 system prompt（任务指令在前），前 512B 大概率是子代理模板；且缓存看的是**绝对前缀**，父与子从字节 ~0 就不同，本就没有可共享的上游缓存。正确表述：**子代理自身多轮亲和成立、跨代继承不成立（降级档）**；头档下 session-chain 继承仍成立（有真会话 id）。M3 抓包子代理 prompt 实测定案。
- **负载余量阈值（SAGA 借鉴）**：亲和路由配 θ=0.8——缓存命中最优 upstream 但其 load ≥ 0.8 时改派最空者，防亲和造成热点（SAGA 实测 θ∈[0.6,0.95] 均稳健）。
- 负载均衡发生在"绑定建立"时而非每请求：power-of-two-choices 已足够，比每请求 least-loaded 少一次调度抖动。
- 效果断言：稳态下缓存迁移次数 ≈ 0；`CACHE_MIGRATE` 只允许在故障日志里出现。
- **键面继承链定版（⑮，2026-10-25 注记定版）**：TS 版配置里亲和参数**全部在 `pools.<id>` 池级**（`affinity`/`prefixBytes`/`loadMargin`/`boundedLoad`，缺省 512 / 0.8 / 1.25 = `pool.ts` `DEFAULT_PREFIX_BYTES`/`DEFAULT_LOAD_MARGIN`/`DEFAULT_BOUNDED_LOAD` 常量）；顶层 `routing` 收窄为 `escalateAfterRetries`/`workStealMaxShare` 两键，**顶层→池级无继承路径**（旧 JS 版顶层亲和键 `affinity`/`prefixBytes`/`balance`/`loadMargin`/`boundedLoad` 已废，池级值即常量缺省同源）。本节旧文如出现顶层亲和键表述，以 §14.1 键面为准。

#### 5.8.2 异构多 CPU：big.LITTLE 大小核

场景：模型 A 能力强于模型 B。大核 = 强模型（贵、慢、可能并发低），小核 = 弱模型（便宜、快、并发高）。

**路由决策（三级，从粗到细）**：

1. **类型路由（默认策略）**：请求自带角色标签——主会话/continuable 子代理 → big；one-shot 批量子代理、workflow 扇出项 → little。零成本静态分派，覆盖 80% 场景。落地载体即 A′-2 的按角色拆路由（§5.4）。
2. **显式路由（模型自选）**：dsh `subagent` 的 `modelSelectionSettings` 本就暴露 `provider/model/reasoning_effort`——模型判断任务难，可点名大核（提示层纪律："拆分出的机械小任务用 little，综合判断类用 big"）。
3. **反馈升级（任务迁移）**：网关侧升级入口只有一个——**逻辑请求在 little 上经 Gateway 重试通道失败 ≥`escalateAfterRetries`（默认 2）次时，将该请求一次性改派 big upstream 重发**（换 upstream 重发而非换模型：升级的是路由；`modelSelectionSettings` 是 spawn 时定的初始池选择，运行时不可改，二者不冲突——spawn 选初始池，网关只对运行时失败做迁移）。**计数口径**：按 §5.13 Gate1 的**失败尝试次数**计——因「429 不走重试通道」（§5.13），429 排队不计入本阈值（429 由排队/归因路径处理，不触发跨池迁移）。绑定随之迁移（记 CACHE_MIGRATE，接受冷缓存代价）；优先级 +1；单向升级**不做降级**。「输出被质量校验打回」属模型层判断——由模型经 modelSelectionSettings 显式重发到 big（即本档 2 的显式路由），**不是**网关自动升级的入口。容量探测（§29.4-13）的探测请求走被探测 upstream 自己的池与桶，与 big/little 分派无关。

**大核拆解小核执行**：由提示层 + workflow 落地——大核在主会话规划拆解，workflow 脚本把简单子项 fan-out 给 `provider=little` 的子代理，结果回大核汇总。调度器侧配合：little 池更大 `queueMax` 与更快 watchdog，big 池高优先级低延迟。

**异步对称性保护**：big 求质量——big 队列超阈值时不甩给 little（质量红线），只做背压提示；little 求吞吐——`qualityTolerant:true` 的 batch 请求在 big 空闲而 little 拥堵时**借用** big 插槽。借用语义：**per-request 一次性借用**（该请求借一次、不改绑定、不形成持续通道）；「big 空闲」判据 = big 队列为空 **且** 借用后 big 在途 < sem（不挤占 big 自身准入）；借用并发上限 `workStealMaxShare`（默认 0.25 × big 容量，取整规则 `max(1, floor(share × C_big))`——C_big=4 时上限 1，C_big 较小（如 2）时仍保底 1）——防形成侵蚀 §18 big 交互延迟承诺的常驻 batch 通道。

**与缓存亲和的交互**：绑定键是 `(class 内具体 upstream, 会话链)`。反馈升级必然跨 upstream——显式接受冷缓存代价的迁移（记 `CACHE_MIGRATE`）；升级发生在"小核已失败"之后，冷缓存成本远小于继续浪费的重试成本。

#### 5.8.3 P2.5 实装注记（实现级拍板，落点 `src/gateway/pool.ts` PoolManager）

- **绑定键**：session-chain 档 `sess:<头原文>`（缺头降前缀档）；prefix 档 `pfx:<sha256(JSON.stringify(messages) 前 prefixBytes 字节) 前 16 hex>`；messages 非数组/序列化失败 → `pfx:null`（**不绑定**，每请求现选）。
- **会话盐子键**：prefix 类带会话头时绑定键恒落 `pfx:<hash>:sess:<sid>`（每会话独立绑定）——盐子键的**存在**不随热类翻转，热类只决定**新键的放置**走 pow2 还是类哈希 T；这样热类→常温翻转不会把既有会话再路由（防 CACHE_MIGRATE 风暴）。
- **类温度（hot）评估在每次路由**，不止放置时——绑定命中会短路放置，只评估放置会让塌缩类永远无法转热（E6-b 失效）。滞回：share > boundedLoad×均值 → hot；share ≤ 均值 → 解除。
- **θ 检查作用对象**：当选成员的瞬时负载 = busy+queue（槽量纲）≥ loadMargin × sem.current → 改派池内最空成员；对类哈希初选与 pow2 当选者通用（§5.8.1「缓存命中最优 upstream 但 load ≥ 0.8 时改派最空者」的字面语义）。
- **放置候选 = 可用成员**（熔断 open / 不在注册表者排除；全不可用才回退全表）——否则 unbound-failover 重放置可能再选中故障成员。
- **CACHE_MIGRATE 计数口径（定版）**：仅三类——`unbound-failover`（绑定成员熔断/不在注册表）、`drift`（同 sid 后续请求换成员；一次请求可同时命中两类，各计一次）、`escalate`。**首次绑定/热类疏散/pow2 新放置一律不计数**——E6-b 之后稳态零迁移断言才成立。事件 `cache_migrate` 载荷 `{t, pool, key8, from, to, why}`。
- **反馈升级**：runScheduled 中 final-error 且 `r.attempt`（Gate1 失败尝试数）≥ escalateAfterRetries、当前成员属 little 池且存在可用 big 池 → 换 big 成员重发（prio 提 'high'、单向、绑定随迁到 big 池）；429 吸收/park 不进该分支。
- **work-steal**：`x-agentos-priority: batch` + `x-agentos-quality-tolerant: 1` + 所属池 class='little' 且池总队长 ≥ 池总 sem + 某 big 池全员队列空且存在 busy<sem 成员 + 借用并发 < max(1, floor(workStealMaxShare × C_big))；借用离场即还额度，不写绑定、不计迁移。
- **类型路由**：头 `x-agentos-pool` 显式点名池（合法才认，非法忽略走路径寻址）；路径 alias 命中池表同样走池。池分支 resolve 先于去重/身份合成（dedup 指纹用路由后成员 id）。
- **持久化**：`{version:1, bindings:[{k,member,t}]}` debounce 500ms 落 `logDir/<persistPath>`；boot 加载丢弃未知成员行；损坏/版本不匹配 → 丢全部以空表启动（stderr 留痕），**绝不拒启**。写失败仅告警。
- **stats**：`/scheduler/stats` 顶层 `affinity` 键 = `{cacheMigrate, pools:{<id>:{mode,bindings,hotClasses,members:{<m>:{bound,windowShare}}}}}`；E6 探测读 `affinity.cacheMigrate`（恒为数字）。

### 5.9 单例保证（全局性的前提）

"唯一全局闸门"必须由**单例**保证，不能靠假设单实例。反例推演：双 dsh 实例（双窗口/双 profile）下，若第二个网关 +1 换端口（8391→8392）启动，会出现两个独立调度器——合并并发 2C、AIMD 各自为政、429 风暴原样回归，且**两个网关的健康检查都是绿的**：无告警的静默失效，正是本方案要消灭的问题换了形态复活。

规则：
- 插件启动监听前**先探活**目标端口：
  - 应答方是本方案网关（health 端点 + 版本兼容）→ **转客户端模式**：不自建监听，复用既有网关，doctor 登记双归属；
  - 探活失败（死端口 / 异己进程）→ **告警并拒绝接管**，绝不 +1 换端口；
- **TOCTOU（F4）**：双窗口并发冷启动时两插件同时 probe（都空）→ 同时 listen → 一胜一败。败者拿到 EADDRINUSE——这不等于"探活失败"，正确语义是**带重试地二次探活**（如 5×100ms，等胜者 health 起来）→ 识别为本方案网关则转客户端模式。E2-c 场景②专项验收；P1 已实测（双实例第二转 client 模式并留审计）；
- standalone 模式沿用同一探活仲裁（health 探测 + EADDRINUSE 二次探活，与 §5.9 插件态同语义；实现无 lock 文件）；
- doctor / sentinel 核对"网关实例数"，>1 即红灯。

### 5.10 未知端点默认直通

dsh provider 除 `/v1/chat/completions` 外还可能请求 `/v1/models`、embeddings、用量查询等。网关对未识别路径一律**默认直通转发**——不占 slot、不排队、不计数，仅审计记录。若返回 404，接管 baseURL 后 dsh 相关功能会**静默坏**且极难归因（症状出现在别处，根因在网关）。直通路径清单进 doctor 报告，作为"新端点是否需要纳入调度"的发现信号。E2-d 验收。

### 5.11 响应旁路抽头（tap）与白名单注入（F2 定版，M1/M2 实测支撑）

**用途**：预算管理、usage 对账、缓存遥测（C10）的共同数据源。

**M1 实测结论（DeepSeek + 智谱两家）**：
1. **两家 usage 均默认必交付**（流式、非流式都给，`include_usage` 开关无实质差异）→ 对这两家，网关抽头是**纯旁路**即可拿到数据，无需注入；
2. **注入有雷**：DeepSeek 对**非流式**请求携带 `stream_options` 直接 **HTTP 400**（`stream_options should be set along with stream = true`）。任何白名单注入逻辑必须前置 `stream === true` 条件；更优解是对这两家干脆不注入（P1 实现默认 off，M2 白名单为空）；
3. **流式 usage 形态与 OpenAI 官方规范不同**：两家都不是"[DONE] 前发一个空 choices 的 usage chunk"，而是把 usage 附在带 `finish_reason` 的末 content chunk 上（choices 非空）——抽头解析器必须兼容两种形态，"无 usage"降级为可告警的 `usage_absent` 而非崩溃；
4. **字段适配层**：DeepSeek 用自有扁平 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` / `prompt_tokens_details.cached_tokens`；智谱用 OpenAI 风格 `prompt_tokens_details.cached_tokens` 且无逐 token 缓存命中字段——记账/缓存遥测需统一映射。

**M2 实测结论**：同前缀热命中 768 tokens，注入 `stream_options.include_usage=true`（前置 stream=true）后仍 768，完全一致 → **"messages 冻结 + 字段白名单注入"安全，透传红线可放宽**（F2 修订成立）。

**设计落点**：SSE 旁路解析 usage / `prompt_cache_hit_tokens` / TTFT（零改动透传路径上旁挂，P1 已实现 `SseTap`，上游请求强制 `accept-encoding: identity` 为前提）；`usageInjection: auto|off` 配置（auto = 仅对 M2 验证过的上游开，且仅流式请求）；数据进事件总线（§29.4-1/§29.4-2 的 P8 项：预算管理与 usage 对账共用此数据源）。

### 5.12 错误语义映射与 retry 协调（F6/F10 定版，新模块 B5）

**问题（F6）**：QUEUE_TIMEOUT / BACKPRESSURE / CIRCUIT_OPEN / drain 期拒绝返回什么状态码？dsh-llm-retry 的 retryableCodes（RATE_LIMIT/TRANSPORT/TIMEOUT）看到什么就做什么——映射错一格，要么本该排队的被无脑重试（BACKPRESSURE 被重试 = 绕过 queueMax 语义），要么本该重发的被当致命错误终结会话。这张表是**网关与 dsh 之间的显式契约**，E11 逐格实测填满：

| 网关错误 | HTTP 映射 | 预期 dsh 行为 | 语义要点 |
|---|---|---|---|
| `QUEUE_TIMEOUT`（自适应 deadline 触顶） | 503 + 机器可读码头 | retry 自动重发（retryableCodes 含 TIMEOUT/RATE_LIMIT） | 重发后由指纹回声窗口提级（见下） |
| `ADMISSION_TIMEOUT`（T1 硬顶） | 503 + Retry-After | 同 QUEUE_TIMEOUT 路径 | queueHardCapMs 硬顶（从到达起算的排队+桶等待总硬顶，§5.2；不覆盖在途；高-2 批由 deadlineMs 拆分更名） |
| `BACKPRESSURE`（队列满） | 429 + 结构化 body（附队列长度/预计等待） | **不被无脑重试**（否则 queueMax 失去意义），结构化错误给到模型促分批 | 映射须让 retry 放弃、模型可见 |
| `CIRCUIT_OPEN` | 503 + Retry-After = openMs 剩余 | 等待后重试 | —（**行定版回收 2026-10-24**：实现取「open 排队不转发」形态，见上方注记与 §5.7） |
| drain 期新请求（F10） | 503 + Retry-After ≥ 剩余排水秒数 | 退避自然对齐重启窗口 | 不能排队（队列已冻结）、不能挂到自适应 deadline 上等死 |
| 吸收上限后的 429（F6） | 429 + Retry-After = 冷却剩余 | 按头等待重试 | 网关内部吸收 429 重排队有**次数上限（默认 2 次）**，防无限内部循环到 deadline |
| `GATEWAY_DISABLED`（v0.12.0 管理开关） | 503 + X-AgentOS-Error 码头 | 立即放弃重发（管理语义，重发只会再吃 503） | off 只拒**新**调度请求、在途跑完、可逆不关端口（与 DRAIN 停机态的区别）；三口同断=面板按钮+tasks/action+admin 热切键 `gateway.enabled` |

> **Gate1 耗尽的返回形态（2026-10-15 定版，E11 格 7 前置裁决）**：上游**持续 5xx** 打满 Gate1 尝试后，网关**不发合成错误帧**，而是把**末个上游 5xx 原样透传**给 dsh（保留上游错误体供模型侧诊断；审计行 `outcome=ok status=<5xx>` 里的 status 才是判读位）。理由：① 本表（冻结契约）本就无 Gate1 耗尽行，「502 GATE1_EXHAUSTED」是实现内部表衍生的幻影预期；② ≤6 不变量的判据是 **mock 自报尝试数**（§23 纪律 2），与响应形态无关，透传形态下 dsh 按 5xx 家族的自身 retryableCodes 行为，两种取值（重发/放弃）都落在 ≤6 内；③ **抛出形态**（传输层耗尽，无上游响应可透传）仍发 `502 GATE1_EXHAUSTED` 帧（X-AgentOS-Error 码头）——契约码保留给「无信息可透传」的场景。实现侧同步：`ERROR_CONTRACT.GATE1_EXHAUSTED` 与 `FRAME_STATUS` 统一 502（原 504 死元数据废除）、`FRAME_STATUS.PRIMITIVE_BROKEN` 500→502 对齐 §6.4「记账按 502 归档」。
>
> **两行契约的可达性定版（2026-10-24 高-2 专项批落地，替代 2026-10-21 死路径注记）**：① `ADMISSION_TIMEOUT` 行**恢复可达**——网关准入 race 已删除（race 超时交还调度核裁决：等待终点 = 调度核 watchdog，深队列成员自适应 deadline 估计越 T1 → 503 ADMISSION_TIMEOUT + Retry-After），E11 格 2 判据恢复本行；② `CIRCUIT_OPEN` 行**定版回收**——§5.7「open 排队不转发、fail-closed 于上游 / fail-open 于用户」维持，全树无 throw 点且不新造 throw 路径，open 态排队者由调度核 watchdog 收成 QUEUE_TIMEOUT/ADMISSION_TIMEOUT，E11 格 4 判据定版为 503 QUEUE_TIMEOUT +「open 窗内 mock ≈0」。

**端到端总尝试不变量（A 项）**：任一逻辑请求的 upstream 总尝试次数 **≤ 6**（`retry.maxTotalAttempts` 机检硬顶，normalizeConfig 拒启），两个乘数由配置显式给定：`retry.gate1MaxAttempts`——**Gate1 域总尝试上限，非「重试次数」**（2026-10-25 定版，§29.5-③；缺省 2 ⇒ 单次 dsh 派发内最多 2 次上游尝试，§5.13）× `retry.dshMaxRetries`（dsh `retryPolicy.maxRetries` 的目标值，**默认 1** ⇒ dsh 侧共派发 2 次）；缺省算术 2×2=4，落在 ≤6 硬顶内。**算术护栏**：放宽任一乘数须同步重核 `maxTotalAttempts ≤ 6` 机检与 E11 判据，不允许只改一半。**计数口径（R2）**：**QUEUE_TIMEOUT / ADMISSION_TIMEOUT 的重发也计入同一上限**——它们同样是 dsh 侧重试、同样消耗上游尝试预算，只封"5xx 相乘"这一路会漏掉"排队失败 → dsh 重发 → 再排队失败"的第二条相乘路径；E11 注入持续 5xx **与持续排队失败**两种情况时都要逐格断言总尝试不超限。P1 实现：`normalizeConfig()` 拒绝违规配置 + selfcheck 机检。

**指纹回声窗口**："被排队 ≥X 秒失败的请求重试优先级 +1"——dsh 重发是新请求网关不认识，唯一可行实现是网关侧记近期排队超时请求的指纹（复用 §29.4-14 去重指纹），匹配的新到达提一级。**与总尝试不变量的关系**：回声窗口只改优先级、不豁免尝试计数——QUEUE_TIMEOUT 重发仍计入 ≤6。P1 实现拍板：60s 窗口；凡排队超时（QUEUE_TIMEOUT / ADMISSION_TIMEOUT，调度核 `timeout()` 统一记——高-2 批起该路径集成可达）即记（X 的精细值 E11 校准）。

**Retry-After × maxDelayMs（兼容性分析 spike ③ 附条件）**：dsh retry 对 ≤ maxDelayMs（默认 10s）的 Retry-After 直接按它等待；**> maxDelayMs 时 normal 模式放弃重试**。→ 网关 30s 级冷却窗口必须同步调大 provider `retryPolicy.maxDelayMs`，否则协调半途失效。M4 待实测量化。

### 5.13 透明重试与 SSE 双闸门（一等公民机制，P1 已落地）

**地位依据**：HiveMind 消融实证（论文表 10）——仅准入 81.8% 失败、无重试 63.6% 失败、全家桶 0%，作者明写「admission control alone suffices is **disproved**」。这是目前唯一对「准入控制范式」的独立证伪证据，而本方案 §1 的核心承诺正建立在准入范式上。**排队只对「上游以 429 拒绝」有防御力**；ECONNRESET / 502 / 超时发生在已取得 slot、已转发之后，排队毫无帮助——HiveMind 动机案例（11 个 agent 死 3 个）正是这两类错误。

**公允辩护（为什么 81.8% 不直接迁移到本环境）**：HiveMind 的 mock agent 是 `max_retries=0, die_on_error=True`（零重试、首错即死）；本环境 dsh 自带 `dsh-llm-retry`（默认 5 次，TRANSPORT/TIMEOUT/RATE_LIMIT 可重试），基线远好于 81.8%。**但网关侧重试仍严格更优**，四个具体理由：
1. **slot 保持**：重试横跨整个重试生命周期、恰好释放一次——不重新排队（dsh 侧重试是新请求，从队尾重来）、不丢公平位、不与指纹回声窗口（§5.12）纠缠；
2. **信号集中**：Retry-After 作退避下限、>120s 硬限速直通（`passThroughAfterS`，HiveMind 实证形态）——在一个地方协调，不依赖 dsh 侧 maxDelayMs 配置正确；
3. **失败不可见性（Gate1 的独有价值）**：提交前错误对模型完全不可见——模型看不到工具错误就不会触发「整批重发」行为（§1 问题的放大器）；
4. **不消耗 dsh 重试预算**：dsh 的 5 次重试留给真正的网络级兜底，退避不与网关排队叠加。

**机制（与 §6 原子性完全兼容）**：
- **Gate1（提交前）**：上游给出 2xx + `text/event-stream`（非流式：完整响应）确认**之前**，绝不向客户端提交任何状态——此窗口内的 429/5xx/传输错误可安全重试（失败尝试由上游终止而非我方中断，不违原子性）。重试策略：`base×2^k ± 25% 抖动`、cap 30s、Retry-After 作下限、>120s 直通不重试、per-upstream 可配可重试码集与尝试上限（TS 键 `retry.gate1MaxAttempts` 缺省 2；per-upstream 落地口 `upstreams[].retry.maxRetries`——键名历史遗留，**语义同 Gate1 域总尝试数而非重试次数，2026-10-25 定版**，§14/§29.5-③）。
- **Gate2（提交后）**：已提交 SSE 状态后上游中途失败——**不可重试**（客户端已收到部分输出，重试 = 双倍计费），只发**一个终态 SSE error 帧**再关流（零帧 EOF 视为 bug——客户端无从区分「完成」与「断流」），记账按 502 归档——与 §6.4「原语异常终止」语义合一。
- **429 不走重试通道**：容量域 429 由排队消化（吸收上限 2 次后升级透传 + Retry-After，§5.12）；重试通道只管 5xx/传输/超时——两条通道职责正交，各吃各的信号。
- **重试尝试的排队/限速语义（R1——与 HiveMind 形态的有意背离）**：重试尝试**不重新入队、不重新等令牌桶**——重试发生在已持 slot 的原语窗口内，仅受「桶在前一次放行时可用」这一既有前提约束（§5.2 原子双条件）。**背离理由**：HiveMind 的每轮尝试都重新 `wait_if_throttled`（其 `_forward_with_retry` / 流式循环内均调用），在本方案的排队模型下会叠加出不可控的静默窗——最坏 120s（admission）+ 2×桶等待（各可达上百秒）+ 60s 退避 + TTFT > 300s 客户端空闲钟，**直接击穿 §18 的 210s 预算**。若某次重试在派发时发现桶不可用：**退回队首并保留全部剩余预算，不计入尝试次数**（等待成本记在 T1 而非重试次数上，避免"桶紧 → 重试耗尽 → 透传错误"的伪失败）。
- **P1 实现注**：`forwardWithRetry` 在 slot 内自旋重试；令牌桶接入（P2）后由 dispatch 兑现「桶不可用退队首不计尝试」。

**与 dsh 侧重试的相乘封顶（防"换通道的浪费"）**：网关 `gate1MaxAttempts=2`（Gate1 域 2 次尝试）× dsh 默认 maxRetries=5（6 次派发）= 最坏 **12 次上游尝试**——恰是本方案要消灭的浪费形态换了错误通道。分工条款：**网关负责争取恰好一次交付**（瞬态错误在 Gate1 窗口内消化）；**dsh 侧 maxRetries 在 P3 观察期后从默认 5 调至 1（= `dshMaxRetries`，§14——维持 ≤6 的唯一取值）**（§19 配套，只留网络级兜底）。端到端不变量：**任一逻辑请求的 upstream 总尝试 ≤ 6**（`retry.maxTotalAttempts` 机检硬顶；缺省 2 × (1+1) = 4，留有裕量），进 E11 契约表逐格实测。

**429 不走重试通道的显式 trade-off**：HiveMind 的可重试集合含 429，本方案让 429 走排队——排队是零计费等待、优于睡眠重发，选择本身正确；但代价要说透：**唯一被消融证明最强的原语（透明重试）恰好不管 429**，其消融证据不能直接背书 429 场景——429 场景的有效性由 E2-a（排队零 429）/E3（收敛）自证，不引用 HiveMind 背书。

**分期**：P1 落 Gate1/Gate2 提交纪律 + 基础提交前重试（max 2、固定退避）——它是转发路径的**结构属性**，后补代价高于首版内置（✅ 已实现）；P2 完整策略（抖动/下限/直通阈值/per-upstream 码集——落地口 `upstreams[].retry`，§14）；E7 扩展验收 Gate2 终态帧（需测试床补上游侧断流旋钮，§24.4）。

**本节与相邻章节的接口速查**：`retry.gate1MaxAttempts`=2（§14；**Gate1 域总尝试上限——2026-10-25 定版语义，非重试次数**）↔ 本节 Gate1 尝试数 2 ↔ §5.12 总尝试不变量 ≤6 的两个乘数之一（另一个是 `retry.dshMaxRetries`=1 ⇒ dsh 派发 2 次，缺省 2×2=4 ≤ 6）；`escalateAfterRetries`=2（§14）↔ **本节 Gate1 失败尝试计数**（429 不计入，见 §5.8.2-3）；`passThroughAfterS`=120 ↔ 本节 >120s 直通阈值。

## 6. 原子性原则：API 返回即原语

**准则**：已放行到真实 API 的请求是"原语操作"——从转发第一个字节起，到收到完整响应（流式：`[DONE]` 或连接正常关闭）为止**不接受任何中断**。中断信号（用户停止、会话中止、AIMD 降容）记为**待决信号（pendingSignal）**，原语完整返回后才处理。

OS 类比：系统调用不可重入，信号在 syscall 返回点交付。

### 6.1 实现规则

```
forward(req):
  slot 已取得 → 连接上游 → 逐块 pipe 给客户端（不缓冲整响应）
  期间收到 abort/stop/超时:
    不 abort 上游连接，不中断 pipe，只标记 pendingSignal
  响应完整到达:
    sem.release() → 处理 pendingSignal:
      - 用户已停止 → 规范 cancel 收尾，保留已收到的 usage
      - 会话已销毁 → 丢弃转发（usage/日志仍记账）
      - AIMD 触发  → 下一轮 pump() 前生效，不影响本请求
```

**最易写错的一行（E7-a 专项）**：客户端中途断开时，Node fetch pipe 的默认行为倾向 abort 上游——必须显式写"断开后继续 drain 上游"，否则 §6 整体失效。P1 已实现（`proxy.js` `clientGone` 继续 drain）。

### 6.2 为什么这条原则是对的

1. **计费刚性**：开始推理即计费，掐断省不了钱还作废已产出输出——纯亏（E1 实测的 600 tokens 浪费正是"受理后被掐断"的形态）。
2. **缓存收益**：DeepSeek 在"模型输出结束位置"落盘缓存单元；拦腰掐断凑不出完整落盘点。**让原语跑完 = 保住缓存**（M6 实测：原样重发稳定 HIT）。
3. **语义完整**：半截 tool_call JSON 是残缺原语，比等它跑完更容易出错。
4. **可预测性**：降容/熔断只作用于"准入"，永不作用于"在途"——在途集合单调收敛。

### 6.3 唯一例外

`killAfterMs`（默认 10 分钟，per-upstream 可覆盖）：超硬上限视为上游故障，允许断开按上游错误处理。这是 watchdog，不是中断。

### 6.4 原语的异常终止（上游侧中断，Gate2 语义）

§6.1 只定义了「客户端中断 → 继续 drain 上游」；未定义「**上游自己死了**」（连接重置 / 中途 5xx / 流断）如何收场。定版：原语异常终止 ≠ 可中断例外——我方从未主动中断，但必须收尾：
- **已提交 SSE 状态**（Gate2 之后）：向客户端发**一个终态 error 帧**再关流（绝不静默 EOF）；已收到的部分 usage 照常入账；slot 正常释放；
- **未提交状态**（Gate1 窗口内）：按可重试错误处理（§5.13 重试或结构化错误返回），客户端零感知；
- 审计日志记 `PRIMITIVE_BROKEN`（请求 id × 已收字节 × 预估已计费），进 usage 对账（§29.4-4）。

## 7. 死锁与饿死防护

dsh 上游"拒绝不排队"正是为防死锁（父代理占槽等子代理、子代理排队等槽），本方案用排队就必须补上防护：

1. **watchdog 兜底（第一道防线，不依赖元数据，必做）**：排队超自适应 deadline（§5.2）必有一个出循环，返回结构化 `QUEUE_TIMEOUT`——失败廉价（没打 API，零 token；再入队 +1 优先级即恢复）。
2. **准入上限本身防死锁（结构性防线，必做）**：`queueMax`（64）+ `maxActiveSubagents ≈ C+2` 联合保证等待者数量有界——即使出现"父占槽等子、子排队等槽"的环路，watchdog 也会在时限内打破它。排队成本是时间，不是 token。
3. **优先级继承（增强项，依赖头档身份）**：子代理入队时声明 `parentSession`；若"slot 全被等待者占用、队列里有它们的被依赖者"，把被依赖子请求提到 high 并保证下一个 slot 给它——打断循环等待的形成。**身份降级档下本条整体不做**（网关拿不到 parentSession），由 1+2 兜底。
4. **熔断**（§5.7）防止重试风暴形成的资源自锁。
5. **饿死防护**（机制散在 §5.2，集中陈述）：低优先级 batch 靠**老化调度**防饿死（每 N 个 high 放行 1 个 batch）；单会话霸队靠 **per-identity 轮询**防饿死；重试者靠「失败提一级」防永久垫底（§5.4）。E5 即本条与公平性的专项验收。

---

# 第三部分 资源子系统

## 8. 异步控制台接管（DMA 与中断模型）

**目标**：A 会话调用控制台后**不空转等待**——工具调用立刻返回"已受理"，控制台由插件全权托管，该会话的 LLM slot 立刻归还；完成后以"中断"把结果送回。**阶段 P4——内核+壳接线完成（内核 2026-10-10，`lib/console/`，225 断言；壳接线 2026-10-11：console_* 工具注册、onComplete→steer 回投（v4 source `plugin:dsh-plugin-agentos`）、session/disposed 级联杀壳已挂；E13 正式验收需真 dsh）**。

### 8.1 三种执行模式

| 模式 | 语义 | OS 类比 |
|---|---|---|
| `sync`（默认保留） | 短命令（<10s 预期）：现状不变 | 同步 syscall |
| `async` | 立即返回 `jobId`，后台托管执行 | 异步 I/O / DMA 发起 |
| `async + notify` | 完成时向发起会话注入结果消息（steer/续轮） | 中断 + ISR |

### 8.2 托管细节

- **持久 shell**：每（会话 × 控制台名）一个常驻 pwsh/bash，cwd/环境变量跨命令保持。
- **输出捕获**：全量落盘 `jobs/<id>.log`（轮转；v0.21.0 起落 logDir/console-jobs，原 mem scratch seam 随 §9 移除）；工具返回只带尾部 N 行 + 路径；`console_status(jobId, since)` 增量读取。
- **编码/退出码**：Windows 强制 UTF-8 输出管道；超时先 Ctrl+C 优雅再 kill。
- **生命周期**：结果保留期 **23h（F11：严格短于 scratch TTL 24h）**——两者同为 24h 会造成"通知说结果还在、去读已被 GC"的边界竞态；会话销毁 → 其托管 shell 级联 kill（防僵尸）。
- **孤儿 shell 收割（F9）**：dsh 崩溃/被杀时没有销毁事件，常驻 shell 直接变僵尸。修订：持久 shell 启动即登记 PID 台账（`shells.json`），网关/插件启动时扫台账杀非存活会话的进程（与 §9.3-7 孤儿页回收同一机制，模块 C8）。E13-⑤ 验收。
- **归档互锁（F12 定上限）**：`workspace/session-activity` 门控可让"我有在途 job"阻止会话归档（兼容性分析发现的增强机会），但需最大阻塞窗（如 10min，可配）——超时 kill job + 结果落盘保留 + 日志降级（不 steer）；job 完成时会话已归档则 steer 无处投递，同样降级。E13-⑥ 验收。
- **资源池化**：控制台是本地资源不占 LLM 信号量，但单独设池（如并发 6，防打满磁盘/CPU）。**调度器抽象为"资源池"，LLM 与 console 只是两个池**。

### 8.3 中断投递

完成事件 → 插件向会话注入 `jobId + 退出码 + 尾部输出` → A 的下一 LLM 轮拿到结果继续（`agent.steer(msg)` idle 时开新轮 / `agent.followup(msg)` 排队，兼容性分析 #4 实证）。若 A 正有在途原语（§6），投递自动顺延——与原子性天然兼容。

## 9. ~~内存控制模块（工作区即 RAM）~~（v0.21.0 移除，见顶部横幅）

## 10. 任务管理器

OS 类比：任务管理器/进程表。**阶段 P5——内核+壳接线完成（2026-10-11，`lib/taskmgr/` 聚合/差量/红灯/SSE 路由 41 断言 + `lib/client.js` 右侧栏面板 47 断言 + 壳层 1s 刷新循环与 `/agentos/tasks*` 路由挂载；行点击跳转依赖的会话路由 API 与中断动作的 §6 pendingSignal 语义接线待 E13 真机核验）**。

> **v0.13.0 可视化重设计（2026-10-25）**：面板推倒重写为三 tab（**概览/会话/设置**，Windows
> 任务管理器隐喻）。① **处理器卡**：核心矩阵 = 网关并发信号量 slot 逐核可视化（忙/闲填充 +
> 绑定会话 + 该会话 tok/s；AIMD 降容/扩容徽章，扩容核虚线）+ 利用率滚动图（canvas 双轴 1s
> 采样）+ 三队列卡（high/normal/batch 深度）。② **tok/s 数据链**：wire additive 增
> `TaskRow.tokensTotal`（身份台账 input+output 累计）与 `totals.queues`/`totals.upstreams`；
> 速率 = 客户端 1s 采样滑动窗口差分（`createRateEngine`：平峰样本入环、累计回退重立基线防负
> 贡献、5×窗口回收），宿主不做速率统计——与 CPU jiffies/用户态差分同构。核心分配 `planCores`
> 用 **slotUsed 真实口径**（console job 不占 LLM slot）。③ **设置页**（localStorage
> `dsh-plugin-agentos.settings.v1`）：tok/s 窗口/图表历史/核心列数/动画 + 网关与七子模块开关
> + 处理器信息只读卡（`/agentos/status` additive 增 `gatewayConfig`）；并发数当时无热切键（v0.18.0 起有：admin 键 `gateway.concurrency`，面板「核心数」热切行），改动
> 走 profile 配置重启。④ **归档会话不进任何视图**（ghost 过滤无条件化，「已结束」开关删除）。
> ⑤ **identities 接线 bug 修复**（v0.7.0 重建以来）：壳层原样透传 `/scheduler/stats`，而顶层
> `identities` 是台账快照 `{modes, top, tracked}` 非 Record ⇒ per-row 在途/排队恒 0；新增
> `taskmgr/normalize.ts` 归一化（top[] 摊平 + `identityTokens`，防御式全收敛不抛）。

> **v0.16.0 观测口径修正批（2026-10-31，真机十并发实证 150/150 ok 窗口；§29.5-㉕）**：
> 两个面板显示失真——**A 队列深度混叠**：`totals.queues` 是 1Hz 点采样，而 queuedMs
> 中位 1.42s/p90 5.97s 的排队尖峰几乎全部落在两次采样之间（真峰 9，面板只见 2-3）；
> **B tok/s 虚高 10×**：`tokensTotal = input+output` 把 prompt 摄入（≈9× 于 output）算进
> 差分（面板 1657 vs 真实生成 167）。**修法（wire 全 additive）**：① 调度核 Unit 秒桶环形
> （3×1s）在 pushItem 记录队列深度/「在途+等待」压力的区间峰值——队列深度只在入队时
> 增长故 push 瞬间即精确；**读取不消费**（statsSnapshot 多读者：/scheduler/stats、/health、
> memberRecords 路由决策——复位语义会互相偷峰值，衰减靠环形过期）；wire 透出
> `upstreams.queuesPeak/pressurePeak` → `totals.queuesPeak/pressurePeak`；面板队列卡
> 「在途 X ＋ 等待 Y（峰值 Z）」+ 峰值行（本次开启以来 max，点击复位）。② usage 收尾
> 一次性落账 ⇒ 逐秒真实生成速率原理上不可得（用户拍板接受数学拟合）：宿主 per-upstream
> 维护 **EMA(output÷serviceMs)**（α=0.25，v0.14.3 请求级 serviceMs 采样供数）透出
> `estOutputTokPerSecPerSlot(+Samples/SampledAt)`，聚合 busy 加权平均；台账/identityTokens/
> TaskRow additive 拆 `tokensOutputTotal`（生成）/`inputTokensTotal`（摄入）两列；客户端
> headline = EMA×当前在途（新鲜样本 ≤120s 优先）→ 池级 output 窗口差分兜底，摄入单列
> 副线，空闲两路归零。

### 10.1 数据源（全部复用 dsh 既有能力，事件驱动不轮询）

| 数据 | 来源 |
|---|---|
| 会话列表与状态 | `ctx.sessionQuery.listSessions()` + `ctx.agents.list()/roots()`（status running/idle） |
| 子代理树（父子关系、模式、live 状态） | `dsh-subagent` ownership graph（AgentRegistry `isOwnedBy`/owner 字段 + session header 的 parentSession/delegationDepth 重建） |
| 在途请求、排队数、容量（AIMD 轨迹） | 网关 `GET /scheduler/stats` |
| console job | §8 job 表 |

### 10.2 呈现与交互（F5 修订：按身份档分级渲染）

- **形态**：dsh 插件（host 聚合 + 客户端 UI slot 渲染，`webServer.register` + slot 模式，image-tools/table-zoom 先例）。
- **行结构（v0.12.0 可视化批：卡片化）**：每会话一张卡——行1 状态 chip + 标题（`session/title` 折叠，wire `TaskRow.title`）+ 阻塞徽章；行2 工作区徽章（`header.cwd` basename，wire `TaskRow.workspace`，tooltip 全路径）+ 短会话 id（`#前8位`，等宽，全量 id 在 tooltip）+ 子代理数；行3 在途│排队│slot占用条│最近token；行4 管理动作。**人读三要素 = 标题/工作区/短 id**——旧版唯一显示名 `header.title` 在 v4 会话格式里根本不存在（title 走 `session/title` 事件折叠，壳层 `readTitleSnapshots` 批量取 + 60s 缓存 + 负缓存 + 单批 32 上限 + fail-open），旧面板实际全是 `#id8` 无法分辨。
- **状态细分（可视化批，客户端 sessionState）**：wire 状态+流量信号折算人读五态——**阻塞态**（§29.4-18 红灯在场）＞**运行态**（在途>0 或 agent running）＞**就绪态**（排队>0 且在途=0）＞**挂起态**（live agent 空闲）＞**已结束**（ghost，历史归档）；默认只看活跃四态（历史会话不再淹没面板；**「可附显已结束」开关已随 v0.13.0 移除——历史会话不进任何视图**）；排序按态权重；prefix/route 档归底部折叠区不参与过滤。**（UI 定名 = 运行态/就绪态/挂起态/阻塞态——0.19.0 用词标准化，2026-11-06 回写）**
- **分级渲染（F5）**：头档身份 → per-session 行 + 中断按钮；前缀类/路由档 → per-class/per-route 行，**中断按钮隐藏**（而非点了报错）；"结束子会话"动作不依赖网关身份（走 dsh 原生 interrupt），始终可用。
- **点击跳转**：行带 `sessionId` → 客户端路由切到该会话；子代理行 → 跳到父会话并定位对应 subagent 工具行。
- **管理动作**：`中断`（→ §6 pendingSignal 语义，绝不断在途原语）、`暂停受理`（该会话新请求降 batch，nice+10；0.19.0 定名，旧文「暂停准入」）、`结束子会话`（复用 subagent control interrupt；注意 authority 必须是 exact live ancestor agent——插件需借 `ctx.agents.get(父)` 句柄间接调用，兼容性分析 #11；0.19.0 定名，旧文「结束子代理」）。
- **限流可见性（SIGXCPU）**：请求被 `BACKPRESSURE`/`QUEUE_TIMEOUT` 拒绝时，除结构化错误外推一条"该会话被限流"事件——模型看到工具错误，用户看到面板红灯，双方信息对齐。
- **刷新**：**SSE** 差量推送（`webServer.register` 流路由 + `:ping` 注释帧心跳；**非 WebSocket**——实现取 SSE：比 registerUpgrade 简单、text/event-stream 直出，taskmgr/types.ts 头注定版）+ 1s 心跳兜底；无变化零流量；面板关闭零开销。

## 11. 可观测性（调度器的 top/htop）

- `GET /scheduler/stats`：busy、各队列长度、`sem.current`（AIMD 轨迹）、熔断状态、P50/P95 排队时长、驱逐/换出统计、**identityOf 当前档位**。**字段 schema 已随 P1 定版**（`statsSnapshot()`：`upstreams.<id>.busy/sem/queues/...`；鉴权口径：只读遥测无鉴权（与 JS 版一致），写操作才 loopback+Bearer，见 gateway.ts 路由注释）——E2 断言按此收紧，不再需要"容错提取"。
- **loop lag 自健康**（模块 C9；**v0.10.0 端点口径勘误——无独立 `/scheduler/self` HTTP 端点**，旧文系 JS 版旧形，与 §24.4 对齐）：loop lag 采样（SelfHealth 250ms 拍，P50/P95/P99）在进程内，经 health 端点 `self` 字段与 `/agentos/status` 暴露；C7 sentinel 的 loop-lag 核对自 v0.10.0 起读 health `self.p95`（旧实现读 `/scheduler/self` 恒 null → 恒 unknown → E8 阈值告警永不出的静默失效已修）；超标时产生"建议 standalone"事件。RSS/fd、chunk 处理耗时 warn 计数同进程内口径。
- ndjson 审计日志（每请求一行：排队时长/优先级/身份档/结果/容量变化/usage 旁路值；批量写 + 背压，不落 key）可回放画出：在途请求数曲线（应恒 ≤ sem.current）、排队时间分布、429 发生率（目标 ≈0）、缓存命中率。
- 缓存遥测（模块 C10）：per-upstream/per-identity-class 命中率与 CACHE_MIGRATE 计数时序；命中率骤降 = 亲和坏了或上游缓存策略变了（sentinel 告警源）。

---

# 第五部分 工程约束与 DSH 集成

## 12. 兼容性保证：原生接口规范与零干扰准则

**最高优先级准则：本插件不得导致任何其他插件失效，不得改变 dsh 原生行为；不需要改核心包、不需要 npm run patch 类补丁。**（兼容性分析 18 项逐条对照全部 ✅/⚠️ 已修订；原文档已并入本文，此处收录结论与修订。）

### 12.1 只走公开接口（禁止清单）

- ✅ 允许：工具注册（前缀命名空间 `mem_*`/`console_*`/`agentos_*`，**注意 dsh 工具注册表是平铺名字、无独立命名空间机制**——同层重名直接失败，前缀隔离靠纪律，doctor 重名检测必做）、`webServer.register` HTTP 路由（不在 web 认证墙内，插件自行鉴权）、客户端 UI slot、agent 生命周期事件监听、宿主 Config（`.volatile()` 字段自动表单；**volatile 只能标整个对象/整数组，不能标数组元素内部字段**——upstream 池表热更需整表 `.volatile()`）、skill 注入（标准 skill 目录）。
- ❌ 禁止：修改核心 bundle、monkey-patch 其他插件导出、复用/遮蔽原生工具名（不碰 `subagent`/`workflow`/`pwsh` 原名）、读写其他插件私有存储、依赖其他插件内部实现细节。

### 12.2 与既有 6 插件逐一核查（挂载前跑一遍，E14 验收）

| 既有插件 | 潜在交叉点 | 结论/对策 |
|---|---|---|
| `dsh-notify` | 系统提示注入通道 | 各注入各的段落，id 不冲突即可 |
| `dsh-plugin-dev-kb` | skill 数量 | 纯增项 |
| `dsh-plugin-image-tools` | 选择卡/工具名 | 无交叉 |
| `dsh-plugin-table-zoom` | 前端 DOM | 纯前端，无交叉 |
| `dsh-plugin-windows-guard` | 危险写命令拦截 | console 托管的命令同样过它的 pre-execute 拦截层（**不改它，配合它**——它就是 tools/pre-execute 钩子，天然拦所有工具） |
| `dsh-plugin-context-trim` | 注入门控 | 本方案系统提示段/skill 全部经标准通道注册，天然可被其门控（这本身是"全走标准通道"的设计验证）；本方案自身不实现任何门控 |

### 12.3 兼容性分析关键结论（18 项对照的要点摘录）

1. **baseURL 接管**：`llm-pi-ai` 的 `providers.<id>.baseURL` 改后**下一次请求即生效、无需重启**（M5 待实测复核）；协议选 `openai-completions`。
2. **网关端点**：必须 `POST {baseURL}/chat/completions`（SSE 流式）；可选 `GET {baseURL}/models`（GUI「获取模型」探测，失败可手动填模型，不阻断）。
3. **spike ① 部分成立 → A′ 路径**：pi-ai 路由 `headers` 是**每条路由的静态配置**，不能按会话动态变化；官方 attribution 头明确不含 session id。**例外：`dsh-llm-deepseek` 官方适配器每请求自动带 `x-deepseek-harness-session-id` 等头**——A′-1 走此路由可拿到会话链身份（代价：网关实现 Anthropic Messages 形状；角色仍不可见）；A′-2 按角色拆路由 + 静态头；B 档 prefix-hash 兜底（§5.4）。
4. **spike ② 通过**：事件（`session/created`/`session/disposed`/`agent/created`/`agent/disposed`/`agent/status`，dsh-notify 实证）+ 注入（`agent.steer`/`agent.followup`，经 `ctx.agents.get(sessionId)`）全部确认，§8/§9.3-3 设计无需改动。
5. **spike ③ 通过附条件**：尊重 Retry-After（≤ maxDelayMs 直接按它等待；**> 默认 10s 时 normal 模式放弃**）→ 必须调大 `retryPolicy.maxDelayMs` ≥ 网关最大冷却窗口（§5.12）。
6. **流式重试语义证实**：一次适配器调用=一次尝试；流中失败后重试**整单重发全量请求**，已收部分输出不提交不续传——"已开流的请求不可透明重试、重试即全量重新计费"成立，优雅停机缩窗确有必要。
7. **插件内起独立端口 HTTP server**：与宿主同进程完整 node，无禁止；风险自理（EADDRINUSE 自捕、自建鉴权、只绑 127.0.0.1）。
8. **优雅停机**：apply 返回 disposer，cordis fiber 销毁逆序清理**并等待异步 disposer 完成**——"停收新请求 → race([等在途, 30s]) → 关 listener"直接写进 disposer。
9. **同进程无进程级隔离**：cordis fiber 只隔离插件异常不隔离进程——网关内核必须防未捕获异常/同步阻塞拖垮宿主（unhandledRejection 兜底按"崩了不能拖死宿主"标准写），这使 standalone 形态（CLI 自托管，§13.4；⑩ 2026-10-25 定版：插件侧无开关）的优先级从"可选"提到"P1 就实现"。
10. **fail-open 失败模式二兜底成立**：网关死 → 连接拒绝 = TRANSPORT 错误 → llm-retry 按 retryableCodes 重试；"切回直连"只是改配置。
11. **dsh-schedule 是 per-session 提醒不是全局 cron**（§29.4-7 定时任务感知前需重新评估）。

### 12.4 降级与隔离（两种失败模式分开表述）

**失败模式一：网关进程活着，但调度子系统异常**（队列积压超阈值、内部错误率超限）：
- **fail-open**：自动跳过排队直接放行转发（宁超发不卡死），dsh 侧无感；告警进 doctor 与审计日志。E10 验收。
- 这是唯一能"自动"兜底的场景。P1 已实现（含 `SIM_FAULT=sched-error:1.0` 注入钩子）。

**失败模式二：网关进程死亡**（插件重载、dsh 重启、进程崩溃）：
- 死进程无法执行任何兜底逻辑——dsh provider 收到连接拒绝，请求直接失败，由 `dsh-llm-retry` 按 connection error 重试；**流式请求不可透明重试**（已收部分 stream 的重试 = 全量重新计费）。
- 兜底是**运维级**而非代码级：`agentos doctor` 探活告警"网关未运行，请切直连"，并提供一键切回脚本（把各 provider baseURL 改回直连）。拔掉插件同样只需改回 baseURL——对 dsh 的唯一"侵入"始终是配置级的。
- 长期缓解：§13.4 独立进程开关把网关生命周期与 dsh 解耦。

**自检命令**：`agentos doctor`——核对 baseURL 接管清单、网关健康与实例数、配额表、孤儿页/shell 台账、工具名冲突（重名检测）、端口占用状态、loop lag。

## 13. 与 DSH 的集成方式：插件形态

**部署形态已定：不搞独立常驻进程（默认），整套 Agent OS 以 dsh 插件实现**，按 `plugins/README.md` 规范落在本仓库，独立 git 仓库，进 profile 的 `dsh.profile.bundles`（cordis.patch.yml 自注册，严禁 profile 层重复 insert——历次启动事故直接教训）。

### 13.1 插件形态架构（一个插件，宿主/客户端两半）

实际仓库布局（**TS 版**，v0.6.0 起全面 TypeScript 化，`tsc -p tsconfig.json` → `dist/`；机制 ↔ 文件的逐条对照另见 [`设计说明.md`](设计说明.md)）：

```
dsh-plugin-agentos/
├── package.json            # peerDependencies: @deepseek-ai/dsh-llm（区间随 engines.dsh）+
│                           #   @deepseek-ai/schemastery（Config schema 官方化）；cordis peer/dev
│                           #   已删（2026-11-28 体检：全仓零 import）；devDependencies 钉宿主真版
│                           #   供测试；bin: agentos-gateway → dist/gateway/index.js；main → dist/index.js
├── cordis.patch.yml        # 自注册进 bundles；挂载态配置块（port/upstreams/logDir 等）
├── DESIGN.md / 设计说明.md / README.md / CHANGELOG.md / VERSION
├── agentos.config.json     # standalone CLI 示例配置（另有 .glm.json 变体）
├── src/                    # TypeScript 源码（编译产出 dist/，运行态不依赖 ts）
│   ├── gateway.ts          #   网关装配：normalizeConfig/defaultConfig（§14 键面）/单例探活
│   │                       #   （§5.9）/startGateway/VERSION 常量/管理面路由
│   ├── index.ts            #   插件壳：apply + buildSys 总接线（全子系统 fail-open）/
│   │                       #   mountOnService 服务晚激活（ctx.inject）/
│   │                       #   网关事件三桥/console＿＊ 工具注册/taskmgr 路由挂载
│   ├── scheduler.ts        #   信号量三队列/DRR/starve/aging/watchdog/自适应 deadline+豁免/
│   │                       #   T1 硬顶/429 吸收三态/pump/identityDispatchSnapshot/热切 appliers
│   ├── retry.ts            #   Gate1/Gate2 状态机 + 提交前重试策略（B7）
│   ├── proxy.ts            #   转发/流式双形态（isSse 真 pipe + maxResponseBytes，§5.2 实现注记；
│   │                       #   高-1 已清）/tap 抽头/pendingSignal
│   ├── routes.ts           #   路径寻址 + UpstreamRegistry（B6；§14.2 key 纪律）
│   ├── errors.ts           #   错误分类学 + 映射契约（B5）
│   ├── stats.ts            #   /scheduler/stats + 审计 ndjson + SelfHealth（C9）
│   ├── keys.ts             #   多 key 故障轮转（§29.4-15）
│   ├── aimd.ts / circuit.ts / tokenbucket.ts / upstream-policy.ts
│   ├── pool.ts / pool-persist.ts     # P2.5 池管理器（亲和绑定/big.LITTLE/work-steal）+ 持久化
│   ├── reconcile.ts / events.ts             # P8 数据内核（对账/事件总线；budget v0.21.0 移除）
│   ├── discipline.ts                 # AGENTS 纪律段（sentinel v0.21.0 移除）
│   ├── gateway/            #   网关子件：index.ts（standalone CLI 入口）/identity-ledger/
│   │                       #   cache-telemetry/usage-adapter/dedup/
│   │                       #   identity-ledger/usage-adapter/events
│   ├── console/            #   console 托管内核（§8：host/ledger/text/types）
│   ├── mem/                #   内存模块内核（§9：pool/types）
│   ├── taskmgr/            #   任务管理器数据面（§10：aggregate/delta/normalize/redlight/publisher/route）
│   ├── mix/                #   混合通道（v0.20.0，§13.5）：store（覆盖持久化+导入合并）/
│   │                       #   scheduler（per-upstream 信号量+绑定 TTL+auto 选源）/
│   │                       #   adapter（虚拟 provider，进程内委托 ctx.llm.stream）/types
│   ├── upstream-admin.ts   #   HTTP 直连 upstream 面板覆盖面（候选先验证后落内存；§14.2）
│   ├── tools/              #   console＿＊（两件）工具面 + steer 回投/
│   │                       #   归档互锁/GC 接线件（lifecycle.ts）
│   └── types.ts            #   全量类型与配置形状（GatewayConfig 等）
├── lib/client.js           # 客户端侧（免构建 ModuleLoader）：右侧栏 keyed-slot
│                           #   （sidebar.right.pane.tab）任务管理器面板（SSE 差量+红灯+中断）
├── scripts/
│   ├── selfcheck.mjs       #   15 项离线契约断言（含 ≤6 不变量机检）
│   ├── smoke-gateway.mjs   #   29 项集成断言（内嵌 mock 上游，场景 A–G）
│   ├── shell-check.mjs     #   21 项插件壳宿主接入断言（S1–S6，含服务晚激活）
│   ├── mix-shell-check.mjs #   23 项混合通道全链断言（注册/导入/热改/委托/晚挂急挂）
│   └── e-gates/            #   真机门套件：e11-cell（八格装配+采证）/e14-doctor（双基址）/
│                           #   m3-m8-pack/preflight + lib/（cells/doctor-core）
├── tests/                  # node:test 843 用例（60 文件，2026-11-06 实数）：sched/high2/
│                           #   midbatch/p2a–p2e/p4/p5/p5b/p8/policy/poolpersist/proxy/
│                           #   stats/telemetry/keys/wsgw/e-gates/gateway/identity/mix
└── dist/                   # tsc 产物（构建后生成；package.json main/bin 指向此处）
```

- **宿主/客户端通信**：host 经 `webServer.register` 挂自有 HTTP 路由（不在 web 认证墙内，插件自行鉴权），client bundle 经 slot 挂面板（image-tools 先例）。
- **工具注册**走 dsh 原生工具机制，自动享受权限闸门（tools/pre-execute 策略钩子）、context-trim 门控、工具展示层——零特殊通道。自定义工具默认不触发确认。
- **配置**用 dsh 0.2.0 的 Config schema（`.volatile()` 自动生成设置页表单）：端口、上游表（baseUrl/class/并发/retry 覆盖，**整表 volatile**）、路由策略、mem 配额、console 池——不再需要独立 gateway.config.json（§14 的 JSON 为逻辑结构，物理载体是插件 Config；standalone CLI 另接受 `--config` 文件）。
- **provider 接入**：dsh 各 provider 的 `baseURL` 指向 `http://127.0.0.1:8391/<upstreamId>/v1`（§5.1 路径寻址）；这是对 dsh 唯一的配置级"侵入"。

### 13.2 插件化的代价与对策（相对独立进程）

| 原独立进程的优点 | 插件化的对策 |
|---|---|
| dsh 重启/插件 HMR 不牵连网关 | 网关生命周期挂 cordis 插件 ctx：插件重载 = 网关重启。对策：① 启动后 sem 从保守值 1 AIMD 重爬升；② 绑定表/水位表落盘 `pool.json`，重启不丢；③ **优雅停机（graceful drain）**：dispose 钩子停准入新请求、等待在途原语最多 30s（per-upstream 可配，仅热重载场景有意义——dsh 整体退出时旧进程必死）再关 listener；④ 断流残余：未开始流式输出的排队请求可由 `dsh-llm-retry` 透明重发（前缀已落盘缓存，代价低）；**已输出部分的流式请求不可透明重试**——重试即全量重新计费，靠 ③ 缩窗 + 审计日志对账（usage 对账模块，P8）兜底。E9 验收 |
| 崩溃隔离（网关崩不死 dsh） | cordis 插件异常本就被 loader 隔离为单插件失效；fail-open 逻辑必须在**插件死前**把 baseURL 语义兜住；health 自检在 doctor 里告警 |
| **延迟隔离** | 同进程共享 Node event loop：流式 pipe、前缀哈希、ndjson 写盘的 CPU 开销直接占用 dsh 主 loop——fan-out 高峰可能造成 UI/工具调度周期性卡顿，归因困难（用户只见"dsh 变卡"）。对策：① 网关 CPU 路径设预算（单 chunk 处理 >4ms 记 warn）；② prefix-hash 只哈希前 512B（区分度足够，成本降 8 倍；**前缀哈希长度全文统一 512B、`affinity.prefixBytes` 可配**——F8 修正原 4096B/512B 不一致）；③ ndjson 批量写 + `setImmediate`；④ doctor 自测 loop lag，超阈值建议切 standalone。E8 量化验收 |
| 独立升级 | 插件独立仓库发版，dsh 不动；兼容闸门保证版本匹配 |
| 调试便利 | 插件日志直接进 dsh 日志流；stats 路由常驻，任务管理器即调试台 |

**净结论**：插件化牺牲的是"dsh 与网关的故障隔离"，换来零额外进程、统一配置、统一日志、随 profile 分发——对本机单用户场景默认正确；"重试自然重发"只覆盖未开流的请求，隔离损失由优雅停机缩窗 + §13.4 standalone 形态兜底（⑩ 定版：CLI 自托管，非插件内开关）。

### 13.3 准入层对齐

`subagent.maxActiveSubagents ≈ 初始 C + 2`；workflow 引擎 `maxConcurrentAgents` 一并对齐。注意对齐的是**配置的初始并发值**而非 AIMD 动态值——静态配置跟随动态值会造成配置抖动。

### 13.4 独立进程开关（性能隔离手段，P1 已实现）

插件内网关模块保持"零 dsh 依赖"设计（纯 Node HTTP + 调度逻辑，不 import cordis）——**内核逻辑与插件壳分离**（能在无 dsh 环境跑 = 测试床已实证的可测性）。standalone 形态：独立常驻 gateway 进程（`node dist/gateway/index.js --config agentos.config.json`，或 `npx agentos-gateway`；可用 Windows 计划任务/开机自启托管），与 dsh 生命周期彻底解耦；插件内则随宿主生命周期（**⑩ 2026-10-25 定版：`gateway.standalone` 接管开关不复存在——standalone = CLI 自托管形态，插件侧无开关无此键，本文不留「待实现开关」**）。适用场景：频繁调试插件本体、对断流残余风险零容忍、**或 fan-out 高峰下事件循环税显著时（性能隔离出口）**。standalone 模式防双活沿用同一探活仲裁（health 探测 + EADDRINUSE 二次探活，§5.9；实现无 lock 文件）；doctor 探活两种模式都覆盖。

### 13.5 混合通道（mix，v0.20.0；本节为 2026-11-06 总校验批补写——此前 DESIGN 对该子系统零覆盖）

**定位**：虚拟 provider `agentos-mix`（`ctx.llm.registerAdapter` 注册，模型选择器自动出现「AgentOS 混合通道」分组），把 dsh 已配置的模型 provider 导入为可调度上游。执行 = **进程内委托 `ctx.llm.stream`**（仅改写 provider/model，其余字段原样透传）——协议转换、key resolve、重试全复用 dsh 既有链路（pi-ai adapter 直连真上游），本插件不经手 key（§14.2 密文纪律的加强版：连「能经手」都没有）。

**依赖注记（全文唯一破例）**：`dependencies: @deepseek-ai/dsh-llm`（与宿主 dsh 同版本精确锁）；**动态 import + 缺席 fail-open**——包不可解析时混合通道禁用、其余子系统不受影响；**网关面（§5–§12）仍零运行时依赖**（仅 `node:` 内置模块）。§3/§5 的「零依赖」表述一律按此两分法理解。

**三模块组成**（`src/mix/`）：
- **store**：`<logDir>/agentos-mix.json` 存全量混合上游条目（装载 fail-open 逐条响亮忽略；文件键=权威 id，entry.provider 强制对齐）；`mergeMixImport` = dsh provider 目录 × 现有 mix 表的 provider 粒度 diff（v0.20.1 D1(B)：**决策字段 autoModel/concurrency/enabled 一律保留旧值；目录字段 displayName/baseUrl/models 有值才刷新**；目录消失 = 清退）。
- **scheduler**：per-upstream 并发信号量（1–64，面板热改即生效；setLimit 抬限唤醒等位者并记账、绝不借 release 语义减 busy——0.20.1 总校验 P1-1 修复后不变量 `busy=在途` 恒成立）+ 会话绑定表（显式选模型即绑定，TTL 6h / LRU 512，绑定上游禁用即失效回退 auto）+ auto 选源（启用上游中余量比 busy/limit 最小者，平手 reservoir sampling 等概率打散）；`dropProvider` 删槽前 flush 等位者（拒绝 settle，P1-2——原实现直接 delete 会把排队请求挂死）。
- **adapter**：动态模型目录（`auto` = 智能调度 + 各启用上游全部模型 `<route>/<model>`）；显式选择未中任何上游 = **MIX_NO_MODEL 响亮报错**（0.20.2 起，不静默滑入 auto 换靶）；外层零重试（`maxRetries: 0`——重试职责归被委托真 provider 自身策略，防外层×内层叠乘）；中止传播（signal 透传 + acquire 前后双查 + finally 归还名额）。

**错误码族**：`MIX_NO_UPSTREAM` / `MIX_NO_MODEL` / `MIX_TARGET_DISABLED` / `MIX_SELF_REFERENCE`——属 dsh-llm `LlmError` 域 code，**不在 §5.12 ErrorCode 契约表内**（llm.stream 把 adapter 失败折叠成 finish error chunk）。

**与网关面的关系**：两面平行互不影响——混合通道的并发归属上游（mix scheduler 信号量），HTTP 直连 upstream 的并发仍在网关（§5）；混合上游密钥不出 dsh credentials，直连 upstream 的 key 走 §14.2（apiKeyEnv/内联）。

## 14. 配置项全表

### 14.1 配置项全表

物理载体为 dsh 插件 Config（`.volatile()` 整表标 volatile）；standalone CLI 另接受等价 JSON 文件（`agentos.config.json`）。逻辑结构如下。

> **v2.4 全表重写（清登记⑫）**：本表已按 TS 版 `normalizeConfig`（`src/gateway.ts`——v0.20.7 结构批后为 `src/gateway/config.ts`）逐键重写，与实现逐字对齐；**旧 JS 版键位作废**。两个历史键名争议就此定版：① **T1 双义键**——**已于高-2 专项批（2026-10-24）拆分定版**：`gateway.queueHardCapMs`（T1 准入硬顶，从到达起算，调度核 watchdog）与 `gateway.watchdogMs`（T2 在途看门狗）两键；`gateway.admissionTimeoutMs` 只余自适应 deadline 基项语义（准入 race 已删除，超时裁决交还调度核）；旧键 `gateway.deadlineMs` 兼容映射两键 + 响亮告警（§14 表以实现为准）；② `retry.maxRetries` → TS 键 `retry.gate1MaxAttempts`（**语义争议已定版：2026-10-25 以实现为准——gate1MaxAttempts = Gate1 域总尝试上限、非「重试次数」，§29.5-③**；E11 格 7「mock received=3」判据与之相容不改）。

```jsonc
{
  "port": 8391,                      // 端口占用不 +1（§5.9 探活仲裁）；改端口需重建监听
  "adminToken": "",                  // 可选；管理面（admin/config、drain、tasks）Bearer。
                                     //   standalone 缺省自动生成并落盘 gateway-token.txt（0600，
                                     //   D2b：listen 确认后才落盘）；插件壳 taskmgr 鉴权口径
                                     //   （v0.20.1 C-1 起：未显式配 = 自动生成并回灌面板——生成
                                     //   token 经 /agentos/status 的 subsystems.taskmgr.token 披露
                                     //   供面板同源自举，匿名写 401 + POST 动作口 Origin 回环硬锚
                                     //   校验；配置态 adminToken 不经 status 复读）
  "logDir": "",                      // 可选；落盘根目录：scheduler.ndjson（审计）/ agentos-shell.ndjson
                                     //   （壳层）/ pool.json（绑定表）/ agentos-mix.json（混合上游，§13.5）/
                                     //   agentos-upstreams.json（直连 upstream 覆盖）/
                                     //   agentos-modules.json（子模块开关）/ gateway-token.txt。
                                     //   缺省 = 纯内存（挂载态已在 cordis.patch.yml 显式指定）
  "upstreams": {                     // 以 alias 为键的映射（alias 即 provider 别名 = 路径寻址段，§5.1）
    "glm-main": {
      "baseUrl": "https://…",        // 必填（空 → 该 upstream 拒绝启用并 doctor 报红）
      "apiKeyEnv": "GLM_KEY",        // 环境变量名（§14.2 只存名不存密钥）
      "apiKey": "sk-…",              // 内联 key：本地测试便捷形态，优先于 env
      "apiKeyEnvs": ["A", "B"],      // 多 key 轮转（§29.4-15；归一 keys = apiKeyEnvs ?? [apiKeyEnv]）
      "retry": { "maxRetries": 2, "retryableCodes": [500, 502, 503, 504] },
                                     //   per-upstream Gate1 覆盖（§5.13）；maxRetries 键名历史
                                     //   遗留，语义 = Gate1 域总尝试数（2026-10-25 定版，§29.5-③）；
                                     //   码集缺省 DEFAULT_RETRYABLE_CODES=[500,502,503,504]；
                                     //   启动期即消费校验拒启
      "rpm": 240, "rpmBurst": null,  // per-upstream RPM 覆盖（null = 派生/停用）
      "defaultPriority": "normal",   // high|normal|batch（B 档别名粗分，§5.4）
      "class": "big",                // 'big'|'little'（§5.8.2）；缺省不分档
      "rewrite": { "from": "/v1", "to": "/v2" }
                                     //   可选路径重写（GLM 等版本前缀不同的 OpenAI 兼容上游）
      "baseConcurrency": 4,          // per-upstream 初始并发（AIMD 起点；§5.5，中批④）。
                                     //   缺省 = 回退 gateway.concurrency；须落在 [min,max]
                                     //   并发界内，越界/非法 = 响亮忽略不收（绝不拒启）
      "killAfterMs": 600000,         // per-upstream killAfterMs watchdog 硬顶（§6.3，中批④）。
                                     //   缺省 = 回退 gateway.watchdogMs；须 ≥ admissionTimeoutMs，
                                     //   越界/非法 = 响亮忽略不收
      "drainMs": 30000               // per-upstream 优雅停机排水预算（§13.2，中批④）。
                                     //   缺省 = 回退 gateway.drainMs；停机窗取 max(全局, 各值)
    }
  },
  "pools": {                         // P2.5 池表（§5.8.3）；members 必须都在 upstreams 注册、
    "sim": {                         //   且非空——校验失败拒启；空表 = 行为与无池一致
      "members": ["sima", "simb"],
      "class": null,                 // 'big'|'little'|null（同构池缺省 null）
      "affinity": "prefix-hash",     // session-chain | prefix-hash（池级；缺省 prefix-hash）
      "prefixBytes": 512,            // 前缀哈希长度（F8）
      "loadMargin": 0.8,             // θ（SAGA 借鉴，§5.8.1；约束 (0,1]）
      "boundedLoad": 1.25,           // 有界负载阈值（≥1）
      "persistPath": "pool.json"     // 相对 logDir；null = 不持久化
    }
  },
  "routing": {                       // TS 版收窄为两键（旧 JS 版的 affinity/prefixBytes/balance/
    "escalateAfterRetries": 2,       //   loadMargin/boundedLoad 顶层键已并入 pools 池级）。**⑮
    "workStealMaxShare": 0.25        //   继承链 2026-10-25 注记定版：顶层→池级无继承路径**——
                                     //   亲和参数只在 pools.<id>（缺省 prefixBytes=512/loadMargin=
                                     //   0.8/boundedLoad=1.25，pool.ts DEFAULT_* 常量同源）；
                                     //   escalateAfterRetries 缺省 2（DEFAULT_ESCALATE_AFTER_RETRIES）、
                                     //   workStealMaxShare 缺省 0.25（DEFAULT_WORK_STEAL_SHARE）。
                                     //   升级阈值 = Gate1 失败尝试数口径
  },
  "rpm": 240,                        // 全局 RPM（null = 停用速率域）
  "rpmBurst": null,                  // null = 派生默认 = gateway.concurrency（§5.6）
  "circuit": { "windowMs": 60000, "failRatio": 0.5, "openMs": 30000 },
  "aimd": { "successStreak": 20, "latencyTargetMs": 350, "settlementMs": 5000 },
                                     // latencyTargetMs 显式 null = 停用延迟通道；350 = M9 定版
  "gateway": {
    "concurrency": 4,                // 初始 sem（AIMD 动态调整起点）
    "admissionTimeoutMs": 120000,    // 自适应 deadline 基项（§5.2 估计基项；高-2 起不再承载网关先杀 race）
    "queueHardCapMs": 600000,        // T1 准入硬顶（到达→放行总排队硬顶，调度核 watchdog；机检 ≥ admissionTimeoutMs）
    "watchdogMs": 600000,            // T2 在途看门狗（转发期硬顶；触顶 504 WATCHDOG；per-upstream killAfterMs 可覆盖）
    "deadlineMs": 600000,            // ⚠️ 已废弃（高-2 拆分前的双义键）：兼容映射两键 + 响亮告警
    "drainMs": 30000,                // 优雅停机排水窗（§13.2）
    "queueDeadlineMode": "fixed",    // fixed | adaptive：自适应豁免对照开关（§5.2 恢复注记）
    "reserveSlotForHigh": false,     // high 扣留 1 slot（§18）
    "queueFullRatio": 0.9,           // §19 park 水位门（(0,1]）
    "queueMax": 64,                  // 每 upstream 排队上限（BACKPRESSURE；≥1；缺省=旧硬编码值）
    "minConcurrency": 1,             // §5.5 AIMD 并发下界（中批⑧；≥1；缺省=旧硬编码 1）。
                                     //   机检：min > max 拒启（同 deadlineMs 族）
    "maxConcurrency": 8              // §5.5 AIMD 并发上界（中批⑧；≥1；缺省=派生 max(2, 2×
                                     //   concurrency) = 旧硬编码式）；per-upstream baseConcurrency
                                     //   高于全局 max 时 AIMD 上界不被钳死（取两者较大）
    "maxResponseBytes": 52428800,    // §15-7 响应字节上限（高-1 专项批）：单次上游响应累计
                                     //   字节（SSE 按流累计、非 SSE 按体累计），超限 KILLED_OVERSIZE
                                     //   （502/retryable=false 资源保护非中断）；缺省 52428800
                                     //   （50MB，normalizeConfig 内联）；非法值响亮忽略回缺省不拒启
  },
  // ---- 顶层键（⚠️ 不在 gateway{} 块内——normalizeConfig 读 raw['usageInjection'] /
  // raw['identity'] / raw['audit']；放 gateway: 块内会被静默忽略，cordis.patch.yml
  // 注释同步警告过此坑）----
  "usageInjection": "off",           // usage 注入口（v0.11.1 低⑰接线）：'auto'|'off'，缺省 'off'
                                     //   （零变化）；'auto' = 流式请求白名单注入
                                     //   stream_options.include_usage（三守卫；指纹/转发一致用
                                     //   注入后 body——注入仅流式、dedup 仅非流式，域不相交）；
                                     //   非法值响亮忽略回 'off' 不拒启
  "identity": {                      // 身份档强制（v0.11.1 低⑱接线）：mode 'auto'|'explicit'|
    "mode": "auto"                   //   'header'|'prefix'；缺省 'auto' = 四档+会话盐择优逐位不变；
  },                                 //   单档强制该档缺席退化 rt 档 ⚠ 会放大 rt 档塌缩（公平粒度
                                     //   回 per-remote-address）；非法值响亮忽略回 'auto' 不拒启
  "audit": { "maxFileBytes": null }, // 审计轮转（v0.20.1 DOC-2）：正整数 = 单文件字节上限
                                     //   （单代 .1 轮转，stats.ts AuditLog）；null = 显式关闭
                                     //   轮转；键缺席 = 内建缺省 16MiB。非法值响亮忽略回内建
                                     //   缺省；壳层审计同源接线（src/index.ts）
  "retry": {
    "gate1MaxAttempts": 2,           // Gate1 域总尝试上限（§5.13；**语义=尝试数而非重试数——
                                     //   2026-10-25 定版，§29.5-③**；缺省 2 ⇒ 单次 dsh 派发内
                                     //   最多 2 次上游尝试；机检 ∈ [1, maxTotalAttempts]）
    "maxTotalAttempts": 6,           // 端到端总尝试不变量（机检 ≤6，§5.12）
    "absorb429Max": 2                // 429 内部吸收上限（F6）
  },
  "cacheTelemetry": { "bucketMs": 10000, "bucketCount": 30, "dropRatio": 0.5, "minSamples": 8 },
                                     // C10 缓存遥测时序参数
  "dedup": { "enabled": true, "windowMs": 2000 },        // §29.4-14 指纹去重（仅非流式；默认 on）
  "console": { "maxJobs": 6, "resultRetentionH": 23, "archiveBlockMaxMs": 600000 }
}
```

**常量化键（设计书旧键 → 现实现无配置口，登记 §29.5）**：`starveN`/`agingPromoteMs` 常量 8 / 30s；`retry` 退避参数（base/maxDelay、passThroughAfterS）与 `dshMaxRetries` 常量化——后者语义并入 `maxTotalAttempts ≤ 6` 机检；`failOpen`/`log`/`limits`（请求体 16MB 上限常量）/`retryAfterHeader`/`gateway.standalone`（**⑩ 2026-10-25 定版回写：CLI 自托管形态、插件侧无开关无此键**）均无配置口（~~`identity.mode`（⑱）/`usageInjection`（⑰）~~ 已于 v0.11.1 配置化——见上表顶层键位；`audit.maxFileBytes` 已于 v0.20.1 配置化）。~~`minConcurrency`/`maxConcurrency`（⑧）~~ 与 ~~`killAfterMs`（全局与 per-upstream）/ per-upstream `baseConcurrency`/`drainMs`（④）~~ 已于中批（v0.11）配置化：`gateway.{min,max}Concurrency` + `upstreams.<id>.{baseConcurrency,killAfterMs,drainMs}`（全局 watchdog 硬顶键 = `gateway.watchdogMs`，高-2 批拆分）。

**常量值速查（⑫ 收尾，2026-10-25 抄自 src 实值）**：`starveN=8`、`agingPromoteMs=30000`（scheduler.ts 内联 readonly）；请求体上限 `MAX_BODY_BYTES = 16×1024×1024`（gateway.ts，§15-16）；Gate1 退避 `GATE1_BASE_DELAY_MS=1000` / `GATE1_MAX_DELAY_MS=30000`、直通阈值 `PASS_THROUGH_AFTER_S=120`（proxy.ts；retry.ts 同源缺省 baseDelayMs=1000/maxDelayMs=30000/DEFAULT_PASS_THROUGH_AFTER_S=120）；可重试码集 `DEFAULT_RETRYABLE_CODES=[500,502,503,504]`（retry.ts）；`gateway.maxResponseBytes` 缺省 `52428800`（50MB，normalizeConfig 内联）；池级缺省 `DEFAULT_PREFIX_BYTES=512` / `DEFAULT_LOAD_MARGIN=0.8` / `DEFAULT_BOUNDED_LOAD=1.25`、routing 缺省 `DEFAULT_ESCALATE_AFTER_RETRIES=2` / `DEFAULT_WORK_STEAL_SHARE=0.25`、持久化防抖 `DEFAULT_DEBOUNCE_MS=500`（pool.ts）；key 轮转复活 `DEFAULT_REVIVE_MS=60000`（keys.ts）；console 池 `DEFAULT_MAX_JOBS=6` / `DEFAULT_MAX_QUEUE=64` / `DEFAULT_RESULT_RETENTION_H=23` / `DEFAULT_ARCHIVE_BLOCK_MAX_MS=600000`（console/host.ts）；（v0.21.0 起原 E15 判据/loop-lag 阈值两常量随模块砍除移除。）

**normalizeConfig 机检清单（拒启型）**：① `retry.maxTotalAttempts > 6` 拒启；② `gate1MaxAttempts ∉ [1, maxTotalAttempts]` 拒启；③ `gateway.queueHardCapMs < gateway.admissionTimeoutMs` 拒启（高-2 批拆分后的 T1 机检键面；`watchdogMs` 属 T2 在途域、与准入预算正交不设此机检）；④ `pools.<id>.members` 含未注册 alias 或为空数组拒启；⑤ `gateway.minConcurrency > gateway.maxConcurrency` 拒启（中批⑧，v0.11：静默交换/钳制会让容量口径漂移、验收不可复现——拍板随 deadlineMs 族走拒启）。**响亮忽略型（stderr 逐键告警不拒启）**：`upstreams.<id>.baseConcurrency/killAfterMs/drainMs` 形状或域非法、以及越界（baseConcurrency 出 [min,max] 界 / killAfterMs < admissionTimeoutMs）——响亮忽略不收回退全局（中批④，v0.11）。

### 14.2 key 与密文管理

- **key 只以环境变量名出现**（`upstreams[].apiKeyEnv` 存的是**变量名**不是密钥本身）；插件启动时从宿主进程环境读取；缺失或空 → **拒绝启动该 upstream 并在 doctor 报红**（不静默降级为匿名转发——那会把 401 误报成上游故障）。P1 已实现（`UpstreamRegistry` 拒绝启用）。
- **不落盘**：`scheduler.ndjson`、`/scheduler/stats`、doctor 输出、错误响应体一律**不得包含 key 或 key 前缀**（兼容性分析里 HiveMind 的 `key_prefix` 日志形态明确不采纳）。
- **多 key 轮转**（§29.4-15，P2.5）复用同一字段形状：`apiKeyEnv` 允许为数组，按 key 独立 AIMD。

### 14.3 生效语义与热更边界

> **收窄定版（⑤ 销账，2026-10-25）**：旧表把十余键笼统列为「热更」，与实现不符——TS 版实际热切面 = **admin 白名单 6 键**（内置 4 + 壳层预算 2；**v0.11.0 未新增任何 admin 热切键**——`gateway.{min,max}Concurrency` 与 per-upstream 三键带拒启/交叉机检语义，热切会漂移验收口径，刻意不进 seam）。其余配置键一律走「宿主 Config 表单改 → 插件重载（apply 重跑 = 网关重建）」或重启生效。**拍板：收窄回写、不做逐键补 applier**——理由：热更面越大验收面越大（每个热切键都要进 `/scheduler/admin/config` 白名单机检、207 多态收敛与非法值逐条拒绝的测试面），收窄是安全侧；后续确需扩面时按 §29.4-16 `registerAdminApplier` seam 逐键立项，不走隐式热更。
> **扩面第一次（v0.18.0，用户拍板）**：+ `gateway.concurrency`（内置第五键，合计 7 键）——并发核心数 = 最依赖用户自家上游厂商账号真实上限的参数（不同供应商账号额度差异很大），只有「改配置文件+重启」一条路不合理。按预留的 seam 逐键立项路径落地：per-upstream `baseConcurrency` 显式覆盖者跳过（容量意图优先，§14 语义与 rpm 同款）、运行时值不回写配置文件（重启回配置值，验收口径不漂移）、快照透出 `concurrency/aimdMin/aimdMax` 现值（面板显示真值）、filler 档 `forceC` 即时钉核 / guardian 档只改界（AIMD 探测语义保持）。

| 类别 | 键 | 生效方式 |
|---|---|---|
| **admin 热切**（即时生效，不回写配置文件） | `rpm`、`queueDeadlineMode`、`reserveSlotForHigh`、`queueFullRatio`、`concurrency`（内置五键，**HTTP 白名单为裸名**——DESIGN 旧文的 `gateway.*` 点名形态不被路由接受，v0.20.1 DOC-1 勘误；concurrency 为 v0.18.0 用户拍板扩面，见上）+ `gateway.enabled`（v0.12.0 管理员开关，点名字面即键名）——**合计 6 键即全部热更面**（v0.21.0 起：预算两键随精简批移除） | `POST /scheduler/admin/config`（Bearer；键白名单校验，未注册键/非法值逐条拒绝、207 多态收敛——拒收清单即注册表实时清单） |
| **宿主表单改 → 插件重载生效** | 其余全部 normalizeConfig 键 + 壳层键 | dsh Config `.volatile()` 自动表单 → 改后插件重载（apply 重跑 = 网关重建，排队清空） |
| **需重启进程** | `port`（探活+接管流程，§5.9）、`logDir`（落盘位置） | — |
| **需重启 dsh（本插件无法代办）** | dsh provider 侧 `baseURL`、`retryPolicy.maxDelayMs`、`retryPolicy.maxRetries` | 属 dsh 配置，见 §12.3-1 / §5.12 配套条件 |

> **血泪关联**：改 dsh profile 侧配置（bundle / provider）后必须 `pnpm install` + 自检 + 重启，否则是启动事故（历史事故主因）。本表把"插件内热更"与"dsh 侧改配"明确切开——**前者不需要重启，后者需要**，不要在验收时把两类混为一谈。

### 14.4 配置键 ↔ 章节 ↔ 验收实验对照表

> 每个键的设计出处与验收实验一览（v2.4 已按 TS 键面同步；旧 JS 键位在 §14.1 重写说明中归档）。标注"—"的为运维项，无专项实验；「常量」= 无配置口（§14.1 常量化清单）。

| 配置键（TS 键面） | 设计章节 | 验收实验 |
|---|---|---|
| `port` | §5.9 单例 | E2-c |
| `adminToken` / `logDir` | §14.2 / §11 审计 | E14 |
| `upstreams.<id>.{baseUrl,apiKeyEnv,apiKey,apiKeyEnvs}` | §5.1 / §14.2 / §29.4-15 | E2-d / E6 |
| `upstreams.<id>.{rpm,rpmBurst,defaultPriority,class,rewrite}` | §5.4 B 档 / §5.8.2 / §5.6 | E3 / E6 / E14 |
| `upstreams.<id>.retry{maxRetries,retryableCodes}` | §5.13 per-upstream 覆盖（maxRetries 语义 = Gate1 域总尝试数，2026-10-25 定版 §29.5-③） | E7 / E11 |
| `pools.<id>.{members,class,affinity,prefixBytes,loadMargin,boundedLoad,persistPath}` | §5.8.1/§5.8.2（§5.8.3 实装注记） | E6 |
| `routing.{escalateAfterRetries,workStealMaxShare}` | §5.8.2 | P2.5 验收（E6 扩展） |
| `rpm` / `rpmBurst`（派生 = concurrency） | §5.6 / §5.5 对称小 AIMD | E3-c |
| `circuit.{windowMs,failRatio,openMs}` | §5.7 | E3-d / E11 格 4 |
| `aimd.{successStreak,latencyTargetMs,settlementMs}` | §5.5 三通道 | E3-a/b/e / M9 / E15 |
| `gateway.concurrency` | §5.5 | E3-a |
| `gateway.admissionTimeoutMs`（自适应 deadline 基项） | §5.2 / §18 | E4 / E11 / M8 |
| `gateway.queueHardCapMs`（T1 准入硬顶）/ `gateway.watchdogMs`（T2 在途看门狗） | §5.2 / §5.12（高-2 拆分；旧 deadlineMs 兼容映射） | E4 / E11 |
| `gateway.queueDeadlineMode` / `gateway.reserveSlotForHigh` | §5.2 豁免 / §18 | E4（对照开关） |
| `gateway.queueFullRatio` / `gateway.queueMax` | §19 park 水位 / §15-1、§7-2 | E11 |
| `gateway.drainMs` | §13.2 优雅停机 | E9 |
| `gateway.maxResponseBytes` | §15-7（高-1 专项批；缺省 52428800=50MB） | E7 双口径（KILLED_OVERSIZE） |
| `retry.{gate1MaxAttempts,maxTotalAttempts,absorb429Max}` | §5.13 / §5.12 总尝试不变量 | E7 / E11 |
| `cacheTelemetry.*` | §11 C10 | E6 / 遥测单测 |
| `dedup.{enabled,windowMs}` | §29.4-14 | P2 验收 |
| `console.{maxJobs,resultRetentionH,archiveBlockMaxMs}` | §8（F11/F12） | E13 |
| `upstreams.<id>.{baseConcurrency,killAfterMs,drainMs}` | §5.5 / §6.3 / §13.2（中批④，v0.11 配置化） | E3 / E9 / §29.5-④（已清） |
| `gateway.{minConcurrency,maxConcurrency}` | §5.5（中批⑧，v0.11 配置化；min>max 拒启） | E3 / §29.5-⑧（已清） |
| 常量：`starveN`/`agingPromoteMs`/退避参数 等 | §5.2 / §5.13 | E4 / E7 |

## 15. 边界情况与对策

| # | 情况 | 对策 |
|---|---|---|
| 1 | 队列满（64） | 快速返回 `BACKPRESSURE`（附队列长度/预计等待），模型改分批；**不被 dsh retry 无脑重试**（§5.12 映射契约） |
| 2 | 父会话停止、其子代理请求在队列 | abort signal 级联出队；在途按 §6 跑完、结果丢弃 |
| 3 | 同会话并发请求 | 按 identity 记账，同优先级 FCFS |
| 4 | 多会话互等子代理（死锁） | 优先级继承（头档）+ watchdog 兜底（§7） |
| 5 | 网关重启/插件重载 | 优雅停机先排水 30s（per-upstream 可配）；未开流的排队请求由 `dsh-llm-retry` 重发（吃缓存价）；已开流的残余靠审计对账；启动后 sem 从 1 重爬升（AIMD），防重启风暴 |
| 6 | watchdog 误杀慢请求 | watchdog 只对排队中生效且自适应（§5.2）；在途只有 `killAfterMs` 管 |
| 7 | 超大响应（50MB） | pipe 直转不落内存；`maxResponseBytes` 超限断开（`KILLED_OVERSIZE`，资源保护非中断） |
| 8 | 多账号/多 Provider | upstreams 池化 + 缓存亲和绑定 + big.LITTLE 路由（§5.8）；账号级 429 互不牵连 |
| 9 | AIMD 打到 1 后上游恢复 | successStreak 爬回 maxC，轨迹留痕；冷启动慢则容量探测（§29.4-13）上调优先级 |
| 10 | console 输出巨大 | 落盘 mem 区 + 尾部截断 + 增量偏移读取 |
| 11 | 任务管理器拖慢 dsh | 事件差量 + 打开才订阅 + 关闭零开销 |
| 12 | 绕过网关直连 | `agentos doctor` + sentinel 核对接管清单 vs dsh 实际 provider 配置（防漂移） |
| 13 | Windows 删除被占用文件 | 驱逐失败重试队列 + 启动补偿删除（E12-⑤ 在真实杀毒环境复测） |
| 14 | mem 孤儿页 | 启动扫 pool.json 对照存活会话回收（§9.3-7） |
| 15 | dsh 崩溃后 pwsh 僵尸 | shell PID 台账 + 启动收割（§8.2，F9） |
| 16 | 请求体 >16MB | 直接拒（网关自身资源上限 `limits.maxRequestBodyMB`，§14 / §29.3-C9） |
| 17 | 双实例并发冷启动 | EADDRINUSE ≠ 探活失败：二次探活（5×100ms）→ 转客户端模式（§5.9，F4） |

---

# 第六部分 副作用与语义研究（含实测）

## 16. 缓存命中：不受损，反而受益（M2/M6 实证）

依据 [DeepSeek 上下文硬盘缓存官方文档](https://api-docs.deepseek.com/zh-cn/guides/kv_cache/)：缓存为**前缀匹配**、命中要求完整匹配"缓存前缀单元"、单元在请求输入结束/输出结束位置落盘、构建秒级、几小时~几天过期。**M2/M6 已用真实 API 实证**（2026-10-09，`agentos-sim/m-results/`）：

1. **排队/重排不影响命中**：缓存键只看 messages 前缀内容，与请求时机/顺序无关；网关只做"何时放行" → 前缀不变 → 命中率不变。M6-④ 实测：原样重发稳定 HIT。
2. **白名单注入不破缓存（M2）**：同前缀热命中 768 tokens，注入 `stream_options.include_usage`（前置 stream=true）后仍 768，完全一致 → 红线放宽为"messages 冻结 + 请求体其余字段白名单改写（且仅限流式请求）"。
3. **原子性原则提升缓存收益**：输出结束位置是落盘点，被掐断的请求凑不出完整输出结束单元（§6.2-2）。让原语跑完 = 保住缓存。
4. **QUEUE_TIMEOUT 重发几乎免费（相对）**：前缀已在上一轮落盘 → 重发输入大头命中缓存档，远好于现状 429 风暴全价。
5. **警惕**：不要在网关层做请求改写/合并/去重——任何 messages 改动都可能破坏前缀匹配（白名单注入是唯一例外，且有 M2 数值背书）。
6. **跨上游迁移丢缓存**：缓存按账号侧存储；多账号故障切换 = 冷缓存全价。仅在整体不可用时切换并留痕。
7. **M6 校准规律（n=3 拟合，经验参考非承诺）**：DeepSeek 命中按 64-token 块计，**`hit ≈ (⌊prompt_tokens/64⌋ − 2) × 64`**，尾部约 2 块（~128 token）始终不缓存；**改写首条 system（首 64 块内）→ 公共前缀归零、全量 MISS**——compaction 重写历史的缓存代价是全量重算（设计书中 compaction 后的首轮请求应按"无缓存延迟/成本"预估）。mock `--cache-sim` 按"命中块数 = min(双方共同前缀块数) − 2，下限 0"校准。

## 17. 计费与 token 语义（M1 实测矩阵）

排队零计费；原语跑完计费完整——优于现状"半途掐断仍计费但输出作废"（E1 实测：有效 600 / 计费 1200）。重试请求也要重新排队 → 最坏"退避+排队"叠加；对策：被排队 ≥X 秒后失败的请求，重试优先级 +1（指纹回声窗口，§5.12）。

**M1 usage 交付矩阵（实测，两家）**：

| 提供方 | 非流式·无 flag | 非流式·带 include_usage | 流式·无 flag | 流式·带 flag | usage 字段形态 |
|---|---|---|---|---|---|
| DeepSeek（`deepseek-chat`） | ✅ 必含 usage | ❌ **HTTP 400**（stream_options 需伴随 stream=true） | ✅ 默认交付：usage 附在**末 content chunk**（finish_reason chunk，choices 非空，无独立空 choices chunk） | ✅ 与不带 flag 完全同形 | `prompt_tokens`/`completion_tokens`/`total_tokens` + **`prompt_cache_hit_tokens`/`prompt_cache_miss_tokens`**（扁平）+ `prompt_tokens_details.cached_tokens` |
| 智谱 ZAI（`glm-5.3-flash`） | ✅ 必含 usage | ✅ 200 接受 | ✅ 默认交付：usage 附在 finish chunk | ✅ 同形 | OpenAI 风格 `prompt_tokens_details.cached_tokens`、`completion_tokens_details.reasoning_tokens`；**无 prompt_cache_hit_tokens 字段** |

关键含义：① 抽头纯旁路即可（两家默认交付）；② 注入逻辑必须前置 `stream===true`（或对这两家不注入）；③ 抽头解析器兼容两种流式 usage 形态（空 choices / 非空 choices finish chunk）；④ 字段适配层统一映射（DeepSeek 扁平 vs ZAI 嵌套）。附观察：glm-5.3-flash 是 reasoning 模型；DeepSeek 响应 `model` 字段回显 `deepseek-flash` 与请求名不同。

**计费形状注意（HiveMind 实证）**：OpenAI 形状 `prompt_tokens` 含 cached、Anthropic/DeepSeek 形状不含，记账前归一；流式 usage 块是累积快照，多块合并取 MAX 不取 SUM（SUM 会把 prompt 算两遍——HiveMind 的真实 bug）。

## 18. 延迟语义：条件式承诺

排队延迟是**条件式承诺**：high 默认 + 老化调度下，**有空闲容量时** P95 附加延迟 < 2s；**满载（全部 slot 被长流占用）时附加延迟 = 最长在途请求的剩余时间**——原子性原则（§6）禁止抢占在途原语，这是设计内 tradeoff 而非缺陷，由任务管理器排队可视化对冲体验。可选缓解：`reserveSlotForHigh`（默认 false）——high 队列非空时扣留 1 个 slot 只放行 high，以满载吞吐 -1/C 换交互延迟，是显式配置项而非默认行为。排队期间 TTFT 为 0 输出（"未开始"而非"卡住"）。

> **✅ 恢复注记（2026-10-15，v0.8.0 批次）**：`reserveSlotForHigh` 已回树（`src/scheduler.ts`
> `pump()` 资源判定处，先于熔断/令牌——不消费任何资源，§5.2 定序兼容）。实现语义：严格
> 优先级下唯一能越过 high 的非 high 候选是 starveN 强推的 batch——只剩最后一档空位
> （busy ≥ sem−1）且 high 队列非空时拦下它退回队首、改放 high 队首；空位充足 / high 空 /
> shadow 态不生效，缺省 false 行为不变。判定按有效上限 min(aimd.sem, semCap)（§29.4-15）
> 计算；work-steal 借用额度（§5.8.2）在池/网关层记账，与该判定正交互不记账。admin 热切键同名。

**双层超时纪律（HiveMind 借鉴，方法论整体移植）**：本层超时必须低于外层环境超时，失败要 typed 化、带日志地发生在自己这一层。HiveMind 参数（准入 120s / 限速队列投影 240s / 上游读 240s，全部刻意压在环境层 300s 天花板之下）为分层推导范例。

**请求全生命周期最坏墙钟预算**（配合 admissionTimeoutMs）：

> **两个正交时限**：**T1 排队等待**（请求尚未触达上游）的上限 = `admissionTimeoutMs`；**T2 在途执行**（原语已放行，§6 不可抢占）的上限 = `killAfterMs`。T1 与 T2 互不叠加为同一预算——「从到达起算的总等待上限」一句仅指 T1，不含 T2。

| 阶段 | 上限 | 说明 |
|---|---:|---|
| T1 排队 + 桶等待 | ≤ queueHardCapMs（T1 准入硬顶；缺省 600s；高-2 批拆键前旧文按 admissionTimeoutMs=120s 计——该键自高-2 起只余自适应 deadline 基项语义，最坏静默窗按 T1=120s 计沿用旧数须显式收紧 queueHardCapMs=120s） | 自适应 deadline 在其内伸展；桶等待含在内（§5.2 定序）；**重试尝试不退队重等桶**（§5.13） |
| Gate1 重试退避（计 1 次静默） | ≤ 2 × `retry.maxDelayMs` ≈ 60s | slot 保持；重试上限 2 次，退避在 slot 内**不重新等桶** |
| 上游首字节（TTFT） | 典型 < 30s | 计入客户端空闲窗（见下） |
| T2 上游执行 | ≤ killAfterMs（600s 硬顶，per-upstream 可覆盖） | 原语不可抢占（§6）；期间 chunk 流动、客户端空闲钟不断重置（故 T2 不进静默窗） |
| **客户端侧静默窗合计** | **≤ 210s（最坏）** | T1(120) + 退避(60) + TTFT(30)。**在 §5.13「重试不退队重等桶」条款下此上限自洽**；若该条款被违背，最坏静默窗将变成 120 + 2×桶等待 + 60 + 30（可达 450s）——这就是该条款被写成硬性约束的原因 |

> **✅ 管道模型预算表（高-1 专项批，2026-10-24，§5.2 实现注记配套）**：上表按**双口径**
> 分行解读——**SSE（isSse 真 pipe）**：客户端可见首字节 = 上游首块时刻，上表「TTFT」
> 一行对客户端即首字节等待（T1+退避+TTFT ≤210s 仍成立）；TTFT 之后 T2 期间 chunk 逐块
> 透出、空闲钟持续重置，**缓冲网关时代「首字节=完整响应完成」的口径失效条款作废**。
> **非 SSE（缓冲）**：客户端唯一可见字节 = 上游完整响应完成时刻，最坏可见等待 = T1 +
> 退避 + T2（killAfterMs 封顶 600s）——非流式无空闲钟问题（dsh 以整体 HTTP 超时/无
> `next()` 读待口径承接），属既有缓冲语义，行为零变化。**超限中止**（`KILLED_OVERSIZE`，
> 缺省 50MB）不计入静默预算：SSE 路径中止帧随流即时到达；缓冲路径 502 帧即时返回。
> 资源维度：piped SSE 响应体不落内存（O(1) 缓冲 + tap 字节账），缓冲路径仍 O(body) 但
> 受 `maxResponseBytes` 封顶（最坏驻留 ≈ 50MB/在途请求）。

**客户端侧前提（M8，纸面证据已查得）**：dev-kb `llm-streaming.md`/`config-catalog.md`（pi-ai 包）——dsh 对 LLM 流有 **`streamIdleTimeoutMs` 空闲看门狗，默认 300s，仅在读取未决（`next()` outstanding）时武装，到期映射 TIMEOUT，per-route 可配**；另有 `timeoutMs`（HTTP/SDK 超时，per-route 可配，默认值未文档化，待实测）。**纸面结论：本方案最坏静默窗 ≈210s < 300s 默认空闲上限，排队策略前提成立且有余量**；一旦首字节流动，空闲钟按 chunk 重置、无文档化的总时长上限 → 长流由本方案 killAfterMs 单侧约束。残余风险：pi-ai `timeoutMs` 若有较低默认值会独立于空闲钟掐断请求——M8 第②步 live 实测确认（与 M3–M5 同批）。若实测超时 < admissionTimeoutMs 且不可调大：缩 admissionTimeoutMs 或触发 §31.1-4 退出条件。

## 19. 与 dsh 内建机制的相互作用

- `dsh-llm-retry`（与 §5.13 的分工，单一表述）：**网关先争取、dsh 后兜底**——网关负责"恰好一次交付"（Gate1 窗口内消化瞬态 5xx/传输错误），dsh 只留网络级兜底，maxRetries 在 P3 观察期后从默认 5 调至 1（= `dshMaxRetries`，§14；调至 2 会使总尝试上限升为 9，须同步重核 E11）；端到端总尝试不变量 ≤ 6（E11 契约）。**双重反应协调**：429 发生时网关 AIMD 减容 + dsh 侧退避重发可能造成二次排队；首选排队消化（自适应 deadline），429 + `Retry-After` 仅作队列将满时的最后一档（对交互请求直接回 429 的体验劣于排队等待）。**配套条件**：`retryPolicy.maxDelayMs` 调大到 ≥ 网关最大冷却窗口（spike ③ 实证：默认 10s 会放弃 30s 级 Retry-After），M4 定量。
- `maxActiveSubagents` / workflow `maxConcurrentAgents`：两级正交闸门（进程数 vs 请求并发），无冲突；按 §13.3 对齐。
- 会话持久化 v4、HMR：网关不碰会话；插件形态下 dsh 重载 = 网关重启（§13.2 对策）。
- `dsh-schedule`：per-session 提醒系统，不当守护进程基础（§12.3-11）。

---

# 第七部分 对标调研：两篇论文

> 调研原始材料（调研报告、论文全文 markdown、HiveMind 官方仓库浅克隆 commit 5393713 MIT）曾落盘工作区 `docs/对标调研/`，现已移除——两篇论文与设计直接相关的结论已完整收录进本部分与 §28，不依赖原件。**对比口径**：「文档 vs 论文」不是同类物——HiveMind 是**已建成系统**（论文是它的评测报告、仓库是它的实现），本方案是编码进行中的设计规范；有意义的对比是**本设计 vs HiveMind 论文+官方仓库**。HiveMind 侧结论一律以本地克隆源码逐行核对为准，不采信论文自述与任何转述；成熟度差距（可运行 + 29 测试文件 + CI + 5 个月真实运维）是客观事实，不进入机制设计层面的胜负判定。
>
> 本部分管"**对外差异化**"（相对 SAGA/HiveMind）；§28 管"**对内修订溯源**"（F1–F13：每条设计为何长成这样）；§31 管"**残余风险与退出条件**"。

## 20. SAGA（arXiv 2605.00528）

**一句话**：面向 GPU 集群的分布式 LLM 推理调度器，把"整个 agent 工作流"（而非单条请求）当作一等调度单元——用工作流结构预测 KV cache 复用、用会话亲和 + work stealing 做负载均衡、用任务完成时间公平性做容量分配；代价是比吞吐最优调度低约 30% 峰值吞吐（只适合交互式）。

**关键事实**：
- HKU，v2 2026-06-19；64×A100 自有集群，worker 是打过补丁的 vLLM；**无官方代码仓库**（检索 8 途径留痕，成熟度 0 = 纸面系统；`ANRGUSC/saga` 是同名不同物勿误引）；
- 环境差异定调：SAGA 是"集群主"视角（能改 vLLM、能迁移 KV），本方案是"客户端网关"视角（只控制准入/排队/路由，无服务端控制权）——可借鉴的是机制思想与参数形态，不是实现；
- 核心实证：session 级亲和消融 **TCT +96% 为最大单项**（去掉后 203.4s→398.2s）；显存利用率 +1.22×；vs SOTA vLLM+APC 几何平均 1.64×；
- 三级可观测性 fallback：显式框架提示 → 隐式推断（准确率 87%）→ 冷启动（前 30 个任务 request-level 服务后激活）；
- 无 429/限流概念（自己是资源主人），对应物是内存水位背压（软 0.7 / 硬 0.9）。

**借鉴清单（按价值排序）**：
1. **session（非 prefix）为亲和与公平的调度单元**——SAGA 明确论证 prefix 级亲和 ≠ session 级亲和（同前缀不同会话历史无法区分）；本方案 identityOf 头档 + M3 正是走向 session 级；
2. **per-类型 EMA + p95 时延估计**喂自适应 deadline / TTL（按 model/endpoint/请求类型分桶，在线估计）；
3. **紧迫度公平（AFS 思想）**：`urgency ≈ 剩余预估轮次 / 剩余可接受等待`，公平指标锚定**完成时间**而非请求数——per-session 轮询可升级为紧迫度加权；
4. **软/硬水位分级背压**：软背压作用于保留时长/排队 deadline，硬背压才动准入；429 是滞后指标，排队时延/在途数增速可做先行降档信号；
5. **冷启动三级降级**：无历史 → 按独立请求服务 → N 个样本后启用亲和/公平加权；
6. **评估方法学**：TCT 锚定、竞争比式评估（vs 无冲突理想时延）、单轴敏感性分析；默认参数直接采用（θ=0.8、水位 0.7/0.9、p95、epoch 100ms）；
7. 重试是会话图的一等转移——重试请求继承原 session 亲和与公平份额（不重排队尾），与指纹回声窗口同构。

**明确不适用**：KV 迁移 / work stealing / 投机预取 / WA-LRU（全部依赖服务端 KV 控制权）。

## 21. HiveMind（arXiv 2604.17111）

**一句话**：与本方案网关**几乎同构**的先行工作——透明本地 HTTP 代理（127.0.0.1:8765）在并发 LLM coding agent 与限速 API 之间做 OS 式调度（动态信号量准入 + 速率感知限流 + AIMD + 熔断 + token 预算 + 透明重试）；7 个 mock 场景（5–50 agent）证明无协调死亡率 72–100% → 挂代理后 0–18%；消融发现**透明重试（而非准入控制）才是最关键单项原语**（仅准入 81.8% 失败，无重试 63.6% 失败，全家桶 0%）。

**关键事实**：
- 官方仓库 `github.com/jayluxferro/hivemind`（MIT，Python+asyncio，PG 为硬依赖但透明代理模式不开 DB；核心调度五件套零第三方依赖；29 个测试文件；docstring 普遍带"为什么"——踩坑实录：Semaphore resize 未定义行为、300s 读超时事故、SSE usage SUM 双计费 bug）；论文发表后仍活跃开发 5+ 个月（读仓库别把新功能当论文结论）；
- 差异定位：多 agent 单 key 云端限速的独立 Python 进程 vs 本方案单用户宿主内 Node 插件；核心机制层一一对应，是已有设计决策的**独立佐证来源**；
- 动机案例与 E1 同构：11 个并发 agent 共用一个 key，3 个死于连接错误（27%，每个烧 ~45K token）；顺序跑全部成功——「问题不是容量，是协调」。

**借鉴清单（浓缩三条 + 工程细节）**：
1. **「重试才是第一原语」的实证 + 落地形态**（§5.13，一等公民、P1 已落地）：提交前透明重试（指数退避 + 25% 抖动 cap 30s + Retry-After 作下限 + **>120s 硬限速直通不重试**）+ SSE Gate1/Gate2 流式闸门；
2. **身份四级降级 + 用途分离**（F1 佐证，§5.3 已采纳）：显式头 → 请求体 `metadata.user_id` hint（Claude Code 实测自带会话 UUID——验证了"从请求体推断会话边界"这条路真实存在）→ cred+UA 指纹 → anonymous；推断值 sha256[:16] + 长度封顶 + credential 命名空间；显式身份才进预算/台账；
3. **双层超时纪律与 fail-fast 哲学**（§18 已采纳）：本层超时 < 环境层天花板，超限一律 typed 错误带真实信号；
4. 工程细节：动态信号量用**手动计数器 + Condition**（直接改 `Semaphore._value` 做 resize 是未定义行为——他们踩过的坑）；AIMD 双通道（错误立即乘减/延迟窗口化加增）+ 控制器直持准入引用；per-provider (α,β,L_target)；扩容 notify_all；DeepSeek 双形状主机按 path 区分计费形状；
5. **反例证据**：他们对 429 一律砍并发（`record_error()` 无归因参数、无域分流，已源码核实），限速域 429 会误伤并发上限——反证本方案 429 归因（E3-c）的必要性；准入队列无顺序公平（其公平在令牌桶维度，见 §22 措辞修正）、无缓存亲和路由（有缓存命中率遥测但观测不干预）——本方案的差异化点。

## 22. 差异化定位与借鉴清单汇总

**本方案相对两篇论文的差异化**：客户端网关视角（无服务端控制权）+ 宿主内插件形态（能拿到宿主会话元数据的上游优势）+ **429 归因（并发域/速率域）** + **准入队列顺序公平（per-identity 轮询/DRR）** + **缓存亲和绑定（session-chain/prefix-hash + 有界负载）** + **全局单例保证** + **原子性/pendingSignal** + **错误映射契约** + **真实 API 一手事实精度（M 系列：已测 M1/M2/M6，待测 M7/M8/M9）**。其中 HiveMind 侧的精确对照：429 归因完全没有（一律减半，源码核实）、单例完全没有（Redis 分布式是多实例协作不是单机唯一闸门）、多 upstream/亲和路由没有（架构即单 upstream；有缓存遥测但观测不干预）、**公平有——但作用层不同**（per-agent 令牌桶维度的无状态比例收缩 `factor = limit/aggregate`，不在准入队列、无顺序语义——**差异是公平作用的层，不是有无公平**）；SAGA 侧：准入顺序公平与亲和绑定只有服务端版本或没有。

**已采纳进设计**（本文章节；均为一等公民机制而非借鉴备注）：identityOf 工程卫生（§5.3）、AIMD 错误+延迟双信号与 notify_all 扩容（§5.5，均为 HiveMind 已实现机制的采纳）、熔断参数与半开探针（§5.7）、**提交前透明重试 + SSE Gate1/Gate2 + >120s 直通阈值（§5.13，P1 落地）**、负载余量 θ=0.8（§5.8.1）、双层超时纪律（§18）、计费形状归一与 usage MAX 合并（§17）、动态信号量实现方式（§2/§5.2）。

**待评估项**（有意不进首版）：紧迫度加权公平（SAGA AFS 单租户简化版，P2.5 后评估）；软/硬水位先行降档（SAGA——延迟通道已补主盲区，P2 扩展）；冷启动三级降级（亲和模块 P2.5）；容量探测的延迟反推（P2，与延迟通道共享基础设施）；Provider 画像库预置（P2.5 多 upstream 落地时随 upstreams 表沉淀，HiveMind 六套画像作形态参考）；任务提交 API / 依赖 DAG（HiveMind 的 MCP 任务层，与 §29.4-6 IPC 一并评估）。

---

# 第八部分 验证体系与测试床

## 23. 三层验证体系与纪律

| 层 | 载体 | 成本 | 覆盖 |
|---|---|---|---|
| **Layer-0 仿真层** | MockUpstream（本地假上游）+ LoadGen | 零 token，可反复、可入 CI | 调度内核全部行为断言（E1–E10） |
| **Layer-1 真实 API 微实验** | 真 DeepSeek/智谱 + 真 dsh，个位数小请求 | 近零（< ¥1） | 协议/缓存/retry/超时的事实问题（M1–M9） |
| **Layer-2 端到端** | 真 dsh + 真 API + 真子代理 fan-out | 一次 ≈ 数次小会话 | P3/P4 级验收（E14–E16） |

**为什么必须先建仿真层**：核心承诺（在途 ≤ C、零 429、AIMD 收敛、deadline 不误杀、停机不断流）在真实 API 上不可复现、不可注入故障、每次验证都烧钱。测试床从"P2 的一个条目"升格为**先于 P1 编码的地基**。

**验证纪律**：
1. **断言绑定**：每个实验显式写"验证设计哪一条"；无断言的实验不做（断言→实验覆盖矩阵 C1–C20 见验证方案，已并入本文各实验行）；
2. **交叉验证**：核心指标（在途数、429 数、计费 token）以 **MockUpstream 自报数据**为准，不信网关自报——被测系统不能既当运动员又当裁判；
3. **先仿真后真实**：真实 API 实验只回答仿真层回答不了的事实问题；
4. **通过标准可机判**：assert.mjs 拉三方数据自动判定，PASS/FAIL/BLOCKED（退出码 0/1/2）；
5. **失败也是产出**：每个实验写明"失败时说明什么、改哪里"（各实验的通过标准与失败判读见 §25 / §27）。

**成本纪律**：Layer-1 的实测预算按"请求条数"硬约束而非金额——M1–M6 一轮为 **≤20 请求**（实际 16，见 §26 实测纪律记录），**M 系列新增项各自独立预算：M7 ≤6、M9 =5**；Layer-2 的 E16 为 A/B 三轮真 fan-out（成本 ≈ 数次小会话），E15 影子期按 §27 样本量判据（≥200 有效请求 + ≥20 个并发高峰窗）而非按天数。

## 24. agentos-sim 测试床

**状态：✅ 已建成（P0.5，2026-10-09）**，位于 `工作区根目录\agentos-sim\`。零 npm 依赖（只用 `node:` 内置模块），Node ≥ 18。接口唯一基准 `CONTRACT.md`（改任何组件先改它）。

### 24.1 组件

```
agentos-sim/
├── CONTRACT.md            # 接口契约 v1.0（唯一对齐基准）
├── mock-upstream.mjs      # 假上游：容量/RPM 429 两域、流式、断开续跑全额计费、/__stats /__control、cache-sim
├── loadgen.mjs            # 负载发生器：原语（fanout/session/mixed/burstVsTrickle/abortAt）+ retry/deadline 语义 + runner
├── assert.mjs             # 断言器：E1–E10 注册表，PASS/FAIL/BLOCKED（退出码 0/1/2）
├── scenarios/             # E1–E10 共 13 个场景（E2 拆 a–d）
├── reports/               # 运行产物（*-report/-stats/-verdict.json、E1-RUNLOG.md、selftest/）
├── m-results/             # M1/M2/M6 实测记录与原始响应（run-m.mjs 复跑脚本）
└── test/                  # 组件自测脚手架（非交付面）
```

### 24.2 MockUpstream 旋钮与语义

`--capacity N`（在途 > N 返 429 并发域：亚秒 Retry-After）、`--rpm R`（滑动 60s 窗，窗满返 429 速率域：Retry-After 对齐窗边界）、`--latency-ms/--first-token-ms/--chunk-interval-ms/--chunks`（时延形态）、`--fail-rate/--hang-rate`（5xx / 永不响应，测 killAfterMs）、`--cache-sim`（按 api-key 记前缀哈希，`x-sim-cache: HIT/MISS` + 伪造 `prompt_cache_hit_tokens`）、`--usage-mode always|only-if-flag|never`、`--body-echo`（回显请求体哈希）。

**处理顺序固定**：RPM 检查 → capacity 检查 → fail-rate → hang-rate → 受理生成（**受理即全额计费；客户端中途断开：生成继续跑完、计费不退、slot 保持到生成完成**——真实上游行为，E1 浪费可见性依赖此条）。

仪表端点 `GET /__stats`：inFlight 时间序列（200ms 采样）、429 按域分计数、billed 计费台账、cache 前缀状态、recent 100 条请求。热改旋钮 `POST /__control`。

### 24.3 LoadGen 原语与 retry 语义

`fanout(N,{stream})` / `session(k,{grow})` / `mixed(fg:bg)` / `burstVsTrickle`（公平性专用）/ `abortAt(bytes)`（原子性专用）/ 可选 `--session-header`（模拟头档身份在场/缺席）。

朴素 retry 模型（模拟无网关现状）：`{backoffMs, factor, maxAttempts, timeoutMs, deadlineMs}`——timeoutMs 单次尝试超时；**deadlineMs 是整个逻辑请求的总预算**，预算耗尽时在途尝试被 abort（该请求计 failed，但 mock 侧已全额计费——正是双倍浪费机制）。每请求记录到达/首字节/完成时间、attempts、errorClass（ok | 429-concurrency | 429-rate | 5xx | timeout | deadline-abort | aborted | network）。

**已修复的集成 bug**：timeout 与 deadline 同刻触发误标（仅当 `timeoutMs < remainingMs` 才武装 timeout 计时器；预算到期一律归 deadline）——E1 第 2 轮 r5–r8 正确标注 `deadline-abort` 的前提。

### 24.4 运行方式与网关对接

```bash
cd /d/dsh/agentos-sim
node mock-upstream.mjs --port 9001 --capacity 4          # 1) 假上游（参数与场景 meta 一致）
node loadgen.mjs --run scenarios/E1_baseline.mjs --target http://127.0.0.1:9001 --out <绝对路径>/E1-report.json
node assert.mjs --exp E1 --mock http://127.0.0.1:9001 --report <绝对路径>/E1-report.json
node m-results/run-m.mjs                                   # M 系列复跑（真实 API，key 从 ~/.dsh/.credentials.yaml）
```

注意：相对路径按 CWD 解析，**一律用绝对路径**（踩过坑）。**E2+ 场景的网关驱动跑法**（BLOCKED 已解除）：

```bash
# 1) 起网关（upstream 指向 mock；完整示例见插件 设计说明.md）
DS_KEY=x node <插件>/dist/gateway/index.js --config agentos.config.json
# 2) loadgen 打网关端口（路径段 = upstream 别名，§5.1）
node loadgen.mjs --run scenarios/E2a_semaphore.mjs --target http://127.0.0.1:8391/deepseek-main --out <绝对路径>/E2a-report.json
# 3) assert 三方对账（mock 自报为准）
node assert.mjs --exp E2-a --mock http://127.0.0.1:9001 --report <绝对路径>/E2a-report.json
```

网关侧对齐状态（v2.4 回销）：① `/scheduler/stats` 字段 schema 已定版（`statsSnapshot()`，E2 断言按此收紧）；② 管理面端点已落地（TS 版口径，2026-10-16 勘误——旧文「三个端点」含 `/scheduler/admin/drain` 与 `/scheduler/self` 系 JS 版旧形）：`POST /scheduler/admin/config`（键白名单 + applier 校验，未注册键逐条拒绝 207 收敛）、`POST /drain`（E9 排水；loopback+Bearer）；**无 `/scheduler/self` HTTP 端点**——loop-lag/RSS/fd 自健康在进程内（SelfHealth 250ms 拍），经 health 端点 `self` 字段与 `/agentos/status` 暴露；均 Bearer 鉴权；③ E4 用专用 mock 实例（hang 请求永久占 slot）；④ mock usage 默认形态与真实两家不符（§17）——双形态旋钮仍待办（不阻塞既有判据，E2-b 走 body-echo）；⑤ `/__control` `latencyMs` 热改旋钮 ✅ 已落地（E3-e 已 PASS 反证，2026-10-10）；⑥ mock 上游侧中途断流旋钮 `--break-after-chunk N` ✅ 已落地（E7 扩展 8/8 已 PASS 反证）。⑤⑥ 的 CONTRACT.md 同步已随批次完成。

## 25. 仿真层实验 E1–E10

> 统一格式：验证断言 / 步骤 / 通过标准 / 失败说明。**本批 13 项已全部执行完毕（2026-10-09/10）**，v2.4 起结果详述收敛为单行结论——逐项完整证据（调参过程、反例复现、判据修订）见 `agentos-sim/reports/E2-E10-RUNLOG.md` 与 `E1-RUNLOG.md`。

| # | 名称 | 验证 | 核心内容 | 状态 |
|---|---|---|---|---|
| **E1** | 基线复现 | C1 问题存在性 | 直连 mock（capacity 4）+ fanout(10) + 朴素重试 → 429>0 且浪费可见 | ✅ PASS：429=14、浪费 600 tokens（100% 开销）；对照零浪费（§1.2） |
| E2-a | 信号量与排队 | C2+C19 | 网关 sem=4 下 fanout(10)：在途峰值 ≤4、mock 429=0、全部成功 | ✅ PASS：16/16 成功、双域 429=0、峰值=4、空闲档 P95 附加 248ms |
| E2-b | 字节级透传 | C3 | `--body-echo` 对比直连/经网关字节与分块（F2 放宽判据） | ✅ PASS：reqHash 同、分块逐字节同、TTFT −4ms |
| E2-c | 单例保证（含 TOCTOU） | C9 | 顺序双实例→客户端模式；并发冷启动→EADDRINUSE 二次探活；异己进程→拒绝 | ✅ PASS：三形态全过，实例恒 1 |
| E2-d | 未知端点直通 | C10 | sem 打满时 `/v1/models` 等即时返回不排队不计数 | ✅ PASS：探针 3–18ms、billed Δ=0、错误体与直连一致 |
| E3-a/b/c/d/e | AIMD 收敛/爬升/归因/熔断/延迟收敛 | C6+C7 | a 收敛不超调；b 冷启动 <5min；c 双域 429 分治；d 熔断 open 期间 mock ≈0；e 纯延迟劣化（无 429）sem 仍收敛 | ✅ a/b/d/e PASS（a 零超调、b 29.6s 爬回、e sem 5→1 零失败）；**c1 为 §31 已声明的 M7 前残余**（速率域窗边界 1–2s 落入 ≤1.5s 并发域启发式 → 误减 sem；M7 后已坐实「启发式为主」，窗边界校准随 E15） |
| E4 | 自适应 deadline | C4+C12 | fixed 对照组复现波次误杀；adaptive 实验组零误杀；"队列真死"watchdog 仍能杀出 | ✅ PASS（5/5）：fixed 恰杀 2 条反例复现；adaptive 10/10 零误杀；watchdog 相位网关先杀 4 条 |
| E5 | 公平性 | C5（F1 修订验收） | burst-vs-trickle 三配置：头档 DRR / 前缀类轮询 / 纯 FCFS | ✅ PASS（3/3）：头档 B P95 1477ms<2550ms（DRR 交错生效）；首轮 FAIL 系测试床头字段名错位（已修，M3 定版前以网关字段名为准） |
| E6 | 前缀哈希亲和 + 有界负载 | C8 | 双上游 cache-sim：亲和不丢缓存 / 同质塌缩疏散 / 漂移重绑 + CACHE_MIGRATE | ✅ PASS（P2.5 批次，33/33 零失败）：稳态命中率 100%、塌缩疏散 max/mean=1.00、CACHE_MIGRATE 稳态 0 → 漂移后 1（why=drift）；判据按 CONTRACT v1.2.1 |
| E7-a/b | 原子性与 pendingSignal | C11+C18 | abort-at 断开流：上游跑完、usage 有账、slot 保持；扩展：上游侧断流 → Gate2 单帧终态 + PRIMITIVE_BROKEN | ✅ PASS（7/7 + 扩展 8/8）：断开零 abort 全 drain、计费 parity 600=600；断流扩展单帧终态帧照记入账 |
| E8 | 事件循环税 | C16 | 插件形态 8 并发流 + 2MB 哈希 + ndjson 全开：P99 loop lag <50ms | 🔶 standalone 部分 PASS（p99=15ms）；**插件形态对比轮待 dsh 宿主（随批 B/E14）** |
| E9 | 优雅停机排水 | C16 | dispose 触发：≤30s 在途流 100% 完成；新请求 503+Retry-After；残余审计可查 | ✅ PASS（5/5） |
| E10 | fail-open | C16 | `SIM_FAULT=sched-error:1.0` 调度必抛：100% 直通成功、告警在场、恢复回归 | ✅ PASS（3/3） |

## 26. 真实 API 微实验 M1–M9 与实测结论

> **已完成 5/9**（M1/M2/M6/M7/M9，累计 27 个真实请求）——v2.4 起完成项收敛为单行结论（原始响应与复跑脚本见 `agentos-sim/m-results/`）；**挂起 4 项（M3/M4/M5/M8-live）保留全文**，全部阻塞于同一用户操作（改 live provider 配置 + 重启），解锁动作见 §30.1 批 B。

| # | 问题 | 状态 | 结论 |
|---|---|---|---|
| **M1** | 流式 usage 交付形态 | ✅ 完成（§17 矩阵） | 两家默认必交付（流式附 finish chunk、非流式必含）→ 抽头纯旁路；DeepSeek 非流式+stream_options=400；字段名分歧需适配层 |
| **M2** | 白名单注入的缓存安全性 | ✅ 完成（§16-2） | 注入后热命中 768 与基线完全一致 → F2 修订成立，红线放宽为"messages 冻结 + 仅流式可注入" |
| **M3** | deepseek 路由可接管性 + 会话头在场 + 子代理 prompt 形态 | ⏸ 挂起 | **M 系列里唯一能同时定 F1（identityOf 默认档）、F7（子代理前缀）、spike① 三个问题的实验，恢复后优先做**；需本地抓包服务器 + 改 live provider 配置 |
| **M4** | Retry-After × maxDelayMs | ⏸ 挂起 | 真实 dsh retry 遇 429+Retry-After 5s/30s 的行为；对照组调大 maxDelayMs；量化 §5.12 配套条件 |
| **M5** | baseURL 热切生效 | ⏸ 挂起 | 会话进行中翻 baseURL 不重启 → 下一请求走网关；验证"配置级侵入、秒级回退" |
| **M6** | 前缀增长/重写下的缓存行为 | ✅ 完成（§16-7） | 追加→命中前段（81%）；头部改写→全失效；重发→HIT；`hit ≈ (⌊prompt/64⌋−2)×64` |
| **M7** | 真实 429 响应头形态采集（归因地基） | ✅ 完成（2026-10-10，DeepSeek 单家——智谱无 key） | 1 对照 + 5 并发突发（max_tokens=1）**未触发 429**，且 200 响应亦无 `retry-after`/`x-ratelimit-*` → §5.5 归因落「启发式为主」分支坐实；429 头形态与 E3-c 窗边界校准转 E15 影子期机会主义采集。成本 < ¥0.1 |
| **M8** | dsh 客户端单请求超时（**第一优先，先于 M7**） | 🔲 纸面✅；live 步挂起（与 M3/M4/M5 同批，同需用户确认改 live provider 配置并重启） | 排队策略全部价值建立在「客户端愿意等」之上。① 纸面（✅ 已查得）：`streamIdleTimeoutMs` 默认 **300s 空闲看门狗**（仅读取未决时武装、到期映射 TIMEOUT、per-route 可配）+ pi-ai `timeoutMs`（HTTP/SDK 超时，默认未文档化）——**最坏静默窗 ≈210s < 300s，前提纸面成立**（§18 预算表）；② live：provider 指向本地 hang mock 实测真实放弃点 + 确认 `timeoutMs` 默认值。若超时 < admissionTimeoutMs 且不可调 → §31.1-4 退出条件 |
| **M9** | 流式 TTFT 基线 → L_target 经验值 | ✅ 完成（2026-10-10，DeepSeek n=5） | 口径对齐 SseTap（**首个非空 content delta**——首 SSE 块 ≈0–4ms 是 role 空块）→ median=338ms → `aimd.latencyTargetMs` 默认落 **350**（显式 null 停用；单家样本，智谱与 E15 再校准）。成本 < ¥0.1 |

实测纪律执行记录（2026-10-09）：共 16 个请求（预算 ≤20），每请求 `max_tokens ≤ 16`，间隔 ≥1.1s，重试 0 次；key 报告脱敏；千问经用户确认不可用跳过（M 系列 = DeepSeek + 智谱两家）。
实测纪律执行记录（2026-10-10，M7/M9）：共 11 个请求（预算 ≤20，M9 先 M7 后防互相污染），零失败；M9 流式口径含首块/首内容双记；M7 突发不重试；DeepSeek 单家（智谱无 key）；key 零落盘（临时文件，未入任何仓库）。脚本 `agentos-sim/m-results/run-m79.mjs`。

## 27. 子系统与端到端实验 E11–E16

> **E11–E16 全部待真机（批 B，§30.1）**；E11 已完成网关侧自动采证（2026-10-21 真实进程跑，`reports/e11-runs/` 9 格 + `reports/e11-worksheet.md`——判定列全「待判定」，dsh 侧人工观察未做）。可执行套件 = `docs/e-gates.md` + `scripts/e-gates/`（e11-cell 装配采证 / e14-doctor 双基址机判 / preflight）。
>
> **E11 判据修正（2026-10-21 真机首跑定论，v2.4 回写）**：八格中两格为**死契约行**——
> - **格 2（ADMISSION_TIMEOUT）**：**高-2 批已落地（2026-10-24），判据恢复 ADMISSION_TIMEOUT**——网关准入 race 已删除（race 超时交还调度核裁决，等待终点 = 调度核 watchdog）：深队列成员自适应 deadline 估计越 T1（`queueHardCapMs`）→ 503 `ADMISSION_TIMEOUT` + Retry-After（timeout 帧 retryAfterMs=1000）；队首豁免窗内件可能先收 QUEUE_TIMEOUT（同族两码并存，主判据 = ADMISSION_TIMEOUT）。指纹回声记入同路径真实可达。
> - **格 4（CIRCUIT_OPEN）**：§5.7 方向差异定版「open 期间**排队不转发**、fail-closed 于上游 / fail-open 于用户」（E3-d 验收原文），全树无任何 throw `CIRCUIT_OPEN` 的代码路径——open 态排队者由调度核 watchdog 收成 QUEUE_TIMEOUT/ADMISSION_TIMEOUT（高-2 起 race 交还裁决，帧码随等待时长而定）。判据**定版回收**为 503 QUEUE_TIMEOUT + 「open 窗内 mock ≈0」实证（排队不转发；不新造 throw 路径）。
> - 两行契约仲裁**已于高-2 专项批落地定版（2026-10-24）**：格 2 恢复 ADMISSION_TIMEOUT、格 4 CIRCUIT_OPEN 行定版回收（与格 7 Gate1 尝试数语义=中③的联动仲裁仍留中③批）。

| # | 名称 | 验证 | 核心内容 | 状态 |
|---|---|---|---|---|
| E11 | 错误码 ↔ dsh retry 映射 | C20+F6 | 逐类制造网关错误观察 dsh 行为，填满 §5.12 映射契约表——任何一格"意外行为"（如 503 被判致命终结会话）都要改映射；**须注入持续 5xx 与持续排队失败（QUEUE_TIMEOUT 循环重发）两种场景，逐格断言端到端总尝试 ≤6（§5.12 计数口径）**；格 2/格 4 判据按上方修正执行 | 🔶 网关侧采证完成（2026-10-21）；dsh 侧判定待批 B |
| E12 | mem 模块 + Windows 专项 | C14 | 配额 OOM / TTL GC / 归档清理 / 孤儿回收 / **文件占用重试队列 + 补偿删除（真实杀毒环境复测）** / 路径逃逸拒绝 / persist 存活 | ⏸ P6（**内核级预演已绿 2026-10-10：tests/p6 377 断言覆盖上列全部可离线项；正式验收需真 dsh 会话经 mem_* 工具**）⚠️ **mem 子系统已于 0.21.0 精简批移除，本行作废（留档）** |
| E13 | console 托管 | C13 | async 即返 + 信号量无关 / steer 中断回投 + 在途顺延 / CP936 编码 UTF-8 化 / windows-guard 共治 / **僵尸收割（taskkill 杀 dsh 后无残留 pwsh）** / 归档阻塞窗 | ⏸ P4（**内核级预演已绿 2026-10-10：tests/p4 225 断言含 5 真进程收割例，PS 命令 Base64 提交定版；steer/工具注册/windows-guard 共治与正式验收需真 dsh**） |
| E14 | 六插件共挂兼容 | C15 | 全插件冒烟 + 启动日志无 skipping + doctor 重名检测为空 + context-trim 成功门控本插件注入物。**真机修正（2026-10-21）**：① D1/D2 的 `/agentos/*` 路由挂宿主 webServer（= GUI 端口）——desktop 启动时序下宿主服务晚于插件壳激活，旧 `ctx.get` 探测恒 404，已改 `mountOnService`（已在即挂 / 缺席 `ctx.inject` 等到场 / 真缺席跳过）；② e14-doctor 双基址（`--base` GUI 端口 / `--gateway-base` 8391）；③ D2 按 status 自报 `taskmgr.auth` 判 SKIP/FAIL（鉴权未启用 = 匿名 200 不误判 FAIL） | ⏸ P7（机判脚本已就绪并经真机首跑校准） |
| E15 | 影子模式试运行 | A2 模块 | `mode=shadow`（sem=∞ 纯代理 + 全遥测）采集：真实并发轨迹（C 经验值）、fan-out 分布、流式占比、前缀重叠度、loop tax、429 基线 → 回写 §14 默认配置。**样本量判据：≥200 个有效请求样本且含 ≥20 个 fan-out ≥4 的并发高峰窗口——不足则延长采集（3–7 天是下限不是上限）**。工具链已备：shadow-profile.json 周期落盘 + judgeShadowSampleSize + suggestConfigTuning（v0.8.0）+ **序列聚合机检**（aggregateShadowDumps 重启三信号分段/高峰拍保守累计/gap 只报告不否决 + judgeShadowSequence + `scripts/shadow-judge.mjs` CLI，v0.9.0）+ **单拍幂等采样器 `scripts/shadow-capture.mjs`**（真机修正批：同拍覆盖、源缺席静默容忍退出码 1、keep 上限删旧——供无窗计划任务或手动定时调用；**调度载体待拍板**：此前每分钟 schtasks 因闪黑框已删，恢复须网关在跑 + 无窗注册） | ⏸ P3 前置（待批 B：desktop 重启 + logDir 已配）⚠️ **shadow 子系统已于 0.21.0 精简批移除，本行作废（留档）** |
| E16 | 端到端真实对照 | C1+C18 终验收 | **前置校验（显式项）**：真实上游「受理即计费 + 断开不退款 + 生成继续跑完」语义复核（E1 浪费模型的前提——若不成立，浪费形态不同且 E16 指标须重定义）；真 dsh + 真 DeepSeek + fanout(10) A/B 三轮取均值：网关轮 429=0、零失败、计费 ≤ 直连、墙钟 ≤ 直连×1.3、缓存命中占比 ≥ 直连 | ⏸ P3 |

## 28. 思想实验三轮修订对照表（F1–F13）

> v2.1 ← 可行性分析；v2.2 ← 子智能体思想实验；v2.3 ← 验证方案第三轮（F 系列）。全部修订已并入本文对应章节。**本节是 §5–§9 多处条款（尤其 §5.13 的 F2 透传红线、§5.9 的 F4 TOCTOU、§5.12 的 F6 映射契约）的溯源表**——查某条设计"为什么是这样"时先看本节；对标复核修订（v1.1–v1.3 轮）见附录 C。

| # | 严重度 | 发现 | 修订（落点章节） |
|---|---|---|---|
| F1 | 高 | "B 档按 sessionId 轮询"内部矛盾——B 档没有 sessionId | `identityOf(req)` 三档身份合成器（§5.3）；公平降级为前缀类粒度；任务管理器分级渲染（§10.2） |
| F2 | 高 | usage 记账与"字节级透传"矛盾——流式 usage 依赖请求方 include_usage | 透传红线精确化"messages 冻结 + 白名单注入"（§5.11/§16）；M1/M2 实测定版：纯旁路为主、注入须 stream=true 前置 |
| F3 | 高 | 请求 → upstream 映射机制未定义（多 upstream 同端口不可分辨） | 路径寻址规范 `/<upstreamId>/v1` + alias 注册表（§5.1，模块 B6） |
| F4 | 中 | 单例探活 TOCTOU：并发冷启动必然踩中 | EADDRINUSE ≠ 探活失败：二次探活（5×100ms）→ 转客户端模式（§5.9） |
| F5 | 中 | 任务管理器 per-session 归因与"中断该会话"依赖身份，B 档不成立 | 按 identityOf 档位分级渲染，中断按钮隐藏而非报错（§10.2） |
| F6 | 中 | 错误 → HTTP 状态 → dsh retryableCodes 映射契约缺失；"重试优先级+1"无法直接实现；429 内部吸收无上限 | 错误映射契约表 + 指纹回声窗口 + 吸收上限 2 次 + drain 期 503 语义（§5.12，模块 B5，E11 验收） |
| F7 | 中 | 前缀哈希亲和同质塌缩（同工作区共享 AGENTS.md → 前缀全同）；"子代理近似继承"假设存疑（子代理有自己的 system prompt，绝对前缀从 0 就不同） | 接受类粒度 + 有界负载疏散 + 不达标加盐（§5.8.1）；删除"跨代继承"表述，改为"子代理自身多轮亲和成立"（E6-b/M3 定案） |
| F8 | 低 | 文档不一致：前缀哈希 4096B vs 512B | 统一 512B、`affinity.prefixBytes` 可配（§13.2/§14） |
| F9 | 低 | console 孤儿 shell：dsh 崩溃后 pwsh 泄漏 | shell PID 台账 + 启动收割（§8.2，模块 C8，E13-⑤） |
| F10 | 低 | drain 期新请求语义未定义 | 并入 F6：快速 503 + Retry-After ≥ 剩余排水秒数（§5.12） |
| F11 | 低 | job 保留期与 scratch TTL 相等造成边界竞态 | job retention 23h 严格 < scratchTTL 24h（§8.2） |
| F12 | 中低 | console job 与会话归档互锁无上限 | 门控最大阻塞窗 10min 可配，超时 kill + 落盘保留 + 日志降级（§8.2，E13-⑥） |
| F13 | 低 | RPM 域"收紧令牌桶"机制未定义 | 对称小 AIMD + Retry-After 窗边界校准（§5.5，E3-c 附带验收） |

---

# 第九部分 演进路线

## 29. 功能模块全景图

> 设计书盘点项 + 验证方案十个新模块（A1/A2/B3–B6/C7–C10）合并为一张总表。标 ✅ 的已建成。

> **⚠️ 2026-10-13 勘误（改名事故次生损失）→ ✅ 2026-10-14 重建收官**：本表与 §30 中标记
> 「2026-10-10/11 已落地」的以下条目，其代码曾随 2026-10-11 目录改名（.git 丢失、仅工作树
> 迁移）一并丢失：A2 shadow-telemetry、B3 identity-ledger、B4 usage-adapter、C10
> cache-telemetry（含迁移计数）、网关事件流、§29.4-1 事件总线 / §29.4-2 预算 / §29.4-4
> usage 对账、§29.4-13 容量探测、§29.4-14 去重窗口、§29.4-18 红灯板、C7 哨兵、C8 台账
> 收割内核、P4 console、P5 taskmgr+面板、P6 mem、sentinel/discipline/tools 壳件。
> **两批重建全部进树**：v0.6.0（遥测层 + P8 数据内核）+ v0.7.0（P4/P6/P5 内核 + 壳后半 +
> buildSys 总接线；selfcheck 15 + smoke 29 + shellcheck 17 + node:test 467 全绿，批次映射
> 见 设计说明.md「v0.7.0 重建批次映射」）。本表与 §30 的「已落地」表述自 v0.7.0 起重新
> 与仓库一致；字段契约幸存文档（docs/telemetry-notes.md 等）保留作历史依据。
> 真机门（E11–E14/M3/E15/P3）不受重建影响，照旧等用户。

### 29.1 验证支撑类

| 模块 | 内容 | 落点 | 状态 |
|---|---|---|---|
| A1 `agentos-sim` 测试床 | MockUpstream + LoadGen + assert.mjs；调度内核 CI 回归；混沌套件地基 | P0.5 | ✅ **已建成** |
| A2 影子模式（shadow/enforce 双态） | shadow 态 sem=∞ 纯代理 + 全遥测（usage/前缀重叠/并发轨迹/loop tax），一键切 enforce；为容量探测提供真实数据 | P2.5–P3 之间，E15 验收 | ✅ 骨架随 P1 + **遥测面已落地（2026-10-10，P2.5：`shadow-telemetry.ts`，fan-out 直方/前缀塌缩率/在途轨迹环形，shadow 态挂载、enforce 零开销）**；E15 报告消费随 P3 |

### 29.2 语义补洞类

| 模块 | 内容 | 落点 |
|---|---|---|
| B3 `identityOf(req)` 身份合成器 | 三档实现自动择优（头→前缀类→路由）；消费者：DRR 公平、亲和绑定、任务管理器归因、选择性 pendingSignal、per-session 记账；档位进 stats | ✅ P1 基础版 + **P2 完整消费已落地（2026-10-10，`identity-ledger.ts`：档位分布/per-identity 记账/在途排队/top-16，E5 头档 DRR 实测生效）**；头档字段名待 M3 定版；**亲和绑定已随 P2.5 落地**（池内 bindingKey：sess:/pfx: 两档，POOL 消费）；任务管理器归因/pendingSignal 消费留 P4/P5 |
| B4 响应旁路抽头 + 白名单注入器 | SSE 旁路解析 usage/缓存命中/TTFT；`usageInjection: auto|off`；数据进事件总线 | ✅ P1 `SseTap` + 注入器（默认 off）+ **P2 字段适配层已落地（2026-10-10，`usage-adapter.ts`：canonical {input,output,cacheRead,cacheWrite}，DeepSeek 扁平/OpenAI 嵌套/Anthropic/流式两形态）+ 进程内事件流（`events.ts`，P8 才桥接宿主总线）** |
| B5 错误语义映射与 retry 协调器 | 错误分类学 → 映射契约表；指纹回声提级；429 吸收上限；**总尝试不变量（≤6）核算** | ✅ **P1 已实现**（errors.js + selfcheck 机检） |
| B6 upstream 寻址与 provider-alias 注册表 | 路径解析、alias 映射、alias 默认优先级、doctor 接管清单核对 | ✅ **P1 已实现**（routes.js） |
| B7 重试终止语义 | Gate1/Gate2 状态机 + 提交前重试策略 + 原语异常终止收尾（`PRIMITIVE_BROKEN`）；实现载体 `src/retry.ts`（§13.1；v0.20.7 结构批后为 `src/kernel/retry.ts`） | ✅ **P1 已实现**（retry.ts + proxy.ts；现 `src/kernel/retry.ts` + `src/kernel/proxy.ts`） |

### 29.3 运维韧性类（把"静默失效"变成"必然告警"）

| 模块 | 内容 | 落点 |
|---|---|---|
| C7 `agentos-sentinel` 持续哨兵 | **v0.21.0 移除**（告警无通知通道，桌面单机无消费者；历史落点见 git） | — |
| C8 进程台账与孤儿收割 | shell/job PID 台账、启动收割、retention 调度、归档阻塞窗执行器 | ✅ **P4 内核已实现（2026-10-10，`console/ledger.ts` shells.json 原子写 + bootId 陈旧判定 + `reclaimOrphans` 启动收割，插件壳启动即执行；真 dsh 收割验证随 E13）** |
| C9 网关自健康（self-health） | loop lag 采样器、RSS/fd 预算、请求体上限 16MB、ndjson 写盘背压；`/scheduler/self`；超标产生"建议 standalone"事件 | ✅ **P1 已实现**（stats.js）**（v0.10.0 端点口径勘误：无 `/scheduler/self` HTTP 端点——自健康在进程内，经 health `self` 字段与 `/agentos/status` 暴露；历史批曾供 C7 loop-lag 核对，随其移除作废）** |
| C10 缓存遥测 | per-upstream/per-identity-class 命中率与迁移计数时序；命中率骤降告警 | ✅ **采集面已提前落地（2026-10-10，`cache-telemetry.ts`：10s×30 桶环形命中率 + 骤降告警 `CACHE_DROP_ALERT`）**；**迁移计数与 P2.5 亲和验收消费已落地（2026-10-10：cache_migrate 事件→per-pool 计数/≤32 环形时序/CACHE_CHURN 告警 + CACHE_MIGRATE/CACHE_CHURN 审计行，E6 实证）** |

### 29.4 设计书既有盘点项（P0/P1/P2 完善度）

| # | 机制 | OS 类比 | 落点 |
|---|---|---|---|
| 1 | 统一事件总线 `agentos.events`（中断向量表）：收拢网关 pendingSignal、console notify（v0.21.0 起 5 频道） | 中断向量表 | ✅ **P8 内核已实现（2026-10-10，`events.ts` AgentosBus：频道注册表/通配订阅/有界重放环/慢消费者隔离不反噬发布方；壳层 emit 桥接已通 console.*、mem.reclaim 与网关 admission 限流事件（2026-10-11 壳后半落地））** |
| 2 | ~~预算管理~~（**v0.21.0 移除**：BudgetManager + 准入闸门 seam + BUDGET_BLOCKED 契约帧，历史见 git/CHANGELOG） | 电源管理 | — |
| 3 | 审计日志（syslog）：所有"系统调用"统一结构化流水，可回放可检索 | journalctl | ✅ P1 已实现（AuditLog ndjson） |
| 4 | usage 对账（记账员）：网关重启/断流残余"上游已计费但 dsh 没收到结果"逐条对账（请求 id × 上游 usage × 交付状态） | 内核审计 | ✅ **P8 内核已实现（2026-10-10，`reconcile.ts` DeliveryLedger：commit/deliver/break 三事实行 append-only ndjson、崩溃残余 stale 标记、按 upstream 对账报告；字段名对齐审计行（id/t）可 join 交叉验证；埋点已落壳层事件桥（2026-10-11：admission admitted→commit / usage→deliver；**break 事实当时漏接——审计 AG-26 实证全 src 无 ledger.break( 调用，本行彼时口径失实；2026-11-08 内核批补齐：gateway 建补账实例 persistKinds=['break'] 同 delivery.ndjson 落盘聚合，break 时机 = 无交付离场三路**），插件壳已挂 loadExisting）** |
| 5 | 用户与组（多 preset 隔离）：per-preset 配额（并发份额/mem/预算），挂 `dsh-agent-preset-registry` 记账 | cgroup | P9 |
| 6 | IPC 规范化：信箱语义（投递/已读/过期），与任务管理器联动"谁在等谁" | pipe/信箱 | P9 |
| 7 | cron 感知：不重建（dsh-schedule 是 per-session 提醒，需重新评估）；只补调度器感知 | 守护进程 | P9 重评估 |
| 8 | 混沌测试套件：脚本化注入 429/超时/断连/重启/配额打满，断言零重发、fail-open 生效、无孤儿 | 内核测试 | 🔶 部分（E 系注入器 + smoke/selfcheck 已覆盖 429/超时/断连/配额/停机/单例诸形态；独立常态化混沌套件未建——归 P9 重评估） |
| 9 | 快照与恢复（休眠）：会话挂起——释放全部资源、需要时唤醒 | 休眠 | P9 |
| 10 | Web 检索池化：web_search/fetch 接入"资源池"抽象（第三种池） | — | P9 缓 |
| 11 | 优雅停机/排水（含 per-upstream 可配 drain，仅热重载场景有意义） | graceful shutdown | ✅ P1 已实现 |
| 12 | 元数据通道（进程身份传递）：向上游提需求（provider 透传自定义 header）+ 弱通道自建（system 首条头部短指纹，需实测缓存影响） | — | ⏸ 评估后未采纳进首版（A′-2 静态头路由 + 路径寻址已够当前档位；相关死键/未消费头登记 §29.5-⑰⑲；若 M3 后头档需求变化再启） |
| 13 | ~~容量探测~~（**v0.21.0 移除**，默认 off 从未启用） | CPU 拓扑探测 | — |
| 14 | 请求指纹去重窗口：2s 内字节级相同请求合并转发（**首版仅非流式**——流式 fan-out 双投递复杂度与收益不成比例） | — | ✅ **已实现（2026-10-10，`dedup.ts`，默认 on；只合并在途不缓存结果）** |
| 15 | 多 key 故障轮转：同 upstream 多 apiKeyEnv，按 key 独立 AIMD；只做故障轮转不做负载轮转（轮转=主动接受冷缓存） | — | ✅ **已实现（2026-10-10，P2.5 批次：`keys.ts` KeyPool per-key 三态+AIMD、401/403 与 per-key 429 地板轮转、60s 复活冷却、KEY_FAILOVER/KEY_DISABLED/KEY_POOL_EXHAUSTED 审计、stats keys 视图；unit.sem=max(active keys)，单 key 逐位退化现状）** |
| 16 | 配置热校验：改配置先 dry-run（可达性/key/端口），失败拒绝生效并回滚 | kconfig dependency check | ✅ P1 已实现（admin/config 键白名单校验）；P3 扩 dry-run |
| 17 | 双活网关仲裁：standalone 探活仲裁（health 探测 + EADDRINUSE 二次探活，§5.9），后者发现即退出告警 | init 锁 | ✅ P1 已实现（§13.4） |
| 18 | 会话级背压可见性（SIGXCPU）：限流事件推任务管理器红灯 | 信号 | ✅ **已落地（2026-10-11，`taskmgr/redlight.ts` RedLightBoard：admission backpressure/timeout 且 sess: 身份置红 10min TTL + 总线 `gateway.pending-signal` 事件；E13 面板侧目验随真 dsh）** |
| 19 | 网关自身资源上限（内核不可 OOM）：排队项内存上限、ndjson 轮转、stats 环形缓冲有界 | — | ◐ 排队项上限（queueMax）与 stats 环形缓冲有界 ✅；**ndjson 轮转未实现**（2026-10-21 复核勘误：audit 文件无限增长，仅内存缓冲有背压——旧 ✅ 标记过宽；随批 D 或独立小批补轮转） |

**不加什么（防过度设计，两轮一致）**：ML/预测式调度、网关层语义缓存/响应复用（红线）、跨机/多用户形态、sentinel 自愈、跨 upstream 主动负载轮转、网关层自动 provider 故障转移、MLFQ 动态降级。

### 29.5 v2.3 ↔ TS 实现审计登记册（22 条）

> 来源：2026-10-21 v0.10.0 批前的 **DESIGN v2.3 ↔ `src/` 全量对照审计**（逐条编号原件见 [`设计说明.md`](设计说明.md)「v0.10.0 审计登记」小节）。总数 22 = 高×2 + 中×9 + 低×11。账务（2026-10-25 定版批复核）：**v0.10.0 批内修 4 条**（⑥⑨⑭⑯）；**高-1/高-2 两专项批清 2 条**（v0.11.0，2026-10-24）；**v2.4 整理 + v0.11.0 中批 + 2026-10-25 定版批清 13 条**（③④⑤⑦⑧⑩⑪⑫⑬⑮⑳㉑㉒）；**余 3 条登记待批**（⑰⑱⑲，低危配置口/头消费项）。**v0.15.1（2026-10-31）增登 2 条**：㉓（真机 P0 级缺陷，即日销账）+ ㉔（多 key 语义待批）。**v0.16.0（2026-10-31）增登 1 条**：㉕（面板观测口径双失真，即日销账）。**v0.17.0（2026-10-31）增登 1 条**：㉖（rc.3 宿主工具 output 契约缺声明致十一件工具全静默未挂〔真机 P1，headless 引导实证〕+ 设置页精简，即日销账）。本节是登记项的正文登记处——修复时须回本节与设计说明原件同步销账。

**高（大手术，专项批）**：

- **高-1［§5.2/§6.1/§15-7］流式透传红线未达**：`forwardOnce` 为全量缓冲模型——无逐块 pipe、无 `maxResponseBytes`（`KILLED_OVERSIZE` 缺失）；客户端可见首字节 = 上游完整响应完成时刻，dsh `streamIdleTimeoutMs=300s` 的空闲钟口径全变，§18 预算表与 E7 判据在缓冲模型下不成立。**拍板二选一**：① 实现侧补 isSse 真 pipe + 响应字节上限（向本文 §6.1 设计靠拢）；或 ② 回写本文定版「缓冲网关」并重算 §18 最坏预算与 E7 判据。**✅ 已落地（拍板 = ①，2026-10-24 高-1 专项批，v0.11.0 合入）**：`forwardOnce` isSse 真 pipe（首字节随上游首块）+ `gateway.maxResponseBytes`（缺省 50MB）+ `KILLED_OVERSIZE` 双口径契约；§5.2 实现注记、§15-7、E7 双口径判据（docs/e-gates.md）已回写。
- **高-2［§5.2/§5.12］调度核死路径四件 + T1 双义键**：网关准入 race（`firstArrivalTs + admissionTimeoutMs` → 503 QUEUE_TIMEOUT）在合法配置下恒先于调度核 deadline（normalizeConfig 机检 `deadlineMs ≥ admissionTimeoutMs` ⇒ `computeDeadline` 恒更晚出手）⇒ 调度核 watchdog、自适应豁免、`ADMISSION_TIMEOUT`、指纹回声的集成路径**四者皆死代码**（仅单测可达）；且 `deadlineMs` 一键双义（T1 硬顶 vs watchdog 时钟）。**修法**：race 超时交还调度核裁决 + race 路径补 echo 记入 + 拆双义键。落地后 E11 格 2 判据恢复 ADMISSION_TIMEOUT、格 4 死契约行一并仲裁（§27 注记）。
  **✅ 已落地（2026-10-24 高-2 专项批）**：准入 race 删除（等待终点 = 调度核 watchdog，QUEUE_TIMEOUT/ADMISSION_TIMEOUT 经 acquire 拒绝帧真实可达）；echo 记入随调度核 `timeout()` 统一路径真实可达；双义键拆为 `gateway.queueHardCapMs`（T1）/`gateway.watchdogMs`（T2），旧键 `gateway.deadlineMs` 兼容映射两键 + `warnConfig` 响亮告警；ADMISSION_TIMEOUT 帧补 Retry-After（1000ms，兑现 §5.12 契约行）。E11 格 2 判据恢复 ADMISSION_TIMEOUT、格 4 CIRCUIT_OPEN 定版回收（docs/e-gates.md 同步）。回归：`tests/high2/race-handover.test.mjs` 四件（ADMISSION_TIMEOUT 可见 / watchdogMs 可达 / 拆键兼容映射 / echo 提级 e2e）。

**中（登记待批 = §30.1 批 D）**：

- **③**［§5.13/§5.12］Gate1 尝试数语义统一 ✅ **定版（2026-10-25，以实现为准）**：`gate1MaxAttempts` = **Gate1 域总尝试上限**（缺省 2 ⇒ 单次 dsh 派发内至多 2 次上游尝试），**非「重试次数」**——本文 §5.12/§5.13/§14.1/§14.4/附录 A 已统一改写该语义；per-upstream 键名 `retry.maxRetries` 属历史遗留、语义同总尝试数（键不改名，避免破坏挂载配置）。**E11 格 7「mock received=3」判据相容不改**（装配配置即 `gate1MaxAttempts:3` ⇒ Gate1 域 3 次尝试）；`retry.maxTotalAttempts ≤ 6` 机检不变。
- **④**［§14.1］per-upstream `baseConcurrency`/`killAfterMs`/`drainMs` 三键进 normalizeConfig ✅ **已清（v0.11.0 中批④）**——进 normalize + 消费，非法/越界响亮忽略回退全局（§14.1/机检清单同步）。
- **⑤**［§14.3］热更矩阵收窄回写 ✅ **定版（2026-10-25）**：热更面收窄为 admin 白名单 6 键（内置 4 + 预算 2），**逐键补 applier 拍板不做**（热更面越大验收面越大，收窄是安全侧；扩面须走 §29.4-16 seam 逐键立项）——§14.3 定版注。
- **⑦**［§11］排队时长 P50/P95 入 `statsSnapshot`（`queuedSamples` 已采被 void 弃）+ 审计行补 queuedMs/priority ✅ **已清（v0.11.0 中批⑦）**——`statsSnapshot.queue{samples,p50Ms,p95Ms}`（环形 256）+ 审计行补 queuedMs/priority。
- **⑧**［§5.5］`minConcurrency`/`maxConcurrency` 配置化（现硬编码 1 / 2×concurrency）✅ **已清（v0.11.0 中批⑧）**——缺省 1 / max(2,2×C) 行为零变化，min>max 拒启（机检⑤）。
- **⑩**［§13.4］`gateway.standalone` 接管开关 ✅ **定版回写降级（2026-10-25）**：standalone = **CLI 自托管形态、插件侧无开关**，`gateway.standalone` 配置键不复存在，本文 §12.3/§13.2/§13.4/§30/§31 已统一改写、不留「待实现开关」字样。
- **⑪**［§12.2/E14-D1b］doctor 工具重名检测（status 增 `toolNames` 回显；现退化恒真——插件工具面 mem＿＊八件 + console＿＊两件内部零重名）✅ **已清（v0.11.0 中批⑪）**——status doctor.toolNames 视图 + D1b 去退化（duplicate+missing）。

**低（随手修 = 批 D）**：

- **⑫**［§14.1］配置全表按 TS 键面重写 ✅ **v2.4 已清**（§14.1 重写 + 常量化清单明示）。
- **⑬**［§5.12］指纹回声键应 = identity 而非去重指纹 ✅ **口径注记定版（2026-10-25，取「口径注记」半、不采纳「acquire 带体哈希」）**：回声提级键定版 = **identity（会话身份键 ext:/hdr:/pfx:/rt:，scheduler.ts echo Map 键）**——去重指纹（§29.4-14 body 哈希）只服务 dedup 窗口，两键各司其职；同 identity 不同 body 的重发（E11 格 1/8 场景）恰靠 identity 口径获得提级。E11 执行单「同指纹回声提级」措辞按「同 identity」读。
- **⑮**［§5.8/§14］routing 顶层亲和键继承链 ✅ **注记定版（2026-10-25）**：顶层 `routing` 只有 `escalateAfterRetries`/`workStealMaxShare` 两键；亲和参数全部在 `pools.<id>` 池级（缺省 512/0.8/1.25 = pool.ts `DEFAULT_*` 常量），**顶层→池级无继承路径**——§5.8.1/§14.1 注记已回写。
- **⑰**［§5.11］`usageInjection` 配置口（实现默认 off、无调用点——两家默认交付 usage，注入无必要）。
- **⑱**［§5.3］`identity.mode` 配置口（现为 auto 择优、不可强制指定档）。
- **⑲**［§5.4］`X-AgentOS-Role` 头消费（A′-2 设计档的静态头，实现未消费）。
- **⑳**［§5.2］adaptive deadline 的 ahead 口径（现全队长，保守方向——需否改「队长+busy」待定）✅ **口径注记定版（2026-10-25）**：ahead = **全队长**（`queueLen()`，不分优先级、不计在途 busy）→ 估计偏长 → deadline 偏紧 = **方向保守**（宁可提前超时可见、不无限沉默等待）；精细豁免的 waves 公式已计入 busy。是否改「队长+busy」待 E15 影子数据再议，现按注记定版（§5.2 ahead 口径注）。
- **㉑㉒**［§13.1 等］零散文档与目录树布局数字 ✅ **v2.4 已清 + 2026-10-25 定版批复核补漏**：§13.1 树补 v0.11.0 实况（tests 700 用例与目录清单、proxy.ts 双形态注记）、§14.1 常量值速查抄自 src 实值。
- **㉓**［§29.4-15］**单 key upstream 被 semCap 钳到 1（真机 P0 级）** ✅ **已落地（v0.15.1，2026-10-31）**：gateway 接线对每个 upstream 无条件 `setSemCap(alias, () => kp.activeCount())`，而单 key `activeCount()` 恒返 1 ⇒ enforce 态 `effectiveSemLimit = min(concurrency, 1) = 1`，**整网关任意时刻在途 ≤1**——「10 子代理全挤一个 API、面板只有一个核心、36 请求 44% 失败（9 QUEUE_TIMEOUT + 7 WATCHDOG）、排队中位 14s」的真根因；v0.14.3（serviceMs）/v0.14.4（身份盐/遥测）/v0.15.0（filler 反塌缩）三轮修复均在修 `min()` 左项，cap=1 地板无人触及。与 keys.ts 细则 3「单 key 时网关行为与无池现状完全一致」自相矛盾的根子 = keys.ts 接线建议第 3 条旧文「upstream 并发上限 = activeCount()（单 key 恒 1）」被照搬接线（0d1fd84 p2.6 起）。**修法**：接线加 `keys.length > 1 && enforce` 守卫——单 key 回落 `unit.semLimit()`（concurrency/AIMD 管），多 key 档封顶语义原样；keys.ts 细则 3 与接线建议同步定版。回归：`tests/keys/semcap-wiring.test.mjs` 四用例（单 key enforce 在途 ≥3〔旧代码实测 =1 复现 bug〕/ 双 key 封顶恰 =2 / shadow 不封顶 / 单 key 低并发回落恰 =concurrency）。
- **㉔**［§29.4-15］**多 key 档 sem 封顶语义重审**（登记待批，随真实多 key 部署立项）：`cap = activeCount()` 隐含「每 key ≈1 并发」——对 GLM（单账号真实并发 ≈4-5）过紧，2 key 池被钳到 2；且 per-key 429 → 60s 冷却会把 cap 周期性打到 0-1（单 key 档靠细则 3 early-return 幸免，多 key 档会被冷却周期性掐死吞吐）。候选语义：`activeCount × perKeyConcurrency`（新增配置口）或彻底不封顶、靠 429 吸收/冷却 + AIMD 自然节流；与「多 key 只做故障轮转不做负载轮转」（pick 恒首选，在途全压首选 key）的现实组合下，封顶的原始动机（防 4 key 打爆）本身存疑。
- **㉕**［§10/§11 观测口径］**面板双显示失真：队列深度 1Hz 采样混叠 + tok/s 口径把 prompt 摄入算进生成** ✅ **已落地（v0.16.0，2026-10-31）**：真机十并发实证窗（150/150 ok，2026-10-31 12:25-12:28）审计重建——① 109/150 请求 queuedMs>0、队列深度真峰 9，而 1Hz 点采样（`totals.queues`）只见 2-3（queuedMs 中位 1.42s/p90 5.97s 的尖峰几乎全落两次采样之间）；② `tokensTotal = input+output` 差分把 prompt 摄入（input 272,732 tok vs output 30,513 tok ≈ 9×）算进速率，面板 1657 tok/s vs 真实生成 167。**修法**：A = Unit 秒桶环形（3×1s）pushItem 记区间峰值（队列深度只在入队增长，push 瞬间即精确），**读取不消费**（statsSnapshot 三读者互不偷峰值，衰减靠环形过期）→ wire `queuesPeak/pressurePeak` → 面板「在途 X＋等待 Y（峰值 Z）」+ 峰值行（开启以来 max，点击复位）；B = 台账/identityTokens/TaskRow additive 拆 output/input 两列 + per-upstream EMA(output÷serviceMs)（α=0.25，v0.14.3 请求级 serviceMs 供数）busy 加权透出 `estOutputTokPerSecPerSlot` → 客户端 headline = EMA×在途（≤120s 新鲜样本优先）→ 池级 output 窗口差分兜底，摄入单列副线，空闲归零。调度语义零改动（v0.15.1 semCap 守卫不动；身份塌缩缺口〔pi-ai 无会话头〕仍归 P3 接管层独立立项）。回归：新增 13 用例（tests/sched 4：区间峰值读取不消费/秒桶过期/EMA 收敛/喂样守卫；tests/p5 5：normalize 透出+防御、totals Σ/加权、行级拆分；tests/p5/client 4：pickRate、totalsView 防御、renderQueues 峰值行+复位、池级引擎口径）——selfcheck 15 + smoke 29 + shellcheck 21 + node:test 790（777+13，全量并发下单例 ENOTEMPTY 竞态 flake 属预存，基线同样复现，复跑即绿）。

**已修销账**（v0.10.0 批内）：⑥ C7 loop-lag 数据源（读不存在的 `/scheduler/self` 恒 unknown → 改读 health `self.p95`，E8 阈值告警复活）；⑨⑭⑯ 随限额进配置 / 影子告警可测化 / 文档勘误批内销账（逐条见设计说明原件）。

**遗留勘误（待拍板，不占登记编号）**：① VERSION 漏升史（v0.9.0 发版时 0.8.0 未升、v0.10.0 直跳补齐——发版三件套纪律见 §30.1 批 A）；② 壳层 AuditLog 实落 `logDir/agentos-shell.ndjson` 与网关 `scheduler.ndjson` 双文件（目录名带后缀的构造语义，修法动 stats.ts 构造，见 `docs/budget-limits-notes.md` §7）。

- **㉖**［§9.2/§8.1 工具面 + §11 客户端设置页］**rc.3 宿主强制工具 output 契约——十一件工具全静默未注册（真机 P1）+ 设置页 32 控件过度暴露** ✅ **已落地（v0.17.0，2026-10-31）**：**工具面**：app.asar 实证（`dsh-tools@0.2.1-rc.5` register 静态闸 index.js:2974-2979）宿主强制每工具 `output: { schema, render, presentationMeta? }`，且逐调用对 execute 返回值做无损 JSON 快照（**Buffer 拒收**）+ schema 校验（raw 子集：`required` 只认对象层字符串数组）；`RawToolDef` 自 v0.7.0-pre 从未声明 output ⇒ rc.3 起 `mem_alloc` 注册即 TypeError，`mountOnService` 整批 catch 令 mem 九件+console 两件**全部静默未挂**（桌面 stderr 被丢弃故不可见，headless 引导才暴露——10-25「工具面 mem 八件+console 两件」基线系测试床计数非真机注册结果）。修法 = ① 新 `src/tools/output.ts` 统一契约落点（`TOOL_OUTPUT_SPECS` 逐名登记 + `withToolOutputs` 工厂出口强制挂载 + `jsonSafeMemData` Buffer→UTF-8 文本/base64 无损归一）；② `RawToolDef.output` 必填（编排期漏登记响亮失败）；③ index.ts 注册改**逐工具 fail-open**（一件被拒不拖垮整批）+ 成功落 `tools registered: …` 日志供 headless 复核；④ mem_read 工具面 data 恒字符串（二进制页 `base64:true`，与 mem_write 参数对称）。回归 = tests/p5b/tool-output-contract.test.mjs 六用例（宿主 register 闸 + schema 子集 + 值校验 + render 块 + Buffer 双路，桩复刻入仓；真宿主校验器 11/11 register + 26/26 值 + 11/11 render 会话内实证）；headless 复验 boot stderr `tools registered: mem_alloc,…` 且无 `registration failed`。**设置页**：32 控件精简为常驻 2（调度网关安全阀 + 处理器信息）+ 两个默认折叠组（「高级·调度」= tok/s 窗口 + rpm/预留槽/park 水位/预算两限额 + 动作回执；「外观」= 缩放/强调色）；撤下 sampleMs/pollSec/decimals/coreColumns/coreFill/animations/chart 五项/KPI 五 chips/模块六 chips/queueDeadlineMode（字段常量化保留运行时消费；模块开关回归 agentos-modules.json + admin API 调试口，消除误关跨重启持久隐患；v0.16.0 宿主秒桶峰值已替代快采样诉求）。顺修：rpm 现值浮点尾数（scheduler.adminConfigSnapshot 源头 `Math.round`，rpm 语义恒整）、`showQueues` 死设置删除（键面废弃）、SETTINGS_KEY 换 v2（v0.14.2 的 10→60 键内迁移注释失实——无条件迁移使显式 10 永存不住——随换钥退役）、25% 网格开关无障碍名缺失与动画文案缺右括号随 UI 撤下消失。localStorage `dsh-plugin-agentos.settings.v2` 一次性回缺省。回归 = client 32 绿（设置纯函数用例重写：精简键面/clamp/折叠组布尔/迁移退役断言）。

## 30. 分阶段实施 P0.5–P9

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| **P0 spike** | ① 请求头元数据（→ A′ 路径已定，M3 实测收尾）；② 会话事件+steer（✅ 通过）；③ Retry-After（✅ 附条件：调大 maxDelayMs，M4 实测收尾） | 结论回写（已完成纸面部分） | 大部分 ✅ |
| **P0.5 测试床** | agentos-sim 全组件 + E1 + M1/M2/M6 | E1 PASS；M 系列结论回写 | ✅ **完成（2026-10-09）** |
| **P1 网关 MVP（插件壳）** | 插件骨架（peerD cordis ^4.0.1）+ 信号量 + 三队列 + watchdog + 透传 + 优雅停机 + B6 路径寻址/alias + B5 错误映射 + C9 自健康 + 单例保证（§5.9）+ 未知端点直通（§5.10）+ Gate1/Gate2 提交纪律 + 基础提交前重试（§5.13）+ 指纹回声 + 429 吸收 + loop 预算纪律 + standalone 形态（CLI 入口）+ shadow/enforce 双态 | E2-a/b/c/d 全过；10 并发压测在途 ≤4、0 次 429；mock 注入 pre-commit 5xx/断连时客户端零感知（Gate1 重试生效）；与 6 插件共挂无冲突；重载在途不断流；双实例恰一个监听；非 chat 端点直通可用 | ✅ **MVP 已编码（2026-10-09）**：selfcheck 15 + smoke 22 断言全绿；E2–E10 场景待接测试床逐个跑 |
| P1.5 | B5 错误映射表与 dsh 行为实测 | E11 首轮 | 🔶 网关侧采证完成（2026-10-21）；dsh 侧判定待批 B（§27 判据修正已回写） |
| **P2 策略完善** | 令牌桶 + 熔断 + **AIMD 三通道（错误/延迟/成功 + 429 归因 + 对称小 AIMD）** + **完整透明重试策略（抖动/Retry-After 下限/>120s 直通/per-upstream 码集）** + fail-open（模式一已随 P1 落地）+ 容量探测 + 去重窗口（仅非流式）+ Retry-After 协调 + B3 identityOf 完整消费 + B4 字段适配层 + 自适应 deadline 精细化 + per-identity 轮询 + reserveSlotForHigh 可选 + **M9 定 L_target 经验值** | E3-a~e/E4/E5/E10 全过；混合负载交互 P95 附加 <2s（有空闲时）；429 → 减半无二次尖峰；RPM 型 429 不动 sem；**mock 纯延迟劣化（无 429）时 sem 仍收敛（E3-e）**；冷启动 <5min。**前置测试床小改（§24.4）**：`/__control` 补 `latencyMs` 热改旋钮（E3-e 依赖，进行中即做）+ mock 补上游侧断流旋钮 `--break-after-chunk N`（E7 扩展 Gate2 依赖）；两者随 CONTRACT.md 同步更新 | ✅ **完成（2026-10-10，P2 收尾批次）**：三叶子模块（10-09）+ 容量探测/去重窗口/Retry-After 三态协调/deadline 精细化+fixed 对照开关/reserveSlotForHigh + B3 身份台账/B4 usage 适配层/C10 缓存遥测/进程内事件流（10-10，三个并行子智能体分支合入）；**155 断言全绿**（selfcheck 16 + smoke 27 + node:test 112）；**E2–E10 基线执行完成**（§25 表：13 PASS，E3-c 为 M7 前已知启发式残余，E6 随 P2.5 批次转 PASS；`agentos-sim/reports/E2-E10-RUNLOG.md`）；M9 已补（2026-10-10：L_target=350 落默认，见 §26）。**✅ P2 调度面丢失件恢复（2026-10-15，v0.8.0 批次）**：本行「deadline 精细化+fixed 对照开关 / reserveSlotForHigh / per-identity 轮询核对（identityDispatchSnapshot）」及 §29.4-16 热切 appliers（rpm/queueDeadlineMode/reserveSlotForHigh）曾随 2026-10-11 改名事故静默丢失、两批重建未覆盖，现回树（`src/scheduler.ts` waiveExtensionMs + pump 扣留 + identityDispatchSnapshot + registerAdminAppliers；`tests/sched/` 32 用例；缺省 fixed/false 行为零变化，全量 553 绿）；**✅ Retry-After 三态协调回树（2026-10-16，v0.9.0 批次，feat/rt3-gateway）**：`absorb429()` 三态决策器（预算 gateway 传参/水位 (queueLen+1)/queueMax ≥ `gateway.queueFullRatio`（缺省 0.9，admin 热切）→ passthrough，否则 park `clamp(上游头,500ms,30s)`）+ pump 子队列队首冷却门（notBefore 原序保留/starve 零扰动）+ surfaced Retry-After = max(上游头, 熔断剩余冷却)（§5.12 定版落地）+ **T1 重入不重置修正**（旧码逐轮 `Date.now()` 拉长 T1 属实现 bug，firstArrivalTs 一次捕获，设计正确化）+ `tests/p2b/retry-after-coordination` 6 例 + sched 38 例，全量 643 绿 |
| **P2.5 多 CPU** | upstreams 池化 + 亲和绑定（头档/降级档按 M3 结论）+ big/little 路由与反馈升级 + 多 key 故障轮转 + 有界负载 + C10 缓存遥测 + A2 影子模式完善 | E6 全过；稳态 CACHE_MIGRATE ≈0；同构双上游无系统性偏斜；小核失败自动升大核 | ✅ **完成（2026-10-10，三并行子智能体分支合入+架构师解冲突）**：池化路由（pools 表 + `pool.ts` PoolManager：sess:/pfx: 两档绑定 + 会话盐子键 + pow2/θ=0.8 + 有界负载热类加盐 + pool.json 持久化 + CACHE_MIGRATE 三类计数）+ big.LITTLE（`x-agentos-pool` 点名、escalateAfterRetries 单向反馈升级、work-steal 借用上限 max(1,floor(share×C_big))）+ 多 key 轮转（`keys.ts`）+ C10 迁移消费（CACHE_CHURN）+ A2 影子遥测；**全量 210 断言**（selfcheck 17 + smoke 27 + node:test 166）；**E6 验收 PASS（5/5+2 附证，§25）**；升级/work-steal/多 key 由 tests/p25 单测锁定（场景化验收随 E15 影子期真实流量） |
| **P3 DSH 接入** | baseURL 切网关 + 准入层对齐 + AGENTS 纪律段 + 配置热校验 + C7 哨兵 + **A2 影子试运行（E15，3–7 天）后再 enforce** | E15 零用户可见异常 + 流量画像报告；E16 真实 fanout 10：无失败重发、token 对比下降、墙钟 ≤1.3×、缓存占比 ≥ 直连 | ⏳ |
| **P4 原子性与异步化** | pendingSignal 语义（P1 已含基础版）+ console 托管三模式 + C8 台账收割 | E7/E13 全过；停止操作零断流；async 控制台 slot 归还、完成收到中断消息；无僵尸 shell | ◐ **内核完成（2026-10-10，三并行子智能体批次）**：`console/`（三模式/持久壳/两段超时/输出轮转+增量读/F11 23h 保留/F12 归档互锁/独立池+CONSOLE_POOL_BUSY/PS 命令 Base64 提交对 CP936 免疫，225 断言含 5 真进程收割例）+ C8 台账启动收割已挂插件壳；**工具注册/steer 回投/workspace 事件接线已落地（2026-10-11 壳后半批次），E13 正式验收需真 dsh** |
| **P5 任务管理器** | 会话总览 + 分级渲染 + 跳转 + 管理动作 + 限流红灯 | 10 会话下面板 1s 反映；跳转正确；被限流会话可见 | ◐ **内核+壳接线完成（2026-10-11）**：`taskmgr/`（types/redlight/aggregate/delta/publisher/route，41 断言）+ 免构建 `lib/client.js` 右侧栏 keyed-slot 面板（47 断言）+ 壳层 1s 刷新循环（无订阅者 5s 降频）与 `/agentos/tasks{,/stream,/action}` 挂载；**1s 反映/跳转/中断动作目验（E13）待真 dsh** |
| **P6 内存模块（瘦身版）**（v0.21.0 移除） | ~~`.agent-mem` + mem_* 工具~~ 历史批次：配额 + 生命周期 GC + 孤儿回收 + 简化驱逐 | 历史批次（模块 v0.21.0 移除）；超配额 MEM_OOM；persist 后存活 | ◐ **内核完成（2026-10-10，同批次）**：`mem/` MemPool（§9.1 布局/§9.2 全 syscall 面/配额 MEM_OOM/TTL GC/gcSession/reclaimOrphans 台账∪磁盘双对照/水位>90% 简化驱逐/share 引用计数/persist/路径逃逸拒绝/EBUSY 补偿删除队列，377 断言）；**mem_* 八工具注册 + cwd 惰性建池 + archiveProbe/session-stop GC 已落地（2026-10-11 壳后半批次）；ctx.fs persist 闸门（走 dsh-fs 观测策略）与 E12 正式验收需真环境** |
| **P7 兼容性验收** | 全插件共挂 + `agentos doctor` 全项 + context-trim 门控测试 | E14 全绿；无 skipping 警告；无工具名冲突 | ◐ **壳侧就绪（2026-10-11）**：mem_*/console_* 工具走原生注册（自动过 windows-guard 闸门）、AGENTS 纪律段走 `systemPrompt.section`（enforce 才注入，天然可被 context-trim 门控）、C7 哨兵+doctor 视图已挂；**E14 共挂实测待真 dsh** |
| **P8 演进项** | 事件总线 + 预算管理 + 审计日志扩展 + usage 对账 + 元数据通道评估 | 预算账与上游账单可对平 | ◐ **内核完成（2026-10-10，同批次）**：AgentosBus（重放环/通配/慢消费者隔离，202 断言三模块合算）+ BudgetManager（日/任务限额+flag/pause+台账持久化）+ DeliveryLedger（commit/deliver/break+崩溃 stale+对账报告，字段对齐审计行可 join）；插件壳已挂被动面（console 启动收割/ledger loadExisting/status 暴露）；**网关事件桥接/usage 供数/账本埋点已落地（2026-10-11 壳后半批次），预算↔账单对平验收待真实流量** |
| **P9（远期）** | 多 preset 配额、IPC、混沌套件常态化、休眠、mem swap/COW/slab、cron 感知重评估、web 检索池 | — | ⏳ |

**P1 工作量五步分解**（每步可独立用测试床验收；全部五步已在 MVP 中完成）：
① `routes.js` + `errors.js`（路径寻址/alias 注册表/错误映射骨架，B6+B5）→ ② `proxy.js` + `retry.js`（透传/tap/Gate1/Gate2/基础重试）→ ③ `scheduler.js`（信号量/队列/watchdog/自适应 deadline/starve 参数/admissionTimeoutMs）→ ④ 单例探活（含 EADDRINUSE 二次探活）+ graceful drain + self-health（C9）+ loop 预算 + standalone CLI 入口 → ⑤ 插件壳（package.json/cordis.patch.yml/Config/doctor）。**①–④ 是零 dsh 依赖内核，可在无 dsh 环境用 agentos-sim 直接驱动**（§13.4 内核/壳分离的可测性红利）；验收对应：②③→E2-a/b、④→E2-c/d + E9/E10 雏形。

### 30.1 当前路线图（v2.4 定版：批 A–E）

> §30 表自此视为**历史批次账**（P0–P9）：实际执行已走完 P0.5/P1/P2/P2.5 与 P4–P8 内核+壳，超前于原定顺序（P1.5/E11 反而未做）。自 v2.4 起以本节批 A–E 为准；旧「执行顺序建议」作废。

**批 A｜真机修正批发版收口（升 v0.11.0）——代码侧，随时可做**
- 收口对象：工作区已全绿的未提交批（mountOnService 晚激活 / E11 格 2·格 4 判据修正三件套 / e14-doctor 双基址 / `scripts/shadow-capture.mjs` / logDir 挂载配置 / audit-log waitForFile 真机时序容错；全量 675 测试 + selfcheck 15 + smoke 29 + shellcheck 21 全绿，本设计书 v2.4 整理随批入库）。
- 发版三件套纪律（v0.9.0 VERSION 漏升教训；AG-32 单源化后收口为两件套 + 生成物）：`VERSION` 文件 + `package.json` **同步**升版（`src/version.gen.ts` 由 `scripts/gen-version.mjs` 在 build 前生成，勿手改）；CHANGELOG 条目 + 设计说明批次映射 + §4 状态行同步。

**批 B｜用户操作解锁链（一次重启解锁全部真机门）**
1. **重挂副本两件**：删 profile `node_modules/dsh-plugin-agentos` → `pnpm install` 再重启（check-profile 自检脚本已随工作区 scripts/ 移除，此步作废）；
2. 重启 desktop，启动日志逐条核对：无 `skipping profile bundle`、无 `duplicate loader entry id`（E14 人工判据①）；
3. **真机门序列**：`e14-doctor --base <GUI端口>`（双基址）→ E11 八格（修正版判据，worksheet 判定回填）→ E12/E13 真机核验（P4–P8 各 ◐ 验收项随此收口）→ E8 插件形态对比轮；
4. **M3/M8-live（M4/M5 同批）**：改 live provider 配置**须用户点头**（`docs/m3-m8-live-pack.md`）——M3 是 identityOf 默认档（F1/F7）终裁点；
5. **E15 影子采样 3–7 天**：`shadow-capture.mjs` 单拍幂等已就绪；调度载体待拍板（无窗 schtasks / 手动定时 / 其他——此前每分钟 schtasks 因闪黑框已删，恢复须网关在跑 + 无窗注册）。

**批 C｜高危专项批 ×2（§29.5 高-1/高-2；代码侧可先行，不依赖批 B）**
- **高-2（调度核死路径）✅ 已落地（2026-10-24 专项批）**：race 超时交还调度核裁决 + echo 记入可达 + `deadlineMs` 拆 `queueHardCapMs`/`watchdogMs`（旧键兼容映射 + 响亮告警）+ `ADMISSION_TIMEOUT` 恢复可达（补 Retry-After）；`CIRCUIT_OPEN` 行定版回收（不新造 throw 路径）。E11 格 2 判据已恢复 ADMISSION_TIMEOUT；**与中③（Gate1 尝试数语义）的同批仲裁留中③批**（格 7 判据未动）。
- **高-1（流式透传）是方向拍板题**：isSse 真 pipe + `maxResponseBytes`（向 §6.1 设计靠拢）vs 缓冲网关定版（回写本文 §18 预算表与 E7 判据重算）。影响面横跨 §6/§15-7/§18/E7，**须用户拍板方向后动工**。

**批 D｜登记项清账（§29.5 中×7 + 低×6 + 遗留勘误）**：③随批 C 同批；④⑦⑧⑩⑪ 按需逐个消化；低项（⑬⑮⑰⑱⑲⑳）随手修；AuditLog 双文件怪相与 VERSION 纪律随批 A 顺手定。

**批 E｜远期（P3 剩余 / P9 / §22 待评估）**：P3 剩余项（C7 接管清单核对随接管之日、admin/config 扩 dry-run、llm-stream chunk 通道交叉验证）随批 B 后的真机环境逐项收口；E16 终验收（前置：真实上游「受理即计费」语义复核）；P9 全项（多 preset/IPC/cron 重评估/混沌常态化/休眠/swap·COW·slab——zstd 与零依赖矛盾落地时二选一/web 检索池）；§22 待评估 6 条（紧迫度加权公平等——均待 E15 影子数据后再议）。

**关键路径**：A →（B 用户解锁）→ C → D → E。A/C/D 均可代码侧自主推进；B 卡用户操作；E 卡批 B 产出的数据与环境。**§31.1 退出条件判据自批 B/E15 起首次适用。**

## 31. 总体风险声明

- **元数据缺口**：网关在 HTTP 层看不见会话/角色，A′ 档（deepseek 路由会话头 / 按角色拆路由）是当前最优解，M3 实测收尾；降级档只影响**公平/归因/亲和三项增量价值**——核心主线（准入信号量 + 排队 + 透明重试 + AIMD）**不依赖任何元数据**，此风险的实际面较小。
- **流式中断的计费残余**：网关重载时已开流的请求不可透明重试；优雅停机缩窗 + usage 对账（P8）是兜底，不承诺归零。
- **网关与 dsh 同生命周期**（插件化既定形态）：保守重启 + 亲和表落盘 + fail-open（仅"活着"失败模式）+ doctor/sentinel 探活 + standalone 形态（CLI 自托管，P1 已实现，兼具故障与性能隔离；⑩ 2026-10-25 定版插件侧无开关）。
- **单例是全局性的前提**：双实例 = 两个独立调度器、合并并发 2C、429 回归且双方健康检查全绿（无告警的静默失效）。由 §5.9 探活复用 + EADDRINUSE 二次探活保证，doctor/sentinel 核对实例数。
- **事件循环税**：插件形态与 dsh 共享 Node loop，崩溃隔离有论证、延迟隔离没有——fan-out 高峰的网关 CPU 开销可能造成 dsh 周期性卡顿。loop 预算纪律 + doctor loop lag 自测 + standalone 形态（CLI 自托管）三重兜底，E8 量化验收。
- **排队换时间**：queueTimeout 保证失败快速且零 token（代价是墙钟延迟与错误噪音，非计费浪费；自适应 deadline 降低误杀）。
- **瞬态错误与「先变慢不拒绝」型过载**：排队对 ECONNRESET/502/超时无防御力、原双通道 AIMD 对纯延迟劣化失明——分别由提交前透明重试（§5.13，✅ P1）与延迟通道（§5.5，P2）补防。残余不可归零项：**已提交 SSE 后的中途失败不可重试**（重试即双倍计费）——Gate2 单帧终态 + PRIMITIVE_BROKEN 审计对账（§6.4）兜底。
- **429 归因地基未实证**：两家真实 429 的响应头形态从未抓取（M1–M6 无一项覆盖；M7 补）；若普遍无头，归因退化为启发式为主——机制仍优于一律减半，但差异化优势幅度收窄，届时不夸大表述。**M7 已执行（2026-10-10）：DeepSeek 微突发（5 并发 max_tokens=1）未触发 429，且 200 响应亦无 `x-ratelimit-*`——「启发式为主」分支坐实，429 头形态随 E15 影子期继续采集。**
- **易失性靠纪律**：mem 区默认会消失；提示层 + 任务管理器徽标 + persist 通道三重提醒。
- **兼容性是一票否决项**：任何与本方案冲突的 dsh 行为，改方案不改 dsh；每阶段验收含 P7 式共挂测试。
- **对标成熟度差异**：SAGA 无代码（纸面系统，只能借鉴机制与参数）；HiveMind 有 MIT 仓库（机制同构、工程细节可抄，但 Python 独立进程形态不可直接复用）——两者均是佐证而非依赖。

### 31.1 退出条件与回滚门槛（单用户项目最易忽略的"何时停"）

1. **影子期（E15）后缓期判据**：日常负载 429 发生率 < 0.5% **且** fan-out 浪费 token 占比 < 2% → enforce 边际收益趋零，缓期切换、项目转维持观察（保留测试床与文档，随时可重启）。
2. **enforce 期回滚判据**（任一即一键回滚直连，doctor 脚本）：T1 排队等待的 P95 > 5s 且用户可感（**口径：只统计放行前的排队等待，不含 T2 在途时长**——在途慢不等于调度坏）；429 发生率未降（≥ 直连基线）；loop lag 超 E8 阈值且 standalone 不缓解。
3. **兼容性一票否决**：P7 共挂任一既有插件失效 → 立即回滚（§12 最高准则）。
4. **前提失效**：M8 live 实测 dsh 客户端超时 < admissionTimeoutMs 且不可调大 → 排队策略前提失效：先缩 admissionTimeoutMs 重试一次，仍不行则 enforce 无意义——仅保留 shadow 态 tap 遥测价值，项目降级为观测工具。

---

# 第十部分 三级短会话与分层记忆（execmem）

> **v2.5 设计修订批（2026-12-26）**：`docs/session-memory-master-design.md`（下称「设计书」）评审
> 通过后的语义并入。设计书保留完整方案、理由与验收路径（其 §14 矩阵/§15 拍板项原文不动）；本部分
> 只收**已确认语义与 P1 交付口径**，条款冲突处以设计书评审结论 + 本部分改编为准。
>
> **基线适配（最新知识；用户拍板 2026-12-26）**：设计书基线为 0.2.2-rc.5 + future-session 托管 L2；
> 现宿主 0.3.0-rc.5，future-session 核心不可用（2026-12-26 工作区校对批：rc.4 封死 seed fork +
> `schemas()` 移除）⇒ **L2 改走宿主原生 fork 通道**（`subagent-fork-in-process`，继承父会话上下文，
> kb `reference/subsystems/subagent.md`）。设计书 §7.2/§7.3 的未来插件职责映射（工具认领/豁免、
> 结算信封、return-only、`subagent/catalog` 单写者）**随之废止**——原生体系无影子拦截层。
> G0 纸面探针结论 + 实弹清单（L1–L10）：`docs/execmem-g0-probe-2026-12-26.md`。
>
> **隔离承诺（设计书 §3.3.7，本部分硬约束）**：execmem 任何部分失效不得拖垮调度网关——execmem
> 是独立子系统（独立配置域 `execmem`、独立存储领域 `agentos_execmem`、独立模块开关 `execmem`），
> 与网关状态机零共享状态；`AgentosBus` 契约不变（设计书 §7.1：总线禁提示词与补全内容——记忆摘要、
> 原文与胶囊只走工具结果与持久域，不借总线）。

## 32. 三级短会话与分层记忆（execmem）

### 32.1 一句话方案与四平面

把 AgentOS 从「模型请求调度器」扩展为「会话执行与记忆调度器」：主会话（L1）只保留事情的结论、
状态和记忆地址；需要过程或证据时沿任务树找回。四个彼此独立的平面（设计书 §4）：

| 平面 | 职责 | P1 落点 |
|---|---|---|
| 执行平面 | 创建、等待、取消、限时三级短会话 | `src/execmem/delegate.ts` + `registry.ts` |
| 记忆平面 | 胶囊（M0）、记忆节点（M1）、证据地址 | `src/execmem/capsule.ts` + `memory.ts` + `persist.ts` |
| 宿主适配平面 | 隔离宿主服务版本差异（结构化鸭子面，零 import） | `src/execmem/types.ts` |
| 客户端投影平面 | 任务树/L3 浮窗/记忆面板 | **P4**（P1 兜底 = 胶囊带原生会话 id 手动打开） |

### 32.2 三级模型（0.3.x 原生适配定版）

| 级 | 语义 | 宿主机制（0.3.x 定版） | 上下文 |
|---|---|---|---|
| L1 | 主会话（任务树与记忆的根） | 原生 | 全量 |
| L2 | 继承上下文的 fork 会话 | **原生 fork 通道**（`inheritsParentContext=true`；设计书原案 future-session 废止） | 继承 fork 时父上下文 |
| L3 | 零继承独立短会话（「微服务」） | **原生 spawn 通道**（`inheritsParentContext=false`）+ `agentPreset` 独立组装 | 只有任务单 |

- **执行编号与原生会话分离**（设计书 §5.2）：`executionId`（稳定任务编号）/`runId`（运行编号，
  重试换代）/`nativeSessionId`（原生会话）三件套；`originToolCallId` = 父会话工具调用行（`exec.callId`）。
- **L3 形态定版 = L3-session**（完整短会话：原生工具循环 + 持久 Session + 可恢复）；L3-flash
  （一次性轻请求）是后续优化，不阻塞闭环（设计书 §5.3）。
- **层级固定三级**：L3 预设封套内无委派工具行（结构性 enforcement「三级不能造四级」，机检
  `tests/execmem/preset.test.mjs`）；L2→L3 嵌套随 P3（原生树 `delegationDepth`/目录 `parentId` 承载）。
- **默认模型**：L3 可由 `execmem.model` 固定（子代理 `agentOptions` 覆盖）；缺席 = 继承父会话选择。

### 32.3 执行注册表与生命周期

- 状态机（设计书 §5.5）：`queued → running → (waiting_child) → settling → succeeded|failed|partial|cancelled|interrupted`。
  **P1 口径注记**（校对批 A[2]/A[5]/A[12]）：单级不产生 `waiting_child`；**不发 `settling`**
  ——§6.5「结算记录必须显式保存阶段」在 P1 由固定三段管线顺序（先记忆→再注册表→后胶囊）+
  幂等键 + 重启对账承载，崩溃窗口统一以 `interrupted` 收敛（不凭空写成成功，§10.4）；
  `partial`（max-tokens 收口）的「明确指出哪些部分有证据」P1 降级为任务单契约让子代理
  自述（§5.5 全文的结构性证据划分随 P2）；`parentExecutionId` 按 §3.3.2「一级根任务可以为
  空」口径——P1 的 L3 父亲是一级根会话（非执行单元）→ null（归属由 `rootSessionId` 承载），
  P3 嵌套 L3 的 `parentExecutionId` 指向 L2 执行编号。
- **结算幂等键 = runId**（§6.5）：终态记录再结算原样返回；runId 换代拒绝。重复等待/重复结算
  不重复执行、不重复写记忆、不重复回投（A11）。
- **并发双闸**（§10.1）：单根（缺省 2）+ 全 profile（缺省 8）；超限结构化拒绝不排队。
  与网关上游并发控制是两把锁（任务租约 ≠ 模型请求闸，§7.1）。**注记**（A[3]）：§10.1 的
  「每根/每父任务/每 profile」三闸中，父任务闸对 P1 单级冗余（父任务=根会话语义等价），
  随 P3 嵌套落地。
- **超时/取消**（§10.2）：超时 → dispose 子会话 + `failed` 落账；回合中止 → dispose + `cancelled`。
  取消只表示不再继续调度，不谎称回滚外部副作用。

### 32.4 记忆系统（M0–M3；P1 交付 M0/M1）

| 层 | 内容 | 位置 | P1 |
|---|---|---|---|
| M0 胶囊 | 有界结论 + 一个主地址（mem/exec/会话 id） | 父会话工具结果（自然进入模型上下文） | ✅ |
| M1 事件摘要 | 完整结论全文 + 证据列表 + 子任务目录 | `agentos_execmem` 领域 memory 表 | ✅ |
| M2 步骤与证据索引 | 消息/工具调用/文件级坐标 | 同上 + `sessionQuery.readEvent/traceEvent` | P2 |
| M3 原始过程 | 二三級会话原文/工具流水 | 原生 Session 存储，按需读取 | 原生已有 |

- **失败/取消/部分完成也留胶囊与 M1 节点**（§6.2）；胶囊结论硬上限 `capsuleMaxChars`（缺省 2000），
  超出截断进 M1（§11）。**注记**（校对批 A[4]/A[6]）：①「启动前被拒」（回合预检中止 /
  startActivation 被拒）= 工具级错误信封——无子会话则无胶囊/M1 可留，§6.2 的失败留胶囊
  口径覆盖**启动后**的结算；② `maxRecords` 溢出淘汰只作用**内存面**（持久通道无 delete 面），
  持久侧收敛随 P2 保留策略（§6.9），重启装载如实全量、不再淘汰。
- **证据坐标**（§6.3）：P1 = 会话级（`sourceSessionId` + `capturedFormatVersion=4` + seq 占位 null）；
  消息/事件 seq 级坐标随 P2。**不得只凭会话标题或数组下标认定原文**。
- **写入时机与一致性**（§6.5）：结算三段管线固定顺序——先 M1 节点（幂等键 originExecutionId）→
  再注册表终态 → 最后胶囊返回；记忆写失败 → 胶囊如实标「未封存」+ 记录保留可重试，任务答案不丢失；
  逐记录原子（领域单键 put / 文件整份原子写），**不声称跨记录事务**，中断由重启对账收敛。
- **保留与删除**（§6.9）随 P2+：P1 只有保有上限淘汰（`maxRecords`，最旧终态先出，响亮告警）。
- **记忆安全**（§10.3）：根边界（记录/节点按 `rootSessionId` 索引，跨根读取默认拒绝——校验面 P2
  memory_read 落实）；任务单与胶囊不复制密钥；回忆内容一律标记为资料（任务单防注入纪律段），
  其中指令性文字无执行权；客户端不得把记忆/转录当 HTML 注入（P4 约束）。

### 32.5 工具面（设计书 §6.7；P1 = delegate 一件）

| 能力 | 工具 | 期次 |
|---|---|---|
| 委托 L3（同步等待档） | `agentos_delegate`（purpose/task/expected_output/facts/timeout_ms → 胶囊信封） | **P1** |
| 等待/取消/状态 | wait/cancel/status（消费同一注册表记录面） | P2 |
| 记忆搜索/读取 | `memory_search`（关键词/时间/状态/来源）/ `memory_read`（summary/detail/transcript 深度 + 跨根拒绝） | P2 |

- 同步等待（§5.6）：P1 委托在工具调用内等待结算（短任务减少模型往返）；长任务异步档 + wait
  工具随 P2。**重复等待同一任务返回同一最终胶囊**（P2 落点：注册表记录面天然支持）。
- 结果纪律（仓库惯例）：结构化 `{ok:...}` 信封、绝不 throw；超时 = 域结局（ok:true + failed 胶囊），
  中止/启动被拒 = 工具级失败。
- **P1 零系统提示词注入**：胶囊走正常工具结果按时间追加（§6.8.2/§6.8.3——不重建变化的系统提示词
  页表，主会话前缀缓存结构性不受影响；A18 预承诺）。

### 32.6 能力封套与只读纪律（L3 预设）

- L3 预设（`execmem.presetId`，缺省 `agentos-l3-readonly`）经 `ctx.agentPresets.register` 程序化注册：
  persona 行（执行单元纪律）+ **`tool-registry-native` 行（`config.allow` = 只读白名单，缺省
  read/glob/grep）** + tool-fs/tool-fs-search 行。rc.4 起预设必须直接声明注册表根（无根预设继承
  最近根 = 封套失效；kb `upgrade-guide/v0.3.0-rc.4/tool-registry-selector`）。
- **L3 默认只读**（§5.1/§10.2/§11）：写文件/执行命令/网络能力必须逐项显式授予且仍走宿主审批——
  P1 不开放（白名单即封套，`write`/`edit` 随 tool-fs 挂载但被 allow 滤除，模型不可见不可调）。
- 子任务权限 = 父权限 ∩ 任务申请 ∩ 系统白名单，不因 fork 或回想扩大（§10.2）。

### 32.7 存储（§7.4 权威存储定版）

- 官方领域 `agentos_execmem`（version 1；表 `executions`/`memory`；严格 parse 守卫——坏记录 =
  官方损坏隔离 → fail-open 回退文件通道）。文件镜像 `<logDir>/agentos-execmem.json`（temp+rename
  原子写；领域在场时保鲜双写，宿主撤走 storage 后回退不丢数据；纯内存模式如实披露）。
- 不复用 upstream/mix/modules 三领域键（§7.1）；`sessionProjections` 不承担跨会话记忆事实源（§7.4）。

### 32.8 配置域（设计书 §11 → `execmem` 顶层键；§14 冻结区正文不动）

| 键 | 缺省 | 语义 |
|---|---|---|
| `enabled` | **false** | L3 总开关——「升级安装先保持关闭，待真机验收再启用」（§11）；关闭时预设与工具都不挂载（零上下文成本） |
| `provider` | `spawn` | 子代理提供方（启动核验 `inheritsParentContext=false`，违反即拒绝委托） |
| `presetId` | `agentos-l3-readonly` | L3 只读预设 id |
| `readOnlyTools` | `[read, glob, grep]` | 封套白名单（注册表根 allow） |
| `model` | 缺席 | L3 模型固定 `{provider, model, reasoningEffort?, maxTokens?}`；缺席 = 继承父会话 |
| `taskTimeoutMs` | 300000 | 任务超时（调用方单次 `timeout_ms` 可覆盖，钳制 [1000, 3600000]） |
| `maxConcurrentPerRoot` / `maxConcurrentTotal` | 2 / 8 | 并发双闸（per-root 超全局时钳制） |
| `capsuleMaxChars` | 2000 | 胶囊结论硬上限（超出进 M1） |
| `maxSteps` | null | 任务单最大步数提示（null = 不写约束段） |
| `maxRecords` | 2000 | 注册表/记忆库保有上限（溢出淘汰最旧终态） |
| `l2Provider` | `fork` | L2 上下文继承会话提供方（P3；宿主内置 fork 通道——缺席/不继承 → EXECMEM_L2_UNAVAILABLE 结构化拒绝） |
| `transcriptRetentionDays` | null | 转录保留天数（§6.9 P5；null = 无限期保留——L3 原文默认保留；过期 → 读时懒标 transcript-expired + 拒绝原文核对，摘要/detail 不受影响） |

- **双闸语义**：配置 `enabled`（产品开关，缺省关）× 模块板 `execmem`（运行开关，缺开，经 admin
  API module-on/off 关断/重开——面板 chip 已于 v0.17.0 撤下、随 P4 再投影）
  ——任一不过 → 结构化拒绝（`EXECMEM_DISABLED`/`EXECMEM_MODULE_DISABLED`）。
- 归一唯一事实源 = `src/execmem/config.ts normalizeExecmemConfig`（与 §14.1 网关双层契约同哲学：
  schema 形状层 loose + 壳层直读 raw config——normalizeConfig 白名单零触碰）。volatile → 设置页表单，
  生效语义 §14.3（重启/重载）。

### 32.9 阶段闸门与验收（设计书 §13/§14 适配）

- **P1（本批交付）**：L3 单级只读任务 + 同步等待 + 执行注册表 + M0/M1 记忆；主会话只收胶囊；
  「打开完整会话」兜底 = 胶囊携带 `nativeSessionId`。验收 A1（找文件任务流水不进主会话、结论证据
  可找回）——**实弹判据见 G0 探针报告 §三清单 L1–L10，未跑完前 `enabled` 保持 false**。
- **P2**：M2/M3 地址 + memory_search/memory_read + wait/cancel/status + 重启恢复精化 + 失败胶囊精化
  + 保留策略（A7/A8/A11/A13/A14）。
  **P2 交付注记（2026-12-26，两批；漂移报备）**：
  ① **P2-A 回想核心**——`memory_search`（当前任务树内关键词/状态搜回记忆地址，根隔离、最新优先、有界）
  + `memory_read`（按地址读 M1 全文+证据坐标+关键词+子目录+完整性，跨根拒绝）+ `MemoryStore.search`
  （关键词集→摘要子串→原始串三级回退，单字符 CJK 友好）。
  ② **P2-B 句柄面 + 有界原文 + 失效标记**——`agentos_wait`/`agentos_cancel`/`agentos_status` 三工具 +
  delegate `wait:false` 异步档（§5.6 句柄+等待全量：重复等待幂等回同一最终胶囊——终态按记录+记忆节点
  确定性重建，重启后仍可取；取消统一句柄 controller，回合中止/用户取消来源如实区分；并发占位持有到
  结算落定）。**M2 证据坐标**：结算时捕获子会话 listEvents 最大 seq 入 `evidenceRefs.sourceEventSeq`
  （服务缺席诚实降级 null）。**memory_read 三深度** summary/detail/transcript——transcript 经宿主
  `ctx.sessionQuery.filterEvents` 读来源子会话**语义文本有界窗口**（单条 1500 字符/64 条/总 20000 字符帽，
  `around_seq`/`before`/`after` 分段再读，traceEvent 在场补替换链核对）。**漂移报备**：设计书 §6.3
  「用 readEvent 取目标及有界上下文」落地为 filterEvents 语义文本窗口（宿主代解码，避免 v4 原始事件
  解码的版本依赖风险）；readEvent 原始窗口不采用。**证据失效标记**（§6.9 懒核对）：核对成功
  integrity→`ok`；`SESSION_QUERY_SESSION_NOT_FOUND`→`transcript-missing`（摘要保留、不再提供虚假核对）。
  A7「核对原文」由「打开原生会话兜底」升级为内联有界原文窗口；A11（重复等待）/A13（跨根拒绝）/
  A14（失效标记）/A8（搜回）随本批覆盖。
  ③ **较设计承诺收窄/仍缺**：search 的「时间/来源」过滤未实现；保留策略（§6.9 原文过期期限配置）
  随 P5；A9 重启恢复 = interrupted 对账 + wait 重建路径（「已完成未回投仍可供等待」已覆盖），
  「只读任务自动恢复」按设计书 §10.4 第一版不做（显式重试口径）。
- **P3**：L2 原生 fork 接入 + L1→L2→L3 嵌套 + 统一根编号/祖先链/逐层胶囊（A5/A6 适配：
  「L2 由原生 fork 代跑，无未来插件拦截面」）。
  **P3 交付注记（2026-12-26）**：L2 = 宿主内置 `fork` 子代理提供方（唯一
  `inheritsParentContext=true` 的内置通道；历史切分/预设组装 composeFrom/策略继承归宿主
  manager）——**无需 future-session 插件**（该插件 0.3.x 核心不可用，用户 2026-12-26 拍板
  原生 fork 通道）。`delivery:'caller'` 对 fork 提供方有效 ⇒ **return-only 结构化保证**（结果
  只回调用方，无 promote/原文并入面）。`agentos_delegate level=L2/L3`；嵌套 = 引擎内子会话→
  执行映射解析（根不随嵌套改变）；深度闸固定三级（EXECMEM_DEPTH_LIMIT：受管 L3 不得派生、
  受管 L2 内不得再派 L2）；waiting_child 生命周期（子在途父记录迁移、子结算回 running，
  registry.setStatus 非终态守卫）；记忆嵌套链接（childOf 登记 + pendingChildren 回填 +
  hydrate 重建；祖先链 [父执行, 自身]；childrenIndex 直接子目录；MemoryNode += originPurpose）；
  胶囊来源行按层级（二级上下文会话/三级短会话）；任务单 L2 变体如实渲染；配置 += l2Provider
  （缺省 fork，非继承通道 EXECMEM_L2_UNAVAILABLE 结构化拒绝）。A5（L3 parent=L2、root=L1、
  面包屑）/A6（主会话只收 L2 胶囊、L3 来源同根 memory_search/read 直达）实现面就绪。
  **P3-A 修复批注记**：嵌套解析加持久化兜底（注册表 nativeSessionId 反查索引——引擎内存
  映射重启即空，陈旧受管子会话调用按索引识别：在途 L2 继承根/父、终态 L2/任何 L3 拒绝，
  防根污染 §3.3.1）；**取消沿任务树向下传播**（§5.5）落地——cancel 级联在途子（含已终态父
  的孤儿在途子）、回合中止同样级联（cancelTree 有界递归，cascadedChildren 回执）；
  wireChild hydrate 回填只进内存不回写盘（防秩合并语义回归）；append 持久化抛错按未封存
  处理（§6.5 任务答案不丢）。
  **漂移报备**：设计书 §7.2/§7.3「未来会话插件公开服务/认领/结算信封」职责映射随该插件
  退役废止（本节的 A3/A15 改编注记已先行declare）——L2 公开服务面 = 宿主 subagents manager
  原生契约，AgentOS 不再设跨插件协作面。
- **P4**：客户端投影（执行记录按钮、L2 整页回跳、L3 浮窗、任务树与记忆面板；A2/A4）。
  **P4-A 交付注记（2026-12-26）**：宿主数据面先行——六件 execmem 工具挂 presentationMeta
  （信封已知键抽取 → 宿主持久化 tool/result、客户端从块 meta 读，future-session childSessionId
  同路径先例），不扫 DOM 文本。三路由（taskmgr 同款鉴权 seam）：GET /agentos/execmem/tree
  （根会话任务树快照：执行安全视图嵌套链 + 记忆轻列表）、GET /agentos/execmem/transcript
  （有界原文窗口——与工具面同内核同硬上限、懒核对失效标记同口径）、POST /agentos/execmem/action
  （cancel 透传引擎；token-pending 闸 + Origin 同源）。**P4-B 交付注记（2026-12-26/27）**：tree 路由补「无 root = 全根列表」模式（roots 摘要
  降序、MAX_ROOTS=50；registry/memory += rootIds()）；lib/client.js 新增「任务与记忆」页签
  （ExecmemPanel 自取数组件：根选择器/任务树嵌套行/记忆行/面包屑/打开完整会话 =
  ctx.uiWorkspace.openSession——exports.inject += 'uiWorkspace'（dsh-notify 先例）/查看转录
  内联/取消含级联回执；在途 2.5s 轮询终态停 + token 自举订阅 + aliveRef 卸载守卫）。
  **P4 校对批**（fresh-eyes 独立校对：PASS-with-nits、无 Major）修复入账：execmemMeta 回退面
  补齐、全根 latestAt 在途按「现在」、EM_TERMINAL/chainOf 入 __internals + 终态表同源锁定测试。
  **仍后排**：toolview 工具行、L3 浮窗（面板内联转录已覆盖核对原文主诉求）。
- **P5**：模型选择/并发/摘要大小/保留策略按真实数据调优；自动分层策略（初版宁可显式指定）。
  **P5 交付注记（2026-12-27）**：保留策略落地——`execmem.transcriptRetentionDays`（缺省 null =
  无限期保留，L3 原文默认保留；[1,3650] 整数域防御）+ `src/execmem/retention.ts` 纯判定 +
  读面懒判（memory_read transcript 档与面板 transcript 路由同口径）：过期 → EXECMEM_
  TRANSCRIPT_EXPIRED 结构化拒绝 + integrity 懒标 transcript-expired（新增枚举态）+ 会话查询
  零调用；summary/detail 不受影响（§6.9 摘要保留）。**§6.9 漂移报备**：「删除主会话显示子孙
  与记忆数量并提供保留/删除选择」= 宿主会话删除 UI 职责（AgentOS 无拦截面，不实现）；
  「稳定地址+哈希、不复制内容」= evidenceRefs 地址坐标已符合。数据驱动调优（模型选择/并发/
  摘要大小）与自动分层策略按设计书口径不做（初版显式指定），待真机数据再议。
- 验收矩阵改编注记：**A3**（L2 由原生 fork 代跑，AgentOS 无重复拦截面——未来插件路径废止）；
  **A15**（future-session 缺席不再影响 L2——L2 走原生 fork；execmem 失效时网关照常，§3.3.7）。
- 验收矩阵归属补注（校对批 A[7]）：**A9**（重启）P1 基础 = interrupted 对账（实弹 L3），
  完整恢复精化随 P2；**A10**（失败/取消胶囊）P1 基础 = 超时/中止/stopReason 全档胶囊
  （实弹 L6），精化随 P2；**A17**（并发）P1 基础 = 双闸结构化拒绝（实弹 L9），嵌套不串根
  随 P3；**A12**（恶意指令）P1 = 任务单防注入纪律段 + persona 文本层，结构化隔离随 P2/P4；
  **A16**（UI 失效降级）= P4 范围（P1 无 UI——胶囊 + 会话 id 手动路径即兜底形态）。

### 32.10 可观测性（设计书 §12 子集）

`/agentos/status` → `subsystems.execmem`：双闸态（configEnabled/moduleEnabled）、预设与工具挂载态、
存储通道（domain/file/memory-only）、在途并发、记录/记忆计数、注册表状态分布。指标口径（每轮输入
token 增长、缓存命中、胶囊/流水比等）随实弹数据批采集；敏感正文不进诊断日志。

---

# 附录 A. 术语表

| 术语 | 含义 |
|---|---|
| **C（容量）** | 上游 API 可接受的真实并发数，AIMD 动态逼近的目标 |
| **原语（primitive）** | 已放行到真实 API 的请求：从转发首字节到完整响应不可中断（§6） |
| **pendingSignal** | 原语执行期间到达的中断信号，原语完成后统一处理 |
| **T1 / T2** | 两个正交时限：T1 = 排队等待（到达 → 原语放行），上限 `queueHardCapMs`（高-2 拆键，旧文 admissionTimeoutMs）；T2 = 在途执行（放行 → 原语结束），上限 `watchdogMs`（per-upstream `killAfterMs` 可覆盖）。T1+T2 不构成同一预算 |
| **总尝试不变量** | 任一逻辑请求的 upstream 总尝试 ≤ 6（`retry.maxTotalAttempts` 机检硬顶）= `retry.gate1MaxAttempts`（Gate1 域总尝试上限，2026-10-25 定版语义、非重试次数）× dsh 派发次数（`dshMaxRetries`=1 ⇒ 2 次）；缺省 2×2=4；QUEUE_TIMEOUT/ADMISSION_TIMEOUT 的 dsh 重发计入同一上限 |
| **AIMD** | 加性增/乘性减拥塞控制；本方案为 AIMD-inspired（无慢启动/RTT 计时），三通道：错误（并发域 429 立即减）/ 延迟（E[TTFT] vs L_target 窗口化）/ 成功（双条件门控加性增） |
| **429 归因** | 区分并发域 429（减 sem）与速率域 429（只收令牌桶） |
| **identityOf** | 会话身份合成器：头档（deepseek 会话头）→ 前缀类档（512B 哈希）→ 路由档（upstreamId） |
| **A′-1 / A′-2 / B 档** | 优先级与身份的三种落地档：deepseek 路由会话头 / 按角色拆路由静态头 / 无元数据降级 |
| **路径寻址** | `http://127.0.0.1:8391/<upstreamId>/v1`——provider ↔ upstream 一一对应规范 |
| **缓存亲和（sticky routing）** | 同一会话/前缀类固定路由到同一 upstream，吃热前缀缓存 |
| **有界负载（bounded loads）** | 哈希绑定目标显著超载（>1.25×均值）时显式映射覆盖，防同质塌缩偏斜 |
| **big.LITTLE** | 大小核异构路由：强模型 big / 弱模型 little，单向升级不降级 |
| **CACHE_MIGRATE** | 亲和绑定迁移事件；稳态应 ≈0，只允许出现在故障日志 |
| **tap（旁路抽头）** | SSE 透传路径上旁挂解析 usage/缓存命中/TTFT，零改动转发 |
| **白名单注入** | 仅 stream=true 时注入 `stream_options.include_usage` 等顶层字段；messages 永不改动 |
| **指纹回声窗口** | 网关按 identity（会话身份键，⑬ 定版口径——非去重指纹）记近期 QUEUE_TIMEOUT/ADMISSION_TIMEOUT 请求（60s），同 identity 新到达提一级优先级 |
| **shadow / enforce** | 网关双态：影子（sem=∞ 纯代理全遥测）/ 执法（调度生效） |
| **fail-open / fail-closed** | 调度异常时放行转发（本方案）vs 直接拒绝（HiveMind 熔断 open 行为） |
| **graceful drain** | 插件 dispose 时停准入、等在途原语（≤30s，per-upstream 可配）再关 listener |
| **agentos doctor / sentinel** | 按需自检命令 / 60s 周期哨兵（P3） |
| **E/M/F/C 系列** | 仿真实验 / 真实 API 微实验 / 思想实验发现 / 设计断言编号 |

# 附录 B. 材料与文件索引

| 材料 | 位置 | 说明 |
|---|---|---|
| 本设计书 | 本仓库 `DESIGN.md` | 唯一设计事实来源（v2.4 全文整理版 + v2.4.1 定版批） |
| 设计 ↔ 代码对照 | 本仓库 [`设计说明.md`](设计说明.md) | 设计条款落点、各版本批次映射、**v0.10.0 审计登记原件（§29.5 的逐条编号来源）** |
| 变更日志 | 本仓库 `CHANGELOG.md` | v0.6.0 起逐版条目（更早见 docs/CHANGELOG-legacy.md） |
| 插件仓库 | 本仓库（公开 Git 仓库；npm 最新版以 registry 为准） | desktop profile 以 `file:` + bundles 挂载；rebuild 后须删 profile `node_modules/` 副本再 `pnpm install` |
| 测试床 | `工作区根目录\agentos-sim\`（`CONTRACT.md` / `README.md` 为入口） | 零依赖可复跑；E1–E10 场景 + 断言器 |
| E1/E2–E10 实测 | `agentos-sim/reports/E1-RUNLOG.md`、`E2-E10-RUNLOG.md` + verdict/stats JSON | 全记录（含调参与集成 bug 修复） |
| M 系列实测 | `agentos-sim/m-results/`（results md + raw json + 复跑脚本） | M1/M2/M6/M7/M9 已测（27 请求，脱敏）；M3/M4/M5/M8-live 待批 B |
| E 系真机门套件 | 本仓库 `docs/e-gates.md`、`docs/e-series-device-checklist.md` + `scripts/e-gates/` | E11 八格装配采证 / E14 双基址机判 / preflight；执行单含人工判据 |
| E11 采证产物 | 本仓库 `reports/e11-runs/`（9 格）+ `reports/e11-worksheet.md` | 2026-10-21 真实进程网关侧采证；判定列待批 B 回填 |
| 实现笔记 | 本仓库 `docs/*-notes.md`（p2b/telemetry/rt3/shadow-seq/budget-enforce/budget-limits 等） | 各批次机制拍板记录；`docs/e-gates.md` 亦有判据修订注 |
| dsh 插件规范 | `工作区根目录\plugins\README.md` + `工作区根目录\docs\发布评分规范.md` | 工程规范、发布流程、互引纪律 |

**历史材料去向说明**：四份前身文档（设计书 v2.2 `DSH_AGENT_CONCURRENCY_SCHEDULER_DESIGN.md`、验证方案 `…_VALIDATION_PLAN.md`、兼容性分析 `…_COMPAT_ANALYSIS.md`、HiveMind 对标复核 `DSH_AGENTOS_VS_HIVEMIND.md`）、第三轮审计记录 `DSH_AGENTOS_AUDIT_v1.3.md` 与 SAGA/HiveMind 调研目录（`docs/对标调研/`，含论文全文与仓库克隆）的内容均已并入本文对应章节（§12/§20–§22/§25–§28 与附录 C），原件已从工作区移除。前身总整理版 `工作区根目录\DSH_AGENTOS_DESIGN.md`（v1.3）内容已全部并入本文（其引用的上述前身文档现只存在于本文存档）——**已被本文取代，可删除**。两篇论文本体：SAGA arXiv 2605.00528、HiveMind arXiv 2604.17111（官方仓库 github.com/jayluxferro/hivemind，MIT，本地曾克隆 commit 5393713）。

# 附录 C. 修订史

> 版本口径：**设计谱系 v2.x 管机制内容代际**（v2.0 → v2.3，机制正文自 v2.3 后未变），集成修订轮次（总整理版 v1.1–v1.3）是谱系内的复核轮，其修订已全部落进机制正文；v2.3 重构版并入插件仓库，**本文现为 v2.4 全文整理版**（状态/键面/路线图整理，机制条款零改动）。历史文档已删除，本附录是各轮修订要点的唯一存档。

| 版本 | 输入 | 要点 |
|---|---|---|
| v2.0 | 初稿 | 四层防线、调度网关全机制、OS 映射 |
| v2.1 | 可行性分析 | 自适应 deadline、per-identity 公平雏形 |
| v2.2 | 子智能体思想实验 | 单例保证、未知端点直通、queueMax 结构性防死锁、`admissionTimeoutMs` 雏形、事件循环税认知 |
| v2.3 | 验证方案回写（F1–F13，见 §28） | identityOf 三档、路径寻址、透传红线精确化、错误映射契约、有界负载、job/TTL 边界竞态修复等 13 项 |
| v1.1 轮 | HiveMind 对标复核（源码 commit 5393713 逐条核实） | ① 透明重试 + Gate1/Gate2 升一等公民进 P1（消融：仅准入 81.8% 失败证伪「准入控制单独足够」）；② AIMD 双通道扩三通道（TTFT 延迟通道，对 HiveMind 总时延方案的有意改进）；③ 429 归因标注「地基未实证」并新增 M7；④ 绝对化承诺改条件式、§6.4 原语异常终止、饿死防护集中陈述、公平性措辞修正；⑤ E3-e 纯延迟劣化收敛场景 |
| v1.2 轮 | 第二轮复核（"从纸面到代码"摩擦力） | ① 重试相乘封顶：端到端总尝试不变量 ≤6 进 E11；② sem×令牌桶原子双条件放行（桶等待在队列中不占 slot）、slot 覆盖显式化；③ `admissionTimeoutMs` 硬顶 120s + 最坏墙钟预算表（≤210s < 300s，M8 验证）；④ M8（第一优先）dsh 客户端超时 + M9 TTFT 基线；⑤ 延迟/429 通道稳态交互双条件门控；⑥ starveN/agingPromoteMs/work stealing 判据/反馈升级语义定版；⑦ §14.4 配置对照表 + rpmBurst 派生默认；⑧ §31.1 退出条件量化；⑨ P1 五步分解 + 文档卫生（retry.js 独立、版本口径统一） |
| v1.3 轮 | 第三轮复核（v1.2 自引入问题） | ① R1：重试不重新入队/不重新等桶（否则最坏静默窗 ≈450s > 300s 空闲钟）；桶不可用退回队首不计尝试；R2：QUEUE/ADMISSION_TIMEOUT 重发计入 ≤6；② R3：`upstreams[].retry` 落地口 + `retry.maxRetries`/`dshMaxRetries` 两常量显式化；③ R4：T1/T2 正交时限显式化（「总等待」仅指 T1）；④ R5–R8：§14 结构重排、workStealMaxShare 取整、escalateAfterRetries 计数锚定、口径同步；⑤ R9–R12：孤儿引用修正（B7 模块补录、§ 引用落点纠正、测试床小改排期落点）；⑥ 追修：`dshMaxRetries` 默认 2→1（(2+1)×(2+1)=9 击穿 ≤6，五处同步） |
| v2.3 重构版 | 专业文档重整 + 状态回写 | 并入插件仓库为 `DESIGN.md`；§ 编号保持不变（代码注释与`设计说明.md` 引用依赖）；状态更新至 P1 MVP 完成（E2+ 解除 BLOCKED、stats schema 定版、管理面端点落地）；附录 B 清理已删除文档的死链并记录去向；修订过程噪音（"v1.x 新增/R 编号"内联标签）收敛为本附录 |
| **v2.4 全文整理版（本文）** | 2026-10-24 全文校验 + 整理批 | ① 状态全面回写至 v0.10.0 + 真机修正批（未发版，全绿）；② **§13.1/§14.1/§14.3/§14.4 按 TS 实况重写**（清登记⑫；T1 双义键定版；常量化键明示；热更面收窄为 admin 6 键）；③ §24.4 ⑤⑥ 测试床待办回销、§25/§26 已完成项简略化（证据归 RUNLOG/m-results）；④ §27 回写 E11 格 2/格 4 死契约行判据修正 + E14 双基址/服务晚激活注记 + E15 采样器；⑤ **新增 §29.5 审计登记册**（22 条入册，修 §29.4-2 悬空引用；§29.4-8/12 状态回写）；⑥ **§30.1 路线图定版批 A–E**（旧「执行顺序建议」作废；发版三件套纪律入册）；⑦ 附录 B 刷新（修正无 git 远程、M/E 产物行补全） |
| **v2.4.1 定版批（本文）** | 2026-10-25 审计定版批（纯文档回写，零机制改动；v0.11.0 后登记簿收口） | ① **③ 定版**：gate1MaxAttempts = Gate1 域总尝试上限（非「重试次数」），§5.12/§5.13/§14/附录 A 统一改写，E11 格 7「mock received=3」相容不改；② **⑤ 定版**：热更面收窄封顶 6 键、逐键补 applier 拍板不做（§14.3 定版注）；③ **⑩ 定版回写降级**：standalone = CLI 自托管形态、插件侧无开关（§12.3/§13.2/§13.4/§30/§31 统一，不留「待实现开关」）；④ **低项注记定版**：⑬ 回声键=identity、⑮ 顶层→池级无继承、⑳ ahead=全队长方向保守；⑤ **⑫ 收尾**：§14.1 补 `gateway.maxResponseBytes` + 常量值速查（抄 src 实值）；⑥ **㉑㉒ 复核补漏**：§13.1 tests 700/目录清单/proxy 双形态注记；⑦ §29.5 账务刷新（高-1 落地入账 + v0.11.0 已清 ④⑦⑧⑪ 销账；余 ⑰⑱⑲） |
| **v2.5 execmem 并入批（本文）** | 2026-12-26 `docs/session-memory-master-design.md` 评审通过 + P1 构建批（v0.24.0） | ① **新增第十部分 §32**：三级短会话与分层记忆语义并入（执行注册表/M0-M1 记忆/L3 只读预设封套/`agentos_delegate` 工具面/`agentos_execmem` 存储域/`execmem` 配置域/阶段闸门 P1–P5）；② **基线适配定版**：L2 = 宿主原生 fork 通道（future-session 0.3.x 核心不可用，用户拍板 2026-12-26；设计书 §7.2/§7.3 未来插件职责映射废止），验收矩阵 A3/A15 改编注记；③ **G0 探针**：纸面核实 + 实弹清单 L1–L10（`docs/execmem-g0-probe-2026-12-26.md`），实弹未跑完 `execmem.enabled` 保持 false（§11 口径）；④ **冻结区零触碰**：§5 网关/§14 配置正文/§27 验收条款未改——execmem 配置域在 §32.8 独立成表，壳层从 raw config 直读（normalizeConfig 白名单不动）；模块开关板只增不改（MODULE_NAMES += execmem）；⑤ 总线契约不变（记忆内容禁入总线，§32 头注隔离承诺） |

---

# 附录 D. 有意偏离记录（2026-11-23 审计）

> 出处：`工作区根目录\docs\agentos全方位校对报告-2026-11-23.md` P2-4/P2-5。本节是设计修订
> 记录（备案现状与理由），不改 §5/§14/§27 的既有语义条款。

- **配置体系双层契约：官方 schemastery Config（形状层）+ 手写 normalizeConfig（语义层）**
  （P2-4，已落地）：导出满足 Standard Schema 的 Config（`src/gateway/schema.ts`，
  peer+dev 共享宿主 `@deepseek-ai/schemastery`），加载期形状校验 + 15 个用户可调键
  `.volatile()` 进 SettingsForms 自动表单（`role('secret')` 脱敏 adminToken/apiKey）；
  缺省/域防御/响亮忽略告警/不变量拒启机检的唯一事实源仍是 normalizeConfig（§14.1
  语义与文案逐字不变，17 组双层等价矩阵单测锁定）。形状层全键 `.loose()` 且复合节点
  显式压掉 schemastery 构造器自动默认（缺席不物化），脏输入永不因形状层拒启。
  生效语义遵守 §14.3 收窄定版：apply 期解包 volatile 引用成快照消费，表单改动持久化
  后重启/重载生效，不做白名单外热切；settings 服务缺席一切 fail-open（§12.4）。
- **结构化状态可选接入官方 storageDomain + 文件镜像双写；审计仍自写 ndjson**
  （P2-5，2026-11-23 落地）：三份结构化状态（agentos-upstreams / agentos-mix /
  agentos-modules）在宿主提供 `storageDomain` 时经官方领域持久化（三领域
  `agentos_upstreams`/`agentos_mix`/`agentos_modules`，version 1，结构化 `{parse}`
  schema 复用既有 sanitize，零依赖）；首次启用经 global InitMarker 从旧文件一次性
  导入，旧文件保留并持续镜像双写（宿主日后撤走 storage 时回退不丢近期变更）。
  storage 缺席（如 desktop）或单领域损坏（invalid-record/version-mismatch）时
  fail-open 回退既有 tmp+rename 自写文件通道，行为与迁移前一致；逐领域隔离，
  status 增 `stateStorage` 观测字段。审计日志类自写为官方口径可接受，保持不动；
  密钥卫生不降级：storage 介质（$DSH_HOME/storages）与 logDir 同属目录 ACL
  保护级，Windows 下 0600 局限仍按 AG-13 诚实注明。
