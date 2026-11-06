/**
 * errors.ts — 错误分类学 + HTTP 映射契约（设计书 §5.12，模块 B5 的 TS 移植）。
 *
 * 与 JS 版（lib/gateway/errors.js）的对应关系：
 * - ERROR_CONTRACT：code → { status, retryAfter, retryable, doc }，frozen；
 *   TS 契约（types.ts ErrorCode）收编为 11 个一等错误码，HTTP 映射沿用 §5.12 语义。
 * - GatewayError：机器可读码头 —— 响应头 `X-AgentOS-Error: <code>`（ +
 *   `X-AgentOS-Fingerprint` 指纹回声，§5.12），body 为结构化
 *   `{ error: { code, message, ...context } }`；实现契约接口 IGatewayError。
 * - BACKPRESSURE 用 429 + 大 Retry-After 的理由不变：dsh retry 只尊重
 *   ≤ maxDelayMs（默认 10s）的 Retry-After，超过即放弃，结构化错误直达模型促分批。
 *
 * 总尝试不变量（§5.12，v0.10.0 注释勘误——TS 键面无 maxRetries/dshMaxRetries）：
 * retry.gate1MaxAttempts（Gate1 域单上游总尝试上限，含首次）× 上游数 ≤
 * retry.maxTotalAttempts（缺省 6），由 normalizeConfig 机检（gateway 模块），
 * 本文件只承载分类学。
 *
 * 零依赖：仅 node: 内置模块类型，不 import 任何运行时包。
 */
import type { ErrorCode, ErrorFrame, IGatewayError } from './types.js';

/** 单条错误契约：HTTP 状态、Retry-After 语义、是否可重试、人读说明。 */
export interface ErrorContractEntry {
  /** 映射的 HTTP 状态码（§5.12 错误→HTTP 映射表）。 */
  readonly status: number;
  /** Retry-After 语义：'none' 不带；'header' 由 context.retryAfterMs 换算秒携带。 */
  readonly retryAfter: 'none' | 'header';
  /** 网关侧语义可重试性（BACKPRESSURE 对 dsh 期望「放弃」，故 false）。 */
  readonly retryable: boolean;
  /** 人读说明（进 GatewayError 默认 message 与审计）。 */
  readonly doc: string;
}

/**
 * 错误分类学：code → 契约（frozen）。键集 = 契约 ErrorCode 全集。
 *
 * 映射决策（对照 §5.12 表与 JS 版逐条）：
 * - QUEUE_TIMEOUT       → 503，无 Retry-After（自适应 deadline 触顶，零 token 失败，可重试）；
 * - ADMISSION_TIMEOUT   → 503 + Retry-After（T1 硬顶）；
 * - BACKPRESSURE        → 429 + 大 Retry-After，retryable=false（促分批，不被无脑重试）；
 * - DRAIN               → 503 + Retry-After≥剩余排水时间（退避自然对齐重启窗口）；
 * - UPSTREAM_FAILED     → 502（上游 5xx/网络错误聚合；JS 版分散在 GATE1 通道内）；
 * - GATE1_EXHAUSTED     → 502（Gate1 重试穷尽【抛出形态：传输层耗尽】；持续 5xx 的
 *   返回形态按 2026-10-15 定版走末个上游 5xx 原样透传，不发本帧——§5.12 定版注）；
 * - PRIMITIVE_BROKEN    → 502，retryable=false（Gate2 已提交后断流，重试=双倍计费）；
 * - WATCHDOG            → 504，retryable=false（watchdogMs/T2 在途硬顶看门狗击杀）；
 * - BUDGET_BLOCKED      → 503 + Retry-After=预算窗口剩余，retryable=false（§29.4-2
 *   预算用尽停受理「宁停不超」；v0.9.0 契约桩新增，仅壳层注入闸门时出现）；
 * - KILLED_OVERSIZE     → 502，retryable=false（§15-7 响应字节超限资源保护击杀，
 *   高-1 专项批新增；同请求重试必然再次超限且计费已发生。缓冲路径 = 本帧直接
 *   错误响应；SSE 路径响应头已随首块透出，码头无法回补——以流内中止帧
 *   `data: {"error":{"code":"KILLED_OVERSIZE",...}}` + `data: [DONE]` 收口，
 *   审计行 outcome=KILLED_OVERSIZE 承载机器可读口径）。
 */
export const ERROR_CONTRACT: Readonly<Record<ErrorCode, Readonly<ErrorContractEntry>>> =
  Object.freeze({
    QUEUE_TIMEOUT: Object.freeze({
      status: 503,
      retryAfter: 'none',
      retryable: true,
      doc: '自适应 deadline 触顶（排队中，未打上游，零 token 失败）',
    }),
    ADMISSION_TIMEOUT: Object.freeze({
      status: 503,
      retryAfter: 'header',
      retryable: true,
      doc: 'queueHardCapMs 硬顶（T1：到达→放行的总排队等待，§5.2；高-2 批由 deadlineMs 拆分更名）',
    }),
    BACKPRESSURE: Object.freeze({
      status: 429,
      retryAfter: 'header',
      // 对 dsh：期望放弃（大 Retry-After 超过其 maxDelayMs）；语义上「促分批」。
      retryable: false,
      doc: '队列满（queueMax），结构化错误促模型分批',
    }),
    DRAIN: Object.freeze({
      status: 503,
      retryAfter: 'header',
      retryable: true,
      doc: '优雅停机排水期，新请求不排队（队列已冻结）',
    }),
    UPSTREAM_FAILED: Object.freeze({
      status: 502,
      retryAfter: 'none',
      retryable: true,
      doc: '上游失败（5xx / 传输错误 / 上游声明不可用，§14.2 拒绝启用亦归此）',
    }),
    GATE1_EXHAUSTED: Object.freeze({
      status: 502,
      retryAfter: 'none',
      retryable: true,
      doc: 'Gate1 透明重试穷尽（传输层耗尽抛出形态；持续 5xx 返回形态=末个上游 5xx 透传，§5.12 定版注）',
    }),
    PRIMITIVE_BROKEN: Object.freeze({
      status: 502,
      retryAfter: 'none',
      retryable: false,
      doc: 'Gate2 已提交后上游中途断流（重试=双倍计费，只发终态帧）',
    }),
    WATCHDOG: Object.freeze({
      status: 504,
      retryAfter: 'none',
      retryable: false,
      doc: 'watchdogMs 硬顶看门狗击杀（T2 在途，高-2 批由 deadlineMs 拆分更名；重试大概率再超时，不重试）',
    }),
    BUDGET_BLOCKED: Object.freeze({
      status: 503,
      retryAfter: 'header',
      retryable: false,
      doc: '预算用尽停受理（宁停不超，§29.4-2；Retry-After=预算窗口剩余）',
    }),
    KILLED_OVERSIZE: Object.freeze({
      status: 502,
      retryAfter: 'none',
      retryable: false,
      doc: '响应字节超限中止转发（§15-7 资源保护非中断；SSE 路径=已透出部分+流内中止帧，缓冲路径=本帧错误响应）',
    }),
    GATEWAY_DISABLED: Object.freeze({
      status: 503,
      retryAfter: 'none',
      retryable: true,
      doc: '网关被管理员开关关闭（v0.12.0 面板/admin 可逆开关；拒绝新调度，在途跑完，重开即恢复）',
    }),
  });

/** 构造 GatewayError 的额外上下文。context 会平铺进响应 body 的 error 对象（脱敏：绝不含 API key）。 */
export interface GatewayErrorOptions {
  /** Retry-After 毫秒（换算为秒向上取整进响应头；>0 才携带）。 */
  readonly retryAfterMs?: number;
  /** 指纹回声（§5.12）：原样回显 dsh 重试指纹，进响应头与 body。 */
  readonly fingerprint?: string;
  /** 额外上下文（queueLen / waitEstimateMs / internal …），进 body.error 与审计行。 */
  readonly context?: Readonly<Record<string, unknown>>;
}

/**
 * 网关错误。所有网关主动返回的错误一律经由本类，保证：
 * - 机器可读码头进响应头 `X-AgentOS-Error: <code>`（dsh/doctor 可编程判别）；
 * - 指纹回声进响应头 `X-AgentOS-Fingerprint`（若提供）；
 * - body 为结构化 JSON `{ error: { code, message, ...context } }`。
 */
export class GatewayError extends Error implements IGatewayError {
  /** ERROR_CONTRACT 的键（契约 ErrorCode）。 */
  readonly code: ErrorCode;
  /** 映射的 HTTP 状态码（来自 ERROR_CONTRACT）。 */
  readonly status: number;
  /** 人读详情（进 body.error.message）。 */
  readonly detail: string;
  /** @inheritdoc ErrorFrame.retryAfterMs —— exactOptionalPropertyTypes：仅在提供时赋值。 */
  retryAfterMs?: number;
  /** @inheritdoc ErrorFrame.fingerprint —— 指纹回声。 */
  fingerprint?: string;
  /** 额外上下文（平铺进 body.error）。 */
  readonly context: Readonly<Record<string, unknown>>;

  /**
   * @param code ERROR_CONTRACT 的键；未知键直接抛 TypeError（编程错误，.fail-fast）。
   * @param detail 简短人读详情；不得包含敏感信息（key / key 前缀 / 完整请求体，§14.2）。
   * @param opts 可选 retryAfterMs / fingerprint / context。
   */
  constructor(code: ErrorCode, detail: string, opts: GatewayErrorOptions = {}) {
    const contract = ERROR_CONTRACT[code];
    if (contract === undefined) {
      throw new TypeError(`unknown gateway error code: ${String(code)}`);
    }
    super(`${code}: ${detail}`);
    this.name = 'GatewayError';
    this.code = code;
    this.status = contract.status;
    this.detail = detail;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.fingerprint !== undefined) this.fingerprint = opts.fingerprint;
    this.context = opts.context ?? {};
  }

  /** 响应头（含 Retry-After，单位秒，向上取整；含指纹回声头）。 */
  headers(): Record<string, string> {
    const h: Record<string, string> = { 'x-agentos-error': this.code };
    const ra = this.retryAfterMs;
    if (typeof ra === 'number' && ra > 0) h['retry-after'] = String(Math.ceil(ra / 1000));
    if (this.fingerprint !== undefined) h['x-agentos-fingerprint'] = this.fingerprint;
    return h;
  }

  /** 响应 body（JSON 字符串）：`{ error: { code, message, ...context } }`。 */
  body(): string {
    return JSON.stringify({
      error: {
        code: this.code,
        message: this.detail,
        ...this.context,
        ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
        ...(this.fingerprint !== undefined ? { fingerprint: this.fingerprint } : {}),
      },
    });
  }

  /** ndjson 审计行用的精简表示（不落 key：调用方 discipline，见 stats.ts 头注释）。 */
  audit(): Record<string, unknown> {
    return { code: this.code, status: this.status, ...this.context };
  }

  /** 便捷读取契约条目。 */
  get contract(): Readonly<ErrorContractEntry> {
    return ERROR_CONTRACT[this.code];
  }
}

/**
 * 把任意抛出物归一为 GatewayError。
 *
 * 语义差异说明（相对 JS 版）：JS 契约含 INTERNAL(500) 兜底码，但 TS 契约的
 * ErrorCode 未收录 INTERNAL（§5.12「不应出现；fail-open 优先」）。归一策略改为：
 * 已是 GatewayError → 原样返回；否则包成 UPSTREAM_FAILED(502) 并在 context 打
 * `internal: true` + 保留原始 message（self-health 据此告警），不再虚构 500 码。
 */
export function normalizeError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  const raw = err as { message?: unknown } | null | undefined;
  const detail = typeof raw?.message === 'string' ? raw.message : String(err);
  const e = new GatewayError('UPSTREAM_FAILED', detail, {
    context: { internal: true },
  });
  (e as { cause?: unknown }).cause = err;
  return e;
}

/** 便捷断言：把 ErrorFrame 形状（如 proxy 产出的码头）规整为可直接检查的对象。 */
export function asErrorFrame(f: ErrorFrame): ErrorFrame {
  return f;
}

/**
 * UNKNOWN_ROUTE（404，§5.1 / §5.12）：路径无 <upstreamId> 前缀 / 非法形状 / 空 rest，
 * 无目的地可转发。TS 契约的 ErrorCode 未收录 UNKNOWN_ROUTE（不可重试、非上游域），
 * 故以独立错误类承载，headers()/body() 与 GatewayError 同形（机器可读码头一致），
 * gateway 捕获时按 404 直出。契约码集之外的补充类，不改既有签名。
 */
export class UnknownRouteError extends Error {
  readonly code = 'UNKNOWN_ROUTE';
  readonly status = 404;
  readonly retryable = false;

  constructor(pathname: string) {
    super(`UNKNOWN_ROUTE: unaddressable path: ${pathname}`);
    this.name = 'UnknownRouteError';
  }

  headers(): Record<string, string> {
    return { 'x-agentos-error': this.code };
  }

  body(): string {
    return JSON.stringify({ error: { code: this.code, message: this.message } });
  }

  audit(): Record<string, unknown> {
    return { code: this.code, status: this.status };
  }
}
