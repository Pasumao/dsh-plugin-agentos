/**
 * execmem/sessionquery.ts — 宿主 ctx.sessionQuery 服务结构化最小面 + 有界转录读取
 * （设计书 docs/session-memory-master-design.md §6.3 证据坐标 / §6.6A 限定原文读取 → P2-B）。
 *
 * 宿主依据（实核）：
 *   - rc.5 app.asar 含 ctx.sessionQuery 服务（strings 实证）；kb 站点镜像
 *     reference/subsystems/session-query.md 载其 cordis API 面；
 *   - 范围过滤形状 = SessionResultRange { from?, to? }（含两端；
 *     packages/session-query/session-query/src/types.ts 实核，rc.4 源码树）；
 *   - filterEvents 返回 SessionEventSearchDocument（宿主提取的语义文本：消息、
 *     工具调用/结果、待办、失败与状态详情；推理块/被阻止提示词/结构事件/流分片除外）。
 *
 * 设计取舍（§6.3「读取时用 readEvent 取目标及有界上下文」的落地口径）：
 *   限定原文 = **filterEvents 语义文本窗口**（宿主代解码，避免插件自解 v4 原始
 *   事件的版本依赖风险）；listEvents 做存在性核对与 M2 锚点（捕获时最大 seq）；
 *   traceEvent 在场时对锚点事件补替换链核对（缺席跳过，不阻塞）。readEvent 的
 *   原始事件窗口不采用（解码风险同上）——漂移已报备 DESIGN.md §32。
 *
 * 零依赖纪律（仓库惯例）：不 import 任何 @deepseek-ai/*；服务面鸭子探测，
 * 缺席/形状漂移 → null = 诚实降级（证据坐标退会话级、transcript 档结构化拒绝），
 * 绝不炸宿主（§12.4 fail-open 同哲学）。单次调用带预算（宿主停摆兜底）。
 *
 * @module execmem/sessionquery
 */

/** 事件记录最小面（SessionEventRecord 子集；listEvents 消费）。 */
export interface SessionEventRecordFace {
  readonly seq: number;
  readonly type: string;
  readonly time?: number;
  readonly surface?: string;
}

/** 语义文档最小面（SessionEventSearchDocument 子集；filterEvents 消费）。 */
export interface SessionEventDocFace extends SessionEventRecordFace {
  readonly text: string;
}

/** 事件追踪最小面（SessionEventTrace 子集；traceEvent 在场时的替换核对消费）。 */
export interface SessionEventTraceFace {
  readonly replacedBy?: number;
  readonly replacementChain?: readonly number[];
}

/** ctx.sessionQuery 服务最小面（listEvents/filterEvents 必需；readEvent/traceEvent 可选增强）。 */
export interface SessionQueryFace {
  listEvents(sessionId: string): Promise<readonly SessionEventRecordFace[]>;
  filterEvents(sessionId: string, filters: readonly unknown[]): Promise<readonly SessionEventDocFace[]>;
  traceEvent?(request: { sessionId: string; seq: number }, signal?: AbortSignal): Promise<SessionEventTraceFace>;
}

/** 单次 sessionQuery 调用预算 ms（宿主停摆兜底——超时按当次失败处理，响亮降级）。 */
export const SQ_BUDGET_MS = 3_000;

/** 有界调用：超时/晚拒绝都收口（超时抛错由调用方 catch 降级；晚拒绝防未处理告警）。 */
export function withBudget<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  p.catch(() => { /* 超时后晚拒绝：预算分支已接管 */ });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} 超出预算（${ms}ms）`)), ms);
  });
  return Promise.race([p, budget]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

/** 鸭子探测（壳层 ctx.get('sessionQuery') 输出消费；形状漂移 → null）。 */
export function probeSessionQuery(raw: unknown): SessionQueryFace | null {
  if (raw === null || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o['listEvents'] !== 'function' || typeof o['filterEvents'] !== 'function') return null;
  return raw as SessionQueryFace;
}

/** 从错误对象抽稳定 code（SESSION_QUERY_* 封闭联合；非对象/无 code → undefined）。 */
export function sessionQueryErrorCode(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? code : undefined;
}

/**
 * M2 转录锚点（§6.3 证据坐标的 sourceEventSeq）：结算时子会话日志的最大 seq。
 * 缺席/失败 → null（坐标诚实退回会话级，P1 口径；不谎报锚点）。
 */
export async function captureTranscriptAnchor(
  sq: SessionQueryFace | null,
  sessionId: string | null,
  log: (line: string) => void,
): Promise<number | null> {
  if (sq === null || sessionId === null || sessionId === '') return null;
  try {
    const events = await withBudget(Promise.resolve(sq.listEvents(sessionId)), SQ_BUDGET_MS, 'listEvents');
    let max = -1;
    for (const ev of events) {
      if (typeof ev?.seq === 'number' && Number.isFinite(ev.seq) && ev.seq > max) max = ev.seq;
    }
    return max >= 0 ? max : null;
  } catch (e: unknown) {
    log(`execmem 转录锚点捕获失败（${e instanceof Error ? e.message : String(e)}）——证据坐标退回会话级`);
    return null;
  }
}

/** 转录窗口单条（有界截断后的语义文本行）。 */
export interface TranscriptLine {
  readonly seq: number;
  readonly type: string;
  readonly surface?: string;
  readonly text: string;
  readonly truncated: boolean;
}

/** 转录窗口读取结果（结构化；ok:false 带宿主/本地 code）。 */
export interface TranscriptWindowResult {
  readonly ok: boolean;
  /** 失败 code：UNAVAILABLE / SESSION_NOT_FOUND / WINDOW_FAILED / INTERNAL。 */
  readonly code?: string;
  readonly message?: string;
  readonly sessionId: string;
  readonly anchorSeq: number;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly lines: readonly TranscriptLine[];
  /** 窗口被事件数/总字符帽截断（true = 还有更多，按 around_seq 分段再读，§11）。 */
  readonly truncated: boolean;
  /** 锚点事件的直接替换事件 seq（traceEvent 在场时核对；缺席 = undefined 不谎报）。 */
  readonly replacedBy?: number;
}

/** 窗口读取参数（调用方钳制后传入；§6.6A.4「范围与条数限制」）。 */
export interface TranscriptWindowOpts {
  readonly before: number;
  readonly after: number;
  readonly perEventChars: number;
  readonly maxEvents: number;
  readonly maxTotalChars: number;
}

/**
 * 有界语义文本窗口读取（memory_read depth=transcript 消费）。
 * filterEvents 的 seq 范围子句 = { kind:'seq', from, to }（含两端，实核形状）。
 * 会话不存在/读取失败 → 结构化 code（调用方据此做证据失效标记，§6.9）。
 */
export async function readTranscriptWindow(
  sq: SessionQueryFace | null,
  sessionId: string,
  anchorSeq: number,
  opts: TranscriptWindowOpts,
  log: (line: string) => void,
): Promise<TranscriptWindowResult> {
  if (sq === null) {
    return { ok: false, code: 'UNAVAILABLE', message: '宿主会话查询服务缺席（ctx.sessionQuery 不可用）', sessionId, anchorSeq, startSeq: anchorSeq, endSeq: anchorSeq, lines: [], truncated: false };
  }
  const before = Math.max(0, Math.trunc(opts.before));
  const after = Math.max(0, Math.trunc(opts.after));
  const from = Math.max(0, anchorSeq - before);
  const to = anchorSeq + after;
  let docs: readonly SessionEventDocFace[];
  try {
    docs = await withBudget(
      Promise.resolve(sq.filterEvents(sessionId, [{ kind: 'seq', from, to }])),
      SQ_BUDGET_MS,
      'filterEvents',
    );
  } catch (e: unknown) {
    const code = sessionQueryErrorCode(e);
    if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      return { ok: false, code: 'SESSION_NOT_FOUND', message: `原生会话 ${sessionId} 已不在语料库（原文已删除或过期）`, sessionId, anchorSeq, startSeq: from, endSeq: to, lines: [], truncated: false };
    }
    const detail = e instanceof Error ? e.message : String(e);
    log(`execmem 转录窗口读取失败（${code ?? '未知'}：${detail}）`);
    return { ok: false, code: 'WINDOW_FAILED', message: `语义文本窗口读取失败（${code ?? detail}）`, sessionId, anchorSeq, startSeq: from, endSeq: to, lines: [], truncated: false };
  }

  // 截断管线：逐条文本帽 → 总字符帽 → 事件数帽（§11「单次回想大小有硬上限」）。
  const lines: TranscriptLine[] = [];
  let total = 0;
  let truncated = false;
  for (const doc of docs) {
    if (lines.length >= opts.maxEvents) { truncated = true; break; }
    const text = typeof doc?.text === 'string' ? doc.text : '';
    let lineText = text;
    let lineTruncated = false;
    if (lineText.length > opts.perEventChars) {
      lineText = `${lineText.slice(0, opts.perEventChars)}…`;
      lineTruncated = true;
    }
    if (total + lineText.length > opts.maxTotalChars) {
      const budget = opts.maxTotalChars - total;
      if (budget > 0) {
        lineText = `${lineText.slice(0, budget)}…`;
        lineTruncated = true;
      } else {
        truncated = true;
        break;
      }
    }
    total += lineText.length;
    lines.push({
      seq: typeof doc.seq === 'number' ? doc.seq : -1,
      type: typeof doc.type === 'string' ? doc.type : 'unknown',
      ...(typeof doc.surface === 'string' ? { surface: doc.surface } : {}),
      text: lineText,
      truncated: lineTruncated,
    });
  }
  if (docs.length > lines.length && !truncated) truncated = true;

  // traceEvent 替换核对（可选增强；缺席/失败跳过不阻塞——锚点仍如实）。
  let replacedBy: number | undefined;
  if (typeof sq.traceEvent === 'function') {
    try {
      const trace = await withBudget(
        Promise.resolve(sq.traceEvent({ sessionId, seq: anchorSeq })),
        SQ_BUDGET_MS,
        'traceEvent',
      );
      if (typeof trace?.replacedBy === 'number') replacedBy = trace.replacedBy;
    } catch { /* 核对缺席不阻塞转录返回（§12.4） */ }
  }

  return { ok: true, sessionId, anchorSeq, startSeq: from, endSeq: to, lines, truncated, ...(replacedBy !== undefined ? { replacedBy } : {}) };
}

/** 转录窗口渲染文本（工具结果里给模型看的有界原文；纯文本行式，不注入 HTML）。
 *  level（2026-12-27 Nit 修复）：2 = 来源行渲染「二级上下文会话」；3/缺席 = 「三级短会话」
 *  （不传层级参数的既有调用方零回归——与胶囊 levelName 同款判定）。 */
export function renderTranscript(result: TranscriptWindowResult, level?: 2 | 3 | null): string {
  const levelName = level === 2 ? '二级上下文会话' : '三级短会话';
  const head = `${levelName} ${result.sessionId} 有界转录（seq ${result.startSeq}–${result.endSeq}，锚点 ${result.anchorSeq}${result.replacedBy !== undefined ? `，锚点已被 seq ${result.replacedBy} 替换` : ''}）：`;
  const body = result.lines.map((l) => `[${l.seq}|${l.type}${l.surface !== undefined ? `|${l.surface}` : ''}] ${l.text}${l.truncated ? '…' : ''}`);
  const tail = result.truncated ? '（窗口已截断——用 memory_read 的 around_seq/before/after 分段再读）' : '';
  return [head, ...body, tail].filter((s) => s !== '').join('\n');
}