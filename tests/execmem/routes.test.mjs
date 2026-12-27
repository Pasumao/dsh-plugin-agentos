/**
 * routes.test.mjs — P4 execmem 客户端投影路由集成测试（真实 HTTP，127.0.0.1:22920-22927）。
 *
 * 测试 ↔ 设计条款对照（设计书 §8.1/§8.2 + taskmgr/route.ts 同款鉴权 seam）：
 *   1  GET tree：根会话任务树（嵌套 parentExecutionId 链）+ 记忆轻列表（hasAnchor）
 *   2  GET tree 全根列表模式（无 root/空白 root → roots 摘要降序有界）+ store 缺席 → 503
 *   3  读面鉴权：token 配置 → 无头/错 token 401、Bearer/?token= 200；
 *      无 token → Host 回环硬锚（非回环 401、回环放行）
 *   4  GET transcript：锚点窗口读取（integrity→ok）+ around/before/after 分段 +
 *      无锚点/无服务 → UNAVAILABLE + 404 + SESSION_NOT_FOUND → MISSING+失效标记
 *   5  POST action：cancel 透传引擎（execution_id/root）+ 405/400/413/403/503 全档 +
 *      token-pending 闸 + Bearer
 *   6  presentationMeta：六件 execmem 工具元数据抽取（无损 JSON、已知键）
 *   7  GET tree 全根模式边界：空库 / memory-only 根 / MAX_ROOTS 上限截断
 *   8  GET transcript 保留期（§6.9 P5）：过期 → 懒标 transcript-expired + 拒绝核对
 *      + 会话查询零调用；无限期档不触发（回归）
 *
 * 端口纪律：22920-22927（taskmgr-route 占 22901-22906/22931-22934，token-d2b 占
 * 22910-22912，gw-fixes 占 22913-22914——P5 校对批重分配消除并行 EADDRINUSE 假失败面）；
 * 测试完关服零残留。
 * 运行：npm run build 后 `node --test tests/execmem/routes.test.mjs`。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createExecmemRoutes, EXECPMEM_TREE_PATH, EXECPMEM_TRANSCRIPT_PATH, EXECPMEM_ACTION_PATH } from '../../dist/execmem/routes.js';
import { RETENTION_DAY_MS } from '../../dist/execmem/retention.js';
import { ExecutionRegistry } from '../../dist/execmem/registry.js';
import { MemoryStore } from '../../dist/execmem/memory.js';
import { TOOL_OUTPUT_SPECS } from '../../dist/tools/output.js';

const HOST = '127.0.0.1';

const fakePersist = () => ({
  saveExecution: async () => true,
  saveMemory: async () => true,
  load: () => ({ executions: [], memory: [], invalid: [], source: 'memory-only' }),
  close: async () => {},
});

/** 种子库：r1 根内 L2×1 + 其下 L3×1 + 独立 L3×1（嵌套链核对）；r2 一根（跨根不可见）。 */
function seedStore() {
  const persist = fakePersist();
  const registry = new ExecutionRegistry(persist, 2000, () => {});
  const memory = new MemoryStore(persist, 2000, () => {});
  const mk = async (root, level, parent, purpose, anchorSeq, childSession) => {
    const rec = registry.create({
      rootSessionId: root, parentExecutionId: parent, purpose,
      originToolCallId: 'call-1', capabilities: { tools: [] },
      ...(level === 2 ? { level: 2, executionMode: 'L2-fork' } : { level: 3 }),
    });
    registry.markRunning(rec.executionId, { nativeSessionId: childSession, nativeAgentId: childSession });
    const evidenceRefs = anchorSeq !== null
      ? [{ kind: 'native-session', sourceSessionId: childSession, capturedFormatVersion: 4, sourceEventSeq: anchorSeq }]
      : [];
    const appended = await memory.append({
      rootSessionId: root, originExecutionId: rec.executionId, parentMemoryId: null,
      ancestorExecutionIds: parent !== null ? [parent, rec.executionId] : [rec.executionId],
      summary: `${purpose} 的结论`, outcome: 'succeeded', evidenceRefs,
      keywordSource: purpose, settledAt: Date.now(),
    });
    registry.settle(rec.executionId, rec.runId, {
      status: 'succeeded', stopReason: 'completed', outcomeNote: null,
      memoryId: appended.node.memoryId, memoryUnsealed: false,
    });
    return { rec: registry.get(rec.executionId), node: appended.node };
  };
  return { registry, memory, mk, persist };
}

async function startServer(routes, port) {
  const server = http.createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    const hit = routes.routes.find((r) => r.path === path);
    if (!hit) { res.statusCode = 404; res.end('not-found'); return; }
    void hit.handler(req, res).catch(() => { try { res.destroy() } catch { /* 已关 */ } });
  });
  await new Promise((resolve) => server.listen(port, HOST, resolve));
  return {
    base: `http://${HOST}:${port}`,
    close: async () => {
      routes.dispose();
      const done = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
      await done;
    },
  };
}

const getJson = async (base, path, headers = {}) => {
  const res = await fetch(`${base}${path}`, { headers });
  let body = null;
  try { body = await res.json(); } catch { /* 非 JSON 体 */ }
  return { status: res.status, body };
};
const postJson = async (base, path, payload, headers = {}) => {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  let body = null;
  try { body = await res.json(); } catch { /* 非 JSON 体 */ }
  return { status: res.status, body };
};

/** 种子执行（transcript 消费）：带锚点记忆节点；level 参数供 Nit 修复档（L2 来源行）。 */
async function seedTranscriptFixture(store, childSession = 'child-t1', anchorSeq = 9, level = 3) {
  const { registry, memory } = store;
  const rec = registry.create({ rootSessionId: 'r1', parentExecutionId: null, purpose: '转录任务', originToolCallId: 'c', capabilities: { tools: [] }, ...(level === 2 ? { level: 2, executionMode: 'L2-fork' } : { level: 3 }) });
  registry.markRunning(rec.executionId, { nativeSessionId: childSession, nativeAgentId: childSession });
  const appended = await memory.append({
    rootSessionId: 'r1', originExecutionId: rec.executionId, parentMemoryId: null,
    ancestorExecutionIds: [rec.executionId], summary: '结论', outcome: 'succeeded',
    evidenceRefs: [{ kind: 'native-session', sourceSessionId: childSession, capturedFormatVersion: 4, sourceEventSeq: anchorSeq }],
    keywordSource: '转录', settledAt: Date.now(),
  });
  registry.settle(rec.executionId, rec.runId, { status: 'succeeded', stopReason: 'completed', outcomeNote: null, memoryId: appended.node.memoryId, memoryUnsealed: false });
  return { executionId: rec.executionId, memoryId: appended.node.memoryId };
}

let srvPlain, srvToken, store, engineCalls, fakeSQ;

before(async () => {
  store = seedStore();
  const l2 = await store.mk('r1', 2, null, 'L2 主任务', 5, 'child-l2');
  const l3 = await store.mk('r1', 3, l2.rec.executionId, 'L3 检索', 7, 'child-l3');
  await store.mk('r1', 3, null, '独立 L3', null, 'child-l3b');
  await store.mk('r2', 3, null, '根二任务', 1, 'child-r2');
  engineCalls = [];
  const engine = {
    cancel: async (id, root) => {
      engineCalls.push({ id, root });
      return { accepted: true, executionId: id, status: 'running', alreadySettled: false, error: null };
    },
  };
  fakeSQ = {
    listEvents: async () => [],
    filterEvents: async () => [
      { seq: 8, type: 'message', text: '任务单', surface: 'current' },
      { seq: 9, type: 'tool-result', text: 'host = "db.internal.svc"', surface: 'current' },
    ],
  };
  const deps = () => ({
    getEngine: () => engine,
    getStore: () => store,
    getSessionQuery: () => fakeSQ,
    log: () => {},
  });
  srvPlain = await startServer(createExecmemRoutes(deps(), {}), 22920);
  srvToken = await startServer(createExecmemRoutes(deps(), { token: 't0ken' }), 22921);
});

after(async () => {
  await srvPlain?.close();
  await srvToken?.close();
});

test('1 GET tree：任务树嵌套链 + 记忆轻列表（跨根不可见）', async () => {
  const { status, body } = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH}?root=r1`);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.root, 'r1');
  assert.equal(body.executions.length, 3);
  const l2 = body.executions.find((v) => v.purpose === 'L2 主任务');
  const l3 = body.executions.find((v) => v.purpose === 'L3 检索');
  assert.equal(l2.level, 2);
  assert.equal(l2.executionMode, 'L2-fork');
  assert.equal(l2.parentExecutionId, null);
  assert.equal(l3.level, 3);
  assert.equal(l3.parentExecutionId, l2.executionId, '嵌套父链可见');
  assert.equal(body.memory.length, 3);
  const brief = body.memory.find((m) => m.originExecutionId === l3.executionId);
  assert.equal(brief.hasAnchor, true);
  assert.equal(brief.outcome, 'succeeded');
  // 跨根不可见
  const r2 = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH}?root=r2`);
  assert.equal(r2.body.executions.length, 1);
  assert.equal(r2.body.executions[0].purpose, '根二任务');
});

test('2 GET tree 全根列表模式（无 root/空白 root）+ 可用性闸', async () => {
  const noRoot = await getJson(srvPlain.base, EXECPMEM_TREE_PATH);
  assert.equal(noRoot.status, 200);
  assert.equal(noRoot.body.ok, true);
  assert.deepEqual(noRoot.body.executions, [], '全根档不带单根载荷');
  const roots = noRoot.body.roots;
  assert.equal(roots.length, 2, 'r1 + r2（此刻尚无追加种子）');
  const r1 = roots.find((v) => v.rootSessionId === 'r1');
  const r2 = roots.find((v) => v.rootSessionId === 'r2');
  assert.equal(r1.executions, 3);
  assert.equal(r1.memory, 3);
  assert.equal(r2.executions, 1);
  assert.equal(r2.memory, 1);
  for (let i = 1; i < roots.length; i++) {
    assert.ok(roots[i - 1].latestAt >= roots[i].latestAt, '最近活动降序');
  }
  // 空白 root = 同无 root（全根列表模式）
  const blank = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH}?root=%20`);
  assert.equal(blank.status, 200);
  assert.equal(blank.body.roots.length, 2);
  // store 缺席 → 503（带不带 root 同闸）
  const srv2 = await startServer(createExecmemRoutes({ getEngine: () => null, getStore: () => null, getSessionQuery: () => null, log: () => {} }, {}), 22923);
  assert.equal((await getJson(srv2.base, `${EXECPMEM_TREE_PATH}?root=r1`)).status, 503);
  assert.equal((await getJson(srv2.base, EXECPMEM_TREE_PATH)).status, 503);
  await srv2.close();
});

test('3 读面鉴权：token Bearer/?token= 与 Host 回环硬锚', async () => {
  // 无 token 服务（回环 Host 放行——fetch 默认 Host 即 127.0.0.1:port）
  const okHost = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH}?root=r1`);
  assert.equal(okHost.status, 200);
  // 非回环 Host（rebinding 向量）→ 401
  const rebinding = await new Promise((resolve) => {
    const req = http.request({
      host: HOST, port: 22920, path: `${EXECPMEM_TREE_PATH}?root=r1`, method: 'GET',
      headers: { Host: 'evil.example.com' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0));
    req.end();
  });
  assert.equal(rebinding, 401);
  // token 服务：无头 401 / 错 token 401 / Bearer 200 / ?token= 200
  const none = await getJson(srvToken.base, `${EXECPMEM_TREE_PATH}?root=r1`);
  assert.equal(none.status, 401);
  const wrong = await getJson(srvToken.base, `${EXECPMEM_TREE_PATH}?root=r1`, { Authorization: 'Bearer nope' });
  assert.equal(wrong.status, 401);
  const bearer = await getJson(srvToken.base, `${EXECPMEM_TREE_PATH}?root=r1`, { Authorization: 'Bearer t0ken' });
  assert.equal(bearer.status, 200);
  const query = await getJson(srvToken.base, `${EXECPMEM_TREE_PATH}?root=r1&token=t0ken`);
  assert.equal(query.status, 200);
});

test('4 GET transcript：锚点窗口 + 分段 + 降级/失效全档', async () => {
  const fx = await seedTranscriptFixture(store);
  const ok = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH.replace('tree', 'transcript')}?executionId=${fx.executionId}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.transcript.anchorSeq, 9);
  assert.equal(ok.body.transcript.lines.length, 2);
  assert.match(ok.body.transcriptText, /db\.internal\.svc/);
  assert.match(ok.body.transcriptText, /^三级短会话/, 'L3 执行 → 来源行三级短会话（缺省档）');
  assert.equal(store.memory.get(fx.memoryId).integrity.state, 'ok', '核对成功 → integrity ok');
  // Nit 修复（2026-12-27）：L2 执行 → 来源行如实渲染「二级上下文会话」（rec.level 透传渲染器）
  const l2fx = await seedTranscriptFixture(store, 'child-t2', 9, 2);
  const l2ok = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH.replace('tree', 'transcript')}?executionId=${l2fx.executionId}`);
  assert.equal(l2ok.status, 200);
  assert.equal(l2ok.body.ok, true);
  assert.match(l2ok.body.transcriptText, /^二级上下文会话 child-t2 有界转录/, 'L2 执行 → 转录来源行渲染二级上下文会话');
  // 分段窗口：around 9 before 0 after 0 → 单条
  const seg = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH.replace('tree', 'transcript')}?executionId=${fx.executionId}&around_seq=9&before=0&after=0`);
  assert.equal(seg.body.transcript.lines.length, 2, '假 filterEvents 不过滤——窗口参数透传即可（内核实核在 sessionquery/recall 测试）');
  // 404：不存在执行
  const nf = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH.replace('tree', 'transcript')}?executionId=exec-不存在`);
  assert.equal(nf.status, 404);
  // 400：缺 executionId
  const noId = await getJson(srvPlain.base, EXECPMEM_TRANSCRIPT_PATH);
  assert.equal(noId.status, 400);
  // UNAVAILABLE：无锚点节点
  const plainRec = store.registry.create({ rootSessionId: 'r1', parentExecutionId: null, purpose: '无锚', originToolCallId: 'c', capabilities: { tools: [] } });
  store.registry.markRunning(plainRec.executionId, { nativeSessionId: 'child-plain', nativeAgentId: 'child-plain' });
  const plainAppend = await store.memory.append({
    rootSessionId: 'r1', originExecutionId: plainRec.executionId, parentMemoryId: null,
    ancestorExecutionIds: [plainRec.executionId], summary: '', outcome: 'failed',
    evidenceRefs: [], keywordSource: '无锚', settledAt: Date.now(),
  });
  store.registry.settle(plainRec.executionId, plainRec.runId, { status: 'failed', stopReason: 'x', outcomeNote: null, memoryId: plainAppend.node.memoryId, memoryUnsealed: false });
  const noAnchor = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH.replace('tree', 'transcript')}?executionId=${plainRec.executionId}`);
  assert.equal(noAnchor.body.ok, false);
  assert.equal(noAnchor.body.error.code, 'EXECMEM_TRANSCRIPT_UNAVAILABLE');
  // SESSION_NOT_FOUND → MISSING + 失效标记
  const realSQ = fakeSQ;
  fakeSQ = { listEvents: async () => [], filterEvents: async () => { throw Object.assign(new Error('gone'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }); } };
  const missing = await getJson(srvPlain.base, `${EXECPMEM_TREE_PATH.replace('tree', 'transcript')}?executionId=${fx.executionId}`);
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.error.code, 'EXECMEM_TRANSCRIPT_MISSING');
  assert.equal(store.memory.get(fx.memoryId).integrity.state, 'transcript-missing');
  // 无会话查询服务 → UNAVAILABLE
  const keepStore = store;
  fakeSQ = realSQ;
  const noSqRoutes = createExecmemRoutes({ getEngine: () => null, getStore: () => keepStore, getSessionQuery: () => null, log: () => {} }, {});
  const srv3 = await startServer(noSqRoutes, 22924);
  const noSq = await getJson(srv3.base, `${EXECPMEM_TREE_PATH.replace('tree', 'transcript')}?executionId=${fx.executionId}`);
  assert.equal(noSq.body.ok, false);
  assert.equal(noSq.body.error.code, 'EXECMEM_TRANSCRIPT_UNAVAILABLE');
  await srv3.close();
});

test('5 POST action：cancel 透传 + 全档失败路径 + 鉴权', async () => {
  // 合法 cancel（无 Origin = 非浏览器客户端放行；同源面板 Origin 也放行）
  const ok = await postJson(srvPlain.base, EXECPMEM_ACTION_PATH, { action: 'cancel', execution_id: 'exec-1', root: 'r1' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.accepted, true);
  assert.deepEqual(engineCalls[0], { id: 'exec-1', root: 'r1' });
  // 同源 Origin 放行
  const sameOrigin = await postJson(srvPlain.base, EXECPMEM_ACTION_PATH, { action: 'cancel', execution_id: 'exec-2', root: 'r1' }, { Origin: `http://${HOST}:22920` });
  assert.equal(sameOrigin.status, 200);
  // 跨源 403（CSRF 防线）
  const cross = await postJson(srvPlain.base, EXECPMEM_ACTION_PATH, { action: 'cancel', execution_id: 'exec-3', root: 'r1' }, { Origin: 'http://evil.example.com' });
  assert.equal(cross.status, 403);
  // 未知 action / 坏 JSON / 缺 root / 非 POST
  assert.equal((await postJson(srvPlain.base, EXECPMEM_ACTION_PATH, { action: 'nuke', execution_id: 'e', root: 'r' })).status, 400);
  assert.equal((await postJson(srvPlain.base, EXECPMEM_ACTION_PATH, '{bad json')).status, 400);
  assert.equal((await postJson(srvPlain.base, EXECPMEM_ACTION_PATH, { action: 'cancel', execution_id: 'e' })).status, 400);
  assert.equal((await getJson(srvPlain.base, EXECPMEM_ACTION_PATH)).status, 405);
  // 引擎缺席 → 503
  const noEngine = createExecmemRoutes({ getEngine: () => null, getStore: () => store, getSessionQuery: () => fakeSQ, log: () => {} }, {});
  const srv4 = await startServer(noEngine, 22925);
  assert.equal((await postJson(srv4.base, EXECPMEM_ACTION_PATH, { action: 'cancel', execution_id: 'e', root: 'r' })).status, 503);
  await srv4.close();
  // token-pending 闸（无 token + pending → 503 动作面关闭）
  const pendingRoutes = createExecmemRoutes({ getEngine: () => ({ cancel: async () => ({ accepted: true, executionId: 'e', status: 'running', alreadySettled: false, error: null }) }), getStore: () => store, getSessionQuery: () => fakeSQ, log: () => {} }, { tokenPending: () => true });
  const srv5 = await startServer(pendingRoutes, 22926);
  assert.equal((await postJson(srv5.base, EXECPMEM_ACTION_PATH, { action: 'cancel', execution_id: 'e', root: 'r' })).status, 503);
  await srv5.close();
  // token 服务：无头 401 / Bearer 200
  assert.equal((await postJson(srvToken.base, EXECPMEM_ACTION_PATH, { action: 'cancel', execution_id: 'e', root: 'r' })).status, 401);
  const bearer = await postJson(srvToken.base, EXECPMEM_ACTION_PATH, { action: 'cancel', execution_id: 'e', root: 'r' }, { Authorization: 'Bearer t0ken' });
  assert.equal(bearer.status, 200);
});

test('6 presentationMeta：六件 execmem 工具元数据抽取（无损 JSON）', () => {
  const names = ['agentos_delegate', 'agentos_wait', 'agentos_cancel', 'agentos_status', 'memory_search', 'memory_read'];
  for (const name of names) {
    const spec = TOOL_OUTPUT_SPECS[name];
    assert.equal(typeof spec?.presentationMeta, 'function', `${name} 必须挂 presentationMeta`);
  }
  const delegate = TOOL_OUTPUT_SPECS['agentos_delegate'];
  const meta = delegate.presentationMeta({}, {
    ok: true, executionId: 'exec-1', status: 'succeeded',
    capsule: { label: '已完成', level: 3, memoryId: 'mem-1', nativeSessionId: 'child-1' },
    capsuleText: 'x', durationMs: 10,
  });
  assert.deepEqual(meta, { agentos: { executionId: 'exec-1', nativeSessionId: 'child-1', memoryId: 'mem-1', status: 'succeeded', level: 3 } });
  assert.equal(JSON.parse(JSON.stringify(meta)) !== null, true, '无损 JSON');
  const waitPending = TOOL_OUTPUT_SPECS['agentos_wait'].presentationMeta({}, { ok: true, executionId: 'exec-2', status: 'running', pending: true });
  assert.equal(waitPending.agentos.pending, true);
  const statusList = TOOL_OUTPUT_SPECS['agentos_status'].presentationMeta({}, { ok: true, count: 2, executions: [] });
  assert.deepEqual(statusList, { agentos: {} }, '列表档无单条键 → 空元数据（不谎报）');
  const errMeta = TOOL_OUTPUT_SPECS['agentos_delegate'].presentationMeta({}, { ok: false, error: { code: 'X', message: 'y' } });
  assert.deepEqual(errMeta, { agentos: {} });
});

test('7 GET tree 全根模式边界：空库 / memory-only 根 / MAX_ROOTS 上限', async () => {
  // 空库 → roots 空数组（全根模式的合法档，非 400）
  let cur = { registry: new ExecutionRegistry(fakePersist(), 2000, () => {}), memory: new MemoryStore(fakePersist(), 2000, () => {}) };
  const srv = await startServer(createExecmemRoutes({ getEngine: () => null, getStore: () => cur, getSessionQuery: () => fakeSQ, log: () => {} }, {}), 22922);
  const empty = await getJson(srv.base, EXECPMEM_TREE_PATH);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.roots, []);
  // memory-only 根（执行已淘汰、记忆还在）→ 仍可枚举
  await cur.memory.append({
    rootSessionId: 'r-memonly', originExecutionId: 'e-gone', parentMemoryId: null,
    ancestorExecutionIds: ['e-gone'], summary: 'memory-only', outcome: 'succeeded',
    evidenceRefs: [], keywordSource: 'memonly', settledAt: Date.now(),
  });
  const mo = await getJson(srv.base, EXECPMEM_TREE_PATH);
  assert.equal(mo.body.roots.length, 1);
  assert.equal(mo.body.roots[0].rootSessionId, 'r-memonly');
  assert.equal(mo.body.roots[0].executions, 0);
  assert.equal(mo.body.roots[0].memory, 1);
  // MAX_ROOTS 上限：51 个 memory-only 根 → 截断到 50
  const bigMem = new MemoryStore(fakePersist(), 2000, () => {});
  cur = { registry: new ExecutionRegistry(fakePersist(), 2000, () => {}), memory: bigMem };
  for (let i = 0; i < 51; i++) {
    await bigMem.append({
      rootSessionId: `r-cap-${i}`, originExecutionId: `e-cap-${i}`, parentMemoryId: null,
      ancestorExecutionIds: [`e-cap-${i}`], summary: `cap ${i}`, outcome: 'succeeded',
      evidenceRefs: [], keywordSource: 'cap', settledAt: Date.now(),
    });
  }
  const capped = await getJson(srv.base, EXECPMEM_TREE_PATH);
  assert.equal(capped.body.roots.length, 50, 'MAX_ROOTS=50 截断');
  await srv.close();
});

test('8 GET transcript 保留期（§6.9 P5）：过期 → 懒标 + 拒绝核对', async () => {
  const reg = new ExecutionRegistry(fakePersist(), 2000, () => {});
  const mem = new MemoryStore(fakePersist(), 2000, () => {});
  const rec = reg.create({ rootSessionId: 'r-ret', parentExecutionId: null, purpose: '保留任务', originToolCallId: 'c', capabilities: { tools: [] } });
  reg.markRunning(rec.executionId, { nativeSessionId: 'child-ret', nativeAgentId: 'child-ret' });
  const appended = await mem.append({
    rootSessionId: 'r-ret', originExecutionId: rec.executionId, parentMemoryId: null,
    ancestorExecutionIds: [rec.executionId], summary: '旧结论', outcome: 'succeeded',
    evidenceRefs: [{ kind: 'native-session', sourceSessionId: 'child-ret', capturedFormatVersion: 4, sourceEventSeq: 3 }],
    keywordSource: '保留', settledAt: Date.now() - 10 * RETENTION_DAY_MS,
  });
  reg.settle(rec.executionId, rec.runId, { status: 'succeeded', stopReason: 'completed', outcomeNote: null, memoryId: appended.node.memoryId, memoryUnsealed: false });
  const seen = { session: null };
  const sqRet = { listEvents: async () => [], filterEvents: async (sid) => { seen.session = sid; return []; } };
  // 保留期 7 天、节点 10 天前结算 → 过期档
  const srv = await startServer(createExecmemRoutes({ getEngine: () => null, getStore: () => ({ registry: reg, memory: mem }), getSessionQuery: () => sqRet, transcriptRetentionDays: 7, log: () => {} }, {}), 22923);
  const out = await getJson(srv.base, `${EXECPMEM_TRANSCRIPT_PATH}?executionId=${rec.executionId}`);
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, false);
  assert.equal(out.body.error.code, 'EXECMEM_TRANSCRIPT_EXPIRED');
  assert.equal(seen.session, null, '会话查询零调用（拒绝核对原文）');
  assert.equal(mem.get(appended.node.memoryId).integrity.state, 'transcript-expired', '懒标记落库');
  await srv.close();
  // 未配保留（无限期）→ 不触发保留闸（回归：既有窗口逻辑照常）
  const srv2 = await startServer(createExecmemRoutes({ getEngine: () => null, getStore: () => ({ registry: reg, memory: mem }), getSessionQuery: () => sqRet, log: () => {} }, {}), 22924);
  const fresh = await getJson(srv2.base, `${EXECPMEM_TRANSCRIPT_PATH}?executionId=${rec.executionId}`);
  assert.notEqual(fresh.body?.error?.code, 'EXECMEM_TRANSCRIPT_EXPIRED', '无限期档不触发保留闸');
  await srv2.close();
  // 校对批缺口③：token 服务过期档读面 401（readGate 同口径——保留闸不绕过鉴权）
  const srv3 = await startServer(createExecmemRoutes({ getEngine: () => null, getStore: () => ({ registry: reg, memory: mem }), getSessionQuery: () => sqRet, transcriptRetentionDays: 7, log: () => {} }, { token: 't-ret' }), 22927);
  assert.equal((await getJson(srv3.base, `${EXECPMEM_TRANSCRIPT_PATH}?executionId=${rec.executionId}`)).status, 401);
  await srv3.close();
});