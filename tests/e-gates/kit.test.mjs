/**
 * kit.test.mjs — E 系真机门套件单测（node:test；零网络、零真子进程）。
 *
 * 断言面：
 *   1. 八格参数矩阵与执行单表格逐格一致（lib/cells.mjs 是唯一事实来源，漂移即红）
 *   2. worksheet 渲染与追加格式（lib/worksheet.mjs）
 *   3. E14 doctor 判定逻辑（lib/doctor-core.mjs，fake fetch 注入）
 *   4. M3/M8 切换包生成 + 脱敏 + 字段级还原语义（lib/pack-core.mjs，临时目录）
 *   5. preflight 检查逻辑（fake fs/fetch/env 注入）
 *   6. e11-cell 纯逻辑 + 装配编排（fake spawn/fetch 注入，收割面注入不碰 taskkill）
 *
 * 纪律：不得在这里起 mock/网关真进程、不得联网；一切外部交互走注入 seam。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { E11_CELLS, cellById, baseGatewayConfig, gatewayConfigFor, mergeOverrides, cellSummaryLine } from '../../scripts/e-gates/lib/cells.mjs';
import { worksheetHeaderRows, renderRow, renderAppend, appendWorksheet, PENDING_VERDICT } from '../../scripts/e-gates/lib/worksheet.mjs';
import {
  runDoctor, renderDoctorTable, collectToolNameConflicts, extractToolNameView,
  AGENTOS_KNOWN_TOOLS, fetchJson,
} from '../../scripts/e-gates/lib/doctor-core.mjs';
import {
  computeChanges, redactDeep, collectSecretValues, buildPack, getAtPointer, setAtPointer,
  deleteAtPointer, applyChanges, scanProviderCandidates, renderRestoreScript, REDACTED,
} from '../../scripts/e-gates/lib/pack-core.mjs';
import { runPreflight, renderPreflightTable } from '../../scripts/e-gates/preflight.mjs';
import {
  summarizeResponses, collectAuditEvidence, renderObserved, mockAttemptsOf,
  renderManualSteps, renderCellList, runCell, executeTraffic, resolveGatewayEntry,
} from '../../scripts/e-gates/e11-cell.mjs';
import { resolveProviderPath, writePack } from '../../scripts/e-gates/m3-m8-pack.mjs';

/* ================================================================
 * 1) 八格矩阵（执行单 §1 表格逐格对照）
 * ================================================================ */

test('矩阵：恰 8 格、格号 1..8 连续、key 唯一', () => {
  assert.equal(E11_CELLS.length, 8);
  assert.deepEqual(E11_CELLS.map((c) => c.id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(new Set(E11_CELLS.map((c) => c.key)).size, 8);
  for (const c of E11_CELLS) {
    assert.equal(cellById(c.id), c, `cellById(${c.id}) 应取回同一格`);
    assert.ok(c.injection.length > 0);
    assert.ok(c.manualSteps.length > 0, '每格必带 dsh 侧人工观察步骤');
    assert.ok(c.traffic && c.traffic.kind, '每格必带自动驱动计划');
  }
});

test('格 1：mock --hang-rate 1.0 + admissionTimeoutMs=5000 → 503 QUEUE_TIMEOUT（执行单行 1）', () => {
  const c = cellById(1);
  assert.deepEqual(c.mockArgs, ['--hang-rate', '1.0']);
  assert.equal(c.gatewayOverrides.gateway.admissionTimeoutMs, 5000);
  assert.equal(c.expected.http, 503);
  assert.equal(c.expected.code, 'QUEUE_TIMEOUT');
  assert.match(c.expected.specialAssert, /回声|echo/);
  assert.equal(c.traffic.kind, 'echo-resend');
});

test('格 2：深队列全 hang（并发 2 / admission 5s / T1 60s）→ 503 ADMISSION_TIMEOUT + Retry-After（行 2；高-2 批「race 交还调度核裁决」已落地，恢复原契约行）', () => {
  const c = cellById(2);
  assert.deepEqual(c.mockArgs, ['--hang-rate', '1.0']);
  assert.equal(c.gatewayOverrides.gateway.concurrency, 2);
  assert.equal(c.gatewayOverrides.gateway.admissionTimeoutMs, 5000);
  // 高-2 批（queueHardCapMs）：准入 race 不再先杀，深队列成员的自适应 deadline
  // 估计越 T1（60s）→ 调度核 watchdog 出 ADMISSION_TIMEOUT（队首豁免窗内件可能
  // 先收 QUEUE_TIMEOUT——两码同族，主判据恢复 ADMISSION_TIMEOUT）。
  assert.equal(c.gatewayOverrides.gateway.queueHardCapMs, 60000);
  assert.equal(c.expected.http, 503);
  assert.equal(c.expected.code, 'ADMISSION_TIMEOUT');
  assert.match(c.expected.specialAssert, /Retry-After/);
  assert.ok(c.traffic.fanout >= 8, '深队列需多请求并发');
});

test('格 3：打满 queueMax(64) 再发 1 条 → 429 BACKPRESSURE 无放大（行 3）', () => {
  const c = cellById(3);
  assert.deepEqual(c.mockArgs, ['--hang-rate', '1.0']);
  assert.equal(c.gatewayOverrides.gateway.concurrency, 1, '并发 1：首条占槽、其余排队');
  assert.equal(c.traffic.fillFanout, 65, '1 在途 + 64 排满（queueMax=64，src/kernel/scheduler.ts 结构性上限）');
  assert.equal(c.traffic.queueWaitTarget, 64);
  assert.equal(c.expected.http, 429);
  assert.equal(c.expected.code, 'BACKPRESSURE');
  assert.match(c.expected.specialAssert, /无放大/);
});

test('格 4：mock --fail-rate 0.8 熔断 open（窗 10s / openMs 15s / gate1=1）→ 503 QUEUE_TIMEOUT（行 4；判据修正 2026-10-21：§5.7 定版「open 排队不转发」）', () => {
  const c = cellById(4);
  assert.deepEqual(c.mockArgs, ['--fail-rate', '0.8']);
  assert.equal(c.gatewayOverrides.circuit.windowMs, 10000);
  assert.equal(c.gatewayOverrides.circuit.openMs, 15000);
  assert.equal(c.gatewayOverrides.circuit.failRatio, 0.5);
  assert.equal(c.gatewayOverrides.retry.gate1MaxAttempts, 1, 'gate1=1 让每请求快速失败入窗');
  assert.equal(c.expected.http, 503);
  // §5.7 定版：open 期间排队不转发（E3-d「open 期间排队不转发而非 503 砸脸」）——
  // CIRCUIT_OPEN 契约行准入路径不可达（全树无 throw 点），open 态排队者由 admission
  // 预算收成 QUEUE_TIMEOUT；死契约行回收/取舍归高-2 关联批仲裁。
  assert.equal(c.expected.code, 'QUEUE_TIMEOUT');
  assert.match(c.expected.specialAssert, /open 窗内.*≈0|≈0/);
  assert.equal(c.traffic.kind, 'trip-circuit');
});

test('格 5：admin/drain 后探针（drainMs=20s、慢请求占在途）→ 503 DRAIN + Retry-After ≥ 剩余排水秒数（行 5）', () => {
  const c = cellById(5);
  assert.deepEqual(c.mockArgs, ['--latency-ms', '8000'], '慢请求占住在途，排水不提前收摊');
  assert.equal(c.gatewayOverrides.gateway.drainMs, 20000);
  assert.equal(c.expected.code, 'DRAIN');
  assert.match(c.expected.specialAssert, /剩余排水/);
  assert.equal(c.traffic.kind, 'drain-probe');
});

test('格 6：mock capacity 429 + absorb429Max 用尽 → 429 透传 + Retry-After（行 6）', () => {
  const c = cellById(6);
  assert.deepEqual(c.mockArgs, ['--capacity', '1']);
  assert.equal(c.gatewayOverrides.retry.absorb429Max, 1);
  assert.equal(c.expected.http, 429);
  assert.equal(c.expected.code, null, '上游 429 透传形态：无 X-AgentOS-Error 码头');
  assert.match(c.expected.specialAssert, /429_ABSORB/);
  assert.equal(c.traffic.fanout, 3);
});

test('格 7：mock --fail-rate 1.0 → 末个上游 5xx 原样透传（2026-10-15 定版），总尝试 ≤6（行 7）', () => {
  const c = cellById(7);
  assert.deepEqual(c.mockArgs, ['--fail-rate', '1.0']);
  assert.equal(c.gatewayOverrides.retry.gate1MaxAttempts, 3);
  assert.equal(c.gatewayOverrides.retry.maxTotalAttempts, 6);
  assert.equal(c.expected.http, 500);
  assert.equal(c.expected.code, null, '返回形态定版：透传无 X-AgentOS-Error 码头');
  assert.match(c.expected.specialAssert, /≤6/);
  assert.match(c.expected.dshBehavior, /不终结会话/);
});

test('格 8：持续 QUEUE_TIMEOUT 循环（准入 2s + 重发链硬顶 6）→ 503 循环（行 8，R2 口径）', () => {
  const c = cellById(8);
  assert.deepEqual(c.mockArgs, ['--hang-rate', '1.0']);
  assert.equal(c.gatewayOverrides.gateway.admissionTimeoutMs, 2000);
  assert.equal(c.traffic.kind, 'resend-cap');
  assert.equal(c.traffic.maxTotalAttempts, 6, 'R2：QUEUE_TIMEOUT 重发计入同一 ≤6 上限');
  assert.equal(c.expected.code, 'QUEUE_TIMEOUT');
});

test('矩阵不变量：每格 deadline ≥ admission、gate1 ≤ maxTotal ≤ 6（normalizeConfig §5.12/§5.2 机检的镜像断言）', () => {
  for (const c of E11_CELLS) {
    const cfg = gatewayConfigFor(c, { port: 8397, logDir: 'x' });
    assert.ok(cfg.gateway.queueHardCapMs >= cfg.gateway.admissionTimeoutMs, `cell ${c.id}: queueHardCapMs ≥ admissionTimeoutMs`);
    assert.ok(cfg.retry.maxTotalAttempts <= 6, `cell ${c.id}: 总尝试 ≤6`);
    assert.ok(cfg.retry.gate1MaxAttempts >= 1 && cfg.retry.gate1MaxAttempts <= cfg.retry.maxTotalAttempts, `cell ${c.id}: gate1 界内`);
    assert.ok(cfg.retry.absorb429Max >= 0);
    assert.equal(cfg.upstreams['glm-main'].baseUrl, 'http://127.0.0.1:9001', 'mock 形态 baseUrl');
    assert.ok(cfg.upstreams['glm-main'].apiKey, '内联 key：装配不依赖环境变量（§14.2 env 缺失会拒启用）');
  }
});

test('矩阵：预期码与执行单 §1「网关错误」列逐格一致', () => {
  const expect = {
    1: [503, 'QUEUE_TIMEOUT'],
    2: [503, 'ADMISSION_TIMEOUT'],
    3: [429, 'BACKPRESSURE'],
    4: [503, 'QUEUE_TIMEOUT'],
    5: [503, 'DRAIN'],
    6: [429, null],
    7: [500, null],
    8: [503, 'QUEUE_TIMEOUT'],
  };
  for (const c of E11_CELLS) {
    assert.deepEqual([c.expected.http, c.expected.code], expect[c.id], `cell ${c.id} 预期码`);
  }
});

test('gatewayConfigFor：深合并只动覆盖路径，基座其余字段原样', () => {
  const cfg = gatewayConfigFor(cellById(5), { port: 8600, logDir: 'L' });
  assert.equal(cfg.port, 8600);
  assert.equal(cfg.logDir, 'L');
  assert.equal(cfg.adminToken, baseGatewayConfig().adminToken, 'cell 5 drain 需要固定 adminToken');
  assert.equal(cfg.gateway.concurrency, 4, '未覆盖的基座字段不动');
  assert.equal(cfg.gateway.drainMs, 20000, '覆盖字段生效');
  assert.equal(cfg.circuit.openMs, 30000, '基座 circuit 缺省不被别的格污染');
});

test('mergeOverrides：嵌套对象深合并、数组与标量整体替换', () => {
  const base = { a: { b: 1, c: 2 }, list: [1, 2], s: 'x' };
  const out = mergeOverrides(base, { a: { b: 9 }, list: [3], s: 'y' });
  assert.deepEqual(out.a, { b: 9, c: 2 });
  assert.deepEqual(out.list, [3]);
  assert.equal(out.s, 'y');
  assert.deepEqual(base.a, { b: 1, c: 2 }, '不改原对象');
});

test('--list 渲染：8 行格摘要 + 通过标准', () => {
  const text = renderCellList();
  for (const c of E11_CELLS) assert.ok(text.includes(cellSummaryLine(c)), `缺 cell ${c.id} 摘要行`);
  assert.match(text, /8\/8/);
  assert.match(text, /≤6/);
});

/* ================================================================
 * 2) worksheet 渲染与追加
 * ================================================================ */

test('worksheet：空内容建头（标题 + 列名 + 分隔行 + 首行）', () => {
  const out = renderAppend('', { timestamp: '2026-10-15T00:00:00Z', cellId: 1, gatewayCode: '503 QUEUE_TIMEOUT ×2', observed: '观察', mockAttempts: 3 });
  const lines = out.split('\n');
  assert.ok(lines[0].startsWith('# E11 八格装配记录'));
  assert.deepEqual(lines.slice(2, 4), worksheetHeaderRows());
  assert.match(lines[4], /^\| 2026-10-15T00:00:00Z \| cell-1 \|/);
});

test('worksheet：已有内容只追加一行（不重写表头）', () => {
  const first = renderAppend(null, { timestamp: 't0', cellId: 2, gatewayCode: 'x', observed: 'y', mockAttempts: 1 });
  const second = renderAppend(first, { timestamp: 't1', cellId: 3, gatewayCode: 'x2', observed: 'y2', mockAttempts: 2 });
  const dataLines = second.trim().split('\n').filter((l) => l.startsWith('|'));
  assert.equal(dataLines.length, 2 + 2, '表头 2 行 + 数据 2 行');
  assert.match(dataLines[3], /cell-3/);
});

test('worksheet：竖线转义、换行压平（表格不破形）', () => {
  const row = renderRow({ timestamp: 't', cellId: 6, gatewayCode: '429 a|b', observed: '行1\n行2|x', mockAttempts: 7 });
  assert.ok(row.includes('429 a\\|b'));
  assert.ok(row.includes('行1；行2\\|x'));
  assert.equal(row.split('\n').length, 1);
  assert.ok(row.includes(PENDING_VERDICT), '判定列恒为待判定（人工纪律）');
});

test('worksheet：appendWorksheet 幂等建头 + 真临时盘读写', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agtm-ws-'));
  const file = join(dir, 'sub', 'e11-worksheet.md');
  const fs = await import('node:fs/promises');
  const r1 = await appendWorksheet(file, { timestamp: 't0', cellId: 1, gatewayCode: 'a', observed: 'b', mockAttempts: 1 }, fs);
  assert.equal(r1.created, true);
  const r2 = await appendWorksheet(file, { timestamp: 't1', cellId: 2, gatewayCode: 'c', observed: 'd', mockAttempts: 2 }, fs);
  assert.equal(r2.created, false);
  const text = await readFile(file, 'utf8');
  assert.equal(text.trim().split('\n').filter((l) => l.startsWith('|')).length, 4);
  assert.ok(!text.includes('﻿'), 'UTF-8 无 BOM');
});

/* ================================================================
 * 3) E14 doctor 判定（fake fetch）
 * ================================================================ */

/** 极简 fake fetch：路由表 url→(init)=>{status,body,headers}。 */
function fakeFetch(routes) {
  return async (url, init = {}) => {
    for (const [match, handler] of routes) {
      if (typeof match === 'string' ? url.startsWith(match) : match.test(url)) {
        const r = await handler(init, url);
        return {
          status: r.status,
          headers: new Map(Object.entries(r.headers ?? {})),
          json: async () => r.body,
        };
      }
    }
    return { status: 404, headers: new Map(), json: async () => ({}) };
  };
}

const OK_STATUS_BODY = {
  ok: true, plugin: 'dsh-plugin-agentos', version: '0.11.0',
  // v0.11 中批⑪：/agentos/status 恒回显 doctor.toolNames（注册清单）。
  doctor: { toolNames: [...AGENTOS_KNOWN_TOOLS] },
  subsystems: { sentinel: { mounted: true, active: [], alerts: 0 } },
};

test('doctor：全绿形态（status ok / tasks 匿名 401 带 token 200 / stats 有 glm-main）→ pass', async () => {
  const f = fakeFetch([
    ['http://x/agentos/status', () => ({ status: 200, body: OK_STATUS_BODY })],
    ['http://x/agentos/tasks', (init) => ({ status: init.headers?.authorization ? 200 : 401, body: init.headers?.authorization ? { ok: true } : { ok: false } })],
    ['http://x/scheduler/stats', () => ({ status: 200, body: { scheduler: { upstreams: { 'glm-main': { busy: 0 } } } } })],
  ]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: 'tok' });
  assert.equal(pass, true);
  assert.equal(rows.filter((r) => r.status === 'PASS').length, rows.length);
  const d2 = rows.find((r) => r.id === 'D2');
  assert.match(d2.detail, /401/);
  assert.match(d2.detail, /200/);
});

test('doctor：status 不可达 → D1 FAIL 且 D1b SKIP，整体 FAIL', async () => {
  const f = fakeFetch([]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: '' });
  assert.equal(pass, false);
  assert.equal(rows.find((r) => r.id === 'D1').status, 'FAIL');
  assert.equal(rows.find((r) => r.id === 'D1b').status, 'SKIP');
});

// ---- v0.11 中批⑪：D1b 消费 status 的 doctor.toolNames 视图（去退化）----

test('⑪ D1b：status 回显 doctor.toolNames（注册清单）→ 真核对 PASS', async () => {
  const body = { ...OK_STATUS_BODY, doctor: { toolNames: [...AGENTOS_KNOWN_TOOLS] } };
  const f = fakeFetch([
    ['http://x/agentos/status', () => ({ status: 200, body })],
    ['http://x/agentos/tasks', () => ({ status: 401, body: {} })],
    ['http://x/scheduler/stats', () => ({ status: 200, body: { upstreams: { 'glm-main': {} } } })],
  ]);
  const { rows } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: 't' });
  const d1b = rows.find((r) => r.id === 'D1b');
  assert.equal(d1b.status, 'PASS');
  assert.match(d1b.detail, /11 件，零重名零相撞/);
});

test('⑪ D1b：视图缺席（退化常真断言已去除）→ FAIL（矩阵漂移：旧版本挂载副本）', async () => {
  const body = { ok: true, plugin: 'dsh-plugin-agentos', version: '0.10.1', subsystems: {} }; // 无 doctor 视图
  const f = fakeFetch([
    ['http://x/agentos/status', () => ({ status: 200, body })],
    ['http://x/agentos/tasks', () => ({ status: 401, body: {} })],
    ['http://x/scheduler/stats', () => ({ status: 200, body: { upstreams: { 'glm-main': {} } } })],
  ]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: 't' });
  const d1b = rows.find((r) => r.id === 'D1b');
  assert.equal(d1b.status, 'FAIL');
  assert.match(d1b.detail, /矩阵漂移|toolNames/);
  assert.equal(pass, false);
});

test('doctor：doctor 视图回显工具名且重名 → D1b FAIL（duplicate）', async () => {
  const body = { ...OK_STATUS_BODY, doctor: { toolNames: ['mem_alloc', 'mem_alloc', 'other_tool'] } };
  const f = fakeFetch([
    ['http://x/agentos/status', () => ({ status: 200, body })],
    ['http://x/agentos/tasks', (init) => ({ status: init.headers?.authorization ? 200 : 401, body: {} })],
    ['http://x/scheduler/stats', () => ({ status: 200, body: { upstreams: { 'glm-main': {} } } })],
  ]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: 't' });
  const d1b = rows.find((r) => r.id === 'D1b');
  assert.equal(d1b.status, 'FAIL');
  assert.match(d1b.detail, /duplicate:mem_alloc/);
  assert.equal(pass, false);
});

test('⑪ 视图与已知名单交叉：注册漂移（缺件）→ missing；自回显全名单 → 零冲突', () => {
  // v0.11 中批⑪口径：视图 = 插件自身注册清单回显，旧 collision 判据移除；
  // 交叉检测改为「已知名单未出现在视图 = missing（注册漂移）」。
  const conflicts = collectToolNameConflicts(['console_run', 'foreign_tool'], AGENTOS_KNOWN_TOOLS);
  assert.ok(conflicts.some((c) => c.kind === 'missing' && c.name === 'mem_alloc'));
  assert.ok(!conflicts.some((c) => c.kind === 'collision'), 'collision 判据已移除');
  assert.equal(collectToolNameConflicts([...AGENTOS_KNOWN_TOOLS], AGENTOS_KNOWN_TOOLS).length, 0);
});

test('插件已知名单：11 件且内部零重名（mem 九件 + console 两件，tools 工厂名单镜像）', () => {
  assert.equal(AGENTOS_KNOWN_TOOLS.length, 11);
  assert.equal(new Set(AGENTOS_KNOWN_TOOLS).size, 11);
  assert.deepEqual(collectToolNameConflicts(null, AGENTOS_KNOWN_TOOLS), []);
  for (const n of ['mem_alloc', 'mem_read', 'mem_write', 'mem_free', 'mem_persist', 'mem_share', 'release_share', 'mem_gc', 'mem_stat', 'console_run', 'console_status']) {
    assert.ok(AGENTOS_KNOWN_TOOLS.includes(n), n);
  }
});

test('doctor：无 token 且匿名 200 → D2 SKIP（鉴权未启用形态），不判 FAIL', async () => {
  const f = fakeFetch([
    ['http://x/agentos/status', () => ({ status: 200, body: OK_STATUS_BODY })],
    ['http://x/agentos/tasks', () => ({ status: 200, body: { ok: true } })],
    ['http://x/scheduler/stats', () => ({ status: 200, body: { upstreams: { 'glm-main': {} } } })],
  ]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: '' });
  assert.equal(rows.find((r) => r.id === 'D2').status, 'SKIP');
  assert.equal(pass, true);
});

test('doctor：双基址（2026-10-21 真机修正）——D1/D2 走 base、D3 走 gatewayBase，互不串门', async () => {
  const f = fakeFetch([
    ['http://gui/agentos/status', () => ({ status: 200, body: OK_STATUS_BODY })],
    ['http://gui/agentos/tasks', (init) => ({ status: init.headers?.authorization ? 200 : 401, body: {} })],
    ['http://gw/scheduler/stats', () => ({ status: 200, body: { upstreams: { 'glm-main': {} } } })],
    // 反向陷阱：gui 上若有 /scheduler/stats 也必须不被采用（D3 只认 gatewayBase）
    ['http://gui/scheduler/stats', () => ({ status: 200, body: { upstreams: { trap: {} } } })],
  ]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://gui', gatewayBase: 'http://gw', token: 'tok' });
  assert.equal(pass, true);
  assert.equal(rows.find((r) => r.id === 'D3').status, 'PASS');
});

test('doctor：taskmgr 鉴权未启用（status 自报 auth:false）→ D2 SKIP 并注明设计允许，不判 FAIL', async () => {
  const body = { ...OK_STATUS_BODY, subsystems: { ...OK_STATUS_BODY.subsystems, taskmgr: { mounted: true, auth: false, reds: 0 } } };
  const f = fakeFetch([
    ['http://x/agentos/status', () => ({ status: 200, body })],
    ['http://x/agentos/tasks', () => ({ status: 200, body: { ok: true } })],
    ['http://x/scheduler/stats', () => ({ status: 200, body: { upstreams: { 'glm-main': {} } } })],
  ]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: 'whatever' });
  const d2 = rows.find((r) => r.id === 'D2');
  assert.equal(d2.status, 'SKIP');
  assert.match(d2.detail, /鉴权未启用/);
  assert.equal(pass, true);
});

test('doctor：taskmgr 鉴权启用（auth:true）但匿名 200 → D2 FAIL（闸门失效不是 SKIP）', async () => {
  const body = { ...OK_STATUS_BODY, subsystems: { ...OK_STATUS_BODY.subsystems, taskmgr: { mounted: true, auth: true, reds: 0 } } };
  const f = fakeFetch([
    ['http://x/agentos/status', () => ({ status: 200, body })],
    ['http://x/agentos/tasks', () => ({ status: 200, body: { ok: true } })],
    ['http://x/scheduler/stats', () => ({ status: 200, body: { upstreams: { 'glm-main': {} } } })],
  ]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: 't' });
  assert.equal(rows.find((r) => r.id === 'D2').status, 'FAIL');
  assert.equal(pass, false);
});

test('doctor：stats 缺 glm-main → D3 FAIL 并点名实际 keys', async () => {
  const f = fakeFetch([
    ['http://x/agentos/status', () => ({ status: 200, body: OK_STATUS_BODY })],
    ['http://x/agentos/tasks', (init) => ({ status: init.headers?.authorization ? 200 : 401, body: {} })],
    ['http://x/scheduler/stats', () => ({ status: 200, body: { scheduler: { upstreams: { 'other': {} } } } })],
  ]);
  const { rows, pass } = await runDoctor({ fetchImpl: f, base: 'http://x', gatewayBase: 'http://x', token: 't' });
  const d3 = rows.find((r) => r.id === 'D3');
  assert.equal(d3.status, 'FAIL');
  assert.match(d3.detail, /other/);
  assert.equal(pass, false);
});

test('extractToolNameView：string[] / {name}[] / 约定位置缺席 → null；renderDoctorTable 三态符号', async () => {
  assert.deepEqual(extractToolNameView({ doctor: { toolNames: ['a', 'b'] } }), ['a', 'b']);
  assert.deepEqual(extractToolNameView({ tools: [{ name: 'a' }, { name: 'b' }] }), ['a', 'b']);
  assert.equal(extractToolNameView({ subsystems: { doctor: { tools: 'nope' } } }), null);
  assert.equal(extractToolNameView({ hello: 1 }), null);
  const table = renderDoctorTable([
    { id: 'D1', title: 't', status: 'PASS', detail: 'd' },
    { id: 'D2', title: 't', status: 'FAIL', detail: 'd' },
    { id: 'D3', title: 't', status: 'SKIP', detail: 'd' },
  ]);
  assert.match(table, /✅ \[D1\]/);
  assert.match(table, /❌ \[D2\]/);
  assert.match(table, /⏭ \[D3\]/);
  assert.match(renderDoctorTable([], { pass: true }), /PASS/);
});

test('fetchJson：网络异常收敛为 { ok:false }（不抛出），非 JSON body → null', async () => {
  const bad = await fetchJson(async () => { throw new Error('boom'); }, 'http://x');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /boom/);
  const nonJson = await fetchJson(async () => ({ status: 204, json: async () => { throw new Error('no body'); } }), 'http://x');
  assert.equal(nonJson.ok, true);
  assert.equal(nonJson.status, 204);
  assert.equal(nonJson.body, null);
});

/* ================================================================
 * 4) M3/M8 切换包（临时目录 + 脱敏）
 * ================================================================ */

const SAMPLE_PROVIDER = {
  name: 'glm',
  baseURL: 'https://open.bigmodel.cn/api/paas/v4',
  apiKey: 'sk-SUPER-SECRET-KEY-0123456789abcdef',
  retryPolicy: { mode: 'normal', maxRetries: 5, initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.2 },
  nested: { token: 'tok-abcdef123456', keep: 'plain' },
};

test('computeChanges：三件同改（baseURL→网关 / maxRetries→1 / maxDelayMs→35000）逐字段 before/after', () => {
  const { changes, unchanged, targetUrl } = computeChanges(SAMPLE_PROVIDER, { gatewayBase: 'http://127.0.0.1:8391', upstream: 'glm-main' });
  assert.equal(targetUrl, 'http://127.0.0.1:8391/glm-main/v1');
  const byPointer = Object.fromEntries(changes.map((c) => [c.pointer, c]));
  assert.equal(byPointer['baseURL'].before, 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(byPointer['baseURL'].after, 'http://127.0.0.1:8391/glm-main/v1');
  assert.equal(byPointer['retryPolicy.maxRetries'].before, 5);
  assert.equal(byPointer['retryPolicy.maxRetries'].after, 1);
  assert.equal(byPointer['retryPolicy.maxDelayMs'].before, 10000);
  assert.equal(byPointer['retryPolicy.maxDelayMs'].after, 35000);
  assert.equal(changes.length, 3);
  assert.deepEqual(unchanged, []);
});

test('computeChanges：已满足项跳过（maxRetries=1、maxDelayMs≥35000、已指网关）进 unchanged', () => {
  const provider = {
    baseURL: 'http://127.0.0.1:8391/glm-main/v1',
    retryPolicy: { maxRetries: 1, maxDelayMs: 40000 },
  };
  const { changes, unchanged } = computeChanges(provider);
  assert.equal(changes.length, 0);
  assert.equal(unchanged.length, 3);
});

test('computeChanges：缺 retryPolicy 段 → 整段新增条目；缺席字段 hadBefore=false', () => {
  const { changes } = computeChanges({ baseURL: 'https://x' });
  const rp = changes.find((c) => c.pointer === 'retryPolicy');
  assert.ok(rp, '缺段必须有整段新增条目');
  assert.deepEqual(rp.after, { maxRetries: 1, maxDelayMs: 35000 });
  assert.equal(rp.hadBefore, false);
});

test('脱敏：redactDeep 覆盖 apiKey/token 等嵌套字段；collectSecretValues 收集真值；其余字段不动', () => {
  const red = redactDeep(SAMPLE_PROVIDER);
  assert.equal(red.apiKey, REDACTED);
  assert.equal(red.nested.token, REDACTED);
  assert.equal(red.nested.keep, 'plain');
  assert.equal(red.baseURL, SAMPLE_PROVIDER.baseURL);
  const secrets = collectSecretValues(SAMPLE_PROVIDER);
  assert.deepEqual(secrets.sort(), ['sk-SUPER-SECRET-KEY-0123456789abcdef', 'tok-abcdef123456'].sort());
});

test('buildPack：任何产出物不含完整 key 形态（泄漏即抛的正面验证）', () => {
  const pack = buildPack({ original: SAMPLE_PROVIDER, livePath: 'C:/x/provider.json' });
  const all = JSON.stringify({ a: pack.changesJson, b: pack.backup }) + pack.changesMd + pack.restoreScript + JSON.stringify(pack.manifest);
  assert.ok(!all.includes('sk-SUPER-SECRET-KEY-0123456789abcdef'), 'apiKey 泄漏');
  assert.ok(!all.includes('tok-abcdef123456'), 'token 泄漏');
  assert.ok(pack.backup.apiKey === REDACTED);
  assert.match(pack.changesMd, /回滚步骤/);
  assert.match(pack.changesMd, /<redacted>/, 'CHANGES.md 明示 backup 是脱敏件');
  assert.equal(pack.changesJson.changes.length, 3);
});

test('buildPack：泄漏自检真的会拦（手工构造泄漏形态 → 抛错不出包）', () => {
  // 直接把 secret 塞进「会进 diff 输出」的字段里（baseURL 值形同秘密）验证自检路径
  const evil = { baseURL: 'https://host/paas', apiKey: 'sk-super-secret-key-0123456789abcdef' };
  // 常规路径不该抛（apiKey 被脱敏，不进输出）
  assert.doesNotThrow(() => buildPack({ original: evil, livePath: 'x' }));
  // 泄漏路径：同一秘密串同时挂在 key 字段与非 key 输出字段（baseURL 会原样进
  // changes.json 的 before）→ 泄漏自检必须拦下整包
  const leaky = { baseURL: 'sk-super-secret-key-0123456789abcdef', apiKey: 'sk-super-secret-key-0123456789abcdef' };
  assert.throws(() => buildPack({ original: leaky, livePath: 'x' }), /secret leak/);
});

test('pointer 工具：get/set/delete 三件套（含中段缺席建链与缺席删除 no-op）', () => {
  const obj = { a: { b: 1 } };
  assert.equal(getAtPointer(obj, 'a.b'), 1);
  assert.equal(getAtPointer(obj, 'a.x.y'), undefined);
  const withNew = setAtPointer(obj, 'x.y.z', 5);
  assert.equal(getAtPointer(withNew, 'x.y.z'), 5);
  assert.equal(getAtPointer(obj, 'x'), undefined, '原对象不动');
  const removed = deleteAtPointer(withNew, 'x.y.z');
  assert.equal(getAtPointer(removed, 'x.y.z'), undefined, '叶字段被删');
  assert.deepEqual(getAtPointer(removed, 'x.y'), {}, '父链保留（删叶不塌链）');
  const noop = deleteAtPointer(obj, 'q.r.s');
  assert.deepEqual(noop, obj);
});

test('applyChanges：按变更集产出改后配置（与 changes.json 的 after 逐项一致）', () => {
  const { changes } = computeChanges(SAMPLE_PROVIDER);
  const after = applyChanges(SAMPLE_PROVIDER, changes);
  assert.equal(after.baseURL, 'http://127.0.0.1:8391/glm-main/v1');
  assert.equal(after.retryPolicy.maxRetries, 1);
  assert.equal(after.retryPolicy.maxDelayMs, 35000);
  assert.equal(after.apiKey, SAMPLE_PROVIDER.apiKey, '不动 key（改后形态也只在内存，不落盘）');
  assert.equal(after.retryPolicy.mode, 'normal', '同段其余字段保留');
});

test('restore.mjs 生成件：字段级还原语义静态断言（manifest 驱动、hadBefore 删字段、--force、冲突检测）', () => {
  const script = renderRestoreScript();
  assert.match(script, /manifest\.json/);
  assert.match(script, /hadBefore/);
  assert.match(script, /--force/);
  assert.match(script, /≠ 包内 after/);
  assert.match(script, /entry\.before/, 'hadBefore=true 写回 before');
  assert.match(script, /delAt/, 'hadBefore=false 删字段');
  assert.match(script, /writeFileSync/, 'UTF-8 写回');
  assert.ok(!script.includes('sk-'), '脚本本身无秘密');
});

test('pack 落盘：writePack 五件套齐全 + manifest entries 镜像 changes（临时目录）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agtm-pack-'));
  const pack = buildPack({ original: SAMPLE_PROVIDER, livePath: join(dir, 'live-provider.json'), now: '2026-10-15T00:00:00.000Z' });
  const files = await writePack(pack, dir);
  assert.equal(files.length, 5);
  for (const f of files) await readFile(f, 'utf8'); // 全部可读
  const manifest = JSON.parse(await readFile(join(dir, 'rollback', 'manifest.json'), 'utf8'));
  assert.equal(manifest.entries.length, pack.changesJson.changes.length);
  assert.deepEqual(manifest.entries.map((e) => e.pointer), pack.changesJson.changes.map((c) => c.pointer));
  const backup = JSON.parse(await readFile(join(dir, 'rollback', 'backup.json'), 'utf8'));
  assert.equal(backup.apiKey, REDACTED);
});

test('scanProviderCandidates：命中含 baseURL 的 json、跳过 node_modules 与非 json（临时树）', async () => {
  const fs = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'agtm-scan-'));
  await mkdir(join(root, 'profiles', 'desktop', 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(root, 'profiles', 'desktop', 'provider.json'), JSON.stringify({ baseURL: 'https://x' }), 'utf8');
  await writeFile(join(root, 'profiles', 'desktop', 'node_modules', 'pkg', 'index.json'), JSON.stringify({ baseURL: 'https://y' }), 'utf8');
  await writeFile(join(root, 'profiles', 'desktop', 'note.txt'), 'baseURL: nope', 'utf8');
  await writeFile(join(root, 'profiles', 'desktop', 'plain.json'), JSON.stringify({ hello: 1 }), 'utf8');
  const hits = await scanProviderCandidates(root, { fsImpl: fs });
  assert.equal(hits.length, 1);
  assert.match(hits[0], /provider\.json$/);
});

test('resolveProviderPath：数字序号取候选、缺路径/越界报错', async () => {
  const byIdx = await resolveProviderPath('2', ['a.json', 'b.json']);
  assert.equal(byIdx.path, 'b.json');
  const oob = await resolveProviderPath('9', ['a.json']);
  assert.equal(oob.path, null);
  assert.match(oob.error, /超出候选列表/);
  const missing = await resolveProviderPath('Z:/no/such/file.json', []);
  assert.equal(missing.path, null);
  assert.match(missing.error, /不存在/);
});

/* ================================================================
 * 5) preflight（fake fs / fetch / env）
 * ================================================================ */

/** 造一个「挂载副本齐备」的假 profile 树 + 假仓库（真临时盘）。 */
async function makePreflightFixture({ mountVersion = '0.7.0', withClient = true, patchDiff = false } = {}) {
  const fs = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'agtm-pf-'));
  const repo = join(root, 'repo');
  const profile = join(root, 'profile');
  const mount = join(profile, 'node_modules', 'dsh-plugin-agentos');
  await mkdir(join(repo, 'scripts'), { recursive: true });
  await mkdir(join(mount, 'lib'), { recursive: true });
  await writeFile(join(repo, 'VERSION'), '0.7.0\n', 'utf8');
  const patch = '# patch content\n- insert:\n    - id: dsh-plugin-agentos\n';
  await writeFile(join(repo, 'cordis.patch.yml'), patch, 'utf8');
  await writeFile(join(mount, 'cordis.patch.yml'), patchDiff ? patch + '# drift\n' : patch, 'utf8');
  await writeFile(join(mount, 'package.json'), JSON.stringify({ name: 'dsh-plugin-agentos', version: mountVersion }), 'utf8');
  if (withClient) await writeFile(join(mount, 'lib', 'client.js'), '// client half\n', 'utf8');
  await writeFile(join(root, 'mock-upstream.mjs'), '#!/usr/bin/env node\n', 'utf8');
  return { fs, root, repo, profile, mockPath: join(root, 'mock-upstream.mjs') };
}

const HEALTH_OK_FETCH = () => async (url) => {
  if (url.endsWith('/__agentos/health')) {
    return { status: 200, headers: new Map(), json: async () => ({ ok: true, plugin: 'dsh-plugin-agentos', version: '0.7.0' }) };
  }
  return { status: 404, headers: new Map(), json: async () => ({}) };
};

test('preflight：全绿形态（挂载四连 + 上游 key 引用 + 8391 在位 + mock 在位）→ PASS', async () => {
  const fx = await makePreflightFixture();
  const { rows, pass } = await runPreflight({
    fsImpl: fx.fs, fetchImpl: HEALTH_OK_FETCH(), env: { ZAI_CODING_CN_API_KEY: 'sk-...' },
    profileDir: fx.profile, repoRoot: fx.repo, mockPath: fx.mockPath,
  });
  assert.equal(pass, true);
  assert.equal(rows.filter((r) => r.status === 'PASS').length, rows.length);
  const detail = rows.map((r) => r.detail).join('\n');
  assert.ok(!detail.includes('sk-...'), 'GLM key 值绝不回显');
});

test('preflight：版本漂移 / 缺 lib/client.js / patch 漂移 → 三 FAIL（pass=false）', async () => {
  const fx = await makePreflightFixture({ mountVersion: '0.6.9', withClient: false, patchDiff: true });
  const { rows, pass } = await runPreflight({
    fsImpl: fx.fs, fetchImpl: HEALTH_OK_FETCH(), env: {}, env2: undefined,
    homedir: fx.root,
    profileDir: fx.profile, repoRoot: fx.repo, mockPath: fx.mockPath,
  });
  assert.equal(pass, false);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId.P1a.status, 'FAIL');
  assert.equal(byId.P1b.status, 'FAIL');
  assert.equal(byId.P1c.status, 'FAIL');
  assert.match(byId.P1b.title, /E13/);
  assert.match(byId.P1b.detail, /client\.js/);
});

test('preflight：8391 无应答 → SKIP + 启动顺序提示；应答方非本插件 → FAIL', async () => {
  const downFx = await makePreflightFixture();
  const down = await runPreflight({
    fsImpl: downFx.fs, fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, env: {},
    homedir: downFx.root,
    profileDir: downFx.profile, repoRoot: downFx.repo, mockPath: downFx.mockPath,
  });
  const p3down = down.rows.find((r) => r.id === 'P3');
  assert.equal(p3down.status, 'SKIP');
  assert.match(p3down.detail, /启动顺序/);
  assert.equal(down.pass, true, 'desktop 未起是常态，SKIP 不判死');

  const foreignFx = await makePreflightFixture();
  const foreign = await runPreflight({
    fsImpl: foreignFx.fs,
    fetchImpl: async (url) => url.endsWith('/__agentos/health')
      ? { status: 200, headers: new Map(), json: async () => ({ ok: true, plugin: 'someone-else' }) }
      : { status: 404, headers: new Map(), json: async () => ({}) },
    env: {}, homedir: foreignFx.root, profileDir: foreignFx.profile, repoRoot: foreignFx.repo, mockPath: foreignFx.mockPath,
  });
  assert.equal(foreign.rows.find((r) => r.id === 'P3').status, 'FAIL');
  assert.equal(foreign.pass, false);
});

test('preflight：无 mock → P4 FAIL；上游 key 引用缺席 → P2 SKIP（mock 八格不受影响）；渲染表含全部行', async () => {
  const fx = await makePreflightFixture();
  const { rows, pass } = await runPreflight({
    fsImpl: fx.fs, fetchImpl: HEALTH_OK_FETCH(), env: {}, homedir: fx.root,
    profileDir: fx.profile, repoRoot: fx.repo, mockPath: join(fx.repo, 'no-such-mock.mjs'),
  });
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId.P4.status, 'FAIL');
  assert.equal(byId.P2.status, 'SKIP');
  assert.equal(pass, false);
  const text = renderPreflightTable(rows, { pass, profileDir: fx.profile });
  for (const id of ['P1a', 'P1b', 'P1c', 'P2', 'P3', 'P4']) assert.ok(text.includes(`[${id}]`), id);
  assert.match(text, /FAIL（先修/);
});

/* ================================================================
 * 6) e11-cell 纯逻辑 + 装配编排（fake spawn/fetch，收割注入）
 * ================================================================ */

test('summarizeResponses：按「状态 码」分组计数；透传无码头单独标注', () => {
  assert.equal(summarizeResponses([]), '(无响应)');
  const s = summarizeResponses([
    { status: 503, code: 'QUEUE_TIMEOUT' },
    { status: 503, code: 'QUEUE_TIMEOUT' },
    { status: 429, code: null },
  ]);
  assert.match(s, /503 QUEUE_TIMEOUT ×2/);
  assert.match(s, /429 \(透传无码头\) ×1/);
});

test('collectAuditEvidence：REQUEST outcome 计数 / 429_ABSORB / circuit 迁移 / distinct 指纹 / 坏行容忍', () => {
  const lines = [
    JSON.stringify({ event: 'REQUEST', outcome: 'QUEUE_TIMEOUT', identity: 'ext:aa' }),
    JSON.stringify({ event: 'REQUEST', outcome: 'QUEUE_TIMEOUT', identity: 'ext:aa' }),
    JSON.stringify({ event: 'REQUEST', outcome: 'BACKPRESSURE', identity: 'ext:bb' }),
    JSON.stringify({ event: '429_ABSORB', attempt: 1 }),
    JSON.stringify({ event: 'circuit', from: 'closed', to: 'open' }),
    '半行{"event":',
    'not json',
  ];
  const ev = collectAuditEvidence(lines);
  assert.deepEqual(ev.outcomeCounts, { QUEUE_TIMEOUT: 2, BACKPRESSURE: 1 });
  assert.equal(ev.absorb429, 1);
  assert.deepEqual(ev.circuit, ['closed→open']);
  assert.deepEqual(ev.queueTimeoutIdentities, ['ext:aa']);
  assert.equal(ev.unparsedLines, 2);
});

test('renderObserved / mockAttemptsOf：received 优先、billed.requests 兜底、双 null → null', () => {
  const cell = cellById(6);
  const observed = renderObserved({
    cell,
    responses: [{ status: 429, code: null, retryAfter: '0.2' }],
    evidence: collectAuditEvidence([JSON.stringify({ event: '429_ABSORB', attempt: 1 })]),
    mockStats: { counters: { received: 4 } },
  });
  assert.match(observed, /429/);
  assert.match(observed, /429_ABSORB×1/);
  assert.match(observed, /received=4/);
  assert.equal(mockAttemptsOf({ counters: { received: 9 } }), 9);
  assert.equal(mockAttemptsOf({ billed: { requests: 7 } }), 7);
  assert.equal(mockAttemptsOf({}), null);
});

test('renderManualSteps：含预期码、特别断言与编号步骤', () => {
  const text = renderManualSteps(cellById(7));
  assert.match(text, /500 \(上游 500 透传\)/);
  assert.match(text, /总尝试 ≤6/);
  assert.match(text, /1\. /);
  assert.match(text, /2\. /);
});

test('runCell：未知格号 → ok:false 带提示', async () => {
  const r = await runCell(99, {});
  assert.equal(r.ok, false);
  assert.match(r.error, /未知格号/);
});

test('resolveGatewayEntry：缺 dist → hint；AGENTOS_DIST 参与候选', async () => {
  const miss = await resolveGatewayEntry({ gatewayArg: undefined, env: {}, fsImpl: { stat: async () => { throw new Error('no'); } } });
  assert.equal(miss.entry, null);
  assert.match(miss.hint, /npm run build|AGENTOS_DIST/);
  const hit = await resolveGatewayEntry({ gatewayArg: 'Z:/definitely/there.js', env: {}, fsImpl: { stat: async (p) => { if (!p.includes('definitely')) throw new Error('no'); } } });
  assert.equal(hit.entry, 'Z:/definitely/there.js');
});

/** fake world：spawn 出「活」子进程、fetch 按 URL 分派（cell 7 形态：单发 502）。 */
function makeCell7World({ auditText = '' } = {}) {
  const spawned = [];
  const reapCalled = { n: 0 };
  const writes = new Map();
  const spawnImpl = (cmd, args, opts) => {
    const child = { pid: 42000 + spawned.length + 1, killed: false, kill() { this.killed = true; }, cmd, args, opts };
    spawned.push(child);
    return child;
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/__stats') return { status: 200, headers: new Map(), json: async () => ({ counters: { received: 3 }, billed: { requests: 3 } }) };
    if (u.pathname === '/__agentos/health') return { status: 200, headers: new Map(), json: async () => ({ ok: true, plugin: 'dsh-plugin-agentos', mode: 'enforce' }) };
    if (u.pathname === '/glm-main/v1/chat/completions') {
      // 定版 2026-10-15：持续 5xx 耗尽 = 末个上游 5xx 原样透传（无码头）
      return { status: 500, headers: new Map(), json: async () => ({ error: { message: 'mock internal error' } }) };
    }
    return { status: 404, headers: new Map(), json: async () => ({}) };
  };
  return {
    spawned, reapCalled, writes,
    deps: {
      spawnImpl, fetchImpl,
      waitEnter: async () => {},
      reap: async () => { reapCalled.n++; for (const c of [...spawned].reverse()) c.kill(); },
      writeText: async (p, text) => { writes.set(p, text); },
      readText: async () => auditText,
      nowIso: () => '2026-10-15T00:00:00.000Z',
      env: {},
    },
  };
}

test('runCell：cell 7 全编排（fake spawn/fetch）→ 单发末个上游 5xx 透传、worksheet 追加、子进程收割', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agtm-cell-'));
  const wsPath = join(dir, 'e11-worksheet.md');
  const world = makeCell7World();
  const result = await runCell(7, {
    ...world.deps,
    opts: {
      runDir: join(dir, 'run'), worksheet: wsPath, noWait: true,
      gateway: 'Z:/fake/dist/gateway/index.js', mockPath: 'Z:/fake/mock-upstream.mjs', mockPort: 9001, port: 8397,
    },
    fsImpl: { stat: async () => { /* 任意路径都存在 */ } },
  });
  assert.equal(result.ok, true, `runCell 失败：${result.error ?? ''}`);
  assert.equal(result.responses.length, 1);
  assert.equal(result.responses[0].status, 500);
  assert.equal(result.responses[0].code, null);
  assert.equal(result.mockStats.counters.received, 3);
  assert.equal(world.spawned.length, 2, '恰起 mock + gateway 两个子进程');
  assert.deepEqual(world.spawned[0].args.slice(0, 3), ['Z:/fake/mock-upstream.mjs', '--port', '9001']);
  assert.deepEqual(world.spawned[0].args.slice(3), ['--fail-rate', '1.0'], '格 7 mock 注入参数');
  assert.ok(world.spawned[1].args.includes('--config'), 'gateway 经临时配置启动');
  const cfg = JSON.parse(world.writes.get(world.spawned[1].args[world.spawned[1].args.indexOf('--config') + 1]));
  assert.equal(cfg.retry.gate1MaxAttempts, 3);
  assert.equal(cfg.port, 8397);
  assert.equal(world.reapCalled.n, 1, '收割恰一次');
  const ws = await readFile(wsPath, 'utf8');
  assert.match(ws, /\| cell-7 \| 500 \(透传无码头\) ×1 \|/);
  assert.match(ws, /⬜ 待判定/);
  assert.match(ws, /received=3/);
});

test('runCell：cell 3 填队探针编排 —— 65 发填充不进记录、探针 429 BACKPRESSURE 恰 1 条', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agtm-cell3-'));
  const spawned = [];
  const spawnImpl = (cmd, args) => { const c = { pid: 43000 + spawned.length, killed: false, kill() { this.killed = true; }, cmd, args }; spawned.push(c); return c; };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/__stats') return { status: 200, headers: new Map(), json: async () => ({ counters: { received: 1 } }) };
    if (u.pathname === '/__agentos/health') return { status: 200, headers: new Map(), json: async () => ({ ok: true }) };
    if (u.pathname === '/scheduler/stats') {
      return {
        status: 200, headers: new Map(),
        json: async () => ({ scheduler: { upstreams: { 'glm-main': { queues: { high: 0, normal: 64, batch: 0 } } } } }),
      };
    }
    if (u.pathname === '/glm-main/v1/chat/completions') {
      return { status: 429, headers: new Map([['x-agentos-error', 'BACKPRESSURE'], ['retry-after', '20']]), json: async () => ({ error: { code: 'BACKPRESSURE' } }) };
    }
    return { status: 404, headers: new Map(), json: async () => ({}) };
  };
  const result = await runCell(3, {
    spawnImpl, fetchImpl,
    waitEnter: async () => {},
    reap: async () => { for (const c of [...spawned].reverse()) c.kill(); },
    writeText: async () => {},
    readText: async () => '',
    nowIso: () => 't0',
    env: {},
    opts: { runDir: join(dir, 'run'), worksheet: join(dir, 'ws.md'), noWait: true, gateway: 'Z:/gw.js', mockPath: 'Z:/mock.mjs' },
    fsImpl: { stat: async () => {} },
  });
  assert.equal(result.ok, true, result.error ?? '');
  assert.equal(result.responses.length, 1, '只有探针进记录');
  assert.equal(result.responses[0].code, 'BACKPRESSURE');
  assert.equal(result.responses[0].retryAfter, '20');
  const ws = await readFile(join(dir, 'ws.md'), 'utf8');
  assert.match(ws, /cell-3 \| 429 BACKPRESSURE ×1/);
});

test('executeTraffic：cell 8 重发链在首个非 QUEUE_TIMEOUT 响应处收敛（≤6 硬顶）', async () => {
  let n = 0;
  const responses = await executeTraffic(cellById(8), {
    baseUrl: 'http://gw', mockBase: 'http://mock', adminToken: 'x', schedulerPath: 'http://gw/scheduler/stats',
    fetchImpl: async () => {
      n++;
      return n <= 3
        ? { status: 503, headers: new Map([['x-agentos-error', 'QUEUE_TIMEOUT']]), json: async () => ({}) }
        : { status: 200, headers: new Map(), json: async () => ({}) };
    },
  });
  assert.equal(responses.length, 4, '第 4 发 200 → 停');
  assert.deepEqual(responses.slice(0, 3).map((r) => r.code), ['QUEUE_TIMEOUT', 'QUEUE_TIMEOUT', 'QUEUE_TIMEOUT']);
  assert.equal(responses[3].code, null);
});

test('executeTraffic：cell 1 回声两连发同 identity、body 逐发不同（避 dedup 窗）', async () => {
  const seen = [];
  const responses = await executeTraffic(cellById(1), {
    baseUrl: 'http://gw', mockBase: 'http://mock', adminToken: 'x', schedulerPath: 'http://gw/scheduler/stats',
    fetchImpl: async (url, init = {}) => {
      seen.push({ identity: init.headers['x-agentos-identity'], body: JSON.parse(init.body).messages[0].content });
      return { status: 503, headers: new Map([['x-agentos-error', 'QUEUE_TIMEOUT']]), json: async () => ({}) };
    },
  });
  assert.equal(responses.length, 2);
  assert.equal(seen[0].identity, seen[1].identity, '同指纹（回声窗）');
  assert.notEqual(seen[0].body, seen[1].body, 'body 不同（dedup 窗 2s < 发送间隔，但双保险）');
});

test('cell 5 drain 流量：drain POST 带 Bearer（adminToken 来自临时配置）', async () => {
  const seen = [];
  const responses = await executeTraffic(cellById(5), {
    baseUrl: 'http://gw', mockBase: 'http://mock', adminToken: 'e11-cell-admin-token', schedulerPath: 'http://gw/scheduler/stats',
    fetchImpl: async (url, init = {}) => {
      seen.push({ url, method: init.method, auth: init.headers?.authorization });
      if (url.endsWith('/drain')) return { status: 202, headers: new Map(), json: async () => ({ status: 'draining' }) };
      return { status: 503, headers: new Map([['x-agentos-error', 'DRAIN'], ['retry-after', '20']]), json: async () => ({}) };
    },
  });
  const drain = seen.find((s) => s.url.endsWith('/drain'));
  assert.equal(drain.method, 'POST');
  assert.equal(drain.auth, 'Bearer e11-cell-admin-token');
  assert.equal(responses[0].code, 'DRAIN');
  assert.ok(responses.some((r) => r.note?.includes('/drain')), 'drain 结果进记录');
});
