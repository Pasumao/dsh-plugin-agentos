/**
 * audit-log.test.mjs — AuditLog 批量审计单测（§13.2 事件循环纪律 / §14.2 审计纪律 / §5.3 行种表）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §13.2 / §14.2 / telemetry-notes §2.3 + §5.3 /
 * 契约 src/governance/stats.ts 头注）：
 *   1  §13.2  批量写：多条 write 单次 appendFile 落盘（行数/JSON 形状/t 字段）
 *   2  §13.2  write 后 queueMicrotask 自动冲刷（不依赖手动 flush 也有盘上数据）
 *   3  §13.2  背压丢弃：缓冲超 maxBuffered 丢最旧 + dropped 计数（同帧同步写确定性）
 *   4  §13.2  recent 内存环上限 recentMax（最旧 shift）
 *   5  §13.2  logDir=undefined 不落盘模式（file undefined、flush 安全 no-op）
 *   6  §13.2  写盘失败计数不抛（writeErrors=batch.length，appendFile EISDIR 实错）
 *   7  §5.3  followEvents 行种 USAGE：usage 在场（canonical 字段逐键落行）
 *   8  §5.3  followEvents 行种 USAGE：usage=null（usagePresent=false、数值 null）
 *   9  §5.3  followEvents 行种 CIRCUIT / CACHE_MIGRATE / CACHE_CHURN（字段对齐）
 *  10  §5.3  followEvents cache 只种 alert（observe 不落行，CACHE_DROP_ALERT 落行）
 *  11  §2.3  followEvents 幂等：同一事件流重复 follow 只登记一次
 *  12  §13.2  坏值容忍（函数/NaN/undefined 序列化不抛）+ dispose 冲刷残留缓冲 + 定时器清理
 *
 * 真实 tmpdir（appendFile 真落盘）+ 微任务/setImmediate 排空；无注入时钟需求
 * （行内 t 由 Date ISO 生成，断言只查键不查值）。零网络、零端口。
 * 运行：npm run build 后 `node --test "tests/stats/"＊.test.mjs`（星号全角防闭合）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayEvents } from '../../dist/gateway/events.js';
import { AuditLog } from '../../dist/governance/stats.js';

/** 每用例独立 tmpdir（真实 appendFile 落盘）。 */
async function tmpRoot(tag) {
  return mkdtemp(join(tmpdir(), `agstats-${tag}-`));
}

/** 排空冲刷：手动 flush（若在途则 no-op）→ setImmediate 让在途 appendFile 完成 → 兜底再冲。 */
async function settle(audit) {
  await audit.flush();
  await new Promise((r) => setImmediate(r));
  await audit.flush();
  await new Promise((r) => setImmediate(r));
}

/** 轮询等待（自动冲刷路径有 mkdir+appendFile 多拍 IO，setImmediate 定数排不干净）。 */
async function waitForFile(file, turns = 200) {
  for (let i = 0; i < turns; i++) {
    try {
      const s = await readFile(file, 'utf8');
      // appendFile 的 open('a') 与 write 之间可能被并发 readFile 捕到空文件
      // （2026-10-21 真机环境磁盘时序下实证）——只对非空内容返回，空则继续轮询。
      if (s.trim() !== '') return s;
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('waitForFile: 自动冲刷超时（微任务 flush 未落盘）');
}

/** 读 ndjson 文件成行对象数组。 */
async function readLines(file) {
  const raw = await readFile(file, 'utf8');
  return raw.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
}

/** usage 事件装配（identityKey 为哈希形态，§14.2 口径）。 */
function usagePayload(over) {
  return {
    id: 'req-1',
    upstream: 'ds',
    identityKey: 'hdr:aaaaaaaaaaaaaaaa',
    identityMode: 'hdr',
    stream: false,
    usage: { input: 181, output: 1, cacheRead: 768, cacheWrite: null, total: 950 },
    usagePresent: true,
    vendor: 'deepseek-flat',
    ttftMs: 33,
    simCache: null,
    ...over,
  };
}

// ---------- 1-6：批量写 / 背压 / 不落盘 / 失败计数 ----------

test('批量写：3 条 write 单次 flush 全量落盘（行 JSON、带 t、stats.lines=3）', async () => {
  const dir = await tmpRoot('batch');
  const audit = new AuditLog(dir);
  assert.equal(audit.file, join(dir, 'scheduler.ndjson'));
  audit.write({ event: 'A', n: 1 });
  audit.write({ event: 'B', n: 2 });
  audit.write({ event: 'C', n: 3 });
  await settle(audit);
  const lines = await readLines(audit.file);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((l) => l.event), ['A', 'B', 'C']);
  for (const l of lines) {
    assert.equal(typeof l.t, 'string'); // write 打点 ISO 时刻（§13.2 行形状）
    assert.equal(l.n, lines.indexOf(l) + 1); // n 透传 1/2/3（序保持）
  }
  assert.equal(audit.stats.lines, 3);
  assert.equal(audit.stats.dropped, 0);
  assert.equal(audit.stats.writeErrors, 0);
});

test('自动冲刷：write 后微任务路径即落盘（手动 flush 前文件已有行）', async () => {
  const dir = await tmpRoot('auto');
  const audit = new AuditLog(dir);
  audit.write({ event: 'AUTO' });
  // 不手动 flush——write 内部 queueMicrotask(flush) 应自行落盘（mkdir+appendFile 多拍 IO 轮询等待）。
  const lines = (await waitForFile(audit.file)).split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'AUTO');
});

test('背压丢弃：maxBuffered=2 同帧写 5 条 → 丢最旧 3 批、dropped=3、盘上仅最新 2 行', async () => {
  const dir = await tmpRoot('backpressure');
  const audit = new AuditLog(dir, { maxBuffered: 2 });
  // 同步循环内微任务不运行：缓冲确定性累积到 5，逐条触发裁剪。
  for (let i = 1; i <= 5; i++) audit.write({ event: `E${i}` });
  assert.equal(audit.stats.lines, 5);
  assert.equal(audit.stats.dropped, 3); // 第 3/4/5 条写入各触发一次裁剪（计数按触发批次）
  await settle(audit);
  const lines = await readLines(audit.file);
  assert.deepEqual(lines.map((l) => l.event), ['E4', 'E5']); // 丢最旧、保最新
});

test('recent 内存环：recentMax=3 写 5 条 → recent 恰 3 条且为最新（最旧 shift）', async () => {
  const dir = await tmpRoot('recent');
  const audit = new AuditLog(dir, { recentMax: 3 });
  for (let i = 1; i <= 5; i++) audit.write({ event: `R${i}` });
  await settle(audit);
  assert.equal(audit.recent.length, 3);
  assert.deepEqual(audit.recent.map((l) => JSON.parse(l).event), ['R3', 'R4', 'R5']);
});

test('不落盘模式：logDir=undefined → file undefined、write/flush 安全 no-op、stats 仍计数', async () => {
  const audit = new AuditLog(undefined);
  assert.equal(audit.file, undefined);
  audit.write({ event: 'MEM' });
  audit.write({ event: 'MEM2' });
  await assert.doesNotReject(() => settle(audit)); // flush 无文件路径 → 静默返回
  assert.equal(audit.stats.lines, 2);
  assert.equal(audit.recent.length, 2);
});

test('写盘失败计数不抛：scheduler.ndjson 是目录（EISDIR）→ writeErrors=batch.length', async () => {
  const dir = await tmpRoot('fail');
  await mkdir(join(dir, 'scheduler.ndjson')); // 占位成目录：appendFile 必炸
  const audit = new AuditLog(dir);
  audit.write({ event: 'X1' });
  audit.write({ event: 'X2' });
  await assert.doesNotReject(() => audit.flush()); // 失败计数不抛（§13.2 观测不反噬）
  await new Promise((r) => setImmediate(r));
  assert.equal(audit.stats.writeErrors, 2);
  assert.equal(audit.stats.lines, 2);
});

// ---------- 7-11：followEvents 行种 ----------

test('followEvents 行种 USAGE：usage 在场（id/upstream/identityKey/数值逐键落行）', async () => {
  const dir = await tmpRoot('usage');
  const audit = new AuditLog(dir);
  const ev = new GatewayEvents();
  audit.followEvents(ev);
  ev.emit('usage', usagePayload());
  await settle(audit);
  const lines = await readLines(audit.file);
  assert.equal(lines.length, 1);
  const l = lines[0];
  assert.equal(l.event, 'USAGE');
  assert.equal(l.id, 'req-1');
  assert.equal(l.upstream, 'ds');
  assert.equal(l.identityKey, 'hdr:aaaaaaaaaaaaaaaa');
  assert.equal(l.identityMode, 'hdr');
  assert.equal(l.usagePresent, true);
  assert.equal(l.vendor, 'deepseek-flat');
  assert.equal(l.input, 181);
  assert.equal(l.output, 1);
  assert.equal(l.cacheRead, 768);
  assert.equal(l.cacheWrite, null);
  assert.equal(l.total, 950);
  assert.equal(l.ttftMs, 33);
});

test('followEvents 行种 USAGE：usage=null（usagePresent=false、数值字段全 null）', async () => {
  const dir = await tmpRoot('usage-null');
  const audit = new AuditLog(dir);
  const ev = new GatewayEvents();
  audit.followEvents(ev);
  ev.emit('usage', usagePayload({ usage: null, usagePresent: false, vendor: 'unknown', ttftMs: null }));
  await settle(audit);
  const lines = await readLines(audit.file);
  const l = lines[0];
  assert.equal(l.event, 'USAGE');
  assert.equal(l.usagePresent, false);
  assert.equal(l.input, null);
  assert.equal(l.output, null);
  assert.equal(l.cacheRead, null);
  assert.equal(l.total, null);
});

test('followEvents 行种 CIRCUIT / CACHE_MIGRATE / CACHE_CHURN（字段对齐）', async () => {
  const dir = await tmpRoot('kinds');
  const audit = new AuditLog(dir);
  const ev = new GatewayEvents();
  audit.followEvents(ev);
  ev.emit('circuit', { upstream: 'ds', from: 'closed', to: 'open', why: 'consecutive-failures' });
  ev.emit('cache_migrate', { t: 1, pool: 'p1', key8: 'abcd1234', from: 'ds', to: 'ds2', why: 'drift' });
  ev.emit('cache_churn', { pool: 'p1', windowCount: 9, threshold: 8, windowMs: 60_000, count: 9, detail: 'churn' });
  await settle(audit);
  const lines = await readLines(audit.file);
  assert.deepEqual(lines.map((l) => l.event), ['CIRCUIT', 'CACHE_MIGRATE', 'CACHE_CHURN']);
  assert.equal(lines[0].from, 'closed');
  assert.equal(lines[0].to, 'open');
  assert.equal(lines[1].key8, 'abcd1234');
  assert.equal(lines[2].windowCount, 9);
  assert.equal(lines[2].threshold, 8);
});

test('followEvents cache 只种 alert：observe 不落行；alert 落 CACHE_DROP_ALERT 全字段', async () => {
  const dir = await tmpRoot('cache');
  const audit = new AuditLog(dir);
  const ev = new GatewayEvents();
  audit.followEvents(ev);
  ev.emit('cache', { kind: 'observe', upstream: 'ds', source: 'usage', hit: true, cachedTokens: 10, promptTokens: 100, identityMode: 'hdr' });
  await settle(audit);
  assert.equal(audit.stats.lines, 0); // observe 不落行（telemetry-notes §5.3 行种表）
  ev.emit('cache', { kind: 'alert', upstream: 'ds', dropRatio: 0.9, baselineRate: 0.8, recentRate: 0.08, samples: 12, detail: 'drop' });
  await settle(audit);
  const lines = await readLines(audit.file);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'CACHE_DROP_ALERT');
  assert.equal(lines[0].dropRatio, 0.9);
  assert.equal(lines[0].samples, 12);
});

test('followEvents 幂等：同一事件流重复 follow 只登记一次（一次 emit 恰一行）', async () => {
  const dir = await tmpRoot('idempotent');
  const audit = new AuditLog(dir);
  const ev = new GatewayEvents();
  audit.followEvents(ev);
  audit.followEvents(ev);
  audit.followEvents(ev);
  ev.emit('usage', usagePayload());
  await settle(audit);
  const lines = await readLines(audit.file);
  assert.equal(lines.length, 1); // 重复 follow 不产生重复行种
});

// ---------- 12：坏值容忍 + dispose ----------

test('坏值容忍与 dispose：函数/NaN/undefined 序列化不抛；dispose 冲刷残留并清定时器', async () => {
  const dir = await tmpRoot('tolerant');
  const audit = new AuditLog(dir, { flushEveryMs: 20 }); // 定时器兜底路径构造
  assert.doesNotThrow(() => {
    audit.write({ event: 'BAD', fn: () => {}, nan: NaN, u: undefined, ok: 1 });
  });
  assert.equal(audit.stats.lines, 1);
  const line = JSON.parse(audit.recent[0]);
  assert.equal(line.nan, null); // JSON 序列化 NaN → null
  assert.equal('fn' in line, false); // 函数被丢弃
  assert.equal('u' in line, false); // undefined 被丢弃
  assert.equal(line.ok, 1);
  await audit.dispose(); // 终态：清定时器 + 冲刷残留
  const lines = await readLines(audit.file);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'BAD');
  // dispose 后再 write + flush 仍安全（定时器已清，微任务路径照常）
  audit.write({ event: 'AFTER' });
  await settle(audit);
  assert.equal(audit.stats.lines, 2);
});
