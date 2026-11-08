/**
 * audit-rotate.test.mjs — AuditLog 审计文件轮转单测（governance/stats.ts maybeRotate / maxFileBytes）
 *
 * 测试 ↔ 契约对照（src/governance/stats.ts AuditLogOptions.maxFileBytes 头注）：
 *   1  超限触发轮转：flush 追加前文件 > maxFileBytes → rename 为 <file>.1（单代），
 *      新行落新文件，recent 插 LOG_ROTATED（event/file=basename/bytes=旧大小）
 *   2  二次轮转覆盖：旧 .1 被新轮转覆盖丢弃（.1 始终只有一代）
 *   3  未超限不轮转：文件 ≤ maxFileBytes 时无 .1、无 LOG_ROTATED、照常 append
 *   4  null 关闭轮转：文件远超也无 .1、无 LOG_ROTATED（行为与无轮转版逐位一致）
 *
 * 真实 tmpdir + 小 maxFileBytes 触发；settle 双拍排空微任务冲刷。零网络、零端口。
 * 运行：npm run build 后 `node --test tests/stats/`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../../dist/governance/stats.js';

/** 每用例独立 tmpdir。 */
async function tmpRoot(tag) {
  return mkdtemp(join(tmpdir(), `agrotate-${tag}-`));
}

/** 排空冲刷（与 audit-log.test.mjs 同拍法）。 */
async function settle(audit) {
  await audit.flush();
  await new Promise((r) => setImmediate(r));
  await audit.flush();
  await new Promise((r) => setImmediate(r));
}

/** 读 ndjson 文件成行对象数组。 */
async function readLines(file) {
  const raw = await readFile(file, 'utf8');
  return raw.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
}

/** 文件存在则返回 stat，不存在返回 undefined。 */
async function statOf(file) {
  try {
    return await stat(file);
  } catch (e) {
    if (e?.code === 'ENOENT') return undefined;
    throw e;
  }
}

/** recent 里的 LOG_ROTATED 行（可能 0 行）。 */
function rotatedRecent(audit) {
  return audit.recent
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === 'LOG_ROTATED');
}

test('超限触发轮转：追加前 rename 为 .1，新行落新文件，recent 插 LOG_ROTATED', async () => {
  const dir = await tmpRoot('over');
  const audit = new AuditLog(dir, { maxFileBytes: 40 });
  audit.write({ event: 'BIG', pad: 'x'.repeat(100) }); // 单行 >40B
  await settle(audit);
  const first = await statOf(audit.file);
  assert.ok(first && first.size > 40, '前提：首刷后文件已超限');
  assert.equal(await statOf(`${audit.file}.1`), undefined); // 首刷时文件尚不存在，不轮转
  audit.write({ event: 'AFTER' }); // 本次 flush 前检查 → 轮转
  await settle(audit);
  const rotated = await statOf(`${audit.file}.1`);
  assert.ok(rotated, '旧文件被 rename 为 .1');
  assert.equal(rotated.size, first.size, '.1 内容 = 轮转前旧文件');
  const oldLines = await readLines(`${audit.file}.1`);
  assert.deepEqual(oldLines.map((l) => l.event), ['BIG']);
  const newLines = await readLines(audit.file);
  assert.deepEqual(newLines.map((l) => l.event), ['AFTER'], '新行 append 到轮转后的新文件');
  const rot = rotatedRecent(audit);
  assert.equal(rot.length, 1);
  assert.equal(rot[0].file, 'scheduler.ndjson'); // basename
  assert.equal(rot[0].bytes, first.size); // 旧大小
  assert.equal(audit.stats.writeErrors, 0);
  assert.equal(audit.stats.dropped, 0);
});

test('二次轮转覆盖：旧 .1 被覆盖丢弃，.1 永远只有最新一代', async () => {
  const dir = await tmpRoot('chain');
  const audit = new AuditLog(dir, { maxFileBytes: 40 });
  audit.write({ event: 'GEN1', pad: 'x'.repeat(100) });
  await settle(audit);
  audit.write({ event: 'GEN2', pad: 'y'.repeat(100) }); // 触发第一次轮转（.1=GEN1）
  await settle(audit);
  audit.write({ event: 'GEN3', pad: 'z'.repeat(100) }); // 触发第二次轮转（.1=GEN2，覆盖）
  await settle(audit);
  const oldLines = await readLines(`${audit.file}.1`);
  assert.deepEqual(oldLines.map((l) => l.event), ['GEN2'], '旧 .1（GEN1）被覆盖丢弃');
  const newLines = await readLines(audit.file);
  assert.deepEqual(newLines.map((l) => l.event), ['GEN3']);
  assert.equal(rotatedRecent(audit).length, 2); // 两次轮转各插一行
});

test('未超限不轮转：文件 ≤ maxFileBytes 照常 append，无 .1 无 LOG_ROTATED', async () => {
  const dir = await tmpRoot('under');
  const audit = new AuditLog(dir, { maxFileBytes: 1024 * 1024 });
  audit.write({ event: 'SMALL1' });
  audit.write({ event: 'SMALL2' });
  await settle(audit);
  assert.equal(await statOf(`${audit.file}.1`), undefined, '未超限绝不产生 .1');
  const lines = await readLines(audit.file);
  assert.deepEqual(lines.map((l) => l.event), ['SMALL1', 'SMALL2']);
  assert.equal(rotatedRecent(audit).length, 0);
  assert.equal(audit.stats.writeErrors, 0);
});

test('null 关闭轮转：文件远超限也不 rename、不记 LOG_ROTATED（行为与现状一致）', async () => {
  const dir = await tmpRoot('off');
  const audit = new AuditLog(dir, { maxFileBytes: null });
  audit.write({ event: 'BIG1', pad: 'x'.repeat(100) });
  await settle(audit);
  audit.write({ event: 'BIG2', pad: 'y'.repeat(100) });
  await settle(audit);
  const s = await statOf(audit.file);
  assert.ok(s && s.size > 100, '两行持续追加在同一文件');
  assert.equal(await statOf(`${audit.file}.1`), undefined, 'null = 完全不轮转');
  const lines = await readLines(audit.file);
  assert.deepEqual(lines.map((l) => l.event), ['BIG1', 'BIG2']);
  assert.equal(rotatedRecent(audit).length, 0);
  assert.equal(audit.stats.writeErrors, 0);
});
