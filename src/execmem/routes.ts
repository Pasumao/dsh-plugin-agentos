/**
 * execmem/routes.ts — P4 客户端投影平面的宿主路由（设计书 §8.2 任务树面板 /
 * §8.1 执行记录查看面的数据后端；挂 ctx.webServer.register 用）。
 *
 * 三路由（taskmgr/route.ts 同款鉴权 seam，助手函数共用导出）：
 *   GET  /agentos/execmem/tree?root=<sessionId>
 *        根会话任务树快照：执行记录安全视图（含 parentExecutionId 嵌套链）+
 *        记忆节点轻列表（地址/结局/有无原文锚点/摘要截断/完整性）。面板轮询消费
 *        （客户端在途时自轮询、终态停——future-session 1.2s 轮询先例；SSE 留作
 *        后续优化，首版不做持流面）。**无 root（或空白）= 全根列表模式**（P4-B）：
 *        roots 摘要（根/执行数/记忆数/最近活动）按 latestAt 降序、上限 50——
 *        面板无会话身份，根选择器以此为先导。
 *   GET  /agentos/execmem/transcript?executionId=<id>[&around_seq=&before=&after=]
 *        有界原文窗口（§8.1 L3 浮窗数据后端）：执行 → 记忆节点 → 证据锚点 →
 *        sessionQuery 语义文本窗口（与 memory_read transcript 档同一内核
 *        readTranscriptWindow，§11 硬上限同款）；原文缺席 → 顺带懒核对
 *        integrity 失效标记（§6.9，与工具面同口径）。
 *   POST /agentos/execmem/action  {action:'cancel', execution_id, root}
 *        面板取消动作（§8.1「取消」按钮数据后端）→ engine.cancel（§10.2/§5.5
 *        级联语义在引擎内）。动作口鉴权次序照抄 taskmgr：token → token-pending
 *        闸 → Origin 同源（CSRF）→ 方法 → 体。
 *
 * 鉴权 seam（与 taskmgr 三路由同口径，KB §3.1 + AGENTS 0.2.0 实测）：
 *   - webServer 挂的路由不在 dsh 认证墙内 ⇒ 自鉴权：opts.token 非空 = Bearer/
 *     ?token= 恒时比较（token 容器与 taskmgr 共享——壳层生成态回灌后即刻受保）；
 *   - 无 token 读面 = Host 回环硬锚（DNS rebinding 防线，P3-8 口径）；
 *   - 无 token 动作口 = token-pending 闸（AG-11）+ Origin 同源校验（v0.20.1 C-1）；
 *   - 路由显式 auth:'anonymous'（0.2.2+ 宿主准入缺省 required 的自鉴权声明）。
 *
 * 零依赖纪律：仅 node: 内置 + 仓内模块；不 import @deepseek-ai/*（execmem 面纪律）。
 * 引擎/存储一律 getter 现取（晚激活兼容：路由先挂、引擎后落定 → 503 如实）。
 *
 * @module execmem/routes
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { eqConstantTime, hostIsLoopback, isAuthorized, originAllowed, readBody } from '../taskmgr/route.js';
import type { DelegateEngine } from './delegate.js';
import type { ExecutionRegistry } from './registry.js';
import type { MemoryStore } from './memory.js';
import { readTranscriptWindow, renderTranscript, type SessionQueryFace } from './sessionquery.js';
import { isTranscriptExpired } from './retention.js';
import type { ExecutionRecord, MemoryNode } from './types.js';

export { eqConstantTime };

/** 路由路径（壳层 mount 日志与客户端常量共用）。 */
export const EXECPMEM_TREE_PATH = '/agentos/execmem/tree';
export const EXECPMEM_TRANSCRIPT_PATH = '/agentos/execmem/transcript';
export const EXECPMEM_ACTION_PATH = '/agentos/execmem/action';

/** 路由工厂依赖（壳层注入；全 getter 现取——引擎/存储晚激活兼容）。 */
export interface ExecmemRoutesDeps {
  /** 委托引擎现取（cancel 动作消费；缺席 → 503）。 */
  getEngine: () => DelegateEngine | null;
  /** 注册表 + 记忆库现取（tree/transcript 消费；缺席 → 503）。 */
  getStore: () => { registry: ExecutionRegistry; memory: MemoryStore } | null;
  /** 宿主会话查询现取（transcript 消费；缺席 → 域失败如实）。 */
  getSessionQuery: () => SessionQueryFace | null;
  /** 转录保留天数（§6.9 P5；null/缺席/≤0 = 无限期保留——与 memory_read transcript 档同口径：
   *  过期 → 懒标 transcript-expired + EXECMEM_TRANSCRIPT_EXPIRED 拒绝核对）。 */
  transcriptRetentionDays?: number | null;
  log: (line: string) => void;
}

/** 路由选项（与 taskmgr 共享 token 容器对象——生成态回灌即刻受保）。 */
export interface ExecmemRouteOptions {
  /** Bearer token（惰性读取；缺省/空 = 不鉴权，读面走 Host 回环锚）。 */
  token?: string;
  /** 动作口 token-pending 闸（AG-11 同口径：生成态未回灌 = 动作面关闭）。 */
  tokenPending?: () => boolean;
}

/** webServer.register 可直接消费的路由条目（kind 恒 'exact'）。 */
export interface ExecmemRouteEntry {
  kind: 'exact';
  path: string;
  auth: 'anonymous';
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

/** 工厂产物（dispose 对称保留；首版无持流面 = 空清理）。 */
export interface ExecmemRoutes {
  routes: readonly ExecmemRouteEntry[];
  dispose(): void;
}

/** 动作请求体上限（防误用；合法请求远小于此）。 */
const MAX_BODY_BYTES = 16 * 1024;

/** 全根列表模式上限（P4-B 根选择器；防巨型部署下摘要无界）。 */
const MAX_ROOTS = 50;

/** 转录窗口硬上限（与 memory_read transcript 档同值，§11「单次回想大小有硬上限」）。 */
const TRANSCRIPT_CAPS = { perEventChars: 1_500, maxEvents: 64, maxTotalChars: 20_000 };

/** 摘要截断（面板轻列表用；全文经 memory_read/transcript 按地址取）。 */
const SUMMARY_BRIEF_CHARS = 160;

/** 全根列表条目（P4-B 根选择器消费）。 */
interface RootBrief {
  rootSessionId: string;
  executions: number;
  memory: number;
  latestAt: number;
}

function briefSummary(text: string): string {
  return text.length > SUMMARY_BRIEF_CHARS ? `${text.slice(0, SUMMARY_BRIEF_CHARS - 1)}…` : text;
}

/** 执行记录安全视图（与引擎 status 视图同字段口径；不含内部句柄）。 */
function viewOf(rec: ExecutionRecord): Record<string, unknown> {
  return {
    executionId: rec.executionId,
    status: rec.status,
    level: rec.level,
    purpose: rec.purpose,
    taskKind: rec.taskKind,
    executionMode: rec.executionMode,
    parentExecutionId: rec.parentExecutionId,
    nativeSessionId: rec.nativeSessionId,
    memoryId: rec.memoryId,
    memoryUnsealed: rec.memoryUnsealed,
    stopReason: rec.stopReason,
    outcomeNote: rec.outcomeNote,
    createdAt: rec.createdAt,
    settledAt: rec.settledAt,
  };
}

/** 记忆节点轻列表条目（面板「记忆」列消费）。 */
function nodeBrief(node: MemoryNode): Record<string, unknown> {
  return {
    memoryId: node.memoryId,
    originExecutionId: node.originExecutionId,
    outcome: node.outcome,
    summary: briefSummary(node.summary),
    hasAnchor: node.evidenceRefs.some((r) => r.sourceEventSeq !== null),
    integrity: node.integrity,
    settledAt: node.settledAt,
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function deny(res: ServerResponse): void {
  res.statusCode = 401;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
}

/** URL 数字参数（非法/缺席 → 缺省；钳制 [0,50]——窗口口径与工具面一致）。 */
function numParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(50, Math.max(0, Math.trunc(n)));
}

/**
 * 创建 execmem 三路由。handler 签名即 KB §3.1 WebRoute.handler；壳层逐条
 * ctx.webServer.register（仅 execmem.enabled 时挂载——关闭 = 零路由面）。
 */
export function createExecmemRoutes(
  deps: ExecmemRoutesDeps,
  opts: ExecmemRouteOptions = {},
): ExecmemRoutes {
  const tokenOf = (): string | null => {
    const t = opts.token;
    return typeof t === 'string' && t.length > 0 ? t : null;
  };

  /** 读面闸（tree/transcript 共用）：token 鉴权 或 Host 回环硬锚（P3-8 口径）。 */
  const readGate = (req: IncomingMessage, url: URL, res: ServerResponse): boolean => {
    const token = tokenOf();
    if (token !== null) {
      if (!isAuthorized(req, url, token)) { deny(res); return false; }
      return true;
    }
    const hostHeader = req.headers.host;
    if (typeof hostHeader === 'string' && hostHeader !== '' && !hostIsLoopback(req)) {
      deny(res);
      return false;
    }
    return true;
  };

  // ---- GET tree：根会话任务树 + 记忆轻列表；无 root = 全根列表（P4-B 面板先导） ----
  async function handleTree(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!readGate(req, url, res)) return;
    const store = deps.getStore();
    if (store === null) {
      sendJson(res, 503, { ok: false, error: 'execmem unavailable (store not ready or disabled)' });
      return;
    }
    const rootRaw = url.searchParams.get('root');
    const root = typeof rootRaw === 'string' ? rootRaw.trim() : '';
    if (root === '') {
      // 全根列表模式：执行 ∪ 记忆的根并集，最近活动降序、上限 MAX_ROOTS。
      const ids = new Set<string>([...store.registry.rootIds(), ...store.memory.rootIds()]);
      const roots: RootBrief[] = [];
      const now = Date.now(); // 在途记录（settledAt=null）按「现在」参与排序——长任务根不被压旧
      for (const id of ids) {
        const execs = store.registry.listByRoot(id);
        const mems = store.memory.listByRoot(id);
        let latestAt = 0;
        for (const e of execs) latestAt = Math.max(latestAt, e.createdAt, e.settledAt ?? now);
        for (const m of mems) latestAt = Math.max(latestAt, m.settledAt ?? m.createdAt);
        roots.push({ rootSessionId: id, executions: execs.length, memory: mems.length, latestAt });
      }
      roots.sort((a, b) => b.latestAt - a.latestAt);
      sendJson(res, 200, { ok: true, roots: roots.slice(0, MAX_ROOTS), executions: [], memory: [] });
      return;
    }
    const executions = store.registry.listByRoot(root).map(viewOf);
    const memory = store.memory.listByRoot(root).map(nodeBrief);
    sendJson(res, 200, { ok: true, root, executions, memory });
  }

  // ---- GET transcript：有界原文窗口（L3 浮窗数据后端） ----
  async function handleTranscript(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!readGate(req, url, res)) return;
    const idRaw = url.searchParams.get('executionId');
    const executionId = typeof idRaw === 'string' ? idRaw.trim() : '';
    if (executionId === '') {
      sendJson(res, 400, { ok: false, error: 'executionId query parameter required' });
      return;
    }
    const store = deps.getStore();
    if (store === null) {
      sendJson(res, 503, { ok: false, error: 'execmem unavailable (store not ready or disabled)' });
      return;
    }
    const rec = store.registry.get(executionId);
    if (rec === undefined) {
      sendJson(res, 404, { ok: false, error: { code: 'EXECMEM_EXECUTION_NOT_FOUND', message: `执行 ${executionId} 不存在` } });
      return;
    }
    const node = rec.memoryId !== null ? store.memory.get(rec.memoryId) : undefined;
    if (node === undefined) {
      sendJson(res, 200, { ok: false, error: { code: 'EXECMEM_TRANSCRIPT_UNAVAILABLE', message: '无已封存记忆节点（未封存/尚未结算）——摘要与详情仍可用' } });
      return;
    }
    const evidence = node.evidenceRefs.find((r) => r.sourceEventSeq !== null);
    if (evidence === undefined || evidence.sourceEventSeq === null) {
      sendJson(res, 200, { ok: false, error: { code: 'EXECMEM_TRANSCRIPT_UNAVAILABLE', message: '该记忆无消息级证据坐标（捕获时会话查询不可用）' } });
      return;
    }
    // §6.9 保留期（P5）：过期 → 懒标 transcript-expired + 拒绝核对（与工具面同口径）。
    if (isTranscriptExpired(node, deps.transcriptRetentionDays, Date.now())) {
      void store.memory.setIntegrity(node.memoryId, 'transcript-expired');
      sendJson(res, 200, {
        ok: false,
        error: {
          code: 'EXECMEM_TRANSCRIPT_EXPIRED',
          message: `原文已超保留期（transcriptRetentionDays=${String(deps.transcriptRetentionDays)} 天）——完整性已标记 transcript-expired（§6.9：摘要保留，不再提供原文核对）`,
        },
      });
      return;
    }
    const sq = deps.getSessionQuery();
    if (sq === null) {
      sendJson(res, 200, { ok: false, error: { code: 'EXECMEM_TRANSCRIPT_UNAVAILABLE', message: '宿主会话查询服务缺席（ctx.sessionQuery 不可用）' } });
      return;
    }
    const aroundRaw = url.searchParams.get('around_seq');
    const around = aroundRaw !== null && aroundRaw.trim() !== '' && Number.isFinite(Number(aroundRaw))
      ? Math.max(0, Math.trunc(Number(aroundRaw)))
      : evidence.sourceEventSeq;
    const before = numParam(url, 'before', 12);
    const after = numParam(url, 'after', 4);
    const result = await readTranscriptWindow(sq, evidence.sourceSessionId, around, {
      before,
      after,
      ...TRANSCRIPT_CAPS,
    }, deps.log);
    if (!result.ok) {
      if (result.code === 'SESSION_NOT_FOUND') {
        // §6.9 懒核对：面板路径与工具面同口径——原文缺席落失效标记。
        void store.memory.setIntegrity(node.memoryId, 'transcript-missing');
        sendJson(res, 200, {
          ok: false,
          error: { code: 'EXECMEM_TRANSCRIPT_MISSING', message: `${result.message ?? '原文已不可读'}——完整性已标记 transcript-missing（§6.9）` },
        });
        return;
      }
      sendJson(res, 200, { ok: false, error: { code: 'EXECMEM_TRANSCRIPT_FAILED', message: result.message ?? '转录窗口读取失败' } });
      return;
    }
    void store.memory.setIntegrity(node.memoryId, 'ok');
    sendJson(res, 200, {
      ok: true,
      executionId,
      memoryId: node.memoryId,
      transcript: {
        sessionId: result.sessionId,
        anchorSeq: result.anchorSeq,
        startSeq: result.startSeq,
        endSeq: result.endSeq,
        truncated: result.truncated,
        ...(result.replacedBy !== undefined ? { replacedBy: result.replacedBy } : {}),
        lines: result.lines,
      },
      // Nit 修复（2026-12-27）：来源行层级如实——执行记录在手（rec.level），L2 渲染「二级上下文会话」。
      transcriptText: renderTranscript(result, rec.level),
    });
  }

  // ---- POST action：面板取消动作（鉴权次序照抄 taskmgr 动作口） ----
  async function handleAction(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const token = tokenOf();
    if (token !== null && !isAuthorized(req, url, token)) {
      deny(res);
      return;
    }
    if (token === null && opts.tokenPending?.() === true) {
      sendJson(res, 503, { ok: false, reason: 'token-pending (admin token not yet available; action surface closed)' });
      return;
    }
    if (!originAllowed(req)) {
      sendJson(res, 403, { ok: false, reason: 'cross-origin origin/host mismatch (csrf guard)' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, reason: 'method-not-allowed' });
      return;
    }
    const raw = await readBody(req);
    if (raw === null || raw.length > MAX_BODY_BYTES) {
      sendJson(res, 413, { ok: false, reason: 'body-too-large' });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { ok: false, reason: 'bad-json' });
      return;
    }
    const shape = (typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    if (shape['action'] !== 'cancel') {
      sendJson(res, 400, { ok: false, reason: 'unknown-action (only cancel)' });
      return;
    }
    const executionId = typeof shape['execution_id'] === 'string' ? (shape['execution_id'] as string).trim() : '';
    const root = typeof shape['root'] === 'string' ? (shape['root'] as string).trim() : '';
    if (executionId === '' || root === '') {
      sendJson(res, 400, { ok: false, reason: 'execution_id and root required' });
      return;
    }
    const engine = deps.getEngine();
    if (engine === null) {
      sendJson(res, 503, { ok: false, reason: 'execmem engine unavailable' });
      return;
    }
    try {
      const outcome = await engine.cancel(executionId, root);
      if (outcome.error !== null) {
        sendJson(res, 200, { ok: false, error: outcome.error, executionId, ...(outcome.status !== null ? { status: outcome.status } : {}) });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        executionId,
        status: outcome.status,
        accepted: outcome.accepted,
        alreadySettled: outcome.alreadySettled,
        ...(outcome.cascadedChildren !== undefined ? { cascadedChildren: outcome.cascadedChildren } : {}),
      });
    } catch (e: unknown) {
      deps.log(`execmem action cancel failed: ${e instanceof Error ? e.message : String(e)}`);
      sendJson(res, 500, { ok: false, reason: 'internal-error' });
    }
  }

  return {
    routes: [
      { kind: 'exact', path: EXECPMEM_TREE_PATH, auth: 'anonymous', handler: handleTree },
      { kind: 'exact', path: EXECPMEM_TRANSCRIPT_PATH, auth: 'anonymous', handler: handleTranscript },
      { kind: 'exact', path: EXECPMEM_ACTION_PATH, auth: 'anonymous', handler: handleAction },
    ],
    dispose(): void {
      // 首版无持流面（SSE 留后续）——对称保留清理口。
    },
  };
}