/**
 * tools/execmem-tools.ts — execmem 工具面（设计书 §6.7 四组能力 → P2-B 全量交付）：
 *   delegate（同步/异步双档）+ wait/cancel/status（句柄管理）+ memory_search/memory_read
 *   （记忆回想；read 带 summary/detail/transcript 三深度 + 分段窗口）。
 *
 * 条款 ↔ 实现对照：
 *   §5.4 任务单       工具入参 = 任务单要素（purpose/task/expected_output/facts），
 *                     引擎侧 buildTaskTicket 渲染五要素文本进子会话转录；
 *   §5.6 句柄+等待    wait 缺省 true = 同步档直接回胶囊；false = 异步档回 executionId，
 *                     agentos_wait 取同一最终胶囊（重复等待不重复执行、不消费结果）；
 *   §6.2 胶囊         成功/失败/取消/部分完成都返回胶囊（结构化 + 渲染文本双通道）；
 *   §6.6A 回想深度    memory_read depth=summary/detail/transcript；transcript = 宿主
 *                     sessionQuery 语义文本有界窗口（§6.3 坐标 + §11 单次回想硬上限），
 *                     around_seq/before/after 分段再读；原文缺席 → integrity 失效标记；
 *   §3.3.1 一个根     根会话 = 调用方会话（exec.agent.session.id），无会话结构化拒绝；
 *                     wait/cancel/status 跨根一律拒绝（§10.3）；
 *   §5.2 originToolCallId  exec.callId 透传（宿主 rc.x exec 恒带；缺省 null）。
 *
 * 结果纪律（仓库惯例，tools/types.ts）：结构化返回、绝不 throw——参数错/不可用/
 * 中止都以 {ok:false,error:{code,message}} 返回；超时是域结局（ok:true + failed
 * 胶囊），模型可读可行动。
 * 取消契约：exec.signal 与 agentos_cancel 统一经引擎句柄 controller（回合中止/用户
 * 取消都 → 子会话 dispose + cancelled 落账，来源如实区分，§10.2）。
 *
 * 零依赖：引擎由壳层注入（DelegateEngine 结构化面），不 import 宿主实现。
 *
 * @module tools/execmem-tools
 */
import type { RawToolDef } from './types.js';
import type { PendingToolDef } from './output.js';
import { sessionIdOf } from './types.js';
import { withToolOutputs } from './output.js';
import type { DelegateEngine, DelegateOutcome } from '../execmem/delegate.js';
import type { MemoryStore } from '../execmem/memory.js';
import type { ExecutionRegistry } from '../execmem/registry.js';
import type { ExecStatus, MemoryNode } from '../execmem/types.js';
import { probeSessionQuery, readTranscriptWindow, renderTranscript, type SessionQueryFace } from '../execmem/sessionquery.js';
import { isTranscriptExpired } from '../execmem/retention.js';

/** 工具工厂依赖。 */
export interface ExecmemToolsDeps {
  /** 委托引擎缺席 = execmem 未启用/宿主降级（结构化拒绝，不炸）。 */
  engine: DelegateEngine | null;
  /**
   * execmem 子模块开关读面（壳层 modules 开关板）：缺省/true = 启用；false =
   * 子模块经 admin API 关闭——工具以 EXECMEM_MODULE_DISABLED 结构化拒绝（重开即恢复）。
   */
  isEnabled?: () => boolean;
  /** M1 记忆库（P2 memory_search/memory_read 消费；缺席 = 结构化拒绝）。 */
  memory: MemoryStore | null;
  /** 执行注册表（Nit 修复 2026-12-27：transcript 档按 originExecutionId 查来源执行
   *  记录的 level，来源行如实渲染二级/三级；缺席/查不到 = 落回三级短会话旧行为）。 */
  registry?: ExecutionRegistry | null;
  /** 宿主会话查询服务现取（memory_read transcript 档消费；缺席 = 结构化降级）。 */
  getSessionQuery?: () => SessionQueryFace | null;
  /** 转录保留天数（§6.9 P5；null/缺席/≤0 = 无限期保留——原文恒可读；
   *  过期 → 懒标 transcript-expired + EXECMEM_TRANSCRIPT_EXPIRED 结构化拒绝）。 */
  transcriptRetentionDays?: number | null;
  /** 诊断出口（转录窗口失败等响亮行；缺省 = 静默）。 */
  log?: (line: string) => void;
}

/** sessionQuery 现取（deps 缺省/宿主缺席/形状漂移 → null，诚实降级）。 */
function currentSessionQuery(deps: ExecmemToolsDeps): SessionQueryFace | null {
  if (deps.getSessionQuery === undefined) return null;
  try {
    return probeSessionQuery(deps.getSessionQuery());
  } catch {
    return null;
  }
}

/** 来源执行层级（Nit 修复：注册表探测；缺席/查不到/形状漂移/抛错 → undefined → 渲染落回三级短会话）。 */
function executionLevelOf(deps: ExecmemToolsDeps, node: MemoryNode): 2 | 3 | undefined {
  try {
    const rec = deps.registry?.get(node.originExecutionId);
    return rec?.level === 2 || rec?.level === 3 ? rec.level : undefined;
  } catch {
    return undefined;
  }
}

/** 引擎结局 → 工具信封（{ok:...}；引擎自身不造信封，映射收口在此）。 */
function outcomeToEnvelope(outcome: DelegateOutcome): Record<string, unknown> {
  if (outcome.error !== null) {
    return {
      ok: false,
      error: outcome.error,
      ...(outcome.executionId !== null ? { executionId: outcome.executionId } : {}),
      ...(outcome.capsuleText !== null ? { capsuleText: outcome.capsuleText } : {}),
      durationMs: outcome.durationMs,
      ...(outcome.async ? { async: true } : {}),
    };
  }
  return {
    ok: true,
    executionId: outcome.executionId,
    status: outcome.status,
    capsule: outcome.capsule,
    capsuleText: outcome.capsuleText,
    durationMs: outcome.durationMs,
    ...(outcome.async ? { async: true } : {}),
  };
}

/** agentos_delegate 工具（P1 唯一 execmem 模型面）。 */
export function createExecmemTools(deps: ExecmemToolsDeps): RawToolDef[] {
  const gated = (): boolean => deps.isEnabled !== undefined && deps.isEnabled() === false;

  const delegate: PendingToolDef = {
    name: 'agentos_delegate',
    description:
      '把一件任务委托给 AgentOS 子会话（微服务）执行，只回传记忆胶囊（结论+证据地址+记忆编号），' +
      '完整执行流水不进本会话上下文。默认 level=L3：三级只读短会话——子会话零继承（只拿到任务单）、' +
      '只读工具封套（默认 read/glob/grep），适合找文件、定位符号、读取一段原文、核对一个事实等' +
      '不需要本会话历史的独立小任务。level=L2：宿主原生 fork 上下文继承会话——子会话继承本会话' +
      '完整上下文与工具面，适合依赖当前对话来龙去脉的较长任务（多步处理/改造）。' +
      '默认同步等待直接回胶囊；wait=false 转异步（立即回 executionId，用 agentos_wait 取胶囊，agentos_cancel 可取消）。' +
      '不适用：写操作与高副作用任务（L3 封套只读；L2 继承权限但任务单未授权的高副作用动作仍不要派）、' +
      '需要反问用户的多轮澄清任务。子会话没有反问通道：任务单必须自包含（要做的单一件事、给定资料、预期输出）；' +
      '歧义任务请自己先澄清再委托。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        purpose: { type: 'string', description: '一句话目的（3-12 字短标题；胶囊/面板/审计的可读锚点）' },
        task: { type: 'string', description: '任务正文：要完成的单一件事的完整描述（自包含——子会话看不到本对话）' },
        expected_output: { type: 'string', description: '预期输出形式（缺省 = 结论+证据地址+失败说明三段契约）' },
        facts: {
          type: 'array',
          description: '明确给定的资料（文件路径、记忆地址 mem-…、文本片段、用户选择）；子会话只认这些与它自己检索到的内容',
          items: { type: 'string' },
        },
        timeout_ms: { type: 'number', description: '本次任务超时覆盖 ms（1000-3600000；缺省用配置 taskTimeoutMs）' },
        wait: {
          type: 'boolean',
          description: '同步等待档（缺省 true = 等结算完成直接回胶囊）。false = 异步档：立即回 executionId 句柄，稍后用 agentos_wait(execution_id) 取同一最终胶囊（重复等待不重复执行）——长任务/想先干别的用异步档',
        },
        level: {
          type: 'string',
          enum: ['L3', 'L2'],
          description: '执行层级（缺省 L3）。L3 = 零继承只读短会话（适合本工具描述里的独立小任务）；L2 = 宿主原生 fork 上下文继承会话（任务依赖**当前对话的来龙去脉**、需要多步处理时用——子会话继承本会话全部上下文与工具面，AgentOS 只回收胶囊）。层级固定三级：L2 内可再派 L3，不能派第二个 L2',
        },
      },
      required: ['purpose', 'task'],
    },
    execute: (args, exec) => {
      // 修复批 B[3]：原始 JSON Schema 工具宿主不校验入参——args 非对象（模型可传
      // 任意 JSON）先守卫，绝不裸索引抛 TypeError（「绝不 throw」纪律，入口即守）。
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'args 须为对象（purpose/task 必填）' } };
      }
      if (deps.engine === null) {
        return { ok: false, error: { code: 'EXECMEM_DISABLED', message: 'execmem 未启用（总开关关闭或宿主子代理/预设服务缺席）' } };
      }
      if (gated()) {
        return { ok: false, error: { code: 'EXECMEM_MODULE_DISABLED', message: 'execmem 子模块已被关闭（AgentOS 管理 API 可重新开启）' } };
      }
      const purpose = typeof args.purpose === 'string' ? args.purpose.trim() : '';
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (purpose === '' || task === '') {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'purpose 与 task 必填且为非空字符串（任务单两要素）' } };
      }
      if (purpose.length > 120) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: `purpose 过长（${purpose.length} > 120 字符），请压缩为一句话短标题` } };
      }
      const givenFacts = Array.isArray(args.facts)
        ? args.facts.filter((f): f is string => typeof f === 'string' && f.trim() !== '').map((f) => f.trim())
        : undefined;
      const timeoutMs = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) ? args.timeout_ms : undefined;
      // P3 层级：只认 'L2'/'L3'（大小写敏感）；缺席 = L3 缺省；非字符串一律结构化拒绝
      // （不静默当缺省——模型传错形状应得到可行动报错，§5 错误契约）。
      const levelRaw = args.level === undefined ? undefined : (typeof args.level === 'string' ? args.level.trim() : null);
      if (levelRaw === null || (levelRaw !== undefined && levelRaw !== 'L2' && levelRaw !== 'L3')) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: `level 须为字符串 L2/L3 之一（收到 ${JSON.stringify(args.level) ?? String(args.level)}）；缺省 = L3` } };
      }
      const sid = sessionIdOf(exec);
      if (sid === null || exec.agent === undefined) {
        return { ok: false, error: { code: 'EXECMEM_NO_SESSION', message: 'agentos_delegate 须在会话内调用（执行记录归属根会话，§3.3.1）' } };
      }
      const input = {
        purpose,
        task,
        ...(args.expected_output !== undefined && typeof args.expected_output === 'string' && args.expected_output.trim() !== ''
          ? { expectedOutput: args.expected_output.trim() }
          : {}),
        ...(givenFacts !== undefined && givenFacts.length > 0 ? { givenFacts } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        // 异步档显式传（缺省 undefined = 引擎同步档；只认严格 false，其余值走同步）。
        ...(args.wait === false ? { wait: false } : {}),
        // P3 层级显式传（缺省 undefined = 引擎 L3 档；裸 string 不经 === 收窄到字面量，显式断言——
        // 上方守卫已排除其他取值，断言安全）。
        ...(levelRaw === 'L2' || levelRaw === 'L3' ? { level: levelRaw as 'L2' | 'L3' } : {}),
        parentAgent: exec.agent,
        rootSessionId: sid,
        originToolCallId: typeof exec.callId === 'string' && exec.callId !== '' ? exec.callId : null,
        ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
      };
      try {
        // exec 面是结构化最小声明（callId 可选）；引擎入参形状以 DelegateInput 为准。
        // promise 链双出口（.then/.catch）：引擎拒绝也落结构化信封，绝不把异常抛给宿主。
        return deps.engine.delegate(input).then(outcomeToEnvelope, (e: unknown) => ({
          ok: false,
          error: { code: 'EXECMEM_INTERNAL', message: `委托引擎内部错误：${e instanceof Error ? e.message : String(e)}` },
        }));
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        return { ok: false, error: { code: 'EXECMEM_INTERNAL', message: `委托引擎内部错误：${message}` } };
      }
    },
  };

  // ---- P2 记忆回想：memory_search / memory_read（设计书 §6.7 工具面 + §13 P2）----

  const memorySearch: PendingToolDef = {
    name: 'memory_search',
    description:
      '在**当前会话任务树**内搜索 execmem 记忆地址（M1 事件摘要）：按关键词、结局状态过滤，最新优先。' +
      '用于主会话丢失旧胶囊地址后找回记忆（设计书 P2「搜回并核对」）。返回命中列表（地址+摘要+结局+时间），' +
      '全文与证据用 memory_read 按地址取。只读、不启动模型、跨根不可见（§3.3.1）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '关键词（可选；命中记忆关键词或摘要子串，CJK 友好）。缺省 = 仅按状态/时间列最近' },
        status: { type: 'string', description: '按结局过滤（可选）：succeeded/failed/partial/cancelled/interrupted' },
        limit: { type: 'number', description: '返回上限（可选，1-100，缺省 20）' },
      },
      required: [],
    },
    execute: (args, exec) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'args 须为对象' } };
      }
      // 修复批 P2-A[1]：`== null` 兼摄 undefined（deps 字段缺省形状），杜绝裸用 .search/.get 抛错。
      if (deps.memory == null) {
        return { ok: false, error: { code: 'EXECMEM_DISABLED', message: 'execmem 未启用（记忆库缺席）' } };
      }
      if (gated()) {
        return { ok: false, error: { code: 'EXECMEM_MODULE_DISABLED', message: 'execmem 子模块已被关闭（AgentOS 管理 API 可重新开启）' } };
      }
      const sid = sessionIdOf(exec);
      if (sid === null) {
        return { ok: false, error: { code: 'EXECMEM_NO_SESSION', message: 'memory_search 须在会话内调用（搜索归属根会话，§3.3.1）' } };
      }
      const VALID: readonly string[] = ['succeeded', 'failed', 'partial', 'cancelled', 'interrupted'];
      const statusRaw = typeof args.status === 'string' ? args.status.trim() : '';
      if (statusRaw !== '' && !VALID.includes(statusRaw)) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: `status 须为 ${VALID.join('/')} 之一（收到 ${statusRaw}）` } };
      }
      const status = statusRaw === '' ? undefined : (statusRaw as ExecStatus);
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
      const query = typeof args.query === 'string' ? args.query : undefined;
      const nodes = deps.memory.search(sid, {
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return {
        ok: true,
        count: nodes.length,
        matches: nodes.map((n) => ({
          memoryId: n.memoryId,
          summary: n.summary.length > 200 ? `${n.summary.slice(0, 199)}…` : n.summary,
          outcome: n.outcome,
          settledAt: n.settledAt,
        })),
      };
    },
  };

  /** 记忆节点 → 工具视图（detail/transcript 档共用）。 */
  const memoryView = (n: MemoryNode): Record<string, unknown> => ({
    memoryId: n.memoryId,
    rootSessionId: n.rootSessionId,
    originExecutionId: n.originExecutionId,
    parentMemoryId: n.parentMemoryId,
    ancestorExecutionIds: n.ancestorExecutionIds,
    summary: n.summary,
    outcome: n.outcome,
    evidenceRefs: n.evidenceRefs,
    keywords: n.keywords,
    childrenIndex: n.childrenIndex,
    createdAt: n.createdAt,
    settledAt: n.settledAt,
    integrity: n.integrity,
  });

  const memoryRead: PendingToolDef = {
    name: 'memory_read',
    description:
      '按记忆地址（mem-… 完整编号）读取 execmem 记忆节点（§6.6A 回想深度三档）：' +
      'depth=detail（缺省）= 完整结论摘要、结局、证据地址（含消息级 seq 坐标）、关键词、子任务目录、祖先链、完整性；' +
      'depth=summary = 轻量梗概（找回地址后用，省上下文）；' +
      'depth=transcript = 经宿主会话查询读来源三级短会话的**有界语义原文窗口**（核对原文用，§6.3 证据坐标 + §11 单次回想硬上限；' +
      'around_seq/before/after 分段再读长原文；原文已删除 → 标记 transcript-missing、超保留期 → 标记 transcript-expired（§6.9），均不再提供虚假核对）。' +
      '只读、不启动模型。跨根读取拒绝（§3.3.1/§10.3）。地址来自 agentos_delegate 胶囊或 memory_search 命中。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        memoryId: { type: 'string', description: '记忆地址（mem-… 完整编号；不接受短编号）' },
        depth: { type: 'string', description: '回想深度（可选，缺省 detail）：summary=轻量梗概 / detail=完整节点 / transcript=有界原文窗口' },
        around_seq: { type: 'number', description: 'transcript 档：窗口锚点事件 seq（可选，缺省 = 证据坐标里的捕获锚点；分段读取用）' },
        before: { type: 'number', description: 'transcript 档：锚点前取多少条事件（可选，缺省 12，钳制 [0,50]）' },
        after: { type: 'number', description: 'transcript 档：锚点后取多少条事件（可选，缺省 4，钳制 [0,50]）' },
      },
      required: ['memoryId'],
    },
    execute: (args, exec) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'args 须为对象（memoryId 必填）' } };
      }
      // 修复批 P2-A[1]：`== null` 兼摄 undefined（deps 字段缺省形状），杜绝裸用 .search/.get 抛错。
      if (deps.memory == null) {
        return { ok: false, error: { code: 'EXECMEM_DISABLED', message: 'execmem 未启用（记忆库缺席）' } };
      }
      if (gated()) {
        return { ok: false, error: { code: 'EXECMEM_MODULE_DISABLED', message: 'execmem 子模块已被关闭（AgentOS 管理 API 可重新开启）' } };
      }
      const memoryId = typeof args.memoryId === 'string' ? args.memoryId.trim() : '';
      if (memoryId === '') {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'memoryId 必填且为非空字符串（mem-… 完整编号）' } };
      }
      const depthRaw = typeof args.depth === 'string' ? args.depth.trim() : '';
      const depth = depthRaw === '' ? 'detail' : depthRaw;
      if (depth !== 'summary' && depth !== 'detail' && depth !== 'transcript') {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: `depth 须为 summary/detail/transcript 之一（收到 ${depthRaw}）` } };
      }
      const sid = sessionIdOf(exec);
      if (sid === null) {
        return { ok: false, error: { code: 'EXECMEM_NO_SESSION', message: 'memory_read 须在会话内调用（§3.3.1）' } };
      }
      const node = deps.memory.get(memoryId);
      if (node === undefined) {
        return { ok: false, error: { code: 'EXECMEM_MEMORY_NOT_FOUND', message: `记忆地址 ${memoryId} 不存在或已淘汰（保有上限溢出或从未写入）` } };
      }
      if (node.rootSessionId !== sid) {
        return { ok: false, error: { code: 'EXECMEM_CROSS_ROOT', message: '跨根读取拒绝：该记忆不属于当前会话任务树（§3.3.1/§10.3 根边界）' } };
      }
      if (depth === 'summary') {
        const nativeSessionId = node.evidenceRefs.length > 0 ? node.evidenceRefs[0]?.sourceSessionId ?? null : null;
        return {
          ok: true,
          memory: {
            memoryId: node.memoryId,
            originExecutionId: node.originExecutionId,
            outcome: node.outcome,
            summary: node.summary.length > 300 ? `${node.summary.slice(0, 299)}…` : node.summary,
            nativeSessionId,
            settledAt: node.settledAt,
            integrity: node.integrity,
          },
        };
      }
      if (depth === 'detail') {
        return { ok: true, memory: memoryView(node) };
      }
      // ---- §6.9 保留期（P5）：过期 → 懒标 transcript-expired + 拒绝核对（summary/detail 档不受影响）----
      if (isTranscriptExpired(node, deps.transcriptRetentionDays, Date.now())) {
        // 懒标记与路由面同 idiom（void——setIntegrity 内部吞通道故障、如实回 false）。
        void deps.memory?.setIntegrity(memoryId, 'transcript-expired');
        return {
          ok: false,
          error: {
            code: 'EXECMEM_TRANSCRIPT_EXPIRED',
            message: `原文已超保留期（transcriptRetentionDays=${String(deps.transcriptRetentionDays)} 天）——记忆完整性已标记 transcript-expired（§6.9：摘要保留，不再提供原文核对）`,
          },
          memory: memoryView({ ...node, integrity: { state: 'transcript-expired', checkedAt: Date.now() } }),
        };
      }
      // ---- transcript 档：宿主 sessionQuery 有界语义原文窗口（§6.3/§6.6A/§11）----
      const sq = currentSessionQuery(deps);
      const evidence = node.evidenceRefs.find((r) => r.sourceEventSeq !== null);
      if (sq === null || evidence === undefined || evidence.sourceEventSeq === null) {
        return {
          ok: false,
          error: {
            code: 'EXECMEM_TRANSCRIPT_UNAVAILABLE',
            message: sq === null
              ? '宿主会话查询服务缺席（ctx.sessionQuery 不可用）——transcript 档降级，summary/detail 仍可用'
              : '该记忆没有消息级证据坐标（捕获时会话查询不可用）——无法定位原文窗口，请用 summary/detail 档',
          },
        };
      }
      const aroundRaw = typeof args.around_seq === 'number' && Number.isFinite(args.around_seq) ? Math.trunc(args.around_seq) : evidence.sourceEventSeq;
      const beforeRaw = typeof args.before === 'number' && Number.isFinite(args.before) ? Math.trunc(args.before) : 12;
      const afterRaw = typeof args.after === 'number' && Number.isFinite(args.after) ? Math.trunc(args.after) : 4;
      if (aroundRaw < 0 || beforeRaw < 0 || afterRaw < 0) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'around_seq/before/after 须为非负整数' } };
      }
      const clamp = (v: number): number => Math.min(v, 50);
      const logLine = deps.log ?? (() => { /* 静默缺省 */ });
      return readTranscriptWindow(sq, evidence.sourceSessionId, aroundRaw, {
        before: clamp(beforeRaw),
        after: clamp(afterRaw),
        perEventChars: 1_500,
        maxEvents: 64,
        maxTotalChars: 20_000,
      }, logLine).then(async (result) => {
        if (!result.ok) {
          if (result.code === 'SESSION_NOT_FOUND') {
            // §6.9 证据失效标记：原文已不在 → integrity 落 transcript-missing（摘要保留，不再提供核对）。
            await deps.memory?.setIntegrity(memoryId, 'transcript-missing');
            return {
              ok: false,
              error: {
                code: 'EXECMEM_TRANSCRIPT_MISSING',
                message: `${result.message ?? '原文已不可读'}——记忆完整性已标记 transcript-missing（§6.9：摘要保留，不再提供原文核对）`,
              },
              memory: memoryView({ ...node, integrity: { state: 'transcript-missing', checkedAt: Date.now() } }),
            };
          }
          return { ok: false, error: { code: 'EXECMEM_TRANSCRIPT_FAILED', message: result.message ?? '转录窗口读取失败' } };
        }
        // 核对成功 → integrity 落 ok（懒核对：只在真正读原文时刷新，§6.3）。
        await deps.memory?.setIntegrity(memoryId, 'ok');
        return {
          ok: true,
          memory: memoryView({ ...node, integrity: { state: 'ok', checkedAt: Date.now() } }),
          transcript: {
            sessionId: result.sessionId,
            anchorSeq: result.anchorSeq,
            startSeq: result.startSeq,
            endSeq: result.endSeq,
            truncated: result.truncated,
            ...(result.replacedBy !== undefined ? { replacedBy: result.replacedBy } : {}),
            lines: result.lines,
          },
          // Nit 修复（2026-12-27）：来源行层级如实——L2 执行渲染「二级上下文会话」。
          transcriptText: renderTranscript(result, executionLevelOf(deps, node)),
        };
      }, (e: unknown) => ({
        ok: false,
        error: { code: 'EXECMEM_INTERNAL', message: `转录窗口读取内部错误：${e instanceof Error ? e.message : String(e)}` },
      }));
    },
  };

  // ---- P2-B 句柄管理面：agentos_wait / agentos_cancel / agentos_status（§5.6/§6.7/§10.2）----

  const VALID_EXEC_STATUS: readonly string[] = ['succeeded', 'failed', 'partial', 'cancelled', 'interrupted'];

  const agentosWait: PendingToolDef = {
    name: 'agentos_wait',
    description:
      '等待一个已委托执行完成并取回它的最终记忆胶囊（§5.6 句柄+等待语义）：与 agentos_delegate 的 wait=false ' +
      '异步档配套——先拿 executionId，稍后用本工具取结果。重复等待同一任务返回同一最终胶囊，不重复执行、' +
      '不消费结果；超出 timeout_ms 仍未终态则如实回 pending（稍后可再等）。跨根等待拒绝（§3.3.1）。只读、不启动模型。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        execution_id: { type: 'string', description: '执行句柄（exec-… 完整编号；来自 agentos_delegate 返回）' },
        timeout_ms: { type: 'number', description: '本次等待预算 ms（100-600000，缺省 60000；超时回 pending 不报错）' },
      },
      required: ['execution_id'],
    },
    execute: (args, exec) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'args 须为对象（execution_id 必填）' } };
      }
      if (deps.engine === null) {
        return { ok: false, error: { code: 'EXECMEM_DISABLED', message: 'execmem 未启用（总开关关闭或宿主子代理/预设服务缺席）' } };
      }
      if (gated()) {
        return { ok: false, error: { code: 'EXECMEM_MODULE_DISABLED', message: 'execmem 子模块已被关闭（AgentOS 管理 API 可重新开启）' } };
      }
      const executionId = typeof args.execution_id === 'string' ? args.execution_id.trim() : '';
      if (executionId === '') {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'execution_id 必填且为非空字符串（exec-… 完整编号）' } };
      }
      const timeoutMs = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) ? args.timeout_ms : undefined;
      const sid = sessionIdOf(exec);
      if (sid === null) {
        return { ok: false, error: { code: 'EXECMEM_NO_SESSION', message: 'agentos_wait 须在会话内调用（执行归属根会话，§3.3.1）' } };
      }
      try {
        const waiting = timeoutMs !== undefined
          ? deps.engine.wait(executionId, sid, timeoutMs)
          : deps.engine.wait(executionId, sid);
        return waiting.then((outcome) => {
          if (outcome.error !== null) {
            return {
              ok: false,
              error: outcome.error,
              executionId: outcome.executionId,
              ...(outcome.status !== null ? { status: outcome.status } : {}),
              ...(outcome.capsuleText !== null ? { capsuleText: outcome.capsuleText } : {}),
              durationMs: outcome.durationMs,
            };
          }
          if (!outcome.settled) {
            return {
              ok: true,
              executionId: outcome.executionId,
              status: outcome.status,
              pending: true,
              hint: '任务尚未终态——稍后再用 agentos_wait 重等（重复等待返回同一最终胶囊，不重复执行，§5.6）',
            };
          }
          return {
            ok: true,
            executionId: outcome.executionId,
            status: outcome.status,
            pending: false,
            capsule: outcome.capsule,
            capsuleText: outcome.capsuleText,
            durationMs: outcome.durationMs,
          };
        }, (e: unknown) => ({
          ok: false,
          error: { code: 'EXECMEM_INTERNAL', message: `等待内部错误：${e instanceof Error ? e.message : String(e)}` },
        }));
      } catch (e: unknown) {
        return { ok: false, error: { code: 'EXECMEM_INTERNAL', message: `等待内部错误：${e instanceof Error ? e.message : String(e)}` } };
      }
    },
  };

  const agentosCancel: PendingToolDef = {
    name: 'agentos_cancel',
    description:
      '取消一个在途的委托执行（§10.2：取消只表示不再继续调度，不谎称已回滚外部副作用）：子会话将被 dispose，' +
      '注册表如实落 cancelled，随后可用 agentos_wait 取回取消胶囊。已终态的任务 = no-op 如实回执；' +
      '跨根取消拒绝（§3.3.1）。只发取消信号、不等待结算（等待用 agentos_wait）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        execution_id: { type: 'string', description: '执行句柄（exec-… 完整编号）' },
      },
      required: ['execution_id'],
    },
    execute: (args, exec) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'args 须为对象（execution_id 必填）' } };
      }
      if (deps.engine === null) {
        return { ok: false, error: { code: 'EXECMEM_DISABLED', message: 'execmem 未启用（总开关关闭或宿主子代理/预设服务缺席）' } };
      }
      if (gated()) {
        return { ok: false, error: { code: 'EXECMEM_MODULE_DISABLED', message: 'execmem 子模块已被关闭（AgentOS 管理 API 可重新开启）' } };
      }
      const executionId = typeof args.execution_id === 'string' ? args.execution_id.trim() : '';
      if (executionId === '') {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'execution_id 必填且为非空字符串（exec-… 完整编号）' } };
      }
      const sid = sessionIdOf(exec);
      if (sid === null) {
        return { ok: false, error: { code: 'EXECMEM_NO_SESSION', message: 'agentos_cancel 须在会话内调用（§3.3.1）' } };
      }
      try {
        return deps.engine.cancel(executionId, sid).then((outcome) => {
          if (outcome.error !== null) {
            return {
              ok: false,
              error: outcome.error,
              executionId: outcome.executionId,
              ...(outcome.status !== null ? { status: outcome.status } : {}),
            };
          }
          if (outcome.alreadySettled) {
            return {
              ok: true,
              executionId,
              status: outcome.status,
              accepted: true,
              alreadySettled: true,
              ...(outcome.cascadedChildren !== undefined ? { cascadedChildren: outcome.cascadedChildren } : {}),
              note: '任务已终态——未重复取消（§10.2 取消不谎称回滚）',
            };
          }
          return {
            ok: true,
            executionId,
            status: outcome.status,
            accepted: true,
            alreadySettled: false,
            ...(outcome.cascadedChildren !== undefined ? { cascadedChildren: outcome.cascadedChildren } : {}),
            hint: '取消信号已发出——子会话将 dispose 并如实落 cancelled（§5.5 在途子任务已级联取消）；用 agentos_wait 取回取消胶囊',
          };
        }, (e: unknown) => ({
          ok: false,
          error: { code: 'EXECMEM_INTERNAL', message: `取消内部错误：${e instanceof Error ? e.message : String(e)}` },
        }));
      } catch (e: unknown) {
        return { ok: false, error: { code: 'EXECMEM_INTERNAL', message: `取消内部错误：${e instanceof Error ? e.message : String(e)}` } };
      }
    },
  };

  const agentosStatus: PendingToolDef = {
    name: 'agentos_status',
    description:
      '查询委托执行的当前状态（只读、不启动模型）：带 execution_id = 单条详情（状态/目的/结局说明/记忆地址/耗时）；' +
      '不带 = 当前会话任务树的执行列表（最新优先，可按终态过滤、有界返回）。用于核对异步委托进度与历史执行账目。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        execution_id: { type: 'string', description: '单条查询（exec-… 完整编号；缺省 = 列表档）' },
        status: { type: 'string', description: '列表档过滤（可选）：succeeded/failed/partial/cancelled/interrupted' },
        limit: { type: 'number', description: '列表档返回上限（可选，1-100，缺省 20）' },
      },
      required: [],
    },
    execute: (args, exec) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: 'args 须为对象' } };
      }
      if (deps.engine === null) {
        return { ok: false, error: { code: 'EXECMEM_DISABLED', message: 'execmem 未启用（总开关关闭或宿主子代理/预设服务缺席）' } };
      }
      if (gated()) {
        return { ok: false, error: { code: 'EXECMEM_MODULE_DISABLED', message: 'execmem 子模块已被关闭（AgentOS 管理 API 可重新开启）' } };
      }
      const executionId = typeof args.execution_id === 'string' && args.execution_id.trim() !== '' ? args.execution_id.trim() : null;
      const statusRaw = typeof args.status === 'string' ? args.status.trim() : '';
      if (statusRaw !== '' && !VALID_EXEC_STATUS.includes(statusRaw)) {
        return { ok: false, error: { code: 'EXECMEM_TICKET_INVALID', message: `status 须为 ${VALID_EXEC_STATUS.join('/')} 之一（收到 ${statusRaw}）` } };
      }
      const status = statusRaw === '' ? undefined : (statusRaw as ExecStatus);
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
      const sid = sessionIdOf(exec);
      if (sid === null) {
        return { ok: false, error: { code: 'EXECMEM_NO_SESSION', message: 'agentos_status 须在会话内调用（执行归属根会话，§3.3.1）' } };
      }
      try {
        const outcome = deps.engine.status(executionId, sid, {
          ...(status !== undefined ? { status } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        if (outcome.error !== null) {
          return { ok: false, error: outcome.error };
        }
        if (outcome.execution !== null) {
          return { ok: true, execution: outcome.execution, inFlight: outcome.inFlight };
        }
        return { ok: true, count: outcome.count, executions: outcome.executions };
      } catch (e: unknown) {
        return { ok: false, error: { code: 'EXECMEM_INTERNAL', message: `状态查询内部错误：${e instanceof Error ? e.message : String(e)}` } };
      }
    },
  };

  return withToolOutputs([delegate, agentosWait, agentosCancel, agentosStatus, memorySearch, memoryRead]);
}