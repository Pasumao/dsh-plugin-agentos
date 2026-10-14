/**
 * mem-tools.test.mjs — mem＿＊ 工具面单测（§9.2 工具接口 → 模型工具面桥接锁定）
 *
 * 测试 ↔ 设计条款对照（DESIGN §9.2 / src/tools/mem-tools.ts 头注）：
 *  1  九工具注册名集合（八 syscall + release_share）        §9.2 全面
 *  2  alloc 透传 (sid, name, bytes) + 成功形状             §9.2 mem_alloc
 *  3  池返回错误体 → {ok:false,error:{code}}               结果纪律
 *  4  池 throw 错误体 → 归一结构化（不炸宿主）             结果纪律
 *  5  池 throw Error → MEM_ERROR                           结果纪律
 *  6  无会话上下文 → MEM_NO_SESSION（mem_stat/gc 除外）    越会话寻址防护
 *  7  池缺席 → MEM_DISABLED                                降级语义
 *  8  cwd 解析：exec header.cwd 优先 / 兜底 process.cwd()  建池注册表键
 *  9  read maxBytes / write base64 / persist destPath 透传 §9.2 面
 * 10  gc 可无会话（全池）；sessionId 可选透传              §9.2 mem_gc
 * 11  share/release_share 配对                             §9.2 shm
 *
 * 运行：npm run build 后 `node --test "tests/p5b/＊.test.mjs"`（星号全角防注释闭合）。
 * 零网络零真实 fs——池全部 stub 注入。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemTools } from '../../dist/tools/mem-tools.js';

/** 会话 exec 构造。 */
const exec = (id = 's1', cwd = 'D:\\ws') =>
  id === null ? {} : { agent: { session: { id, header: { cwd } } } };

/** 记录调用的 fake 池（rec 返回 {args} 供结果包装校验）。 */
function fakePool(impl = {}) {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); return { args }; };
  const pool = {
    alloc: rec('alloc'), read: rec('read'), write: rec('write'), free: rec('free'),
    persist: rec('persist'), share: rec('share'), releaseShare: rec('releaseShare'),
    gc: rec('gc'), stat: rec('stat'),
    ...impl,
  };
  return { calls, pool };
}

/** 单 cwd 注册表 fake。 */
function fakeDeps(pool, seenCwd = []) {
  return { memPoolFor: (cwd) => { seenCwd.push(cwd); return pool; } };
}

const tool = (tools, name) => tools.find((t) => t.name === name);

test('九工具注册名集合（§9.2 八 syscall + release_share）', () => {
  const tools = createMemTools(fakeDeps(fakePool().pool));
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['mem_alloc', 'mem_free', 'mem_gc', 'mem_persist', 'mem_read', 'mem_share', 'mem_stat', 'mem_write', 'release_share'].sort(),
  );
  for (const t of tools) {
    assert.equal(typeof t.description, 'string');
    assert.ok(t.parameters && t.parameters.type === 'object');
    assert.equal(typeof t.execute, 'function');
  }
});

test('alloc 透传 (sid,name,bytes) 并包装成功结果', async () => {
  const { pool, calls } = fakePool();
  const [alloc] = createMemTools(fakeDeps(pool));
  const out = await alloc.execute({ name: 'a', bytes: 10 }, exec());
  assert.deepEqual(calls, [['alloc', 's1', 'a', 10]]);
  assert.equal(out.ok, true);
  assert.deepEqual(out.args, ['s1', 'a', 10]);
});

test('池返回错误体 → ok:false 结构化（MEM_OOM 附码）', async () => {
  const { pool } = fakePool({ alloc: () => ({ error: { code: 'MEM_OOM', message: '超配额' } }) });
  const [alloc] = createMemTools(fakeDeps(pool));
  const out = await alloc.execute({ name: 'a', bytes: 9e9 }, exec());
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'MEM_OOM');
});

test('池 throw 错误体 → 归一结构化不炸宿主', async () => {
  const { pool } = fakePool({ free: () => { throw { error: { code: 'MEM_NOT_FOUND', message: '无此页' } }; } });
  const free = createMemTools(fakeDeps(pool)).find((t) => t.name === 'mem_free');
  const out = await free.execute({ name: 'x' }, exec());
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'MEM_NOT_FOUND');
});

test('池 throw Error → MEM_ERROR 兜底', async () => {
  const { pool } = fakePool({ read: () => { throw new Error('boom'); } });
  const read = createMemTools(fakeDeps(pool)).find((t) => t.name === 'mem_read');
  const out = await read.execute({ name: 'x' }, exec());
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'MEM_ERROR');
  assert.match(out.error.message, /boom/);
});

test('无会话上下文 → MEM_NO_SESSION；mem_gc/mem_stat 全局面豁免', async () => {
  const { pool, calls } = fakePool();
  const tools = createMemTools(fakeDeps(pool));
  const allocOut = await tool(tools, 'mem_alloc').execute({ name: 'a', bytes: 1 }, exec(null));
  assert.equal(allocOut.error.code, 'MEM_NO_SESSION');
  const gcOut = await tool(tools, 'mem_gc').execute({}, exec(null));
  assert.equal(gcOut.ok, true);
  const statOut = await tool(tools, 'mem_stat').execute({}, exec(null));
  assert.equal(statOut.ok, true);
  assert.deepEqual(calls.filter((c) => c[0] === 'gc'), [['gc']]);
});

test('池缺席 → MEM_DISABLED', async () => {
  const tools = createMemTools({ memPoolFor: () => null });
  const out = await tool(tools, 'mem_alloc').execute({ name: 'a', bytes: 1 }, exec());
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'MEM_DISABLED');
});

test('cwd 解析：header.cwd 优先 / 无 header 兜底 process.cwd()', async () => {
  const seen = [];
  const tools = createMemTools({ memPoolFor: (cwd) => { seen.push(cwd); return fakePool().pool; } });
  await tool(tools, 'mem_alloc').execute({ name: 'a', bytes: 1 }, exec('s1', 'D:\\proj'));
  assert.equal(seen[0], 'D:\\proj');
  await tool(tools, 'mem_alloc').execute({ name: 'a', bytes: 1 }, { agent: { session: { id: 's1' } } });
  assert.equal(seen[1], process.cwd());
});

test('read maxBytes / write base64 / persist destPath 透传', async () => {
  const { pool, calls } = fakePool();
  const tools = createMemTools(fakeDeps(pool));
  await tool(tools, 'mem_read').execute({ name: 'p', maxBytes: 64 }, exec());
  await tool(tools, 'mem_write').execute({ name: 'p', content: 'aGk=', base64: true }, exec());
  await tool(tools, 'mem_persist').execute({ name: 'p', destPath: 'out/result.txt' }, exec());
  await tool(tools, 'release_share').execute({ shareId: 'sh1' }, exec());
  assert.deepEqual(calls[0], ['read', 's1', 'p', { maxBytes: 64 }]);
  assert.deepEqual(calls[1].slice(0, 3), ['write', 's1', 'p']);
  // base64 由工具适配器解码为 Buffer 后入池（池内核只收 string | Buffer）。
  assert.ok(Buffer.isBuffer(calls[1][3]), 'write base64 → Buffer');
  assert.equal(calls[1][3].toString('utf8'), 'hi');
  assert.deepEqual(calls[2], ['persist', 's1', 'p', 'out/result.txt']);
  assert.deepEqual(calls[3], ['releaseShare', 'sh1']);
});

test('gc 带 sessionId 定向 / share 返回 shareId', async () => {
  const { pool, calls } = fakePool();
  const tools = createMemTools(fakeDeps(pool));
  await tool(tools, 'mem_gc').execute({ sessionId: 's9' }, exec());
  assert.deepEqual(calls[0], ['gc', 's9']);
  const out = await tool(tools, 'mem_share').execute({ name: 'p' }, exec());
  assert.equal(out.ok, true);
  assert.deepEqual(calls[1], ['share', 's1', 'p']);
});
