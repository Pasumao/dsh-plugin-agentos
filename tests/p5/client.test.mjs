/**
 * client.test.mjs — 免构建客户端面板 lib/client.js 单测（全局 shim，零浏览器）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §10.2 / wire 契约 src/taskmgr/types.ts /
 * 工作区插件免构建 client.js 惯例 / KB §3.2 slots）：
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
 *  16  P3-9    createStream rebuild 清退避定时器：token 自举落在退避窗内 → 换带
 *              token 新连接且到期不漏第二条 EventSource（双连接防线）；重建后
 *              退避通道照常自续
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

test('README factory 返回 exports：apply 函数 + inject 四服务 + __internals', () => {
  assert.equal(typeof mod.apply, 'function');
  // P4-B：uiWorkspace 入 inject 面（任务与记忆面板「打开完整会话」跳转——dsh-notify 同先例）
  assert.deepEqual(mod.inject, ['slots', 'sidebarRightTabs', 'sidebarRight', 'uiWorkspace']);
  assert.ok(internals);
  assert.equal(typeof internals.mergeFrame, 'function');
  assert.equal(typeof internals.rowActions, 'function');
  assert.equal(typeof internals.postAction, 'function');
  assert.equal(typeof internals.fetchSys, 'function');
  assert.equal(typeof internals.createStream, 'function');
  assert.equal(typeof internals.TaskManagerPanel, 'function');
  assert.equal(typeof internals.AgentosChip, 'function');
  assert.equal(typeof internals.tabDefinition, 'object');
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

test('§10.2 keyed slot：正文按 tab 类型定义 id 分发（v0.12.0 挂点修正）', () => {
  const { ctx, state } = fakeCtx();
  mod.apply(ctx);
  assert.equal(state.effects.length, 1); // 仅正文挂点（tab 类型/chip 需各自服务）
  state.effects[0].fn(); // effect 执行 → 触发 slots.inject
  assert.equal(state.injects.length, 1);
  assert.equal(state.injects[0].slotKey, 'sidebar.right.pane.tab');
  state.injects[0].factory(); // owner 生命周期内 → register
  assert.equal(state.registers.length, 1);
  const { descriptor, component } = state.registers[0];
  // 契约（sidebar-right.md）：正文按「tab 类型定义的 id」keyed——旧版自造 key
  // 'agentos-taskmgr' 无 tab 分发即永不渲染（E15 真机复盘根因），在此锁死正确形状。
  assert.equal(descriptor.name, 'sidebar.right.pane.tab');
  assert.equal(descriptor.key, 'dsh-plugin-agentos');
  assert.equal(descriptor.priority, undefined); // keyed slot 无 priority 概念
  assert.equal(typeof component, 'function');
  assert.equal(internals.constants.TAB_DEF_ID, 'dsh-plugin-agentos');
  assert.equal(internals.constants.SLOT_KEY, 'sidebar.right.pane.tab');
});

test('v0.12.0 tab 类型定义：id/kind/title/guide 入场框（sidebarRightTabs 在场才挂）', () => {
  const tabCalls = [];
  const { ctx, state } = fakeCtx();
  ctx.sidebarRightTabs = { register: (def) => tabCalls.push(def) };
  mod.apply(ctx);
  assert.equal(state.effects.length, 2); // tab 类型（先注册）+ 正文
  state.effects[0].fn(); // tab 类型定义注册
  assert.equal(tabCalls.length, 1);
  const def = tabCalls[0];
  assert.equal(def.id, 'dsh-plugin-agentos');
  assert.equal(def.kind, 'agentos');
  assert.equal(typeof def.title, 'function');
  // guide 是数组（dsh 0.2.1-rc.3 实测契约：register 取 `guide ?? []` 逐项查
  // entry.id——传单对象 TypeError 炸客户端 entry → web boot 门禁拒绝启动，10-25 事故）
  assert.ok(Array.isArray(def.guide) && def.guide.length === 1 &&
    typeof def.guide[0].order === 'number' && typeof def.guide[0].id === 'string',
    'guide 入场框是数组且每项带 id/order（0.2.1-rc.3 契约）');
  assert.equal(typeof internals.tabDefinition.guide[0].title, 'function');
  state.effects[1].fn(); // 正文挂点照常
  assert.equal(state.injects.length, 1);
  // 缺 sidebarRightTabs：不挂定义、不炸
  const plain = fakeCtx();
  assert.doesNotThrow(() => mod.apply(plain.ctx));
  assert.equal(plain.state.effects.length, 1);
  plain.state.effects[0].fn();
  assert.equal(plain.state.injects.length, 1);
});

test('v0.12.0 composer chip：conversation.input.left 挂载 + 点击 openTab(kind)', () => {
  const opened = [];
  const { ctx, state } = fakeCtx();
  ctx.sidebarRight = { openTab: (kind) => opened.push(kind) };
  mod.apply(ctx);
  assert.equal(state.effects.length, 2); // 正文 + chip（tab 类型未挂：无 sidebarRightTabs）
  for (const e of state.effects) e.fn(); // 触发两个挂点
  const injects = state.injects;
  assert.equal(injects.length, 2);
  assert.deepEqual(injects.map((i) => i.slotKey).sort(), ['conversation.input.left', 'sidebar.right.pane.tab']);
  const chipInject = injects.find((i) => i.slotKey === 'conversation.input.left');
  chipInject.factory();
  const chipReg = state.registers.find((r) => r.descriptor.name === 'conversation.input.left');
  assert.ok(chipReg, 'chip 经两步挂载注册');
  assert.equal(chipReg.descriptor.id, 'agentos-toggle');
  // 渲染 chip 组件 → 点击 → openTab('agentos')（渲染需 React 假件）
  internals.config.token = '';
  const el = chipReg.component();
  assert.ok(el && el.$$fake, 'chip 返回 React 元素');
  el.props.onClick();
  assert.deepEqual(opened, ['agentos']);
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

test('§10.2 mergeFrame 全量帧：wire 三字段整体替换；**非 wire 字段保留**（2026-10-26 空白面板事故）', () => {
  const prev = {
    rows: [row('sess:old', 'session')], reds: [{ key: 'sess:old', reason: 'backpressure', t: 1, until: 2 }], totals: { inFlight: 9 },
    // 组件本地字段（事故根因：applyFull 曾返回裸三字段新对象，全量帧一到
    // tab 变 undefined → 落进设置分支 → settings.rateWindow TypeError → 面板空白）
    tab: 'overview', settings: { rateWindow: 10, chartWindow: 120, animations: true, coreColumns: 0 },
    connected: true, rates: { 'sess:a': 5 }, tick: 3,
  };
  const frame = { seq: 2, ts: 2, full: true, rows: [row('sess:a', 'session')], reds: [], totals: { inFlight: 1, queued: 0, slotUsed: 0, slotCap: 4 } };
  const next = internals.mergeFrame(prev, frame);
  assert.deepEqual(next.rows.map((r) => r.key), ['sess:a']); // 旧行被换掉
  assert.deepEqual(next.reds, []);
  assert.equal(next.totals.slotCap, 4);
  // 本地字段原样保留（回归锁死）
  assert.equal(next.tab, 'overview');
  assert.equal(next.settings.rateWindow, 10);
  assert.equal(next.connected, true);
  assert.deepEqual(next.rates, { 'sess:a': 5 });
  assert.equal(next.tick, 3);
  // 原 prev 不被改写（纯函数）
  assert.equal(prev.rows[0].key, 'sess:old');
  assert.equal(prev.tab, 'overview');
});

test('§10.2 mergeFrame 差量帧：upsert 就位替换/新增追加/remove 删除；空数组不炸；本地字段保留', () => {
  const a = row('sess:a', 'session', { name: 'alpha' });
  const b = row('sess:b', 'session');
  const prev = { rows: [a, b], reds: [], totals: { inFlight: 0 }, tab: 'sessions', settings: { rateWindow: 5 } };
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
  assert.equal(next.tab, 'sessions'); // 差量帧同样保留本地字段
  assert.equal(next.settings.rateWindow, 5);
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
  // P3-22：key 本身含 '|' ——复合键首管切分此前取错前缀，撤灯静默落空
  const pipePrev = {
    rows: [row('pfx:a|b', 'session')],
    reds: [{ key: 'pfx:a|b', reason: 'backpressure', t: 1, until: 600_001 }],
    totals: {},
  };
  const pipeClear = { seq: 6, ts: 6, full: false, upsert: [], remove: [], reds: [], redsClear: ['pfx:a|b'], totals: {} };
  const afterPipe = internals.mergeFrame(pipePrev, pipeClear);
  assert.deepEqual(afterPipe.reds, [], '含管 key 结构匹配撤灯（不按首管切分）');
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

// ================= 可视化批：会话态细分 / 过滤 / 排序 / 卡片信息 =================

test('可视化批 sessionState：wire 状态+流量+红灯 → 人读五态（优先级定序）', () => {
  const { sessionState } = internals;
  // 运行中：agent running / 在途>0
  assert.equal(sessionState(row('sess:a', 'session', { status: 'running' })), 'running');
  assert.equal(sessionState(row('sess:b', 'session', { status: 'idle', inFlight: 2 })), 'running');
  // 就绪：排队>0 且在途=0（等 slot）
  assert.equal(sessionState(row('sess:c', 'session', { status: 'idle', queued: 3 })), 'ready');
  // 挂起：live agent 空闲（开着没出活）
  assert.equal(sessionState(row('sess:d', 'session', { status: 'idle' })), 'suspended');
  // 已结束：ghost（历史归档）
  assert.equal(sessionState(row('sess:e', 'session', { status: 'ghost' })), 'ghost');
  // 阻塞：红灯在场最高优先——即使运行中也按阻塞示警
  const blocked = row('sess:f', 'session', { status: 'running', inFlight: 1 });
  blocked.redDetail = { key: 'sess:f', reason: 'backpressure', t: 1, until: 2 };
  assert.equal(sessionState(blocked), 'blocked');
  // 防御：非对象行归已结束（不炸渲染）
  assert.equal(sessionState(null), 'ghost');
  assert.equal(sessionState(undefined), 'ghost');
});

test('v0.13.0 filterRows：ghost 一律挡掉（归档会话不进任何视图），单态过滤照常', () => {
  const { filterRows } = internals;
  const rows = [
    row('sess:r', 'session', { name: 'run', status: 'running' }),
    row('sess:s', 'session', { name: 'susp', status: 'idle' }),
    row('sess:g', 'session', { name: 'gone', status: 'ghost' }),
    row('sess:q', 'session', { name: 'queued', status: 'idle', queued: 1 }),
    row('pfx:p', 'prefix'),
  ];
  // 默认（filter=null）：活跃四态；ghost **无条件**隐藏（v0.13.0 用户拍板：
  // 去掉「已结束」开关——归档会话不再出现在任何视图）；prefix 由 splitRows 负责
  assert.deepEqual(filterRows(rows, null).map((r) => r.name), ['run', 'susp', 'queued']);
  // 单态过滤：只看就绪
  assert.deepEqual(filterRows(rows, 'ready').map((r) => r.name), ['queued']);
  // ghost 不是可选态：filter='ghost' 恒空（chips 也不再提供该键）
  assert.deepEqual(filterRows(rows, 'ghost'), []);
  // 容错：null/undefined 行集
  assert.deepEqual(filterRows(null, null), []);
});

test('v0.17.0 设置纯函数：精简键面（32 控件→折叠组）+ 缺省/归一化/读写/clamp/未知键丢弃', () => {
  const { defaultSettings, normalizeSettings, loadSettings, saveSettings, constants } = internals;
  // v0.17.0 精简缺省面：UI 可调只剩 rateWindow/zoom/accent + 两个折叠组键；
  // 其余字段保留为内部常量（运行时消费）；kpi/showQueues 键面废弃。
  assert.deepEqual(defaultSettings(), {
    tab: 'overview',
    rateWindow: 60, zoom: 100, accent: '',
    advOpen: false, lookOpen: false,
    chartWindow: 120, sampleMs: 1000, pollSec: 10,
    animations: true, coreColumns: 0, decimals: 1,
    chartHeight: 110, chartUtil: true, chartTok: true, chartGrid: true,
    coreFill: 'rate', identOpen: false,
  });
  assert.equal(constants.SETTINGS_KEY, 'dsh-plugin-agentos.settings.v2');
  // 非法值逐键回缺省（未知键 junk 丢弃；kpi/showQueues 已废弃——传入即弃）
  assert.deepEqual(
    normalizeSettings({ tab: 'bogus', animations: 'yes', accent: 'red', junk: 1, kpi: { rate: false }, showQueues: false }),
    defaultSettings());
  // 自由数字 clamp（内部常量字段照常收敛，保证旧存量写回不越界）
  assert.equal(normalizeSettings({ rateWindow: 7 }).rateWindow, 7);
  assert.equal(normalizeSettings({ rateWindow: 45 }).rateWindow, 45);
  assert.equal(normalizeSettings({ chartWindow: 600 }).chartWindow, 600);
  assert.equal(normalizeSettings({ rateWindow: 0 }).rateWindow, 1);        // 下界 clamp
  assert.equal(normalizeSettings({ rateWindow: 99999 }).rateWindow, 600);  // 上界 clamp
  assert.equal(normalizeSettings({ sampleMs: 100 }).sampleMs, 250);
  assert.equal(normalizeSettings({ zoom: 200 }).zoom, 150);
  assert.equal(normalizeSettings({ decimals: 5 }).decimals, 2);
  assert.equal(normalizeSettings({ coreColumns: 99 }).coreColumns, 16);
  assert.deepEqual(normalizeSettings({ accent: '#4cc07c' }).accent, '#4cc07c');
  assert.deepEqual(normalizeSettings({ accent: '#4cc' }).accent, '');
  // v0.17.0 折叠组键：布尔归一
  assert.equal(normalizeSettings({ advOpen: true }).advOpen, true);
  assert.equal(normalizeSettings({ lookOpen: 'yes' }).lookOpen, false);
  // 合法值保留（partial 合并）
  assert.equal(normalizeSettings({ rateWindow: 30, animations: false }).animations, false);
  // 读写走注入 storage（内存 Map 形状的 getItem/setItem）
  const store = new Map();
  const fake = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) };
  assert.equal(saveSettings({ rateWindow: 5, tab: 'sessions' }, fake), true);
  const loaded = loadSettings(fake);
  assert.equal(loaded.tab, 'sessions');
  assert.equal(loaded.rateWindow, 5);
  assert.equal(loaded.chartWindow, 120);
  assert.equal(loaded.sampleMs, 1000);
  // 损坏 JSON → 缺省；无 storage → 缺省不炸
  store.set(constants.SETTINGS_KEY, '{bad json');
  assert.deepEqual(loadSettings(fake), defaultSettings());
  assert.deepEqual(loadSettings(null), defaultSettings());
  assert.equal(saveSettings({ rateWindow: 5 }, null), false);
  // v0.17.0：v0.14.2 的 10→60 键内迁移随换钥退役——显式 10 就存 10、读 10
  //（loadSettings 注释承诺「不再被迁移」从此为真）
  store.set(constants.SETTINGS_KEY, JSON.stringify({ rateWindow: 10 }));
  assert.equal(loadSettings(fake).rateWindow, 10);
});

test('v0.14.2 速率引擎：分母时间加权（观察时刻锚定）——停采的 key 速率随时间衰减', () => {
  const { createRateEngine } = internals;
  const eng = createRateEngine(10);
  let r = eng.observe([{ key: 'sess:a', cum: 0 }], 0);
  assert.equal(r.total, 0);
  r = eng.observe([{ key: 'sess:a', cum: 1000 }], 10_000);
  assert.equal(Math.round(r.perKey['sess:a']), 100);
  // key 停采但未超回收窗（5×10s）：速率按观察时刻摊平（旧两样本差分会冻结在 100）
  r = eng.observe([], 20_000);
  assert.equal(Math.round(r.perKey['sess:a']), 50); // 1000 tok ÷ 20s
  r = eng.observe([], 40_000);
  assert.equal(Math.round(r.perKey['sess:a']), 25); // 1000 tok ÷ 40s
});

test('v0.13.0 速率引擎：滑动窗口差分、累计回退防负贡献、未见回收', () => {
  const { createRateEngine } = internals;
  const eng = createRateEngine(10);
  // t=0..10s：sess:a 累计 0→1000（窗口均速 100 tok/s）
  let r = eng.observe([{ key: 'sess:a', cum: 0 }], 0);
  assert.equal(r.total, 0); // 单点不成差分
  r = eng.observe([{ key: 'sess:a', cum: 1000 }], 10_000);
  assert.equal(Math.round(r.total), 100);
  assert.equal(Math.round(r.perKey['sess:a']), 100);
  // 停流：平峰样本逐秒入环 → 基线滑过停流时刻后速率归零（窗口内无新 token）
  for (let t = 11; t <= 40; t++) {
    r = eng.observe([{ key: 'sess:a', cum: 1000 }], t * 1000);
  }
  assert.equal(r.total, 0);
  // 累计回退（网关重启）：重立基线，不产生负差分
  r = eng.observe([{ key: 'sess:a', cum: 5 }], 41_000);
  assert.equal(r.total, 0);
  // 新窗口重新累计：10s 内 1000 tok → 100/s
  r = eng.observe([{ key: 'sess:a', cum: 1005 }], 51_000);
  assert.equal(Math.round(r.perKey['sess:a']), 100);
  // 多 key 合计
  r = eng.observe([
    { key: 'sess:a', cum: 2005 },
    { key: 'sess:b', cum: 500 },
  ], 61_000);
  // a：51→61s 窗口 1000 tok → 100/s；b：单点基线 → 0
  assert.equal(Math.round(r.total), 100);
  // 非法样本防御：负/NaN/缺 key 不炸
  r = eng.observe([{ key: 'sess:c', cum: -5 }, { key: 'sess:d', cum: NaN }, { cum: 3 }], 62_000);
  assert.equal(r.total >= 0, true);
  // 未见 5×窗口回收：a/b 最后见 t=61s、c/d 见 t=62s，t=115s 时全超 50s → 回收
  r = eng.observe([], 115_000);
  assert.deepEqual(Object.keys(r.perKey), []);
});

test('v0.13.0 历史环：cap 逐出 + series(win) 近窗切片', () => {
  const { createHistory } = internals;
  const hist = createHistory(300);
  for (let s = 0; s < 400; s += 10) hist.push({ t: s * 1000, util: s, tok: s });
  // cap=300s：t<90s 的点被逐出（严格小于——t=90s 这一点保留）
  const all = hist.series(300);
  assert.equal(all.length, 31);
  assert.equal(all[0].t, 90_000);
  // 近窗切片：近 60s → t>=330s
  const win = hist.series(60);
  assert.equal(win[0].t, 330_000);
  assert.equal(win[win.length - 1].t, 390_000);
  hist.clear();
  assert.deepEqual(hist.series(300), []);
});

test('v0.13.0 核心规划：busy=slotUsed 口径、每行最多铺 inFlight 核、态权重序', () => {
  const { planCores } = internals;
  const mk = (key, inFlight, status = 'running', name = key) =>
    row(key, 'session', { inFlight, status, name });
  // 4 核 busy=3：运行中（inFlight=2）铺 2 核 + 就绪? 就绪 inFlight=0 不占核 → 挂起行 inFlight=1 铺 1
  const rows = [
    mk('sess:run', 2, 'running', 'run'),
    mk('susp', 1, 'idle', 'susp'),
  ];
  const cores = planCores(rows, 4, 3);
  assert.equal(cores.length, 4);
  assert.equal(cores[0].holder.name, 'run');
  assert.equal(cores[1].holder.name, 'run');
  assert.equal(cores[2].holder.name, 'susp');
  assert.equal(cores[3].holder, null);
  // busy 钳到核心数：8 忙 4 核 → 全占
  const cores2 = planCores([mk('sess:x', 8)], 4, 8);
  assert.equal(cores2.every((c) => c.holder !== null), true);
  // busy=0：全闲
  assert.equal(planCores(rows, 4, 0).every((c) => c.holder === null), true);
  // prefix/route 行不占核
  assert.equal(planCores([row('pfx:p', 'prefix', { inFlight: 2 })], 2, 2).every((c) => c.holder === null), true);
  // 容错：cores=0
  assert.deepEqual(planCores(rows, 0, 2), []);
});

test('v0.13.0 fmtRate/totalsView/coreFillPct：速率人读、旧 wire 防御、填充归一', () => {
  const { fmtRate, totalsView, coreFillPct } = internals;
  assert.equal(fmtRate(0), '0.0');
  assert.equal(fmtRate(87.4), '87.4');
  assert.equal(fmtRate(876), '876');
  assert.equal(fmtRate(1234), '1234');
  assert.equal(fmtRate(null), '—');
  // 旧 wire（无 queues/upstreams）→ 缺省
  const old = totalsView({ inFlight: 1, queued: 2, slotUsed: 1, slotCap: 4 });
  assert.deepEqual(old.queues, { high: 0, normal: 0, batch: 0 });
  assert.deepEqual(old.upstreams, []);
  assert.deepEqual(totalsView(null).slotCap, 0);
  // 填充：无 holder=0；有速率按峰值归一（下限 8%）；无速率满格忙
  assert.equal(coreFillPct(null, 5, 10), 0);
  assert.equal(coreFillPct({}, 5, 10), 50);
  assert.equal(coreFillPct({}, 0.4, 10), 8);
  assert.equal(coreFillPct({}, 0, 0), 100);
});

test('可视化批 sortRows：态权重 阻塞>运行中>就绪>挂起>已结束，同态按 name/key 稳定', () => {
  const { sortRows } = internals;
  const blocked = row('sess:b1', 'session', { name: 'b-run', status: 'running' });
  blocked.redDetail = { key: 'sess:b1', reason: 'backpressure', t: 1, until: 2 };
  const rows = [
    row('sess:g', 'session', { name: 'gone', status: 'ghost' }),
    row('sess:s', 'session', { name: 'susp', status: 'idle' }),
    blocked,
    row('sess:r', 'session', { name: 'run', status: 'running' }),
    row('sess:q', 'session', { name: 'queued', status: 'idle', queued: 1 }),
    row('sess:r2', 'session', { name: 'aaa', status: 'running' }), // 同态按 name 在 run 前
  ];
  assert.deepEqual(sortRows(rows).map((r) => r.name),
    ['b-run', 'aaa', 'run', 'queued', 'susp', 'gone']);
  assert.deepEqual(sortRows(null), []);
});

test('可视化批 splitRows/countStates：会话档与身份档分列；计数供 chips 角标', () => {
  const { splitRows, countStates } = internals;
  const rows = [
    row('sess:a', 'session', { status: 'running' }),
    row('sess:b', 'session', { status: 'idle', queued: 2 }),
    row('sess:c', 'session', { status: 'ghost' }),
    row('route:up1', 'route'),
    row('pfx:c1', 'prefix'),
  ];
  const split = splitRows(rows);
  assert.deepEqual(split.sessions.map((r) => r.key), ['sess:a', 'sess:b', 'sess:c']);
  assert.deepEqual(split.identities.map((r) => r.key), ['route:up1', 'pfx:c1']);
  assert.deepEqual(countStates(split.sessions), { running: 1, ready: 1, ghost: 1 });
  assert.deepEqual(countStates([]), {});
});

test('可视化批 displayTitle/basename/shortId/fmtTokens：人读信息纯函数', () => {
  const { displayTitle, basename, shortId, fmtTokens } = internals;
  // 标题：折叠标题优先 → name 回退 → 未命名兜底
  assert.equal(displayTitle({ title: '修登录 bug', name: '#abc' }), '修登录 bug');
  assert.equal(displayTitle({ title: null, name: '#abc12345' }), '#abc12345');
  assert.equal(displayTitle({}), '未命名会话');
  // 工作区 basename：Windows \ 与 POSIX / 通吃
  assert.equal(basename('C:\\workspace\\plugins'), 'plugins');
  assert.equal(basename('/home/u/proj'), 'proj');
  assert.equal(basename('C:\\workspace\\dsh\\'), 'dsh');
  assert.equal(basename(''), null);
  assert.equal(basename(undefined), null);
  assert.equal(basename('plain'), 'plain');
  // 短 id：#前8位
  assert.equal(shortId('a1b2c3d4e5f6'), '#a1b2c3d4');
  assert.equal(shortId(''), null);
  assert.equal(shortId(undefined), null);
  // token 人读
  assert.equal(fmtTokens(950), '950');
  assert.equal(fmtTokens(1234), '1.2k');
  assert.equal(fmtTokens(3_400_000), '3.4M');
  assert.equal(fmtTokens(null), '—');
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
    assert.deepEqual(statuses[1], [false, 'reconnecting']);
    // P3-24：出错即关流 + 自管指数退避重连（原生固定 ~3s → 401 死循环打点）
    assert.equal(es.closed, true, 'onerror 关掉原生重连通道');
    stream.close();
    assert.equal(closed.length, 1); // close 幂等（重连定时器被清，不再开新连接）
  } finally {
    internals.config.token = '';
    globalThis.fetch = savedFetch;
  }
});

test('P3-9 createStream rebuild 清退避定时器：token 自举落在退避窗内不漏第二条 EventSource', async (t) => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => ({});
  const opened = [];
  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; opened.push(this); }
    close() { this.closed = true; }
  }
  internals.config.token = '';
  let stream;
  try {
    // node:test mock timers：enable 'setTimeout' 即连带 mock clearTimeout（无独立
    // 'clearTimeout' api 位——多写会 ERR_INVALID_ARG_VALUE）。
    t.mock.timers.enable({ apis: ['setTimeout'] });
    stream = internals.createStream({ EventSourceImpl: FakeEventSource });
    assert.equal(opened.length, 1);
    assert.ok(!opened[0].url.includes('token='), '无 token 首连不带 ?token=');
    // 连接失败 → 自管退避：reopenTimer 挂起（1s）
    opened[0].onerror();
    // token 自举落在退避窗内（fetchSys 采纳路径：adoptToken + notifyTokenAdopted）
    internals.config.token = '';
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ subsystems: { taskmgr: { token: 'fed-token' } } }) });
    await internals.fetchSys();
    assert.equal(internals.config.token, 'fed-token');
    assert.equal(opened.length, 2, 'rebuild 立即换带 token 的新连接');
    assert.ok(opened[1].url.includes('token=fed-token'));
    // 退避窗到期：rebuild 已清定时器 → 不再补开（修复前此处漏出第三条 = 双连接泄漏）
    t.mock.timers.tick(30_000);
    assert.equal(opened.length, 2, '退避定时器已被 rebuild 清除——无双连接');
    // 重建后的连接再失败：退避通道照常自续——退避只在 onopen 归位（首错已把
    // backoffMs 翻到 2000，rebuild 换连不归位），重开在 2000ms 定时上。
    opened[1].onerror();
    t.mock.timers.tick(2_000);
    assert.equal(opened.length, 3, '重建后退避重连照常');
    assert.ok(opened[2].url.includes('token=fed-token'), '重连复用已自举的 token');
    stream.close();
  } finally {
    t.mock.timers.reset();
    internals.config.token = '';
    globalThis.fetch = savedFetch;
  }
});

test('AG-15 loadStoredToken/saveStoredToken：往返、清除、坏 storage 静默；adoptToken 配置注入优先', () => {
  const store = new Map();
  const fake = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  internals.saveStoredToken('tok-manual', fake);
  assert.equal(internals.loadStoredToken(fake), 'tok-manual');
  internals.saveStoredToken('', fake);
  assert.equal(internals.loadStoredToken(fake), '', '空串 = 移除存档');
  assert.equal(internals.saveStoredToken('x', null), false, '无 storage 静默 false');
  assert.equal(internals.loadStoredToken(null), '', '无 storage 静默空');
  // 采纳优先级：已有配置注入（config.token 非空）时不覆盖
  internals.config.token = 'tok-injected';
  assert.equal(internals.adoptToken('tok-manual'), false);
  internals.config.token = '';
  assert.equal(internals.adoptToken('tok-manual'), true);
  assert.equal(internals.config.token, 'tok-manual');
  internals.config.token = '';
});

// ================= v0.16.0 Bug A/B：生成口径速率 + 队列卡区间峰值 =================

test('v0.16.0 pickRate/effectiveRates：生成口径（output 差分）优先，合计口径回退', () => {
  const { pickRate, effectiveRates } = internals;
  const rates = { 'pfx:a': 1657, 'pfx:b': 100 };   // input+output 合计口径（旧）
  const ratesOut = { 'pfx:a': 167 };                // 生成口径（新）
  assert.equal(pickRate('pfx:a', ratesOut, rates), 167, '有生成拆分 → 用生成口径');
  assert.equal(pickRate('pfx:b', ratesOut, rates), 100, '无拆分 → 回退合计口径');
  assert.equal(pickRate('pfx:c', ratesOut, rates), 0, '都无 → 0');
  assert.equal(pickRate('pfx:a', undefined, rates), 1657, '无 ratesOut 表 → 合计口径');
  const eff = effectiveRates(ratesOut, rates);
  assert.equal(eff['pfx:a'], 167);
  assert.equal(eff['pfx:b'], 100);
  // 只在 ratesOut 有的 key 也在生效表里
  const eff2 = effectiveRates({ 'pfx:z': 5 }, null);
  assert.equal(eff2['pfx:z'], 5);
  assert.deepEqual(effectiveRates(null, null), {});
});

test('v0.16.0 totalsView：区间峰值/池级拆分/EMA 估计防御收敛（旧 wire 缺席 → 0/null）', () => {
  const { totalsView } = internals;
  const t = totalsView({
    inFlight: 1, queued: 2, slotUsed: 3, slotCap: 4,
    queues: { high: 1, normal: 1, batch: 0 },
    queuesPeak: 9, pressurePeak: 12,
    outputTokensTotal: 30513, inputTokensTotal: 272732,
    estOutputTokPerSecPerSlot: 33.4, estOutputTokSampledAt: 1730000000000,
  });
  assert.equal(t.queuesPeak, 9);
  assert.equal(t.pressurePeak, 12);
  assert.equal(t.outputTokensTotal, 30513);
  assert.equal(t.inputTokensTotal, 272732);
  assert.equal(t.estOutputTokPerSecPerSlot, 33.4);
  assert.equal(t.estOutputTokSampledAt, 1730000000000);
  const legacy = totalsView({ inFlight: 1 });
  assert.equal(legacy.queuesPeak, 0);
  assert.equal(legacy.pressurePeak, 0);
  assert.equal(legacy.outputTokensTotal, null);
  assert.equal(legacy.inputTokensTotal, null);
  assert.equal(legacy.estOutputTokPerSecPerSlot, null);
  assert.equal(legacy.estOutputTokSampledAt, null);
  // 非法值（负峰值/负累计/非正估计）收敛
  const bad = totalsView({ queuesPeak: -1, outputTokensTotal: -5, estOutputTokPerSecPerSlot: 0 });
  assert.equal(bad.queuesPeak, 0);
  assert.equal(bad.outputTokensTotal, null);
  assert.equal(bad.estOutputTokPerSecPerSlot, null);
});

test('v0.16.0 renderQueues：卡头「在途 X ＋ 等待 Y（峰值 Z）」+ 峰值行 + onReset 复位', () => {
  // 共享 fake react 丢弃 children（createElementCalls 只记 tag）——检树需保留
  // children 的第二个实例：factory 是纯函数，直接再调一次得独立 internals。
  const rich = shims.loaderCalls[0].factory((spec) => {
    if (spec !== 'react') throw new Error('unexpected require: ' + spec);
    return { createElement: (...args) => ({ tag: args[0], props: args[1], children: args.slice(2) }) };
  });
  const { renderQueues } = rich.__internals;
  let resetCalls = 0;
  const el = renderQueues({ high: 2, normal: 1, batch: 0 }, {
    inFlight: 5, waitPeak: 9, pressurePeak: 12,
    onReset: () => { resetCalls++; },
  });
  // 树形：div > [cardhead(title+sub), qrow×3, peakRow]
  const head = el.children[0];
  assert.equal(head.children[0].children[0], '调度队列');
  assert.equal(head.children[1].children[0], '在途 5 ＋ 等待 3（峰值 12）', '卡头合计 = 在途+等待+峰值');
  assert.equal(typeof head.props.onClick, 'function', '卡头可点击');
  head.props.onClick();
  assert.equal(resetCalls, 1, '点击触发复位回调');
  assert.equal(head.props.style.cursor, 'pointer');
  const rows = el.children[1];
  assert.deepEqual(rows.map((r) => r.children[0].children[0]), ['高优', '普通', '批量']);
  const peakRow = el.children[2];
  assert.equal(peakRow.children[0].children[0], '峰值');
  assert.match(peakRow.children[1].children[0], /等待 9 · 含在途 12/);
  assert.equal(peakRow.children[2].children[0], '9', '右列显示等待峰值');
  // 无 extra（旧调用形状）不炸：峰值为 0，onClick undefined
  const bare = renderQueues({ high: 0, normal: 0, batch: 0 });
  assert.equal(bare.children[0].children[1].children[0], '在途 0 ＋ 等待 0（峰值 0）');
  assert.equal(bare.children[0].props.onClick, undefined);
});

test('v0.16.0 速率引擎三实例口径：行级生成差分与池级差分同引擎语义（output 口径 headline 数据源）', () => {
  const { createRateEngine } = internals;
  // 池级引擎：__pool_out__/__pool_in__ 两 key 差分 = 生成/摄入窗口均值（兜底副线）
  const pool = createRateEngine(10);
  let r = pool.observe([
    { key: '__pool_out__', cum: 0 },
    { key: '__pool_in__', cum: 0 },
  ], 0);
  assert.equal(r.total, 0);
  r = pool.observe([
    { key: '__pool_out__', cum: 30513 },
    { key: '__pool_in__', cum: 272732 },
  ], 30_000);
  // 30s 窗口：生成 ≈1017 tok/s、摄入 ≈9091 tok/s（分开两 key，互不混入）
  assert.ok(Math.abs(r.perKey['__pool_out__'] - 30513 / 30) < 1e-9);
  assert.ok(Math.abs(r.perKey['__pool_in__'] - 272732 / 30) < 1e-9);
  assert.ok(Math.abs(r.total - (30513 + 272732) / 30) < 1e-9, 'total = 两 key 合计（headline 兜底只取 __pool_out__）');
  // 空闲归零：平峰样本滑过停流时刻 → 窗口均值归零（不挂残值）
  for (let t = 31; t <= 45; t++) {
    r = pool.observe([
      { key: '__pool_out__', cum: 30513 },
      { key: '__pool_in__', cum: 272732 },
    ], t * 1000);
  }
  assert.equal(r.perKey['__pool_out__'] || 0, 0, '生成副线空闲归零');
  assert.equal(r.perKey['__pool_in__'] || 0, 0, '摄入副线空闲归零');
});

test('P4-B：EM_TERMINAL 与宿主终态表同源锁定 + chainOf 祖先链行为（校对批 N-3 导出面）', async () => {
  const { emTerminal, chainOf } = mod.__internals;
  assert.equal(typeof emTerminal, 'object');
  assert.equal(typeof chainOf, 'function');
  // 终态表同步锁：EM_TERMINAL 键集 === 宿主 TERMINAL_STATUSES（加态时两侧漂移即爆）
  const { TERMINAL_STATUSES } = await import('../../dist/execmem/types.js');
  assert.deepEqual(Object.keys(emTerminal).sort(), [...TERMINAL_STATUSES].sort());
  // chainOf：嵌套链 unshift 序 / 单级 / 缺父截断 / 防环有界
  const execs = [
    { executionId: 'a', parentExecutionId: null },
    { executionId: 'b', parentExecutionId: 'a' },
    { executionId: 'c', parentExecutionId: 'b' },
  ];
  assert.deepEqual(chainOf(execs, 'c').map((v) => v.executionId), ['a', 'b', 'c']);
  assert.deepEqual(chainOf(execs, 'a').map((v) => v.executionId), ['a']);
  assert.deepEqual(chainOf(execs, 'missing').map((v) => v.executionId), []);
  const cyclic = [
    { executionId: 'x', parentExecutionId: 'y' },
    { executionId: 'y', parentExecutionId: 'x' },
  ];
  assert.ok(chainOf(cyclic, 'x').length <= 8, '防环有界（≤8 级）');
});
