/**
 * retry.ts — Gate1/Gate2 状态机 + 提交前重试策略（设计书 §5.13，模块 B7 的 TS 移植）。
 *
 * Gate1（提交前）：上游给出 2xx + text/event-stream（非流式：完整响应）确认
 * 「之前」，绝不向客户端提交任何状态——此窗口内的 5xx/传输错误可安全重试
 * （失败尝试由上游终止而非我方中断，不违 §6 原子性）。
 * Gate2（提交后）：已提交 SSE 状态后上游中途失败——不可重试（重试 = 双倍计费），
 * 只发一个终态 SSE error 帧再关流（零帧 EOF 视为 bug，绝不静默 EOF）。
 *
 * 退避：base×2^k ± 25% 抖动，cap maxDelayMs（默认 30s）；上游 Retry-After 作下限
 * （允许超过 cap——它是上游的硬要求）；Retry-After > passThroughAfterS（默认 120s）
 * 直通不重试（HiveMind 实证形态）。
 *
 * §5.13 v1.3-R1 条款（本文件强制遵守）：**重试尝试不重新入队、不重新等令牌桶**
 * ——重试发生在已持 slot 的原语窗口内（scheduler.dispatch 兑现）。
 *
 * §5.12 总尝试不变量（TS 键面口径，v0.10.0 注释勘误；P3 头注漂移再勘误）：
 * retry.gate1MaxAttempts = Gate1 域**单上游总尝试上限（含首次）**，缺省 2 =
 * 至多发 2 次上游请求（非「2 次重试共 3 次」的 maxRetries 语义）。**热路径实现**
 * 是 proxy.forwardWithRetry 的 `attempt >= maxAttempts` 即停（与本口径一致）；
 * 本文件 gate1DecideEx / gate1Decide 保留 JS 版函数形状，其判定为
 * `attempt > maxRetries`（第 maxRetries+1 次才 terminal，与热路径差一次）——
 * 该偏差仅 selfcheck 契约测试消费，不参与热路径（2026-11-07 审计「头注尝试数
 * 语义与实现漂移」的实况即此，热路径不受影响）。端到端总尝试 ≤
 * retry.maxTotalAttempts（缺省 6），由 normalizeConfig 机检（无 dshMaxRetries 键）。
 * 语义统一（含 E11 格7 判据联动）属登记项。
 *
 * 429 纪律（§5.13「429 不走重试通道」）：429 由调度路径处理（吸收重排队
 * ≤ absorb429Max 或透传 + Retry-After），gate1Decide 一律 terminal。
 *
 * 零依赖。
 */
import type { Gate1Decision } from '../types.js';

/** Gate1 默认可重试码集（429 不在其中——它走吸收通道，见 §5.13）。 */
export const DEFAULT_RETRYABLE_CODES: readonly number[] = Object.freeze([500, 502, 503, 504]);

/** Retry-After 直通阈值（秒）：上游要求更长冷却时把信号交给上层而非傻等。 */
export const DEFAULT_PASS_THROUGH_AFTER_S = 120;

/** 契约接口的扩展决策：补充 passThrough 标记（Retry-After 直通形态）。 */
export interface Gate1DecisionEx extends Gate1Decision {
  /** true = Retry-After 超直通阈值，不重试且应把上游响应原样透传（HiveMind 形态）。 */
  readonly passThrough?: boolean;
}

/**
 * 解析上游 Retry-After（秒数或 HTTP-date）。非法/缺失返回 null。
 * @returns 毫秒数
 */
export function parseRetryAfter(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const secs = Number(value.trim());
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

/** backoffDelayMs 的参数（全部带默认，jitter 可注入便于测试）。 */
export interface BackoffParams {
  /** 已失败尝试数（从 1 起计）。 */
  attempt: number;
  /** 基础退避，默认 1000ms。 */
  baseDelayMs?: number;
  /** 退避上限，默认 30000ms。 */
  maxDelayMs?: number;
  /** 上游 Retry-After（毫秒，作下限；null/≤0 忽略）。 */
  retryAfterMs?: number | null;
  /** 抖动因子源（默认 Math.random；jitter() ∈ [0,1)）。 */
  jitter?: () => number;
}

/**
 * 计算第 k 次重试的退避毫秒：base×2^(k-1) × (0.75+0.5·jitter)（±25%），
 * cap maxDelayMs；上游 Retry-After 为硬下限，允许超过 cap。
 */
export function backoffDelayMs(p: BackoffParams): number {
  const k = Math.max(1, p.attempt);
  const raw = (p.baseDelayMs ?? 1000) * 2 ** (k - 1);
  const jittered = raw * (0.75 + 0.5 * (p.jitter ?? Math.random)());
  const capped = Math.min(jittered, p.maxDelayMs ?? 30000);
  const ra = p.retryAfterMs ?? null;
  if (ra !== null && ra > 0) return Math.max(capped, ra);
  return capped;
}

/** gate1Decide 扩展参数（契约签名之外的全部行为旋钮；缺省值与 JS 版一致）。 */
export interface Gate1DecideExParams {
  /** 网关重试上限（默认 2 ⇒ 最多 3 次尝试）。 */
  maxRetries?: number;
  /** 可重试码集（默认 500/502/503/504）。 */
  retryableCodes?: readonly number[];
  /** 上游 Retry-After 原始头值。 */
  retryAfterHeader?: string | null;
  /** Retry-After 超过该秒数直通（默认 120）。 */
  passThroughAfterS?: number;
  /** 退避参数透传。 */
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: () => number;
}

/**
 * Gate1 完整决策（JS gate1Decide 的全语义版）：这次失败要不要重试、等多久。
 * 决策顺序：Retry-After 直通判定 → 状态码可重试性 → 尝试预算 → 退避计算。
 */
export function gate1DecideEx(
  status: number | null,
  attempt: number,
  p: Gate1DecideExParams = {},
): Gate1DecisionEx {
  const maxRetries = p.maxRetries ?? 2;
  const retryableCodes = p.retryableCodes ?? DEFAULT_RETRYABLE_CODES;
  const passThroughAfterS = p.passThroughAfterS ?? DEFAULT_PASS_THROUGH_AFTER_S;
  const retryAfterMs = parseRetryAfter(p.retryAfterHeader ?? null);
  if (retryAfterMs !== null && retryAfterMs > passThroughAfterS * 1000) {
    // >120s 硬限速直通：上游明确要求长冷却，等待不如把信号交给上层。
    return { action: 'terminal', delayMs: 0, reason: 'retry-after-passthrough', passThrough: true };
  }
  // status null = 网络错误（传输层失败），恒可重试。
  if (status !== null && !retryableCodes.includes(status)) {
    return { action: 'terminal', delayMs: 0, reason: `status-${status}-not-retryable` };
  }
  if (attempt > maxRetries) {
    return { action: 'terminal', delayMs: 0, reason: 'max-retries-exhausted' };
  }
  const delayMs = backoffDelayMs({
    attempt,
    retryAfterMs,
    ...(p.baseDelayMs !== undefined ? { baseDelayMs: p.baseDelayMs } : {}),
    ...(p.maxDelayMs !== undefined ? { maxDelayMs: p.maxDelayMs } : {}),
    ...(p.jitter !== undefined ? { jitter: p.jitter } : {}),
  });
  return { action: 'retry', delayMs, reason: status === null ? 'network-error' : `status-${status}` };
}

/**
 * 契约签名版 Gate1 决策（不带 Retry-After/直通上下文时的默认行为）。
 *
 * status 约定：0 = 网络错误（契约参数是 number，无法表达 null；沿用「网络错误
 * 恒可重试」语义）。429 一律 terminal（§5.13：429 不走重试通道，由调度路径吸收）。
 */
export function gate1Decide(status: number, attempt: number, maxAttempts: number): Gate1Decision {
  if (status === 429) {
    return { action: 'terminal', delayMs: 0, reason: 'status-429-absorb-domain' };
  }
  if (status === 0) {
    // 网络错误：预算未耗尽即重试。
    if (attempt > maxAttempts) {
      return { action: 'terminal', delayMs: 0, reason: 'max-retries-exhausted' };
    }
    return { action: 'retry', delayMs: backoffDelayMs({ attempt }), reason: 'network-error' };
  }
  return gate1DecideEx(status, attempt, { maxRetries: maxAttempts });
}

/** 429 是否走重试通道：否（§5.13）。由调度路径处理（吸收 ≤ absorb429Max 或透传）。 */
export function is429(status: number): boolean {
  return status === 429;
}

/**
 * 契约签名版 Gate2 终态帧加工：已提交后上游中途失败的收尾——**不可重试**，
 * 只产出一个结构化终态 body（proxy 负责写出并关流）。绝不静默 EOF
 * （客户端无从区分完成与断流）。
 *
 * @param status 已提交的 HTTP 状态（原样回传；SSE 已 200 提交则保持 200）
 * @param body   上游残留 body（若可读）；仅作诊断进诊断字段，不透传半截流
 * @returns 终态 { status, body }，body 为 `{ error: { type:'agentos_upstream_broken', … } }`
 */
export function gate2TerminalFrame(status: number, body: unknown): { status: number; body: unknown } {
  const detail = typeof body === 'string' ? body.slice(0, 512) : undefined;
  return {
    status,
    body: {
      error: {
        type: 'agentos_upstream_broken',
        message: 'upstream stream terminated after commit',
        ...(detail !== undefined && detail.trim() !== '' ? { upstreamEcho: detail } : {}),
      },
    },
  };
}

/**
 * Gate2 的 SSE 帧形态（JS 版 gate2TerminalFrame 的原语义）：单帧终态 SSE error +
 * `data: [DONE]` 收尾，供 proxy 直接写串。
 * @param detail 简短原因（不含敏感信息）
 */
export function gate2TerminalSseFrame(detail: string): string {
  const payload = JSON.stringify({
    error: {
      type: 'agentos_upstream_broken',
      message: `upstream stream terminated after commit: ${detail}`,
    },
  });
  return `data: ${payload}\n\ndata: [DONE]\n\n`;
}

/** 429 归域结果（§5.5）。 */
export type Domain429 = 'concurrency' | 'rate' | 'unknown';

/**
 * 429 域归因（§5.5，P1 简版启发式；真实响应头形态待 M7 实测校准）：
 * x-ratelimit-remaining/reset 可解析 → ≤1 为速率域，否则并发域；
 * 亚秒级 Retry-After 或无头 → 并发域；整窗边界/分钟级 → 速率域（P2 收令牌桶）。
 */
export function classify429(
  retryAfterMs: number | null,
  headers: Record<string, string | undefined> = {},
): Domain429 {
  const rl = headers['x-ratelimit-remaining'] ?? headers['x-ratelimit-reset'];
  if (typeof rl === 'string' && rl !== '') {
    const n = Number(rl);
    if (Number.isFinite(n)) return n <= 1 ? 'rate' : 'concurrency';
  }
  if (retryAfterMs === null) return 'unknown';
  return retryAfterMs <= 1500 ? 'concurrency' : 'rate';
}
