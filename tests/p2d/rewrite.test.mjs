/**
 * tests/p2d/rewrite.test.mjs — upstream rewrite 路径改写端到端（GLM 上游适配，0.4.1）。
 *
 * 验证：客户端走网关 /v1/chat/completions ⇒ 上游实收 /api/paas/v4/chat/completions
 * （§5.1 路径寻址 + upstream.rewrite 前缀改写）；无 rewrite 的 upstream 不改写；
 * 直通端点同样改写；调度语义（排队放行）在 rewrite 下不受影响。
 * 端口全部随机分配（net.Listen 0），无并行冲突。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js';

// §14.2 key 纪律：env 缺失时 upstream 拒绝启用（503）——测试自备 key。
process.env.DS_KEY ??= 'test-key'

/** 起一个「记录收到的 path 并回 chat 形响应」的上游假服务。 */
async function startFakeUpstream() {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c });
    req.on('end', () => {
      seen.push({ path: req.url, method: req.method, auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { server, port, seen };
}

async function startGatewayOn(cfg) {
  const gw = await startGateway(normalizeConfig({ logDir: undefined, ...cfg }));
  return gw;
}

test('rewrite: /v1/chat/completions 改写为上游版本前缀路径（调度端点）', async () => {
  const up = await startFakeUpstream();
  const gw = await startGatewayOn({
    port: 0,
    upstreams: { glm: { baseUrl: `http://127.0.0.1:${up.port}`, apiKeyEnv: 'DS_KEY', rewrite: { from: '/v1', to: '/api/paas/v4' } } },
    gateway: { mode: 'enforce', concurrency: 4, admissionTimeoutMs: 5000, deadlineMs: 15000, drainMs: 1000 },
    retry: { gate1MaxAttempts: 1, maxTotalAttempts: 2, absorb429Max: 0 },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/glm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.choices?.[0]?.message?.content, 'ok');
    assert.equal(up.seen.length, 1);
    assert.equal(up.seen[0].path, '/api/paas/v4/chat/completions');
    assert.equal(up.seen[0].method, 'POST');
    assert.match(up.seen[0].auth ?? '', /^Bearer /);
  } finally {
    await gw.close();
    up.server.close();
  }
});

test('rewrite: 无 rewrite 的 upstream 保持 rest 原样透传', async () => {
  const up = await startFakeUpstream();
  const gw = await startGatewayOn({
    port: 0,
    upstreams: { plain: { baseUrl: `http://127.0.0.1:${up.port}`, apiKeyEnv: 'DS_KEY' } },
    gateway: { mode: 'enforce', concurrency: 4, admissionTimeoutMs: 5000, deadlineMs: 15000, drainMs: 1000 },
    retry: { gate1MaxAttempts: 1, maxTotalAttempts: 2, absorb429Max: 0 },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/plain/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(up.seen[0].path, '/v1/chat/completions');
  } finally {
    await gw.close();
    up.server.close();
  }
});

test('rewrite: 直通端点同样改写（GET /v1/models → /api/paas/v4/models）', async () => {
  const up = await startFakeUpstream();
  const gw = await startGatewayOn({
    port: 0,
    upstreams: { glm: { baseUrl: `http://127.0.0.1:${up.port}`, apiKeyEnv: 'DS_KEY', rewrite: { from: '/v1', to: '/api/paas/v4' } } },
    gateway: { mode: 'enforce', concurrency: 4, admissionTimeoutMs: 5000, deadlineMs: 15000, drainMs: 1000 },
    retry: { gate1MaxAttempts: 1, maxTotalAttempts: 2, absorb429Max: 0 },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/glm/v1/models`);
    assert.equal(res.status, 200);
    assert.equal(up.seen[0].path, '/api/paas/v4/models');
  } finally {
    await gw.close();
    up.server.close();
  }
});

test('rewrite: 前缀不匹配的 rest 不改写（仅整段前缀命中才替换）', async () => {
  const up = await startFakeUpstream();
  const gw = await startGatewayOn({
    port: 0,
    upstreams: { glm: { baseUrl: `http://127.0.0.1:${up.port}`, apiKeyEnv: 'DS_KEY', rewrite: { from: '/v1', to: '/api/paas/v4' } } },
    gateway: { mode: 'enforce', concurrency: 4, admissionTimeoutMs: 5000, deadlineMs: 15000, drainMs: 1000 },
    retry: { gate1MaxAttempts: 1, maxTotalAttempts: 2, absorb429Max: 0 },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/glm/v11/other`);
    assert.equal(res.status, 200);
    assert.equal(up.seen[0].path, '/v11/other');
  } finally {
    await gw.close();
    up.server.close();
  }
});
