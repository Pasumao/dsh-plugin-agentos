/**
 * tests/telemetry/shadow-report.test.mjs — E15 影子期工具链单测
 * （src/gateway/shadow-report.ts：判据器 / §14 建议器 / 基线聚合 / 周期落盘）。
 *
 * 验证面：
 *  - judgeShadowSampleSize：恰 200 / 恰 20 双边界、双缺单缺、阈值注入、
 *    fan-out 桶语义定案（'5-9'+'10+'，'2-4' 不计——永不虚报）、detail 人读；
 *  - suggestConfigTuning：高峰轨迹 → 数值方向正确、burst ≥ baseConcurrency、
 *    L_target 维持 M9、空剖面回退默认、纯函数性；
 *  - summarizeShadowBaseline：流式占比、429 三态（parked 契约外防御）、
 *    ttft 分位、空输入、无关事件忽略；
 *  - startShadowProfileDumping：原子写调用序（mkdir→write tmp→rename）、启动即落、
 *    周期写、stop 后不再写、写失败 fail-open 不抛、logDir 缺省 no-op、
 *    文件形状（kind/version/ts/timestamps/profile/judge）。
 * 判据器/建议器/聚合全程纯函数直喂合成剖面；落盘循环注入 fsImpl + nowImpl + 短 interval。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  judgeShadowSampleSize,
  suggestConfigTuning,
  summarizeShadowBaseline,
  startShadowProfileDumping,
  SHADOW_DUMP_INTERVAL_MS,
} from '../../dist/gateway/shadow-report.js';
import { ShadowTelemetry } from '../../dist/gateway/shadow-telemetry.js';
import { GatewayEvents } from '../../dist/gateway/events.js';

/** 合成剖面工厂（ShadowProfile 全字段，按测试覆盖子对象）。 */
function makeProfile(over = {}) {
  return {
    shadow: true,
    fanout: { windowMs: 5000, activeWindows: 0, histogram: { '1': 0, '2-4': 0, '5-9': 0, '10+': 0 } },
    prefixCollapse: { windowSize: 256, samples: 0, distinctPfxKeys: 0, collapseRate: 0 },
    trajectory: { intervalMs: 1000, spanMs: 300_000, values: [], inFlightNow: 0 },
    loopTaxMs: null,
    collectedAt: 1_000_000,
    ...over,
  };
}

/** 用真实 ShadowTelemetry 产剖面（假时钟；验判据器端到端桶语义用）。 */
function profileFromTelemetry(plan) {
  const state = { t: 1_000_000 };
  const events = new GatewayEvents();
  const tel = new ShadowTelemetry({ shadow: true, clock: () => state.t });
  tel.attach(events);
  for (const step of plan) {
    if (step.advance) { state.t += step.advance; continue; }
    for (let i = 0; i < (step.times ?? 1); i++) {
      events.emit('admission', {
        id: `e-${Math.random().toString(36).slice(2, 8)}`,
        upstream: 'u1',
        action: step.action ?? 'queued',
        identityKey: step.key,
        identityMode: 'pfx',
      });
    }
  }
  const p = tel.profile();
  tel.dispose();
  return p;
}

// ---------- ① 判据器 ----------

test('judge: 空剖面双缺 → pass=false、两计数为 0、detail 指认双缺口', () => {
  const r = judgeShadowSampleSize(makeProfile());
  assert.equal(r.validSamples, 0);
  assert.equal(r.fanout4Windows, 0);
  assert.equal(r.pass, false);
  assert.ok(r.detail.includes('缺有效样本'), 'detail 指认缺样本');
  assert.ok(r.detail.includes('缺高峰窗'), 'detail 指认缺高峰窗');
});

test('judge: 恰 200 样本 + 0 高峰窗 → 单缺（≥ 语义边界、不虚过）', () => {
  const r = judgeShadowSampleSize(makeProfile({ prefixCollapse: { windowSize: 256, samples: 200, distinctPfxKeys: 1, collapseRate: 0 } }));
  assert.equal(r.validSamples, 200);
  assert.equal(r.pass, false, '高峰窗 0 < 20 仍不达标');
  assert.ok(r.detail.includes('缺高峰窗'));
  assert.ok(!r.detail.includes('缺有效样本'), '样本侧已达标不指认');
});

test('judge: 恰 20 高峰窗 + 199 样本 → 单缺', () => {
  const r = judgeShadowSampleSize(makeProfile({
    prefixCollapse: { windowSize: 256, samples: 199, distinctPfxKeys: 0, collapseRate: 0 },
    fanout: { windowMs: 5000, activeWindows: 20, histogram: { '1': 0, '2-4': 0, '5-9': 12, '10+': 8 } },
  }));
  assert.equal(r.fanout4Windows, 20);
  assert.equal(r.pass, false, '样本 199 < 200 仍不达标');
  assert.ok(r.detail.includes('缺有效样本'));
});

test('judge: 恰 200 + 恰 20 → pass=true（双边界同时压线）', () => {
  const r = judgeShadowSampleSize(makeProfile({
    prefixCollapse: { windowSize: 256, samples: 200, distinctPfxKeys: 0, collapseRate: 0 },
    fanout: { windowMs: 5000, activeWindows: 20, histogram: { '1': 0, '2-4': 0, '5-9': 20, '10+': 0 } },
  }));
  assert.equal(r.validSamples, 200);
  assert.equal(r.fanout4Windows, 20);
  assert.equal(r.pass, true);
  assert.ok(r.detail.includes('判据达标'));
});

test('judge: 阈值可注入——自定义阈值与 0 阈值（恒达标）语义', () => {
  const p = makeProfile({ prefixCollapse: { windowSize: 256, samples: 5, distinctPfxKeys: 0, collapseRate: 0 } });
  assert.equal(judgeShadowSampleSize(p, { minValidSamples: 5, minFanout4Windows: 0 }).pass, true, '压线自定义阈值');
  assert.equal(judgeShadowSampleSize(p, { minValidSamples: 0, minFanout4Windows: 0 }).pass, true, '0 阈值恒达标');
  assert.equal(judgeShadowSampleSize(p, { minValidSamples: 6 }).pass, false, '超阈值即缺');
  // 非法阈值（负数/NaN）回退缺省——等价缺省判据
  const r = judgeShadowSampleSize(p, { minValidSamples: -1, minFanout4Windows: Number.NaN });
  assert.equal(r.pass, judgeShadowSampleSize(p).pass);
});

test('judge: fan-out 桶语义定案——fanout4Windows = \'5-9\'+\'10+\'，\'2-4\' 永不计入', () => {
  const r = judgeShadowSampleSize(makeProfile({
    fanout: { windowMs: 5000, activeWindows: 30, histogram: { '1': 5, '2-4': 20, '5-9': 3, '10+': 2 } },
  }));
  assert.equal(r.fanout4Windows, 5, "'5-9'=3 + '10+'=2；'2-4'=20 不计（fan-out 2/3 不虚报 ≥4）");
  assert.ok(r.detail.includes("'5-9'=3") && r.detail.includes("'10+'=2"), 'detail 给出桶读数出处');
});

test('judge: 端到端——真实 ShadowTelemetry 剖面过判据器（塌缩窗样本 + 滑窗高峰）', () => {
  const plan = [];
  for (let i = 0; i < 210; i++) plan.push({ key: `pfx:bulk${i % 3}` }); // 210 次到达（同窗 70/key → '10+'）
  const p = profileFromTelemetry(plan);
  const r = judgeShadowSampleSize(p);
  assert.equal(r.validSamples, 210);
  assert.ok(r.fanout4Windows >= 1, '70 次到达/键落 10+ 桶');
  assert.equal(r.pass, false, '单快照高峰窗点值达不到 20——须 dump 序列聚合（判据语义如实）');
});

// ---------- ② §14 建议器 ----------

test('suggest: 高峰轨迹合成剖面 → baseConcurrency=轨迹 p90 上取整、方向正确', () => {
  const values = [];
  for (let i = 0; i < 100; i++) values.push(i < 85 ? 2 : 20); // 升序后第 90 位（p90 最近秩）落在 20 段
  const p = makeProfile({
    trajectory: { intervalMs: 1000, spanMs: 300_000, values, inFlightNow: 18 },
    fanout: { windowMs: 5000, activeWindows: 3, histogram: { '1': 1, '2-4': 0, '5-9': 2, '10+': 0 } },
  });
  const s = suggestConfigTuning(p);
  assert.equal(s.baseConcurrency, 20, 'p90=20 → ceil=20');
  assert.equal(s.burst, 20, '最高非空桶 5-9 代表值 9，但恒 ≥ baseConcurrency=20');
  assert.equal(s.latencyTargetMs, 350, '剖面无 TTFT 面 → 维持 M9 定版');
  assert.ok(s.rationale.length >= 3, '每键至少一条依据');
  assert.ok(s.rationale.every((x) => typeof x === 'string' && x.length > 0), 'rationale 全非空');
  assert.ok(s.rationale[0].includes('p90=20'), 'baseConcurrency 依据给出分位出处');
  assert.ok(s.rationale[1].includes("'5-9'"), 'burst 依据给出直方出处');
  assert.ok(s.rationale[2].includes('350'), 'L_target 依据给出 M9 出处');
});

test('suggest: 空剖面（enforce 形状）→ 回退 §14 默认 baseConcurrency=4、burst 派生=4', () => {
  const s = suggestConfigTuning(makeProfile());
  assert.equal(s.baseConcurrency, 4);
  assert.equal(s.burst, 4, '直方无活跃窗 → burst = baseConcurrency（§5.6 派生=C）');
  assert.equal(s.latencyTargetMs, 350);
  assert.ok(s.rationale[0].includes('回退'), '依据说明回退而非硬凑');
});

test('suggest: burst 取最高非空桶代表值（1/4/9/10）且恒 ≥ baseConcurrency', () => {
  const mk = (histo) => suggestConfigTuning(makeProfile({
    trajectory: { intervalMs: 1000, spanMs: 300_000, values: [1], inFlightNow: 1 }, // p90=1 → baseConcurrency=1
    fanout: { windowMs: 5000, activeWindows: 1, histogram: histo },
  }));
  assert.equal(mk({ '1': 3, '2-4': 0, '5-9': 0, '10+': 0 }).burst, 1, '最高非空桶 \'1\' 代表值 1 = max(base=1, 1)');
  assert.equal(mk({ '1': 0, '2-4': 2, '5-9': 0, '10+': 0 }).burst, 4, '\'2-4\' 代表值 4（抬过 base=1）');
  assert.equal(mk({ '1': 0, '2-4': 0, '5-9': 5, '10+': 0 }).burst, 9, '\'5-9\' 代表值 9');
  assert.equal(mk({ '1': 9, '2-4': 0, '5-9': 0, '10+': 1 }).burst, 10, '\'10+\' 代表值 10（至少 10）');
});

test('suggest: L_target 恒维持 M9 定版 350，rationale 说明剖面无 TTFT 面', () => {
  const s = suggestConfigTuning(makeProfile({
    trajectory: { intervalMs: 1000, spanMs: 300_000, values: [10, 10], inFlightNow: 10 },
  }));
  assert.equal(s.latencyTargetMs, 350);
  assert.ok(s.rationale.some((x) => x.includes('TTFT') && x.includes('350')), '依据写明数据缺口与出处');
});

test('suggest: 纯函数——同输入两次调用全等、且不修改输入剖面', () => {
  const p = makeProfile({
    trajectory: { intervalMs: 1000, spanMs: 300_000, values: [3, 7, 11], inFlightNow: 11 },
    fanout: { windowMs: 5000, activeWindows: 2, histogram: { '1': 0, '2-4': 1, '5-9': 1, '10+': 0 } },
  });
  const before = JSON.stringify(p);
  const a = suggestConfigTuning(p);
  const b = suggestConfigTuning(p);
  assert.deepEqual(a, b, '纯函数：同输入同输出');
  assert.equal(JSON.stringify(p), before, '输入剖面未被修改');
});

// ---------- ③ 基线聚合 ----------

test('baseline: 流式占比——stream 布尔逐条统计、占比 = stream/usage', () => {
  const s = summarizeShadowBaseline([
    { type: 'usage', payload: { stream: true, ttftMs: null } },
    { type: 'usage', payload: { stream: true, ttftMs: 200 } },
    { type: 'usage', payload: { stream: false, ttftMs: null } },
  ]);
  assert.equal(s.usageTotal, 3);
  assert.equal(s.streamCount, 2);
  assert.ok(Math.abs(s.streamRatio - 2 / 3) < 1e-12);
});

test('baseline: 429 三态计数——absorbed/passthrough 契约两态 + parked 契约外防御位', () => {
  const s = summarizeShadowBaseline([
    { type: 'status429', payload: { action: 'absorbed', attempt: 1, retryAfterMs: null } },
    { type: 'status429', payload: { action: 'absorbed', attempt: 2, retryAfterMs: 500 } },
    { type: 'status429', payload: { action: 'passthrough', attempt: 3, retryAfterMs: 1000 } },
    { type: 'status429', payload: { action: 'parked', attempt: 4, retryAfterMs: 800 } }, // 现行契约无此态——ndjson 重放防御
  ]);
  assert.deepEqual(s.status429, { absorbed: 2, parked: 1, passthrough: 1 });
});

test('baseline: 空事件数组 → 全零、占比 0、ttft 分位 null', () => {
  const s = summarizeShadowBaseline([]);
  assert.deepEqual(s, {
    usageTotal: 0, streamCount: 0, streamRatio: 0,
    ttft: { samples: 0, p50Ms: null, p90Ms: null },
    status429: { absorbed: 0, parked: 0, passthrough: 0 },
  });
});

test('baseline: ttft 分位——非 null 样本入池、null 不计、p50/p90 最近秩', () => {
  const ttfts = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
  const s = summarizeShadowBaseline(ttfts.map((ms, i) => ({ type: 'usage', payload: { stream: i % 2 === 0, ttftMs: ms } })));
  assert.equal(s.ttft.samples, 10);
  assert.equal(s.ttft.p50Ms, 500, '最近秩 p50：ceil(0.5×10)-1=第 5 个');
  assert.equal(s.ttft.p90Ms, 900, '最近秩 p90：ceil(0.9×10)-1=第 9 个');
  const withNull = summarizeShadowBaseline([
    { type: 'usage', payload: { stream: true, ttftMs: null } },
    { type: 'usage', payload: { stream: true, ttftMs: 50 } },
  ]);
  assert.equal(withNull.ttft.samples, 1, 'ttftMs=null 不计样本');
  assert.equal(withNull.ttft.p50Ms, 50);
});

test('baseline: 无关事件类型忽略、usage 非法 ttft 不毒化分位', () => {
  const s = summarizeShadowBaseline([
    { type: 'admission', payload: { action: 'queued', identityKey: 'k' } },
    { type: 'circuit', payload: { upstream: 'u', from: 'closed', to: 'open', why: 'x' } },
    { type: 'usage', payload: { stream: false, ttftMs: Number.NaN } },
    { type: 'usage', payload: { stream: false, ttftMs: -5 } },
  ]);
  assert.equal(s.usageTotal, 2, 'usage 计数含非法 ttft 行');
  assert.equal(s.ttft.samples, 0, 'NaN/负值不计入分位');
  assert.equal(s.status429.absorbed, 0);
});

// ---------- ④ 周期快照落盘 ----------

/** 记录调用序的假 fs。 */
function fakeFs() {
  const calls = [];
  const files = new Map();
  return {
    calls,
    files,
    io: {
      mkdirSync: (p, o) => calls.push(['mkdirSync', p]),
      writeFileSync: (p, data) => { calls.push(['writeFileSync', p]); files.set(p, data); },
      renameSync: (o, n) => calls.push(['renameSync', o, n]),
    },
  };
}

const PROFILE = makeProfile({
  fanout: { windowMs: 5000, activeWindows: 1, histogram: { '1': 1, '2-4': 0, '5-9': 0, '10+': 0 } },
  prefixCollapse: { windowSize: 256, samples: 7, distinctPfxKeys: 1, collapseRate: 1 / 7 },
});
const TELEMETRY = { profile: () => PROFILE };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 落盘路径期望值（经 node:path 组装——win32 分隔符与实现一致）。 */
const LOGDIR = '/logs';
const FINAL_PATH = join(LOGDIR, 'shadow-profile.json');
const TMP_PATH = `${FINAL_PATH}.tmp`;

test('dump: 启动即落一拍 + 原子写调用序 mkdir→write(.tmp)→rename(→shadow-profile.json)', () => {
  const fs = fakeFs();
  const dumper = startShadowProfileDumping({ telemetry: TELEMETRY, logDir: LOGDIR, fsImpl: fs.io, nowImpl: () => 42, intervalMs: 60_000 });
  dumper.stop();
  assert.equal(fs.calls.length, 3, '启动即同步落盘一次');
  assert.deepEqual(fs.calls[0], ['mkdirSync', LOGDIR]);
  assert.deepEqual(fs.calls[1], ['writeFileSync', TMP_PATH]);
  assert.deepEqual(fs.calls[2], ['renameSync', TMP_PATH, FINAL_PATH]);
});

test('dump: 周期写——短 interval 多拍落盘、dumpCount 递增、ts 取 nowImpl', async () => {
  let t = 100;
  const fs = fakeFs();
  const dumper = startShadowProfileDumping({ telemetry: TELEMETRY, logDir: '/logs', fsImpl: fs.io, nowImpl: () => t, intervalMs: 20 });
  try {
    await sleep(140);
    const writes = fs.calls.filter((c) => c[0] === 'writeFileSync').length;
    assert.ok(writes >= 3, `初始 1 拍 + 周期拍（实得 ${writes}）`);
    const last = JSON.parse(fs.files.get(TMP_PATH));
    assert.equal(last.timestamps.dumpCount, writes, 'dumpCount 与写盘次数一致');
    assert.ok(last.ts >= 100, 'ts 来自注入时钟');
    const first = last.timestamps.firstDumpAt;
    assert.equal(first, 100, 'firstDumpAt = 首拍时刻');
  } finally { dumper.stop(); }
});

test('dump: stop 后不再写（幂等 stop 可重复调）', async () => {
  const fs = fakeFs();
  const dumper = startShadowProfileDumping({ telemetry: TELEMETRY, logDir: '/logs', fsImpl: fs.io, nowImpl: () => 1, intervalMs: 20 });
  await sleep(60);
  dumper.stop();
  dumper.stop();
  const writesAtStop = fs.calls.filter((c) => c[0] === 'writeFileSync').length;
  await sleep(90);
  const writesAfter = fs.calls.filter((c) => c[0] === 'writeFileSync').length;
  assert.equal(writesAfter, writesAtStop, 'stop 后零新增写盘');
});

test('dump: 写失败 fail-open——不抛、onError 逐次告警、循环继续重试', async () => {
  const errors = [];
  const calls = [];
  let t = 0;
  const dumper = startShadowProfileDumping({
    telemetry: TELEMETRY, logDir: '/logs', intervalMs: 20, nowImpl: () => ++t,
    onError: (e) => errors.push(e),
    fsImpl: {
      mkdirSync: () => {},
      writeFileSync: (p) => { calls.push(p); throw new Error('disk full'); },
      renameSync: () => { throw new Error('unreachable'); },
    },
  });
  try {
    await sleep(90);
    assert.ok(calls.length >= 2, 'fail-open 后循环继续重试');
    assert.equal(errors.length, calls.length, '每次失败恰好告警一次');
    assert.ok(errors.every((e) => e instanceof Error && e.message === 'disk full'));
  } finally { dumper.stop(); }
});

test('dump: 非法 intervalMs（0/负/NaN）回退缺省 60000——不抛、启动拍照常', () => {
  assert.equal(SHADOW_DUMP_INTERVAL_MS, 60_000);
  for (const bad of [0, -5, Number.NaN]) {
    const fs = fakeFs();
    const dumper = startShadowProfileDumping({ telemetry: TELEMETRY, logDir: '/logs', fsImpl: fs.io, nowImpl: () => 1, intervalMs: bad });
    dumper.stop();
    assert.equal(fs.calls.length, 3, `intervalMs=${bad} 仍启动即落一拍`);
  }
});

test('dump: logDir 缺省/空串 → no-op dumper（不触 io、无定时器、stop 可调）', async () => {
  const fs = fakeFs();
  for (const logDir of [undefined, '']) {
    const dumper = startShadowProfileDumping({ telemetry: TELEMETRY, logDir, fsImpl: fs.io, nowImpl: () => 1 });
    dumper.stop();
  }
  await sleep(40);
  assert.equal(fs.calls.length, 0, '零 io 触碰');
});

test('dump: 文件形状——kind/version/ts/timestamps/profile/judge 逐字段核验', () => {
  const fs = fakeFs();
  const dumper = startShadowProfileDumping({ telemetry: TELEMETRY, logDir: '/logs', fsImpl: fs.io, nowImpl: () => 777, intervalMs: 60_000 });
  dumper.stop();
  const raw = fs.files.get(TMP_PATH);
  assert.ok(typeof raw === 'string' && raw.length > 2);
  const doc = JSON.parse(raw);
  assert.equal(doc.kind, 'agentos-shadow-profile');
  assert.equal(doc.version, 1);
  assert.equal(doc.ts, 777);
  assert.deepEqual(doc.timestamps, { profileCollectedAt: PROFILE.collectedAt, firstDumpAt: 777, dumpCount: 1 });
  assert.deepEqual(doc.profile, PROFILE, 'profile 深快照原样入文件');
  assert.deepEqual(doc.judge, judgeShadowSampleSize(PROFILE), 'judge 结果与判据器直算一致');
  assert.equal(doc.judge.validSamples, 7);
});

test('dump: 每拍重取剖面并重跑判据——telemetry.profile() 逐拍调用', async () => {
  let t = 0;
  let reads = 0;
  const telemetry = { profile: () => { reads++; return PROFILE; } };
  const fs = fakeFs();
  const dumper = startShadowProfileDumping({ telemetry, logDir: '/logs', fsImpl: fs.io, nowImpl: () => ++t, intervalMs: 20 });
  try {
    await sleep(80);
    assert.ok(reads >= 2, '初始拍 + 周期拍各自重取剖面（实得 ' + reads + '）');
  } finally { dumper.stop(); }
});
