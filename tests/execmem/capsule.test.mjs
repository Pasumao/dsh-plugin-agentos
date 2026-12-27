/**
 * capsule.test.mjs — M0 记忆胶囊构建/渲染单测（设计书 §6.2/§6.3/§11 → src/execmem/capsule.ts）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  §6.2 量级：三行式（状态+目的 / 结论 / 记忆与来源地址），非原始转录
 *  2  §6.2 失败、取消和部分完成也必须留下胶囊（全终态 label 如实）
 *  3  §11 胶囊硬上限：结论超限截断 + truncated=true（全文在 M1 的如实标注）
 *  4  §6.5 未封存：memoryId=null + sealed=false → 胶囊文本如实标注，不展示无效地址
 *  5  §6.3 短编号显示（前 8 位+…）与完整编号并存（工具消费面可复制完整编号）
 *  6  纯函数确定性：同入参同胶囊
 *
 * 运行：npm run build 后 `node --test "tests/execmem/capsule.test.mjs"`。零依赖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCapsule, renderCapsule, statusLabel, shortId } from '../../dist/execmem/capsule.js';

const recordOf = (over = {}) => ({
  executionId: 'exec-0123456789-abcd',
  runId: 'run-0123456789-abcd',
  rootSessionId: 'root-s',
  parentExecutionId: null,
  level: 3,
  nativeSessionId: 'child-s',
  nativeAgentId: 'child-s',
  originToolCallId: 'call-1',
  taskKind: 'delegate',
  status: 'succeeded',
  capabilities: { tools: ['read'] },
  purpose: '找到配置文件位置',
  createdAt: 1,
  settledAt: 2,
  memoryId: 'mem-0123456789-wxyz',
  executionMode: 'L3-session',
  stopReason: 'completed',
  outcomeNote: null,
  memoryUnsealed: false,
  ...over,
});

test('1 §6.2 三行式量级', () => {
  const capsule = buildCapsule({ record: recordOf(), fullText: '实际文件为 D:/ws/app.toml', sealed: true, durationMs: 1500, maxChars: 2000 });
  const text = renderCapsule(capsule);
  const lines = text.split('\n');
  assert.match(lines[0], /^\[已完成\] 找到配置文件位置$/);
  assert.match(lines[1], /^结论：实际文件为 D:\/ws\/app\.toml$/);
  assert.match(text, /记忆：mem-0123…/);
  assert.match(text, /来源：三级短会话 exec-012…/);
  assert.match(text, /原生会话 child-s/);
  assert.ok(lines.length <= 6, '胶囊保持量级，不是转录');
});

test('2 全终态 label 如实（失败/取消/部分完成/中断也留胶囊）', () => {
  assert.equal(statusLabel('succeeded'), '已完成');
  assert.equal(statusLabel('failed'), '失败');
  assert.equal(statusLabel('partial'), '部分完成');
  assert.equal(statusLabel('cancelled'), '已取消');
  assert.equal(statusLabel('interrupted'), '已中断');
  for (const status of ['failed', 'partial', 'cancelled', 'interrupted']) {
    const capsule = buildCapsule({ record: recordOf({ status, outcomeNote: '如实说明' }), fullText: '', sealed: true, durationMs: 10, maxChars: 2000 });
    const text = renderCapsule(capsule);
    assert.match(text, new RegExp(`\\[${statusLabel(status)}\\]`));
    assert.match(text, /说明：如实说明/);
    assert.match(text, /（无文本输出）/);
  }
});

test('3 §11 硬上限截断', () => {
  const long = 'x'.repeat(3000);
  const capsule = buildCapsule({ record: recordOf(), fullText: long, sealed: true, durationMs: 10, maxChars: 2000 });
  assert.equal(capsule.truncated, true);
  assert.ok(capsule.conclusion.length <= 2000, '修复批 R4 Nit：截断正文+标记总长不超硬上限');
  assert.match(capsule.conclusion, /超出部分进入记忆目录 M1/);
  const short = buildCapsule({ record: recordOf(), fullText: '短结论', sealed: true, durationMs: 10, maxChars: 2000 });
  assert.equal(short.truncated, false);
});

test('4 §6.5 未封存如实标注', () => {
  const capsule = buildCapsule({ record: recordOf({ memoryId: null, memoryUnsealed: true }), fullText: '结论', sealed: false, durationMs: 10, maxChars: 2000 });
  assert.equal(capsule.sealed, false);
  assert.equal(capsule.memoryId, null);
  const text = renderCapsule(capsule);
  assert.match(text, /未封存/);
  assert.doesNotMatch(text, /记忆：mem-/);
});

test('5 短编号与完整编号并存', () => {
  assert.equal(shortId('mem-0123456789'), 'mem-0123…');
  assert.equal(shortId('abc'), 'abc');
  const capsule = buildCapsule({ record: recordOf(), fullText: 'x', sealed: true, durationMs: 10, maxChars: 2000 });
  const text = renderCapsule(capsule);
  assert.match(text, /完整编号 mem-0123456789-wxyz/);
  assert.match(text, /完整编号 exec-0123456789-abcd/);
});

test('6 纯函数确定性', () => {
  const args = { record: recordOf(), fullText: '结论', sealed: true, durationMs: 10, maxChars: 2000 };
  assert.deepEqual(buildCapsule(args), buildCapsule(args));
});