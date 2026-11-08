/**
 * fetch-json.test.mjs — AG-10 修复回归：fetchJson 响应流 error 监听。
 *
 * 背景（审计 AG-10）：fetchJson 只监听 req 的 'error'，响应开始后 socket 中断走
 * **响应对象**的 'error'（Node http 客户端语义）——无监听 = 向宿主进程抛未捕获
 * 'error' 事件 = uncaughtException 崩宿主。该函数是高频路径（taskmgr stats 拉取、
 * status、taskmgr 每帧 schedulerStats），dispose 期间 g.close() 与在途健康检查
 * 天然构成断连窗口。修复：补 `res.on('error', () => resolve(null))`（resolve
 * 幂等，与 end/timeout 路径竞态无害）。
 *
 * 复现形态（真 TCP）：
 *   ① 发完响应头 + 声明 Content-Length 后 RST 断连 → 客户端响应流 'error'
 *     （修复前此形态崩测试进程——uncaughtException；修复后 resolve null）。
 *   ② 优雅半截断（FIN + 无 C-L 坏 JSON）→ 'end' + JSON catch 路径 → null。
 *
 * 运行：npm run build 后 `node --test tests/lifecycle/fetch-json.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fetchJson } from '../../dist/index.js'

test('AG-10 ①: 响应中途 RST 断连 → resolve null（响应流 error 有监听，不炸进程）', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-length': '100' })
    res.write('{"a":1')
    // RST（非优雅 FIN）：客户端响应流收到 'error' ECONNRESET——AG-10 修复前这
    // 是未捕获 'error' 事件。uv_tcp_close_reset Windows 可用；退化 destroy。
    const sock = res.socket
    if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy()
    else sock.destroy()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  try {
    const out = await fetchJson(port, '/x')
    assert.equal(out, null, '断连归一 null（不向进程抛未捕获 error）')
    // 进程仍活着（本断言能跑到 = 无 uncaughtException）。
    assert.ok(true)
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('AG-10 ②: 优雅半截断（坏 JSON）→ null（end + JSON catch 路径）', async () => {
  const server = createServer((_req, res) => {
    // 无 Content-Length：读至连接关闭；FIN 时 JSON 不完整 → parse catch → null。
    res.end('{"partial"')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  try {
    assert.equal(await fetchJson(port, '/x'), null)
  } finally {
    await new Promise((r) => server.close(r))
  }
})
