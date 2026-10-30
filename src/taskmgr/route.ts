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
 *                           常量比较（简化为全等）或 ？token= 查询参数（EventSource
 *                           无头通道）；webServer 挂的路由不在 dsh 认证墙内，插件
 *                           自行鉴权（KB §3.1 + AGENTS 0.2.0 实测）。无 token 配置
 *                           = 不启用鉴权（回环单机部署）。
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
  /** Bearer token（非空启用鉴权；缺省/空 = 不鉴权）。 */
  token?: string;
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
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

/** 工厂产物：三路由 + dispose（壳层放进 ctx.effect 的清理面）。 */
export interface TasksRoutes {
  routes: readonly TasksRouteEntry[];
  /** 清全部 SSE 连接（定时器 + 订阅）；插件停机时调。 */
  dispose(): void;
}

/** 合法动作集（wire 冻结；v0.12.0 起含控制面四动作；v0.14.0 起 admin-set）。 */
const KNOWN_ACTIONS: readonly TaskAction[] = [
  'interrupt', 'pause-admission', 'kill-subagent',
  'gateway-on', 'gateway-off', 'module-on', 'module-off',
  'admin-set',
];

/** 动作请求体上限（防误用；合法请求远小于此）。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 401 统一响应（不区分 token 缺失/错配——不向探测者喂信息）。 */
function deny(res: ServerResponse): void {
  res.statusCode = 401;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
}

/** 鉴权：Bearer 头（大小写不敏感 scheme + 全等 token）或 ？token=（EventSource 无头通道）。 */
function isAuthorized(req: IncomingMessage, url: URL, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (m && m[1] === token) return true;
  }
  return url.searchParams.get('token') === token;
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
function readBody(req: IncomingMessage): Promise<string | null> {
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
  const token = typeof opts.token === 'string' && opts.token.length > 0 ? opts.token : null;
  const pingMs = typeof opts.pingMs === 'number' && opts.pingMs > 0 ? opts.pingMs : 30_000;
  const setTimeoutFn = opts.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimeoutFn = opts.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  /** 活跃 SSE 连接清理面（dispose 全撤）。 */
  const liveConnections = new Set<() => void>();

  // ---- GET TASKS_PATH：全量快照 JSON ----
  async function handleSnapshot(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (token && !isAuthorized(req, url, token)) {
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
    if (token && !isAuthorized(req, url, token)) {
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
    if (token && !isAuthorized(req, url, token)) {
      deny(res);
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
    if (typeof key !== 'string' || key.length === 0) {
      jsonError(res, 400, { ok: false, action: action as TaskAction, key: '', reason: 'missing-key' });
      return;
    }
    const request: TaskActionRequest = { action: action as TaskAction, key };
    if (typeof shape.childSessionId === 'string' && shape.childSessionId.length > 0) {
      request.childSessionId = shape.childSessionId;
    }
    // v0.14.0：admin-set 的 value 透传（undefined 键不落——exactOptionalPropertyTypes；
    // 值合法性由壳层执行体按键校验，route 层不预判类型）。
    if (action === 'admin-set' && 'value' in shape && shape.value !== undefined) {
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
    { kind: 'exact', path: TASKS_PATH, handler: handleSnapshot },
    { kind: 'exact', path: TASKS_STREAM_PATH, handler: handleStream },
    { kind: 'exact', path: TASKS_ACTION_PATH, handler: handleAction },
  ];

  return {
    routes,
    dispose() {
      for (const cleanup of [...liveConnections]) cleanup();
      liveConnections.clear();
    },
  };
}
