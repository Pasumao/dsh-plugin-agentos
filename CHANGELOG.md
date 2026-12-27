# Changelog

## 0.24.0（execmem P1–P5 批 2026-12-26/27：三级短会话与分层记忆——设计书评审通过并入 + L3 委托闭环 + L2 原生 fork 嵌套 + 客户端投影 + 保留期）

> 背景：`docs/session-memory-master-design.md`（AgentOS 三级短会话与分层记忆主设计书）评审通过
> （用户拍板 2026-12-26：本轮建 G0 探针 + P1 最小纵向闭环；L2 机制改编 = 宿主原生 fork 通道，
> future-session 在 0.3.x 宿主核心不可用故废止其 L2 职责）。语义并入 DESIGN.md 第十部分 §32
> （v2.5 设计修订批）；G0 纸面探针 + 实弹清单见 `docs/execmem-g0-probe-2026-12-26.md`；
> 代码对照见 `设计说明.md` v0.24.0 批次映射。**实弹（L1–L10）未跑完前 `execmem.enabled` 保持
> false（设计书 §11「升级安装先保持关闭，待真机验收再启用」）。**

- **新增 `src/execmem/` 独立子系统（10 文件）**：执行注册表（executionId/runId/nativeSessionId
  三件套 + runId 幂等结算 + 重启对账 interrupted）、M1 记忆库（幂等键 originExecutionId + 会话级
  证据坐标 + 关键词索引）、M0 胶囊（硬上限截断 + 失败/取消也留胶囊 + 未封存如实）、L3 只读预设
  （persona + tool-registry-native allow 封套 + tool-fs/tool-fs-search，**无委派工具行** =
  「三级不能造四级」结构性 enforcement）、委托引擎（spawn 零继承 + caller 投递 + 三竞速等待
  超时/中止 + 结算三段管线：先记忆后注册表再胶囊）、双通道持久化（官方 `agentos_execmem` 领域
  权威 + 文件镜像保鲜，坏记录官方损坏隔离 → fail-open 回退）。
- **新增工具 `agentos_delegate`（P1 唯一模型面）**：入参 = 任务单要素（purpose/task/
  expected_output/facts/timeout_ms），同步等待返回胶囊信封；参数边界自查、无会话结构化拒绝、
  callId/signal 透传、{ok:...} 纪律（绝不 throw；超时 = 域结局、中止/启动被拒 = 工具级失败）。
  wait/cancel/status/memory_search/memory_read 随 P2。
- **壳层接线（全部 additive，冻结区零触碰）**：模块开关板 += execmem（只增不改）；Config schema
  += execmem 域（volatile；壳层从 raw config 直读——normalizeConfig 白名单不动，§14 正文零改动）；
  index.ts 新段 5b)（预设注册 mountOnService + 异步 init 5s 超时 + 工具注册双向握手 + 清理 drain
  + status 披露 `subsystems.execmem`）；ToolExecFace += callId；TOOL_OUTPUT_SPECS += 新工具。
- **双闸语义**：配置 `execmem.enabled`（产品开关，缺省 **false**）× 模块板 execmem（运行开关，
  缺开）——关闭时预设与工具都不挂载（零上下文成本），运行时可经 admin API 关断（结构化拒绝
  不炸；面板 chip 已于 v0.17.0 撤下，随 P4 再投影）。
- **rc.4 变更对齐**：不用已删除的 outputSchema/structured 通道——输出契约 = 任务单文本要求 +
  `SubagentResult.output` 最终文本解析；预设直接声明注册表根（tool-registry-selector 升级指南）；
  caller 投递不具名（manager 实核约束）。
- **测试**：新增 `tests/execmem/` 11 文件 95 项（config/ticket/preset/capsule/registry/memory/
  persist/delegate/tools/recall-tools 全链 + discipline 纪律机检）；三处契约台账同步（schema 19 键 + volatile
  面、工具 output 规格表 5 件 + memory_search/memory_read 样本入宿主双闸回归面、模块态缺键回缺省 +execmem）。
- **P2 记忆回想核心（2026-12-26 增补）**：`memory_search`（当前任务树内按关键词/状态搜回记忆地址——
  最新优先、limit 有界、根隔离）+ `memory_read`（按地址读 M1 全文+证据坐标+关键词+子目录+完整性，
  跨根拒绝 `EXECMEM_CROSS_ROOT`、不存在 `EXECMEM_MEMORY_NOT_FOUND`）；`MemoryStore.search`（关键词集 →
  摘要子串 → 原始串三级回退，单字符 CJK 友好，limit 口径一致）；output 契约登记两件；守卫 `== null`
  兼摄 undefined。校对批 P2-A（1 校对员 4 Minor/1 Nit 全修：守卫漏 undefined、单字符零命中、测试覆盖
  缺口、limit 口径）。
- **P2-B 句柄面 + 有界原文 + 失效标记（2026-12-26 增补）**：委托引擎异步化改造（§5.6 句柄+等待——
  `wait:false` 立即回 executionId 句柄；并发占位持有到结算落定（异步档不提前释放）；统一取消源
  controller：回合中止与 agentos_cancel 同脉冲、来源如实区分 `EXEC_ABORTED`/`EXEC_CANCELLED`
  （user-cancelled）两口径）。**三新工具**：`agentos_wait`（终态按记录+记忆节点**确定性重建同一胶囊**
  ——重启后仍可取；在途有界预算 pending；重复等待幂等不重复执行）、`agentos_cancel`（在途脉冲 →
  dispose → cancelled 落账；已终态 no-op；非终态无句柄 = `EXECMEM_CANCEL_NOT_IN_FLIGHT` 结构化拒绝，
  不凭空取消）、`agentos_status`（单条/列表双档、状态过滤、最新优先、跨根拒绝）。**M2 证据坐标**：
  结算时捕获子会话 listEvents 最大 seq 写入 `evidenceRefs.sourceEventSeq`（服务缺席/失败 → null
  诚实退回会话级）。**有界原文**：新模块 `execmem/sessionquery.ts`（宿主 `ctx.sessionQuery` 结构化
  最小面 + 鸭子探测 + 单调用 3s 预算）；`memory_read` 加 `depth=summary/detail/transcript` 三深度
  （§6.6A）——transcript 经 `filterEvents {kind:'seq',from,to}` 读来源子会话语义文本窗口（§6.6A.4
  条数/范围硬上限：单条 1500 字符 / 64 条 / 总 20000 字符；`around_seq`/`before`/`after` 分段再读；
  traceEvent 在场补替换链核对），服务缺席/无坐标 → `EXECMEM_TRANSCRIPT_UNAVAILABLE` 结构化降级。
  **证据失效标记**（§6.9 懒核对）：核对成功 integrity→`ok`；`SESSION_QUERY_SESSION_NOT_FOUND` →
  `transcript-missing`（摘要保留、不再提供虚假原文核对，`MemoryStore.setIntegrity` 落盘）。
  **纪律段** += 记忆规则行（§6.8.1 静态使用规则「记得摘要≠核对过原文」，仅 execmem 启用注入）。
  设计取舍注记（§32.9 漂移报备）：有界原文 = filterEvents 语义文本窗口（宿主代解码）；readEvent
  原始事件窗口不采用（v4 解码版本依赖风险）。测试：delegate 16→21、recall-tools 9→16、
  execmem-tools 8→11、纪律段 +1（tests/execmem 95→110，全量 885→901）。
- **P3 L2 原生 fork + 嵌套（2026-12-26 增补）**：`agentos_delegate` += `level` 参数（'L3' 缺省 / 'L2'）。
  L2 = 宿主内置 `fork` 子代理提供方（P3 调研实核：唯一 `inheritsParentContext=true` 的内置提供方；
  历史切分/预设组装 composeFrom/策略继承/目录登记全归宿主 manager，AgentOS 只管句柄、胶囊与任务树）
  ——**无需 future-session 插件**（0.3.x 核心不可用，用户拍板走原生 fork 通道；§32.9 A3/A15 改编口径）。
  `delivery:'caller'` 对 fork 提供方同样有效 ⇒ **return-only 结构化保证**（结果只回调用方，
  无 promote/原文并入面）。**嵌套（L1→L2→L3）**：引擎新增子会话→执行映射（markRunning 登记、
  结算清理），受管子会话内的 delegate 调用经映射解析 parentExecutionId/rootSessionId（根不随
  嵌套改变，§3.3.1）；**深度闸**（层级固定三级，§3.2/§10.1）：受管 L3 会话不得派生（防御闸
  兜底——封套本无委派工具）、受管 L2 内请求 L2 拒绝（EXECMEM_DEPTH_LIMIT）；并发计入同一根。
  **waiting_child 生命周期**（§5.5）：L2 有在途子 → 父记录置 waiting_child，子全结算回 running
  （registry.setStatus 仅非终态间迁移守卫）。**记忆嵌套链接**（§6.4）：append += childOf 登记——
  子先结算登记 pendingChildren、父落定回填 parentMemoryId+childrenIndex；父在场子落定立即互链；
  祖先链 = [父执行, 自身]；MemoryNode += originPurpose（重启重建链接用）；hydrate 按
  ancestorExecutionIds 重建（重启不断链）。**任务单 L2 变体**（层级/身份/工具面如实渲染，§5.4；
  L2 不传 agentPreset——fork 提供方 capabilities.agentPreset=false，预设组装归宿主）。**胶囊来源行
  按层级**（二级上下文会话/三级短会话）。**配置** += l2Provider（缺省 'fork'；非继承通道 →
  EXECMEM_L2_UNAVAILABLE 结构化拒绝；getProvider 探测面缺席放行交宿主裁决）；schema 领域守卫放宽
  （level 2|3 + executionMode L2-fork + 两者一致性核对）。测试：l2-nesting 新增 9 项（L2 形态/
  提供方闸/深度闸与嵌套解析/waiting_child/嵌套链接/hydrate 重建/任务单变体/配置/并发同根）+
  execmem-tools level 校验收紧（非字符串一律结构化拒绝）+ delegate status 测试同毫秒平票消解
  （tests/execmem 110→119，全量 901→910，79 文件——历轮「77/78 文件」计数漏记 recall-tools/l2-nesting，本轮起对齐磁盘实况）。
- **校对修复批（双子智能体独立校对 2026-12-26：0 Blocker / 3 Major / 13 Minor / 7 Nit，全数修复）**：
  Major×3——① persist 装载改「领域权威 + 文件独有键合并」：领域写被拒、文件兜底成功的回落记录
  重启后不再静默丢失（合并时响亮披露）；② memory 幂等命中回如实 durable（首写未封存的重试不再
  谎报已封存——逐节点持久状态追踪）；③ 工具入口守卫 args 非对象（模型可传任意 JSON，裸索引会
  同步抛 TypeError 违反「绝不 throw」纪律）。Minor/Nit——独立错误码 `EXECMEM_RESULT_REJECTED`
  （结果通道故障不再混用 START_FAILED）；任务单模型策略如实渲染（固定/继承二选一）；enabled=false
  跳过初始化（不 open 领域/不装载/不建引擎）；清理体补 persist.close 镜像保鲜收口；淘汰后空根
  索引清残键；persist.load 幂等返回同一快照；`discipline.test.mjs` 零依赖纪律源码扫描机检落地
  （AGENTS.md 口径声明此前无机检）；DESIGN §32 口径注记七处（P1 不发 settling/父任务闸随 P3/
  partial 证据划分降级/启动前被拒豁免留胶囊口径/淘汰仅内存面/parentExecutionId P1 口径/A 矩阵
  归属补注）；README 中英同步增补 execmem 段；DESIGN 文头版本标号 v2.5。全部修复带回归测试。
  **第二轮校对**（修复复验 23/23 通过 + fresh-eyes 排查）另揭 7 项轻症，全数修复：中英 README
  徽章与测试数同步（869 用例 / 77 文件，含 AGENTS.md 口径）；cordis.patch.yml logDir 产物清单
  补 agentos-execmem.json；「面板可关」表述改 admin API module-on/off（模块 chip 已于 v0.17.0
  撤下、随 P4 再投影——index.ts 注释/工具消息/CHANGELOG/DESIGN §32.8 共 6 处）；死错误码指引
  条目清除（RESULT_REJECTED 的 message 恒由具体拒绝原因携带）；status 披露 enabled=false 时
  storage 如实报 'disabled'；loadFromDomain 记录级诊断行改局部收集（中途失败不再披露从未
  装载的记录）；discipline 扫描正则兼容无空格 import 形态。
  **第三轮校对**（2026-12-26 修复复验 11/11 通过 + 独立排查另揭 9 项轻症，全数修复）：
  status 披露 registryStates 按状态计数（原恒空对象）；四处「DESIGN.md v2.4」现行指针
  → v2.5（设计说明/README×2/AGENTS + docs/README + docs/INTEGRATION）；MODULE_DISABLED
  提示改 admin API 口径（模块板开关运行时可经管理接口重开、无需重启）；registry/memory
  `hydrate` 末尾补 `evictOverflow()`——盘上记录超限时重启即收敛（此前内存态越限到下次
  create 才淘）；index.ts 领域打开超时后底层晚落定句柄经 onLate 显式 close（不丢弃泄漏）
  + timer unref；delegate 并发占位 `registry.create` 移入 try/finally（占位与释放严格配平，
  创建失败不留占位）；预设注册改走 preset.ts `registerL3Preset` 统一出口（壳层与测试同一路径）。
  回归 = registry(9)/memory(10) 装载超限收敛测试（tests/execmem 79→81 项，全量 869→871）。
  **第四轮校对**（2026-12-26 fresh-eyes 终校：1 Major / 1 Minor / 6 Nit，全数修复）：
  Major——persist 装载合并改「逐键取更结算一侧」（终态 > 非终态、同档比时间戳新者）：
  此前无条件领域权威会在「领域末次写被拒、文件兜底成功」时序下丢弃较新终态（重启误标
  interrupted 且镜像回写盖旧值 → 真实结局永久丢失）；Minor——startActivation 窗口内回合
  中止改判 cancelled+EXEC_ABORTED（§32.3，不再误报 START_FAILED 的误导指引），等待竞速
  入口已中止信号立即判胜（不再只靠宿主取消兜底）；Nit×6——胶囊截断标记计入 §11 硬上限
  预算（正文+标记 ≤ maxChars）；asRecord/asNode 补 status/outcome 枚举校验（垃圾记录按
  坏记录隔离、不成永不淘换常驻）；领域侧键/id 不一致补响亮披露（与文件侧诊断对称）；
  删 memory.extractKeywords 冗余 cjk 守卫死计算；删 types.ts 零引用 ExecmemToolExecFace；
  结算管线有界化——领域 put 5s 预算 + dispose 5s 预算（宿主 storage/dispose 停摆不再
  无限挂起同步工具调用，超时响亮按被拒/尽力而为处理）。回归 = persist(11)/delegate(15)
  新测试 + capsule/delegate 截断断言收紧（tests/execmem 81→85 项，全量 871→875）。
  **第五轮校对**（2026-12-26 修复复验 8/8 通过 + 边界自复核；终校 fresh-eyes 代理跑满轮次
  未收敛，改由主代理接手边界复核）：验证员零阻断，仅余一处 Nit——safeDispose 的
  `activation.dispose()` 原在 try 外调用，宿主若同步抛会外逸到 waitAndSettle 外层 catch、
  把超时/中止路径误漂成 RESULT_REJECTED 结算。修法：dispose() 移入 try（同步抛就地吞、
  仍按原 EXEC_TIMEOUT/EXEC_ABORTED 语义结算），回归 = delegate(16) 第 16 项「dispose 同步抛
  不漂移结算」。主代理另自复核 R4 改动边界（rank 合并平局取领域侧、putWithinBudget 晚拒绝
  no-op catch 防未处理告警/晚成功单写无双重、abort 与已落定 result 竞速次序、截断预算
  ≤0 退化纯截断）均正确。回归 = delegate 15→16（tests/execmem 85→86 项，全量 875→876）。
- **P3 校对修复批（独立校对员 fresh-eyes 2026-12-26：1 Major / 3 Minor / 3 Nit，全数修复）**：
  **Major A-1 重启后嵌套解析丢失**——引擎内存映射（byChildSession）重启即空，陈旧/续跑的
  受管 L2 子会话调用会被误判为根会话 → 根污染（记忆写错根、并发计错域、句柄跨根不可达）。
  修法：注册表 += nativeSessionId 反查索引（markRunning/hydrate 登记、淘汰清残键）+
  `findByNativeSession`；delegate() 内存映射缺席时经索引兜底——命中非终态 L2 → 继承根/父
  强制 L3（引擎重建窗口），命中已终态 L2/任何 L3 → EXECMEM_DEPTH_LIMIT 拒绝（不猜根）。
  **Minor A-2**：memory.append 的 saveMemory 拒绝/抛错按未封存处理（接线照走，§6.5 任务答案
  不丢）；setIntegrity 同口径收口。**Minor A-3**：wireChild += persist 旗标——hydrate 回填
  只进内存不回写盘（防「父被淘汰后子重载、hydrate 重写子盘上副本」在秩合并下语义回归）。
  **Minor D-1**：补 7 项缺口测试（兜底解析/取消级联/嵌套 wait·status/启动失败清洁/同父多子/
  pending 淘汰+迟到父回填/L2 模型固定）。**Nit E-1**：历轮「77/78 文件」计数漏记，对齐磁盘
  实况 79。**Nit E-2**：0.24.0 标题改 P1–P3 批。**Nit B-1**：L2 任务单工具面行「当前会话」
  →「委派方会话」（子会话内指代歧义）。**另按 §5.5「父任务取消时取消沿任务树向下传播」
  补实现**：cancel 级联在途子（cancelTree 有界递归；已终态父的孤儿在途子也级联）+ 回合中止
  同样级联（防孤儿背景执行）；CancelOutcome += cascadedChildren 回执。
  回归 = l2-nesting 9→16 项（tests/execmem 119→126，全量 910→917）。
- **P4-A 客户端投影数据面（2026-12-26）**：六件 execmem 工具挂 `presentationMeta`
  （execmemMeta 从信封/胶囊/记忆/执行抽取已知键——executionId/nativeSessionId/memoryId/
  status/level/parentExecutionId/pending/alreadySettled；缺键即弃、不谎报）——客户端从宿主
  持久化的 tool/result 块 meta 消费（future-session childSessionId 同路径先例），不扫 DOM 文本。
  新增 `src/execmem/routes.ts` 三路由（taskmgr/route.ts 同款鉴权 seam，助手函数转导出共用）：
  GET tree（根会话任务树快照：执行安全视图含嵌套链 + 记忆轻列表）、GET transcript（有界原文
  窗口——与 memory_read transcript 档同内核同硬上限；原文缺席顺带 §6.9 懒核对失效标记，面板
  路径与工具面同口径）、POST action（cancel 透传引擎；token-pending 闸 + Origin 同源 CSRF 防线
  + 体上限）。引擎/存储一律 getter 现取（晚激活 503 如实）；壳层挂载独立于 taskmgr try 块
  （互不牵连）。回归 = routes.test.mjs 6 项（tests/execmem 126→132，全量 917→923）。
- **P4-B 客户端面板页签（2026-12-26/27）**：`lib/client.js` 侧栏面板新增「任务与记忆」页签
  （ExecmemPanel 自取数组件，UpstreamPanel 先例）：tree 路由补**无 root = 全根列表模式**
  （roots 摘要按最近活动降序、MAX_ROOTS=50；registry/memory += rootIds()）——面板无会话身份，
  根选择器缺省最近活动根；任务行（L2/L3 徽章/状态/嵌套缩进=祖先链深度/在途●）+ 记忆行
  （结局/有无锚/完整性标记/摘要）+ 选中详情（面包屑、打开完整会话=uiWorkspace.openSession
  ——exports.inject += 'uiWorkspace'（dsh-notify 点击跳会话同先例）、查看转录=transcript 路由
  内联、取消=action 路由（级联回执如实））；在途 2.5s 自轮询、终态停 + 手动刷新 + token 自举
  订阅（onTokenAdopted 同口径）+ aliveRef 卸载守卫。**P4 校对批**（fresh-eyes 独立校对：
  PASS-with-nits、无 Major）修复入账——execmemMeta 补 originExecutionId/status 回退、全根
  latestAt 在途记录按「现在」参与排序、EM_TERMINAL/chainOf 入 __internals + 宿主终态表同源
  锁定测试。回归 = routes.test 6→8 项 + client.test +1 + retention.test 6 项。
- **P5 保留期（2026-12-27，§6.9）**：`execmem.transcriptRetentionDays`（缺省 **null = 无限期
  保留**——L3 原文默认保留；[1,3650] 整数域防御同 maxSteps 口径）+ 新增
  `src/execmem/retention.ts` 纯判定（无锚点恒不过期；settledAt??createdAt 起算；到期==now
  即过期）。过期 = 读面**懒判**（无后台清扫器）：memory_read transcript 档与面板 transcript
  路由同口径——`EXECMEM_TRANSCRIPT_EXPIRED` 结构化拒绝 + integrity 懒标 **transcript-expired**
  （新增枚举态；schemas 只验 string 无需改）+ 会话查询零调用；summary/detail 档不受影响
  （§6.9 摘要保留）。**§6.9 其余条款漂移报备**：「删除主会话时显示子孙与记忆数量并提供
  保留/删除选择」= 宿主会话删除 UI 职责（AgentOS 无拦截面，不实现）；「稳定地址+哈希、
  不复制内容」= evidenceRefs 地址坐标已符合（摘要硬上限截断、原文不入库）。自动分层策略
  按设计书「初版宁可显式指定」不做。
- **测试基建（2026-12-27 P5 校对批 Minor + Nit 缺口）**：端口重分配消除并行假失败面——
  routes.test.mjs 整体迁 22920-22927（原 22904-22910 与 taskmgr-route 重叠 22904/22905/22906、
  与 token-d2b 重叠 22910）；taskmgr-route.test.mjs 22911-22914 迁 22931-22934（原与 token-d2b/
  gw-fixes 重叠）；两文件端口纪律注释修正为实际占用。测试缺口补三项：transcript-expired
  持久化往返（保存通道收标记 → hydrate 重载完好）、工具面闸 sq 缺席档（过期 + 会话查询缺席
  → EXPIRED 非 UNAVAILABLE）、路由面过期档 token 401（保留闸不绕过鉴权）。
- **真机验收批（2026-12-27，P3/P4/P5 实弹 + 两枚存量炸弹修复）**：验收报告 §八
  （docs/execmem-gui-acceptance-2026-12-26.md）。**L2 实弹贯通**：chat GUI 委托 level=L2 →
  宿主内置 fork 提供方全链（exec-a4b8f45d，succeeded 28.8s，结论 host=db.internal.svc 与
  L3 一致、M2 锚点在场、transcript 路由 fork 会话窗口 7 行、工具面继承实证——子会话
  send_message 可用）。**路由实弹五档**（Bearer）：401 闸/全根模式/单根树/transcript 真窗/
  404 结构化。**P4-B 面板双轨**：GUI 壳实弹（五页签/根选择器/刷新/空态文案）+ 无头
  harness 23 断言全过（D:/dsh/acceptance/execmem-panel-harness.mjs——真 client.js + 真路由 +
  真数据：任务/记忆行、面包屑、转录内联 3098 字符、openSession 真实 id、终态不渲染取消、
  刷新保持）。**§七 cancel 闭环**：exec-363ff0da alreadySettled:true（任务先完成、取消
  no-op——会话转录为证）。**存量炸弹修复①（status 裁决 API 漂移）**：0.2.2-rc.2
  connection-page-peer 迁移删除 requestRejection、改 admit(request)→{peer}|{rejection}
  （真机 app.asar 类型实证）——statusAccessView ② 探测旧 API 恒落穿 ③ readonly → 面板
  C-1 token 自举链在 0.2.2+ 宿主全死（taskmgr/execmem 面板数据面哑，非本批引入）。修法：
  admit 优先、旧 API 回退、抛错/形状漂移落穿 ③ 回环锚；AG-4 ②b 新测试 6 档锁定（含
  admit 优先于旧 stub）。**存量炸弹②（connection 裁决调用面）根因定位与修复**：初诊
  「打包 Desktop 插件 ctx 看不到 connection」为**误诊**——上午观测实因 08:05 进程加载
  旧构建（profile 副本刷新与启动竞态；旧 ② 只认 requestRejection，漂移静默落穿，症状
  同形）。2026-12-27 app.asar 深挖 + 插件内 A/B 探针实证：**服务始终可见**（strict
  ctx.get 命中、connSvc 晚到订阅触发、store impl fiber ACTIVE、与 webServer 同树无
  isolate）；真断点是**调用面**——ctx.get 返回 cordis traced 代理，经代理调 admit() 时
  内部 `this.authentication` 读取命中 associate 重定向、折回插件 defSite 做 locate
  （inject:[] 政策未声明 connection.authentication）→ 抛 without-inject → 被 ② catch
  吞 → 落穿 ③ readonly → 剥 token → 面板自举链死（宿主核心消费方声明了该 inject 故不炸）。
  修法：`Symbol.for('cordis.original')` 逃逸口拆原始实例再调（真机实证 {rejection:401}
  正常返回）；逃逸口缺席/非对象回退代理直调（旧行为零回归）；connSvc 晚到订阅保留。
  AG-4 ②c 新测试五档（original 拒绝→401 / 放行→full / 缺席→回退 / null→回退 / 原始
  抛错→落穿 ③）。验证：真机 curl 裸 GET → 401、假 cookie → 401、Bearer → 200+token；
  **真机 GUI 面板数据面复活实证**（taskmgr：活跃 1/挂起 1 真实代理行 + 动作按钮；任务与
  记忆：根选择器「任务 6 · 记忆 6」+ 全部行渲染，「连接中…」零出现）。安全语义零放宽：
  token 仍只在 full 档披露，围栏仍由宿主 admit 侧执行。详见验收报告 §8.5 补记。
- **Nit 修复（2026-12-27 拍板批）——转录窗口来源行层级如实**：renderTranscript 加
  `level?: 2|3` 参数（2 = 「二级上下文会话」、3/缺席 = 「三级短会话」，与胶囊 levelName
  同款判定、不传参调用方零回归）；路由面在手执行记录直接透传 `rec.level`；工具面
  deps 新增 registry（memory_read transcript 档按 originExecutionId 查 level，缺席/查不到/
  抛错落回三级）+ index.ts 接线。测试：recall-tools 12b 五档（L2 命中/L3 命中/查不到/
  抛错/无依赖回归）+ 路由 test 4 加 L2/L3 双档断言。真机实证：L2 执行 exec-a4b8f45d
  来源行「二级上下文会话 …有界转录（seq 185–201，锚点 197）」、L3 执行来源行
  「三级短会话 …」照旧。
- **验证口径**：build（tsc 零错）、selfcheck 15/15、smoke 29/29、shellcheck 21/21、
  mix-shell-check 25/25、全量单测 **935/935（794 存量 + 141 execmem 新增）**。环境注记：kit.test.mjs
  满并发瞬态假失败照旧（单跑恒绿，0.23.0 条目同口径）。
- **文档**：DESIGN.md 第十部分 §32（v2.5 设计修订批 + 附录 C 修订史行）；设计说明.md 批次映射；
  `docs/execmem-g0-probe-2026-12-26.md`（G0 探针报告：纸面结论 + 实弹清单 L1–L10 + 环境风险项
  R1 future-session 影子层残留拦截核查）；README 功能段。

## 0.23.0（兼容面放宽批 2026-12-26：engines 覆盖 0.3.x 宿主 + devDeps 对齐 rc.5 重验）

> 背景：宿主升 dsh 0.3.0-rc.5 后，0.22.0 的 `engines.dsh` 上界 `<0.2.3-0` 不盖
> 0.3 线 ⇒ 启动闸门静默跳过本 bundle（「不崩但静默失效」；闸门规则：声明了
> `engines.dsh` 就只看它——KB site/develop/basic/publish.md 兼容闸门主环 +
> upgrade-guide/v0.2.1-alpha.3/plugin-engines-dsh）。2026-12-26 只读校对
> （工作区 docs/插件校对-2026-12-26/agentos.md）对 0.3.0-rc.1~rc.4 全部 42 项
> 指南变更逐一 grep/读码复核零命中破坏点，判定代码基本兼容。

- **engines.dsh / peer dsh-llm 两处同步放宽**为
  `>=0.2.1-rc.3 <0.3.0-0 || >=0.3.0-rc.0`：0.2.x 线保留 0.22.0 真机实证过的
  原双分支区间不动；0.3 线 `>=0.3.0-rc.0` **不带上界**——rc.5 官方升级指南
  上游尚未撰写，此时给上界（如 `<0.3.1-0`）是假精度；0.4.0-alpha.1 的 11 项
  变更中 plugin-relevant 仅 pi-ai 目录删减与 cordis 关联键两条（后者本版有
  静默兼容层），均不构成拒装理由——**若未来 0.4 实证破坏再收上界**。预发布
  比较器照旧不可省（单支 `>=0.3.0` 不含 0.3.0-rc.x，node-semver 元组规则）。
  peer `@deepseek-ai/schemastery` 保持 `^3.18.5` 不动（覆盖宿主 3.20.1）。
- **devDeps 对齐宿主真版**：dsh-llm `0.2.2-rc.5` → `0.3.0-rc.5`、schemastery
  `3.19.0` → `3.20.1`（app.asar 内核验值）；package-lock.json 随之重建（cordis
  auto-peer 4.1.0 → 4.2.1、dsh-error → 0.3.0-rc.5；旧 lock 钉死的 cordis 4.1.0
  与新 dsh-llm peer `~4.2.1` 冲突，须整树重装）。
- **version-contract AG-33 断言同步**新口径（tests/engineering/version-contract.test.mjs）：
  范围锁定字符串更新，断言强度不降——engines==peer、各分支显式边界、预发布
  比较器在场，另加「0.3 线不得带上界」负断言（放宽是有意的，收口须另立批次）。
- **回归（devDeps 对齐 rc.5 后全量重验）**：build（tsc 零错）、selfcheck 15/15、
  smoke 29/29、shellcheck 21/21、mix-shell-check 25/25、全量单测 **790/790
  （67 文件，`--test-concurrency=1` 口径）**。环境注记：npm 脚本默认
  `--test-concurrency=4` 在本机（Node v24.18.1/Windows）对 tests/e-gates/kit.test.mjs
  有可复现的 runner 级 IPC 反序列化崩溃（`Unable to deserialize cloned data`）；
  该文件单独跑 59/59 通过，且 e-gates 测试树只 import Node 内置与仓内脚本、
  与 dsh-llm/dist 零耦合——属测试运行器环境 flake，非本批改动引入、非用例失败。
- **文档同步**：README 中英徽章（dsh 0.2.1--0.3.x）/宿主版本要求/给 AI 的安装
  说明/已知边界、DESIGN 环境行（实证宿主最高 0.3.0-rc.5）、AGENTS 宿主要求段、
  version-contract 头注。版本 0.22.0 → 0.23.0（兼容面放宽属 minor）。
- **待真机目检（Desktop 重启后）**：网关 8391 恢复监听（`~/.dsh/agentos/scheduler.ndjson`
  出现新 listening 行即实锤此前确被跳过）、mix 导入非空、任务管理器面板可用——
  rc.5 官方指南缺失，这一步是唯一能关闭「静默失效」风险的手段。profile 侧为
  `file:` 复制挂载：删 `node_modules/dsh-plugin-agentos` 副本 → `pnpm install` →
  重启 Desktop 后才生效（工作区侧动作，不在本批内执行）。

## 0.22.0（官方化深修批 2026-11-23：配置/持久化迁官方通道 + 0.2.2 前向兼容）

> 依据官方文档（dev-kb 当日同步上游 4b399c3）对审计遗留三项的重点修复，git
> worktree 三批并行（E 配置 / F 持久化 / G 前向兼容）+ 主代理合并验证。
> 0.21.2 未单独发布，随本版纳入 npm 发布列车。

- **P2-4 配置体系官方化（批E）**：新增 `src/gateway/schema.ts`——schemastery
  Config 导出（Standard Schema 形状层，宿主共享实例 peer+dev 同 dsh-llm 模式），
  15 个用户可调键 `.volatile()` 进 SettingsForms 自动表单（adminToken/apiKey
  `role('secret')` 脱敏）；缺省/防御/拒启/告警唯一事实源仍是 normalizeConfig
  （§14.1 语义逐字不变，17 组双层等价矩阵锁定）；复合节点显式压掉 schemastery
  自动默认（缺席不物化）；apply 解包 volatile 快照，遵守 §14.3 重启/重载生效；
  settings 缺席/残缺/抛错全 fail-open。顺手修一真缺陷：设置清理须 async 形态，
  否则炸既有 off().catch 清理链致网关悬空。新增测试 24 例。
- **P2-5 结构化持久化官方化（批F）**：新增 `src/governance/state-storage.ts`——
  三份结构化状态（upstreams/mix/modules）在宿主提供 storageDomain 时走官方三领域
  （version 1，schema 复用既有 sanitize）；global InitMarker 首启从旧文件一次性
  导入，旧文件保留并镜像双写；缺席/单领域损坏逐域 fail-open 回退自写文件（行为
  同今）；boot 门控 5s 兜底 + 晚激活热 reconcile；status 增 stateStorage 观测。
  审计 ndjson 保持自写（官方口径可接受）。新增测试 12 例。
- **0.2.2 前向兼容（批G，现版本 0.2.1-rc.5 零行为变化）**：① 四条 webServer 路由
  显式 `auth:'anonymous'`（自鉴权路由；实查 0.2.1 register 忽略多余键，0.2.2-rc.2
  默认 required 不再 503）；② mix 适配器 MIX_* 自定义码经 mixError 特性探测工厂：
  `LlmError.fromFailure` 在场（0.2.2+）走官方新契约、缺席走现构造器，两路径错误
  形状一致（ABORTED 恒构造器）；③ lib/client.js 双兼容重构：CSS/injectCss 提升入
  IIFE，注册附 meta.stylesheets（0.2.2-rc.2 新 loader renderer 装样式），injectCss
  见 renderer 节点即让位、旧 loader 照旧自注入。新增测试 18 例。
- **0.2.2-rc.5 真机适配（同日晚些，发布前实证）**：本机桌面客户端实为
  **dsh 0.2.2-rc.5**（app.asar 内核验：dsh/dsh-llm/desktop-host 均 0.2.2-rc.5、
  schemastery 3.19.0、cordis 4.1.0；nightly 通道 2026-11-18 已更新，重启后才生效）
  ——批G 的 `<0.2.2-0` 闸门把自家挂载静默跳过（不崩但功能全无）。修法：
  ① engines.dsh / peer dsh-llm 改双分支显式预发布区间
  `>=0.2.1-rc.3 <0.2.2-0 || >=0.2.2-rc.0 <0.2.3-0`（node-semver 预发布元组规则：
  单支 `<0.3.0` 不含 0.2.2-rc.x，0.2.2 元组须有自己的带预发布比较器）；
  ② peer schemastery `~3.18.5` → `^3.18.5`（宿主 3.19.0）；③ devDeps 对齐宿主
  真版（dsh-llm 0.2.2-rc.5 / schemastery 3.19.0 / cordis 4.1.0 新钉）全量重验；
  ④ mixError 回退支按 0.2.1 构造器签名局部定型（0.2.2 类型收窄后直传自定义码
  编译不过；运行时该支只在 0.2.1 宿主走）。对照 dev-kb v0.2.2-alpha.2→rc.5 全部
  升级指南逐条核对本插件暴露面（loader 条目校验/包出口清理/设置分区/系统章节/
  客户端元数据/LlmError 内置码），无其余未适配破坏点。version-contract AG-33
  同步锁双分支区间 + peer 一致性。
- **回归**：build、selfcheck 15/15、shellcheck 21/21、mix-shell-check 25/25、
  smoke 29/29、全量单测 **790/790（67 文件）**——全部在 devDeps 对齐宿主真版
  （dsh-llm 0.2.2-rc.5 / schemastery 3.19.0 / cordis 4.1.0）下重验通过。DESIGN
  附录 D 两条偏离记录更新为已落地形态；README 中英/AGENTS 测试数与兼容区间刷新。
- **待真机目检（重启 desktop 后）**：设置页 AgentOS 表单投影、面板样式无重复节点、
  storage 缺席回退路径（desktop 现状）。
- **收尾体检补记（2026-11-28，现代化收尾批，随本版并入）**：
  ① 真缺陷——taskmgr「终止子代理」向宿主 `agent.cancel()` 传字符串 cause
  `'agentos-taskmgr:kill-subagent'`；dsh 0.2.2-rc.5 的 `AgentCancelCause` 是封闭
  对象联合 `{kind:'user'|'parent'|'hook'|'disposed'}`，字符串 cause 落
  dsh-agent-loop `abortedCancelCause()` 的 `assertNever` 抛 `unreachable variant`
  （rc.5 dsh-session / dsh-agent 类型实证）。改传 `{ kind: 'user' }`（面板 kill =
  用户发起），deps 类型面同步收窄为封闭联合，测试锁定 cause 形状。② package.json
  删 `@deepseek-ai/cordis` peer+dev（体检：全仓零 import；兼容闸门也不参与 cordis
  peer）。③ taskmgr/types.ts 数据源注释去掉 rc.5 注册表不存在的 `roots()`。
  ④ 文档过时事实清理：DESIGN 批 B / e-series-device-checklist 不再引用已删除的
  `工作区根目录\scripts\check-profile.mjs`；DESIGN §13.1 布局图的 package.json peer
  描述对齐现状；AGENTS devDeps 说明补全。
  ⑤ 公开前卫生：`.gitignore` 覆盖真实 standalone 配置、上游覆盖表、审计日志与
  `.env`；README / SECURITY / host-differences 统一凭据启动期解析口径，移除作者
  本机路径、本地上游账号与未发布状态描述；DESIGN 保持语义条款不变。

## 0.21.2（审计对齐批 2026-11-23：dev-kb 知识库全方位校对后的修复批；未单独发布，随 0.22.0 纳入发布列车）

> 依据：`工作区根目录\docs\agentos全方位校对报告-2026-11-23.md`（基准 = dev-kb 同步至
> 官方上游 master 4b399c3 的规范面）。git worktree 三批并行修复 + 主代理合并验证。
> 0.2.2 适配（路由 auth 显式声明 / LlmError.fromFailure / 客户端 bundle 元数据）
> 不在本批——engines 上界收紧后由兼容闸门挡住，适配批另行排期。

- **P2-3 壳审计落盘路径缺陷（实证修复）**：壳调用点把完整文件路径当 logDir 传给
  AuditLog（构造器视首参为目录再拼 scheduler.ndjson）⇒ 实落
  `<logDir>/agentos-shell.ndjson/scheduler.ndjson` 目录套文件。修法：AuditLogOptions
  新增可选 `fileName`（缺省 'scheduler.ndjson'，网关调用点行为不变），壳层传
  `fileName: 'agentos-shell.ndjson'` 落平铺独立文件，与随包 cordis.patch.yml 产物
  清单一致。新增回归 5 用例（平铺非嵌套 / 缺省不变 / 双通道不交叉 / 纯内存口径 /
  fileName 通道轮转）。旧嵌套目录里的历史数据未动，待宿主重启后自行迁移。
- **P1-4 兼容区间收紧 + 依赖声明归位**：`engines.dsh` 上界 `<0.3.0` → `<0.2.2-0`
  （0.2.2 已知破坏点未适配，诚实声明已验证范围）；`@deepseek-ai/dsh-llm` 从
  dependencies 精确钉迁 **peerDependencies（区间与 engines 一致）+ devDependencies
  （钉 0.2.1-rc.5 供测试）**——官方 publish.md L108 共享实例口径，消除双实例
  instanceof 静默失效隐患（src 仅动态 fail-open import + 编译期类型引用，迁移安全）。
  version-contract 测试同步锁新区间。
- **P3-6 随包面修正**：files 补 `SECURITY.md`（README 链接不再包内死链）、删幻影
  `docs/screenshots`（目录不存在）；homepage 补 `#readme` 后缀。
- **P1-2 密钥口径统一（文档）**：README 中英 + AGENTS.md 第 6 步「credentials ref
  或环境变量名」统一为**仅环境变量名**（启动期一次性 process.env 解析，凭据库 ref
  解析不到，轮换须重启）——与实现和 cordis.patch.yml AG-14 注释一致。
- **P1-3 / P2-6 数字口径统一（文档）**：测试数 README 中英 + 徽章 741 → **736**
  （61 文件，本批新增 5 用例后实测）；AGENTS.md 67/916 旧数 → 61/736；Node 徽章
  与 DESIGN 环境行 ≥18 → ≥21（与 engines.node 一致）。
- **P3-1~5 / P3-7 文档残留清理**：AGENTS 简介去已删「预算」；设计说明批次映射补
  v0.20.3~v0.21.0、tsc 产物口径改 dist/、删 mem-tools.ts 死映射；DESIGN §27 E12/E15
  就地标注作废、「675 测试」注历史数；docs/host-differences bigmodel.cn 行改中性化
  口径；README/AGENTS 宿主要求写明 0.2.1-rc.3 ≤ dsh < 0.2.2 + 0.2.0 需 allow-version
  豁免。（本地件 docs/INTEGRATION.md shadow 契约行同步标注作废，不入库。）
- **设计偏离记录（P2-4/P2-5）**：DESIGN.md 新增附录 D——手写 normalizeConfig 而非
  Standard Schema Config/SettingsForms、结构化状态自写 JSON/ndjson 而非 storageDomain，
  记为有意偏离及理由，迁移待评估。未动冻结语义条款。
- **回归**：build、selfcheck 15/15、shellcheck 21/21、mix-shell-check 25/25、
  smoke 29/29、全量单测 **736/736（61 文件）**。
- **生态互引同步（工作区侧，随本批）**：release-audit PUBLISHED_PLUGINS 补登
  agentos；7 家已发布插件 README 中英互引段补 agentos、choice-refresh 按规范统一
  移除；工作区手册过时条目更新；desktop profile 删废键 gateway.mode。

## 0.21.1（npm republish 2026-11-11，补记于 2026-11-23 审计批）

> 与 0.21.0 同 gitHead（9d37dd9）的版本号字符串级 republish（包差 393 字节，
> 无代码变更）。当时仓库未回写版本记录与 tag，本批补齐：tag v0.21.1 打在 9d37dd9。

## 0.21.0（精简批 2026-11-08 + 审查修复批 2026-11-09：移除 mem 内存池 / shadow 工具链 / capacity-probe / sentinel / budget 五个外围子系统）

> npm 首发：2026-11-11（首发过程遭遇 bypass-token 暂存占位波折，见仓库 docs 发布记录）。

> npm 首发前的裁剪批：砍掉零真机使用或已完成使命的外围子系统共 ~3.6k 行源码 +
> ~210 例测试，收窄工具面（模型工具表 11→2 件）与维护面。**wire 契约变更**：
> `TaskRow.mem` 字段移除（宿主/客户端同仓同版，首发前破坏窗口）。

### 审查修复批（2026-11-09，六路子智能体审查后两批落地）

- **批 1 六个 P1 功能修复**：① Gate1 码集门对传输层失败统一按合成 502 判定（已收 2xx
  头后断流恢复透明重试，修复前热路径首错即抛 GATE1_EXHAUSTED）；② console-tools
  toResult 按真实抛出物分类（池忙/查无 job 此前误报 ok:true）；③ 网关新增
  `rebuildUpstreamKeys(alias)`——面板 upstream-set 热改 apiKey/apiKeyEnv 即重建
  KeyPool（此前按启动期快照取 key：残空头/旧 key 发新 baseUrl）；④ per-upstream
  retry 覆盖域机检上移 normalizeConfig 启动期拒启（此前越界配置逐请求 throw 落
  fail-open 误喂 AIMD）；⑤ cache_migrate 补 GatewayEvents 生产者（迁移遥测链此前
  整条死路）；⑥ admission timeout/backpressure 载荷新增 sessionKey（会话盐头原文）
  ——壳层红灯桥按 `sess:<sid>` 构造面板行键（旧判据 startsWith('sess:') 永假，
  §29.4-18 阻塞态整链死代码修复）。
- **批 2 死代码/冗余大扫除 + 文档对齐**：幽灵 sentinel 测试拆除（照测已删模块）+
  dist 陈旧产物清理；27 处测试夹具与随包 cordis.patch.yml 的 `gateway.mode` 死键
  清零；死导出（cwdOf/clampInt/两 HEADER 常量）删除；~22 处僵尸注释清理（含纪律段
  注入文案去「enforce 期」）；CHANGELOG 三代拼接去重（0.21.0 条目 3→1）；isObj
  三胞胎下沉 `util/obj.ts`；tokenbucket 兜底函数收编 util/num；README/SECURITY
  对齐现实（错误契约 11→10 码、删「容量探测」出网行、补 git clone 安装命令、
  测试计数刷新）。
- **回归**：全量 **731/731**（60 文件；含批 1 新增 15 个回归用例：task-actions
  面板动作链 7 / cache_migrate e2e / session-key 3 / 2xx 断流×2 / toResult 真实
  形状 / retry 启动拒启）、build、selfcheck 15 项、smoke 29/29、shellcheck 21 项、
  release-audit 放行。审查报告：`reports/架构与合规审查-2026-11-09.md`（gitignore）。

### 移除清单（四笔独立提交 2e6336f…08e0d6c）

- **mem 内存池（§9，2e6336f）**：`src/mem/`（pool 1167 行 + types 124）+ mem-tools
  153 行全删；壳层池注册表/sessionId→cwd 学习表/console jobsDirOf seam/memGcSession
  归档钩子/taskmgr memStat 源全部拆线；`TaskRow.mem` wire 字段移除（面板内存条同删）；
  纪律段「内存易失」条目与 steer 文案 mem_persist 提示去除；console job 日志恒落
  fallback（logDir/console-jobs，原有降级路径转正）。modules 7→6、BUS_CHANNELS 8→7。
- **shadow 遥测+报告 + capacity-probe + gateway.mode 键（e6338f2）**：A2/E15 影子期
  调参工具链（shadow-telemetry 302 + shadow-report 651）与启动容量探测（232）全删，
  连带 standalone 脚本 shadow-judge/capture 与 docs/shadow-seq-notes.md；**内核
  shadow 纯代理档一并移除**（LlmScheduler/Unit/AimdController 的 sem=∞/aimd 旁路/
  park 豁免分支）——enforce 语义成为唯一路径；`gateway.mode` 与 `capacityProbe`
  配置键删除（旧配置值经 gateway 块白名单重建静默丢弃，selfcheck 锁定）；纪律段
  注入门控改为纯模块开关。796/796。
- **sentinel 哨兵（2d423f4）**：60s 巡检（291 行）+ loop-lag 工厂 + instance-probe
  真机项全删——告警无通知通道、桌面单机场景无消费者。modules 6→5、BUS_CHANNELS 7→6。
- **budget 预算闸门（08e0d6c）**：BudgetManager（422）+ budget-gates（234）+ 影子
  闸门/准入闸门/admin 热切/记账桥全删；**准入闸门 seam 随之移除**（StartedGateway.
  setAdmissionGate / registerAdminApplier / 503 BUDGET_BLOCKED 契约帧 + 错误码）；
  task-actions admin-set 预算两键分支删除。modules 5→4（gateway/taskmgr/console/
  discipline）、BUS_CHANNELS 6→5、`budget` npm keyword 摘除。

### 保持不变

- 调度内核（信号量/三队列 DRR/AIMD/熔断/令牌桶/重试/dedup）、混合通道、任务管理器
  面板、console 异步托管 + steer 回投、AGENTS 纪律段（三主题）、cache-telemetry /
  identity-ledger 观测面、七模块开关板→四模块。

## 0.20.8（全量审计 2026-11-08 修复批：P2×4 调度可用性/契约 + P3 修 12 项 + 收口）

> 2026-11-08。审计报告 `reports/全量审计-2026-11-08-v0.20.7.md`（入库 af9917d）
> 的修复批：P2 四项全修 + P3 修 12 项跳 4 项（#7/#18/#15/发布前置，理由见报告
> 「六、修复回写」）+ 版本收口。终验：908/908（P2 批后）→ 916/916 全绿、build/
> selfcheck 15 项、smoke 29/29、shellcheck 21 项。

### P2（调度可用性硬伤 + 两契约，四笔独立提交）

- **P2-C 令牌桶校准窗宽钳上限（1f98082）**：calibrateWindow 两形态（Retry-After
  头源 / 观察间隔估计源）统一钳 [·, 600000]（对齐 aimd `OBSERVED_INTERVAL_MAX_MS`，
  两处互指注释、桶内零依赖就地常量）——此前 429 + `Retry-After: 86400`（每日配额
  型）把补币纪元钉到次日，setRate/tick 均不重置纪元、admin 热调救不回，该 upstream
  全部请求排队到 deadline 被杀且无进程内恢复路径。回归 3 例（钳位恢复/两形态一致/
  短窗不缩）。
- **P2-D 多 key 冷却恢复唤醒（379d9fb）**：onTick 每 unit 采样 effectiveSemLimit
  存快照，较上拍升高即 pump（幂等）——多 key 全冷却 semCap=0 时 pump 不进循环，
  KeyPool 复活惰性无事件驱动 pump，恢复后队列存货仍被 QUEUE_TIMEOUT 全灭；与 §19
  park 门兜底唤醒同拍两面互不干扰。回归 2 例（恢复拍齐泵出/持平降低拍不误触发）。
- **P2-B budgetEnforce 非法值响亮忽略（3c7efea）**：parseBudgetEnforce 此前仅认
  true/'true' 其余静默 false（`"on"`/1 配了开关真拦不了一点且零告警），违反自家
  DESIGN §14.1 响亮忽略契约——现非法值恰一行 stderr 后仍按 false；false/'false'/
  显式 null = 合法显式关、键缺失静默。回归 1 例（6 非法值告警 + 7 合法输入零告警）。
- **P2-A 工具取消契约（15e3957）**：ToolExecFace 增 `signal?: AbortSignal` 并经
  console_run 桥进 ConsoleHost.run——回合中止时 sync 在途命令两段杀收 killed，工具
  Promise 即刻落定（此前被拖到命令自然完成/超时）。rc.5 实装核对：dsh-tools
  `ToolExecutionInput.signal`「Required caller-owned cancellation」，恒存在，与 KB
  文档一致。三落点：提交时已 aborted=不执行直接 killed（不 spawn 不占池）；排队中
  中止=出队收 killed；在途中止=两段杀（终态语义同超时击杀）。回归 5 例（host 3 +
  工具桥 2）。

### P3（修 12 项，按域分组提交）

- **#8 taskmgr GET/SSE 无 token 读面 Host 回环硬锚**：token===null 时非 loopback
  Host 一律 401（GET 快照 + SSE 持流双路由）——堵 DNS rebinding 跨源读任务快照
  （简单请求无 CORS 预检无 Origin 可锚）；带 token 的鉴权路径不受影响。回归：
  rebinding 401/回环放行/带 token 正交三段。
- **#9 client.js SSE 重建竞态**：rebuild() 先清 reopenTimer 再开新连接——token
  自举落在退避窗内时挂起定时器到点会漏出第二条 EventSource（双连接双帧、close 只
  关最新一条）。回归：mock 时钟下退避窗内自举→无双连接→重建后退避照常自续。
- **#16 work-steal/escalate 混合大小写别名静默 no-op**：pool 侧成员 id 恒小写归一，
  两路对 cfg.upstreams 裸查 miss → 特性失效；提成 `upstreamKeyOfMember` 回映射
  （先精确后小写、大小写保持）三路统一（池路由/work-steal/escalate），审计 from/to
  记实键。回归：mixedCase 拓扑两条端到端（改派真实生效 + 升级 key/baseUrl 不错位）。
- **#17 watchdog 迭代中 splice**：watchdog 扫描改快照副本迭代——同身份子队列 ≥2
  件同拍到期双件齐结（此前第二件索引前移被跳过、延后一拍 250ms）。回归 2 例
  （双件齐结/重复拍幂等）。
- **#5 壳层审计卸载卫生**：dispose 体 bus.dispose() 前补 `shellAudit.dispose()`
  （循环冲到缓冲清空）——卸载瞬间缓冲尾行（BUDGET_WARN/MODULE_TOGGLE 等）不再丢，
  与网关侧 audit 的 disposeAll 对称。
- **#10 status 路由 method 闸**：GET/HEAD 放行、其余 405（鉴权后、Bearer 核验前；
  denied-401 仍先行）——与动作口/admin 口「鉴权后 405」防线对称。桩请求测试面
  随之带真实 method。
- **#19 isDumpShaped 形状防呆**：`timestamps: null` / `profile: {}` / 深层缺件
  （typeof null === 'object' 过掉首道 null 闸后直接下钻会 TypeError 经 filter
  逃逸）一律安全判 false（宁缺不错）。回归 1 例（6 种畸形形态 + 好拍不毒化）。
- **#6 status subsystems.mounts 披露面**：mountOnService 一次性挂载取舍的实况——
  tools/webServer（两路由注册面取与）/systemPrompt 三急挂面挂载态进 status 载荷，
  服务重建后「功能消失」可从 status 直接判读。
- **#12 lock 版本漂移**：gen-version.mjs 顺手同步 package-lock.json 顶版本
  （build 必经路径、幂等、lock 缺席/损坏不阻断），`npm install --package-lock-only`
  实测 reconcile 与手改结果逐字节一致。
- **#13 @types/node ^22**：engines node>=21 的类型面覆盖（devDeps；build 零错）。
- **#14 cordis.patch.yml usageInjection 随包值 'off'**：收敛「中性缺省」声明与
  实值的自相矛盾（此前 auto 等于替所有用户上游开启 include_usage 注入）；auto 留
  给 profile 层覆盖条目。
- **漂移批（#1/#2/#3/#4/#11）**：aimd.ts:89 头解析注释、gateway core/index 头注
  旧 gateway.js、tests 十处头注旧路径（upstream-admin/p8×4/p5×2/stats×2/e-gates）、
  docs 四件（INTEGRATION 分工表/budget-limits-notes/telemetry-notes×2/rt3-notes
  落点表）+ DESIGN.md 三处（§14 表头注/B7 载体/发版纪律）——一律「当时实录 + 括注
  现行」口径；gateway/config.ts 响亮忽略头注措辞对齐实况（§14.1 清单内 9+预算组逐键
  告警、其余键宽解析静默回缺省系有意收窄）。
- **明确不修（备案）**：#7（MixAdapter.resolveModel signal 参数——纯内存查表无可
  取消窗口）、#18（DeliveryLedger 驱逐后迟到计 unattributed——方向保守）、#15
  （engines.dsh 0.2.2-rc.x 覆盖——桌面升 0.2.2 时抬下界，已固化 version-contract
  测试）、发布前置（repository.url/homepage/README npm 链接——阻塞于无 git 远程）。

### 收口

- package.json/VERSION → 0.20.8（gen-version 同步 package-lock 顶版本）；README
  对齐（usageInjection 随包值/budgetEnforce 解析口径/status 路由新面）；审计报告
  追加「六、修复回写」逐项 fixed(hash)/skipped(理由)。
- 测试面修复记录：taskmgr-route 新用例原写法 await SSE 流 `end`（持流永不 end →
  整测挂死）改响应头即收 + destroy 断流；P3-10 上线后四处直调 status handler 的
  桩请求补 method；scheduler/watchdog 计数断言改走 admission 事件
  （statsSnapshot 不透出 admissionTimeout）；client mock timers enable 只认
  'setTimeout'（clearTimeout 连带 mock）且退避时长按指数翻倍实况取 2000ms。

## 0.20.7（结构优化批：目录域化重排 + util 共享层 + 死代码清除——零功能变更）

> 2026-11-08。纯重构批：删冗余、共享化重复实现、拆巨型文件、目录按域重排。
> **行为零变化承诺**：897/897 全绿对照 0.20.6 基线逐一持平，selfcheck 15/15，
  build/smoke/shellcheck 通过；HTTP/工具/SSE/配置契约、数据兼容分支
  （deadlineMs 双键、pool-persist 旧格式）全部原样。八笔可回退提交
  （d4441e4…a0ad234 + 本笔）。

- **目录域化重排（d4441e4）**：src/ 顶层 24 文件收敛为 4（index/types/errors/
  version.gen），按域归位——kernel/（scheduler/aimd/circuit/tokenbucket/retry/
  proxy）、upstream/（pool/pool-persist/keys/routes/upstream-policy/upstream-admin）、
  governance/（budget/reconcile/stats/sentinel/discipline/modules/events）；
  gateway.ts 并入 gateway/core.ts。tests 48 个 dist 导入路径与 scripts 8 处引用
  同步改写；package.json main/bin/exports 不变。
- **死代码清除（1c93794，净 -70 行）**：kernel/retry 遗留简版 classify429/
  Domain429（真身 aimd.ts）/is429/gate2TerminalSseFrame；errors.normalizeError/
  asErrorFrame；stats.auditFilePath；index.ts 死三目（mode 两分支同式）；
  discipline/mix-store 自用导出降私有。
- **util/ 共享层（a971a92）**：num/err/timer/http/atomic-fs 五件——errText 收编
  42 处内联、eqConstantTime 双实现合一（AG-12）、budget/ledger 同构原子写合一
  （FsIo+nodeFsIo+atomicWriteSync）、sleep/sleepUnref 单源、proxy 退避公式与
  parseRetryAfter 回归 retry.js 导出版、PRIORITIES 单源 scheduler。
  **不收编清单（语义/纪律差异备案）**：aimd「零 import」自含纪律、modules
  「仅 node: 内置」、normalizeConfig 逐键定制守卫、readRawBody/readBody 异构
  契约、upstream/pool 异步原子写、shadow-report 三方法子集 Io。
- **gateway/config.ts 拆分（aa63a5d）**：330 行 normalizeConfig + defaultConfig +
  响亮忽略通道独立成件（可独立加载）；core.ts 1990→1648 行，再导出保
  dist/gateway/core.js API 面。
- **shell/ 拆分（f786855）**：budget-gates（§29.4-2 预算闸门全套）与
  task-actions（11 动作派发链，闭包→显式 deps 注入）自 index.ts 拆出；
  index.ts 2033→1662 行。mix 通道块与 status 路由评估后保留原地（生命周期
  竞速密集 / 聚合视图 deps 面过宽，抽离风险大于收益）。
- **client.js（a0ad234）**：全量引用扫描仅 fmtBytes 零消费，删之；bundle 本就
  干净，不硬造整理。
- **测试助手（评估后不整合）**：三处 waitFor 与两处 startMock 为逐文件刻意
  调校（迭代制/期限制/setImmediate 步进、可编程响应/固定形态），合并会改变
  安全网时序语义——保持原样备案。
- 已知既有（非本批引入）：tests/e-gates/kit.test.mjs 在 --test-concurrency=4
  下偶现 node:test IPC 反序列化 flake（0.20.6 基线首跑即有，单跑恒过）。

## 0.20.6（全量审计第二波：余项批 P2×14 + P3 面批 + 内核批收尾）

> 2026-11-08。全量审计（reports/全量审计-2026-11-07.md）第二波收口：余项批
> P2×14（AG-11/15/19/20/21/22/23/24/25/27/28/29/30/31）+ P3 面批（壳层观测/
> 客户端/工程/文档 21 条，含内核批移交项）+ 内核批四连（AG-13/14/26 + P3 内核项，
> commit 6440a44/59c8c92/4810c60/6ce5ac6）。测试 896/0 全绿（第二波基线 888 +
> 新增回归 8）、build/selfcheck（15 项）通过。按主题归组：

- **console 托管（AG-19/20/21/22/27 + P3）**：handshake `!wrote` 路径 TDZ
  ReferenceError（done 闭包引后声明的 guard——壳秒亡形态 sync job 永挂 + 池位
  泄漏）→ guard 提前声明；`void this.execJob` 无兜底 catch → 落 failed 终态
  （不再 unhandledRejection）；子进程 stdin 补 error 监听（EPIPE 异步冒出 =
  uncaughtException 窗口免疫）；F12 归档互锁上报对齐 workspace 契约
  `{id, label}`（此前 `{jobId, elapsedMs}` 渲染不出条目）；consoleJobIndex
  幽灵条目三路收口（status throw 先除名 + 1s tick 对账扫——归档降级/无人轮询
  的 plain async 不再虚高「在途」列）；job 输出双通道有界化（尾部环形缓冲
  ≤500 行 + tailLines 钳上界 + 攒批冲刷——全量驻内存与逐行同步写收口，
  logBytes/status 增量语义逐位保留）；mem_alloc bytes 非法值结构化报错
  （MEM_BAD_ARG，不再静默归 0）。
- **taskmgr/归因（AG-23/28 + P3-17 定位）**：publisher seq 发帧时现取（await
  聚合窗口内 snapshot() 消耗号码不再造成 seq 重复/回退——SSE 按 (ts,seq) 去重
  丢帧收口）+ refresh 重入护栏（慢 source 首秒不叠并发风暴）；TokenAttributor
  #cumulative 回收（5min 闲置 + 不在运行集——头注「有界纪律」补齐）。P3-17
  unattributed 跨 boot 重复计数定位在 reconcile.ts（禁区文件）——已诊断未修，
  见报告。
- **mem（AG-24/25 + P3-18）**：persist 池内判定 Windows 大小写不敏感比较 +
  拒 \\?\\ 扩展路径（大小写变体直写 pool.json 毁台账的旁路封死）；
  reclaimOrphans 启动接线（池首建即清扫崩溃残留；alive 集 = 当前 agents 活会话
  探测，探测失败宁漏勿删）；memStat 行级分母改所属池自身 limit（Σ 各池 limit
  稀释多池行级占用率）。
- **mix 通道（AG-29/30/31 + P3-15/16/19/26/27）**：注册态绑定 llm 实例身份
  （服务重建后重挂，replace 静默吃 REGISTRATION_DISPOSED 不再翻假 registered）+
  探测/inject 同 tick 双入口护栏（输家 note 残留收口）；注册 effect 挂 llm 服务
  ctx 不随插件卸载（dsh-llm registerAdapter = this.ctx.effect 实证）→ 清理面
  显式 release handle（旧闭包跨重载接单 + DUPLICATE_ADAPTER 恒吞收口）；清退
  交叉核对 listConfigurableProviders（瞬时缺席 ≠ 目录删除，用户决策字段
  concurrency/autoModel 保住；旧宿主形态 + 空表保守跳过）；boundCount 过滤
  TTL 过期绑定；dropProvider 等位 flush 翻契约码 MIX_NO_UPSTREAM（此前普通
  Error 归一 UNKNOWN）；统计补 cacheRead/cacheWrite 计账（计费输入三字段口径）
  + aborted 独立桶（不再静默计入 ok）；mix-upstream-set 的 autoModel 补「须在
  models 内」校验 + 执行期回退首模型改响亮 stderr（不再静默）；
  MixUpstreamPatch 类型补 autoModel（与白名单漂移收口）。
- **鉴权链补口（AG-11/15 + P3-29）**：taskmgr 动作口 token-pending 闸——生成态
  回灌前（及 degraded / client 模式永不回灌形态）动作口 503（GET/SSE 读面照常
  与 status readonly 档同口径；C-1 面板自举不受影响——自举后动作口带 Bearer）；
  配置态 adminToken 部署的面板第三条 token 来源（设置页手动粘贴 + localStorage
  持久 + 采纳即重连 + 401 指引文案；AG-15 实证：配置态不经 status 披露 = 面板
  两条既有来源全接不到 → SSE 401 死循环无指引）；status readonly 档拓扑脱敏
  （upstreamDetails/providers/mix 明细仅 full 档披露，AG-4 残余风险①收口）。
- **客户端（P3-22/23/24/25）**：applyDelta 红灯清除按条目结构匹配（复合键首管
  切分在 key 含 "|" 时静默落空——审计条目实况定位在 lib/client.js）；动作回执
  链卸载守卫 + UpstreamCard 草稿随外部刷新回填；SSE 断线/401 自管指数退避
  （1s→30s 封顶，替代原生固定 ~3s 重连的匀速打点）；降级占位文案拆分（环境
  不支持 ≠ 网关未启用）。
- **壳层观测（P3-21/19 等）**：sessionCwd/titleCache/gone 三容器有界化
  （LRU/FIFO/TTL 收缩）；mem_alloc 结构化报错（见 console 组）。
- **内核批四连（609 行归 6440a44/59c8c92/4810c60/6ce5ac6，此处归档）**：
  AG-13 0600 Windows 失效口径诚实化（+icacls ACL 收敛）；AG-14 apiKeyEnv 实况
  边界（启动期一次性 process.env 解析，不走 ctx.credentials——注释与
  cordis.patch.yml 同步诚实化）；AG-26 break 事实接线（gateway 补账实例
  persistKinds=['break']，DESIGN.md §29.4-4 口径同步修正）+ 台账有界化/轮转；
  P3 内核项：审计 dropped 按行计数/哨兵睡眠唤醒恢复/identityLedger 驱逐纪律/
  Unit 时钟贯通/selfcheck 口径等。
- **P3-17（全量审计最后一条，本波追补）**：DeliveryLedger 无主事实的
  unattributed 计数改**只在活记账路径**（deliver/break API）发生——
  loadExisting 重放路径跳过（同一无主事实事发 boot 已计过一次，每次 boot
  重放累加 = 跨 boot 重复计数；persistKinds 补账实例只有 break 事实时无主率
  100%，膨胀随重启次数线性）。事实流水照重放（视图/落盘/join 面不变），
  单 boot 内活路径计数语义不变。
- **工程与文档（P3-28/30/31/32/33/34）**：?token= 查询参数折衷理由备案（SSE
  无头通道行业标准 + 回环单机 + 每启动轮换缓解）；engines.node 升 >=21
  （node --test glob 需 Node≥21，与 >=18 口径矛盾收口；桌面捆绑 Node 满足）；
  注释漂移批（cordis.patch.yml parseConfig→normalizeConfig、console Ctrl+C
  等价措辞诚实化、jobs/<id>.log 轮转措辞、P3-32 凭据口径同步）；DESIGN.md
  §29.4-4 break 接线史实修正；**dev-kb 反向修复**（sidebar-right guide 契约
  单对象→数组，中英两版，dev-kb 仓 commit 83d63a5——上游 refresh-kb 同步可能
  覆盖）。
- **决策备案（AG-6 后续 + dsh-llm 不迁 peer）**：桌面实况三方核验——宿主捆绑
  dsh-llm 0.2.2-rc.1（app.asar 解包，LlmRuntime.listModels 完整实现）、desktop
  profile 挂载副本 0.2.1-rc.5（含 listModels）、插件 dev 依赖 0.2.1-rc.5。AG-6
  修复在桌面为**全功能路径**（host 服务方法在场），无降级。不迁 peer+dev：peer
  运行时解析落宿主实例（0.2.2-rc.1），插件 dist 按 rc.5 类型编译/测试——基类
  身份与行为随宿主升级漂移无锁步保障；现有 exact-pin 副本仅承担
  LlmAdapter/LlmError 类来源（按 code 比较，类身份分裂实害有限），服务面 API
  （ctx.get('llm')）恒由宿主提供与本依赖无关。

## 0.20.5（全量审计修复批：调度内核 P0×2 + P1×5 + 宿主壳层/鉴权/生命周期/工程 P1×7 + P2×3）

> 2026-11-08。全量代码审计（`reports/全量审计-2026-11-07.md`）两批修复收口：
> 调度内核批（AG-1/2/3/7/16/17/18）+ 本批宿主壳层/鉴权/生命周期/工程批
> （AG-4/5/6/8/9/10/12/32/33）。新增回归测试 19 用例；`npm run test:node` 全绿
> 875/0（基线 856 + 新增 19）、build/selfcheck（15 项）通过。逐条位置与证据见
> 审计报告，此处按主题归组。

- **调度内核（AG-1/2/3/7/16/17/18，拥堵时触发的 P0 双修 + P1/P2 批）**：
  - AG-1 scheduler aging 提级先改 `prio` 再 `removeItem` → 同一 QItem 双入队 →
    幻影派发泄漏信号量坑位（batch 拥堵即可触发，每老化一件漏一坑直至新请求永久
    无法派发）→ 一行顺序调换（先 removeItem 再改 prio 再 pushItem）+ 回归单测。
  - AG-2 half-open 探针遇 `rate-limited` 出口永不结算 → 熔断永久卡半开、该
    upstream 调度全瘫至重启（不可自愈）→ half-open 态收到 429/4xx 结算探针
    （非健康信号不重开、放回半开重探）+ 回归单测。
  - AG-3 escalate 三重错位：drop 在 `tryEscalate` 改写 `effectiveAlias` 之后执行
    （记账释放到新 alias、坑位实际持在旧）+ `effectiveUpstream` 从不更新（下一轮
    把 big 的 API key 发给 little）→ tryEscalate 内同步 `effectiveUpstream`、
    drop 提到 escalate 之前 + 回归单测（当前 pools=null 属潜伏）。
  - AG-7 watchdog 竞速后后台 `forwardWithRetry` 仍向上游发起新请求（计费泄漏、
    无 slot 无记账）→ `r.killed === true` 直接终止重试。
  - AG-16 drain 的 `server.close()` 无上限（SSE 可拖满 watchdogMs）→ 补
    `closeAllConnections()` 强制收口。
  - AG-17 rawPassthrough 中途上游错误 `writeHead` 在 headersSent 后抛
    ERR_HTTP_HEADERS_SENT 被吞 → 客户端悬挂 → catch 里补 `res.end()` 兜底。
  - AG-18 池绑定表 `bindings` Map 无 TTL 无上界（长驻 + 一次性会话无界增长并
    同步落盘膨胀）→ 上界收口。
- **鉴权链（AG-4/5/12，越权链收口）**：
  - AG-4 `/agentos/status` 无鉴权回吐生成态 admin token（不在 dsh 认证墙内的
    路由裸 GET 即得 token → 直达 taskmgr 动作口）→ 改三档读面闸
    `statusAccessView`：有效 agentos Bearer（恒时比对）或宿主浏览器会话
    （`ctx.connection.requestRejection`——Host/Origin 围栏 + dsh-auth cookie，
    面板同源 fetch 自动带 cookie，**C-1 自举通道不死**）= full 全量；
    connection 在场且拒绝 = 401；connection 缺席/抛错（假宿主/headless）=
    readonly 剥 token + Host 回环硬锚（`hostIsLoopback`，防 DNS rebinding）。
    残余风险：readonly 档载荷仍披露拓扑（P3 既有口径）；宿主 cookie 被本机他
    进程窃取的场景与认证墙同级。
  - AG-5 alias 原型链防护三路收口：`upstream-set` 动作与覆盖文件 load/merge 一律
    过 `isSafeUpstreamAlias`（UPSTREAM_ID_RE 拒 `__proto__` 形状 + 显式拒
    `constructor`/`prototype` 继承键）+ `Object.hasOwn`；网关数据面 URL alias 裸查
    加 own-property 限定——`/__proto__/…`、`/constructor/…` 回落 404，进程级
    原型污染与「覆盖文件持久化污染 + 无鉴权转发路由」两链全堵死。
  - AG-12 Bearer 比较恒时化（网关 admin 口 + taskmgr 三路由）：sha256 定长摘要 +
    `timingSafeEqual`（长度不等不 throw、不泄漏原长度）。
- **mix 主链路（AG-6）**：导入源改 `llm.listModels(provider)`——`listProviders()`
  实况只有 `{id,name}`（旧假设条目自带 models/getModels 在任何 dsh-llm 版本都不
  成立 ⇒ 导入上游 models 恒空 ⇒ auto 恒 MIX_NO_MODEL，主链路静默断裂）。模型
  目录逐 provider 现读填充；导入回执对「models 均空」带响亮 warning（不再静默
  ok）；status 面板 `sources.models` 同步走异步目录现读（此前恒 0 = 唯一征兆）。
  测试假件改按实况形状 mock。
- **dispose 生命周期（AG-8/9/10）**：taskmgr 1s tick 提升作用域 + dispose 体
  `clearInterval` + `taskRoutes.dispose()`（此前 HMR/重挂载一次漏一条常驻聚合
  循环，SSE ping 链与 publisher 订阅悬空）；apply 作用域 `disposed` 闸——清理体
  首行置位，六个 `started.then` + 两个 `ctx.inject` + mix 注册器共九处晚到回调
  开头短路（此前清理先跑、then 后兑现会挂上已 close 的网关/起永久巡检链）；
  `fetchJson` 补响应流 `error` 监听（mid-response 断连此前向宿主进程抛未捕获
  'error' 事件 = uncaughtException 崩宿主）。
- **工程面（AG-32/33）**：VERSION 单源化——`scripts/gen-version.mjs` 在 build 前
  从 package.json 生成 `src/version.gen.ts`（gitignore、勿手改），常量与
  package.json/VERSION 文件此后不再可能漂移（此前停在 0.20.2 与 0.20.4 脱节，
  status/面板/CLI 横幅全消费）；package.json 补 `engines.dsh: ">=0.2.1-rc.3
  <0.3.0"`（KB publish.md 兼容闸门主环，覆盖当前桌面挂载环境 0.2.1-rc.3）。
- **回归测试**：`tests/auth/`（status 三档读面闸 ×3 + eqConstantTime + alias
  原型键 ×4）、`tests/mix/import-models.test.mjs` ×3（导入填充/全空警告/auto
  落点）+ `import-merge.test.mjs` 按实况形状重构、`tests/lifecycle/`（dispose
  tick 停摆 + 晚到回调短路 ×2 + fetchJson 断连 ×2）、`tests/engineering/`
  （VERSION 单源 + engines.dsh 契约 ×3）。

## 0.20.4（steer 回投消息补 v4 标识：修复会话落盘 corrupt）

> 2026-11-07。修复 console 异步完成后 steer 回投产生的 `user/message` 事件缺
> `data.id`/`role`，被 v4 会话校验判 corrupt、整个会话历史加载失败的活 bug。
> 改动 2 文件 + 测试 1 处；真机验证见文末。

- 🐛 **症状**：console_* 异步任务完成回投后，会话历史加载失败：
  `stored session ... failed validation: session event at seq N lacks an identified
  message`。2026-11-07 单日实锤产生 8 个坏会话（含修复会话自身被回投再写坏 1 个）。
- **根因**：`src/tools/types.ts` `buildSteerMessage` 只构造 `{ content, source }`；
  宿主把 steer 消息原样落盘为 `user/message` 事件，而 v4 校验要求每条
  user/message 带 `data.id`（字符串）+ `role:'user'`（`source.kind`
  `'plugin:dsh-plugin-agentos'` 形状本身合法）。解包 zstd 落盘文件实证坏事件
  恰为 keys `['content','source']`。
- **修法**：`buildSteerMessage` 补 `id: randomUUID()`（`node:crypto`，零依赖惯例
  不破）+ `role: 'user'`——与 dsh-llm createUserMessage 同形；`tests/p5b/
  lifecycle.test.mjs` 断言 id 非空字符串 + role 'user'（回归锁定）。
- **验证**：`npm run build` + `npm run selfcheck`（15 项）+ `node --test
  tests/p5b/lifecycle.test.mjs`（8/8）全绿；历史坏会话已用一次性脚本补
  id/role 修复（原件备份 `工作区根目录\session-repair\backups\`，全盘 280 会话复扫 0 坏点）；
  desktop profile `file:` 陈旧副本（0.20.0）已删并 `pnpm install` 刷新为 0.20.4。

## 0.20.3（门面装修批：README 按头部仓门面公式重构 + agent 入仓文档 + docs 编号导读）

> 2026-11-06。依据《dsh 社区 GitHub 头部项目「门面装修」调研（2026-11-06）》（14 仓深读）
> 对本仓做发布前门面升级，只动文档与素材面，**零代码改动**。验证：npm run selfcheck 全过
> （含 lib 零 @deepseek-ai/* import 机检），src/lib/tests 未触碰。

- **README.md 推倒重写（门面公式全件）**：banner（系列风格 SVG，深蓝渐变 + CPU 核心矩阵
  隐喻）→ 统一色板 badge 行（License/Stars/AI-Assisted 系列 `8A2BE2` + dsh 版本/tests/
  Node 静态三枚，labelColor 161b22）→ 中英双语切换行 + 双语价值主张 blockquote →
  「装完你会看到什么」首屏段（输入区 chip → 面板三 tab / 模型选择器混合分组 / standalone
  入口——dsh-market「入口在哪」问法）→ 功能九模块表 → 实测数据首屏化（843 用例、E2-a
  P95 193ms、GLM 十并发实测 + 诚实口径）→ 安装（git clone / `npm i -g` 双路径 + **给 AI
  的安装说明**可复制 prompt——dsh 生态独有转化段）→ 配置键一览表（含 needsConfig 措辞
  纪律）→ 出网透明表（用途|目标|携带凭据 + 「上表即为全部出网目标」收尾句，逐文件核验
  过：出网仅用户自配 upstream + loopback，无硬编码第三方端点）→ 已知边界诚实条款
  （混合通道未在 0.2.0 验证 / 挂载副本停在 0.20.0 待真机复验 / pi-ai 无会话头等）→
  AI 生成声明。原 README 的宿主差异备忘与已知张力迁至 docs/host-differences.md，
  v0.13/v0.12 两段功能长文由 CHANGELOG 承接（内容无损失）。
- **README.en.md（新增）**：精炼英文版，结构与中文版对齐（What you get / Features /
  Measured numbers / Install + agent prompt / Configuration / Network transparency /
  Known limits / Related plugins / AI-assisted declaration）。
- **AGENTS.md（新增）**：给 coding agent 的仓库说明书——事实来源地图、常用命令、安装与
  挂载操作序列、七条红线（双挂载/密钥/冻结区/BOM/pnpm file:/重启语义/Windows 防坑）、
  发布纪律、已知行为边界。
- **SECURITY.md（新增）**：凭据处理（apiKeyEnv 首选 / 内联明文警示 / 0600 / gitignore
  清单）、出网边界展开、admin 面鉴权口径（loopback+Bearer vs 只读无鉴权）、并发放大器
  风险声明、私密漏洞报告渠道。
- **docs/README.md（新增）**：编号导读——000 DESIGN.md → 001 设计说明 → 002–004 集成与
  规格 → 005–010 实现笔记（按施工批次）→ 011–014 验收与史档；编号即推荐阅读顺序，每篇
  标注「回答什么问题」（文件名保持历史原样未重命名，顺序由索引定义）。
- **docs/host-differences.md（新增）**：宿主差异实测备忘（cordis 4 ctx 代理抛错 /
  dsh.client exports 连带 / Desktop webServer 提供方 / GLM 双端点与单账号纪律 / 多实例
  foreign / pnpm file: 副本 / 已知张力销案留档）——自 README 迁入，内容未改。
- **docs/release-notes-template.md（新增）**：release notes 模板——「现象/原因/修法」
  人话三段式 + 「本次未验证」诚实边界必填段 + tag `v0.x.y` 纪律。
- **docs/banner.svg（新增）**：1200×260 系列（与 dsh-notify 同版式：深蓝渐变 + eyebrow +
  mono 标题），accent 换 `#38BDF8`，图形 = CPU 芯片 3×3 核心矩阵（5 忙 4 闲 = 调度 slot
  隐喻），AI 生成素材（README 已声明）。
- **package.json**：keywords 增补 queue / rate-limit / circuit-breaker / aimd / budget /
  task-manager（topics 三层法：泛词已有 agent/gateway，生态词 dsh/dsh-plugin/
  deepseek-harness 早已在列）。

## 0.20.2（预发布总校验批：四路审查 P0/P1 全修 + 发布面卫生 + 文档术语批 + 测试稳定化）

> 2026-11-06 发布前总校验（五段套件实跑 + 代码/仓库卫生/文本/术语四路独立审查，
> 报告 `reports/预发布总校验-2026-11-06.md`）。功能面五段全绿（841/841）仍拦出
> 一批跨文件接缝缺陷——典型如「自检桩写对了、真消费方写错了」。

- **🔴 P0-1 面板 token 自举键名错位（生成态面板全 401）**：`lib/client.js` 自举读
  `data.taskmgrAuth.token`——宿主从不发该键（实发 `subsystems.taskmgr.token`，
  v0.20.1 C-1 载荷）；C-1 让生成态（默认形态）taskmgr 强制 Bearer 后，自举是唯一
  token 恢复通道，读错键 ⇒ SSE 永远 401 重连循环。两路审查独立发现；doctor/
  mix-shell-check 键名写对所以自检全绿。现改读正确键面（判空防御 + 注释同步）。
- **🔴 P0-2 连带 `audit.maxFileBytes: null` 语义不可达**：normalizeConfig 把 null
  （显式关轮转）归一成键缺席（落 16MiB 内建轮转），违反 types/CHANGELOG DOC-2 契约。
  现在 null 原样穿透 `{ maxFileBytes: null }`（AuditLog 已支持关闭）；缺席/正整数/
  null 三态测试锁定（tests/midbatch/config-keys）。
- **🟠 P1-1 MixScheduler.setLimit 泄漏 busy 名额（并发上限静默失效）**：setLimit 借
  `pump()`（release 语义，无等位者时 busy−1）唤醒——每次面板热改并发/mix-import
  泄一个名额，limit=2 实证跑出 4 在途。现在抬限只按新容量唤醒等位者且 busy 同步
  +1（无 release 对价的名额凭空多出须记账），`busy=在途` 不变量恒成立；回归测试
  两态（重存同值不泄、抬限唤醒记账）。
- **🟠 P1-2 dropProvider 丢弃等位 waiter（排队请求永久挂死）**：slot 连 resolver
  一起 delete——排队中的 acquire promise 永不 settle（adapter 的 aborted 复查永远
  执行不到），mix-import 清退时恰有请求排队即挂死会话 turn。现在删槽前 flush：
  等位者以「上游已移除」拒绝 settle（错误沿 await acquire 抛出，llm.stream 折叠成
  finish error）；markDone 对已清退 provider 跳过（幽灵统计不复活）。回归测试锁定。
- **🟠 P1-3 Origin 同源校验挡不住 DNS rebinding（安全硬化）**：rebinding 下浏览器
  Origin 与 Host 同为攻击域、互证必然相等。`originAllowed` 加回环白名单硬锚（网关
  恒绑回环）：Host/Origin 域名必须 ∈ {127.0.0.1, localhost, ::1} 才进入同源比对；
  rebinding 形态（node:http 直控 Host）与非回环 Host 形态测试锁定。口径注明：回环
  上本地进程属信任边界内（Bearer 防线针对浏览器跨源；token 披露保持——面板自举
  依赖它），经隧道以非回环名访问时动作口被拒（读面不受影响）。
- **🟠 行为修正 mix 显式选择静默换靶**：显式 `<route>/<model>` 未中任何上游（上游
  移除/改名）原静默滑入 auto 换上游执行——用户钉死的模型被无感换靶。现 MIX_NO_MODEL
  响亮报错（「绑定失效回退 auto」只覆盖 auto 路径的会话绑定，不覆盖显式选择）；
  mix 族错误消息统一中文。死变量 `rr`/`explicit` 清除。
- **🟡 卫生批**：mix store 装载强制 `entry.provider` = 文件键（手改文件不一致不再
  静默落默认 limit 槽）；mix/upstream-admin 并发 save 串行化（共享 .tmp 竞态，与
  TEST-1 writeChain 同款）；mix-import 失败不再广播 adapters-updated；mix-upstream-set
  先全键校验后落内存（部分应用脏态）；cordis.patch.yml 发布中性化（logDir/真实
  upstream/并发钉值迁作者 profile 层按 id 覆盖——整体替换语义；占位 upstream
  §14.2 fail-safe 拒启）；scripts/e-gates/preflight.mjs 缺省值去个人路径（os.homedir +
  mock 自备 SKIP 指引）；bin 加 shebang；tsconfig removeComments（dist 零工作区
  路径）；package.json +prepublishOnly 护栏/+CHANGELOG.md/+agentos.config.json 进
  files/+keywords；双锁文件归一（package-lock 刷 0.20.1 基线、pnpm-lock 删除）；
  git 出库三件测试产物（reports/E2a-ts-*.json → .gitignore）；agentos.config.json
  刷新现行键面；VERSION 补换行。
- **🟡 测试稳定化**（总校验回归实锤两枚预存 flake）：scheduler-core absorb429 冷却
  断言加容差带（熔断窗走真实墙钟，开闸到断言间滑 ms 即炸：29999≠30000）；
  pool-persist B2 debounce 落盘改轮询等待（并行负载下定时器迟于固定 sleep →
  ENOENT）；test:node 固定 `--test-concurrency=4`（node v24.18.1 满并发下 runner
  IPC 偶发「Unable to deserialize cloned data」整文件级假失败——kit.test.mjs 单跑
  10/10 绿、并发 4 时 4/4 全绿，负载型 runner 瞬态）。
- **📝 文档与术语批**：DESIGN §13.5 混合通道补写（此前零覆盖）+ §14.1 三键修正
  （audit 键补入；usageInjection/identity.mode 从 gateway{} 块移回顶层——实现读
  raw 顶层键，放错块会被静默忽略）+ §5.12 补 GATEWAY_DISABLED 契约行 + §5.3
  四档+会话盐 + §10.2 回写（SSE 非 WebSocket/暂停受理/结束子会话/状态态名/已结束
  开关已删）+ §13.1 树刷新 + adminToken/logDir 口径随 C-1/0.20.2 实况；README 新增
  「安装与接入」（宿主版本要求 0.2.1-rc.x/bundles 挂载/profile 覆盖语义/standalone）
  + 计数全面刷新（60 文件/843 用例、mix 18 例、mix-shell 23 项）+ 结构表补 mix/
  upstream-admin 行 + DESIGN 链接改仓库指引 + agentos-sim 段标注内部性；设计说明
  补 0.19.0/0.20.0/0.20.1/0.20.2 四批映射 + 三处旧路径改现名；INTEGRATION/设计说明
  DESIGN 指针 v2.3→v2.4；telemetry-notes events.ts 销账注。术语统一：错误契约
  8→11 码、事件总线七→八频道、身份三档→四档+盐、「暂停准入→暂停受理」族
  （budget/errors/注释 ~45 处）、「AgentOS 面板」标签、`[agentos]` 前缀统一、
  client.js 注释层处理器/核心/摄入旧词清零。
- **回归**：selfcheck 15 + smoke 29 + shell-check 21 + node:test **843/843**
  （含本批新增 6 用例）。版本三件套 0.20.2。

## 0.20.1（核验修复批：BUG-1/2/3 + C-1/D2a/D2b + A-D1/A-D2/A-D4 + D1(B)/C-4 + DOC-1/DOC-2 + TEST-1/A-D3/A-D6）

> 2026-11-01 全功能核验（~150 项断言，报告 `agentos-verify-20261101/reports/`）后
> 的集中修复批：缺陷集中在「单位换算、回退形态、鉴权口径、导入覆写」四个缝里。

- **🔴 BUG-1 RPM 令牌桶单位错 1000×（功能失效）**：`scheduler.ts` 构造期 `p2.rpm/60`
  与热切 `setRate(rpm/60)` 把「每秒请求数」喂给了 tokensPerMs 量纲（等效 RPM×1000，
  桶形同虚设——rpm:60 配 14 请求零节流）；`adminConfigSnapshot` 读回 `rate*60` 同错。
  三处统一 `/60/1000` 与 `*60000`（补丁级实证：修复后节流恢复、面板现值正确）。
- **🔴 D1(B)/C-4 mix-import 整表覆写（数据丢失）**：导入以执行宿主的 provider 目录
  快照**整表覆写** baseUrl/models——目录空视图（headless 视角/内建占位）把手填上游
  抹成 `models:[]/baseUrl:null`，autoModel 残留指向空表 → MIX_NO_MODEL 连锁故障。
  合并逻辑抽为纯函数 `mergeMixImport`（mix/store.ts，单测锁定）：**目录有值才刷新、
  空值保留本地现值**；决策字段（enabled/concurrency/autoModel）规格不变、目录消失
  仍清退。
- **🟠 C-1/D2a taskmgr 三路由生成态不鉴权（安全）**：生成态 adminToken 只落
  stderr+文件、不回灌挂载 ⇒ route 层 `token?:` 缺省裸奔（含 CSRF 可达——跨源 POST
  直达 gateway-off/upstream-set）。双层修复：① `StartedGateway.adminToken` 回灌
  （primary 态暴露生效 token，壳层写入 taskRouteOpts，route 层每请求惰性重读）；
  ② POST 动作口 Origin/Host 同源校验（跨源浏览器 POST 403，`Origin: null` 拒绝；
  面板同源 fetch 与无 Origin 的 curl 形态不受影响）。面板自举：生成 token 经
  `/agentos/status` 的 `subsystems.taskmgr.token` 披露（仅生成态回灌态披露，配置态
  adminToken 不经 status 复读），lib/client.js 首次轮询采纳后带 Bearer 重连 SSE。
- **🟠 BUG-2 传输层耗尽 → 502 空 body 无 x-agentos-error 码头（错误契约违例）**：
  proxy 请求阶段失败/未提交即断流原以合成 502 ForwardResult 返回、耗尽后走透传。
  现在 `ForwardResultDetail.transportError` 标记 + `forwardWithRetry` 穷尽后抛
  `GatewayError('GATE1_EXHAUSTED')`（§5.12 抛出形态：502 帧 + 码头 + 结构化 body +
  escalate 联动分支自此活过来）；持续 5xx 维持「末个上游 5xx 原样透传」返回形态
  （定版注不变）；§14.1 码集不含 502 的配置首试即出抛出形态（不重试语义保持）。
- **🟠 D2b gateway-token.txt 被 client-mode boot 覆写**：token 生成/落盘先于 §5.9
  单例探活——共享 logDir 下每个 client boot 都覆写主实例真实 token。落盘与 stderr
  自曝移到 listen 确认 primary 之后（两条 client 路径都在落盘前 return）。
- **🟠 A-D4 filler 档 429 并发域仍乘减 sem（设计违反）**：`report429`/`onConcurrency429`
  并发域分支无 policy 判别——低并发账号 429 风暴照样把 filler 钉满的 maxC 打塌回
  minC（v0.15.0 反塌缩残余面，核验实证 4→1）。现在 filler 三通道（timeout/延迟/
  并发域 429）**全部只记账容忍**（归因 action='tolerated'、trace `429-concurrency-
  tolerated`、计数不变）；速率域 429 照常委托令牌桶（RPM 是另一维资源）。
- **🟡 BUG-3 终态 5xx/4xx 透传审计 outcome='ok'**：终态写路径 outcome 按状态分类
  （≥500 `upstream-5xx` / ≥400 `upstream-4xx` / 其余 'ok'，与 drop() 调度侧同口径）
  ——E11 对账不再把失败计成功。
- **🟡 A-D1 θ 满载改派不作用于绑定命中**：绑定命中短路放置绕过 θ 复查——绑定成员
  被打满后同会话请求只会排队至超时（cacheMigrate 恒 0）。现在绑定命中同样受 θ
  复查，改派即**绑定随迁**（事件 why=`theta-drift`，sticky 新成员防抖动）；全池
  同负载不迁移、维持排队语义。
- **🟡 A-D2 池 id 路径寻址 404（§5.8.3 不成立）**：upstream 注册表 404 先于池解析，
  `pickPool` 的 viaAlias 分支不可达。现在 alias 非上游但命中池表 → 占位 upstream
  放行进调度协调器（成员经 viaAlias 采纳；非调度端点 404 明示「池 alias 只支持
  调度端点」）。同批修掉混合大小写成员采纳 miss（pool 侧 id 恒小写归一 vs
  cfg.upstreams 原样键——先精确后小写解析回实键）。
- **🟡 DOC-1 热切键名文档勘误**：DESIGN §14.3 表改为实现裸名（`rpm`/
  `queueDeadlineMode`/`reserveSlotForHigh`/`queueFullRatio`/`concurrency`）+
  `gateway.enabled` 补录——8 键即全部热更面（2026-11-01 HTTP 白名单实测对齐）。
- **🟡 DOC-2 审计轮转配置面**：新增 `audit.maxFileBytes`（正整数 = 自定上限 /
  null = 关闭轮转 / 缺席 = AuditLog 内建 16MiB），接通网关 scheduler.ndjson 与
  壳层 agentos-shell.ndjson 两处构造。
- **🟡 TEST-1 session-salt 测试竞态（20% flake）**：审计落盘恒晚于响应 30–50ms
  （flush = microtask + 异步 I/O，产品行为无误）——「响应后立即读审计」断言改
  轮询等待（`tests/helpers/audit-wait.mjs`；session-salt 五例 + gateway-dedup-wiring
  USAGE 行 + 本批新测试全部轮询化）。**产品面收口（核验外发现）**：`AuditLog.flush`
  串行化（writeChain，pool.ts 同款）+ `dispose()` 循环冲到缓冲清空——此前「flush
  在途时 dispose 早退」让 close 后读审计少行（budget-enforce ⑥ 实测 ok 行 1/2），
  「dispose 返回 = 已 write 的行必已落盘」自此成立；顺带修掉无 logDir 纯内存模式
  下 dispose 死循环（buf 不排水）。
- **🟢 A-D3 borrow-limit 分支单测复核**：e2e「未触达」为 steal 评估先于入队的时序
  伪影——计数源（Σ(busy+queue) ≥ Σsem）与分支可达性以最小数字单测锁定
  （`tests/p2c/pool.test.mjs` A-D3 用例）。
- **🟢 A-D6 多 key sem 封顶显示同步**：statsSnapshot 的 `sem` 随 semCap 钳制
  （与 effectiveSemLimit 调度闸同源）——禁 1 key 剩 1 的部署面板不再显示未封顶的
  AIMD current。
- **测试面**：新增 `tests/p2b/transport-exhausted.test.mjs`（BUG-2 四用例含网关层
  e2e 码头断言）、`tests/mix/import-merge.test.mjs`（D1(B) 五用例）、
  `tests/gateway/token-d2b.test.mjs`（D2b/C-1 四用例）、`tests/gateway/gw-fixes.test.mjs`
  （BUG-3 + A-D2 e2e）、`tests/p5/taskmgr-route.test.mjs` 增 token 惰性回灌与 Origin
  防线两组；`tests/aosched3/filler.test.mjs`、`tests/p2c/pool.test.mjs` 随语义修复
  同步更新。
- **docs**：`e-gates.md` §D2 口径升级（生成态 token 回灌后匿名一律 401，SKIP 判据
  废止；doctor 探活支持 status 回读 token）；`e-gates/lib/doctor-core.mjs` D2 探活
  同步。

## 0.20.0（混合通道：上游 = dsh 已配置的模型 + 会话右下角混合入口）

> 2026-10-31：用户拍板「上游」语义重构——上游不该是手填 baseUrl/key 的转发地址，
> 而应是**用户在 dsh 里已配置好的各厂家模型 provider**（qwen/glm/…）；面板选上游、
> 会话右下角选模型入口。调查实证（dsh 0.2.1-rc.5 asar + dev-kb 文档）后定案：
> `ctx.llm.stream` 为公共进程内入口 + `registerAdapter` 虚拟 provider + adapter
> `providerInfo/listModels/resolveModel` 三覆写 ⇒ 混合通道零协议转换、零 key 经手。

- **🟢 新增混合通道子系统（src/mix/ 四文件）**：
  - `store.ts`：覆盖文件 `<logDir>/agentos-mix.json`（**全量条目**——混合上游集合
    动态随 dsh provider 增删，与 agentos-upstreams.json 的 patch 覆盖不同款）。
    导入保留用户决策字段（enabled/concurrency/autoModel），消失 provider 清退。
    装载 fail-open 逐条响亮（同 §12.4 先例）。
  - `scheduler.ts`：轻调度器（有意不做第二个 LlmScheduler）——per-upstream
    并发信号量（面板热改 limit）、会话绑定表（选特定模型 ⇒ session→上游，
    TTL 6h + LRU 512 + 禁用即失效回退）、auto 选源（启用上游中余量比
    busy/limit 最小者 + 等概率平手轮转）、运行统计（busy 单源于信号量槽位）。
  - `adapter.ts`：虚拟 provider `agentos-mix`（providerInfo = 「AgentOS 混合通道」）。
    模型目录动态：`auto`（智能调度）+ `<route>/<模型Id>`（选中即绑定该上游会话）。
    执行 = 进程内委托 `ctx.llm.stream({...options, provider, model})`——**协议
    转换/key resolve/重试全复用 dsh 既有链路（pi-ai 直连真上游），本插件零协议、
    零 key（§14.2 加强版：连「能经手」都没有）**。providerRetryPolicy 覆写
    maxRetries:0（外层零重试——重试职责全交被委托真 provider，避免外层×内层叠乘）。
    错误契约：MIX_NO_UPSTREAM / MIX_TARGET_DISABLED / MIX_NO_MODEL / MIX_SELF_REFERENCE
    （LLM 稳定 code；llm.stream 把 adapter 失败折叠成 finish error chunk，不炸调用方）。
  - `types.ts`：MixUpstream/MixStatusView/MixUpstreamPatch 数据契约。
- **🟢 壳层接线（index.ts）**：启动装载 mix 状态 + MixScheduler；`ctx.get('llm')`
  首探测 + `ctx.inject(['llm'])` 急挂（llm 晚于壳激活的真机时序，2026-10-21 同款）
  + 动态 import dsh-llm（包不可解析 → fail-open 禁用混合通道，bundle 不炸）。
  status 新增 `gatewayConfig.mix`（registered/note/sources 目录现读/upstreams
  运行视图）；动作新增 `mix-import`（无键动作——route 层 KEYLESS_ACTIONS 放行）
  与 `mix-upstream-set`（value = {enabled|concurrency|autoModel}，热改 + 落盘 +
  `handle.replace` 触发 llm/adapters-updated → 选择器即时刷新）。
- **🟢 依赖变更**：新增 `dependencies: @deepseek-ai/dsh-llm@0.2.1-rc.5`（与宿主
  dsh 同版本精确锁；**「零运行时依赖」纪律就此破例**——本包是 dsh 宿主自带同款，
  动态 import + 缺席 fail-open 双保险，插件加载路径不因它变化）。类型走包内
  lib/types（LlmAdapter abstract 基类 extends，skipLibCheck 兜底）。
- **🟢 面板「上游」页重构（lib/client.js）**：主区 = 混合通道（注册态 pill +
  「从 dsh 模型配置导入 / 刷新」按钮 + 可导入目录行 + 每上游卡：启停即改/
  并发草稿+应用/调度模型下拉/模型列表/在途累计统计/绑定会话数）；原 HTTP
  upstream 卡收进「网关直连 upstream（高级）」折叠区（agtm-sechead，行为不变）。
  设置页「并发数」tooltip 更新（网关直连通道专用；混合上游并发在各自卡内）。
- **🟢 测试**：`tests/mix/mix.test.mjs` 10 例（store 往返/消毒、信号量上限/排队/
  释放、绑定 TTL/禁用回退/LRU、adapter 目标解析五态/委托透传/统计/名额归还/
  零重试策略/动态目录）；`scripts/mix-shell-check.mjs` 22 项（假 llm 假宿主全链：
  注册四态/status 段/导入落盘/热改落盘/auto 选源/禁用拒绝/委托透传/晚挂急挂）。
  存量回归：selfcheck 15 ✅、smoke 29/29 ✅、test:node 809 中 808 ✅（session-salt
  ① 单独重跑通过——全量并发时的预存时序 flake，与本批无关）。
- **边界（本版不做）**：HTTP 网关 `/mix` 端点（外部 OpenAI 客户端走混合通道，需
  经 credentials 导入 key——密文面另批）；混合上游故障自动转移（v1 交给 dsh
  既有重试中间件）；模型筛选（导入即全量，禁用上游即可整体停用）。

## 0.19.0（面板用词标准化 + 上游页）

> 2026-10-31：面板验收时用户拍板的两批——① 面板解释文案过多 + OS 隐喻用词
> （处理器/核心/进程态）造成误解，全局标准化（24 项逐条定案）；② 新增「上游」
> 页栏：用户在 dsh 配完模型后到面板配网关上游（当前默认 GLM）。

- **🔴 用词标准化（用户逐条拍板）**：处理器→**通道**、核心/核→**通道数**、
  处理器信息→**网关信息**、CPU N→**通道 N**（方块角标同步 1-based）、
  AIMD 区间→**并发区间**、满配 X 核→**并发 X（满载）**；会话四态统一
  **运行态/就绪态/挂起态/阻塞态**；AIMD 降容/扩容→**自动收缩/自动扩容**、
  park 水位门→**429 冷却水位**、high 优预留槽→**高优先级保留通道**、
  全局 RPM→**请求速率上限（次/分）**、摄入→**输入**、EMA×在途→
  **生成速率（估算）**（窗口口径→生成速率（实测））、身份档→**身份**、
  subprocess ×N→**子会话 ×N**（含「结束子会话」按钮）、暂停准入→**暂停受理**、
  tok/s 统计窗口→**速率窗口**、「AgentOS 任务管理器」→**AgentOS 面板**；
  「调度队列」按用户拍板保留。
- **解释文案删除**（~15 处）：队列卡头/峰值行两段长 tooltip、KPI 生成速率
  EMA 原理段、会话卡 tok/s/在途/累计 token 口径 tooltip、身份表 tok/s 表头
  tooltip、通道卡副标题与徽章 tooltip、网关信息底部大段 note、高级·调度 hint
  与各行 setnote（filler 钉核/令牌桶/加权公式等）、网关开关 503 细节、
  会话空态长句（→「暂无活跃会话」）；**设置页限额两行整行删除**
  （全局日限额/单身份日限额——host 预算功能不动，只撤面板入口）。
- **新增「上游」页栏**（概览/会话/上游/设置四 tab）：
  - 读面：`/agentos/status` 新增 `gatewayConfig.upstreamDetails`（§14.2 脱敏——
    env 名 + hasInlineKey 布尔，内联 key 绝不出门）+ `gatewayConfig.providers`
    （best-effort 读 cordis `llm` 服务 `listConfigurableProviders()`，缺席 →
    空表回退手填；只透出 provider/displayName/defaultBaseURL/nativeAuth.env）。
  - 写面：新动作 `upstream-set`（key = upstream alias，value = patch）——宿主
    先在候选对象上校验（key 源/baseUrl 域检，失败不动现值）再热切（数据面
    转发路径逐请求现读 `cfg.upstreams[alias]` 活对象，新请求即用新值、在途跑
    完旧值）+ 覆盖文件落盘 `<logDir>/agentos-upstreams.json`（原子写 0600，
    启动时合并回 cfg——**重启保持**；内联 key 只落此文件与内存）。
  - 面板：provider 下拉带出预填（baseUrl/Key 引用）+ GLM 端点预置二选一
    （编码计划 `/api/coding/paas/v4` vs 标准 `/api/paas/v4`，检测到
    bigmodel.cn 才显示）+ 手填回退（baseUrl/路径改写/Key env/内联 Key/
    分档/默认优先级）。baseConcurrency 不在本页（unit 启动构建，只进覆盖
    文件下次重启生效）；新增/删除上游同样改配置文件 + 重启。
  - 实现：新模块 `src/upstream-admin.ts`（覆盖文件读写/patch 消毒/候选校验/
    启动合并/status 明细）+ index 接线（apply 同步合并 + providersView +
    upstream-set 执行体）+ taskmgr types/route 动作注册（value 透传扩
    upstream-set）。
- 回归：node:test 799 全绿 + selfcheck 15/15 + tsc 干净；`node --check
  client.js` 通过。版本三件套 0.19.0。

## 0.18.0（并发热切键——核心数用户自填）

> 2026-10-31：设置页验收讲解时用户拍板的扩面——「插件要适配各厂家接口，核心数该
> 按自家上游账号的真实并发填，不该只有改配置文件+重启一条路」。按 DESIGN §14.3
> 预留的 `registerAdminApplier` seam 逐键立项路径落地（§14.3 收窄定版时的预留口）。

- **admin 热切第五键 `gateway.concurrency`**（合计 7 键）：filler 档（现役配置）
  **即时钉核**——上调满填（不等 success-streak 逐格爬）、收缩立即停新放行（在途
  不中断）；guardian 档只改 AIMD 界（探测语义保持，current 仍由三通道驱动）。
  per-upstream `baseConcurrency` 显式覆盖者跳过（§14 容量意图优先，与 rpm 同款）；
  运行时值不回写配置文件，重启回配置值。实现：`AimdController.forceC`（恒 notify
  同步 unit.sem 遥测镜像，收缩路径 applyLimits 静默 clamp 的盲区由它补齐）+
  `Unit.setConcurrency` + `LlmScheduler` applier/concurrencyOverridden/
  hotConcurrency + `adminConfigSnapshot` 透出 `concurrency/aimdMin/aimdMax`。
- **面板**：「高级·调度」折叠组新增**「核心数（并发）」**热切行（现值 = 热切值，
  未热切回配置值）；处理器信息卡「配置并发」行优先显示热切现值与热 AIMD 区间，
  note 更新双路径指引（热切即时 / 永久改配置文件）。
- 回归：新增 3 用例（filler 钉核双向 + 快照透出 / guardian 改界不钉核 + 非法值
  拒绝不误记 / per-upstream 覆盖跳过）+ 缺省快照形状更新；selfcheck 15 + smoke 29
  + shellcheck 21 + node:test 799（797 绿，轮换 flake 族预存定案）。版本三件套
  0.18.0；DESIGN §14.3 热切面定版更新（6→7 键 + 扩面记录）。

## 0.17.0（工具契约 P1 修复 + 设置页精简批）

> 2026-10-31：面板设置页验收（headless 克隆 + 浏览器自动化 32 控件逐项点检）的
> 两项直接产出——验收顺带实证的 **P1 工具注册缺陷** + 设置页必要性评估的落地。

- **🔴 P1 工具注册修复（mem 九件 + console 两件自 rc.3 宿主起全静默未挂）**：
  app.asar 实证 0.2.1-rc.3 宿主 `dsh-tools` register **强制** `output: { schema,
  render, presentationMeta? }`（缺省即 TypeError），且逐调用对 execute 返回值做
  无损 JSON 快照（Buffer 拒收）+ schema 校验（raw 子集）。`RawToolDef` 自
  v0.7.0-pre 从未声明 output ⇒ `mem_alloc` 注册即抛，整批 catch 令十件工具
  **全部静默消失**（桌面 stderr 被丢弃，故障不可见）。修法：新增
  `src/tools/output.ts`（TOOL_OUTPUT_SPECS 逐名登记 + withToolOutputs 工厂出口
  强制挂载 + jsonSafeMemData Buffer→UTF-8/base64 无损归一）；`RawToolDef.output`
  必填；注册改**逐工具 fail-open** + 成功落 `tools registered: …` 日志；
  mem_read data 恒字符串（二进制页 `base64:true`）。回归：
  tests/p5b/tool-output-contract.test.mjs 六用例 + 真宿主校验器实证
  （11/11 register + 26/26 值 + 11/11 render）。
- **设置页精简（32 控件 → 常驻 2 + 两折叠组）**：原则 = 观测面板不是配置中心。
  常驻「运行时开关」（调度网关安全阀，note 注明关闭态跨重启保持）+「处理器信息」；
  默认折叠「高级·调度」（tok/s 窗口 + rpm/预留槽/park 水位/预算两限额 + 动作回执）
  与「外观」（缩放/强调色）；**撤下** sampleMs/pollSec/decimals/coreColumns/
  coreFill/animations/图表五项/KPI 五 chips（恒全显）/模块六 chips（回归
  agentos-modules.json + admin API）/queueDeadlineMode（配置已定 adaptive）。
  字段常量化保留运行时消费（默认 1s 采样/10s 轮询/自动列数不变）。
- **顺修四件**：rpm 现值浮点尾数（scheduler.adminConfigSnapshot 源头取整）；
  `showQueues` 死设置删除；SETTINGS_KEY 换 **v2**（v0.14.2 的 10→60 键内迁移
  注释失实——无条件迁移使显式 10 永存不住——随换钥退役）；25% 网格开关无障碍名
  与动画文案缺右括号随 UI 撤下消失。
- 回归：selfcheck 15 + smoke 29 + shellcheck 21 + node:test 796（790+6 新契约
  用例，client 32 绿含设置用例重写；全量并发下轮换出现的 audit-flush/ENOTEMPTY
  flake 属预存定案——两轮全量失败集不同，单跑复绿）。

## 0.16.0（面板观测口径修正批 — 队列深度采样混叠 + tok/s 虚高 10×）

> 2026-10-31：以真机十并发审计窗（150/150 ok，12:25-12:28）逐条实证定位的两个
> **面板显示失真**（调度与网关语义零改动；v0.15.1 semCap 守卫不动）。

- **Bug A 队列深度失真（真峰 9，面板只见 2-3）**：`totals.queues` 是 1Hz 点采样，
  而 109/150 请求排队、queuedMs 中位 1.42s / p90 5.97s / max 26.27s——深队列是
  1-3 秒短促尖峰（十子代理同时开火 → 瞬间 5-9 排队 → sem=5 秒级排干），尖峰几乎
  全部落在两次采样之间。**修法（宿主区间峰值，消混叠）**：调度核 Unit 秒桶环形
  （3×1s）在 `pushItem` 记账——队列深度与「在途+等待」压力（busy+queueLen）只在
  入队时增长（放行净零、release/timeout 为负），push 瞬间即精确，一处记账全覆盖；
  **读取不消费**（`statsSnapshot` 三读者：/scheduler/stats、/health、
  `memberRecords()` 每次路由决策——复位语义会互相偷峰值，故拍板环形过期而非
  read-and-reset）。wire additive：`upstreams.queuesPeak/pressurePeak` → Σ 进
  `totals.queuesPeak/pressurePeak`。**客户端**：队列卡头「在途 X ＋ 等待 Y（峰值 Z）」
  （用户真正想看的「网关里共压了几个请求」此前无任何处给合计与峰值）+ 峰值行
  「等待 N · 含在途 Z（本次开启以来）」——客户端累计 wire 区间峰值 max，点击卡头复位；
  三队列分色条不动。
- **Bug B tok/s 口径错误（面板 1657，真实生成 167，虚高 10×）**：`tokensTotal =
  input+output`（normalize.ts `tokensTotalOf`）+ 台账按 input+output 累计 ⇒ 客户端
  60s 窗口差分显示的是 **prompt 摄入吞吐**（input 272,732 tok vs output 30,513 tok
  ≈ 9×，子代理上下文巨大所致）。**修法（①拆口径 + ②活体拟合）**：
  ① 台账四列本就分列，零台账改动——normalize `identityTokensOut`（output 列）+
  upstream `usage` 两列透出 → 聚合 `TaskRow.tokensOutputTotal`（精确行才拆，归因
  估读行只有合计）+ `totals.outputTokensTotal/inputTokensTotal`（usage 两列 Σ）。
  ② 宿主 per-upstream **EMA(output ÷ serviceMs)**（α=0.25，与 identityEma 同参；
  v0.14.3 请求级 serviceMs 采样供数；output=0/svcMs=0 不喂样）→
  `estOutputTokPerSecPerSlot(+Samples/SampledAt)`，聚合按 busy 加权平均（per-slot 值）。
  客户端 headline = **EMA × 当前在途**（≤120s 新鲜样本优先；EMA 失效/无样本退
  池级 output 窗口差分兜底）+ 摄入 tok/s 单列副线（池级 input 差分）；空闲时
  slotUsed=0 ⇒ EMA 路归零、窗口均值自然衰减，两路不挂残值。逐秒真实生成速率
  原理上不可得（usage 只在请求收尾 GLM 末 chunk 一次性落账），数学拟合为用户拍板口径。
- **wire additive 纪律**：TaskRow（`tokensOutputTotal`）/totals（`queuesPeak`/
  `pressurePeak`/`outputTokensTotal`/`inputTokensTotal`/`estOutputTokPerSecPerSlot`/
  `estOutputTokSampledAt`）/seed 全部可选字段缺席语义，旧网关/旧客户端零破坏；
  normalize 防御式收敛照旧（非法值一律不挂键）。
- **登记册**：DESIGN §29.5 增 **㉕**（即日销账）+ §10 观测口径修正注；设计说明
  v0.16.0 批次映射节。**不混入**身份塌缩缺口（150 请求 148 落单一 pfx 身份、pi-ai
  无会话头）——已登记的独立缺口（P3 接管层）。
- **回归**：新增 13 用例——tests/sched 4（区间峰值读取不消费+环形过期 / 秒桶分桶 /
  EMA 首样本直取+α 收敛 / 喂样守卫〔无 usage/output=0/svcMs=0 都不喂〕）+
  tests/p5 5（normalize 透出+防御 2、totals Σ+busy 加权 2、行级 output 拆分 1）+
  tests/p5/client 4（pickRate/effectiveRates、totalsView 防御、renderQueues 峰值行+
  点击复位〔保留 children 的第二实例检树〕、池级双 key 引擎口径+空闲归零）。
  selfcheck 15 + smoke 29 + shellcheck 21 + node:test **790**（777→+13）——全量并发
  下单例 ENOTEMPTY 竞态 flake 属预存（基线 bf74487 全量复跑同样 776/777），复跑即绿，
  两文件连跑 5 次全绿。
- **版本三件套**：0.16.0（VERSION + package.json + gateway.ts VERSION 常量）。
- **部署**：host dist + client.js 双改动——profile 副本删 `node_modules/dsh-plugin-agentos`
  重装 + 重启 desktop 生效。验收（十并发复测）：队列卡峰值 9±1、「在途+等待」合计
  峰值 ≥ 队列峰；生成 tok/s 落 100-300（真实 167 ±50%），摄入另列，空闲归零。

## 0.15.1（P0 修复批 — 单 key semCap 钳顶：网关有效并发 1 → 配置并发）

> 2026-10-31：以真机日志逐环实证定档的 P0 修复批。「10 个子代理全挤一个 API、
> 修改几轮仍在」的真根因——**不在调度算法，而在 §29.4-15 sem 封顶接线**。

- **根因（修复对象）**：`src/gateway.ts` 对**每个** upstream 无条件
  `scheduler.setSemCap(alias, () => kp.activeCount())`（0d1fd84 p2.6 接线起），
  而单 key upstream 的 `keys.ts activeCount()` 恒返 1（细则 3 退化契约）⇒ enforce 态
  `effectiveSemLimit = min(unit.semLimit(), cap) = min(concurrency, 1) = 1` ⇒ 泵循环
  `while (unit.busy < effectiveSemLimit)` **任意时刻在途 ≤1**——10 子代理请求全串行，
  `concurrency=5`/filler/AIMD 全被这一层压死。
- **真机证据链**（`用户 DSH 数据目录\agentos\scheduler.ndjson` + 2026-10-30 两轮实测）：
  ① 21:26 压测「面板只有一个核心亮」（busy ≤1）当时归因 AIMD 塌缩，实为 cap=1 常驻地板
  （AIMD 只是叠加项）；② 22:12–22:26 filler/5 核生效后的验证轮：36 请求 20 ok /
  7 WATCHDOG / 9 QUEUE_TIMEOUT（44% 失败）、排队中位 14.1s / max 143.3s——5 真并发槽
  下该负载不可能产生此排队；③ 11:35 `KEY_COOLDOWN` 事件证明 KeyPool 在单 key 部署上
  激活。v0.14.3（serviceMs 采样）/ v0.14.4（身份盐/遥测）/ v0.15.0（filler 反塌缩）
  三轮都在修 `min()` 左项，cap=1 右项无人触及。
- **语义矛盾源（一并定版）**：keys.ts 头注细则 3「单 key 时网关行为与无池现状完全一致」
  vs 接线建议第 3 条「upstream 并发上限 = activeCount()（单 key 恒 1）」互相矛盾，
  接线照了后者。**修法**：接线加守卫 `keys.length > 1 && enforce` 才 setSemCap——
  单 key 回落 `unit.semLimit()`（concurrency/AIMD 管，与细则 3 本意对齐）；多 key 档
  封顶语义原样保留；shadow 态本就不封顶不受影响。keys.ts 细则 3 与接线建议同步定版
  （activeCount() 单 key 返 1 的模块契约不变，它描述池内可用 key 数、不描述账号并发额度）。
- **登记册**：DESIGN §29.5 增 **㉓**（本条，即日销账）+ **㉔**（多 key 档 cap=activeCount
  的「每 key≈1 并发」假设偏紧 + per-key 429 冷却把 cap 周期性打到 0-1，随真实多 key
  部署立项重审）；设计说明 P2.6 批次映射行同步。
- **回归**：新增 `tests/keys/semcap-wiring.test.mjs` 四用例端到端（mock 上游自记最大
  在途）：① 单 key + enforce + concurrency=4 在途 ≥3——**旧 dist 实测 =1（bug 复现
  探针）**、新代码过；② 双 key + enforce 封顶恰 =2（cap=activeCount 保留）；③ 单 key +
  shadow 不封顶（守卫不误伤 shadow 分支）；④ 单 key + concurrency=2 回落口径恰 =2。
- **版本三件套**：0.15.1（VERSION 文件自 0.14.4 补齐、package.json 自 0.15.0、
  gateway.ts VERSION 自 0.14.0 漏升一并修正）。
- **部署**：host 侧改动——profile 副本删 `node_modules/dsh-plugin-agentos` 重装 +
  重启 desktop 生效；预期重启后面板核心随真实在途点亮（不再是恒 1）、排队中位与
  QUEUE_TIMEOUT 大幅回落。

## 0.15.0（AOSched-3 调度器重设计批 — filler 策略档）

> 2026-10-30：以 10 并发压测 + 面板「只有一个核心」排查定档的重设计批。诊断与设计：
> `工作区根目录\agentos-test-20261030-2126\DIAGNOSIS.md` / `SCHEDULER-V3-DESIGN.md` / `sim-results.md`。
> 根因链：上游 60s 挂起 → watchdog 杀 → **AIMD 通道一 timeout 乘减 sem 4→2→1**（aimd.ts
> `onTimeout()`）→ 深队列自锁（avgQ 50s）→ fixed 60s T1 硬顶误杀队尾 16 条 → dsh 透明
> 重试掩盖。stats `sem:4` 与 `aimd.current:1` 口径分裂使面板核数失真。

- **`gateway.policy: 'guardian' | 'filler'`（新配置键，缺省 guardian = v2 行为逐位零变化）**：
  filler = 填泵人档（用户公理：临界资源无限、slot 利用率最大化、IO 最高优先级）——
  ① AIMD 初始即填满 maxC、timeout/延迟超标通道只记账容忍**不乘减**（唯一例外：并发域
  429 仍乘减，但 streakNeed 缺省收紧 20→4 快探测恢复）；② 构造后 `unit.sem` 与
  `aimd.current` 强制同步（消除面板口径分裂）；③ 队列内选源 DRR 轮询 → **最小 vruntime**
  （WFQ/EEVDF 骨干：per-identity vruntime 按真实 serviceMs/类权重推进，high=4/normal=2/
  batch=1，新身份 vruntime=0 优先 = 新会话加成）；④ **EMA 观测分类**：未显式声明优先级
  （无 `x-agentos-priority` 头）的请求按 per-identity EMA(serviceMs) 浮沉——<3s → high
  （IO 上浮）、>20s → batch（长流下沉），带间滞回防抖；⑤ 头值 `io` 为 `high` 显式别名。
- **测试**：新增 `tests/aosched3/filler.test.mjs`（7 断言组：filler/guardian 对照、超时
  容忍、延迟容忍、429 仍减+快恢复、classWeight/EMA 滞回带、调度器分类接线、guardian
  零变化）；全量 769 tests（隔离全绿；全量偶发 Node runner IPC 反序列化与 1ms 时钟边界
  flake 各一，与改动无关）。
- **live 配置（cordis.patch.yml）**：`policy: filler`、容量钉在 **concurrency/maxConcurrency = 5**
  （= GLM 实测物理并发上限——核心数 ≡ API 并发上限，面板 5 核即真实容量；filler 保证
  5/5 满载不被 AIMD 塌缩）、`queueHardCapMs` 60s→600s（fixed 60s 误杀教训）、
  `queueDeadlineMode: adaptive`。
- **仿真佐证**（sim_v3.py，压测实测参数）：stress20 场景 v3 对 v2-实测语义吞吐 +94%
  （平均在途 5.65 vs 2.92）、io 类 p50 排队 59.6s → 2.35s、零 ADMISSION_TIMEOUT；
  v2 的 fixed 60s 硬顶在过载下烧尽重试丢弃 ~35% 请求。

## 0.14.4（十并发实测修复批 — 会话盐身份/日志轮转/遥测盲区/预算整数化）

> 2026-10-30：以 10 并发子代理实测（163 请求：29% QUEUE_TIMEOUT、中位排队 16.5s、
> 10 子代理塌缩成 1 个 `pfx:` 身份）定档的修复批。分析报告：
> `工作区根目录\agentos-test-20261030\agentos-analysis.md`。

- **身份塌缩（网关侧，根因三治本第一步）**：`src/gateway.ts` 新增 `sessionSaltOf()`——
  请求带 `x-agentos-session`（首选）/`x-deepseek-harness-session-id`（兼容）头且身份
  为 `pfx:` 档时，身份键升级为 `pfx:<hash>:sess:<sid>`（与 pool.ts 盐子键同形态），
  调度器三队列 DRR 天然按会话公平；无头逐位一致。宿主侧 pi-ai provider 直连不带
  会话头，尚无注入拦截点（P3 接管层为建议接入点）——待上游。
- **审计日志轮转**：`src/stats.ts` AuditLog 新增 `maxFileBytes`（默认 16MiB，null 关
  闭）——flush 前 stat 超限先 rm+rename 单代轮转 `.1`，失败吞错计 writeErrors；
  LOG_ROTATED 行进 recent 环。NDJSON 无界增长终结。
- **serviceMs 并发采样失真（P1）**：`src/scheduler.ts` 采样改按请求级派发时刻
  （dispatchTs Map id→ts，>2048 逐旧；无 id 兜底旧行为）——并发>1 时原采的是
  「任意两次派发间隔」而非真实服务时长，自适应 deadline 估计系统性偏差。
- **超时遥测盲区（P1）**：acquire 拒绝帧审计行补 `queuedMs`（+调度核 `waitedMs`）；
  **网关启动落盘 `CONFIG` 行**（concurrency/admissionTimeoutMs/queueHardCapMs/
  watchdogMs/queueMax/rpm 等有效值）——实测首日即解开「deadline 120s 却大量超时」
  悬案（实为 cordis.patch.yml 显式配 10s）。acquire 透传 requestId。
- **预算整数化（P2）**：`src/budget.ts` record() 对 weightedTokens 四舍五入——
  台账不再出现 2325159.2 这类小数 token。
- **配置调整**：cordis.patch.yml `admissionTimeoutMs` 10s → 30s（十并发实测 10s 下
  29% QUEUE_TIMEOUT；30s 仍在 T1 硬顶 60s 内，GLM 物理并发 ≈5 不变）。
- **撤回项**：①曾实现「park 重入队 deadline 按重入时刻重算」，实测破坏 §5.2 语义
  （park 循环应被自适应 deadline 以 QUEUE_TIMEOUT 优雅收场；重置后熬到 T1 真死，
  rt3-b/c 断言佐证）——「重入消耗总准入预算」为 §19 刻意设计，撤回并留注。
  ②echo 按身份记 key 复核为正确设计（dsh 重发换 requestId 但前缀哈希不变），不修。
- 回归：selfcheck 15 / smoke 29 / node:test 766（新增 identity 5 + rotate 4 +
  既有；p8 budget-enforce ⑥ 存在预存时序 flake——审计 flush 与测试读文件竞态，
  1/4 复现率，与本批无关）。版本三件套 0.14.4。

## 0.14.2（会话级 token 归因——根因三插件层修复 — 未提交未发版）

> 2026-10-30：根因一/二修复后聚合 KPI 与身份档 tok/s 已活，但**会话级**仍恒 0
> （identity 键 `pfx:<sha16>` 与会话键 `sess:<uuid>` 键空间不相交；pi-ai provider
> 直连网关不带 `x-deepseek-harness-session-id`，插件层无法精确归因）。本版在
> **插件层尽可能**：启发式归因——网关身份 token 增量分摊给运行中会话。

- **`src/taskmgr/attribute.ts`（新）TokenAttributor 归因引擎**：每帧（aggregate
  Promise.all 后）观察 identityTokens 与上帧基线差分 → 增量分摊给运行会话：
  1 个 = 全额（单源估读）；N 个 = 均摊+余数、标「共享」；0 个 = 10s 粘滞窗内
  仍归因（状态翻转空隙不丢增量），超窗丢弃且基线照常前移（陈旧增量不回魂）。
  累计回退（网关重启/台账驱逐重建）重置基线不产生负增量；`sess:` 键透传不参与
  分摊（未来上游带会话头时精确数据不被双计）；不运行且 5min 无增量回收状态（有界）。
- **wire additive**：`TaskRow.tokensEst?`（tokensTotal 来自归因估读——客户端标
  「≈」）/ `TaskRow.tokensShared?`（多运行会话均摊——标「共享」）；
  `TaskSources.attributedTokens?()` 可选源 + `AttributedTokensSeed`。
- **aggregate**：会话行 `tokensTotal` 精确台账（`identityTokens[sess:]`）优先，
  缺席回退归因值并带标记——客户端速率引擎零改动（照常按 tokensTotal 差分，
  会话卡/核心矩阵 tok/s 自动复活）。
- **壳层接线（index.ts）**：schedulerStats() 每帧缓存 identityTokens、sessions()
  每帧刷新运行会话 id 集，attributedTokens() 观察点在 aggregate 的 Promise.all
  之后（两源均为本帧值）；网关未起不观察（基线不动，恢复首帧按首见处理）。
- **客户端（lib/client.js）**：会话卡 tok/s / 累计 token、核心矩阵 tooltip 与
  核心角标，估读值前缀「≈」、共享标「共享」——不假装精确。
- 测试：新增 `tests/p5/attribute.test.mjs`（归因引擎 8 例 + aggregate 接线 3 例）；
  全量 node:test **752** 全绿（739 基线 + 13）+ selfcheck 15。
- **在途归因（同日追加，核心矩阵变绿接线面）**：根因三同样使会话行 `inFlight`
  恒 0 ⇒ 客户端 `planCores` 候选恒空 ⇒ **处理器四核永不变绿**（`slotUsed` 本身
  正确）。aggregate 增补：精确 `sess:` 身份 inFlight 先占位，剩余 slot busy
  （Σbusy − 精确占位）按 key 稳定序轮询分给 running 且无精确身份的会话行
  （每轮 +1 至耗尽，Σ恒不超真实 busy），分到的行标 `inFlightEst`（wire additive，
  客户端「在途≈」估读）。测试 +4（单会话吃满/双会话轮询/精确占位优先/网关未起
  不改行），全量 node:test **756** 全绿。
- **tok/s 语义改为「一段时间平均速率」（同日追加，纯客户端）**：GLM 流式 usage
  在末 chunk 一次性落账，token 累计呈阶梯跳变——旧「两样本差分 ÷ 样本间隔」在
  10s 窗内于「尖峰→归零」间振荡。改：① 速率分母锚定**观察时刻**（时间加权，
  空闲段计入——`rate = Δcum ÷ (now − 基线 t)`，停采 key 速率随时间自然衰减不
  冻结）；② 缺省统计窗口 **10s → 60s**（≥ 请求周期 2–3 倍，显示平滑），本地
  已存设置含历史缺省 10 的一次性迁移到 60（显式改回 10 不再被迁移）；面板
  「设置」仍可自由调 1–600s。测试 +1（时间加权衰减）+ 缺省断言更新，全量
  node:test **757** 全绿。
- **已知边界（诚实声明）**：多会话并发运行时归因是均摊近似（真实各会话占比
  未知——网关侧无会话元数据）；精确归因需 dsh 核心 provider 层带会话头
  （`identityOf` 的 `hdr:` 档现成），属上游正解。

## 0.14.1（可视化「数据不动」双根因修复 + ghost 剔除 — 未提交未发版）

> 2026-10-30 真机排查：面板能渲染但 tok/s / 累计 token 恒 0。三个根因两修一记录。

- **usageInjection 缺省 off（配置根因）**：`gateway.ts` 的 `usageInjection` 缺省
  `'off'`，挂载配置从未启用 ⇒ 流式请求不注入 `stream_options.include_usage` ⇒ GLM
  不回 usage chunk。已实测 GLM coding 端点支持（末 chunk 附 usage，
  `prompt_tokens_details.cached_tokens` 走 `openai-details` 档识别）。修：cordis.patch.yml
  顶层加 `usageInjection: auto`（⚠️ **顶层键**，`parseConfig` 读 `raw['usageInjection']`，
  放 `gateway:` 块内被静默忽略——首次修复即栽此坑）。
- **proxy.ts SSE 收口丢 usage（接线根因，主凶）**：`upRes.on('end')` 构造
  ForwardResultDetail 时 `canonical` 只由**非流式 JSON body** 分支赋值，
  `usagePresent = canonical !== null` 对流式请求恒 false——`SseTap` 逐帧
  mergeUsage(MAX) 合并出的 `tap.canonical`（`finish()` 已 flush 并挂 `detail.tap`）
  从未被消费 ⇒ 真实流量（全部流式）usage 恒 absent ⇒ 身份台账 tokens 恒 0 ⇒
  面板 tok/s / 累计 token / 图表黄线全零。修：SSE 收口取 `tap.canonical/tap.vendor`。
- **ghost 会话剔除 wire（性能债）**：sessions 源把全部历史会话作 ghost 行发上 wire
  （实测 641 行里 637 行 ghost，全量帧 256KB、每条 SSE 新连接连发两帧、delta 引擎
  每秒全量 JSON 指纹），而客户端 v0.13.0 起一律不显示已结束会话。修：壳层
  `sessions()` 只发非 ghost 行（children 统计仍用全量 records）。
- **遗留（记录在案）**：会话行 `sess:<uuid>` 与身份键 `pfx:<hash>` 键空间不相交 ⇒
  会话卡片级 token 仍为 0（数据在聚合 KPI 与身份档可见）。`identityOf` 已支持
  `x-deepseek-harness-session-id`（hdr: 档），但 pi-ai provider 走 baseURL 直连网关
  不带会话头——需上游在 provider 请求层带会话元数据，插件层无法干净修复。

## 0.14.0（「网关未运行」假警修复 + 设置页大扩充：全可输入化 + 运行时调参 — 未提交未发版）

> 未发布。两个真机痛点直击：① 面板「处理器」卡恒显「网关未运行」假警（网关明明在跑）；
> ② 设置页选项太少、档位写死。wire 全部 additive。

- **「网关未运行」假警根修（normalize 形状接线 bug）**：真机 `/scheduler/stats` 的
  upstreams 嵌在 `scheduler.upstreams`（statsSnapshot 分组壳）且 `sem` 是**数字**
  （`sem: 4`，快照层已摊平 `u.sem.current`）——v0.13.0 归一化只读顶层 `upstreams`
  且只认 `sem: {current}` 对象 ⇒ upstreams 恒空 ⇒ `slotCap` 恒 0 ⇒ 面板「网关未运行
  ——无核心可显示」假警（`/agentos/status` 的 `gatewayEnabled:true` 与面板显示打架，
  用户困惑「我启动了啊」）。修：`normalizeSchedulerStats` 两级回退（顶层优先，缺席读
  `scheduler.*`）+ `sem` 数字/对象双形状收；`/agentos/tasks` 的 totals自此带出真实
  核数/队列/上游视图。测试补真机形状回归（嵌套 + 数字 sem）。
- **设置页大扩充（lib/client.js）——「能输入的不要写死」**：
  - 原 5 项全部**自由输入化**（clamp 收敛，非法回缺省）：tok/s 统计窗口 1–600s、
    图表历史 30–3600s、核心列数 0(自动)–16。
  - 新增本地自定义项（localStorage `dsh-plugin-agentos.settings.v1` 同键扩容）：
    采样间隔 250–5000ms、控制面轮询 5–120s、界面缩放 80–150%、tok/s 小数位 0–2、
    **强调色**（color picker，状态点/占用率/开关/tab 高亮/核心填充全跟随——CSS 变量
    `--agtm-accent` 族注入面板根）、图表高度 60–300px、利用率面积/tok/s 折线/网格线
    三组显隐、**概览 KPI 五卡逐卡显隐**、调度队列卡显隐、核心填充模式（按 tok/s 相对
    峰值 / 忙即满格）、身份档折叠区默认展开（持久化）。
  - **运行时调参组（新）**：面板直接热切网关——全局 RPM、队列截止模式 fixed/adaptive、
    high 优预留槽开关、park 水位门 0.05–1、全局/单身份日限额（加权 token，0=不限）；
    显式「应用」键 + Enter，回执行（最近动作行）+ 现值回显（读 `/agentos/status` 新
    `runtime` 段）。语义与 HTTP `/scheduler/admin/config` 一致：运行时生效、不回写
    profile 配置，重启回配置文件值。
- **宿主配套（v0.14.0 桥）**：
  - `StartedGateway.adminApply/adminSnapshot`（primary 态）：进程内直调 admin applier
    注册表——挂载态缺省不配 `adminToken`，HTTP admin 401 不可用，面板调参走此桥免
    HTTP 免 token（ADMIN_CONFIG 审计行 `via:'shell-bridge'`）。
  - `scheduler.adminConfigSnapshot()` 加 `rpm` 现值（首个未覆盖桶 snapshot().rate×60）。
  - tasks 动作面新增 `admin-set`（key=白名单键；预算两键壳层 `BudgetManager.setLimits`
    直调，调度键经 `adminApply` 桥）；wire `TaskActionRequest` 加 `value?: unknown`。
  - `/agentos/status` 新 `runtime` 段（additive）：rpm/queueDeadlineMode/
    reserveSlotForHigh/queueFullRatio + budget 两限额现值。
  - 客户端采样器/轮询定时器随设置重建（sampleMs/pollSec 独立 effect）；postAction/act
    支持 value + 动作回执 note。

## 0.13.0（可视化重设计批：CPU 核心矩阵 + tok/s 速率引擎 + 设置页 + identities 接线修复 — 未提交未发版）

> 未发布。面板推倒重设计（Windows 任务管理器隐喻）；wire 全部 additive 不破坏旧客户端。
> 回归 node:test **739** 全绿（0.12.0 WIP 基线 729 → +10）+ selfcheck 15 + smoke 29 + shellcheck 21。

- **空白面板事故修复（2026-10-26 真机，headless 克隆 + 浏览器自动化定位）**：`mergeFrame`
  的 `applyFull`/`applyDelta` 返回裸三字段新对象，把组件本地状态（tab/settings 等）剥掉——
  SSE 全量帧到达（<1s）后 tab 变 undefined → 落进设置分支 → `settings.rateWindow` TypeError
  → `slot entry crashed in 'sidebar.right.pane.tab'` → 面板空白（v0.12.0 埋雷：剥掉的
  filter/showGhost 仅轻症；v0.13.0 的 tab 分支踩中）。修：① 帧合并 `Object.assign({}, data, …)`
  保留非 wire 字段（回归测试锁死，全量/差量各一）；② 纵深防御——`tab`/`settings` 缺失一律回
  缺省（renderSettings/sample/tabs/分支链全量替换）；③ 教训：组件冒烟 shim **每次渲染必须重置
  hook 指针**，否则读错槽位漏报（本次冒烟首跑即栽在这）。

- **面板三 tab 重设计（lib/client.js 推倒重写）**：
  - **概览**：KPI 行（聚合 tok/s 大字 + 核心占用率% + 在途/排队/活跃会话）+ **处理器卡**
    （核心矩阵——每核 = 网关并发信号量一个 slot，忙/闲填充 + 绑定会话 + 该会话 tok/s 填充位；
    AIMD 降容/扩容徽章，扩容核虚线边）+ **利用率滚动图**（canvas 双轴：核心占用率面积 +
    tok/s 折线，1s 采样，60/120/300s 窗口）+ **调度队列卡**（high/normal/batch 三队列深度）+
    prefix/route 身份档折叠区（保留）。
  - **会话**：活跃四态过滤 chips（运行中/就绪/挂起/阻塞）+ 卡片（增 per-会话 tok/s 实时速率 +
    累计 token）；**已归档（ghost）会话一律不显示**——v0.13.0 用户拍板移除「已结束」开关与
    chips，历史会话不进任何视图（`filterRows` ghost 无条件挡掉）。
  - **设置**（新页面，localStorage 持久化 `dsh-plugin-agentos.settings.v1`）：
    外观与采样（tok/s 统计窗口 5/10/30s、图表历史 60/120/300s、核心列数 自动/4/6/8、动画开关）
    + 运行时开关（网关开关行 + 七子模块 chips，自头部/主视图移入）+ 处理器信息（配置并发/
    AIMD 区间/上游数/网关模式/端口/版本——只读；改并发需改 profile 配置重启，无热切键）。
- **tok/s 数据链（宿主→客户端）**：
  - wire additive：`TaskRow.tokensTotal`（身份台账 input+output 运行时累计；缓存读写不计），
    `totals.queues`（三队列合计）+ `totals.upstreams`（per-upstream busy/sem/queues 视图）。
  - 客户端 `createRateEngine` 滑动窗口差分（平峰样本入环保时间前进、累计回退重立基线防负
    贡献、5×窗口未见回收）+ `createHistory` 历史环 + `planCores` 核心分配（busy = slotUsed
    真实口径——console job 不占 LLM slot；态权重序铺核）；速率/历史全客户端，宿主不做速率统计。
  - `/agentos/status` additive 增 `gatewayConfig`（concurrency/minConcurrency/maxConcurrency/
    mode/port/upstreams）——设置页处理器信息数据源。
- **identities 接线 bug 修复（v0.7.0 重建以来）**：壳层此前把 `/scheduler/stats` 原样透传聚合层，
  而端点顶层 `identities` 是台账快照 `{modes, top, tracked}` **不是** Record ⇒ per-row 在途/排队
  恒 0（会话「就绪/运行中」流量信号失真）。新增 `src/taskmgr/normalize.ts` 归一化（top[] 摊平
  Record + 带出 identityTokens；Record 旧形状兼容；缺字段/类型漂移全收敛不抛；台账保留键
  modes/tracked 不当身份键）。
- 测试：client 5 新用例（设置纯函数/速率引擎/历史环/核心规划/速率人读+旧 wire 防御）+
  normalize 4 新用例 + taskmgr-core/route totals 形状更新（+identityTokens 用例）；版本三件套
  0.13.0（gateway.ts VERSION 自 0.11.1 直升，补 0.12.0 未升的欠账）。

## 0.12.0（WIP：可视化任务管理器 + 网关/子模块开关 + 可视化批·人类适用性 — 未提交未发版）

> 未发布。含 2026-10-25 guide 数组契约启动事故修复（guide 单对象 → 数组，0.2.1-rc.3 实测
> 契约；三注册口逐口 try/catch fail-open）。gateway.ts VERSION 三件套补升随批 A' 收口。

- **可视化任务管理器修通**：两步注册 sidebar tab（类型定义 + keyed slot）+ guide 入场框 +
  conversation.input.left chip 一键 openTab（0.7.0 版注册进 keyed slot 但 key 自造且从未注册
  tab 类型定义 = 从不渲染）。
- **网关开/关**：`StartedGateway.setEnabled` 原生开关 + 503 `GATEWAY_DISABLED` + admin 热切键
  `gateway.enabled`；**子模块开关板**：`src/modules.ts` 七模块独立启停，持久化
  `<logDir>/agentos-modules.json`，面板四动作 `gateway-on|off` / `module-on|off`。
- **可视化批·人类适用性（2026-10-25）**：
  - **数据面**：wire additive 加 `TaskRow.title/workspace`（seed 透传，prefix/route 恒 null）。
    标题 = `session/title` 事件折叠（v4 header 无 title 字段——旧 `header.title` 恒缺失是
    面板全是 `#id8` 的根因），壳层 `readTitleSnapshots` 批量取 + 60s TTL 缓存（含负缓存防
    无题会话每 tick 重折）+ 单批 32 上限 + 只折活跃候选（live agent / record.live）+ 整体
    fail-open；工作区 = `header.cwd`（fork 继承）。
  - **状态细分**：客户端 `sessionState` 五态 阻塞(红灯)>运行中(在途>0/running)>就绪(排队>0
    且在途=0)>挂起(live 空闲)>已结束(ghost)；**默认只看活跃**——历史归档会话不再淹没面板；
    状态过滤 chips 单态细看 / 附显已结束；排序按态权重；prefix/route 档归底部折叠区。
  - **卡片化渲染**：态 chip + 标题 + 阻塞徽章 / 工作区徽章(tooltip 全路径) + 短会话 id
    (`#前8位`，标题之后) + 子代理数 / 在途·排队·slot条·内存条·最近token / 动作按钮；
    替代 10 列窄栏表格；空态按过滤态给文案。
  - 测试：client 4 新用例（五态映射/过滤/排序/人读纯函数）+ taskmgr-core 1 新用例
    （title/workspace 透传）+ guide 契约断言修为数组形（0.11.1 单对象断言系 WIP 遗留）；
    回归 node:test **729** 全绿 + selfcheck 15 + shellcheck 21 + smoke 29。

## 0.11.1（登记簿收官批：文档定版 ③⑤⑩⑫⑬⑮⑳㉑㉒ + 配置口接线 ⑰⑱⑲ — v0.10.0 审计 22 条全清）

> 两线并行（文档批独占 DESIGN.md/docs/，代码批独占 src/tests/scripts/），主会话集成收口。
> 回归 selfcheck 15 + smoke 29 + shellcheck 21 + node:test **714 全绿**（0.11.0 基线 700 → +14）。

- **文档定版批**：③ Gate1 尝试数语义**定版=以实现为准**（`gate1MaxAttempts` = Gate1 域总尝试
  上限，非「重试次数」；§5.12/§5.13/§14/附录 A 统一改写；E11 格 7「mock received=3」判据相容
  不改）；⑤ §14.3 热更矩阵**收窄定版**（admin 封顶 6 键 = 内置 4 + 预算 2，扩面走 §29.4-16
  seam 逐键立项——热更面=验收面，收窄安全侧）；⑩ `gateway.standalone` **降级定版** = CLI
  自托管形态、插件侧无开关（§12.3/§13/§30/§31 全文统一，不留「待实现开关」）；⑫ §14 全表 TS
  键面收尾（`maxResponseBytes` 键行 + 常量值速查段，全部抄自 src 实值）；⑬ 回声键=identity
  定版（不采纳体哈希）、⑮ 顶层→池级无继承链、⑳ adaptive ahead=全队长方向保守（改「队长+busy」
  待 E15 数据）、㉑㉒ 布局数字勘误。
- **配置口接线批（+14 用例）**：⑰ `usageInjection`（顶层 `'auto'|'off'`，缺省 `'off'` 零变化；
  'auto' = 流式请求白名单注入 `stream_options.include_usage`，三守卫复用 `proxy.injectUsage`，
  指纹/转发一致用注入后 body——注入仅流式、dedup 仅非流式，域不相交）；⑱ `identity.mode`
  （`'auto'|'explicit'|'header'|'prefix'`，缺省 `'auto'` 三档择优逐位不变；单档强制该档缺席退化
  rt 档，⚠ 塌缩提示已入 DESIGN §14.1）；⑲ `X-AgentOS-Role` 头最小消费（透传记录进 REQUEST
  审计行 `role` 旁注，无头零变化，不改调度行为）。三键均 normalizeConfig 表驱动 + 非法值
  warnConfig 响亮忽略不拒启；selfcheck 键集表同步。
- **登记簿终态**：v0.10.0 审计 22 条**全部销账**（高①②=0.11.0；中④⑦⑧⑪=0.11.0、③⑤⑩=本批；
  低 9 条=本批）；壳层 AuditLog 落盘路径勘误为唯一保留项（待 stats.ts 构造语义批）。

## 0.11.0（三线并行批合入：高-1 流式透传红线 + 高-2 调度核集成路径 + 中批 ④⑦⑧⑪）

> 架构师切分三专项批并行实现（文件面互斥 + types.ts 错峰调度），主会话集成收口。
> 回归 selfcheck 15 + smoke 29 + shellcheck 21 + node:test **700 全绿**（0.10.1 基线 675 → +25，
> 含 poolpersist B2 一次已核实的 debounce 计时环境 flake，单跑 17/17 绿，非批次引入）。
> **两份登记簿高严重度欠账（①②）本批全部清零**。

- **高-1 流式透传红线（拍板方向：isSse 真 pipe + 字节上限，6 用例）**：`forwardOnce` 双形态——
  isSse+2xx+onChunk 逐块 pipe（首字节=上游首块、不落内存、piped 后不可 Gate1 重试、断流=Gate2
  流内 PRIMITIVE_BROKEN 单帧；超限 destroy 上游 + 流内 KILLED_OVERSIZE 中止帧 + [DONE]，码头
  不可回补故机器口径走审计行）；非 SSE 逐位旧行为；`gateway.maxResponseBytes` 缺省 50MB、
  非法 warnConfig 响亮忽略；`ERROR_CONTRACT.KILLED_OVERSIZE=502`/无 Retry-After/retryable=false；
  AIMD 归因 gate2-broken 不喂拥塞通道；修 settled 后 destroy 二次附帧 bug；DESIGN §5.2/§18 +
  e-gates.md E7 双口径回写。
- **高-2 调度核集成路径（死代码复活，4 用例）**：网关准入 race 删除、排队超时裁决交还调度核
  watchdog——QUEUE_TIMEOUT（自适应 deadline 触顶）与 ADMISSION_TIMEOUT（T1 硬顶）经 acquire
  拒绝帧真实可达（ADMISSION_TIMEOUT 补 Retry-After=1000ms 兑现 §5.12 契约）；echo 记入随调度核
  `timeout()` 统一路径生效（同身份重发提级 e2e）；`deadlineMs` 双义键拆分：`gateway.queueHardCapMs`
  （T1 准入硬顶，缺省 600000，机检 ≥ admissionTimeoutMs 拒启）/ `gateway.watchdogMs`（T2 在途
  看门狗，缺省 600000；per-upstream killAfterMs 覆盖），旧键兼容映射两键 + 响亮告警；
  **E11 定版**：格 2 = 503 ADMISSION_TIMEOUT + Retry-After（豁免窗内件可能先收 QUEUE_TIMEOUT，
  主判据 ADMISSION_TIMEOUT）；格 4 `CIRCUIT_OPEN` 行定版回收（open 排队不转发，不新造 throw 路径）。
- **中批 ④⑦⑧⑪（13 用例）**：④ per-upstream `baseConcurrency`/`killAfterMs`/`drainMs` 进
  normalizeConfig 并真实消费（AIMD 起点 / watchdog 回退 watchdogMs / 停机窗 max(全局,各值)；
  非法/越界响亮忽略回退全局，绝不拒启）；⑦ `queuedSamples` 接上——`statsSnapshot.queue
  {samples,p50Ms,p95Ms}`（SelfHealth 同式）+ `/scheduler/stats` 顶层直读 + REQUEST 审计行补
  priority（全行）/queuedMs（acquire 后）；⑧ `gateway.minConcurrency`（缺省 1）/`maxConcurrency`
  （缺省派生 max(2,2×C)）配置化，**拍板 min>max 拒启**（机检⑤）；⑪ status 增 `doctor.toolNames`
  注册清单视图（不去重——重复即信号），D1b 去退化（视图缺席 FAIL；collision 判据更替为
  duplicate+missing，自回显必含已知名单故旧判据恒误报）。
- **文档与配套**：e-series-device-checklist.md 格 2/格 4 判据定版同步；smoke D 场景 hangMs
  1500→4000（豁免窗下原值卡界）；selfcheck 增新键缺省/映射/机检断言。

## 0.10.1（真机验收修正批：E11/E14 判据修正 + 晚激活兼容 + E15 影子开窗）

> 2026-10-21 真机首跑（desktop E 门验收）暴露的判据与时序问题修正 + E15 影子采集开窗。
> 回归 selfcheck 15 + smoke 29 + shellcheck 21 + node:test **675 全绿**（0.10.0 基线 672 → +3）。

- **晚激活兼容（真机修正 E14 D1/D2 404 根因）**：desktop 启动时序下宿主服务
  （webServer/tools/systemPrompt/…）可能晚于本壳激活，apply 时刻 `ctx.get` 得 undefined
  时「缺席」与「尚未到场」不可区分。`HostContext` 增可选 `inject`（deps 全可用后回调
  一次，服务恒缺席则回调不执行——不炸宿主）；读取型用途改惰性 getter（用时现取），
  急挂型用途（工具注册/路由挂载/纪律段/status 路由）统一走 `mountOnService`：已在则
  立即挂、缺席则 `ctx.inject` 等到场再挂、真缺席维持跳过（§12.4 fail-open 语义不变；
  一次性挂载，服务重建交宿主重载；inject 不可访问/被拒时响亮 stderr 并维持不挂）。
- **E11 判据修正（死契约行回收，docs/e-gates.md）**：格 2 判据改 503 QUEUE_TIMEOUT +
  Retry-After（normalizeConfig 强制 `deadlineMs ≥ admissionTimeoutMs`，§5.2 机检下
  ADMISSION_TIMEOUT 出场窗结构性不存在——原「意外格」注记不成立）；格 4 依 §5.7 定版
  「open 排队不转发、fail-closed 于上游 / fail-open 于用户」改判 503 QUEUE_TIMEOUT +
  「open 窗内 mock ≈0」实证（全树无 throw CIRCUIT_OPEN 路径）。`CIRCUIT_OPEN` /
  `ADMISSION_TIMEOUT` 两条死契约行的回收/实现取舍归高-2 专项批仲裁。
- **E14 doctor 双基址**：`--base` 改指宿主 webServer（desktop = GUI 端口，D1/D2 的
  `/agentos/*` 路由在宿主侧）、`--gateway-base`（缺省 8391）指插件网关（D3
  `/scheduler/stats`）；旧单基址形态在 desktop 上 D1/D2 恒 404。D2 改按 status
  `subsystems.taskmgr.auth` 自报判定，匿名 200 不再误判 FAIL。
- **E15 影子开窗**：新增 `scripts/shadow-capture.mjs`（shadow-profile.json 单拍幂等
  采样器，60s 一拍由 schtasks 调度，`--keep` 滚动保留，源缺席静默容忍）；挂载态
  cordis.patch.yml 显式配 `logDir`（审计/台账/shadow 快照统一落盘，缺省纯内存时
  影子序列无从采样）。
- **版本勘误沿用登记**：VERSION 文件三件套本批随批升 0.10.0 → 0.10.1。

## 0.10.0（预算限额进配置 + sentinel 数据源修复：对照审计首批 + 登记项①清零）

> 子智能体 C（worktree feat/budget-limits）+ 架构师契约桩预提交（master=5361233：
> setLimits / registerAdminApplier seam / parseBudgetLimits / admin 路由白名单文案动态化）
> + 文档与版本收口。本批同时完成 **DESIGN v2.3 ↔ src/ 全量对照审计**（22 条欠账：高×2/
> 中×9/低×11），修 4 条、登记其余（登记簿见 设计说明.md v0.10.0 节）。回归 selfcheck 15 +
> smoke 29 + shellcheck 17 + node:test **672 全绿**（0.9.0 基线 643 → +29）。

- **预算限额进配置（v0.9.0 登记项①清零，25 用例）**：顶层 `budget.{dayLimitTokens,taskLimitTokens,weights}`
  （`parseBudgetLimits` 非法值响亮忽略不拒启、显式 null = 显式关、`'1'` 不做字符串数字化）
  → BudgetManager 构造直传；**persistPath = logDir/budget-day.json 自动接线**（「重启清账
  绕限额」旁路关闭）；admin 热切两键 `budget.dayLimitTokens`/`budget.taskLimitTokens`
  （`StartedGateway.registerAdminApplier` seam + `budgetAdminIo`，与 budgetEnforce 解耦
  恒注册——影子态即 E15 调参通道；非法值 207 逐键拒绝原值不变）；`BudgetManager.setLimits`
  （只改限额不触碰状态机：降额不回溯闩锁、升额不解除 pause、trips 不清、权重刻意不在
  seam、热切值不落盘）；status 视图加 `budget.persist` 字段。**超限行为拍板：暂停准入
  单路（「降 batch」不做）**。
- **sentinel loop-lag 静默失效修复（4 用例）**：旧实现读不存在的 `/scheduler/self` 恒
  unknown → E8 阈值告警永不出；改读 health 端点 `self.p95`（`createLoopLagCheck` 工厂 +
  fetch 注入 seam，`LOOP_LAG_P95_MAX_MS=250`），取不到数不误报口径原样。
- **影子告警可测化**：内联闭包提取为 `createShadowBudgetCheck` 导出工厂（接线行为逐位
  不变，注入时钟直驱单测）。
- **文档勘误**：DESIGN §5.3（预算/台账全档照记 = E15 影子期有意偏差，收窄留 P3）/§11+
  §24.4-C9（`/scheduler/self` 口径统一）/§14.1（预算键条目 + TS 键面勘误横幅）/§29.4-2
  （限额进配置定版注 + 超限拍板）；retry.ts/errors.ts 尝试数语义注释（TS 实况：
  gate1MaxAttempts = Gate1 域**总尝试上限**，非「重试次数」——行为统一连 E11 格7 判据
  属登记项）；events.ts/shadow-report.ts 两处「两态」旧注释改三态；cordis.patch.yml 预算
  配置说明注释块（config 块本身零改动）。
- **已知勘误登记**：VERSION 文件 v0.9.0 发版时漏升（0.8.0 → 本批直跳 0.10.0）；壳层
  AuditLog 实际落盘 `<logDir>/agentos-shell.ndjson/scheduler.ndjson`（目录名带后缀的既有
  怪相——语义无害但与文档「独立文件」不符，修法动 stats.ts 构造语义待拍板，见
  docs/budget-limits-notes.md §7）。

## 0.9.0（§19 三态协调 + E15 序列聚合 + 预算 enforce：登记项清零批）

> 三并行子智能体（worktree 隔离：feat/rt3-gateway / feat/shadow-seq / feat/budget-enforce）
> + 架构师契约桩预提交（master=da01456）与 A→B→C 合并，每支全量回归。v0.8.0 批登记的
> 四项「仍缺」**全部清零**，代码侧自此无已知欠账。回归 selfcheck 15 + smoke 29 +
> shellcheck 17 + node:test **643 全绿**（0.8.0 基线 607 → +36）。

- **§19/§5.12 Retry-After 三态协调（Agent A，12 用例）**：`absorb429()` 重写三态决策器
  （预算内 absorb → 预算耗尽且水位 <`gateway.queueFullRatio`(缺省 0.9) 时 **park**
  （`clamp(上游头,500ms,30s)`，无头 500ms 地板）→ 水位满才 passthrough，surfaced
  Retry-After = max(上游头, 熔断剩余冷却)）；`pump()` 子队列队首冷却门（`item.notBefore`
  整条跳过原序保留，starve/DRR 零扰动，deadline/T1 照兜底）；`circuitRemainingMs()`
  accessor；`gateway.queueMax`/`queueFullRatio` 可配 + admin 热切 applier；status429
  事件 parked 态 + 真实归因域；B3 台账/statsSnapshot 三态计数。**T1 重入不重置修正**：
  旧码逐轮 `Date.now()` 重置到达时间拉长 T1（实现 bug），改 `firstArrivalTs` 一次捕获
  + 准入 race 按剩余预算——设计正确化，既有断言零调整。shadow 永不 park（显式拍板）。
- **E15 dump 序列聚合机检（Agent B，13 用例）**：`aggregateShadowDumps`（重启三信号
  分段/validSamples 序列 max/peakWindows 高峰拍保守累计——永不虚报/gap 只报告不否决/
  乱序稳定排序/同拍折叠）+ `judgeShadowSequence`（序列版判据，阈值复用缺省）+
  `readShadowDumpSequence`（io 注入 fail-open）+ `scripts/shadow-judge.mjs` CLI
  （exit 0 达标 / 1 不达标 / 2 用法错，E15 真机门机判操作面）。
- **§29.4-2 预算准入 enforce（Agent C，11 用例）**：`budgetEnforce` 开关（**缺省 false=
  影子，行为零变化**）→ `setAdmissionGate` 注入网关准入前单次裁决；拦截 = 503
  `BUDGET_BLOCKED` 契约帧（Retry-After=本地日切剩余）+ BUDGET_BLOCK 审计行；
  fail-open 双保险（gate 抛错/返回 undefined 一律放行）；dispose 链先拆闸再停网关。
  注意：壳层 BudgetManager 尚未接限额配置（limit=null 恒放行），开关 on 也不实际拦截，
  限额进配置属后续批。
- **文档**：DESIGN 管理面端点旧口径勘误（无 `/scheduler/self`、drain=`/drain`）、
  §30-P2「三态未回树」回写、§27-E15/§29.4-2 注记；设计说明 v0.9.0 批次映射 +
  登记项清账。

## 0.8.0（P2 调度核恢复 + E15 影子工具链 + 小件收口：审计清单清零批）

> 三并行子智能体（worktree 隔离：feat/p2-sched-core / feat/e15-shadow-kit / feat/small-items）
> + 架构师契约桩预提交（master=e64b471）与 A→B→C 合并。审计（v0.7.1 批）揪出的
> 「横幅外静默丢失件」与可预制残留清单**全部清零**。回归 selfcheck 15 + smoke 29 +
> shellcheck 17 + node:test **607 全绿**（0.7.1 基线 521 → +86：sched 32 / shadow 25 / 小件 29）。

- **P2 调度核恢复（Agent A，32 用例/约 90 断言）**：`src/scheduler.ts`——
  ①`waiveExtensionMs()` 精细豁免（adaptive 态：位置感知 × 在途 E[service] 剩余，
  豁免一次；fixed 态保持 P1 +1000ms 逐字节不变——对照开关缺省 fixed 行为零变化；
  **T1 封顶键定案 = `deadlineMs`**，normalizeConfig 机检 deadlineMs ≥
  admissionTimeoutMs 同源语义）；②`reserveSlotForHigh`（§18 starve 扣留：starveArmed
  先于 pickNext 采样、非 high 候选扣留改放 high 队首；缺省 false）；③
  `identityDispatchSnapshot()`（`prio|mode|identityKey` 键 1024 上限，进
  statsSnapshot.identityDispatch）；④`registerAdminAppliers(map)` 三 applier
  （rpm/queueDeadlineMode 热切/reserveSlotForHigh，非法值 throw）——§29.4-16
  /scheduler/admin/config 路由从桩变活；⑤测试 seam 加法：`now()` 时钟注入贯通
  Unit→TokenBucket、`onTick` 转公开、`Unit` 导出、`adminConfigSnapshot()` 只读面；
  tests/sched 32 用例（DRR 前缀类/echo 提级/absorb429 三态语义/watchdog/T1 边界/
  adaptive 豁免恰一次/扣留/热切）。**遗留**：§19 网关侧 Retry-After 三态协调
  （park/水位）仍未回树，DESIGN §30 已登记随 M7 校准批次补。
- **E15 影子工具链（Agent B，25 用例）**：`src/gateway/shadow-report.ts`——
  `judgeShadowSampleSize` 判据器（≥200 有效样本 + ≥20 高峰窗；**fan-out≥4 按直方桶
  语义定案 `'5-9'+'10+'` 保守读法，永不虚报**）+ `suggestConfigTuning` §14 回写建议器
  （只生成不回写）+ `summarizeShadowBaseline`（流式占比 + 429 三态聚合）+
  `startShadowProfileDumping`（logDir/shadow-profile.json temp+rename 原子落盘，
  影子态才挂、enforce 恒零开销、dispose 收停、fail-open）。**遗留**：status429 事件
  契约仅 absorbed/passthrough 两态（park 只在调度核内），3–7 天累计判据需对 dump
  序列聚合（E15 行已注记）。
- **小件收口（Agent C，29 用例）**：①budget.check 影子闸门（src/index.ts 三桥处
  admit/usage 两点，只告警不拦截：bus `budget/near-limit` + 壳层独立
  `agentos-shell.ndjson` 的 BUDGET_WARN 行；超限上升沿一次，日切复位；限额缺省
  null 零输出；fail-open）——**enforce 拦截闸门仍归 E15 校准**；②/agentos/status
  subsystems 补 budget snapshot 与 ledger reconcile 合计视图（段内加字段）；③
  sentinel instanceCount 恒真桩 → 真核对（探活 127.0.0.1:port/__agentos/health，
  失败=无法判定不误报；本壳 client 态且应答 plugin 吻合 = 第二实例红灯）；④缺失
  专测补齐（AuditLog 批量/背压/行种 + injectUsage F2 红线白名单 + instance-probe）；
  ⑤文档措辞对齐实况（DESIGN「文件锁」→「探活仲裁」4 处、§11 鉴权口径、设计说明
  tests/p25·p5c 勘误注）。
- **已知问题（环境级，复跑即绿）**：高并行 node:test 下偶发 runner IPC 反序列化错
  与 poolpersist B2 tmpdir 竞态（基线树亦复现，非本批引入）。

## 0.7.1（真机门前置修复批：挂载态三连 + E 系执行套件 + 错误契约统一）

> 本批不新增内核能力，全部砸在「真机门到得了」上——审计 + 知识库双路独立复核
> 发现 v0.7.0 之前的 agentos **在 desktop 上从未真正挂载/加载过**（所有「等用户
> 重启」的前提底下还有三层前置缺失），本批一次修平，并交付 E11–E14/M3/M8-live
> 的可执行套件。回归 selfcheck 15 + smoke 29 + shellcheck 17 + node:test 521 全绿
> （0.7.0 基线 467 → +54：e-gates kit）。

- **挂载态三连修（审计 B 双证）**：①desktop profile `dsh.profile.bundles` 补
  `dsh-plugin-agentos`（原 8 项无它——`dependencies`+`node_modules` 在场 ≠ 宿主
  加载；旁证 2026-10-11 crash log 曾以旧名 `dsh-plugin-agentos-ts` 挂载、更名后
  未回挂；`dsh-plugin-context-trim` 同缺同批补入，E14 门控验收依赖它）；
  ②package.json `files` 白名单补 `lib/`——`file:` 打包挂载此前根本不带
  `lib/client.js`；③package.json 补 `exports["./client"]` +
  `dsh.client.platform: "web"`——官方 client-modules 机制的入口声明（KB
  `client-modules.md` + crash log 双证），缺它客户端半边是死代码。
- **错误契约统一（cell-7 裁决）**：DESIGN §5.12 补「Gate1 耗尽的返回形态」定版注
  （2026-10-15）——持续 5xx 打满 Gate1 = **末个上游 5xx 原样透传**（返回形态，
  保留上游错误体；冻结契约表本无 Gate1 耗尽行，「502 GATE1_EXHAUSTED」是实现内部
  表衍生的幻影预期），抛出形态（传输层耗尽）才发 502 帧。实现侧：
  `ERROR_CONTRACT.GATE1_EXHAUSTED` 504→502（原为死元数据，运行时
  `FRAME_STATUS` 一直是 502）、`FRAME_STATUS.PRIMITIVE_BROKEN` 500→502 对齐
  §6.4「记账按 502 归档」；E 系执行单格 7 同步。
- **E 系真机门执行套件（子智能体 C，feat/e-gates-kit 三提交合并，+2844 行）**：
  `scripts/e-gates/`——preflight（挂载副本四连/key ref 探测/8391 探活/mock 在位）、
  e11-cell（八格装配器：自动起 mock+standalone 网关、自动驱动流量、mock 自报+
  审计采集、四元组进 worksheet；端口 8397 避单例探活；格 1/8 dedup 规避、格 2
  deadline 收窗、格 7 返回形态定版）、e14-doctor（/agentos/status doctor+tasks
  路由 Bearer 探活+stats 视图）、m3-m8-pack（JSON 形态切换包生成器，YAML 实况走
  手工定制包 `docs/m3-m8-live-pack.md`）+ `lib/` 四共享模块 +
  `tests/e-gates/` 54 用例 + `docs/e-gates.md`（与执行单逐节映射）。
- **key 引用定案**：挂载 patch `apiKeyEnv` GLM_API_KEY→`ZAI_CODING_CN_API_KEY`
  （该 ref 已在 `.credentials.yaml`，ctx.credentials 按请求解析；三候选 key 对
  coding/normal 端点探针均 200，选名实相符者，免设用户级环境变量）。
  preflight P2 同步为 ref 探测。
- **知识库笔记增补**：`docs/kb-integration-notes.md` 三条（dormant
  settings-driven posture / bundles 挂载事实 / client.js 官方入口硬约束）。
- **审计残留（归 v0.8.0 批次，本批不动）**：P2 静默丢失件（applyConfig 热校验/
  deadlineMode 对照开关+精细豁免/reserveSlotForHigh/identityDispatchSnapshot）、
  budget.check 准入闸门接线、sentinel instanceCount 真核对、scheduler 直接单测、
  E15 影子工具链。

## 0.7.0（P4/P6/P5 内核 + 壳后半总装批次：改名事故丢失件的第二批（收官批）重建）

> 背景接续 0.6.0：本批把勘误横幅所列的**全部剩余丢失件**一次重建完毕——P4 console、
> P6 mem、P5 taskmgr+客户端面板、C7 哨兵、AGENTS 纪律段、tools 壳后半、P8 壳层桥接。
> 三并行子智能体（git worktree 隔离：feat/p4-console / feat/p6-mem / feat/p5-taskmgr）
> + 架构师契约桩预提交与 buildSys 总接线。**回归 selfcheck 15 + smoke 29 + shellcheck 17
> + node:test 467 全绿**（0.6.0 基线 298 → +169：p4 36 / p6 38 / p5 67 / p5b 28）。
> 至此 §29/§30 勘误横幅所列丢失清单全部进树，「以仓库实际文件为准」与文档描述重新一致。

- **P4 console（Agent A，36 用例/228 断言）**：`src/console/`——host（§8.1 三模式/
  持久壳池 pwsh→powershell 候选回退/两段超时 taskkill→grace→/F/独立池
  CONSOLE_POOL_BUSY/F11 23h 保留/F12 归档互锁 probe+drain/会话级联 kill）+ text
  （UTF-8 流式解码/CP936 乱码启发式/tailLines）+ ledger（C8 shells.json 原子写/
  bootId 陈旧判定/reclaimOrphans 跨 boot 收割）。**实弹收获**：PS Base64 提交
  三层闭合少一括号即 MissingEndParenthesisInExpression 静默挂死（真进程测试当场
  抓获）；纯 cmdlet 不设 `$LASTEXITCODE`，哨兵回退 `$?` 两态。真机 E13-⑤/⑥ 待验。
- **P6 mem（Agent B，38 用例/238 断言）**：`src/mem/pool.ts` MemPool——§9.1 布局
  （swap/checkpoints P9 不建）+ §9.2 全 syscall 面（alloc/read/write/free/persist/
  share/retain/release/readShare/gc/gcSession/reclaimOrphans/stat/scratchJobsDir，
  全结构化返回）+ §9.3 P6 分期（配额 MEM_OOM 恰等额放行/write 增量 charge/生命周期
  GC/孤儿台账∪磁盘双对照/水位>90% 简化驱逐）+ E12-⑥ 逃逸三路白名单 + EBUSY 补偿
  删除队列 + pool.json temp+rename。加法式扩展：MEM_IO 码/addRef/diag。
- **P5 taskmgr + C7 + 纪律段 + 客户端面板（Agent C，67 用例/320 断言位）**：
  `src/taskmgr/`（redlight 单灯 10min TTL 惰性过期/aggregate 六源聚合 F5 三档/delta
  零流量差量/publisher 零定时器 tick 面/route 三路由——SSE 订阅先缓冲后全量按
  (ts,seq) 新鲜度补放、Bearer+`?token=` 双通道）+ `src/sentinel.ts` 填实（五项核对
  防抖/去重/恢复跨 stop）+ `src/discipline.ts` 填实（shadow 恒 null 锁死）+
  `lib/client.js` 免构建 ModuleLoader 面板（keyed slot key='agentos-taskmgr'/
  priority=424242 唯一值——同 key 同 priority 撞车=白屏教训；SSE 消费/F5 按钮规则/
  防御式 apply）。
- **架构师接线**：契约桩五件预提交（console/mem/taskmgr types + sentinel/discipline
  骨架）→ `normalizeConfig` 补 §14.1 mem/console 归一键（丢失批次指出的真机阻断
  隐患，selfcheck 键集机检同步）→ tools 壳后半三件（mem＿＊九工具/console＿＊两工具/
  steer 回投+归档互锁 wiring，tests/p5b 28 用例）→ 遗留小项（pool persist
  tmp+rename 原子写统一、affinityView 暴露 borrowed/borrowLimit）→ `index.ts` 壳 v2
  buildSys 总接线：网关事件三桥（八事件→AgentosBus gateway 频道；admission→ledger
  commit/usage→deliver+budget.record/left broken→break）、红灯判据（§29.4-18 sess:
  身份置红）、mem 池注册表（cwd 惰性建池+sessionId→cwd 学习表桥 jobsDirOf→
  scratchJobsDir）、任务管理器三路由+1s tick（无订阅者 5s 降频）、kill-subagent
  best-effort（中断/暂停准入 pending-E13 显式灰）、C7 哨兵 60s 挂载、纪律段 enforce
  注入、/agentos/status subsystems 视图。
- **真机门不变**：E11（P1.5 错误映射）/E12（mem）/E13（console+面板）/E14（共挂）
  等用户重启 desktop（挂载刷新三件套：删 profile 副本→pnpm install→自检）；
  M3/M8-live、E15 影子、P3（E16）照旧按序。

## 0.6.0（遥测层 + P8 数据内核重建批次：改名事故丢失件的第一批重建）

> 背景：2026-10-11 目录改名（dsh-plugin-agentos-ts → dsh-plugin-agentos）经 git-archive
> 迁移丢失旧仓 .git 及 15 个提交，恢复批次（0.5.0）只重建了网关主线；设计文档标记
> 「已落地」的遥测件与 P4–P8 内核实际不在树中（详见 DESIGN.md §29 勘误横幅）。本批按
> 幸存契约（docs/telemetry-notes.md 全文 + DESIGN §29.4）重建第一批，三并行子智能体
> （git worktree 隔离）+ 架构师接线；**回归 selfcheck 15 + smoke 29 + shellcheck 17 +
> node:test 298 全绿**（新增 145 用例：p2b 45 / p8 59 / p2e 39 + 架构接线 e2e 2）。

- **B4 usage 适配层（telemetry-notes §1，Agent A，58 断言）**：`src/gateway/usage-adapter.ts`
  实装 matchUsage 四档识别（deepseek-flat > anthropic > openai-details > openai-plain，
  扁平优先；DeepSeek input=miss 即 949=768+181 口径；OpenAI prompt 含 cached 取差；
  不可识别 → null 计 usage_absent）+ mergeUsage 逐字段 MAX（§17 SUM 双记反例）。
- **B3 身份台账（§3，Agent A，50 断言）**：`src/gateway/identity-ledger.ts`——
  admission/status429/usage 三事件记账（到达口径含背压拒）、inFlight 平衡封底、
  1024 lastSeen 驱逐、top-16、queuedProvider seam（scheduler 队列实时值注入）。
- **C10 缓存遥测（§4/§8，Agent A，72+47 断言）**：`src/gateway/cache-telemetry.ts`——
  BucketRing 30×10s 同槽跨期清零、token 加权三级命中率、样本判定不稀释、骤降
  sticky-self-clearing（CACHE_DROP_ALERT）、cache_migrate per-pool total+32 环形+
  池数 8 驱逐、CACHE_CHURN 滑窗去抖自恢复。
- **P8 数据内核（§29.4-1/2/4，Agent B，59 用例 244 断言）**：`src/events.ts`
  AgentosBus（7 频道/三态 pattern/512 重放环+since 补读/慢消费者隔离不反噬发布方）、
  `src/budget.ts` BudgetManager（日/任务双限额、§17 权重 cacheRead 0.1/cacheWrite 1.25、
  本地时区日切、flag/pause 上升沿恰一次、temp+rename 原子台账）、`src/reconcile.ts`
  DeliveryLedger（commit/deliver/break 三事实 append-only ndjson、崩溃残余 stale、
  per-upstream 对账报告、字段 id/t 对齐审计行可 join）。本批为独立内核（单测锁定），
  壳层事件桥接随后续批次接线。
- **去重窗口/容量探测/影子遥测（§29.4-14/§29.4-13/§9，Agent C，39 用例 163 断言）**：
  `src/gateway/dedup.ts`（2s 指纹窗、stream 恒放行、settle/fail 结算、DEDUP_LEADER_GONE
  不悬挂）、`src/gateway/capacity-probe.ts`（默认仅 GET /models 测 RTT，model+apiKey
  在场才发最小 chat 探 TTFT；绝不 throw；RTT P50→sem 经验映射）、
  `src/gateway/shadow-telemetry.ts`（fan-out 直方/前缀塌缩率/在途轨迹事件流重建 300 点/
  loop tax 直通；enforce 恒空剖面；绝不 setInterval）。
- **网关事件流 + 架构师接线**：`src/gateway/events.ts`（八事件类型映射 = P8 桥接契约 +
  同步分发/订阅方隔离）；scheduler 注入事件流（admission queued/admitted/timeout/
  backpressure/left + circuit 三态 diff + usage 恰一条/ok），release 增 ReleaseMeta
  （SchedulableRequest.id）；proxy SseTap offerUsage/canonical/vendor/simCache + 非流式
  2xx usage 旁路 + x-sim-cache 捕获；stats.ts AuditLog.followEvents（USAGE/CIRCUIT/
  CACHE_DROP_ALERT/CACHE_MIGRATE/CACHE_CHURN 行种，构造期直连消除首请求前盲窗）；
  gateway.ts 组装面：遥测消费者 attach + /scheduler/stats 顶层
  identities/identityModes/usage/cache/dedupHits/probes 段 + per-upstream .usage/.cache
  视图 + **去重窗口接入 runScheduled**（指纹=路由后成员+体哈希；leader 终态回放给
  follower，未结算 follower 最多等 admissionTimeoutMs 后自转发 fail-open）+ status429
  两态事件 + 容量探测 fire-and-forget（默认 off，只落 probes 视图+PROBE 审计行）+
  normalizeConfig 新增 cacheTelemetry/dedup/capacityProbe 三组键（selfcheck 键集机检同步）。
  **行为变更一处：smoke 场景 A 请求体逐条唯一化**（同体并发请求现被去重合并——特性语义，
  6 条同体请求只打上游 1 次）。
- **杂项**：`.gitattributes`（eol=lf）；dist/ 摘出版本库（.gitignore 自始排除，desktop
  file: 挂载消费磁盘态）；DESIGN.md §29/设计说明.md 加「改名事故丢失勘误」横幅；
  VERSION 0.4.2 → 0.6.0（health 端点）。

## 0.5.0（deferred 补齐批次：多 key 轮转 + work-steal 真实改派 + per-upstream 覆盖 + 多池持久化）

三并行子智能体（git worktree 隔离）+ 架构师接线，v0.4.0 批次遗留清单全部落地：

- **`src/keys.ts` KeyPool 多 key 故障轮转（§29.4-15，Agent A，26 用例 122 断言）**：
  `upstreams[].apiKeyEnvs: string[]` 多 env 名（归一口径 keys = apiKeyEnvs ?? [apiKeyEnv]，
  内联 apiKey 在场时单 key 优先）；只做故障轮转不做负载轮转——401/403 → key 永久停用
  （KEY_DISABLED）、429 → key 冷却 60s 并轮转首选（KEY_COOLDOWN/KEY_FAILOVER）、到点惰性
  复活（KEY_REVIVED）、全灭发 KEY_POOL_EXHAUSTED；网关侧接线：每转发前 `pick()`、401/403
  **同 slot 内换 key 重发**（Gate1 之外不重新排队，有界=可用 key 数，全换尽才透传给客户端）、
  429 喂 `onRateLimited`、**enforce 态有效并发 = min(AIMD sem, 可用 key 数)**
  （scheduler.setSemCap；shadow 态不封顶）；单 key upstream 逐位退化现状；审计/事件只带
  env 名绝不带 value；`/scheduler/stats` 新增 `keys` 视图（仅多 key upstream）。
- **work-steal 网关侧真实改派（§5.8.2/§5.8.3，Agent B，7 用例 98 断言端到端）**：
  `poolMgr.canSteal` 六守卫接入 runScheduled——batch 优先级 + `x-agentos-quality-tolerant: 1`
  + little 池拥堵 + 某 big 池全员队空 + 借用额度 < max(1, floor(workStealMaxShare×C_big))；
  先验目标可转发性后占额度（杜绝「借而不改」）；borrow 持续整个逻辑请求生命周期（429 吸收
  重排队同步复得额度）、离场即还（幂等，含 drain/准入超时/acquire 拒绝三条不经 drop 的
  退出路径）；不写绑定、不计 cache_migrate；改派落 work_steal 审计、被拒落 work_steal_skip。
  **顺带修复 0.4.2 缺陷：池成员采纳判定位不认内联 apiKey**（改用 keyEntriesOf 口径）。
- **per-upstream retry/RPM 覆盖 + 多池各自持久化（§14.1/§5.13，Agent C，33 用例 108 断言）**：
  `src/upstream-policy.ts` 纯函数解析 `upstreams[].retry{maxRetries,retryableCodes}` 与
  `rpm/rpmBurst` 覆盖（缺省键回退全局；maxRetries 域 [0,maxTotalAttempts-1] 越界 throw 含
  §5.12；码集 400..599 整数、空数组=全不可重试；null=停用/派生透传）——proxy.forwardWithRetry
  增可选 `policy.retryableCodes`（缺省行为逐位不变）；`src/pool-persist.ts`
  `resolvePoolPersistPaths`（显式 string 优先 / 显式 null 不持久化 / 缺省单池 pool.json、
  多池 pool.<id>.json 防互踩）；pool.ts persist 增第三形态 `perPool`（poolId→绝对路径各落
  各文件：损坏/版本不符只丢该池、按池内容脏检只写脏池、单池写失败不连坐；legacy
  {path}/{path,poolId} 两形态行为一字不改）。gateway 接线：normalizeConfig 新收
  apiKeyEnvs/retry/rpm/rpmBurst + `routing.workStealMaxShare`（0.4.x 起配置面声明但未接线，
  本版起喂 PoolManager）；`/scheduler/stats` 的池绑定表改 perPool 多文件。
- 回归 = build + selfcheck 15 + smoke 29 + shellcheck 17 + node:test **153 套件**全绿
  （基线 87 + keys 26 + wsgw 7 + policy 16 + poolpersist 17）。
- 已知偏差（E11 校准时统一）：`upstreams[].retry.maxRetries` 口径与 `gate1DecideEx` 一致
  （本实现内 = 总尝试数），设计书 §14.1 措辞为「重试次数」——两类口径的全局缺省行为一致
  （=2），显式覆盖时按本实现口径生效。

## 0.4.2（upstreams[].apiKey 内联 key + 真实上游首打）

用户拍板「别搞环境变量，就整个配置文件测试」：

- **`upstreams[].apiKey` 内联明文 key**：与 `apiKeyEnv` 二选一（内联优先），两者皆缺
  仍按 §14.2 拒绝启用（503 响亮失败）。resolve 统一走 `apiKeyOf()`（网关四处
  key 判定位全收敛：路由 503 闸、调度转发、直通、池成员注册表）。normalize 归一：
  空串丢弃。⚠️ 内联 key 会随配置文件落盘（profile 副本/仓库）——本地测试便捷形态，
  生产挂载仍建议 apiKeyEnv。
- **真实上游首打（standalone 网关 + gitignore 的 `agentos.config.glm.json`）**：
  本地测试使用供应商文档中的 OpenAI 兼容端点与 rewrite 路径；凭据只存本机忽略的
  配置文件，不入库。实测（sem=4）：顺序单发 200/4.6s；8 连发 6×200 + 2×503
  QUEUE_TIMEOUT（admissionTimeoutMs=10s 硬顶，排队→放行→超时三级语义逐字复现）；
  AIMD 延迟通道**实弹触发**——TTFT median 5091ms > L_target 350ms 且积压正增 →
  sem 4→2（双条件门控工作），streak=6 被延迟门槛拦住（加性增双门槛工作）；
  circuit 全程 closed，零 429/零泄漏（admitted=completed=9）。
- 回归 = build + selfcheck 15 + smoke 29 + shellcheck 17 + node:test 87 套件全绿。
- `agentos.config.glm.json` 已 gitignore（含明文 key，永不入库）；提交面只有
  代码/测试/文档。

## 0.4.1（真机上游切 GLM：rewrite 路径改写 + 单 upstream 4 并发）

用户拍板（2026-10-11）：高并发账号压不出调度语义，测试与真机上游改用低并发账号
（低并发账号，网关 4 并发即可真实触发排队/429/AIMD 降容）：

- **`upstreams[].rewrite` 新配置**（OpenAI 兼容上游版本前缀适配）：rest 前缀
  `from → to` 仅替换一次、其余原样透传；调度端点与直通端点同样生效。
  GLM 例：`{ from:'/v1', to:'/api/coding/paas/v4' }` ⇒ 客户端
  `/v1/chat/completions` → 上游 `/api/coding/paas/v4/chat/completions`。
  normalize 归一：from/to 必须以 `/` 开头，非法整体丢弃。
- **cordis.patch.yml 挂载配置切 GLM**：单 upstream `glm-main`（§5.8 并发是
  per-upstream 信号量，同账号多 alias 会合计超限；批次优先级走 unit 内三级子队列）、
  `concurrency: 4`、key = 用户级 env `GLM_API_KEY`、默认编码计划端点
  （普通 key 把 rewrite to 改 `/api/paas/v4`，装反 401/403）。
  GLM 并发超限 429 无 Retry-After 头 → 归因走「无头+桶未触底→并发域」兜底（§5.5），
  恰为期望语义。env 缺失时该 upstream §14.2 拒绝启用（503 响亮失败）。
- **tests/p2d/rewrite.test.mjs**（4 用例，真实 HTTP 双端）：改写命中/无 rewrite
  透传/直通端点改写/前缀不匹配不改写。回归 = build + selfcheck 14 + smoke 29 +
  shellcheck 17 + node:test 87 套件（559 断言）全绿。
- `agentos.config.json`（sim mock 驱动）的 `deepseek-main` 别名沿用不改
  （指向 127.0.0.1:9001 mock，与真机上游无关）。

## 0.4.0（P2 策略完善 + P2.5 多 upstream 内核：三并行子智能体 + 架构师接线）

三个并行子智能体（git worktree 隔离，冻结区零触碰）各交付一个纯内核模块，架构师统一接线
（types.ts 契约扩展 + scheduler 放行闸门 + gateway 协调面）。**回归面 = build 零错 +
selfcheck 13 + smoke 29 + shellcheck 17 + node:test 83 用例（525 断言）全绿**：

- **§5.7 熔断器 `src/circuit.ts`**（Agent A）：三态惰性翻转、时间窗（60s）×样本窗（20）双上限、
  开闸最小样本 5、open 30s → half-open 单探针；反馈分类 429/4xx 显式不入窗
  （「负载与健康是两条通道」可运行时验证）。
- **§5.6 令牌桶 `src/tokenbucket.ts`**（Agent A）：rate=RPM/60、burst=C；对称小 AIMD 执行面
  （applyPenalty 封底 / calibrateWindow 有头直校·无头按观察间隔）；惰性补币 + tick 兜底 +
  onAvailable 唤醒钩子。
- **§5.5 AIMD 三通道 `src/aimd.ts`**（Agent B）：错误通道（并发域 429/超时 ×0.5）、
  延迟通道（TTFT median 每 5s 窗口结算，超标×积压正增长双条件门控）、成功通道（streak 20 +
  延迟达标双门槛）；429 归因（Retry-After ≤1.5s→并发域 / 分钟窗头→速率域 / 无头→令牌桶触底
  启发式，证据留痕）；速率域对称小 AIMD 决策策略（罚 factor+floor / 恢复窗校准）；shadow 态
  只遥测不 apply。
- **§5.8/P2.5 PoolManager `src/pool.ts`**（Agent C）：绑定键 `sess:`/`pfx:`+会话盐子键、
  pow2 放置 + 有界负载疏散滞回 + θ 改派、CACHE_MIGRATE 恰三类计数（首次绑定/疏散/放置不计）、
  反馈升级四条件单向谓词、work-steal 六守卫谓词+借还记账、`{version:1}` 持久化（损坏空表启动
  绝不拒启）、affinityView stats 面。
- **架构师接线**：① scheduler 放行双闸门（熔断探测位→令牌桶→sem，桶拒绝先还探针位防
  half-open 泄漏，被闸 item 原样退回队首）；release 按 outcome 喂反馈分类（watchdog→
  timeout-kill、Gate1 耗尽→upstream-5xx、PRIMITIVE_BROKEN→gate2-broken、429 吸收→纯记账）；
  429 归因入口（头+桶触底启发式喂 classify429）；tick 补桶币+喂积压。② gateway normalizeConfig
  扩 §14 P2 面（pools/routing/rpm/rpmBurst/circuit/aimd，池 members 校验失败拒启）；请求路径
  先池 resolve（§5.8.3 先于身份合成）再排队；SseTap ttfbMs（流式）/serviceMs（非流式）喂
  AIMD 通道二；Gate1 终态失败（返回或抛出形态）触发反馈升级换 big 重发（一次性单向）；
  `/scheduler/stats` 顶层 affinity 键。③ types.ts 契约同步（ReleaseOutcome/LatencyReport/
  SchedulerStats 扩展/PoolConfig；upstream class 修正为 'big'|'little'）。
- **本批明确 deferred**：work-steal 网关侧真实改派（谓词与记账面已就绪）、多 key 轮转
  （keys.ts）、per-upstream retry 码集/rpm 覆盖、多池各自持久化文件。
- selfcheck 随 §14 配置面扩展更新断言口径（defaultConfig 键集 + upstream class='big'）。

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
