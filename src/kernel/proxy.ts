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
 *   - forwardOnce 双形态（高-1 专项批，§5.2 流式透传红线落地）：
 *     ① SSE（text/event-stream 且 2xx）+ args.onChunk 在场 → 逐块 pipe——首块
 *     随上游首字节经 onChunk 透出（info 携带响应头定版，回调方在首块前写头），
 *     转发/写客户端由本层驱动、协调器只收尾；② 其余（非 SSE / 非 2xx / 无
 *     onChunk）→ 纯缓冲，完整收完上游响应再 resolve（旧行为逐位不变）。
 *   - 响应字节上限 args.maxResponseBytes（§15-7）：累计字节（SSE 按流累计）超过
 *     即 destroy 上游并产出 KILLED_OVERSIZE——SSE 已 pipe 路径 = 已透出部分 +
 *     流内中止帧（detail.errorCode 供协调器审计）；缓冲路径 = detail.errorCode
 *     由协调器出 502 错误帧。缺省/非法 = 不限（fail-open 等旧调用点零变化）。
 *   - 实际 resolve 的对象是 ForwardResultDetail（ForwardResult 的运行时超集，
 *     附 tap/usage/ttfbMs/retryAfterMs/killed 等遥测），声明类型保持契约；
 *     gateway 协调器如需遥测可经 ForwardResultDetail 断言读取。
 *   - Gate1 决策本文件内联（不依赖 retry.js）：与 JS 版 retry.js gate1Decide
 *     逐参数同义（retryableCodes 500/502/503/504、passThroughAfterS=120）。
 */

import http from 'node:http';
import https from 'node:https';
import type { ForwardOnceArgs, ForwardResult } from '../types.js';
import { GatewayError } from '../errors.js';
import { matchUsage, mergeUsage } from '../gateway/usage-adapter.js';
import type { CanonicalUsage, UsageVendor } from '../gateway/usage-adapter.js';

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
  private pendingBytes: Buffer = Buffer.alloc(0);
  private firstByteAt: number | null = null;
  private readonly startAt = Date.now();
  private pendingLine = '';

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
    // P3：多字节 UTF-8 跨 chunk 边界防御——此前 pending 存「已解码字符串」，
    // chunk 尾部切在多字节字符中间时 toString('utf8') 产出 U+FFFD 替换符，
    // 该帧 JSON.parse 恒败 → 末 chunk 的 usage 帧静默丢失。现在 pending 存
    // **原始字节**，每次拼接后只解码「完整 UTF-8 前缀」（尾部回扫 ≤3 字节找
    // lead byte，序列不完整则留待下一 chunk），完整字符永不因分块而损坏。
    const buf = this.pendingBytes.length === 0 ? b : Buffer.concat([this.pendingBytes, b]);
    const cut = utf8SafeCut(buf);
    this.pendingBytes = buf.subarray(cut);
    const lines = (this.pendingLine + buf.toString('utf8', 0, cut)).split('\n');
    this.pendingLine = lines.pop() ?? '';
    for (const line of lines) this.line(line.trim());
  }

  flush(): void {
    if (this.pendingLine) this.line(this.pendingLine.trim());
    // 收尾兜底：残留的不完整 UTF-8 序列（正常 SSE 流不会出现）按容错解码，
    // 不让最后半帧 usage 因切分残留而丢。
    if (this.pendingBytes.length > 0) {
      const tail = this.pendingBytes.toString('utf8');
      this.pendingBytes = Buffer.alloc(0);
      const idx = tail.indexOf('\n');
      if (idx === -1) this.pendingLine += tail;
      else {
        this.line((this.pendingLine + tail.slice(0, idx)).trim());
        const rest = tail.slice(idx + 1);
        if (rest !== '') this.line(rest.trim());
      }
      if (this.pendingLine) { this.line(this.pendingLine.trim()); this.pendingLine = ''; }
    }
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
  /** 高-1 专项批：SSE 已 pipe（块已交 onChunk 透出）——协调器不得再写头/写体。 */
  piped?: boolean;
  /** 高-1 专项批：KILLED_OVERSIZE 触发（maxResponseBytes 超限中止）。 */
  oversize?: boolean;
  /** 高-1 专项批：网关错误码（KILLED_OVERSIZE / piped 中途断流 PRIMITIVE_BROKEN）；
   *  缓冲路径由协调器按契约出错误帧，piped 路径帧已附流内、协调器仅审计。 */
  errorCode?: import('../types.js').ErrorCode | null;
  /**
   * v0.20.1 BUG-2：传输层失败标记（本次尝试自始至终没有拿到完整上游响应——
   * 连接阶段失败 / 响应未提交前断流）。forwardWithRetry 据此在重试穷尽时抛
   * GatewayError('GATE1_EXHAUSTED')（§5.12 抛出形态：502 帧 + x-agentos-error
   * 码头），而非把合成 502 空 body 当普通响应透传给协调器。
   * 持续 5xx（上游真回过响应）不置位 → 维持「末个上游 5xx 原样透传」返回形态。
   */
  transportError?: boolean;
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
 * 缓冲形态完整收完响应后才 resolve；SSE pipe 形态（onChunk 在场 + isSse + 2xx）
 * 则自首个上游块起逐块透出并记 piped——此后不可重试（客户端已见部分响应，
 * 重试 = 双份流），中途断流按 Gate2 已提交语义收 PRIMITIVE_BROKEN 单帧终态
 * （retryable=false，DESIGN §6.4 / E7 扩展口径）。2xx + text/event-stream 与
 * 4xx 透传在此统一为 status/body 交付（piped 时 body 恒为空 Buffer，字节账在
 * tap.bytes——「pipe 直转不落内存」，§15-7）。
 *
 * 原子性（§6）：signal 只用于标记 clientGone（pendingSignal）——客户端断开
 * 不 abort 上游，继续 drain 到完整响应；唯一例外 killAfterMs watchdog 与
 * maxResponseBytes 超限（两者都是网关资源保护击杀，非中断）。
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
    // 高-1 专项批（§15-7）：响应字节上限；非法/缺席 = 不限（旧行为）。
    const limitRaw = args.maxResponseBytes;
    const limit = typeof limitRaw === 'number' && Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.floor(limitRaw)
      : null;
    let total = 0;
    let piped = false;
    let oversize = false;

    /** SSE 流内中止帧（KILLED_OVERSIZE / Gate2 PRIMITIVE_BROKEN 单帧终态，§6.4）。 */
    const streamAbortFrame = (code: string, message: string): Buffer =>
      Buffer.from(
        `\ndata: ${JSON.stringify({ error: { code, message } })}\n\ndata: [DONE]\n\n`,
        'utf8',
      );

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

        // 高-1 专项批（§5.2 流式透传）：SSE 真 pipe 判定——仅 SSE 且 2xx 且回调
        // 在场；非 2xx（含 5xx/429）绝不 pipe，Gate1 重试语义原样保留。
        const head = flattenHeaders(upRes.headers);
        const canPipe = isSse && status >= 200 && status < 300 && typeof args.onChunk === 'function';
        const emit = (c: Buffer): void => {
          if (!canPipe) return;
          piped = true;
          try { args.onChunk?.(c, { status, headers: head }); } catch { /* 回调方故障不影响上游 drain */ }
        };

        upRes.on('data', (c: Buffer) => {
          // §15-7 字节上限：先记账后透出；超限 = 资源保护击杀（非中断）——
          // destroy 上游，SSE 已透出部分保持原样、追加流内中止帧；缓冲路径
          // 直接以 KILLED_OVERSIZE 错误帧交付（error handler 被 settled 挡住）。
          if (limit !== null && total + c.length > limit) {
            oversize = true;
            const msg = `response exceeded maxResponseBytes=${limit} bytes (§15-7)`;
            if (canPipe && piped) {
              emit(streamAbortFrame('KILLED_OVERSIZE', msg));
              finish({
                status,
                headers: head,
                body: Buffer.alloc(0),
                isSse,
                retryable: false,
                retryAfterMs: parseRetryAfter(raStr),
                retryAfterHeader: raStr,
                killed,
                piped: true,
                oversize: true,
                errorCode: 'KILLED_OVERSIZE',
                error: msg,
                canonical: null,
                usagePresent: false,
                vendor: 'unknown',
                simCache,
              });
            } else {
              finish({
                status,
                headers: head,
                body: Buffer.alloc(0),
                isSse,
                retryable: false,
                retryAfterMs: parseRetryAfter(raStr),
                retryAfterHeader: raStr,
                killed,
                oversize: true,
                errorCode: 'KILLED_OVERSIZE',
                error: msg,
              });
            }
            upRes.destroy(new Error(msg));
            return;
          }
          total += c.length;
          if (!canPipe) chunks.push(c); // pipe 形态不落内存（§15-7「pipe 直转不落内存」）
          if (isSse) {
            try { tap.push(c); } catch { /* 旁路解析绝不影响转发 */ }
          }
          emit(c);
        });
        upRes.on('end', () => {
          const bodyBuffer = canPipe && piped ? Buffer.alloc(0) : Buffer.concat(chunks);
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
          // B4 流式旁路收口（2026-10-30 接线 bug 修复）：SSE 的 usage 由 SseTap 逐帧
          // mergeUsage(MAX) 合并进 tap.canonical（finish() 已 flush+挂 detail.tap），
          // 此前 detail 只看非流式 body 分支 ⇒ 流式请求 usagePresent 恒 false、
          // 台账恒 usage_absent ⇒ 面板 tok/s / 累计 token 全零（可视化「数据不动」根因二）。
          if (isSse) {
            canonical = tap.canonical;
            vendor = tap.vendor;
          }
          const detail: ForwardResultDetail = {
            status,
            headers: head,
            body: bodyBuffer,
            isSse,
            retryAfterMs: parseRetryAfter(raStr),
            retryAfterHeader: raStr,
            // 429 不走重试通道（§5.13）——由协调器做吸收/透传；
            // 5xx 与 ≥600 异常码 → Gate1 可重试；4xx 透传；2xx/3xx ok。
            // piped 后不可重试（客户端已见部分响应，重试 = 双份流）。
            retryable: status >= 500 && !piped,
            killed,
            ...(canPipe && piped ? { piped: true } : {}),
            canonical,
            usagePresent: canonical !== null,
            vendor,
            simCache,
          };
          finish(detail);
        });
        upRes.on('error', (err: Error) => {
          // KILLED_OVERSIZE destroy 等已收口场景：settled 后不再附任何流内帧。
          if (settled) return;
          // 响应中途断：未提交（未 pipe）→ 按 Gate1 可重试交付；已 pipe →
          // Gate2 已提交语义：PRIMITIVE_BROKEN 单帧终态附流内，绝不重试（§6.4）。
          const msg = String(err?.message ?? err);
          if (canPipe && piped) {
            emit(streamAbortFrame('PRIMITIVE_BROKEN', `upstream stream broke after ${tap.bytes} bytes (§6.4)`));
            finish({
              status,
              headers: head,
              body: Buffer.alloc(0),
              isSse,
              retryable: false,
              retryAfterMs: parseRetryAfter(raStr),
              retryAfterHeader: raStr,
              killed,
              piped: true,
              errorCode: 'PRIMITIVE_BROKEN',
              error: msg,
            });
            return;
          }
          finish({
            status,
            headers: head,
            body: Buffer.concat(chunks),
            isSse,
            retryable: true,
            retryAfterMs: parseRetryAfter(raStr),
            retryAfterHeader: raStr,
            killed,
            transportError: true, // 未提交（未 pipe）即断流 = 传输层失败（v0.20.1 BUG-2）
            error: msg,
          });
        });
        upRes.resume(); // data 监听已在流动模式；此调用确保无监听时也不悬挂
      },
    );

    upstreamReq.on('error', (err: Error) => {
      // 请求阶段（连接失败等）：未提交，Gate1 可重试；killAfterMs 触发的
      // destroy 走同类路径（killed 标记归因，§6.3）。
      // v0.20.1 BUG-2：置 transportError——forwardWithRetry 穷尽后据此抛
      // GATE1_EXHAUSTED（§5.12 抛出形态），不再把合成 502 空 body 当响应透传。
      finish({
        status: 502,
        headers: {},
        body: Buffer.alloc(0),
        retryable: true,
        retryAfterMs: null,
        retryAfterHeader: null,
        killed,
        transportError: true,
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
 * v0.20.1 BUG-2（§5.12 抛出形态）：传输层耗尽——重试穷尽（或码集不重试）时
 * 末次尝试仍是传输层失败（连接阶段失败 / 未提交即断流，transportError=true）→
 * 抛 GatewayError('GATE1_EXHAUSTED')，由协调器出 502 帧 + x-agentos-error 码头
 * （gateway 协调器 catch 分支原样接住：P2.5 escalate 联动 + writeFrame）。
 * 持续 5xx（上游真回过响应）维持「末个上游 5xx 原样透传」返回形态，不发本帧
 * （errors.ts §5.12 定版注：GATE1_EXHAUSTED 仅传输层耗尽抛出形态在场）。
 *
 * §14.1 per-upstream 覆盖（0.5.0）：policy.retryableCodes 在场时按码集判定
 * 可重试（含 502 传输错误形态——码集不含 502 即不重试，语义如实交给配置方；
 * 不重试的传输层失败同样抛 GATE1_EXHAUSTED——合成 502 空 body 原样透传从未
 * 是有用的交付物）；缺省维持原行为（5xx 可重试）。
 */
export interface Gate1RetryPolicy { retryableCodes?: readonly number[] }

export async function forwardWithRetry(
  args: ForwardOnceArgs,
  maxAttempts: number,
  policy?: Gate1RetryPolicy,
): Promise<ForwardResult> {
  const codes = policy?.retryableCodes;
  let attempt = 0;
  // v0.20.1 BUG-2：传输层耗尽抛出（§5.12）。attendants：attempts=实际尝试数、
  // lastError=末次传输错误原文（审计与帧 detail 复用；不含 key）。
  const throwTransportExhausted = (r: ForwardResultDetail): never => {
    throw new GatewayError('GATE1_EXHAUSTED', `transport-layer failure exhausted Gate1 retries: ${r.error ?? 'unknown transport error'}`, {
      context: { attempts: attempt, lastError: r.error ?? null },
    });
  };
  for (;;) {
    attempt++;
    const r = (await forwardOnce(args)) as ForwardResultDetail;
    // AG-7：killed（killTimer 已 destroy 请求）→ 终止重试、立即返回。watchdog
    // 竞速落败的后台转发（协调器侧 504 已交付、本 Promise 结果被丢弃）由此不再
    // 向上游发起下一发——旧逻辑 killed 只作归因标记不参与可重试判定，第二发
    // 照发（计费泄漏）。返回形态（而非抛 GATE1_EXHAUSTED）：killTimer 与协调器
    // 的 watchdog race 同刻（同用 args.deadlineMs），若在此抛出会以微任务时序
    // 抢跑 race，把协调器已定的 504 WATCHDOG 翻成 502 帧（H2-b 竞速回归）；
    // 终态归 WATCHDOG 由协调器按 r.killed 判定收口。
    if (r.killed === true) return r;
    const transport = r.transportError === true;
    // 429 一律立即返回（§5.13「429 不走重试通道」）：吸收/透传由协调器决定。
    // 0.2.1 前写成 `r.status !== 429 && !r.retryable` ——429 落进重试分支，
    // slot 内退避重试最长 30s×次数，恰与吸收循环设计相抵（README 已知张力，
    // 0.2.2 修复，smoke C3 口径同步改回）。
    const retryable = codes !== undefined
      ? r.status >= 400 && r.status < 600 && codes.includes(r.status)
      : r.retryable;
    if (r.status === 429 || !retryable) {
      if (transport) return throwTransportExhausted(r); // 码集不含 502 → 不重试，但照样出抛出形态帧
      return r;
    }
    const retryAfterMs = r.retryAfterMs ?? null;
    if (retryAfterMs !== null && retryAfterMs > PASS_THROUGH_AFTER_S * 1000) {
      // >120s 硬限速直通：上游明确要求长冷却，等待不如把信号交给上层（retry.js 同义）。
      if (transport) return throwTransportExhausted(r); // 防御：传输错误无 Retry-After，恒不达此
      return r;
    }
    if (attempt >= Math.max(1, maxAttempts)) {
      if (transport) return throwTransportExhausted(r);
      return r;
    }
    // 退避：base×2^k ± 25% 抖动，cap 30s；上游 Retry-After 作下限（可超 cap）。
    const raw = GATE1_BASE_DELAY_MS * 2 ** (attempt - 1);
    const jittered = raw * (0.75 + 0.5 * Math.random());
    const delayMs = Math.max(Math.min(jittered, GATE1_MAX_DELAY_MS), retryAfterMs ?? 0);
    await sleepUnref(delayMs); // 退避期保持 slot（§5.13：不丢公平位、不与回声窗纠缠）；unref 不阻进程退出（P3）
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

/** unref 退避（P3）：重试退避定时器不阻进程退出（watchdog 竞速落败的后台
 * forwardWithRetry 在退避窗挂起时，不再把测试/停机拖满一个退避周期）。 */
function sleepUnref(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

/**
 * 最大完整 UTF-8 前缀长度（P3 SseTap 跨 chunk 边界）：从尾部回扫 ≤3 字节找
 * lead byte，序列不完整（期望长度 > 可用字节）则截到序列头。ASCII 结尾或
 * 序列完整 → 全长。非法序列（孤立 continuation 等）交由 toString 的容错替换，
 * 与旧行为一致——本函数只修「合法多字节被分块切断」这一丢 usage 帧的主因。
 */
function utf8SafeCut(buf: Buffer): number {
  const n = buf.length;
  for (let i = n - 1; i >= Math.max(0, n - 3); i--) {
    const b = buf[i]!;
    if ((b & 0x80) === 0) return n; // ASCII：最后一字符单字节完整
    if ((b & 0xc0) === 0xc0) {
      // lead byte：0b110→2 字节、0b1110→3 字节、0b11110→4 字节
      const need = (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
      return n - i < need ? i : n;
    }
    // continuation byte → 继续回扫
  }
  return n; // 末 3 字节全是 continuation（畸形长序列）：交 toString 容错
}
