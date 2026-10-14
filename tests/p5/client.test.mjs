/**
 * client.test.mjs — 免构建客户端面板 lib/client.js 单测（全局 shim，零浏览器）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §10.2 / wire 契约 src/taskmgr/types.ts /
 * WORKSPACE\plugins\README.md 免构建 client.js 惯例 / KB §3.2 slots）：
 *   1  README   ModuleLoader 注册：恰一次 load、id='dsh-plugin-agentos'、factory 函数
 *   2  README   factory 返回 module.exports：apply 函数 + inject=['slots'] + __internals
 *   3  README   require 白名单：factory 只 require 'react'
 *   4  §12     apply 防御式：ctx 缺 slots 服务 → 不抛不挂（宿主形状变更零干扰）
 *   5  §10.2   keyed slot 挂点：SLOT_KEY='sidebar.right.pane.tab'；条目 key=
 *              'agentos-taskmgr'、priority=424242（血泪教训：撞 key/priority=整槽白屏，
 *              唯一值断言在此锁死）；条目 Component 为函数
 *   6  README  apply 走 ctx.effect（副作用登记）；无 effect 服务时直接 inject 兜底
 *   7  §10.2   apply 注入 token（动作 Bearer 从注入 opts）
 *   8  §10.2   mergeFrame 全量帧 → 整体替换（rows/reds/totals）
 *   9  §10.2   mergeFrame 差量帧 → 行 upsert 就位替换/新增追加/remove 删除；零字段帧不炸
 *  10  §29.4-18 mergeFrame 红灯：reds 新增并入、redsClear 按行键撤灯
 *  11  F5      rowActions：仅 session 档出 中断/暂停准入；children>0 加 结束子代理；
 *              prefix/route 档 = 空（隐藏而非点了报错）
 *  12  §29.4-18 joinReds：红灯按行键 join 进行（同行多条取最近 t）
 *  13  §10.2   postAction：POST TASKS_ACTION_PATH + JSON 载荷 {action,key[,childSessionId]}
 *              + token 时带 Authorization Bearer；无 token 不带头
 *  14  §10.2   createStream：无 EventSource/fetch → onStatus(false) 静默降级 + close 安全
 *  15  §10.2   createStream：URL 带 ?token=（EventSource 无头通道）；onmessage JSON 解析
 *              → onFrame；坏帧静默；onopen/onerror 状态回调；close 调 es.close
 *
 * 全局 shim：window/document/fetch/EventSource 全 fake；fake require 返回 react 假件
 * （记录 createElement 调用即可）。运行：`node --test "tests/p5/＊.test.mjs"`（星号全角防闭合，实跑半角）。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const CLIENT_URL = new URL('../../lib/client.js', import.meta.url).href;

/** 全局 shim 装配（import client.js 前必须就位）。 */
function installShims() {
  const loaderCalls = [];
  globalThis.window = { __ModuleLoader__: { load: (def) => loaderCalls.push(def) } };
  return { loaderCalls };
}

const shims = installShims();
// 浏览器里由 __ModuleLoader__ 调 factory；测试里自调一次得规范实例（mod 即 module.exports）。
await import(CLIENT_URL); // 顶层执行注册（test 1 断言其形状）
const mod = shims.loaderCalls[0].factory(fakeRequire);

/** fake react（记录 createElement 调用）。 */
const createElementCalls = [];
function fakeRequire(spec) {
  if (spec === 'react') {
    return {
      createElement: (...args) => {
        createElementCalls.push(args[0]);
        return { $$fake: true, tag: args[0], props: args[1] };
      },
    };
  }
  throw new Error(`unexpected require: ${spec}`);
}

/** fake slots ctx 装配。 */
function fakeCtx() {
  const state = { injects: [], registers: [], effects: [] };
  const ctx = {
    slots: {
      inject: (slotKey, factory) => state.injects.push({ slotKey, factory }),
      register: (descriptor, component) => state.registers.push({ descriptor, component }),
    },
    effect: (fn, label) => state.effects.push({ fn, label }),
  };
  return { ctx, state };
}

/** 行便捷构造。 */
function row(key, identityClass, extra = {}) {
  return {
    key,
    identityClass,
    sessionId: identityClass === 'session' ? key.slice(5) : null,
    name: key,
    status: 'running',
    parentSessionId: null,
    children: 0,
    inFlight: 0,
    queued: 0,
    slot: { used: 0, cap: 0 },
    mem: { bytes: 0, limitBytes: 0 },
    lastTokens: null,
    live: true,
    ...extra,
  };
}

const internals = mod.__internals;

beforeEach(() => {
  internals.config.token = '';
});

afterEach(() => {
  if (globalThis.fetch && globalThis.fetch.__fake) delete globalThis.fetch;
});

// ================= 注册与导出形状 =================

test('README ModuleLoader 注册：恰一次 load、id 正确、factory 函数', () => {
  assert.equal(shims.loaderCalls.length, 1);
  const def = shims.loaderCalls[0];
  assert.equal(def.id, 'dsh-plugin-agentos');
  assert.equal(typeof def.factory, 'function');
});

test('README factory 返回 exports：apply 函数 + inject=[slots] + __internals', () => {
  assert.equal(typeof mod.apply, 'function');
  assert.deepEqual(mod.inject, ['slots']);
  assert.ok(internals);
  assert.equal(typeof internals.mergeFrame, 'function');
  assert.equal(typeof internals.rowActions, 'function');
  assert.equal(typeof internals.postAction, 'function');
  assert.equal(typeof internals.createStream, 'function');
  assert.equal(typeof internals.TaskManagerPanel, 'function');
});

test('README require 白名单：factory 只 require react', () => {
  const seen = [];
  shims.loaderCalls[0].factory((spec) => { seen.push(spec); return fakeRequire(spec); });
  assert.deepEqual(seen, ['react']);
});

// ================= apply 挂载 =================

test('§12 apply 防御式：ctx 缺 slots 服务 → 不抛不挂', () => {
  assert.doesNotThrow(() => mod.apply(undefined));
  assert.doesNotThrow(() => mod.apply(null));
  assert.doesNotThrow(() => mod.apply({}));
  assert.doesNotThrow(() => mod.apply({ slots: {} }));
  assert.doesNotThrow(() => mod.apply({ slots: { inject: () => {} } })); // 缺 register 同样不挂
});

test('§10.2 keyed slot：SLOT_KEY 正确；条目 key/priority 唯一值锁死', () => {
  const { ctx, state } = fakeCtx();
  mod.apply(ctx);
  assert.equal(state.effects.length, 1);
  state.effects[0].fn(); // effect 执行 → 触发 slots.inject
  assert.equal(state.injects.length, 1);
  assert.equal(state.injects[0].slotKey, 'sidebar.right.pane.tab');
  state.injects[0].factory(); // owner 生命周期内 → register
  assert.equal(state.registers.length, 1);
  const { descriptor, component } = state.registers[0];
  assert.equal(descriptor.name, 'agentos-taskmgr');
  assert.equal(descriptor.key, 'agentos-taskmgr');
  assert.equal(descriptor.priority, 424242); // 唯一值：撞 key/priority = 整槽白屏
  assert.equal(typeof component, 'function');
  assert.equal(internals.constants.ENTRY_KEY, 'agentos-taskmgr');
  assert.equal(internals.constants.ENTRY_PRIORITY, 424242);
  assert.equal(internals.constants.SLOT_KEY, 'sidebar.right.pane.tab');
});

test('README 无 effect 服务时直接 inject 兜底（防御式不依赖 ctx.effect）', () => {
  const state = { injects: [], registers: [] };
  const ctx = {
    slots: {
      inject: (slotKey, factory) => state.injects.push({ slotKey, factory }),
      register: (d, c) => state.registers.push({ d, c }),
    },
  };
  mod.apply(ctx);
  assert.equal(state.injects.length, 1); // 直接挂上，不抛
  state.injects[0].factory();
  assert.equal(state.registers.length, 1);
});

test('§10.2 apply 注入 token（动作 Bearer 从注入 opts）', () => {
  const { ctx } = fakeCtx();
  mod.apply(ctx, { token: 'tok-1' });
  assert.equal(internals.config.token, 'tok-1');
  mod.apply(ctx, {}); // 无 token 字段：保留原值
  assert.equal(internals.config.token, 'tok-1');
});

// ================= wire 帧合并 =================

test('§10.2 mergeFrame 全量帧：整体替换 rows/reds/totals', () => {
  const prev = { rows: [row('sess:old', 'session')], reds: [{ key: 'sess:old', reason: 'backpressure', t: 1, until: 2 }], totals: { inFlight: 9 } };
  const frame = { seq: 2, ts: 2, full: true, rows: [row('sess:a', 'session')], reds: [], totals: { inFlight: 1, queued: 0, slotUsed: 0, slotCap: 4 } };
  const next = internals.mergeFrame(prev, frame);
  assert.deepEqual(next.rows.map((r) => r.key), ['sess:a']); // 旧行被换掉
  assert.deepEqual(next.reds, []);
  assert.equal(next.totals.slotCap, 4);
});

test('§10.2 mergeFrame 差量帧：upsert 就位替换/新增追加/remove 删除；空数组不炸', () => {
  const a = row('sess:a', 'session', { name: 'alpha' });
  const b = row('sess:b', 'session');
  const prev = { rows: [a, b], reds: [], totals: { inFlight: 0 } };
  const frame = {
    seq: 3, ts: 3, full: false,
    upsert: [row('sess:a', 'session', { name: 'alpha-v2', inFlight: 2 }), row('pfx:c', 'prefix')],
    remove: ['sess:b'],
    reds: [], redsClear: [],
    totals: { inFlight: 2, queued: 0, slotUsed: 2, slotCap: 4 },
  };
  const next = internals.mergeFrame(prev, frame);
  assert.deepEqual(next.rows.map((r) => r.key), ['sess:a', 'pfx:c']); // a 就位替换、b 删、新 pfx 追加
  assert.equal(next.rows[0].name, 'alpha-v2');
  assert.equal(next.rows[0].inFlight, 2);
  assert.equal(next.totals.inFlight, 2);
});

test('§29.4-18 mergeFrame 红灯：reds 并入、redsClear 按行键撤灯', () => {
  const prev = {
    rows: [row('sess:a', 'session')],
    reds: [{ key: 'sess:a', reason: 'backpressure', t: 1, until: 600_001 }],
    totals: {},
  };
  const clearFrame = { seq: 4, ts: 4, full: false, upsert: [], remove: [], reds: [], redsClear: ['sess:a'], totals: {} };
  const afterClear = internals.mergeFrame(prev, clearFrame);
  assert.deepEqual(afterClear.reds, []); // 行键粒度撤灯
  const addFrame = { seq: 5, ts: 5, full: false, upsert: [], remove: [], reds: [{ key: 'sess:a', reason: 'queue-timeout', t: 5, until: 605 }], redsClear: [], totals: {} };
  const afterAdd = internals.mergeFrame(afterClear, addFrame);
  assert.equal(afterAdd.reds.length, 1);
  assert.equal(afterAdd.reds[0].reason, 'queue-timeout');
});

// ================= F5 按钮规则与红灯 join =================

test('F5 rowActions：仅 session 档出按钮；children>0 加结束子代理；prefix/route 隐藏', () => {
  const sess = internals.rowActions(row('sess:a', 'session'));
  assert.deepEqual(sess.map((x) => x.action), ['interrupt', 'pause-admission']);
  const parent = internals.rowActions(row('sess:p', 'session', { children: 2 }));
  assert.deepEqual(parent.map((x) => x.action), ['interrupt', 'pause-admission', 'kill-subagent']);
  assert.deepEqual(internals.rowActions(row('pfx:c', 'prefix')), []); // 隐藏而非点了报错
  assert.deepEqual(internals.rowActions(row('route:up', 'route')), []);
  assert.deepEqual(internals.rowActions(null), []);
});

test('§29.4-18 joinReds：红灯按行键 join 进 row（同行多条取最近 t）', () => {
  const rows = [row('sess:a', 'session'), row('sess:b', 'session'), row('pfx:c', 'prefix')];
  const reds = [
    { key: 'sess:b', reason: 'backpressure', t: 10, until: 20, detail: '×2' },
    { key: 'sess:a', reason: 'queue-timeout', t: 5, until: 15 },
    { key: 'sess:a', reason: 'backpressure', t: 9, until: 19 }, // 同行取 t 大者
  ];
  const joined = internals.joinReds(rows, reds);
  assert.equal(joined[0].redDetail.reason, 'backpressure'); // sess:a → t=9 胜出
  assert.equal(joined[1].redDetail.detail, '×2');
  assert.equal(joined[2].redDetail, undefined); // prefix 行无灯
  assert.equal(internals.joinReds(rows, null)[0].redDetail, undefined); // 无灯容错
});

// ================= 动作 POST =================

test('§10.2 postAction：POST+JSON 载荷+Bearer 头；childSessionId 条件携带', async () => {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  globalThis.fetch.__fake = true;
  internals.config.token = 'tok-9';
  await internals.postAction('interrupt', 'sess:a');
  await internals.postAction('kill-subagent', 'sess:p', 'sess:child-1');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/agentos/tasks/action');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok-9');
  assert.deepEqual(JSON.parse(calls[0].opts.body), { action: 'interrupt', key: 'sess:a' });
  assert.deepEqual(JSON.parse(calls[1].opts.body), { action: 'kill-subagent', key: 'sess:p', childSessionId: 'sess:child-1' });
  internals.config.token = '';
  await internals.postAction('interrupt', 'sess:a');
  assert.equal(calls[2].opts.headers.Authorization, undefined); // 无 token 不带头
});

// ================= SSE 流控制器 =================

test('§10.2 createStream 降级：无 EventSource/fetch → onStatus(false) + close 安全', async () => {
  const statuses = [];
  let s = internals.createStream({ onStatus: (ok, why) => statuses.push([ok, why]) });
  assert.deepEqual(statuses, [[false, 'no-fetch']]);
  s.close(); // 安全
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => ({});
  s = internals.createStream({ onStatus: (ok, why) => statuses.push([ok, why]) });
  assert.deepEqual(statuses[1], [false, 'no-eventsource']);
  s.close();
  globalThis.fetch = savedFetch;
});

test('§10.2 createStream：URL 带 ?token=；帧解析→onFrame；坏帧静默；close 调 es.close', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => ({});
  const frames = [];
  const statuses = [];
  const closed = [];
  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; FakeEventSource.last = this; }
    close() { this.closed = true; closed.push(this); }
  }
  internals.config.token = 'tk s3';
  let stream;
  try {
    stream = internals.createStream({ onFrame: (f) => frames.push(f), onStatus: (ok, why) => statuses.push([ok, why]), EventSourceImpl: FakeEventSource });
    const es = FakeEventSource.last;
    assert.equal(es.url, '/agentos/tasks/stream?token=tk%20s3'); // 无头通道
    es.onopen();
    assert.deepEqual(statuses[0], [true, undefined]);
    es.onmessage({ data: JSON.stringify({ seq: 1, full: true, rows: [], reds: [], totals: {} }) });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].seq, 1);
    es.onmessage({ data: '{not-json' }); // 坏帧静默丢弃
    assert.equal(frames.length, 1);
    es.onerror();
    assert.deepEqual(statuses[1], [false, 'reconnecting']); // 原生重连，不关闭
    assert.equal(es.closed, false);
    stream.close();
    assert.equal(es.closed, true); // 面板关闭 → 关流（零开销）
    assert.equal(closed.length, 1);
  } finally {
    internals.config.token = '';
    globalThis.fetch = savedFetch;
  }
});
