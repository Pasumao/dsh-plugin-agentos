/**
 * audit-shell-file.test.mjs — AuditLog fileName 选项回归（P2-3 壳审计平铺落盘）
 *
 * 缺陷背景：壳层调用点曾把完整文件路径 `join(logDir, 'agentos-shell.ndjson')`
 * 当首参传入，而 AuditLog 构造器把首参当**目录**（内部再 join 'scheduler.ndjson'）
 * ⇒ 实落 `<logDir>/agentos-shell.ndjson/scheduler.ndjson`（目录套文件）。
 * 修法：AuditLogOptions 增加可选 fileName（缺省 'scheduler.ndjson'，网关调用点
 * 行为不变）；壳调用点传目录 + fileName: 'agentos-shell.ndjson'。
 *
 * 断言面：
 *   1  fileName='agentos-shell.ndjson' → 平铺文件落盘（isFile、无嵌套目录、行内容正确）
 *   2  缺省 fileName → 仍落 scheduler.ndjson（网关行为不变）
 *   3  两通道同 logDir 并存 → 各写各文件、互不交叉（壳/网关双文件语义）
 *   4  logDir=undefined + fileName → 仍纯内存不落盘（无配置不报错口径不变）
 *   5  fileName 通道轮转 → `<file>.1` 平铺轮转、LOG_ROTATED basename 对齐
 *
 * 真实 tmpdir（appendFile 真落盘）；零网络、零端口。
 * 运行：npm run build 后 `node --test tests/stats/audit-shell-file.test.mjs`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../../dist/governance/stats.js';

/** 每用例独立 tmpdir（真实 appendFile 落盘）。 */
async function tmpRoot(tag) {
  return mkdtemp(join(tmpdir(), `agshell-${tag}-`));
}

/** 读 ndjson 文件成行对象数组。 */
async function readLines(file) {
  const raw = await readFile(file, 'utf8');
  return raw.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
}

/** ENOENT 容忍的存在性探测（返回 null = 不存在）。 */
async function statOrNull(p) {
  try {
    return await stat(p);
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}

test('P2-3 回归：fileName=agentos-shell.ndjson → 平铺 <logDir>/agentos-shell.ndjson 文件（非嵌套目录）', async () => {
  const dir = await tmpRoot('flat');
  // 壳调用点修法后的构造形状：首参 = 目录，fileName 指定独立文件名。
  const audit = new AuditLog(dir, { fileName: 'agentos-shell.ndjson' });
  assert.equal(audit.file, join(dir, 'agentos-shell.ndjson'));
  audit.write({ event: 'MODULE_TOGGLE', module: 'gateway', enabled: false });
  await audit.dispose();
  const st = await stat(join(dir, 'agentos-shell.ndjson'));
  assert.equal(st.isFile(), true); // 平铺文件，不是目录
  assert.equal(st.isDirectory(), false);
  // 缺陷形态的嵌套产物必须不存在。
  assert.equal(await statOrNull(join(dir, 'agentos-shell.ndjson', 'scheduler.ndjson')), null);
  const lines = await readLines(audit.file);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'MODULE_TOGGLE');
  assert.equal(lines[0].module, 'gateway');
  assert.equal(lines[0].enabled, false);
  assert.equal(audit.stats.writeErrors, 0);
});

test('缺省 fileName：网关调用点行为不变（仍落 <logDir>/scheduler.ndjson）', async () => {
  const dir = await tmpRoot('default');
  const audit = new AuditLog(dir);
  assert.equal(audit.file, join(dir, 'scheduler.ndjson'));
  audit.write({ event: 'USAGE', id: 'req-1' });
  await audit.dispose();
  const st = await stat(join(dir, 'scheduler.ndjson'));
  assert.equal(st.isFile(), true);
  const lines = await readLines(audit.file);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'USAGE');
});

test('壳/网关双通道同 logDir 并存：各写各平铺文件、互不交叉', async () => {
  const dir = await tmpRoot('dual');
  const gw = new AuditLog(dir);
  const shell = new AuditLog(dir, { fileName: 'agentos-shell.ndjson' });
  gw.write({ event: 'USAGE', id: 'gw-1' });
  shell.write({ event: 'MODULE_TOGGLE', module: 'taskmgr', enabled: true });
  await gw.dispose();
  await shell.dispose();
  const gwLines = await readLines(join(dir, 'scheduler.ndjson'));
  const shellLines = await readLines(join(dir, 'agentos-shell.ndjson'));
  assert.deepEqual(gwLines.map((l) => l.event), ['USAGE']);
  assert.deepEqual(shellLines.map((l) => l.event), ['MODULE_TOGGLE']);
  // 目录里恰两个平铺 ndjson 文件，无目录套文件产物。
  assert.equal(await statOrNull(join(dir, 'agentos-shell.ndjson', 'scheduler.ndjson')), null);
});

test('logDir=undefined + fileName：仍纯内存不落盘（无配置不报错口径不变）', async () => {
  const audit = new AuditLog(undefined, { fileName: 'agentos-shell.ndjson' });
  assert.equal(audit.file, undefined);
  audit.write({ event: 'MEM' });
  await assert.doesNotReject(() => audit.dispose());
  assert.equal(audit.stats.lines, 1);
  assert.equal(audit.recent.length, 1);
});

test('fileName 通道轮转：平铺 <file>.1 单代轮转、LOG_ROTATED basename=agentos-shell.ndjson', async () => {
  const dir = await tmpRoot('rotate');
  const audit = new AuditLog(dir, { fileName: 'agentos-shell.ndjson', maxFileBytes: 40 });
  audit.write({ event: 'E1', pad: 'x'.repeat(60) }); // 首行即超阈
  await audit.flush();
  audit.write({ event: 'E2' }); // 追加前触发轮转
  await audit.dispose();
  const rotated = await stat(join(dir, 'agentos-shell.ndjson.1'));
  assert.equal(rotated.isFile(), true); // 轮转产物同样平铺
  const current = await readLines(join(dir, 'agentos-shell.ndjson'));
  assert.deepEqual(current.map((l) => l.event), ['E2']);
  const rot = audit.recent.map((l) => JSON.parse(l)).filter((l) => l.event === 'LOG_ROTATED');
  assert.equal(rot.length, 1);
  assert.equal(rot[0].file, 'agentos-shell.ndjson'); // basename 对齐自定义文件名
  assert.equal(await statOrNull(join(dir, 'agentos-shell.ndjson', 'scheduler.ndjson')), null);
});