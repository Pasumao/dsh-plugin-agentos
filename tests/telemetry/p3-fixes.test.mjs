/**
 * p3-fixes.test.mjs — P3 A 面修复回归（全量审计 2026-11-07 第二波）：
 *   P3-4  AuditLog dropped 按**行**计数（此前按事件，一次丢 N 行只计 1）
 *   P3-5  SelfHealth 时钟跳变防线（睡眠唤醒首拍不进环不计数）+ suggestStandalone
 *         恢复路径（旧实现置位后永不回落 = 「无恢复」）
 *   P3-7  identityLedger 驱逐跳过 inFlight>0 条目（在途被逐 = left 记账悬空）
 *   P3-9  SseTap 多字节 UTF-8 跨 chunk 边界（此前 chunk 尾切在多字节字符中间
 *         → U+FFFD → 该帧 JSON.parse 恒败 → usage 帧丢失）
 *
 * 全注入假时钟/假缓冲，零网络零真实等待。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuditLog, SelfHealth } from '../../dist/governance/stats.js';
import { IdentityLedger } from '../../dist/gateway/identity-ledger.js';
import { GatewayEvents } from '../../dist/gateway/events.js';
import { SseTap } from '../../dist/kernel/proxy.js';

// ---------- P3-4 AuditLog dropped 按行 ----------

test('P3-4 AuditLog dropped 按行计数：一次背压丢 N 行计 N（不再按事件计 1）', () => {
  const a = new AuditLog(undefined, { maxBuffered: 4, flushEveryMs: 0 });
  // 逐条 write：每条 1 行。写入 7 条后 buf 保留最新 4 行，丢弃 3 行 → dropped=3。
  for (let i = 0; i < 7; i++) a.write({ i });
  assert.equal(a.stats.dropped, 3, `按行计数（修复前按事件恒 1）：实际 ${a.stats.dropped}`);
  assert.equal(a.stats.lines, 7);
});

test('P3-4 对照：未超缓冲不计数', () => {
  const a = new AuditLog(undefined, { maxBuffered: 8, flushEveryMs: 0 });
  for (let i = 0; i < 8; i++) a.write({ i });
  assert.equal(a.stats.dropped, 0);
});

// ---------- P3-5 SelfHealth 跳变防线 + 恢复 ----------

test('P3-5 SelfHealth 时钟跳变（睡眠唤醒）首拍：巨 lag 不进环、不喂滞后计数、last 重锚', () => {
  const h = new SelfHealth({ autoStart: false, intervalMs: 250, maxSamples: 120 });
  // 正常采 3 拍（间隔 = intervalMs → lag≈0）
  for (let i = 0; i < 3; i++) { h.last = Date.now() - 250; h.tick(); }
  const before = h.samples.length;
  const warnBefore = h.lagWarnCount;
  // 模拟睡眠：last 拨到 10 分钟前 → 唤醒首拍 lag ≈ 600000ms
  h.last = Date.now() - 600_000;
  h.tick();
  assert.equal(h.samples.length, before, '跳变拍样本不进环（不污染分位数）');
  assert.equal(h.lagWarnCount, warnBefore, '跳变拍不喂滞后计数');
  assert.equal(h.suggestStandalone, false);
  // 唤醒后正常拍照常采样（last 已重锚）
  h.last = Date.now() - 250;
  h.tick();
  assert.equal(h.samples.length, before + 1, '重锚后正常拍进环');
  h.dispose();
});

test('P3-5 SelfHealth suggestStandalone 恢复：连续 10 拍超阈置位 → 3 拍阈内撤销（lagWarnCount 保留累计）', () => {
  const h = new SelfHealth({ autoStart: false, intervalMs: 250, lagWarnMs: 50, maxSamples: 120 });
  // 10 拍滞后 100ms（超阈）→ 置位
  for (let i = 0; i < 10; i++) { h.last = Date.now() - 250 - 100; h.tick(); }
  assert.equal(h.suggestStandalone, true, '连续超阈 ≥10 拍置位（既有语义）');
  const warnAtSet = h.lagWarnCount;
  // 2 拍正常：滞回未满（需 3 拍）→ 仍置位
  for (let i = 0; i < 2; i++) { h.last = Date.now() - 250; h.tick(); }
  assert.equal(h.suggestStandalone, true, '滞回未满不撤（防阈上抖动翻转）');
  // 第 3 拍正常 → 撤销
  h.last = Date.now() - 250; h.tick();
  assert.equal(h.suggestStandalone, false, '3 拍阈内撤销（修复前永不回落）');
  assert.ok(h.lagWarnCount >= warnAtSet, 'lagWarnCount 保留累计观测值（历史事实不复位）');
  // 再超阈一拍 → 滞回中断、重新累计
  h.last = Date.now() - 250 - 100; h.tick();
  h.last = Date.now() - 250; h.tick();
  h.last = Date.now() - 250; h.tick();
  assert.equal(h.suggestStandalone, false, '撤销后再单拍超阈不立即置位（lagWarnCount 已 ≥10 但置位走 streak 语义需连续）');
  h.dispose();
});

// ---------- P3-7 identityLedger 驱逐跳过在途 ----------

test('P3-7 identityLedger 驱逐跳过 inFlight>0：在途最旧条目存活，离场最旧者被逐', () => {
  const led = new IdentityLedger();
  const bus = new GatewayEvents();
  led.attach(bus);
  const emit = (id, key, action) => bus.emit('admission', { id, upstream: 'ds', action, identityKey: key, identityMode: 'hdr' });
  // keyA 在途（admitted 无 left）
  emit('r0', 'hdr:aaaaaaaaaaaaaaaa', 'queued');
  emit('r0', 'hdr:aaaaaaaaaaaaaaaa', 'admitted');
  // 再灌 1023 个离场干净条目（queued→admitted→left 各一次）→ 表满 1024
  for (let i = 1; i < 1024; i++) {
    const key = `hdr:${String(i).padStart(16, '0')}`;
    const id = `r${i}`;
    emit(id, key, 'queued');
    emit(id, key, 'admitted');
    emit(id, key, 'left');
  }
  const size1 = led['map'].size;
  assert.ok(size1 <= 1024, `容量纪律（${size1}）`);
  assert.ok(led['map'].has('hdr:aaaaaaaaaaaaaaaa'), '在途最旧条目不被驱逐（P3 前：lastSeen 最旧必被逐）');
  // 再 touch 新键触发驱逐 → 被逐的是「离场干净且 lastSeen 最旧」者，keyA 存活
  emit('rN', 'hdr:ffffffffffffffff', 'queued');
  assert.ok(led['map'].has('hdr:aaaaaaaaaaaaaaaa'), '新插入触发驱逐后 keyA 仍存活');
});

// ---------- P3-9 SseTap UTF-8 跨 chunk ----------

test('P3-9 SseTap 多字节 UTF-8 跨 chunk：多字节字符被切两半，usage 帧不丢', () => {
  const tap = new SseTap();
  // 构造含中文的 usage 帧（中文 3 字节 UTF-8），在「消」字中间切断
  const frame = Buffer.from('data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10,"note":"消散"}}\n\n', 'utf8');
  const cut = frame.indexOf(Buffer.from('消', 'utf8')) + 1; // 切在「消」3 字节序列的第 2 字节后
  tap.push(frame.subarray(0, cut));
  tap.push(frame.subarray(cut));
  tap.flush();
  assert.ok(tap.usage !== null, 'usage 帧被识别（修复前 U+FFFD → JSON.parse 恒败 → 丢失）');
  assert.ok(tap.canonical !== null, 'canonical 归一在场');
  assert.equal(tap.canonical?.total ?? tap.canonical?.output ?? 0, 10, '归一数值正确（无替换符污染）');
});

test('P3-9 对照：ASCII 流跨 chunk 行为不变（逐行解析）', () => {
  const tap = new SseTap();
  const f1 = Buffer.from('data: {"choices":[],"usage":{"total_tokens":1}}\n', 'utf8');
  tap.push(f1.subarray(0, 10));
  tap.push(f1.subarray(10));
  tap.flush();
  assert.ok(tap.usage !== null, 'ASCII 跨 chunk 帧正常解析');
});
