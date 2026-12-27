/**
 * taskmgr/route.ts — 任务管理器三路由工厂（§10.2；挂 ctx.webServer.register 用）。
 *
 * 条款 ↔ 契约对照（DESIGN §10.2 刷新 / KB §3.1 webServer）：
 *   GET  TASKS_PATH         全量快照 JSON（新鲜聚合——消灭取帧与订阅间漏帧竞态）。
 *   GET  TASKS_STREAM_PATH  SSE 持流：text/event-stream，`data: <帧JSON>\n\n` 一帧
 *                           一行；30s 一条 `:ping` 注释帧（注入时钟可缩短——测试）；
 *                           连接即先发全量再订阅（订阅先入队缓冲、按 seq 去重补放，
 *                           全量与订阅之间的帧不丢不重）；res 关闭退订 + 清 ping 定时
 *                           （零开销纪律：面板关闭 = 连接关 = 订阅没）。
 *   POST TASKS_ACTION_PATH  TaskActionRequest → actions.execute（壳层注入 seam——
 *                           内核不碰 dsh）→ TaskActionResult JSON；未知 action/key
 *                           → { ok:false, reason }。
 *   鉴权 seam               opts.token 非空时三路由都先校验：Authorization: Bearer
 *                           恒时比较（AG-12：sha256+timingSafeEqual）或 ？token=
 *                           查询参数（EventSource 无头通道）；webServer 挂的路由
 *                           不在 dsh 认证墙内，插件自行鉴权（KB §3.1 + AGENTS
 *                           0.2.0 实测）。0.2.2-rc.2 起宿主准入缺省 required
 *                           （无 authorize 决策即 503）⇒ 三路由显式声明
 *                           auth:'anonymous'（P2-1；0.2.1 忽略该字段，零行为变化）。
 *                           无 token 配置 = 不启用鉴权（回环单机
 *                           部署；P3-8 起 GET/SSE 读面另加 Host 回环硬锚——
 *                           有 Host 头且非 loopback 一律 401，堵 DNS rebinding
 *                           跨源读；Host 缺席无 rebinding 向量、照旧放行）。
 *                           v0.20.1 C-1：token 每请求惰性重读（壳层可后置回灌
 *                           生成态 adminToken）；POST 动作口另加 Origin/Host
 *                           同源校验（跨源浏览器 POST 403——CSRF 防线，对
 *                           token 缺省不鉴权的生成态部署也生效）。
 *   定时器                  ping 用注入 setTimeout/clearTimeout（缺省全局真定时器），
 *                           链式自续；dispose() 清全部活跃连接的定时器与订阅。
 *
 * 零依赖纪律：仅 node: 内置类型 + taskmgr 内部模块；不 import 内核其他模块。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  TaskAction,
  TaskActionRequest,
  TaskActionResult,
  TaskWireFrame,
} from './types.js';
import { TASKS_PATH, TASKS_STREAM_PATH, TASKS_ACTION_PATH } from './types.js';
import type { TaskPublisher } from './publisher.js';

/** 管理动作执行 seam（壳层注入；内核不碰 dsh ctx）。 */
export interface TaskActions {
  execute(req: TaskActionRequest): Promise<TaskActionResult>;
}

/** 路由工厂选项（鉴权 token / ping 节奏 / 注入定时器——测试确定性）。 */
export interface TasksRouteOptions {
  /**
   * Bearer token（非空启用鉴权；缺省/空 = 不鉴权）。
   * v0.20.1 C-1：每请求**惰性读取**——壳层可在网关 startGateway 回灌生成态
   * adminToken 后再写本字段（回灌前到达的请求按无 token 配置处理）。
   */
  token?: string;
  /**
   * AG-11：token-pending 闸（动作口专用）。true = 生成态 token 尚未回灌（或
   * 永不会回灌：degraded / client 模式）——GET/SSE 读面照常放行（与 status
   * readonly 档同口径），**动作口 503 token-pending**（启动窗/无窗期动作面
   * 不再裸奔）。token 在场时本闸不参与（正常 Bearer 鉴权）。C-1 面板动作
   * 自举后带 Bearer，不受影响。
   */
  tokenPending?: () => boolean;
  /** SSE :ping 间隔 ms（缺省 30_000；测试可缩短）。 */
  pingMs?: number;
  /** 注入定时器（缺省全局 setTimeout）。 */
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  /** 注入清定时器（缺省全局 clearTimeout）。 */
  clearTimeoutFn?: (handle: unknown) => void;
}

/** webServer.register 可直接消费的路由条目（kind 恒 'exact'，KB §3.1 形状）。 */
export interface TasksRouteEntry {
  kind: 'exact';
  path: string;
  /**
   * P2-1（dsh 0.2.2-rc.2 升级指南 connection-page-peer）：宿主准入策略显式声明。
   * 0.2.2 起缺省 required——无 webserver/authorize 决策即 503；本三路由自鉴权
   * （Bearer/Origin/Host 回环硬锚，见文件头「鉴权 seam」）⇒ 恒 'anonymous'
   * （免宿主凭据，活动 Connection 来源策略仍适用）。0.2.1 register 只读
   * kind/path/handler、对象原样入表（实现实证）——本字段被忽略，零行为变化。
   */
  auth: 'anonymous' | 'required' | 'deny';
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

/** 工厂产物：三路由 + dispose（壳层放进 ctx.effect 的清理面）。 */
export interface TasksRoutes {
  routes: readonly TasksRouteEntry[];
  /** 清全部 SSE 连接（定时器 + 订阅）；插件停机时调。 */
  dispose(): void;
}

/** 合法动作集（wire 冻结；v0.12.0 起含控制面四动作；v0.14.0 起 admin-set；v0.19.0 起 upstream-set；v0.20.0 起混合通道两动作）。 */
const KNOWN_ACTIONS: readonly TaskAction[] = [
  'interrupt', 'pause-admission', 'kill-subagent',
  'gateway-on', 'gateway-off', 'module-on', 'module-off',
  'admin-set', 'upstream-set', 'mix-import', 'mix-upstream-set',
];

/** 动作请求体上限（防误用；合法请求远小于此）。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 401 统一响应（不区分 token 缺失/错配——不向探测者喂信息）。 */
function deny(res: ServerResponse): void {
  res.statusCode = 401;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
}

/**
 * AG-12：恒时字符串比较——实现收编 util/http.js eqConstantTime（sha256 定长摘要 +
 * timingSafeEqual，不泄漏原长度、对任意输入形状安全）。此处保留再导出：壳层
 * status 读面闸（AG-4）与本模块鉴权共用同一实现。
 */
export { eqConstantTime } from '../util/http.js';
import { eqConstantTime } from '../util/http.js';

/** 鉴权：Bearer 头（大小写不敏感 scheme + 恒时比较 token）或 ？token=（EventSource 无头通道）。
 *  P3-28（折衷注记）：？token= 查询参数是 SSE 无头通道的行业标准形态
 *  （EventSource API 不支持自定义头），token 随 URL 进访问日志/历史记录的弱点
 *  以「回环单机部署 + token 每次启动轮换」缓解；换 WebSocket/长轮询的复杂度
 *  不换实质安全（同源浏览器本就持 cookie）。机制保留，理由在此备案。 */
export function isAuthorized(req: IncomingMessage, url: URL, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    const presented = m?.[1];
    if (presented !== undefined && eqConstantTime(presented, token)) return true;
  }
  const q = url.searchParams.get('token');
  return q !== null && eqConstantTime(q, token);
}

/** 回环主机名（网关恒绑回环，§5.9 HOST 常量——这是 Origin 校验的硬锚）。 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1']);

/** 读头域名（剥端口；IPv6 字面量剥方括号——WHATWG URL hostname 保留 [] 形态）。 */
function hostnameOf(authorityLike: string): string | null {
  try {
    const name = new URL(`http://${authorityLike}`).hostname.toLowerCase();
    return name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name;
  } catch { return null; }
}

/**
 * v0.20.1 C-1（CSRF 防线）：POST 动作口的 Origin/Host 同源校验。
 * 浏览器跨源 POST 必带 Origin 且不可伪造（浏览器保证）——恶意网页跨源驱动
 * gateway-off / module-off / upstream-set（可注入内联 key = 配置劫持）在此被
 * 403 拒绝。非浏览器客户端（curl / 服务间调用 / EventSource 无 Origin）不带
 * Origin → 放行，鉴权交给 Bearer token 层（同源面板 fetch 的 Origin === Host
 * → 放行）。`Origin: null`（sandbox iframe / file://）按跨源拒绝。
 *
 * 硬锚 = 回环白名单（总校验 P1-3）：仅「Origin.host === Host」不够——DNS
 * rebinding 下浏览器发出的 Origin 与 Host 同为攻击域，互证必然相等。网关恒绑
 * 回环，凡 Host 头域名不在回环集 = rebinding 或 Host 伪造，直接拒；同源比对
 * 也收紧到「两侧域名都回环」。代价：经隧道/反代以非回环名访问时动作口被拒
 * （读面 GET 不受影响）——回环单机是本网关的部署形态，文档口径已注明。
 */
export function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === '') return true;
  try {
    const host = req.headers.host;
    if (typeof host !== 'string' || host === '') return false;
    const hostName = hostnameOf(host);
    const originUrl = new URL(origin);
    const originName = originUrl.hostname.toLowerCase();
    if (hostName === null || !LOOPBACK_HOSTNAMES.has(hostName)) return false;
    if (!LOOPBACK_HOSTNAMES.has(originName)) return false;
    if (originUrl.host !== host) return false;
    return true;
  } catch { /* 不可解析 Origin（含 'null'）= 非同源 */ }
  return false;
}

/**
 * AG-4：Host 头回环硬锚（读面 GET 专用）。读面请求（同源 fetch/导航）通常不带
 * Origin——originAllowed 对无 Origin 请求直接放行、锚不到 Host，防不住 DNS
 * rebinding（浏览器发出的 Host 头为攻击域）。本锚只看 Host：网关/宿主恒绑回环，
 * Host 域名不在回环集 = rebinding 或 Host 伪造，直接拒。
 */
export function hostIsLoopback(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (typeof host !== 'string' || host === '') return false;
  const name = hostnameOf(host);
  return name !== null && LOOPBACK_HOSTNAMES.has(name);
}

/** SSE 帧写出（一帧一 data 行）。 */
function writeFrame(res: ServerResponse, frame: TaskWireFrame): void {
  res.write(`data: ${JSON.stringify(frame)}\n\n`);
}

/** 帧新鲜度（lexi (ts,seq)）：严格晚于全量快照才算「快照后变更」需要补放。 */
function isNewerThan(frame: TaskWireFrame, snapshotSeq: number, snapshotTs: number): boolean {
  return frame.ts > snapshotTs || (frame.ts === snapshotTs && frame.seq > snapshotSeq);
}

/** 请求体收集（上限 MAX_BODY_BYTES，超限返回 null）。 */
export function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: string | null) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => finish(null));
  });
}

/** JSON 错误响应。 */
function jsonError(res: ServerResponse, status: number, payload: TaskActionResult): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

/**
 * 创建任务管理器三路由（GET 快照 / GET SSE 流 / POST 动作）。
 * handler 签名即 KB §3.1 WebRoute.handler；壳层逐条 ctx.webServer.register。
 */
export function createTasksRoutes(
  publisher: TaskPublisher,
  actions: TaskActions,
  opts: TasksRouteOptions = {},
): TasksRoutes {
  // v0.20.1 C-1：token 惰性读取（每请求重读 opts.token）——壳层在网关回灌生成态
  // adminToken 后写入同一 opts 对象，后到请求即受鉴权；不破坏静态 token 语义。
  const tokenOf = (): string | null => {
    const t = opts.token;
    return typeof t === 'string' && t.length > 0 ? t : null;
  };
  const pingMs = typeof opts.pingMs === 'number' && opts.pingMs > 0 ? opts.pingMs : 30_000;
  const setTimeoutFn = opts.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimeoutFn = opts.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  /** 活跃 SSE 连接清理面（dispose 全撤）。 */
  const liveConnections = new Set<() => void>();

  // ---- GET TASKS_PATH：全量快照 JSON ----
  async function handleSnapshot(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const token = tokenOf();
    if (token && !isAuthorized(req, url, token)) {
      deny(res);
      return;
    }
    // P3-8（v0.20.8）：无 token 读面的 Host 回环硬锚——token===null 时非回环 Host
    // 一律 401（DNS rebinding 页面可跨源读任务快照：GET 是简单请求、无 CORS 预检、
    // 无 Origin 可锚，浏览器发出的 Host 头即攻击域）。**仅在有 Host 头且非回环时
    // 拒**：Host 缺席（HTTP/1.0 桩/健康探测）无 rebinding 向量，同 statusAccessView
    // 「缺席 = 无法核验」口径放行（hostIsLoopback 对缺席返 false，不能直接用）。
    const hostHeader = req.headers.host;
    if (token === null && typeof hostHeader === 'string' && hostHeader !== '' && !hostIsLoopback(req)) {
      deny(res);
      return;
    }
    const snapshot = await publisher.snapshot();
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(snapshot));
  }

  // ---- GET TASKS_STREAM_PATH：SSE 持流（订阅 + :ping 兜底） ----
  async function handleStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const token = tokenOf();
    if (token && !isAuthorized(req, url, token)) {
      deny(res);
      return;
    }
    // P3-8（v0.20.8）：同快照口——SSE 持流同样是无 token 读面，缺 Host 回环硬锚
    //（Host 缺席放行的口径见 handleSnapshot 注）。
    const hostHeader = req.headers.host;
    if (token === null && typeof hostHeader === 'string' && hostHeader !== '' && !hostIsLoopback(req)) {
      deny(res);
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let closed = false;
    let live = false;
    let pingHandle: unknown = null;
    const pending: TaskWireFrame[] = [];

    const cleanup = () => {
      if (closed) return;
      closed = true;
      live = false;
      if (pingHandle !== null) {
        clearTimeoutFn(pingHandle);
        pingHandle = null;
      }
      unsubscribe();
      liveConnections.delete(cleanup);
    };

    // 先订阅（变化帧先入缓冲），后取全量：两步之间不漏帧（按 seq 去重补放）。
    const unsubscribe = publisher.subscribe((frame) => {
      if (closed) return;
      if (!live) {
        pending.push(frame);
        return;
      }
      writeFrame(res, frame);
    });
    liveConnections.add(cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    const chainPing = () => {
      if (closed) return;
      pingHandle = setTimeoutFn(() => {
        if (closed) return;
        res.write(':ping\n\n');
        chainPing();
      }, pingMs);
    };

    try {
      const snapshot = await publisher.snapshot();
      if (closed) return;
      writeFrame(res, snapshot);
      for (const frame of pending.splice(0)) {
        // 快照聚合前已构建的帧（ts 更早）必已含在新鲜全量里 → 吸收不补放；
        // 快照后构建的（或同 ts 但 seq 更大）照发——宁冗余勿漏。
        if (isNewerThan(frame, snapshot.seq, snapshot.ts)) writeFrame(res, frame);
      }
      live = true;
      chainPing();
    } catch {
      cleanup();
    }
  }

  // ---- POST TASKS_ACTION_PATH：管理动作（壳层 seam 执行） ----
  async function handleAction(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const token = tokenOf();
    if (token && !isAuthorized(req, url, token)) {
      deny(res);
      return;
    }
    // AG-11：token-pending 闸——生成态回灌前（或 degraded/client 永不回灌）
    // 动作口 503，不给本地无凭据进程 kill-subagent/热改上游的窗口。
    if (token === null && opts.tokenPending?.() === true) {
      jsonError(res, 503, { ok: false, action: 'interrupt', key: '', reason: 'token-pending (admin token not yet available; action surface closed)' });
      return;
    }
    // v0.20.1 C-1（CSRF 防线）：动作口是状态变更端点，跨源浏览器 POST 一律 403
    // （token 缺省不鉴权的生成态部署也受保护——Origin 由浏览器保证不可伪造）。
    if (!originAllowed(req)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: 'cross-origin origin/host mismatch (csrf guard, v0.20.1)' }));
      return;
    }
    if (req.method !== 'POST') {
      jsonError(res, 405, { ok: false, action: 'interrupt', key: '', reason: 'method-not-allowed' });
      return;
    }
    const raw = await readBody(req);
    if (raw === null) {
      jsonError(res, 413, { ok: false, action: 'interrupt', key: '', reason: 'body-too-large' });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      jsonError(res, 400, { ok: false, action: 'interrupt', key: '', reason: 'bad-json' });
      return;
    }
    const shape = (body ?? {}) as Record<string, unknown>;
    const action = shape.action;
    const key = shape.key;
    if (typeof action !== 'string' || !KNOWN_ACTIONS.includes(action as TaskAction)) {
      jsonError(res, 400, {
        ok: false,
        action: typeof action === 'string' ? (action as TaskAction) : 'interrupt',
        key: typeof key === 'string' ? key : '',
        reason: 'unknown-action',
      });
      return;
    }
    // v0.20.0：mix-import 是无键动作（面向整个混合通道）——key 空串合法。
    const KEYLESS_ACTIONS: ReadonlySet<string> = new Set(['mix-import']);
    if (typeof key !== 'string' || (!KEYLESS_ACTIONS.has(action as string) && key.length === 0)) {
      jsonError(res, 400, { ok: false, action: action as TaskAction, key: '', reason: 'missing-key' });
      return;
    }
    const request: TaskActionRequest = { action: action as TaskAction, key };
    if (typeof shape.childSessionId === 'string' && shape.childSessionId.length > 0) {
      request.childSessionId = shape.childSessionId;
    }
    // v0.14.0：admin-set 的 value 透传（undefined 键不落——exactOptionalPropertyTypes；
    // 值合法性由壳层执行体按键校验，route 层不预判类型）。
    // v0.19.0：upstream-set 同款透传（value = 上游 patch 对象）。
    // v0.20.0：mix-upstream-set 同款透传（value = {enabled|concurrency|autoModel}）。
    if ((action === 'admin-set' || action === 'upstream-set' || action === 'mix-upstream-set') && 'value' in shape && shape.value !== undefined) {
      request.value = shape.value;
    }
    try {
      const result = await actions.execute(request);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(result));
    } catch (err) {
      jsonError(res, 500, {
        ok: false,
        action: request.action,
        key: request.key,
        reason: 'internal-error',
      });
      void err;
    }
  }

  const routes: readonly TasksRouteEntry[] = [
    // P2-1：三路由一律显式 auth:'anonymous'（自鉴权在 handler 内；0.2.2 缺省
    // required 无决策即 503，0.2.1 忽略本字段——见 TasksRouteEntry.auth 注）。
    { kind: 'exact', path: TASKS_PATH, auth: 'anonymous', handler: handleSnapshot },
    { kind: 'exact', path: TASKS_STREAM_PATH, auth: 'anonymous', handler: handleStream },
    { kind: 'exact', path: TASKS_ACTION_PATH, auth: 'anonymous', handler: handleAction },
  ];

  return {
    routes,
    dispose() {
      for (const cleanup of [...liveConnections]) cleanup();
      liveConnections.clear();
    },
  };
}
