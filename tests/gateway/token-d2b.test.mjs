/**
 * token-d2b.test.mjs — v0.20.1 D2b/C-1 修复回归：admin token 落盘时机 + 回灌。
 *
 * 背景（2026-11-01 核验 D2b）：gateway-token.txt 落盘先于 §5.9 单例探活——每个
 * client-mode boot 都生成自己的新 token 并覆写共享 logDir 的文件，主实例真实
 * token 不可信。修复：token 值早生成（内存），stderr 自曝与落盘移到 listen 确认
 * primary 之后；两条 client 路径（探活命中 / EADDRINUSE 二次探活）都在落盘前返回。
 * 同批 C-1：StartedGateway.adminToken 暴露生效 token（壳层回灌 taskmgr 三路由）。
 *
 * 用例：
 *   1  primary：gateway-token.txt 落盘且内容 === StartedGateway.adminToken
 *   2  client-mode（探活命中）：共享 logDir 的 token 文件不被覆写；client 侧无 adminToken
 *   3  配置态 adminToken：不落盘、不 stderr 自曝；StartedGateway.adminToken 回传配置值
 *   4  env AGENTOS_ADMIN_TOKEN：不落盘；回传 env 值
 *
 * 端口纪律：22910（primary）、22911-22912（场景 3/4）。测试完关服，零残留监听。
 * 运行：npm run build 后 `node --test tests/gateway/`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'

function mkCfg(port, logDir, extra = {}) {
  return normalizeConfig({
    port,
    logDir,
    rpm: null,
    upstreams: { u1: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'DS_KEY' } },
    gateway: { mode: 'enforce', concurrency: 1, admissionTimeoutMs: 5000, watchdogMs: 10000, drainMs: 500 },
    ...extra,
  })
}

test('D2b ①: primary 落盘 token 文件，内容 === StartedGateway.adminToken', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-d2b-'))
  const envSaved = process.env.AGENTOS_ADMIN_TOKEN
  delete process.env.AGENTOS_ADMIN_TOKEN
  let gw = null
  try {
    gw = await startGateway(mkCfg(22910, logDir))
    assert.equal(gw.mode, 'primary')
    const file = await readFile(join(logDir, 'gateway-token.txt'), 'utf8')
    assert.equal(file.trim(), gw.adminToken, '落盘值 = 回灌值（C-1 seam 与文件一致）')
    assert.ok(gw.adminToken.length >= 16, '自动生成 token 为 UUID 形态')
  } finally {
    if (gw !== null) await gw.close()
    if (envSaved === undefined) delete process.env.AGENTOS_ADMIN_TOKEN
    else process.env.AGENTOS_ADMIN_TOKEN = envSaved
    await rm(logDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
  }
})

test('D2b ②: client-mode boot 不覆写共享 logDir 的 token 文件；client 侧无 adminToken', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-d2b-'))
  const envSaved = process.env.AGENTOS_ADMIN_TOKEN
  delete process.env.AGENTOS_ADMIN_TOKEN
  let primary = null
  try {
    primary = await startGateway(mkCfg(22910, logDir))
    const before = await readFile(join(logDir, 'gateway-token.txt'), 'utf8')
    // 同端口同 logDir 再 startGateway → §5.9 探活命中 → client mode
    const client = await startGateway(mkCfg(22910, logDir))
    assert.equal(client.mode, 'client')
    assert.equal(client.adminToken, undefined, 'client 模式不生成不回灌 token')
    const after = await readFile(join(logDir, 'gateway-token.txt'), 'utf8')
    assert.equal(after, before, 'gateway-token.txt 未被 client boot 覆写（D2b 核心断言）')
  } finally {
    if (primary !== null) await primary.close()
    if (envSaved === undefined) delete process.env.AGENTOS_ADMIN_TOKEN
    else process.env.AGENTOS_ADMIN_TOKEN = envSaved
    await rm(logDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
  }
})

test('D2b ③: 配置态 adminToken 不落盘；StartedGateway.adminToken 回传配置值', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-d2b-'))
  const envSaved = process.env.AGENTOS_ADMIN_TOKEN
  delete process.env.AGENTOS_ADMIN_TOKEN
  let gw = null
  try {
    gw = await startGateway(mkCfg(22911, logDir, { adminToken: 'my-explicit-token' }))
    assert.equal(gw.adminToken, 'my-explicit-token')
    await assert.rejects(readFile(join(logDir, 'gateway-token.txt'), 'utf8'), (e) => e.code === 'ENOENT', '配置态不落盘')
  } finally {
    if (gw !== null) await gw.close()
    if (envSaved === undefined) delete process.env.AGENTOS_ADMIN_TOKEN
    else process.env.AGENTOS_ADMIN_TOKEN = envSaved
    await rm(logDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
  }
})

test('D2b ④: env AGENTOS_ADMIN_TOKEN 生效且不落盘', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-d2b-'))
  const envSaved = process.env.AGENTOS_ADMIN_TOKEN
  process.env.AGENTOS_ADMIN_TOKEN = 'env-token-value'
  let gw = null
  try {
    gw = await startGateway(mkCfg(22912, logDir))
    assert.equal(gw.adminToken, 'env-token-value')
    await assert.rejects(readFile(join(logDir, 'gateway-token.txt'), 'utf8'), (e) => e.code === 'ENOENT', 'env 态不落盘')
  } finally {
    if (gw !== null) await gw.close()
    if (envSaved === undefined) delete process.env.AGENTOS_ADMIN_TOKEN
    else process.env.AGENTOS_ADMIN_TOKEN = envSaved
    await rm(logDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
  }
})
