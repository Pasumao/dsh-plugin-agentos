/**
 * types.ts — dsh-plugin-agentos 全模块共享类型契约（唯一基准）。
 *
 * 本文件是三个实现模块（routes/errors/retry · scheduler/proxy/stats ·
 * gateway/shell）之间的接口契约。任何跨模块签名改动必须先改这里。
 * 语义以本仓库 DESIGN.md（v2.3）为准；
 * 已退役的 legacy 实现（行为参照）发行史见 docs/CHANGELOG-legacy.md。
 */

// ---------- 配置（设计书 §14 全表） ----------

export interface GatewayConfig {
  port: number;
  /** upstream alias → 配置；路径寻址按 /<alias>/... 解析（§5.1） */
  upstreams: Record<string, UpstreamConfig>;
  gateway: {
    /** shadow = sem/queue 全部无穷大，纯代理 + 全遥测（A2） */
    mode: 'shadow' | 'enforce';
    /** 并发信号量（每 upstream，enforce 态生效） */
    concurrency: number;
    /** 队列 admission 超时 ms（QUEUE_TIMEOUT） */
    admissionTimeoutMs: number;
    /** 请求硬顶 ms（watchdog，T1） */
    deadlineMs: number;
    drainMs: number;
  };
  retry: {
    gate1MaxAttempts: number;
    /** 总尝试 ≤6 是不变量，normalizeConfig 必须机检（§5.12） */
    maxTotalAttempts: number;
    absorb429Max: number;
  };
  adminToken?: string;
  logDir?: string;
}

export interface UpstreamConfig {
  baseUrl: string;
  /** env 变量名；缺失时该 upstream 拒绝启用（§14.2 key 纪律） */
  apiKeyEnv: string;
  defaultPriority?: Priority;
  /** big.LITTLE 分档字段（§5.8，P2 消费） */
  class?: 'high' | 'batch';
}

export type Priority = 'high' | 'normal' | 'batch';

// ---------- 错误契约（§5.12 / B5） ----------

export type ErrorCode =
  | 'QUEUE_TIMEOUT'
  | 'ADMISSION_TIMEOUT'
  | 'BACKPRESSURE'
  | 'DRAIN'
  | 'UPSTREAM_FAILED'
  | 'GATE1_EXHAUSTED'
  | 'PRIMITIVE_BROKEN'
  | 'WATCHDOG';

/** 机器可读码头：响应头 X-AgentOS-Error + 结构化 body */
export interface ErrorFrame {
  status: number;
  code: ErrorCode;
  detail: string;
  retryAfterMs?: number;
  fingerprint?: string;
}

/** GatewayError 类本体由 errors.ts 实现，实现必须 implements ErrorFrame 并 extends Error。 */
export interface IGatewayError extends Error, ErrorFrame {}

// ---------- routes（§5.1 / B6） ----------

export interface ParsedPath {
  kind: 'upstream' | 'passthrough';
  alias?: string;
  rest: string;
}

/** alias 注册表 + 路径寻址（实现见 routes.ts） */
export declare class UpstreamRegistry {
  constructor(upstreams: Record<string, UpstreamConfig>);
  resolve(alias: string): UpstreamConfig | undefined;
  parsePath(pathname: string): ParsedPath;
  enabled(alias: string): boolean;
}

// ---------- retry（§5.13 Gate1/Gate2 / B7） ----------

export interface Gate1Decision {
  action: 'retry' | 'terminal';
  delayMs: number;
  reason: string;
}

export declare function gate1Decide(status: number, attempt: number, maxAttempts: number): Gate1Decision;
/** Gate2：终态帧加工（响应体/码头改写） */
export declare function gate2TerminalFrame(status: number, body: unknown): { status: number; body: unknown };

// ---------- proxy（§5.13 / §6 / §5.11） ----------

export interface ForwardOnceArgs {
  upstream: UpstreamConfig;
  apiKey: string;
  method: string;
  targetUrl: string;
  headers: Record<string, string>;
  body: Buffer | null;
  deadlineMs: number;
  signal?: AbortSignal;
}

export interface ForwardResult {
  status: number;
  headers: Record<string, string>;
  /** 非流式：完整 body；流式交给 tap 管道 */
  body: Buffer;
}

export declare function forwardOnce(args: ForwardOnceArgs): Promise<ForwardResult>;
/** Gate1 重试循环：slot 内自旋，不重新入队（v1.3-R1） */
export declare function forwardWithRetry(args: ForwardOnceArgs, maxAttempts: number): Promise<ForwardResult>;

// ---------- scheduler（§5.2 / §5.3 / §5.5） ----------

export interface SchedulableRequest {
  identity: string;
  priority: Priority;
  enqueueTs: number;
}

export interface SchedulerStats {
  upstreams: Record<string, {
    busy: number;
    sem: number;
    queues: Record<Priority, number>;
    stats: { admitted: number; completed: number; rejected: number };
  }>;
}

export declare function identityOf(headers: Record<string, string | string[] | undefined>, remoteInfo: { address?: string }, prefix: string): string;

/** 三队列 + DRR + starve/aging + 自适应 deadline + watchdog（§5.2，实现见 scheduler.ts） */
export declare class LlmScheduler {
  constructor(upstreams: string[], concurrency: number, opts: { mode: 'shadow' | 'enforce'; admissionTimeoutMs: number; deadlineMs: number });
  /** 获得执行名额；enforce 态排队，shadow 态直通 */
  acquire(upstream: string, req: SchedulableRequest): Promise<void>;
  release(upstream: string): void;
  absorb429(upstream: string, retryAfterMs: number): void;
  statsSnapshot(): SchedulerStats;
  dispose(): void;
}

// ---------- stats（§11 / C9） ----------

export declare class AuditLog {
  constructor(logDir: string | undefined, opts?: { flushEveryMs?: number; maxBuffered?: number });
  write(entry: Record<string, unknown>): void;
  dispose(): Promise<void>;
}

export declare class SelfHealth {
  /** 事件循环滞后采样；P50/95/99 */
  tick(): void;
  snapshot(): { p50: number; p95: number; p99: number };
}

// ---------- gateway / shell ----------

export interface StartedGateway {
  port: number;
  mode: 'primary' | 'client';
  close(): Promise<void>;
}

/** normalizeConfig：默认值合并（§14）+ 总尝试 ≤6 不变量机检 */
export declare function normalizeConfig(partial: unknown): GatewayConfig;
export declare function startGateway(cfg: GatewayConfig): Promise<StartedGateway>;
