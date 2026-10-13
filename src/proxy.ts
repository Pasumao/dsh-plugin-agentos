/**
 * proxy.ts — 转发 / SSE 抽头 / 白名单注入 / 原子性与 watchdog（TS 移植版）
 *
 * 设计条款：DESIGN.md §5.11（tap 抽头与白名单注入）、§5.13（Gate1 重试不重新
 * 入队 v1.3-R1、Gate2 提交纪律）、§6（原子性/pendingSignal/异常终止）、
 * §6.3（killAfterMs watchdog）、§12.4（fail-open）。
 * 行为参照：plugins/dsh-plugin-agentos/lib/gateway/proxy.js（逐语义对照）。
 *
 * P1 参数决策（设计说明.md / §14）：
 *   - accept-encoding 强制 identity（保 SSE 可旁路解析与字节级透传，P1 决策）
 *   - Gate1 退避：base 1000ms × 2^k ± 25% 抖动，cap 30000ms；上游 Retry-After
 *     作下限（允许超 cap）；> passThroughAfterS（120s）直通不重试
 *   - 429 不走重试通道（§5.13）：原样返回给协调器做吸收重排队（≤absorb429Max）
 *   - 客户端断开只标记 clientGone（pendingSignal），继续 drain 上游到完整响应
 *     （计费已发生、掐断纯亏且丢缓存落盘点，§6）；唯一例外 killAfterMs（§6.3）
 *
 * 与 JS 版的接口差异（types.ts 契约所定）：
 *   - forwardOnce 为纯缓冲形态：完整收完上游响应再 resolve（转发/写客户端由
 *     gateway 协调器负责）；JS 版的流式 pipe / res 写出不在本层。
 *   - 实际 resolve 的对象是 ForwardResultDetail（ForwardResult 的运行时超集，
 *     附 tap/usage/ttfbMs/retryAfterMs/killed 等遥测），声明类型保持契约；
 *     gateway 协调器如需遥测可经 ForwardResultDetail 断言读取。
 *   - Gate1 决策本文件内联（不依赖 retry.js）：与 JS 版 retry.js gate1Decide
 *     逐参数同义（retryableCodes 500/502/503/504、passThroughAfterS=120）。
 */

import http from 'node:http';
import https from 'node:https';
import type { ForwardOnceArgs, ForwardResult } from './types.js';
import { matchUsage, mergeUsage } from './gateway/usage-adapter.js';
import type { CanonicalUsage, UsageVendor } from './gateway/usage-adapter.js';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);
const AGENTOS_HEADERS = /^x-agentos-/i;

const GATE1_RETRYABLE_CODES = [500, 502, 503, 504];
const GATE1_BASE_DELAY_MS = 1000;
const GATE1_MAX_DELAY_MS = 30000;
const PASS_THROUGH_AFTER_S = 120;

// ---------- P1 决策注释：whitelist 注入三守卫（§5.11）----------

/**
 * 白名单注入（§5.11）：仅 stream=true 的流式请求、仅顶层字段、messages 永不
 * 改动。三守卫：
 *   1. body 必须是对象（否则不动）；
 *   2. stream === true（DeepSeek 非流式带 stream_options 直接 400，M1 实测）；
 *   3. stream_options 缺失或非对象（已有值一律尊重，不覆盖）。
 * 返回浅拷贝（messages 引用不复制、内容不改）或 null（不注入）。
 */
export function injectUsage(bodyObj: unknown): Record<string, unknown> | null {
  if (typeof bodyObj !== 'object' || bodyObj === null || Array.isArray(bodyObj)) return null;
  const rec = bodyObj as Record<string, unknown>;
  if (rec['stream'] !== true) return null; // 守卫 2
  const so = rec['stream_options'];
  if (so !== undefined && typeof so === 'object' && so !== null) return null; // 守卫 3
  return { ...rec, stream_options: { include_usage: true } }; // 顶层字段注入，messages 不动
}

/**
 * SSE 旁路抽头（§5.11，P1 基础版）：TTFB（首个 content token 时刻）、usage
 * 嗅探（兼容「末 content chunk 附 usage」与「空 choices chunk」两形态，M1）、
 * finish_reason、字节计数。旁路解析失败绝不影响转发（调用方须 try/catch push）。
 */
export class SseTap {
  ttfbMs: number | null = null;
  usage: unknown = null;
  finishReason: unknown = null;
  bytes = 0;
  /** B4 canonical 归一 usage（逐帧 mergeUsage MAX 合并；不可识别恒 null）。 */
  canonical: CanonicalUsage | null = null;
  /** 最近一次可识别帧的 vendor（'unknown' = 尚无）。 */
  vendor: UsageVendor = 'unknown';
  /** mock 旁路头 x-sim-cache（C10 数据源之二；真实上游恒 null）。 */
  simCache: 'HIT' | 'MISS' | null = null;
  private buf = '';
  private firstByteAt: number | null = null;
  private readonly startAt = Date.now();
  private pending = '';

  /**
   * B4 旁路喂入（telemetry-notes §1.3）：原样存 usage 向后兼容 + MAX 归一存
   * canonical。解析失败/不可识别 → canonical 不动（§5.11-3 可告警不崩溃）。
   */
  offerUsage(raw: unknown): void {
    if (raw === null || raw === undefined) return;
    const m = matchUsage(raw);
    if (m === null) return;
    this.usage = raw;
    this.canonical = mergeUsage(this.canonical, m.usage);
    if (m.vendor !== 'unknown') this.vendor = m.vendor;
  }

  push(chunk: Buffer | string): void {
    if (this.firstByteAt === null) this.firstByteAt = Date.now();
    const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    this.bytes += b.length;
    this.buf = this.pending + b.toString('utf8');
    const lines = this.buf.split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) this.line(line.trim());
  }

  flush(): void {
    if (this.pending) this.line(this.pending.trim());
  }

  private line(line: string): void {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '' || payload === '[DONE]') return;
    let obj: unknown;
    try { obj = JSON.parse(payload); } catch { return; }
    if (typeof obj !== 'object' || obj === null) return;
    const rec = obj as Record<string, unknown>;
    // usage 嗅探：末 chunk / 空 choices chunk 两形态都取（后到覆盖先前的 null）；
    // 同帧喂 B4 适配层（原样 + canonical MAX 归一）。
    if (this.usage === null || rec['usage']) this.usage = rec['usage'] ?? this.usage;
    if (rec['usage'] !== undefined && rec['usage'] !== null) this.offerUsage(rec['usage']);
    const choices = rec['choices'];
    if (Array.isArray(choices) && choices.length > 0) {
      const c0 = choices[0];
      if (typeof c0 === 'object' && c0 !== null) {
        const crec = c0 as Record<string, unknown>;
        if (crec['finish_reason']) this.finishReason = crec['finish_reason'];
        if (this.ttfbMs === null) {
          const delta = (crec['delta'] as Record<string, unknown> | undefined)?.['content']
            ?? (crec['message'] as Record<string, unknown> | undefined)?.['content'];
          if (typeof delta === 'string' && delta !== '') this.ttfbMs = Date.now() - this.startAt;
        }
      }
    }
  }
}

/** forwardOnce 实际返回的运行时超集（声明返回类型仍为契约的 ForwardResult）。 */
export interface ForwardResultDetail extends ForwardResult {
  /** 429 时解析后的 Retry-After（毫秒；无头 null）。 */
  retryAfterMs?: number | null;
  retryAfterHeader?: string | null;
  /** 上游 5xx / 传输错误 → Gate1 可重试。 */
  retryable?: boolean;
  killed?: boolean; // killAfterMs watchdog 触发（§6.3）
  error?: string | null;
  serviceMs?: number;
  isSse?: boolean;
  tap?: SseTap;
  /** B4 非流式 canonical usage（2xx JSON 体 usage 字段适配产物；流式在 tap.canonical）。 */
  canonical?: CanonicalUsage | null;
  /** 上游是否交付了可识别 usage（§5.11-3：不可识别计 false）。 */
  usagePresent?: boolean;
  vendor?: UsageVendor;
  /** mock 旁路头 x-sim-cache（流式同tap.simCache；真实上游恒 null）。 */
  simCache?: 'HIT' | 'MISS' | null;
}

/**
 * 解析上游 Retry-After（秒数或 HTTP-date）。非法/缺失返回 null（同 JS retry.js）。
 */
export function parseRetryAfter(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const secs = Number(value.trim());
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

/**
 * 单次上游尝试。绝不向调用方提交任何「中间」状态——Gate1 提交纪律：
 * 本层完整缓冲响应后才 resolve；流式响应同样完整缓冲（tap 旁路嗅探），
 * 2xx + text/event-stream 与 4xx 透传在此统一为 status/body 交付。
 *
 * 原子性（§6）：signal 只用于标记 clientGone（pendingSignal）——客户端断开
 * 不 abort 上游，继续 drain 到完整响应；唯一例外 killAfterMs watchdog。
 */
export function forwardOnce(args: ForwardOnceArgs): Promise<ForwardResult> {
  return new Promise<ForwardResult>((resolve) => {
    const url = new URL(args.targetUrl);
    const isTls = url.protocol === 'https:';
    const transport = isTls ? https : http;

    // 请求头：剥离 hop-by-hop 与 x-agentos-*（内部头绝不外泄，§5.1）；
    // host / authorization / accept-encoding=identity（P1 决策）由本层定死。
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(args.headers)) {
      if (HOP_BY_HOP.has(k.toLowerCase()) || AGENTOS_HEADERS.test(k)) continue;
      headers[k] = v;
    }
    headers['host'] = url.host;
    headers['authorization'] = `Bearer ${args.apiKey}`;
    headers['accept-encoding'] = 'identity';
    const body = args.body ?? Buffer.alloc(0);
    headers['content-length'] = String(body.length);

    const startedAt = Date.now();
    const tap = new SseTap();
    let settled = false;
    let clientGone = false; // pendingSignal（§6.1）
    let killed = false;
    const chunks: Buffer[] = [];

    const finish = (r: ForwardResultDetail): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      r.serviceMs = Date.now() - startedAt;
      if (r.isSse) { tap.flush(); r.tap = tap; }
      resolve(r);
    };

    // 客户端断开：不 abort 上游（原语跑完才不浪费计费、才保住缓存落盘点，§6）。
    args.signal?.addEventListener('abort', () => { clientGone = true; }, { once: true });
    void clientGone; // drain 不受其影响；遥测经 signal 的 reason 由协调器侧观测

    // killAfterMs watchdog（§6.3）：超硬顶视为上游故障，允许断开——这不是中断。
    const killTimer = setTimeout(() => {
      killed = true;
      upstreamReq.destroy(new Error(`killAfterMs ${args.deadlineMs}ms exceeded`));
    }, args.deadlineMs);
    killTimer.unref?.();

    const upstreamReq = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (isTls ? 443 : 80),
        path: url.pathname + url.search,
        method: args.method,
        headers,
      },
      (upRes) => {
        const status = upRes.statusCode ?? 502;
        const raHeader = upRes.headers['retry-after'] ?? null;
        const raStr = Array.isArray(raHeader) ? (raHeader[0] ?? null) : raHeader;
        const contentType = upRes.headers['content-type'];
        const isSse = /text\/event-stream/i.test(String(contentType ?? ''));
        // mock 旁路头（C10 数据源之二）：流式记到 tap；非流式随 detail 交付。
        const scRaw = upRes.headers['x-sim-cache'];
        const sc0 = Array.isArray(scRaw) ? (scRaw[0] ?? null) : scRaw;
        const simCache = sc0 === 'HIT' || sc0 === 'MISS' ? sc0 : null;
        if (isSse) tap.simCache = simCache;

        upRes.on('data', (c: Buffer) => {
          chunks.push(c);
          if (isSse) {
            try { tap.push(c); } catch { /* 旁路解析绝不影响转发 */ }
          }
        });
        upRes.on('end', () => {
          const bodyBuffer = Buffer.concat(chunks);
          // B4 非流式旁路（telemetry-notes §1.3）：2xx JSON 体 usage 字段适配；
          // 解析失败不影响转发（§5.11-3 旁路纪律）。
          let canonical: CanonicalUsage | null = null;
          let vendor: UsageVendor = 'unknown';
          if (!isSse && status >= 200 && status < 300) {
            try {
              const parsed = JSON.parse(bodyBuffer.toString('utf8')) as { usage?: unknown } | null;
              if (parsed !== null && typeof parsed === 'object') {
                const m = matchUsage(parsed.usage);
                if (m !== null) {
                  canonical = m.usage;
                  vendor = m.vendor;
                }
              }
            } catch { /* 旁路解析绝不影响转发 */ }
          }
          const detail: ForwardResultDetail = {
            status,
            headers: flattenHeaders(upRes.headers),
            body: bodyBuffer,
            isSse,
            retryAfterMs: parseRetryAfter(raStr),
            retryAfterHeader: raStr,
            // 429 不走重试通道（§5.13）——由协调器做吸收/透传；
            // 5xx 与 ≥600 异常码 → Gate1 可重试；4xx 透传；2xx/3xx ok。
            retryable: status >= 500,
            killed,
            canonical,
            usagePresent: canonical !== null,
            vendor,
            simCache,
          };
          finish(detail);
        });
        upRes.on('error', (err: Error) => {
          // 响应中途断：未到完整缓冲点，按 Gate1 可重试交付（未提交语义）。
          finish({
            status,
            headers: flattenHeaders(upRes.headers),
            body: Buffer.concat(chunks),
            isSse,
            retryable: true,
            retryAfterMs: parseRetryAfter(raStr),
            retryAfterHeader: raStr,
            killed,
            error: String(err?.message ?? err),
          });
        });
        upRes.resume(); // data 监听已在流动模式；此调用确保无监听时也不悬挂
      },
    );

    upstreamReq.on('error', (err: Error) => {
      // 请求阶段（连接失败等）：未提交，Gate1 可重试；killAfterMs 触发的
      // destroy 走同类路径（killed 标记归因，§6.3）。
      finish({
        status: 502,
        headers: {},
        body: Buffer.alloc(0),
        retryable: true,
        retryAfterMs: null,
        retryAfterHeader: null,
        killed,
        error: String(err?.message ?? err),
      });
    });

    upstreamReq.end(body);
  });
}

/**
 * Gate1 重试循环（§5.13）：本函数运行期间 slot 保持（调用方在 acquire 之后再
 * 调本函数即可——重试不重新排队、不重新等桶，v1.3-R1）。
 * 429 与最终失败原样返回给协调器，由其决定吸收重排队或透传。
 *
 * §14.1 per-upstream 覆盖（0.5.0）：policy.retryableCodes 在场时按码集判定
 * 可重试（含 502 传输错误形态——码集不含 502 即不重试，语义如实交给配置方）；
 * 缺省维持原行为（5xx 可重试）。
 */
export interface Gate1RetryPolicy { retryableCodes?: readonly number[] }

export async function forwardWithRetry(
  args: ForwardOnceArgs,
  maxAttempts: number,
  policy?: Gate1RetryPolicy,
): Promise<ForwardResult> {
  const codes = policy?.retryableCodes;
  let attempt = 0;
  for (;;) {
    attempt++;
    const r = (await forwardOnce(args)) as ForwardResultDetail;
    // 429 一律立即返回（§5.13「429 不走重试通道」）：吸收/透传由协调器决定。
    // 0.2.1 前写成 `r.status !== 429 && !r.retryable` ——429 落进重试分支，
    // slot 内退避重试最长 30s×次数，恰与吸收循环设计相抵（README 已知张力，
    // 0.2.2 修复，smoke C3 口径同步改回）。
    const retryable = codes !== undefined
      ? r.status >= 400 && r.status < 600 && codes.includes(r.status)
      : r.retryable;
    if (r.status === 429 || !retryable) return r;
    const retryAfterMs = r.retryAfterMs ?? null;
    if (retryAfterMs !== null && retryAfterMs > PASS_THROUGH_AFTER_S * 1000) {
      // >120s 硬限速直通：上游明确要求长冷却，等待不如把信号交给上层（retry.js 同义）。
      return r;
    }
    if (attempt >= Math.max(1, maxAttempts)) return r;
    // 退避：base×2^k ± 25% 抖动，cap 30s；上游 Retry-After 作下限（可超 cap）。
    const raw = GATE1_BASE_DELAY_MS * 2 ** (attempt - 1);
    const jittered = raw * (0.75 + 0.5 * Math.random());
    const delayMs = Math.max(Math.min(jittered, GATE1_MAX_DELAY_MS), retryAfterMs ?? 0);
    await sleep(delayMs); // 退避期保持 slot（§5.13：不丢公平位、不与回声窗纠缠）
  }
}

/** 响应头出站改写：剥 hop-by-hop 与 content-encoding（identity 强制后的防御性剥离）。 */
function flattenHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (lk === 'content-encoding') continue; // 强制 identity；防御性剥掉
    if (Array.isArray(v)) { if (v.length > 0 && v[0] !== undefined) out[k] = v.join(', '); }
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
