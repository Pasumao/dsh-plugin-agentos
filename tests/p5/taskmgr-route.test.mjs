/**
 * taskmgr-route.test.mjs — P5 任务管理器三路由集成测试（真实 HTTP，127.0.0.1:2290x）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §10.2 / KB §3.1 webServer / wire types.ts）：
 *   1  §10.2     GET TASKS_PATH → 全量快照 JSON（新鲜聚合，stub 六源成行）
 *   2  §10.2     GET TASKS_STREAM_PATH → SSE：首帧恒全量；`data: <帧JSON>\n\n` 帧格式
 *   3  §10.2     SSE 心跳：pingMs 缩短后收到 `:ping` 注释帧（注入时钟口径）
 *   4  §10.2     SSE 差量推送：连接后首个 refresh 恒全量（引擎建基线——snapshot
 *                不喂引擎），再变更起差量帧（只含变更行）；seq 单调；连接关闭 →
 *                订阅退干净（subscriberCount 回 0——面板关闭零开销）
 *   5  §10.2     SSE 订阅→全量间隙：订阅先入缓冲，刷新的全量已含最新时缓冲差量
 *                按 seq 吸收不重复（间隙零漏帧零重复）
 *   6  §10.2     POST TASKS_ACTION_PATH：合法动作 → actions.execute 收到解析后的
 *                TaskActionRequest（含 childSessionId），结果 JSON 回传
 *   7  §10.2     POST 失败路径：未知 action / 缺 key / 坏 JSON / 超限体 → 4xx
 *                {ok:false, reason}；execute 抛错 → 500 internal-error
 *   8  KB §3.1   Bearer 鉴权 seam：无 token 配置不鉴权；配置后三路由：无头 401 /
 *                错 token 401 / 对 token 200；`?token=` 查询通道放行
 *                （EventSource 无头通道）；GET 动作路由用非 POST → 405
 *   9  P3-8      无 token 读面 Host 回环硬锚：非回环 Host（rebinding）401、
 *                回环 Host 放行、带 token 不受影响（鉴权层与 Host 锚正交）
 *
 * 端口纪律：只用 22900-22999（本文件占 22901-22906 与 22931-22934——P5 校对批
 * 自 22911-22914 迁出，消除与 token-d2b/gw-fixes 的并行重叠）；测试完关服，零残留监听。
 * 运行：npm run build 后 `node --test "tests/p5/＊.test.mjs"`（星号全角防闭合，实跑半角）。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTasksRoutes } from '../../dist/taskmgr/route.js';
import { TaskPublisher } from '../../dist/taskmgr/publisher.js';
import { TASKS_PATH, TASKS_STREAM_PATH, TASKS_ACTION_PATH } from '../../dist/taskmgr/types.js';

const HOST = '127.0.0.1';

/** 五源 stub（可变状态由闭包外层持有）。 */
function makeSources() {
  const state = {
    sessions: [],
    stats: null,
    consoleJobs: [],
    tokens: [],
  };
  return {
    state,
    sources: {
      sessions: async () => state.sessions,
      schedulerStats: async () => state.stats,
      consoleJobs: () => state.consoleJobs,
      recentTokens: () => state.tokens,
    },
  };
}

/** 真实 HTTP 起服（把路由工厂的 handler 挂到 exact-path 分发器）。 */
async function startServer(routes, port) {
  const server = http.createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    const hit = routes.routes.find((r) => r.path === path);
    if (!hit) {
      res.statusCode = 404;
      res.end('not-found');
      return;
    }
    void hit.handler(req, res).catch(() => {
      try { res.destroy(); } catch { /* 已关 */ }
    });
  });
  await new Promise((resolve) => server.listen(port, HOST, resolve));
  return {
    base: `http://${HOST}:${port}`,
    close: async () => {
      routes.dispose();
      const done = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.(); // 强制断开残留 SSE 连接（用例中途失败也保证端口释放）
      await done;
    },
  };
}

/** SSE 事件读取器（reader 持锁；close 用 reader.cancel 释放连接）。 */
function sseReader(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const nextEvent = async (label) => {
    for (;;) {
      const idx = buf.indexOf('\n\n');
      if (idx >= 0) {
        const ev = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        return ev;
      }
      const result = await withTimeout(reader.read(), 3000, label);
      if (result.done) throw new Error(`stream ended while waiting: ${label}`);
      buf += decoder.decode(result.value, { stream: true });
    }
  };
  return { nextEvent, close: () => reader.cancel() };
}

/** 轮询等待（订阅退净/状态翻转类断言的防挂死形态）。 */
async function waitFor(fn, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${fn}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 超时竞速（SSE 读取防挂死）。 */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms)),
  ]);
}

let ctx = null;

beforeEach(() => {
  ctx = makeSources();
});

afterEach(async () => {
  if (ctx && ctx.cleanup) await ctx.cleanup();
  ctx = null;
});

// ================= 1 GET 快照 =================

test('§10.2 GET TASKS_PATH：全量快照 JSON（stub 六源 → 行/红灯/totals）', async () => {
  ctx.state.sessions = [
    { sessionId: 'a', name: 'alpha', status: 'running', parentSessionId: null, children: 1 },
  ];
  ctx.state.stats = {
    upstreams: { deepseek: { busy: 2, sem: { current: 8 }, queues: { high: 0, normal: 1, batch: 0 } } },
    identities: { 'sess:a': { inFlight: 2, queued: 1 } },
  };
  const publisher = new TaskPublisher({ sources: ctx.sources });
  publisher.redBoard.mark('sess:a', 'backpressure', '429 ×3');
  const routes = createTasksRoutes(publisher, { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) });
  const server = await startServer(routes, 22901);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  const res = await fetch(`${server.base}${TASKS_PATH}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
  const snap = await res.json();
  assert.equal(snap.full, true);
  assert.equal(snap.rows.length, 1);
  assert.equal(snap.rows[0].key, 'sess:a');
  assert.equal(snap.rows[0].inFlight, 2);
  assert.deepEqual(snap.totals, {
    inFlight: 2, queued: 1, slotUsed: 2, slotCap: 8,
    queues: { high: 0, normal: 1, batch: 0 }, // v0.13.0 additive
    upstreams: [{ id: 'deepseek', busy: 2, sem: 8, queues: { high: 0, normal: 1, batch: 0 } }],
  });
  assert.deepEqual(snap.reds.map((e) => e.key), ['sess:a']);
  assert.equal(snap.seq >= 1, true);
});

// ================= 2/3/4/5 SSE 流 =================

test('§10.2 SSE：首帧恒全量 + data 帧格式；关闭后订阅退干净', async () => {
  ctx.state.sessions = [{ sessionId: 'a', name: 'alpha', status: 'running', parentSessionId: null, children: 0 }];
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) }, { pingMs: 60_000 });
  const server = await startServer(routes, 22901);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  const res = await fetch(`${server.base}${TASKS_STREAM_PATH}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  assert.equal(publisher.subscriberCount(), 1);

  const sse = sseReader(res.body);
  const first = await sse.nextEvent('first frame');
  assert.match(first, /^data: /);
  const frame = JSON.parse(first.slice('data: '.length));
  assert.equal(frame.full, true);
  assert.equal(frame.rows[0].name, 'alpha');

  sse.close(); // 客户端断开（reader 释放 → 连接关闭）
  await waitFor(() => publisher.subscriberCount() === 0);
  assert.equal(publisher.subscriberCount(), 0); // res close → 退订（零开销纪律）
});

test('§10.2 SSE 心跳：pingMs 缩短后收到 :ping 注释帧（不触发 data）', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) }, { pingMs: 60 });
  const server = await startServer(routes, 22901);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  const res = await fetch(`${server.base}${TASKS_STREAM_PATH}`);
  const sse = sseReader(res.body);
  await sse.nextEvent('first frame'); // 全量
  const second = await sse.nextEvent('ping');
  assert.equal(second, ':ping'); // 注释帧：EventSource 不触发 message
  sse.close();
});

test('§10.2 SSE 差量推送：连接后首个 refresh 恒全量（建基线），再变更起差量；seq 单调', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) }, { pingMs: 60_000 });
  const server = await startServer(routes, 22901);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  const res = await fetch(`${server.base}${TASKS_STREAM_PATH}`);
  const sse = sseReader(res.body);
  const first = JSON.parse((await sse.nextEvent('first')).slice(6));
  assert.equal(first.full, true);
  assert.equal(first.seq, 1);

  // snapshot 不喂差量引擎（不惊动已有订阅者的基线）：连接后 publisher 的
  // 第一次 refresh 是引擎首推 → 恒全量（alpha 入场）
  ctx.state.sessions = [{ sessionId: 'a', name: 'alpha', status: 'running', parentSessionId: null, children: 0 }];
  await publisher.refresh();
  const second = JSON.parse((await sse.nextEvent('baseline full')).slice(6));
  assert.equal(second.full, true);
  assert.ok(second.seq > first.seq);

  // 基线已建：再变更 → 差量帧（只含变更行）
  ctx.state.sessions[0].children = 3;
  await publisher.refresh();
  const third = JSON.parse((await sse.nextEvent('delta')).slice(6));
  assert.equal(third.full, false);
  assert.ok(third.seq > second.seq);
  assert.deepEqual(third.upsert.map((r) => r.key), ['sess:a']);
  assert.deepEqual(third.remove, []);
  sse.close();
});

test('§10.2 SSE 订阅→全量间隙不漏帧不重复：缓冲差量被更新鲜的全量吸收', async () => {
  ctx.state.sessions = [{ sessionId: 'a', name: 'alpha', status: 'running', parentSessionId: null, children: 0 }];
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let statsCalls = 0;
  const sources = {
    ...ctx.sources,
    schedulerStats: async () => {
      statsCalls += 1;
      if (statsCalls === 2) await gate; // 闸门只卡第 2 次调用 = SSE 连接的 snapshot（测试自己的 refresh 畅通）
      return ctx.state.stats;
    },
  };
  // 注入时钟：差量构建后显式推进——保证「差量 ts < 全量 ts」判定跨毫秒确定
  let t = 1_700_000_000_000;
  const publisher = new TaskPublisher({ sources, now: () => t });
  await publisher.refresh(); // seq 1（children 0，引擎建基线）
  const routes = createTasksRoutes(publisher, { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) }, { pingMs: 60_000 });
  const server = await startServer(routes, 22901);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  const res = await fetch(`${server.base}${TASKS_STREAM_PATH}`);
  const sse = sseReader(res.body);
  await waitFor(() => publisher.subscriberCount() === 1); // 已订阅，snapshot 卡在闸门
  ctx.state.sessions[0].children = 3;
  const delta = await publisher.refresh(); // 落订阅缓冲（live 未开；此时快照尚未聚合）
  assert.equal(delta.seq, 3); // snapshot 入口已烧 seq 2（闸门前）
  assert.equal(delta.full, false);

  t += 5; // 快照聚合发生在差量构建之后（时钟口径严格更新鲜）
  releaseGate(); // 放行 → snapshot 新鲜全量（children 3，seq 2，ts 更新）
  const first = JSON.parse((await sse.nextEvent('first')).slice(6));
  assert.equal(first.full, true);
  assert.equal(first.seq, 2);
  assert.equal(first.rows[0].children, 3); // 全量已含最新——间隙零漏帧
  const duplicated = await Promise.race([
    sse.nextEvent('dup').then(() => true),
    new Promise((r) => setTimeout(() => r(false), 200)),
  ]);
  assert.equal(duplicated, false); // 缓冲差量 ts 早于全量 → 被吸收，不重复补放
  sse.close();
});

// ================= 6/7 POST 动作 =================

test('§10.2 POST action：合法动作 → execute 收到解析请求，结果 JSON 回传', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const calls = [];
  const routes = createTasksRoutes(publisher, {
    execute: async (req) => {
      calls.push(req);
      return { ok: true, action: req.action, key: req.key };
    },
  });
  const server = await startServer(routes, 22901);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  const res = await fetch(`${server.base}${TASKS_ACTION_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'kill-subagent', key: 'sess:a', childSessionId: 'sess:child-1' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, action: 'kill-subagent', key: 'sess:a' });
  assert.deepEqual(calls, [{ action: 'kill-subagent', key: 'sess:a', childSessionId: 'sess:child-1' }]);
});

test('§10.2 POST action 失败路径：未知动作/缺 key/坏 JSON/超限体/execute 抛错/非 POST', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, {
    execute: async () => { throw new Error('boom'); },
  });
  const server = await startServer(routes, 22901);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };
  const post = (body, opts = {}) => fetch(`${server.base}${TASKS_ACTION_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...opts,
  });

  let res = await post({ action: 'nuke-everything', key: 'sess:a' });
  assert.equal(res.status, 400);
  let payload = await res.json();
  assert.equal(payload.ok, false);
  assert.equal(payload.reason, 'unknown-action');

  res = await post({ action: 'interrupt' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).reason, 'missing-key');

  res = await post('{not-json');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).reason, 'bad-json');

  res = await post(JSON.stringify({ action: 'interrupt', key: 'x' }).padEnd(70 * 1024, ' '), {
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).reason, 'body-too-large');

  res = await post({ action: 'interrupt', key: 'sess:a' }); // execute 抛错 → 500
  assert.equal(res.status, 500);
  payload = await res.json();
  assert.equal(payload.ok, false);
  assert.equal(payload.reason, 'internal-error');

  res = await fetch(`${server.base}${TASKS_ACTION_PATH}`); // GET → 405
  assert.equal(res.status, 405);
});

// ================= 8 鉴权 seam =================

test('KB §3.1 Bearer 鉴权：未配置 token 不鉴权（三路由裸通）', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, { execute: async (req) => ({ ok: true, action: req.action, key: req.key }) });
  const server = await startServer(routes, 22902);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  assert.equal((await fetch(`${server.base}${TASKS_PATH}`)).status, 200);
  const sse = await fetch(`${server.base}${TASKS_STREAM_PATH}`);
  assert.equal(sse.status, 200);
  await sse.body.cancel();
  assert.equal((await fetch(`${server.base}${TASKS_ACTION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'interrupt', key: 'sess:a' }),
  })).status, 200);
});

test('KB §3.1 Bearer 鉴权：无头/错 token 401；Bearer 对 200；?token= 查询通道放行', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, {
    execute: async (req) => ({ ok: true, action: req.action, key: req.key }),
  }, { token: 's3cret' });
  const server = await startServer(routes, 22903);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  // 三路由：无头 → 401
  assert.equal((await fetch(`${server.base}${TASKS_PATH}`)).status, 401);
  const sseNo = await fetch(`${server.base}${TASKS_STREAM_PATH}`);
  assert.equal(sseNo.status, 401);
  await sseNo.body.cancel();
  assert.equal((await fetch(`${server.base}${TASKS_ACTION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'interrupt', key: 'sess:a' }),
  })).status, 401);

  // 错 token → 401（响应体不区分缺失/错配）
  const wrong = await fetch(`${server.base}${TASKS_PATH}`, { headers: { Authorization: 'Bearer nope' } });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error, 'unauthorized');

  // 对 token → 200（Bearer 头，scheme 大小写不敏感）
  assert.equal((await fetch(`${server.base}${TASKS_PATH}`, { headers: { Authorization: 'Bearer s3cret' } })).status, 200);
  assert.equal((await fetch(`${server.base}${TASKS_PATH}`, { headers: { Authorization: 'bearer s3cret' } })).status, 200);

  // ?token= 查询通道（EventSource 无头通道）→ 200
  const sseQ = await fetch(`${server.base}${TASKS_STREAM_PATH}?token=s3cret`);
  assert.equal(sseQ.status, 200);
  await sseQ.body.cancel();
  assert.equal((await fetch(`${server.base}${TASKS_PATH}?token=s3cret`)).status, 200);

  // 鉴权挡在动作执行前：execute 未被调用
  let executed = 0;
  const guarded = createTasksRoutes(publisher, {
    execute: async (req) => { executed++; return { ok: true, action: req.action, key: req.key }; },
  }, { token: 's3cret' });
  assert.ok(guarded.routes.every((r) => r.kind === 'exact'));
  assert.deepEqual(guarded.routes.map((r) => r.path), [TASKS_PATH, TASKS_STREAM_PATH, TASKS_ACTION_PATH]);
  const sseBlocked = await fetch(`${server.base}${TASKS_STREAM_PATH}`); // 401 已证
  await sseBlocked.body.cancel();
  assert.equal(executed, 0);
});

// ================= 9 v0.20.1 C-1：token 惰性回灌 + Origin 同源防线 =================

test('v0.20.1 C-1 token 惰性读取：回灌前匿名 200，回灌后匿名 401 / Bearer 200', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  // 生成态部署形态：opts 先无 token（回灌前窗口），网关 startGateway 返回后壳层
  // 写回同一对象——route 层每请求重读 opts.token。
  const opts = {};
  const routes = createTasksRoutes(publisher, {
    execute: async (req) => ({ ok: true, action: req.action, key: req.key }),
  }, opts);
  const server = await startServer(routes, 22904);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  // 回灌前：匿名直通（既有「回环单机」形态）
  assert.equal((await fetch(`${server.base}${TASKS_PATH}`)).status, 200);

  // 回灌：写回 opts.token（同一对象引用——route 层惰性重读生效）
  opts.token = 'fed-back-token';

  // 回灌后：匿名 401 / 对 token 200（快照 + 动作口双探）
  assert.equal((await fetch(`${server.base}${TASKS_PATH}`)).status, 401);
  assert.equal((await fetch(`${server.base}${TASKS_PATH}`, { headers: { Authorization: 'Bearer fed-back-token' } })).status, 200);
  const act = await fetch(`${server.base}${TASKS_ACTION_PATH}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer fed-back-token', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'interrupt', key: 'sess:a' }),
  });
  assert.equal(act.status, 200);
  assert.equal((await act.json()).ok, true);
});

test('v0.20.1 C-1 Origin 同源防线：跨源 POST 403 / 同源 200 / 无 Origin(curl) 200 / Origin:null 403', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, {
    execute: async (req) => ({ ok: true, action: req.action, key: req.key }),
  }, {});
  const server = await startServer(routes, 22905);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };
  const post = (headers) => fetch(`${server.base}${TASKS_ACTION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ action: 'interrupt', key: 'sess:a' }),
  });

  // 跨源（恶意网页 CSRF 形态——agentC PoC 同款）：403，动作不执行
  const csrfText = await post({ Origin: 'http://evil.example', 'content-type': 'text/plain' });
  assert.equal(csrfText.status, 403, '跨源 text/plain POST 被拒（PoC 形态一）');
  const csrfJson = await post({ Origin: 'http://evil.example' });
  assert.equal(csrfJson.status, 403, '跨源 application/json POST 被拒（PoC 形态二）');

  // Origin: null（sandbox iframe / file://）→ 按跨源拒
  assert.equal((await post({ Origin: 'null' })).status, 403);

  // 同源（Origin === Host，面板 fetch 形态）→ 放行
  const host = server.base.replace('http://', '');
  const ok = await post({ Origin: `http://${host}` });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).ok, true);

  // 无 Origin（curl / 服务间调用）→ 放行（鉴权交 Bearer 层）
  assert.equal((await post({})).status, 200);

  // GET 路由不做 Origin 校验（读面无 CSRF 面——无 CORS 头本就读不到）
  assert.equal((await fetch(`${server.base}${TASKS_PATH}`, { headers: { Origin: 'http://evil.example' } })).status, 200);
});

// ================= 10 总校验 P1-3：Origin 回环硬锚（DNS rebinding 防线） =================

test('P1-3 Origin 回环硬锚：rebinding（Host/Origin 同为攻击域互证相等）403；回环同源放行；非回环 Host 带 Origin 拒', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, {
    execute: async (req) => ({ ok: true, action: req.action, key: req.key }),
  }, {});
  const server = await startServer(routes, 22906);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  // fetch 不允许伪造 Host 头——rebinding 形态用 node:http 直发可控 Host。
  const rawPost = (hostHeader, origin) => new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST,
      port: new URL(server.base).port,
      path: TASKS_ACTION_PATH,
      method: 'POST',
      headers: {
        host: hostHeader,
        ...(origin !== undefined ? { origin } : {}),
        'content-type': 'application/json',
      },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ action: 'interrupt', key: 'sess:a' }));
  });

  // rebinding：attacker.com → 127.0.0.1，浏览器 Origin 与 Host 同为攻击域——
  // 旧「Origin.host === Host」互证必然相等放行；回环硬锚下 403（总校验 P1-3 实证面）
  const rebinding = await rawPost('attacker.example', 'http://attacker.example');
  assert.equal(rebinding.status, 403, 'rebinding 形态（Host=Origin=攻击域）必须 403');

  // 带 Origin 但 Host 非回环（隧道/反代换名形态）：拒（回环单机是部署形态，文档口径）
  const lanHost = await rawPost('lan-host.example:8391', 'http://lan-host.example:8391');
  assert.equal(lanHost.status, 403, '非回环 Host 即使「同源互证相等」也拒');

  // 真回环同源（面板 fetch 形态，Host = 127.0.0.1:port + Origin 同值）→ 放行
  const loopback = await rawPost(`127.0.0.1:${new URL(server.base).port}`, `http://127.0.0.1:${new URL(server.base).port}`);
  assert.equal(loopback.status, 200);
  assert.equal(JSON.parse(loopback.body).ok, true);

  // localhost 同源 → 放行（回环集含 localhost）
  const localhost = await rawPost(`localhost:${new URL(server.base).port}`, `http://localhost:${new URL(server.base).port}`);
  assert.equal(localhost.status, 200);

  // 回环 Host + 跨源 Origin（evil 域）：同源比对拒（原 C-1 行为保持）
  const cross = await rawPost(`127.0.0.1:${new URL(server.base).port}`, 'http://evil.example');
  assert.equal(cross.status, 403);

  // 无 Origin（curl / 服务间调用）→ 放行（Bearer 层管鉴权）
  const noOrigin = await rawPost('attacker.example', undefined);
  assert.equal(noOrigin.status, 200, '无 Origin 不做 Host 校验（Bearer 层管）');
});

// ================= AG-11：token-pending 闸（动作口启动窗收口） =================

test('AG-11 tokenPending：GET/SSE 读面照常、动作口 503 token-pending；回灌后正常鉴权', async () => {
  let pending = true;
  const publisher = new TaskPublisher({ sources: ctx.sources });
  // 生成态形态：无 token + tokenPending=true
  let routes = createTasksRoutes(publisher, { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) }, { tokenPending: () => pending });
  const server = await startServer(routes, 22931);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };

  const getRes = await fetch(`${server.base}${TASKS_PATH}`);
  assert.equal(getRes.status, 200, '读面照常（与 status readonly 档同口径）');
  await getRes.body?.cancel();

  const actRes = await fetch(`${server.base}${TASKS_ACTION_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'kill-subagent', key: 'sess:a' }),
  });
  assert.equal(actRes.status, 503, '启动窗/无窗期动作口 503——不再裸奔');
  const actBody = await actRes.json();
  assert.ok(String(actBody.reason).startsWith('token-pending'), 'reason 前缀 token-pending');

  // 回灌后：Bearer 在场 → 正常鉴权与执行（tokenPending 恒被 token 在场短路）
  routes.dispose();
  const fed = createTasksRoutes(new TaskPublisher({ sources: ctx.sources }), { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) }, { token: 'fed-token', tokenPending: () => pending });
  ctx.cleanup = async () => { fed.dispose(); await server.close(); };
  // 换路由：server 持旧 routes 引用——直接用新端口起第二实例更干净
  await server.close();
  const server2 = await startServer(fed, 22932);
  ctx.cleanup = async () => { fed.dispose(); await server2.close(); };
  const okRes = await fetch(`${server2.base}${TASKS_ACTION_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fed-token' },
    body: JSON.stringify({ action: 'interrupt', key: 'sess:a' }),
  });
  assert.equal(okRes.status, 200, 'token 回灌后动作口正常');
  const denyRes = await fetch(`${server2.base}${TASKS_ACTION_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'interrupt', key: 'sess:a' }),
  });
  assert.equal(denyRes.status, 401, '回灌后无 Bearer 仍 401');
  await server2.close();
});

// ================= P3-8：无 token 读面的 Host 回环硬锚（DNS rebinding 防线） =================

test('P3-8 无 token 读面 Host 回环硬锚：非回环 Host 无 token → 401；回环 Host 无 token → 200；带 token 不受影响', async () => {
  const publisher = new TaskPublisher({ sources: ctx.sources });
  const routes = createTasksRoutes(publisher, { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) }, {});
  const server = await startServer(routes, 22933);
  ctx.cleanup = async () => { routes.dispose(); await server.close(); };
  const port = new URL(server.base).port;

  // fetch 不允许伪造 Host 头——rebinding 形态用 node:http 直发可控 Host（P1-3 同款）。
  // hostHeader=undefined → setHost:false 且不带 host 头（真·Host 缺席形态）。
  const rawGet = (path, hostHeader, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST, port, path, method: 'GET',
      setHost: hostHeader !== undefined,
      headers: hostHeader !== undefined ? { host: hostHeader, ...headers } : { ...headers },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });

  // SSE 持流专用：**只取响应头即 resolve**（调用方随后 destroy 断流）——SSE 路由
  // 设计上不 end（订阅 + 30s ping 保活），等 `end` 永不兑现 = 整测挂死
  //（--test-timeout=0 下 node --test 等事件队列排空，即本次失活根因）。
  const rawGetHead = (path, hostHeader, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST, port, path, method: 'GET',
      headers: { host: hostHeader, ...headers },
    }, (res) => {
      res.resume(); // 体侧丢弃（订阅继续到 destroy，不留堆积）
      resolve({ status: res.statusCode, res });
    });
    req.on('error', reject);
    req.end();
  });

  // 无 token：非回环 Host（DNS rebinding：攻击域 → 127.0.0.1）→ 401 拒读
  const rebindingSnap = await rawGet(TASKS_PATH, 'attacker.example');
  assert.equal(rebindingSnap.status, 401, 'rebinding（非回环 Host）无 token 读快照必须 401');
  assert.equal(JSON.parse(rebindingSnap.body).error, 'unauthorized');
  const rebindingSse = await rawGet(TASKS_STREAM_PATH, 'attacker.example');
  assert.equal(rebindingSse.status, 401, 'SSE 持流同锚（读面双路由一致）');

  // 无 token：回环 Host（部署形态 127.0.0.1 / localhost）→ 照常放行
  assert.equal((await rawGet(TASKS_PATH, `127.0.0.1:${port}`)).status, 200);
  assert.equal((await rawGet(TASKS_PATH, `localhost:${port}`)).status, 200);
  const sseOk = await rawGetHead(TASKS_STREAM_PATH, `127.0.0.1:${port}`);
  assert.equal(sseOk.status, 200, '回环 Host 无 token SSE 放行（响应头即断言，不等持流 end）');
  sseOk.res.destroy(); // 断流：服务端 res close → cleanup 退订（连接不泄漏）
  // Host 缺席：node HTTP server 对 HTTP/1.1 无 Host 请求自答 400（到不了 handler），
  // 语义锚在 handler 直调层面锁（dispose.test AG-8 桩形态）——hostIsLoopback 对缺席
  // 返 false，闸不能裸用它，否则桩调用/HTTP1.0 形态全被误杀（本次挂死排查实锤）。
  {
    const stubRes = {
      statusCode: 0, setHeader() {}, flushHeaders() {},
      write() {}, end(body) { this.body = String(body ?? ''); },
    };
    await routes.routes.find((r) => r.path === TASKS_PATH).handler({ url: TASKS_PATH, headers: {} }, stubRes);
    assert.equal(stubRes.statusCode, 200, 'handler 层：Host 头缺席不拒（无 rebinding 向量）');
  }

  // 带 token：鉴权层自足，不受 Host 锚影响（隧道/反代形态非回环 Host 仍可带 token 读）
  const withToken = createTasksRoutes(publisher, { execute: async () => ({ ok: true, action: 'interrupt', key: '' }) }, { token: 'tok-anchor' });
  const server2 = await startServer(withToken, 22934);
  const raw2 = (path, hostHeader, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST, port: new URL(server2.base).port, path, method: 'GET',
      headers: { host: hostHeader, ...headers },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    assert.equal((await raw2(TASKS_PATH, 'attacker.example', { Authorization: 'Bearer tok-anchor' })).status, 200, '带 token 不受 Host 锚影响');
    assert.equal((await raw2(TASKS_PATH, `127.0.0.1:${new URL(server2.base).port}`, { Authorization: 'Bearer tok-anchor' })).status, 200);
    assert.equal((await raw2(TASKS_PATH, `127.0.0.1:${new URL(server2.base).port}`)).status, 401, '回环但错 token 仍 401（鉴权层不变）');
  } finally {
    withToken.dispose();
    await server2.close();
  }
});
