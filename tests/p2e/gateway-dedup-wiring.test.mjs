/**
 * gateway-dedup-wiring.test.mjs — v0.6.0 架构接线 e2e：去重窗口 + usage 事件贯通
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §29.4-14 / telemetry-notes §1.3/§2.2/§5.1）：
 *   1  同指纹非流式并发双请求 → 上游恰 1 次，双客户端拿到同响应   §29.4-14（只合并在途）
 *   2  /scheduler/stats 顶层 dedupHits=1 + usage 段累计          §5.1（接线组装）
 *   3  usage 审计行 USAGE 落盘（audit.followEvents 构造期直连）   §2.3/§6.2
 *   4  identities 段到达口径记账（usage 事件 → per-identity）    §3（B3 完整消费）
 *   5  流式请求不经去重（stream=true 恒 leader）                 §29.4-14（首版仅非流式）
 *
 * 端口纪律：网关 port=0（随机）；假上游 listen(0)。只跑本文件，
 * 严禁 selfcheck/smoke/shellcheck（并行撞端口）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { waitForAuditRows } from '../helpers/audit-wait.mjs';

const { normalizeConfig, startGateway } = await import('../../dist/gateway/core.js');

process.env['DS_KEY'] = 'test-key';

/** 假上游：计数 POST /v1/chat/completions，回非流式 JSON（DeepSeek 扁平 usage 形态）。 */
async function startMock() {
  let hits = 0;
  const bodies = [];
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits++;
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 949, completion_tokens: 16, total_tokens: 950, prompt_cache_hit_tokens: 768, prompt_cache_miss_tokens: 181 },
      }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return { srv, url: `http://127.0.0.1:${port}`, count: () => hits, bodies };
}

const TMP = mkdtempSync(join(tmpdir(), 'agentos-dedup-'));

test('dedup 接线：同指纹非流式并发合并 + usage/identities/审计贯通', async () => {
  const mock = await startMock();
  const cfg = normalizeConfig({
    port: 0,
    upstreams: { main: { baseUrl: mock.url, apiKeyEnv: 'DS_KEY' } },
    gateway: { mode: 'enforce', concurrency: 4, admissionTimeoutMs: 5000, deadlineMs: 30000 },
    dedup: { enabled: true, windowMs: 2000 },
    logDir: TMP,
  });
  const gw = await startGateway(cfg);
  try {
    assert.equal(gw.mode, 'primary');
    assert.ok(gw.telemetry !== undefined, 'primary 态暴露 telemetry.events');

    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: false });
    const fire = () => fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }).then(async (r) => ({ status: r.status, text: await r.text() }));

    // ---- 1: 并发同指纹双请求 → 上游 1 次、双客户端同响应（§29.4-14）----
    const [a, b] = await Promise.all([fire(), fire()]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.text, b.text, 'follower 回放 leader 响应');
    await new Promise((r) => setTimeout(r, 120)); // 放大窗口：确认没有第三发上游
    assert.equal(mock.count(), 1, `上游恰被打 1 次（实际 ${mock.count()}）`);

    // ---- 2: stats 顶层 dedupHits/usage/identities（§5.1 接线组装）----
    const stats = await (await fetch(`http://127.0.0.1:${gw.port}/scheduler/stats`)).json();
    assert.equal(stats.dedupHits, 1);
    assert.ok(stats.usage, '顶层 usage 段');
    const upTotals = stats.usage.upstreams['main'];
    assert.ok(upTotals, 'per-upstream usage 累计');
    assert.equal(upTotals.requests, 1, 'usage 请求恰 1 条（leader）');
    assert.equal(upTotals.inputTokens, 181, 'DeepSeek 扁平 input=miss（949=768+181）');
    assert.equal(upTotals.outputTokens, 16);
    assert.equal(upTotals.usageAbsent, 0);
    assert.ok(stats.usage.recent.length === 1, 'recent 环 1 条');
    assert.equal(stats.usage.recent[0].vendor, 'deepseek-flat');
    assert.ok(stats.identities, '顶层 identities 段');
    assert.ok(stats.identities.tracked >= 1, 'B3 台账记账');
    const top = stats.identities.top.find((x) => x.requests >= 1);
    assert.ok(top, 'top 视图含身份行');
    assert.equal(top.tokens.input, 181, 'per-identity tokens 累计');

    // ---- 3: USAGE 审计行落盘（构造期 followEvents 直连）----
    // v0.20.1 TEST-1：flush 是 microtask+异步 I/O，立即读会 miss（30-50ms 滞后）
    // → 轮询等待 USAGE 行出现。
    const usageLines = await waitForAuditRows(
      async () => (await readFile(join(TMP, 'scheduler.ndjson'), 'utf8')).split('\n').filter((l) => l.includes('"USAGE"')),
      (lines) => lines.length >= 1,
    );
    assert.ok(usageLines.length >= 1, 'USAGE 审计行存在');
    const usageRow = JSON.parse(usageLines[0]);
    assert.equal(usageRow.upstream, 'main');
    assert.equal(usageRow.input, 181);
    assert.ok(usageRow.t, '字段名 t 与审计行对齐（对账可 join）');
  } finally {
    await gw.close();
    mock.srv.close();
  }
});

test('dedup 接线：流式请求不经去重（恒 leader），指纹互不串扰', async () => {
  const mock = await startMock();
  const cfg = normalizeConfig({
    port: 0,
    upstreams: { main: { baseUrl: mock.url, apiKeyEnv: 'DS_KEY' } },
    gateway: { mode: 'enforce', concurrency: 4, admissionTimeoutMs: 5000, deadlineMs: 30000 },
    dedup: { enabled: true, windowMs: 2000 },
  });
  const gw = await startGateway(cfg);
  try {
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true });
    const fire = () => fetch(`http://127.0.0.1:${gw.port}/main/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }).then(async (r) => ({ status: r.status, text: await r.text() }));
    const [a, b] = await Promise.all([fire(), fire()]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(mock.count(), 2, '流式不合并：上游 2 次');
    const stats = await (await fetch(`http://127.0.0.1:${gw.port}/scheduler/stats`)).json();
    assert.equal(stats.dedupHits, 0, '流式不计合并');
  } finally {
    await gw.close();
    mock.srv.close();
  }
});
