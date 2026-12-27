/**
 * persist.test.mjs — 双通道持久化单测（设计书 §6.5/§7.4 → src/execmem/persist.ts）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  文件通道：saveExecution/saveMemory → 盘上 JSON 往返一致（temp+rename 原子写）
 *  2  文件损坏 → 空载 + 响亮忽略行（fail-open，绝不抛）
 *  3  纯内存模式（无 logDir 无领域）：写恒 true（内存库即通道，不误报未封存）
 *  4  领域通道：put 逐键调用；装载优先领域快照
 *  5  领域写被拒 → 文件镜像兜底（durable=true）+ 告警行
 *  6  全通道失败（领域拒 + 文件只读）→ durable=false（§6.5 未封存判定消费）
 *  7  坏记录装载守卫：形状非法逐条跳过 + invalid 行；键与 id 不一致按键对齐
 *
 * 运行：npm run build 后 `node --test "tests/execmem/persist.test.mjs"`。零依赖（临时目录自清理）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExecmemPersistence, EXECPMEM_FILE } from '../../dist/execmem/persist.js';

const tmpDirs = [];
const mkTmp = () => { const d = mkdtempSync(join(tmpdir(), 'execmem-test-')); tmpDirs.push(d); return d; };
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true }) } catch { /* 尽力而为 */ } } });

const recordOf = (id = 'exec-1') => ({
  executionId: id, runId: `run-${id}`, rootSessionId: 'root-1', parentExecutionId: null, level: 3,
  nativeSessionId: null, nativeAgentId: null, originToolCallId: null, taskKind: 'delegate', status: 'queued',
  capabilities: { tools: ['read'] }, purpose: 'p', createdAt: 1, settledAt: null, memoryId: null,
  executionMode: 'L3-session', stopReason: null, outcomeNote: null, memoryUnsealed: false,
});
const nodeOf = (id = 'mem-1') => ({
  memoryId: id, revision: 1, rootSessionId: 'root-1', originExecutionId: 'exec-1', parentMemoryId: null,
  ancestorExecutionIds: ['exec-1'], summary: 's', outcome: 'succeeded', evidenceRefs: [], childrenIndex: [],
  keywords: [], createdAt: 1, settledAt: 2, integrity: { state: 'unverified', checkedAt: null },
});

/** 假领域句柄（StorageDomainHandle 结构面消费子集）。 */
const fakeDomain = (impl = {}) => {
  const puts = [];
  const tables = new Map();
  const tableOf = (name) => {
    if (!tables.has(name)) {
      tables.set(name, {
        get: (k) => impl.data?.[name]?.[k],
        entries: function* () { for (const [k, v] of Object.entries(impl.data?.[name] ?? {})) yield [k, v]; },
        keys: () => Object.keys(impl.data?.[name] ?? {})[Symbol.iterator](),
        size: Object.keys(impl.data?.[name] ?? {}).length,
        put: async (k, v) => { if (impl.rejectPut) throw new Error('put rejected'); puts.push([name, k, v]); },
        delete: async () => true,
      });
    }
    return tables.get(name);
  };
  return { puts, handle: { name: 'agentos_execmem', global: { get: () => null, set: async () => {} }, table: tableOf, close: async () => {} } };
};

test('1 文件通道往返一致', async () => {
  const dir = mkTmp();
  const logs = [];
  const p = createExecmemPersistence({ logDir: dir, domain: null, log: (l) => logs.push(l) });
  assert.equal(p.load().source, 'file');
  assert.equal(await p.saveExecution(recordOf('exec-a')), true);
  assert.equal(await p.saveMemory(nodeOf('mem-a')), true);
  const onDisk = JSON.parse(readFileSync(join(dir, EXECPMEM_FILE), 'utf8'));
  assert.equal(onDisk.executions['exec-a'].purpose, 'p');
  assert.equal(onDisk.memory['mem-a'].summary, 's');
  const p2 = createExecmemPersistence({ logDir: dir, domain: null, log: () => {} });
  const loaded = p2.load();
  assert.equal(loaded.executions.length, 1);
  assert.equal(loaded.memory.length, 1);
  assert.equal(loaded.executions[0].executionId, 'exec-a');
});

test('2 文件损坏 → 空载 + 响亮忽略（不抛）', () => {
  const dir = mkTmp();
  writeFileSync(join(dir, EXECPMEM_FILE), '{ broken json', 'utf8');
  const logs = [];
  const p = createExecmemPersistence({ logDir: dir, domain: null, log: (l) => logs.push(l) });
  const loaded = p.load();
  assert.deepEqual(loaded.executions, []);
  assert.ok(loaded.invalid.length >= 1);
});

test('3 纯内存模式：写恒 true（不误报未封存）', async () => {
  const logs = [];
  const p = createExecmemPersistence({ logDir: undefined, domain: null, log: (l) => logs.push(l) });
  assert.equal(p.load().source, 'memory-only');
  assert.equal(await p.saveExecution(recordOf()), true);
  assert.equal(await p.saveMemory(nodeOf()), true);
});

test('4 领域通道：装载优先领域 + put 逐键', async () => {
  const dir = mkTmp();
  const { puts, handle } = fakeDomain({
    data: {
      executions: { 'exec-d': recordOf('exec-d') },
      memory: { 'mem-d': nodeOf('mem-d') },
    },
  });
  const p = createExecmemPersistence({ logDir: dir, domain: handle, log: () => {} });
  const loaded = p.load();
  assert.equal(loaded.source, 'domain');
  assert.equal(loaded.executions.length, 1);
  assert.equal(loaded.executions[0].executionId, 'exec-d');
  assert.equal(await p.saveExecution(recordOf('exec-new')), true);
  assert.ok(puts.some(([t, k]) => t === 'executions' && k === 'exec-new'));
});

test('5 领域写被拒 → 文件镜像兜底 durable=true', async () => {
  const dir = mkTmp();
  const { handle } = fakeDomain({ rejectPut: true });
  const logs = [];
  const p = createExecmemPersistence({ logDir: dir, domain: handle, log: (l) => logs.push(l) });
  p.load();
  assert.equal(await p.saveExecution(recordOf('exec-x')), true);
  assert.ok(logs.some((l) => l.includes('被拒')));
  const onDisk = JSON.parse(readFileSync(join(dir, EXECPMEM_FILE), 'utf8'));
  assert.ok(onDisk.executions['exec-x'] !== undefined, '文件镜像兜底保鲜');
});

test('6 全通道失败 → durable=false', async () => {
  const dir = mkTmp();
  // 文件通道写失败模拟（Windows 上 chmod 只读不可靠）：logDir 指向一个已存在的
  // **文件**而非目录——join 出的路径父段是文件，mkdirSync 必抛 → 文件写失败。
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'x', 'utf8');
  const { handle } = fakeDomain({ rejectPut: true });
  const p = createExecmemPersistence({ logDir: blocker, domain: handle, log: () => {} });
  p.load();
  assert.equal(await p.saveExecution(recordOf()), false);
});

test('7 坏记录守卫：非法跳过 + 键/id 不一致对齐', () => {
  const dir = mkTmp();
  writeFileSync(join(dir, EXECPMEM_FILE), JSON.stringify({
    version: 1,
    executions: { 'exec-ok': recordOf('exec-ok'), 'exec-bad': { executionId: 'exec-bad', status: 'queued' }, 'exec-mismatch': { ...recordOf('other-id'), executionId: 'other-id' } },
    memory: { 'mem-ok': nodeOf('mem-ok'), 'mem-bad': 42 },
  }), 'utf8');
  const p = createExecmemPersistence({ logDir: dir, domain: null, log: () => {} });
  const loaded = p.load();
  assert.equal(loaded.executions.length, 2, '坏记录跳过、不一致对齐后保留');
  assert.ok(loaded.executions.some((r) => r.executionId === 'exec-mismatch'));
  assert.equal(loaded.memory.length, 1);
  assert.ok(loaded.invalid.length >= 2);
});

test('8 修复批 B[1] 回归：领域+文件同场按键合并——文件独有键不静默丢失', async () => {
  const dir = mkTmp();
  // 文件先落两条（模拟「领域写被拒、文件兜底成功」时代的回落记录）
  const p1 = createExecmemPersistence({ logDir: dir, domain: null, log: () => {} });
  p1.load();
  await p1.saveExecution(recordOf('exec-fileonly'));
  await p1.saveMemory(nodeOf('mem-fileonly'));
  // 重启后领域在场（空快照）+ 文件有两条 → 合并装载，文件独有键必须回来
  const { handle } = fakeDomain({ data: { executions: { 'exec-domain': recordOf('exec-domain') }, memory: {} } });
  const logs = [];
  const p2 = createExecmemPersistence({ logDir: dir, domain: handle, log: (l) => logs.push(l) });
  const loaded = p2.load();
  assert.equal(loaded.source, 'domain');
  const ids = loaded.executions.map((r) => r.executionId).sort();
  assert.deepEqual(ids, ['exec-domain', 'exec-fileonly'], '文件独有键并入，防静默数据回退');
  assert.equal(loaded.memory.length, 1);
  assert.equal(loaded.memory[0].memoryId, 'mem-fileonly');
  assert.ok(logs.some((l) => l.includes('装载合并')), '合并且响亮披露');
});

test('9 修复批 B[7] 回归：load 幂等——二次调用返回同一快照而非空集', async () => {
  const dir = mkTmp();
  const p = createExecmemPersistence({ logDir: dir, domain: null, log: () => {} });
  const first = p.load();
  assert.deepEqual(first.executions, []);
  await p.saveExecution(recordOf('exec-after-load'));
  const second = p.load();
  assert.equal(second, first, '幂等返回同一快照对象（只读语义）');
  assert.equal(second.source, first.source);
});

test('10 修复批 R4 Major 回归：双侧同键取「更结算」一侧——领域旧态、文件新终态 → 文件胜', async () => {
  const dir = mkTmp();
  // 文件侧先落「新终态」（模拟领域末次写被拒、文件兜底成功的真实时序）
  const p1 = createExecmemPersistence({ logDir: dir, domain: null, log: () => {} });
  p1.load();
  await p1.saveExecution({ ...recordOf('exec-1'), status: 'succeeded', settledAt: 99 });
  // 重启：领域在场但留旧态（queued），文件有新终态 → 合并必须取文件侧 succeeded
  const { handle } = fakeDomain({ data: { executions: { 'exec-1': recordOf('exec-1') }, memory: {} } });
  const logs = [];
  const p2 = createExecmemPersistence({ logDir: dir, domain: handle, log: (l) => logs.push(l) });
  const loaded = p2.load();
  assert.equal(loaded.executions.length, 1);
  assert.equal(loaded.executions[0].status, 'succeeded', '较新终态胜（不被领域旧态覆盖 → 重启不再误标 interrupted）');
  assert.equal(loaded.executions[0].settledAt, 99);
  assert.ok(logs.some((l) => l.includes('结算更新')), '响亮披露文件侧结算更新');
});

test('11 修复批 R4 Nit 回归：asRecord/asNode 枚举校验——垃圾 status/outcome 按坏记录隔离', () => {
  const dir = mkTmp();
  writeFileSync(join(dir, EXECPMEM_FILE), JSON.stringify({
    version: 1,
    executions: { 'exec-ok': recordOf('exec-ok'), 'exec-badstatus': { ...recordOf('exec-badstatus'), status: 'banana' } },
    memory: { 'mem-ok': nodeOf('mem-ok'), 'mem-badoutcome': { ...nodeOf('mem-badoutcome'), outcome: 'banana' } },
  }), 'utf8');
  const p = createExecmemPersistence({ logDir: dir, domain: null, log: () => {} });
  const loaded = p.load();
  assert.equal(loaded.executions.length, 1, '垃圾 status 记录被隔离（不成永不淘换常驻）');
  assert.equal(loaded.executions[0].executionId, 'exec-ok');
  assert.equal(loaded.memory.length, 1, '垃圾 outcome 节点被隔离');
  assert.equal(loaded.memory[0].memoryId, 'mem-ok');
  assert.ok(loaded.invalid.length >= 2);
});