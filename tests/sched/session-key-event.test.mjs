/**
 * session-key-event.test.mjs — v0.21.1 P1-6 修复回归：红灯判据载荷携带 sessionKey。
 *
 * 背景（2026-11-09 架构审查 P1-6）：§29.4-18 红灯旧判据 `identityKey.startsWith
 * ('sess:')` 永假——网关身份键恒 ext:/hdr:/pfx:/rt: 四前缀（会话盐键是
 * pfx:<hash>:sess:<sha16>，sha16 不可逆），与面板行键 sess:<uuid> 永不相交 ⇒
 * redBoard.mark / bus 'red' 从不触发，面板「阻塞态」整链死代码。
 *
 * 修复：SchedulableRequest.sessionKey（会话盐头原文，core sessionSaltOf 透传）随
 * admission timeout / backpressure 两条红灯判据载荷出（AdmissionEventPayload.
 * sessionKey），壳层据此构造行键 `sess:<sid>` 精确 join。本文件锁调度核侧：
 *   ① 队满 backpressure 载荷带 sessionKey；
 *   ② T1 硬顶 ADMISSION_TIMEOUT 载荷带 sessionKey（经 QItem 随迁）；
 *   ③ 缺省（无 sessionKey）载荷不落键（exactOptionalPropertyTypes 纪律）。
 * 壳层桥（index.ts 红灯桥 sess: 前缀构造）为纯字符串映射， join 语义由
 * tests/p5/taskmgr-core.test.mjs 的 RedLightBoard 行键粒度断言兜底。
 *
 * 运行：npm run build 后 `node --test tests/sched/session-key-event.test.mjs`。
 * 时钟全注入、零网络零真进程（harness 同 scheduler-core.test.mjs）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LlmScheduler } from '../../dist/kernel/scheduler.js';

function makeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

const QUIET_AIMD = { successStreak: 1_000_000, latencyTargetMs: null, settlementMs: 5_000 };

const makeSched = (ck, opts = {}) => new LlmScheduler(['u1'], opts.concurrency ?? 1, {
  admissionTimeoutMs: opts.admissionTimeoutMs ?? 10_000,
  queueHardCapMs: opts.queueHardCapMs ?? 600_000,
  rpm: null,
  ...(opts.queueMax !== undefined ? { queueMax: opts.queueMax } : {}),
  aimd: QUIET_AIMD,
  now: ck.now,
});

test('P1-6 ①: 队满 backpressure 载荷携带 sessionKey（行键 join 数据源）', async () => {
  const ck = makeClock();
  // queueHardCapMs 20s：测试尾部 advance 越 T1 让在队件确定性结算（dispose 不拒
  // 在队 gate——审查 P2 项，测试不得依赖它收尾，否则挂死全套）。
  const s = makeSched(ck, { concurrency: 1, queueMax: 1, admissionTimeoutMs: 10_000, queueHardCapMs: 20_000 });
  const admission = [];
  s.events.on('admission', (p) => admission.push(p));
  try {
    await s.acquire('u1', { identity: 'pfx:aa', priority: 'normal', enqueueTs: ck.now(), sessionKey: 'sess-uuid-1' });
    const queued = s.acquire('u1', { identity: 'pfx:bb', priority: 'normal', enqueueTs: ck.now(), sessionKey: 'sess-uuid-2' });
    await assert.rejects(
      s.acquire('u1', { identity: 'pfx:cc', priority: 'normal', enqueueTs: ck.now(), sessionKey: 'sess-uuid-3' }),
      (e) => e.code === 'BACKPRESSURE',
      '队满第三件 → BACKPRESSURE',
    );
    const bp = admission.find((p) => p.action === 'backpressure');
    assert.ok(bp, 'backpressure 事件在场');
    assert.equal(bp.sessionKey, 'sess-uuid-3', '载荷携带被拒请求的会话盐原文（红灯行键 join 源）');
    assert.ok(bp.identityKey.startsWith('pfx:'), '身份键仍是网关哈希键空间（卫生口径不变）');
    ck.advance(20_002);
    s.onTick();
    await assert.rejects(queued, (e) => e.code === 'ADMISSION_TIMEOUT', '尾部在队件经 T1 确定性结算（不悬挂）');
  } finally {
    s.dispose();
  }
});

test('P1-6 ②: T1 硬顶 ADMISSION_TIMEOUT 载荷携带 sessionKey（经 QItem 随迁）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, admissionTimeoutMs: 10_000, queueHardCapMs: 20_000 });
  const admission = [];
  s.events.on('admission', (p) => admission.push(p));
  try {
    await s.acquire('u1', { identity: 'hdr:block', priority: 'normal', enqueueTs: ck.now() });
    const p2 = s.acquire('u1', { identity: 'pfx:bb', priority: 'normal', enqueueTs: ck.now(), sessionKey: 'sid-ttl' });
    ck.advance(20_002);
    s.onTick();
    await assert.rejects(p2, (e) => e.code === 'ADMISSION_TIMEOUT', 'T1 硬顶真死');
    const to = admission.find((p) => p.action === 'timeout');
    assert.ok(to, 'timeout 事件在场');
    assert.equal(to.code, 'ADMISSION_TIMEOUT');
    assert.equal(to.sessionKey, 'sid-ttl', 'timeout 载荷携带 sessionKey（QItem 随迁）');
  } finally {
    s.dispose();
  }
});

test('P1-6 ③: 无 sessionKey → 载荷不落键（缺键 = 头缺席，红灯桥诚实降级）', async () => {
  const ck = makeClock();
  const s = makeSched(ck, { concurrency: 1, queueMax: 1, admissionTimeoutMs: 10_000, queueHardCapMs: 20_000 });
  const admission = [];
  s.events.on('admission', (p) => admission.push(p));
  try {
    await s.acquire('u1', { identity: 'rt:1.2.3.4', priority: 'normal', enqueueTs: ck.now() });
    const queued = s.acquire('u1', { identity: 'rt:1.2.3.4', priority: 'normal', enqueueTs: ck.now() });
    await assert.rejects(
      s.acquire('u1', { identity: 'rt:1.2.3.4', priority: 'normal', enqueueTs: ck.now() }),
      (e) => e.code === 'BACKPRESSURE',
    );
    const bp = admission.find((p) => p.action === 'backpressure');
    assert.ok(bp);
    assert.equal(bp.sessionKey, undefined, '键缺席 = 不落键（不误挂别的行）');
    assert.ok(!('sessionKey' in bp), '载荷无 sessionKey 键（exactOptionalPropertyTypes 纪律）');
    ck.advance(20_002);
    s.onTick();
    await assert.rejects(queued, (e) => e.code === 'ADMISSION_TIMEOUT', '尾部在队件经 T1 确定性结算（不悬挂）');
  } finally {
    s.dispose();
  }
});
