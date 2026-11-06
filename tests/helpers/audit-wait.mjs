/**
 * tests/helpers/audit-wait.mjs — 审计落盘轮询等待（v0.20.1 TEST-1）。
 *
 * 背景（2026-11-01 核验 TEST-1）：AuditLog.flush 是 microtask 调度 + 异步 I/O，
 * 审计行恒晚于 HTTP 响应完成落盘 30–50ms（exp0-audit-race.mjs N=40 immediate-miss=40）
 * ——「fetch 后立即读 scheduler.ndjson」的断言是系统性竞态（session-salt 单独
 * 连跑 20 次挂 4 次）。stop() 后读取不受影响（gw.close → dispose 冲刷残留缓冲）。
 *
 * 本 helper 供「响应后立即读审计」的断言轮询等待到期望条件出现（缺省 3s 上限、
 * 25ms 步进）；超时返回最后一次读到的行（由断言给出可读的失败信息）。
 * 零依赖：node: 内置类型 only。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 轮询等待直到 readRows() 产出的行满足 predicate。
 * @param {() => Promise<Array<object>>} readRows 行读取器（每次轮询重新读文件）
 * @param {(rows: Array<object>) => boolean} predicate 期望条件（true = 就绪）
 * @param {{ timeoutMs?: number, intervalMs?: number }} [opts]
 * @returns {Promise<Array<object>>} 满足条件的行数组；超时返回最后一次读取
 */
export async function waitForAuditRows(readRows, predicate, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 3000;
  const intervalMs = opts.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  let rows = [];
  for (;;) {
    rows = await readRows();
    if (predicate(rows)) return rows;
    if (Date.now() >= deadline) return rows;
    await sleep(intervalMs);
  }
}
