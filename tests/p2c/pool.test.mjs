/**
 * pool.test.mjs — PoolManager 单测（设计书 §5.8.3 P2.5 实装注记逐条锁定）。
 *
 * 覆盖面（与任务书必测清单一一对应）：
 *   1. 三类绑定键与盐子键（session-chain 头原文 / prefix 档 sha256 前 N 字节配方 /
 *      pfx:<hash>:sess:<sid> 盐子键存在性不随热类翻转 / messages 非法不绑定）
 *   2. pow2 放置与 θ=0.8 改派（类哈希/pow2 当选者与绑定命中通用——v0.20.1 A-D1，
 *      改派即绑定随迁 why=theta-drift；全池同负载不迁移）
 *   3. 有界负载疏散触发滞回两向（转热 / 滞回带保持 / 低于均值解除）
 *   4. CACHE_MIGRATE 三类恰好计数（首次绑定/热类疏散/pow2 新放置一律不计）
 *   5. 反馈升级四条件与单向性（跨池采纳 = 不降级驻留；escalate 计数）
 *   6. work-steal 全条件谓词与借还记账（额度 max(1, floor(share×C_big))，离场还）
 *   7. 持久化 round-trip / 未知成员丢弃 / 损坏文件空表启动不抛 / debounce /
 *      写失败仅告警 / 多池 pool 字段与双向兼容
 *   8. stats 视图定版形状（cacheMigrate 恒为数字）
 *   9. 类型路由（x-agentos-pool 合法才认、非法忽略走 alias、头优先）
 *
 * 运行：npm run build 后 `node --test tests/p2c/`（import 自 ../../dist/upstream/pool.js）。
 * 零依赖：node:test + node:assert/strict + node:crypto。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PoolManager } from '../../dist/upstream/pool.js';

// ---------- 测试工具 ----------

/** 种子化随机源：按序循环取值（0 → 取 0 号候选；0.9 → 取末位候选）。 */
function seqRandom(values) {
  let i = 0;
  return () => {
    const v = values[i % values.length];
    i += 1;
    return v;
  };
}

/** 计数随机源：记录调用次数（区分类哈希路径 [0 次] 与 pow2 路径 [2 次]）。 */
function countingRandom(seq) {
  let calls = 0;
  return {
    get calls() { return calls; },
    next() {
      const v = seq[calls % seq.length];
      calls += 1;
      return v;
    },
  };
}

const NOW = 1_700_000_000_000;
const nowConst = () => NOW;

/** 成员记录简写：[id, class, sem, busy, queue, breakerOpen?, inRegistry?]。 */
function recs(...items) {
  return items.map(([id, cls, sem, busy, queue, breaker = false, inReg = true]) => ({
    id,
    class: cls,
    semCurrent: sem,
    busy,
    queueLen: queue,
    breakerOpen: breaker,
    inRegistry: inReg,
  }));
}

/** prefix 档键配方的测试侧镜像（§5.8.3：sha256(JSON 前 prefixBytes 字节) 前 16 hex）。 */
function prefixKeyFor(messages, prefixBytes = 512) {
  const bytes = Buffer.from(JSON.stringify(messages), 'utf8').subarray(0, prefixBytes);
  return 'pfx:' + createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

/** P3 sess 哈希测试侧镜像（sha256(sid) 前 16 hex——绑定键不再携带 sid 原文，
 * 与 gateway.ts 身份盐子键同宽同域，同 sid 派生同哈希）。 */
const sessHash = (sid) => createHash('sha256').update(sid, 'utf8').digest('hex').slice(0, 16);

/** 类哈希配方的测试侧镜像（sha256(类 id) 首 4 字节大端 uint32 % 候选数）。 */
function classHashIdx(classId, len) {
  return createHash('sha256').update(classId, 'utf8').digest().readUInt32BE(0) % len;
}

/** 内存 io 注入（不碰真实文件系统）。 */
function memIo() {
  const store = new Map();
  return {
    store,
    io: {
      async readFile(p) {
        if (!store.has(p)) {
          const e = new Error(`ENOENT: ${p}`);
          e.code = 'ENOENT';
          throw e;
        }
        return store.get(p);
      },
      async writeFile(p, d) {
        store.set(p, d);
      },
    },
  };
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// ---------- 1. 绑定键三档与盐子键 ----------

test('绑定键：session-chain 头档用头哈希（P3 安全卫生，不外泄 sid 原文），缺头降前缀档', () => {
  const m = new PoolManager({
    pools: [{ id: 'sim', members: ['a', 'b'], affinity: 'session-chain' }],
    now: nowConst,
    random: seqRandom([0]),
  });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const h = { 'x-deepseek-harness-session-id': 'abc-123' };
  const msgs = [{ role: 'user', content: 'hi' }];
  const r1 = m.resolvePoolForRequest(h, msgs);
  assert.equal(r1.bindingKey, `sess:${sessHash('abc-123')}`); // 头哈希（P3 前为头原文）；绑定语义不变
  assert.ok(!r1.bindingKey.includes('abc-123'), '键不含 sid 原文（外泄面收口）');
  assert.equal(r1.poolId, 'sim');
  const r2 = m.resolvePoolForRequest(h, [{ role: 'user', content: 'totally different' }]);
  assert.equal(r2.bindingKey, `sess:${sessHash('abc-123')}`); // 头档与 messages 无关
  assert.equal(r2.memberId, r1.memberId); // 头档 sticky（吃热缓存）
  const r3 = m.resolvePoolForRequest({}, msgs); // 缺头 → 降前缀档
  assert.match(r3.bindingKey, /^pfx:[0-9a-f]{16}$/);
});

test('绑定键：prefix 档配方锁定 + F8 前 N 字节语义', () => {
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: seqRandom([0]) });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const msgs = [{ role: 'system', content: 'x'.repeat(600) }];
  const r = m.resolvePoolForRequest({}, msgs);
  assert.equal(r.bindingKey, prefixKeyFor(msgs)); // 配方锁定：sha256(前 512B) 前 16 hex
  // F8：prefixBytes 可配；前 N 字节相同 → 同键（同类聚合）
  const m16 = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'], prefixBytes: 16 }], now: nowConst, random: seqRandom([0]) });
  m16.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const long1 = [{ role: 'system', content: 'A'.repeat(600) }];
  const long2 = [{ role: 'system', content: 'A'.repeat(300) + 'B'.repeat(300) }];
  const k1 = m16.resolvePoolForRequest({}, long1).bindingKey;
  const k2 = m16.resolvePoolForRequest({}, long2).bindingKey;
  assert.equal(k1, prefixKeyFor(long1, 16));
  assert.equal(k1, k2); // 差异在第 310 字节 ≫ 16 → 同类
  assert.notEqual(prefixKeyFor(long1), prefixKeyFor(long2)); // 512B 档下二者不同键
});

test('绑定键：盐子键恒落 pfx:<hash>:sess:<sid>，存在性不随热类翻转', () => {
  const rnd = countingRandom([0.9]);
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: rnd.next });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const msgs = [{ role: 'system', content: 'shared workspace system prompt' }];
  const base = prefixKeyFor(msgs);
  // 预置塌缩：base 类 5 键全在 a，他类 1 键在 b → total 6, mean 3, share 5 > 1.25×3 → hot
  m.setBinding('sim', `${base}:sess:${sessHash('s1')}`, 'a');
  m.setBinding('sim', `${base}:sess:${sessHash('s2')}`, 'a');
  m.setBinding('sim', base, 'a');
  m.setBinding('sim', `${base}:sess:${sessHash('w1')}`, 'a');
  m.setBinding('sim', `${base}:sess:${sessHash('w2')}`, 'a');
  m.setBinding('sim', 'pfx:ffffffffffffffff', 'b');
  m.refreshHot('sim');
  assert.deepEqual([...m.affinityView().pools.sim.hotClasses], [base]); // 塌缩类转热
  const r1 = m.resolvePoolForRequest({ 'x-deepseek-harness-session-id': 's1' }, msgs);
  assert.equal(r1.memberId, 'a'); // 既有会话不被热类翻转再路由（防 CACHE_MIGRATE 风暴）
  const r2 = m.resolvePoolForRequest({ 'x-deepseek-harness-session-id': 's2' }, msgs);
  assert.equal(r2.bindingKey, `${base}:sess:${sessHash('s2')}`); // 每会话独立绑定
  assert.notEqual(r1.bindingKey, r2.bindingKey);
  assert.equal(r2.bindingKey.slice(0, 20), base); // 同一前缀类（盐子键归并基类）
  const r3 = m.resolvePoolForRequest({}, msgs); // 无头 → 裸键
  assert.equal(r3.bindingKey, base);
  const r4 = m.resolvePoolForRequest({ 'x-deepseek-harness-session-id': 's3' }, msgs);
  assert.equal(r4.bindingKey, `${base}:sess:${sessHash('s3')}`); // 热类下盐子键仍存在（不随热类翻转）
  assert.equal(r4.memberId, 'b'); // hot 类新键走 pow2 疏散（种子 0.9 → 候选 b）
  assert.equal(rnd.calls, 2); // pow2 恰耗 2 次随机（类哈希为 0）
  assert.equal(r4.events.length, 0); // 热类疏散新放置不计数（§5.8.3 计数定版）
  assert.equal(m.affinityView().cacheMigrate, 0);
});

// ---------- 2. pow2 放置与 θ 改派 ----------

test('放置：类哈希初选 θ=0.8 改派池内最空；空闲不触发；绑定命中受 θ 复查（A-D1 绑定随迁）', () => {
  // 暴力找一组消息使其类哈希指向成员 a（idx 0，候选 [a,b]）
  let msgs = null;
  for (let i = 0; i < 5000; i++) {
    const cand = [{ role: 'user', content: `theta-${i}` }];
    if (classHashIdx(prefixKeyFor(cand), 2) === 0) {
      msgs = cand;
      break;
    }
  }
  assert.ok(msgs !== null);
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: seqRandom([0]) });
  m.updateMembers(recs(['a', 'little', 4, 4, 0], ['b', 'little', 4, 0, 0]));
  const r = m.resolvePoolForRequest({}, msgs);
  assert.equal(r.memberId, 'b'); // 初选 a 过载（busy 4 ≥ 0.8×4）→ 改派最空 b
  assert.equal(r.events.length, 0); // θ 改派属放置，不计数
  assert.equal(m.affinityView().pools.sim.members.b.bound, 1); // 绑定落在改派后成员
  // 双方空闲：θ 不触发 → 类哈希原样落 a
  const m2 = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: seqRandom([0]) });
  m2.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  assert.equal(m2.resolvePoolForRequest({}, msgs).memberId, 'a');
  // v0.20.1 A-D1：绑定命中同样受 θ 满载复查——§5.8.1「缓存命中最优 upstream 但
  // load≥0.8 改派最空者」。此前「命中不改派」让绑定成员被打满后同会话请求只会
  // 排队至超时（2026-11-01 核验实证 cacheMigrate=0）。防漂移风暴机制 = 绑定随迁：
  m2.updateMembers(recs(['a', 'little', 4, 4, 0], ['b', 'little', 4, 0, 0]));
  const r3 = m2.resolvePoolForRequest({}, msgs);
  assert.equal(r3.memberId, 'b', 'θ 满载改派作用于绑定命中（A-D1）');
  assert.equal(r3.events.length, 1, '改派发 cache_migrate 事件（计数）');
  assert.equal(r3.events[0].why, 'theta-drift');
  assert.equal(r3.events[0].from, 'a');
  assert.equal(r3.events[0].to, 'b');
  // 绑定随迁：下一请求直接命中 b → 稳态零迁移（防漂移风暴前提保持）
  const r4 = m2.resolvePoolForRequest({}, msgs);
  assert.equal(r4.memberId, 'b');
  assert.equal(r4.events.length, 0, '绑定已随迁，稳态零迁移');
  // 全池同负载（最空者 = 命中者）→ 不迁移、维持排队语义
  const m3 = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: seqRandom([0]) });
  m3.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  m3.resolvePoolForRequest({}, msgs); // 绑定落 a（空闲）
  m3.updateMembers(recs(['a', 'little', 4, 4, 0], ['b', 'little', 4, 4, 0]));
  const r5 = m3.resolvePoolForRequest({}, msgs);
  assert.equal(r5.memberId, 'a', '全池同负载不迁移（无处可去，维持排队）');
  assert.equal(r5.events.length, 0);
});

test('不绑定：messages 非法 → 每请求现选（pow2）不写绑定，同 sid 换成员计 drift', () => {
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: seqRandom([0, 0.9, 0.9, 0.9]) });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const h = { 'x-deepseek-harness-session-id': 'sU' };
  const r1 = m.resolvePoolForRequest(h, 'not-an-array');
  assert.equal(r1.bindingKey, null); // 不绑定（§5.8.3）
  assert.equal(r1.memberId, 'a'); // pow2：i=0(a) j=1(b)，a(0) < b(0.75) → a
  assert.equal(m.affinityView().pools.sim.bindings, 0); // 不写绑定
  m.updateMembers(recs(['a', 'little', 4, 3, 0], ['b', 'little', 4, 0, 0]));
  const r2 = m.resolvePoolForRequest(h, 'not-an-array');
  assert.equal(r2.memberId, 'b'); // 现选：负载翻转后 pow2 选 b
  assert.equal(r2.events.length, 1);
  assert.equal(r2.events[0].why, 'drift'); // 不绑定也抓 sid 漂移（§5.8.3 计数类二）
  assert.equal(r2.events[0].from, 'a');
  assert.equal(r2.events[0].to, 'b');
  assert.equal(m.affinityView().cacheMigrate, 1);
});

// ---------- 3. 有界负载滞回两向 ----------

test('有界负载：塌缩类转热 → 滞回带保持 → 低于均值解除（两向）', () => {
  const rnd = countingRandom([0.9, 0.3]);
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b', 'c', 'd'] }], now: nowConst, random: rnd.next });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0], ['c', 'little', 4, 0, 0], ['d', 'little', 4, 0, 0]));
  const msgs = [{ role: 'system', content: 'collapsed workspace prefix' }];
  const cls = prefixKeyFor(msgs);
  // 塌缩：cls 类 5 键全在 a，他类 1 键在 b → total 6, mean 1.5, share 5 > 1.875 → hot
  for (let i = 0; i < 5; i++) m.setBinding('sim', `${cls}:sess:${sessHash(`w${i}`)}`, 'a');
  m.setBinding('sim', 'pfx:2222222222222222', 'b');
  m.refreshHot('sim');
  assert.deepEqual([...m.affinityView().pools.sim.hotClasses], [cls]);
  // hot 类新键走 pow2 疏散：种子 0.9→i=3(d), 0.3→j=1(b)，全 idle 平局取首选 d
  const r9 = m.resolvePoolForRequest({ 'x-deepseek-harness-session-id': 'w9' }, msgs);
  assert.equal(r9.bindingKey, `${cls}:sess:${sessHash('w9')}`);
  assert.equal(r9.memberId, 'd'); // 疏散：不再落塌缩成员 a
  assert.equal(rnd.calls, 2); // pow2 路径（类哈希为 0 次随机）
  assert.equal(r9.events.length, 0); // 疏散放置不计数
  assert.equal(m.affinityView().pools.sim.members.a.bound, 5); // 既有绑定不动
  // 滞回带：删 3 键后 share=2；补 3 他类键 → total 7, mean 1.75，share 2 ∈ (1.75, 2.1875] → 保持 hot
  for (let i = 0; i < 3; i++) m.dropBinding('sim', `${cls}:sess:${sessHash(`w${i}`)}`);
  m.setBinding('sim', 'pfx:3333333333333333', 'b');
  m.setBinding('sim', 'pfx:4444444444444444', 'c');
  m.setBinding('sim', 'pfx:5555555555555555', 'd');
  m.refreshHot('sim');
  assert.deepEqual([...m.affinityView().pools.sim.hotClasses], [cls]); // 滞回带内保持
  // 再补 1 键 → total 8, mean 2，share 2 ≤ 2 → 解除（滞回两向之下行）
  m.setBinding('sim', 'pfx:6666666666666666', 'd');
  m.refreshHot('sim');
  assert.deepEqual([...m.affinityView().pools.sim.hotClasses], []);
  // 解除后新键回归类哈希（零随机调用）；类哈希确定性：同键重放同成员
  const before = rnd.calls;
  const r10 = m.resolvePoolForRequest({ 'x-deepseek-harness-session-id': 'w10' }, msgs);
  assert.equal(rnd.calls, before); // 类哈希路径不耗随机
  m.dropBinding('sim', r10.bindingKey);
  const r10b = m.resolvePoolForRequest({ 'x-deepseek-harness-session-id': 'w10' }, msgs);
  assert.equal(r10b.memberId, r10.memberId);
});

// ---------- 4. CACHE_MIGRATE 三类恰好计数 ----------

test('CACHE_MIGRATE：unbound-failover 恰好计数（事件载荷定版形状），恢复后零事件', () => {
  const msgs = [{ role: 'user', content: 'fo' }];
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: seqRandom([0]) });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const key = prefixKeyFor(msgs);
  m.setBinding('sim', key, 'a');
  const r1 = m.resolvePoolForRequest({}, msgs);
  assert.equal(r1.memberId, 'a');
  assert.equal(r1.events.length, 0);
  assert.equal(m.affinityView().cacheMigrate, 0);
  m.updateMembers(recs(['a', 'little', 4, 0, 0, true], ['b', 'little', 4, 0, 0])); // a 熔断
  const r2 = m.resolvePoolForRequest({}, msgs);
  assert.equal(r2.memberId, 'b'); // 唯一可用成员
  assert.equal(r2.events.length, 1);
  const ev = r2.events[0];
  assert.equal(ev.why, 'unbound-failover');
  assert.equal(ev.from, 'a');
  assert.equal(ev.to, 'b');
  assert.equal(ev.pool, 'sim');
  assert.equal(ev.key8, key.slice(0, 8)); // key8 = 键前 8 字符
  assert.equal(ev.t, new Date(NOW).toISOString()); // t 为注入时钟的 ISO 串
  assert.equal(m.affinityView().cacheMigrate, 1);
  const r3 = m.resolvePoolForRequest({}, msgs); // 已重绑 b → 稳态零事件
  assert.equal(r3.memberId, 'b');
  assert.equal(r3.events.length, 0);
  assert.equal(m.affinityView().cacheMigrate, 1);
});

test('CACHE_MIGRATE：drift 单独计数；人工改绑（§5.8.1-b）不计数', () => {
  const msgs = [{ role: 'user', content: 'drift-case' }];
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: seqRandom([0]) });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const h = { 'x-deepseek-harness-session-id': 'sD' };
  const r1 = m.resolvePoolForRequest(h, msgs);
  const key = r1.bindingKey;
  assert.match(key, /:sess:[0-9a-f]{16}$/); // P3：sid 哈希形态（键不含原文）
  assert.ok(!key.includes('sD'), '键不含 sid 原文');
  const other = r1.memberId === 'a' ? 'b' : 'a';
  m.setBinding('sim', key, other); // 人工改绑：本身不产生迁移事件
  assert.equal(m.affinityView().cacheMigrate, 0);
  const r2 = m.resolvePoolForRequest(h, msgs);
  assert.equal(r2.memberId, other);
  assert.equal(r2.events.length, 1);
  assert.equal(r2.events[0].why, 'drift'); // 同 sid 后续请求换成员
  assert.equal(r2.events[0].from, r1.memberId);
  assert.equal(r2.events[0].to, other);
  assert.equal(m.affinityView().cacheMigrate, 1);
  const r3 = m.resolvePoolForRequest(h, msgs);
  assert.equal(r3.events.length, 0); // 稳态：绑定命中零事件
  assert.equal(m.affinityView().cacheMigrate, 1);
});

test('CACHE_MIGRATE：一次请求同时命中 unbound-failover + drift，各计一次', () => {
  const msgs = [{ role: 'user', content: 'double' }];
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'] }], now: nowConst, random: seqRandom([0]) });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const h = { 'x-deepseek-harness-session-id': 'sX' };
  const r1 = m.resolvePoolForRequest(h, msgs);
  const firstMember = r1.memberId;
  const secondMember = firstMember === 'a' ? 'b' : 'a';
  m.updateMembers(recs([firstMember, 'little', 4, 0, 0, true], [secondMember, 'little', 4, 0, 0]));
  const r2 = m.resolvePoolForRequest(h, msgs);
  assert.equal(r2.memberId, secondMember);
  assert.equal(r2.events.length, 2); // 两类各计一次（§5.8.3）
  assert.deepEqual(r2.events.map((e) => e.why), ['unbound-failover', 'drift']);
  assert.ok(r2.events.every((e) => e.from === firstMember && e.to === secondMember));
  assert.equal(m.affinityView().cacheMigrate, 2);
});

// ---------- 5. 反馈升级：四条件与单向性 ----------

test('反馈升级：四条件判定 + 单向不降级（跨池采纳）+ escalate 计数', () => {
  const m = new PoolManager({
    pools: [{ id: 'lit', members: ['c1', 'c2'] }, { id: 'big', members: ['g1', 'g2'] }],
    now: nowConst,
    random: seqRandom([0]),
  });
  m.updateMembers(recs(['c1', 'little', 4, 0, 0], ['c2', 'little', 4, 0, 0], ['g1', 'big', 4, 0, 0], ['g2', 'big', 4, 0, 0]));
  // 条件① attempt ≥ escalateAfterRetries（默认 2）
  assert.equal(m.decideEscalation({ attempt: 1, currentMemberClass: 'little', bigAvailable: true }).escalate, false);
  // 条件② 当前成员属 little 池（big / 未知都不升——单向不降级）
  assert.equal(m.decideEscalation({ attempt: 2, currentMemberClass: 'big', bigAvailable: true }).escalate, false);
  assert.equal(m.decideEscalation({ attempt: 2, currentMemberClass: null, bigAvailable: true }).escalate, false);
  // 条件③ 存在可用 big 池
  assert.equal(m.decideEscalation({ attempt: 2, currentMemberClass: 'little', bigAvailable: false }).escalate, false);
  // 全条件 → 升级决定：换 big 重发、prio 提 high、单向
  const dec = m.decideEscalation({ attempt: 2, currentMemberClass: 'little', bigAvailable: true });
  assert.equal(dec.escalate, true);
  assert.equal(dec.priorityAfter, 'high');
  assert.equal(dec.oneWay, true);
  assert.equal(m.decideEscalation({ attempt: 3, currentMemberClass: 'little', bigAvailable: true }).escalate, true);
  // 阈值可配（escalateAfterRetries）
  const m1 = new PoolManager({ pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1'] }], escalateAfterRetries: 3, now: nowConst, random: seqRandom([0]) });
  assert.equal(m1.decideEscalation({ attempt: 2, currentMemberClass: 'little', bigAvailable: true }).escalate, false);
  assert.equal(m1.decideEscalation({ attempt: 3, currentMemberClass: 'little', bigAvailable: true }).escalate, true);
  // 单向不降级：little 会话升级后跨池驻留 big
  const msgs = [{ role: 'user', content: 'escalate-me' }];
  const h = { 'x-deepseek-harness-session-id': 'sE' };
  const r1 = m.resolvePoolForRequest(h, msgs, 'lit');
  assert.equal(r1.poolId, 'lit');
  const tgt = m.pickEscalateTarget('lit');
  assert.ok(tgt !== null);
  assert.equal(tgt.poolId, 'big');
  assert.equal(tgt.memberId, 'g1'); // 全 idle → 注册序首个
  const ev = m.applyEscalation({ key: r1.bindingKey, fromPool: 'lit', fromMember: r1.memberId, toPool: tgt.poolId, toMember: tgt.memberId });
  assert.ok(ev !== null);
  assert.equal(ev.why, 'escalate');
  assert.equal(ev.pool, 'big'); // pool 记绑定现驻留处
  assert.equal(ev.from, r1.memberId);
  assert.equal(ev.to, 'g1');
  assert.equal(m.affinityView().cacheMigrate, 1); // escalate 计数
  assert.equal(m.affinityView().pools.lit.bindings, 0); // 绑定随迁：little 表已清
  assert.equal(m.affinityView().pools.big.bindings, 1);
  const r2 = m.resolvePoolForRequest(h, msgs, 'lit'); // 名义池仍 lit
  assert.equal(r2.poolId, 'big'); // 跨池采纳 → 驻留 big（单向不降级）
  assert.equal(r2.memberId, 'g1');
  assert.deepEqual(r2.events.map((e) => e.why), ['drift']); // 同 sid 换成员另计 drift（各计一次）
  assert.equal(m.affinityView().cacheMigrate, 2);
  // 非法目标 → null 不产事件
  assert.equal(m.applyEscalation({ key: null, fromPool: 'lit', fromMember: 'c1', toPool: 'nope', toMember: 'g1' }), null);
});

// ---------- 6. work-steal：全条件谓词与借还记账 ----------

test('work-steal：六守卫全条件谓词', () => {
  const m = new PoolManager({
    pools: [{ id: 'lit', members: ['c1', 'c2'] }, { id: 'big', members: ['g1', 'g2'] }],
    now: nowConst,
    random: seqRandom([0]),
  });
  // little 全堵（队列 8 ≥ sem 8）；big 队列全空，g2 有 spare 3
  m.updateMembers(recs(['c1', 'little', 4, 4, 4], ['c2', 'little', 4, 4, 4], ['g1', 'big', 4, 4, 0], ['g2', 'big', 4, 1, 0]));
  const v = m.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: true });
  assert.equal(v.allowed, true);
  assert.equal(v.why, 'steal-ok');
  assert.equal(v.bigPoolId, 'big');
  assert.equal(v.targetMemberId, 'g2'); // 唯一 busy<sem 成员
  assert.equal(v.borrowLimit, 2); // max(1, floor(0.25×C_big=8))
  assert.equal(v.borrowed, 0);
  // 守卫①②③：batch / quality-tolerant / little 池
  assert.equal(m.canSteal({ poolId: 'lit', priority: 'normal', qualityTolerant: true }).allowed, false);
  assert.equal(m.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: false }).allowed, false);
  assert.equal(m.canSteal({ poolId: 'big', priority: 'batch', qualityTolerant: true }).allowed, false);
  assert.equal(m.canSteal({ poolId: 'nope', priority: 'batch', qualityTolerant: true }).allowed, false);
  // 守卫④：池总队长 < 池总 sem → 不算拥堵
  m.updateMembers(recs(['c1', 'little', 4, 4, 3], ['c2', 'little', 4, 4, 3], ['g1', 'big', 4, 4, 0], ['g2', 'big', 4, 1, 0]));
  assert.equal(m.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: true }).why, 'little-not-congested');
  // 守卫⑤：big 队列非空 / 全员 busy≥sem → 不借
  m.updateMembers(recs(['c1', 'little', 4, 4, 4], ['c2', 'little', 4, 4, 4], ['g1', 'big', 4, 4, 1], ['g2', 'big', 4, 1, 0]));
  assert.equal(m.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: true }).allowed, false);
  m.updateMembers(recs(['c1', 'little', 4, 4, 4], ['c2', 'little', 4, 4, 4], ['g1', 'big', 4, 4, 0], ['g2', 'big', 4, 4, 0]));
  assert.equal(m.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: true }).why, 'no-idle-big');
});

test('work-steal：借用额度记账（一次性、离场还、小池保底 1、不写绑定不计迁移）', () => {
  const m = new PoolManager({
    pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1', 'g2'] }],
    now: nowConst,
    random: seqRandom([0]),
  });
  m.updateMembers(recs(['c1', 'little', 4, 4, 4], ['g1', 'big', 4, 4, 0], ['g2', 'big', 4, 1, 0]));
  assert.equal(m.acquireBorrow('big'), true);
  assert.equal(m.acquireBorrow('big'), true);
  assert.equal(m.acquireBorrow('big'), false); // 额度尽（上限 2）
  const v = m.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: true });
  assert.equal(v.allowed, false);
  assert.equal(v.why, 'borrow-quota-exhausted'); // 守卫⑥
  assert.equal(v.borrowed, 2);
  assert.equal(v.borrowLimit, 2);
  m.releaseBorrow('big'); // 离场即还额度
  assert.equal(m.acquireBorrow('big'), true);
  m.releaseBorrow('big');
  m.releaseBorrow('big'); // 超额归还夹到 0
  assert.equal(m.acquireBorrow('big'), true);
  // C_big=2 → max(1, floor(0.5)) = 1（保底 1，§5.8.2 取整规则）
  const m2 = new PoolManager({ pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1'] }], now: nowConst, random: seqRandom([0]) });
  m2.updateMembers(recs(['c1', 'little', 4, 4, 4], ['g1', 'big', 2, 1, 0]));
  const v2 = m2.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: true });
  assert.equal(v2.borrowLimit, 1);
  assert.equal(m2.acquireBorrow('big'), true);
  assert.equal(m2.acquireBorrow('big'), false);
  // 借用不写绑定、不计迁移
  assert.equal(m2.affinityView().cacheMigrate, 0);
  assert.equal(m2.affinityView().pools.lit.bindings, 0);
});

test('work-steal：拥堵计数 Σ(busy+queue) ≥ Σsem 与 borrow-limit 分支可达（A-D3 单测复核）', () => {
  // 2026-11-01 核验 A-D3（exp4a ②d）：e2e 观察到「1 busy + 1 queued + sem=1 时
  // why=little-not-congested、borrow-limit 未触达」。单测级复核结论：计数源
  // （busy+queueLen 对 Σsem）本身正确，borrow-limit 分支可达；e2e 现象是
  // steal 评估先于入队的时序伪影（B 评估时另一 batch 请求尚未计入 little 队列
  // ——canSteal 在准入前评估，见 gateway runScheduled 顺序）。本测试用 e2e
  // 同款最小数字锁定两条口径：
  const m = new PoolManager({
    pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1'] }],
    now: nowConst,
    random: seqRandom([0]),
  });
  // ① little 单成员 sem=1、busy=1、queue=1：Σqueue(1) ≥ Σsem(1) → 拥堵成立
  m.updateMembers(recs(['c1', 'little', 1, 1, 1], ['g1', 'big', 2, 0, 0]));
  const v1 = m.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: true });
  assert.equal(v1.allowed, true, 'busy+queue(1) >= sem(1) counts as congested');
  assert.equal(v1.borrowLimit, 1, 'borrow limit = max(1, floor(0.25×C_big=2)) = 1');
  // ② 首借成功后第二并发拒于 borrow-quota-exhausted（分支可达性锁定）
  assert.equal(m.acquireBorrow('big'), true, 'first borrow ok');
  const v2 = m.canSteal({ poolId: 'lit', priority: 'batch', qualityTolerant: true });
  assert.equal(v2.allowed, false);
  assert.equal(v2.why, 'borrow-quota-exhausted', 'borrow-limit branch reachable (A-D3)');
  m.releaseBorrow('big');
});

// ---------- 7. 类型路由 ----------

test('类型路由：x-agentos-pool 合法才认，非法忽略走路径 alias，头优先于 alias', () => {
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a'] }, { id: 'big', members: ['c'] }], now: nowConst, random: seqRandom([0]) });
  m.updateMembers(recs(['a', 'little', 2, 0, 0], ['c', 'big', 2, 0, 0]));
  assert.equal(m.resolvePoolForRequest({ 'x-agentos-pool': 'SIM' }, []).poolId, 'sim'); // 头（大小写归一）
  assert.equal(m.resolvePoolForRequest({ 'x-agentos-pool': 'nope' }, []).poolId, null); // 非法头忽略 → 无池
  assert.equal(m.resolvePoolForRequest({ 'x-agentos-pool': 'nope' }, [], 'big').poolId, 'big'); // 非法头 → alias
  assert.equal(m.resolvePoolForRequest({}, [], 'big').poolId, 'big'); // alias 命中池表
  assert.equal(m.resolvePoolForRequest({ 'x-agentos-pool': 'sim' }, [], 'big').poolId, 'sim'); // 合法头优先于 alias
  assert.equal(m.resolvePoolForRequest({}, []).poolId, null); // 两者皆无 → null（回退路径寻址）
  const dead = new PoolManager({ pools: [{ id: 'sim', members: [] }], now: nowConst });
  assert.equal(dead.resolvePoolForRequest({}, [], 'sim').poolId, 'sim');
  assert.equal(dead.resolvePoolForRequest({}, [], 'sim').memberId, null); // 成员全灭 → 池不可用
});

// ---------- 8. stats 视图 ----------

test('stats：affinityView 定版形状（cacheMigrate 恒为数字）', () => {
  const m = new PoolManager({ pools: [{ id: 'sim', members: ['a', 'b'], affinity: 'session-chain' }], now: nowConst, random: seqRandom([0]) });
  m.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const fresh = m.affinityView();
  assert.equal(typeof fresh.cacheMigrate, 'number'); // E6 探测读它，恒为数字
  assert.equal(fresh.cacheMigrate, 0);
  assert.deepEqual(Object.keys(fresh.pools.sim), ['mode', 'bindings', 'hotClasses', 'members', 'borrowed', 'borrowLimit']); // v0.7.0 补 borrow 计数
  assert.equal(fresh.pools.sim.mode, 'session-chain');
  assert.equal(fresh.pools.sim.bindings, 0);
  assert.deepEqual([...fresh.pools.sim.hotClasses], []);
  assert.deepEqual(fresh.pools.sim.members.a, { bound: 0, windowShare: 0 });
  const r = m.resolvePoolForRequest({ 'x-deepseek-harness-session-id': 'sv' }, [{ role: 'user', content: 'v' }]);
  const v2 = m.affinityView();
  assert.equal(v2.pools.sim.bindings, 1);
  assert.equal(v2.pools.sim.borrowed, 0); // 未借用
  assert.equal(v2.pools.sim.borrowLimit, 2); // max(1, floor(0.25 × Σ成员 sem=4+4))
  const placedOn = r.memberId;
  assert.equal(v2.pools.sim.members[placedOn].bound, 1);
  assert.equal(v2.pools.sim.members[placedOn].windowShare, 1); // 唯一放置 → 窗口占比 1
  const other = placedOn === 'a' ? 'b' : 'a';
  assert.equal(v2.pools.sim.members[other].windowShare, 0);
  m.resolvePoolForRequest({ 'x-deepseek-harness-session-id': 's3' }, [{ role: 'user', content: 'u' }]);
  const v3 = m.affinityView();
  const sum = Object.values(v3.pools.sim.members).reduce((acc, x) => acc + x.windowShare, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9); // windowShare 归一
  assert.equal(v3.cacheMigrate, 0);
  // 缺省档位 = prefix-hash（§14 降级档缺省）
  const m2 = new PoolManager({ pools: [{ id: 'sim', members: ['a'] }], now: nowConst });
  assert.equal(m2.affinityView().pools.sim.mode, 'prefix-hash');
});

// ---------- 9. 持久化 ----------

test('持久化：round-trip（重启不丢绑定），首启 ENOENT 静默', async () => {
  const { store, io } = memIo();
  const path = 'mem://pool.json';
  const warns = [];
  const opts = {
    pools: [{ id: 'sim', members: ['a', 'b'] }],
    persist: { path, io },
    now: nowConst,
    random: seqRandom([0]),
    onWarn: (w) => warns.push(w),
  };
  const m1 = new PoolManager(opts);
  await m1.load(); // 首启：ENOENT 静默空表
  assert.equal(warns.length, 0);
  const msgs = [{ role: 'user', content: 'persist-me' }];
  const r1 = m1.resolvePoolForRequest({}, msgs);
  await m1.flush();
  const parsed = JSON.parse(store.get(path));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.bindings.length, 1);
  assert.deepEqual(Object.keys(parsed.bindings[0]), ['k', 'member', 't']); // 注记定版格式逐字段
  assert.equal(parsed.bindings[0].k, r1.bindingKey);
  assert.equal(parsed.bindings[0].member, r1.memberId);
  assert.equal(parsed.bindings[0].t, NOW);
  // 重启：新实例 load → 绑定恢复；网关注入成员实况后 → 同成员零迁移
  const m2 = new PoolManager(opts);
  await m2.load();
  m2.updateMembers(recs(['a', 'little', 4, 0, 0], ['b', 'little', 4, 0, 0]));
  const r2 = m2.resolvePoolForRequest({}, msgs);
  assert.equal(r2.memberId, r1.memberId);
  assert.equal(r2.events.length, 0);
  assert.equal(m2.affinityView().cacheMigrate, 0);
  assert.equal(m2.affinityView().pools.sim.bindings, 1);
});

test('持久化：未知成员行丢弃 + 损坏/版本不匹配空表启动不抛', async () => {
  const { store, io } = memIo();
  const path = 'mem://pool.json';
  const warns = [];
  const opts = {
    pools: [{ id: 'sim', members: ['a', 'b'] }],
    persist: { path, io },
    now: nowConst,
    random: seqRandom([0]),
    onWarn: (w) => warns.push(w),
  };
  store.set(path, JSON.stringify({
    version: 1,
    bindings: [
      { k: 'pfx:aaaaaaaaaaaaaaaa', member: 'ghost', t: 5 }, // 未知成员
      { k: 'pfx:bbbbbbbbbbbbbbbb', member: 'a', t: 6 },
    ],
  }));
  const m = new PoolManager(opts);
  await m.load(); // 不抛
  assert.equal(m.affinityView().pools.sim.bindings, 1); // ghost 行丢弃，合法行保留
  assert.equal(m.affinityView().pools.sim.members.a.bound, 1);
  assert.ok(warns.some((w) => w.includes('unknown-member')));
  // 损坏 JSON → 空表启动 + 留痕
  warns.length = 0;
  store.set(path, '{not-json');
  const m2 = new PoolManager(opts);
  await m2.load();
  assert.equal(m2.affinityView().pools.sim.bindings, 0);
  assert.ok(warns.some((w) => w.includes('corrupt')));
  // 版本不匹配 → 同样空表启动
  warns.length = 0;
  store.set(path, JSON.stringify({ version: 2, bindings: [] }));
  const m3 = new PoolManager(opts);
  await m3.load();
  assert.equal(m3.affinityView().pools.sim.bindings, 0);
  assert.ok(warns.some((w) => w.includes('version or shape')));
  // 空表启动后路由照常（绝不拒启）
  m2.updateMembers(recs(['a', 'little', 2, 0, 0], ['b', 'little', 2, 0, 0]));
  assert.notEqual(m2.resolvePoolForRequest({}, [{ role: 'user', content: 'z' }]).memberId, null);
});

test('持久化：debounce 落盘 + 写失败仅告警 + 多池 pool 字段与双向兼容', async () => {
  const { store, io } = memIo();
  const warns = [];
  const path = 'mem://pool.json';
  const m = new PoolManager({
    pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1'] }],
    persist: { path, io, debounceMs: 15, poolId: 'lit' },
    now: nowConst,
    random: seqRandom([0]),
    onWarn: (w) => warns.push(w),
  });
  m.updateMembers(recs(['c1', 'little', 2, 0, 0], ['g1', 'big', 2, 0, 0]));
  await sleep(30);
  assert.equal(store.has(path), false); // 无变更不写
  m.resolvePoolForRequest({}, [{ role: 'user', content: 'deb' }], 'lit');
  await sleep(5);
  assert.equal(store.has(path), false); // debounce 窗口内未落盘
  await sleep(30);
  assert.equal(store.has(path), true); // debounce 到期自动落盘
  const parsed = JSON.parse(store.get(path));
  assert.equal(parsed.bindings.length, 1);
  assert.equal(parsed.bindings[0].pool, 'lit'); // 多池行内追加 pool 防互踩
  assert.deepEqual(Object.keys(parsed.bindings[0]), ['k', 'member', 't', 'pool']);
  // 加载端双向兼容：无 pool 字段的单池行归 persist 池
  store.set(path, JSON.stringify({ version: 1, bindings: [{ k: 'pfx:cccccccccccccccc', member: 'c1', t: 9 }] }));
  const m2 = new PoolManager({
    pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1'] }],
    persist: { path, io, poolId: 'lit' },
    now: nowConst,
    random: seqRandom([0]),
  });
  await m2.load();
  assert.equal(m2.affinityView().pools.lit.bindings, 1);
  // 写失败仅告警不抛，内存绑定仍在
  warns.length = 0;
  const failing = { readFile: io.readFile, writeFile: async () => { throw new Error('disk on fire'); } };
  const m3 = new PoolManager({
    pools: [{ id: 'sim', members: ['a'] }],
    persist: { path: 'mem://x.json', io: failing },
    now: nowConst,
    random: seqRandom([0]),
    onWarn: (w) => warns.push(w),
  });
  m3.updateMembers(recs(['a', 'little', 2, 0, 0]));
  m3.resolvePoolForRequest({}, [{ role: 'user', content: 'fail' }]);
  await m3.flush(); // 不抛
  assert.ok(warns.some((w) => w.includes('persist write failed')));
  assert.equal(m3.affinityView().pools.sim.bindings, 1);
  // 多池未指定 poolId → 持久化停用并告警一次
  warns.length = 0;
  const m4 = new PoolManager({
    pools: [{ id: 'lit', members: ['c1'] }, { id: 'big', members: ['g1'] }],
    persist: { path, io },
    now: nowConst,
    random: seqRandom([0]),
    onWarn: (w) => warns.push(w),
  });
  m4.updateMembers(recs(['c1', 'little', 2, 0, 0], ['g1', 'big', 2, 0, 0]));
  m4.resolvePoolForRequest({}, [{ role: 'user', content: 'x' }], 'lit');
  await m4.flush();
  assert.ok(warns.some((w) => w.includes('persistence disabled')));
});
