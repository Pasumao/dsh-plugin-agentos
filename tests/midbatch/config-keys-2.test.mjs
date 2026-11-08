/**
 * config-keys-2.test.mjs — v0.11.1 配置口接线批专测（低⑰⑱⑲）
 *
 * 测试 ↔ 设计条款对照（登记簿低项；键面注记见 设计说明.md「v0.11.1 在途新增键面」）：
 *   1  ⑰ usageInjection：normalizeConfig 缺省 'off'（零变化主断言）/'auto' 收/
 *      非法值响亮忽略回 'off'（不拒启）
 *   2  ⑰ 消费：'auto' 时流式请求补 stream_options.include_usage（injectUsage
 *      三守卫端到端）；缺省 'off' 上游收到的 body 逐位不变
 *   3  ⑱ identity.mode：normalizeConfig 缺省 'auto'（零变化主断言）/合法单档收/
 *      非法值响亮忽略回 'auto'
 *   4  ⑱ 消费：identityOf 第四参（纯函数）——auto 择优序不变（缺省零变化）/
 *      强制单档生效/该档缺席退化 rt:*
 *   5  ⑲ X-AgentOS-Role：带头 → REQUEST 审计行 role 旁注落行；无头 → 审计行
 *      无 role 键（零变化主断言，行形状逐位不变）
 *
 * 端口纪律：网关 port=0（随机）；假上游 listen(0)；审计读 scheduler.ndjson。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile, rm } from 'node:fs/promises';

const { normalizeConfig, startGateway } = await import('../../dist/gateway/core.js');
const { identityOf } = await import('../../dist/kernel/scheduler.js');
const { injectUsage } = await import('../../dist/kernel/proxy.js');

process.env['DS_KEY'] = 'test-key';

const UP = { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'DS_KEY' };
const UPs = (extra) => ({ main: { ...UP, ...extra } });

/** 收请求 body 的假上游（记录最近一次收到的原始 body 字符串）。 */
async function startCapturingMock() {
  const state = { lastBody: null, lastHeaders: null };
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      state.lastBody = Buffer.concat(chunks).toString('utf8');
      state.lastHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return { srv, state, url: `http://127.0.0.1:${port}`, close: async () => srv.close() };
}

const readNdjson = async (file) =>
  (await readFile(file, 'utf8')).split('\n')
    .map((l) => { try { return JSON.parse(l) } catch { return null } })
    .filter((x) => x !== null);

/** 审计冲刷时序容错：目录非空（尾部行后写）时小退避重试。 */
const rmTmp = async (dir) => {
  for (let i = 0; i < 5; i++) {
    try { await rm(dir, { recursive: true, force: true }); return } catch { await new Promise((r) => setTimeout(r, 100)) }
  }
};

// ---------- 1: ⑰ usageInjection normalize ----------

test('⑰ 缺省：usageInjection = off（零变化主断言）', () => {
  assert.equal(normalizeConfig({}).usageInjection, 'off');
  assert.equal(normalizeConfig({ usageInjection: undefined }).usageInjection, 'off');
  assert.equal(normalizeConfig({ usageInjection: null }).usageInjection, 'off');
});

test('⑰ 合法值：auto/off 原样收', () => {
  assert.equal(normalizeConfig({ usageInjection: 'auto' }).usageInjection, 'auto');
  assert.equal(normalizeConfig({ usageInjection: 'off' }).usageInjection, 'off');
});

test('⑰ 非法值响亮忽略回 off（不拒启）', () => {
  for (const bad of ['on', true, 1, 'AUTO', []]) {
    const cfg = normalizeConfig({ usageInjection: bad });
    assert.equal(cfg.usageInjection, 'off', `usageInjection=${JSON.stringify(bad)} 应忽略回 off`);
  }
});

// ---------- 2: ⑰ 消费（injectUsage 守卫 + 网关端到端） ----------

test('⑰ 消费前置：injectUsage 三守卫（对象体/stream===true/stream_options 缺失）', () => {
  assert.deepEqual(injectUsage({ stream: true }), { stream: true, stream_options: { include_usage: true } });
  assert.equal(injectUsage({ stream: false }), null, '非流式不注入');
  assert.equal(injectUsage({ stream: true, stream_options: { include_usage: false } }), null, '已有 stream_options 尊重不覆盖');
  assert.equal(injectUsage('{"stream":true}'), null, '字符串不注入');
  assert.equal(injectUsage(null), null);
});

test('⑰ e2e：usageInjection=auto → 流式请求上游收到 stream_options.include_usage', async () => {
  const mock = await startCapturingMock();
  const cfg = normalizeConfig({
    port: 0,
    usageInjection: 'auto',
    upstreams: UPs({ baseUrl: mock.url }),
  });
  assert.equal(cfg.usageInjection, 'auto');
  const gw = await startGateway(cfg);
  try {
    const r = await fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200);
    const upstreamBody = JSON.parse(mock.state.lastBody);
    assert.deepEqual(upstreamBody.stream_options, { include_usage: true }, 'auto 注入生效');
    assert.deepEqual(upstreamBody.messages, [{ role: 'user', content: 'hi' }], 'messages 永不动');
  } finally {
    await gw.close();
    await mock.close();
  }
});

test('⑰ e2e 零变化：缺省 off → 上游收到的 body 逐位不变（已有 stream_options 也不覆盖）', async () => {
  const mock = await startCapturingMock();
  const gw = await startGateway(normalizeConfig({ port: 0, upstreams: UPs({ baseUrl: mock.url }) }));
  try {
    const raw = JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    const r = await fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
    });
    assert.equal(r.status, 200);
    assert.equal(mock.state.lastBody, raw, 'off = body 逐位透传（零变化主断言）');
    // auto + 已有 stream_options → 同样不覆盖（守卫 3 端到端）
  } finally {
    await gw.close();
    await mock.close();
  }
});

test('⑰ e2e：auto + 已有 stream_options → 不覆盖；非流式 → 不注入', async () => {
  const mock = await startCapturingMock();
  const gw = await startGateway(normalizeConfig({ port: 0, usageInjection: 'auto', upstreams: UPs({ baseUrl: mock.url }) }));
  try {
    const raw = JSON.stringify({ model: 'm', stream: true, stream_options: { include_usage: false }, messages: [] });
    await fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
    });
    assert.deepEqual(JSON.parse(mock.state.lastBody).stream_options, { include_usage: false }, '守卫 3：尊重已有值');
    const raw2 = JSON.stringify({ model: 'm', messages: [] });
    await fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: raw2,
    });
    assert.equal(JSON.parse(mock.state.lastBody).stream_options, undefined, '守卫 2：非流式不注入');
  } finally {
    await gw.close();
    await mock.close();
  }
});

// ---------- 3/4: ⑱ identity.mode normalize + 消费 ----------

test('⑱ 缺省：identity.mode = auto（零变化主断言）', () => {
  assert.deepEqual(normalizeConfig({}).identity, { mode: 'auto' });
  assert.deepEqual(normalizeConfig({ identity: {} }).identity, { mode: 'auto' });
  assert.deepEqual(normalizeConfig({ identity: null }).identity, { mode: 'auto' });
});

test('⑱ 合法值：explicit/header/prefix 原样收', () => {
  for (const m of ['explicit', 'header', 'prefix']) {
    assert.deepEqual(normalizeConfig({ identity: { mode: m } }).identity, { mode: m });
  }
});

test('⑱ 非法值响亮忽略回 auto（不拒启）', () => {
  for (const bad of ['hdr', 'route', true, 3, ['header']]) {
    assert.deepEqual(
      normalizeConfig({ identity: { mode: bad } }).identity, { mode: 'auto' },
      `identity.mode=${JSON.stringify(bad)} 应忽略回 auto`,
    );
  }
});

test('⑱ 消费（纯函数）：auto 择优序逐位不变（缺省零变化）', () => {
  const h = { 'x-agentos-identity': 'E', 'x-deepseek-harness-session-id': 'S' };
  const remote = { address: '10.0.0.9' };
  assert.equal(identityOf(h, remote, 'PFX'), identityOf(h, remote, 'PFX', 'auto'), '显式第四参 auto = 缺省');
  assert.match(identityOf(h, remote, 'PFX'), /^ext:/, '1 explicit 最优');
  assert.match(identityOf({ 'x-deepseek-harness-session-id': 'S' }, remote, 'PFX'), /^hdr:/, '2 header 次之');
  assert.match(identityOf({}, remote, 'PFX'), /^pfx:/, '3 prefix 再次');
  assert.match(identityOf({}, remote, ''), /^rt:10\.0\.0\.9$/, '4 空 prefix 退化 route');
});

test('⑱ 消费（纯函数）：强制单档生效；该档缺席退化 rt:*', () => {
  const full = { 'x-agentos-identity': 'E', 'x-deepseek-harness-session-id': 'S' };
  const remote = { address: '10.0.0.9' };
  assert.match(identityOf(full, remote, 'P', 'explicit'), /^ext:/);
  assert.match(identityOf({}, remote, 'P', 'explicit'), /^rt:/, 'explicit 缺席退化 rt');
  assert.match(identityOf({}, remote, 'P', 'header'), /^rt:/, 'header 缺席退化 rt');
  assert.match(identityOf({ 'x-deepseek-harness-session-id': 'S' }, remote, 'P', 'header'), /^hdr:/);
  assert.match(identityOf({}, remote, '', 'prefix'), /^rt:/, 'prefix 空退化 rt');
  const withPfx = identityOf({}, remote, 'PFX', 'prefix');
  assert.match(withPfx, /^pfx:/, 'prefix 有值即取（即便 explicit 头在场）');
  assert.equal(
    identityOf({ 'x-agentos-identity': 'E' }, remote, 'PFX', 'prefix'),
    identityOf({}, remote, 'PFX', 'prefix'),
    '强制 prefix 档忽略 explicit 头',
  );
});

test('⑱ e2e：identity.mode=header + 无会话头 → 身份退化 rt 档（审计行 identityMode=rt）', async () => {
  const mock = await startCapturingMock();
  const TMP = mkdtempSync(join(tmpdir(), 'agentos-low18-'));
  const gw = await startGateway(normalizeConfig({
    port: 0,
    identity: { mode: 'header' },
    upstreams: UPs({ baseUrl: mock.url }),
    logDir: TMP,
  }));
  try {
    const r = await fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200);
    await new Promise((res) => setTimeout(res, 150));
    const rows = await readNdjson(join(TMP, 'scheduler.ndjson'));
    const okLine = rows.find((x) => x.event === 'REQUEST' && x.outcome === 'ok');
    assert.ok(okLine, 'ok 审计行存在');
    assert.match(String(okLine.identity), /^rt:/, '强制 header 档但无头 → rt:*');
  } finally {
    await gw.close();
    await mock.close();
    await rmTmp(TMP);
  }
});

// ---------- 5: ⑲ X-AgentOS-Role 透传记录 ----------

test('⑲ e2e：带头 → REQUEST 审计行 role 旁注落行；无头 → 无 role 键（零变化主断言）', async () => {
  const mock = await startCapturingMock();
  const TMP = mkdtempSync(join(tmpdir(), 'agentos-low19-'));
  const gw = await startGateway(normalizeConfig({
    port: 0,
    upstreams: UPs({ baseUrl: mock.url }),
    logDir: TMP,
  }));
  try {
    const post = (headers) => fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    });
    (await post({ 'x-agentos-role': 'high' }));
    (await post({}));
    await new Promise((res) => setTimeout(res, 150));
    const okLines = (await readNdjson(join(TMP, 'scheduler.ndjson')))
      .filter((x) => x.event === 'REQUEST' && x.outcome === 'ok');
    assert.equal(okLines.length, 2, '两条 ok 审计行');
    const withRole = okLines.find((x) => x.role === 'high');
    assert.ok(withRole, '带头请求审计行落 role=high（priority 旁注）');
    assert.equal(typeof withRole.priority, 'string', 'role 与 priority 同行（旁注口径）');
    const noRole = okLines.find((x) => x.role === undefined);
    assert.ok(noRole, '无头请求审计行无 role 键——行形状与批前逐位一致（零变化）');
  } finally {
    await gw.close();
    await mock.close();
    await rmTmp(TMP);
  }
});
