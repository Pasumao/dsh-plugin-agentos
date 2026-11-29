/**
 * task-actions.test.mjs — 面板动作派发链单测（v0.21.1 补：此链此前零专属单测）。
 *
 * 重点覆盖 v0.21.1 P1-3 修复面：upstream-set 热改 key 源字段（apiKey/apiKeyEnv）
 * → 必调 g.rebuildUpstreamKeys(alias)（调度通道此前按启动期池快照取 key，热改
 * 不生效且旧 provider key 会发往新 baseUrl）；仅 baseUrl 等非 key 字段 → 不重建
 * （重建重置 key 冷却态，只在 key 源变更时触发）。顺带锁定 alias 安全闸 /
 * unknown-upstream / 非 primary 拒绝 / 白名单桥回执形状。
 *
 * 运行：npm run build 后 `node --test tests/shell/task-actions.test.mjs`。零真实进程。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskActions } from '../../dist/shell/task-actions.js';

function makeDeps(over = {}) {
  const lines = [];
  const rebuilt = [];
  const baseGateway = { mode: 'primary', adminApply: () => ({ applied: [], rejected: {} }) };
  if (typeof over.rebuildUpstreamKeys === 'function') {
    baseGateway.rebuildUpstreamKeys = (alias) => { rebuilt.push(alias); return over.rebuildUpstreamKeys(alias); };
  }
  // over.gateway 在场时整体替换（含 null = 网关缺席形态；展开 null 是无操作，不能走 spread）
  const gateway = over.gateway !== undefined ? over.gateway : baseGateway;
  const deps = {
    applyModuleSwitch: () => ({ ok: true }),
    getGateway: () => gateway,
    upstreams: {
      main: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'DS_KEY' },
      ...over.upstreams,
    },
    upstreamOverridePatch: over.upstreamOverridePatch ?? {},
    overrideFile: null, // null → 落盘抛错被捕获 → hot-applied only（stderr 行可断言）
    mixImport: async () => ({ ok: true }),
    mixFace: {},
    mixUpstreams: new Map(),
    mixScheduler: { setLimit: () => {} },
    mixOverride: undefined,
    agentsGet: () => undefined,
    stderr: (line) => lines.push(line),
    ...over.deps,
  };
  return { deps, lines, rebuilt };
}

const act = (deps, action, key, value) => deps.execute({ action, key, value });

test('P1-3: upstream-set 热改 apiKeyEnv → rebuildUpstreamKeys(alias) 恰调一次 + stderr 记录 key 数', async () => {
  const { deps, lines, rebuilt } = makeDeps({
    rebuildUpstreamKeys: () => ({ ok: true, keys: 2 }),
  });
  const r = await act(createTaskActions(deps), 'upstream-set', 'main', { apiKeyEnv: 'OTHER_ENV' });
  assert.equal(r.ok, true);
  assert.deepEqual(rebuilt, ['main'], 'key 源字段变更 → 恰重建一次');
  assert.ok(lines.some((l) => l.includes('key pool rebuilt (2 key(s) resolved)')), `stderr 行在案：${lines.join(' | ')}`);
  assert.equal(deps.upstreams.main.apiKeyEnv, 'OTHER_ENV', '热改值已落活对象（数据面现读）');
});

test('P1-3: 仅 baseUrl 等非 key 字段 → 不触发重建（防 key 冷却态无谓重置）', async () => {
  const { deps, rebuilt } = makeDeps({ rebuildUpstreamKeys: () => ({ ok: true, keys: 1 }) });
  const r = await act(createTaskActions(deps), 'upstream-set', 'main', { baseUrl: 'http://127.0.0.1:2' });
  assert.equal(r.ok, true);
  assert.deepEqual(rebuilt, [], '非 key 字段变更不重建');
});

test('P1-3: 网关缺席 rebuild 面（旧版形态）→ 静默跳过不炸（行为与旧版一致）', async () => {
  const { deps, lines } = makeDeps({}); // gateway 无 rebuildUpstreamKeys
  const r = await act(createTaskActions(deps), 'upstream-set', 'main', { apiKeyEnv: 'OTHER_ENV' });
  assert.equal(r.ok, true);
  assert.ok(!lines.some((l) => l.includes('key pool rebuilt')), '无 rebuild 面时无重建行');
});

test('P1-3: rebuild 回 keys=0（env 未解析到）→ 动作仍 ok（env 属进程环境可后补，§14.2 请求期响亮失败）', async () => {
  const { deps, lines } = makeDeps({ rebuildUpstreamKeys: () => ({ ok: true, keys: 0 }) });
  const r = await act(createTaskActions(deps), 'upstream-set', 'main', { apiKey: 'inline-k' });
  assert.equal(r.ok, true);
  assert.ok(lines.some((l) => l.includes('0 key(s) resolved')), `stderr 记 0 key：${lines.join(' | ')}`);
});

test('upstream-set 防御面：unsafe alias / unknown upstream / 非 primary / 非对象 patch', async () => {
  const okRebuild = () => ({ ok: true, keys: 1 });
  {
    const { deps } = makeDeps({ rebuildUpstreamKeys: okRebuild });
    const r = await act(createTaskActions(deps), 'upstream-set', '__proto__', { baseUrl: 'http://x' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'invalid-upstream-alias');
  }
  {
    const { deps } = makeDeps({ rebuildUpstreamKeys: okRebuild });
    const r = await act(createTaskActions(deps), 'upstream-set', 'ghost', { baseUrl: 'http://x' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unknown-upstream');
  }
  {
    const { deps } = makeDeps({ rebuildUpstreamKeys: okRebuild, gateway: { mode: 'client' } });
    const r = await act(createTaskActions(deps), 'upstream-set', 'main', { baseUrl: 'http://x' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /gateway-not-primary/);
  }
  {
    const { deps } = makeDeps({ rebuildUpstreamKeys: okRebuild });
    const r = await act(createTaskActions(deps), 'upstream-set', 'main', 'not-an-object');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'patch must be an object');
  }
  {
    const { deps } = makeDeps({ rebuildUpstreamKeys: okRebuild });
    const r = await act(createTaskActions(deps), 'upstream-set', 'main', { unknownField: 1 });
    assert.equal(r.ok, false);
    assert.match(r.reason, /unknown field/);
  }
});

test('admin-set 白名单桥：白名单外键拒绝、网关缺席拒绝、在册键回执 ok', async () => {
  {
    const { deps } = makeDeps({});
    const r = await act(createTaskActions(deps), 'admin-set', 'budget.dayLimitTokens', 5);
    assert.equal(r.ok, false, '已砍 budget 键不在白名单（v0.21.0 残留引用回归锁定）');
    assert.equal(r.reason, 'key-not-whitelisted');
  }
  {
    const { deps } = makeDeps({ gateway: null });
    const r = await act(createTaskActions(deps), 'admin-set', 'rpm', 100);
    assert.equal(r.ok, false);
    assert.match(r.reason, /gateway-absent-or-legacy/);
  }
  {
    const { deps } = makeDeps({});
    const r = await act(createTaskActions(deps), 'admin-set', 'gateway.enabled', false);
    assert.equal(r.ok, true);
  }
});

test('kill-subagent：sess: 前缀剥壳 + agent 不在场响亮失败', async () => {
  {
    let cancelled = null;
    let cancelCause = null;
    const { deps } = makeDeps({ deps: { agentsGet: (id) => { cancelled = id; return { cancel: (cause) => { cancelCause = cause; } }; } } });
    const r = await act(createTaskActions(deps), 'kill-subagent', 'sess:abc-123');
    assert.equal(r.ok, true);
    assert.equal(cancelled, 'abc-123', 'sess: 前缀剥壳后取消子会话');
    assert.deepEqual(cancelCause, { kind: 'user' }, 'cause 必须是封闭联合对象（dsh 0.2.2-rc.5 字符串 cause 落 assertNever）');
  }
  {
    const { deps } = makeDeps({});
    const r = await act(createTaskActions(deps), 'kill-subagent', 'sess:gone');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'agent-not-live');
  }
});
