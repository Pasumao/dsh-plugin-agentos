/**
 * discipline.test.mjs — AGENTS 纪律段单测（§30-P3）
 *
 * （原 sentinel-discipline.test.mjs：C7 哨兵用例已随 v0.21.0 砍除该模块一并移除
 * ——旧文件曾靠 dist/ 陈旧产物「照测已删代码」，v0.21.1 清理时拆出本文件。）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §11 / §30-P3 / src/governance/discipline.ts 头注）：
 *   1  §30-P3   非空段落：name/order 缺省值、≤12 行、三主题关键句齐备
 *   2  §30-P3   upstreamNames 点名各池（①句内出现、顿号连接）；空清单不点名
 *   3  §30-P3   自定义 name/order 透传（context-trim 定位与排序用）
 *
 * 零定时器、零网络。
 * 运行：npm run build 后 `node --test "tests/p5/＊.test.mjs"`（星号全角防闭合，实跑半角）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDisciplineSection } from '../../dist/governance/discipline.js';

// ================= §30-P3 纪律段 =================

test('§30-P3 非空段落：缺省 name/order、≤12 行、三主题关键句齐备', () => {
  const section = buildDisciplineSection({ });
  assert.ok(section);
  assert.equal(section.name, 'agentos-discipline');
  assert.equal(section.order, 900);
  assert.equal(typeof section.text, 'string');
  assert.ok(section.text.length > 0);
  const lines = section.text.split('\n');
  assert.ok(lines.length <= 12, `纪律段 ≤12 行，实得 ${lines.length}`);
  // 三主题各一句（关键词锁定）
  assert.match(section.text, /分批/); // ① 并发分批
  assert.match(section.text, /信号量/);
  assert.match(section.text, /BACKPRESSURE/); // ② 限流语义
  assert.match(section.text, /QUEUE_TIMEOUT/);
  assert.match(section.text, /降速/);
  assert.match(section.text, /console_run/); // ③ console async
  assert.match(section.text, /受理/);
  assert.match(section.text, /轮询/);
  // text 是纯静态字符串（无函数形式——KB §1.3 主动不用的形态）
  assert.equal(typeof section.text, 'string');
  // v0.21.0 起 enforce/shadow 双态不存在——注入文案不得再提「enforce 期」
  assert.doesNotMatch(section.text, /enforce/, '文案不再引用已删除的双态模型');
});

test('§30-P3 upstreamNames 点名各池（①句内顿号连接）；空/脏清单不点名', () => {
  const named = buildDisciplineSection({ upstreamNames: ['deepseek', 'glm-4池'] });
  assert.match(named.text, /上游池：deepseek、glm-4池/);
  const unnamed = buildDisciplineSection({ });
  assert.doesNotMatch(unnamed.text, /上游池/);
  const dirty = buildDisciplineSection({ upstreamNames: ['', '  ', 42] });
  assert.doesNotMatch(dirty.text, /上游池/); // 全脏 → 与缺省同形
});

test('§30-P3 自定义 name/order 透传（context-trim 定位与排序用）', () => {
  const section = buildDisciplineSection({ name: 'agentos-discipline-test', order: 42 });
  assert.equal(section.name, 'agentos-discipline-test');
  assert.equal(section.order, 42);
});

test('P2-B §6.8.1 memoryRules：启用注入记忆规则行，缺席/关不注入（总行数仍 ≤12）', () => {
  const on = buildDisciplineSection({ memoryRules: true });
  assert.match(on.text, /memory_search/, '④ 记忆规则行：先搜记忆');
  assert.match(on.text, /memory_read/);
  assert.match(on.text, /agentos_wait/, '④ 异步委托配等待');
  assert.match(on.text, /核对过原文/);
  assert.ok(on.text.split('\n').length <= 12, `启用记忆行后仍 ≤12 行，实得 ${on.text.split('\n').length}`);
  const off = buildDisciplineSection({ });
  assert.doesNotMatch(off.text, /memory_search/, '缺省不注入记忆规则行');
  const explicitlyOff = buildDisciplineSection({ memoryRules: false });
  assert.doesNotMatch(explicitlyOff.text, /memory_search/);
  // 三主题关键句在启用记忆行时仍齐备（④是追加不是替换）
  assert.match(on.text, /BACKPRESSURE/);
  assert.match(on.text, /console_run/);
});
