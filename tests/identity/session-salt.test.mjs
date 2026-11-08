/**
 * tests/identity/session-salt.test.mjs — 身份塌缩修复（2026-10-30）网关侧验收。
 *
 * 背景：单 key 多会话/多子代理共享系统提示 ⇒ messages 前 512 字节全同 ⇒
 * identityOf prefix 档塌缩为同一 pfx:<hash>，per-identity DRR 公平失效。
 * 修复：x-agentos-session（兼容 x-deepseek-harness-session-id）在场且身份档
 * 落 prefix 时，身份键升级 pfx:<hash>:sess:<sid>（与 pool.ts 盐子键同形态）。
 *
 * 用例：①带头→盐键；②无头→原键（逐位一致）；③两个不同头→两个身份；
 * ④强制 prefix 档 + 兼容头→盐键；⑤auto + 仅兼容头→hdr: 档（identityOf 既有行为）。
 * 断言面：审计 REQUEST ok 行的 identity 字段（网关唯一落键口）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'
import { waitForAuditRows } from '../helpers/audit-wait.mjs'

process.env.DS_KEY ??= 'test-key'

// 与全部用例共用同一 messages（同前缀 ⇒ 同 pfx 基键），凸显盐的作用。
const MESSAGES = [{ role: 'system', content: 'A'.repeat(600) }, { role: 'user', content: 'q' }]
/** P3 sess 哈希测试侧镜像（sha256(sid) 前 16 hex——身份盐子键不再携带 sid 原文）。 */
const sessHash = (sid) => createHash('sha256').update(sid, 'utf8').digest('hex').slice(0, 16);

const PFX_BASE = (() => {
  const json = JSON.stringify(MESSAGES)
  // 网关口径：JSON.stringify(messages).slice(0, 512)（字符切片，gateway.ts parseBodyMessages）
  return 'pfx:' + createHash('sha256').update(json.slice(0, 512), 'utf8').digest('hex').slice(0, 16)
})()

async function startEnv(identityMode) {
  const upstream = await (() => new Promise((r) => {
    const server = createServer((req, res) => {
      req.on('data', () => {})
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } }))
      })
    })
    server.listen(0, '127.0.0.1', () => r(server))
  }))()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-idsalt-'))
  const cfg = {
    port: 0, adminToken: 'idsalt-admin', logDir, rpm: null,
    upstreams: { u1: { baseUrl: `http://127.0.0.1:${upstream.address().port}`, apiKeyEnv: 'DS_KEY' } },
    gateway: { mode: 'enforce', concurrency: 2, admissionTimeoutMs: 5000, deadlineMs: 10000, drainMs: 500 },
  }
  if (identityMode !== undefined) cfg.identity = { mode: identityMode }
  const gw = await startGateway(normalizeConfig(cfg))
  const base = `http://127.0.0.1:${gw.port}`
  const call = (headers) => fetch(`${base}/u1/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ messages: MESSAGES }),
  })
  const readOkIdentities = async () => {
    const raw = await readFile(join(logDir, 'scheduler.ndjson'), 'utf8')
    return raw.split('\n').filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l))
      .filter((l) => l.event === 'REQUEST' && l.outcome === 'ok')
      .map((l) => l.identity)
  }
  // v0.20.1 TEST-1：审计落盘恒晚于响应 30–50ms（AuditLog flush 是 microtask +
  // 异步 I/O）——立即读是 20% flake 的根因（exp0-audit-race N=40 miss=40）。
  // 轮询等待到期望数量的 ok-REQUEST 行再断言（3s 上限，超时返回现状由断言报错）。
  const identities = async (expectCount = 1) =>
    waitForAuditRows(readOkIdentities, (ids) => ids.length >= expectCount)
  const stop = async () => {
    await gw.close()
    upstream.closeIdleConnections?.()
    await new Promise((r) => upstream.close(() => r()))
    upstream.closeAllConnections?.()
    // Windows：日志句柄释放有延迟，rm ENOTEMPTY 重试几次（清理失败不判用例失败）
    for (let i = 0; i < 5; i++) {
      try { await rm(logDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); break } catch { await new Promise((r) => setTimeout(r, 100)) }
    }
  }
  return { base, call, identities, stop }
}

test('session-salt ① x-agentos-session 在场 → 身份键升级 pfx:<hash>:sess:<sha16>（P3：不携带 sid 原文）', async () => {
  const env = await startEnv()
  try {
    const res = await env.call({ 'x-agentos-session': 'session-aaa' })
    assert.equal(res.status, 200)
    const ids = await env.identities(1)
    assert.deepEqual(ids, [`${PFX_BASE}:sess:${sessHash('session-aaa')}`])
    assert.ok(!ids[0].includes('session-aaa'), '身份键不含会话头原文（审计/台账外泄面收口）')
  } finally { await env.stop() }
})

test('session-salt ② 无会话头 → 身份键与现状逐位一致（pfx:<hash>，无盐）', async () => {
  const env = await startEnv()
  try {
    const res = await env.call({})
    assert.equal(res.status, 200)
    assert.deepEqual(await env.identities(1), [PFX_BASE])
  } finally { await env.stop() }
})

test('session-salt ③ 两个不同会话头 → 两个独立身份（DRR 按会话轮询的前提）', async () => {
  const env = await startEnv()
  try {
    const r1 = await env.call({ 'x-agentos-session': 'session-aaa' })
    const r2 = await env.call({ 'x-agentos-session': 'session-bbb' })
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.deepEqual(await env.identities(2), [
      `${PFX_BASE}:sess:${sessHash('session-aaa')}`,
      `${PFX_BASE}:sess:${sessHash('session-bbb')}`,
    ])
  } finally { await env.stop() }
})

test('session-salt ④ 兼容头 x-deepseek-harness-session-id + 强制 prefix 档 → 盐键', async () => {
  const env = await startEnv('prefix')
  try {
    const res = await env.call({ 'x-deepseek-harness-session-id': 'session-ccc' })
    assert.equal(res.status, 200)
    assert.deepEqual(await env.identities(1), [`${PFX_BASE}:sess:${sessHash('session-ccc')}`])
  } finally { await env.stop() }
})

test('session-salt ⑤ auto 档 + 仅兼容头 → 既有 hdr: 档行为不变（identityOf 直接消费）', async () => {
  const env = await startEnv()
  try {
    const res = await env.call({ 'x-deepseek-harness-session-id': 'session-ddd' })
    assert.equal(res.status, 200)
    const ids = await env.identities(1)
    assert.equal(ids.length, 1)
    assert.match(ids[0], /^hdr:[0-9a-f]{16}$/) // 每会话独立，不加盐（零变化）
  } finally { await env.stop() }
})
