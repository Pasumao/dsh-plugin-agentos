/**
 * aimd.test.mjs — AimdController 三通道 AIMD 控制器 + 429 归因 + 对称小 AIMD 单测
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §5.5 / §5.6 / §14 / §25-E3-a/c/e）：
 *   1  默认参数与 median 纯函数          §5.5 minC=1/maxC=8/初始 4；§14 aimd.*（M9 L_target=350）
 *   2  通道一：并发域 429 乘减 + minC 封底   §5.5 通道一伪码 max(minC, floor(sem × β))
 *   3  通道一：超时同乘减                 §5.5「429 / 超时」
 *   4  5xx/网络错误不减、只断连击          §5.5「非拥塞信号」
 *   5  通道三：连击扩容 + onApply + maxC 封顶 §5.5 通道三 +「扩容 notify_all()」
 *   6  通道三 × 通道二联合门控（双条件）    §5.5「双条件同时满足才 +1」+ D10 连击保留
 *   7  通道二双条件门控：超标 + 积压正增 → 真减 §5.5 双条件门控
 *   8  通道二：超标 + 积压平稳 → 容忍（事件钩子）§5.5「只记日志容忍」防互打架
 *   9  median 而非均值（长尾不污染）       §5.5 采样口径
 *   10  偶数窗取中间平均                  §5.5 median 定义
 *   11  采样契约：失败/429/null/NaN 不入窗  §5.5「一律不入样本」
 *   12  L_target=null：通道二停用 + 门恒过    §14 显式 null 语义
 *   13  结算窗惰性触发                   §5.5「每 5s 墙钟」惰性化（D6）
 *   14  空窗结算仅翻窗                   p2-spec「无样本跳过判定仅翻窗」
 *   15  归因：亚秒 Retry-After → 并发域      §5.5 P1 拍板阈值 1500ms
 *   16  归因：X-RateLimit 头 → 速率域 / concurrent 头优先 §5.5 头形态
 *   17  归因：无头启发式（令牌桶触底布尔）    §5.5 兜底规则
 *   18  report429 并发域集成 + 归因留痕      §5.5「必须留归因决策日志」
 *   19  report429 速率域：sem 不动 + 委托桶    §5.5「RPM 型 429 不动 sem」+ F13
 *   20  速率域无头校准：默认窗 / 观察间隔      F13「无头按观察到的 429 间隔估计」
 *   21  rateAimdPolicy 纯函数             F13 罚 { factor, floor } + 三种校准源
 *   22  shadow 态只遥测不 apply             §5.5 shadow（A2/E15）
 *   23  轨迹环形缓冲容量 ≥100              §5.5「容量轨迹全程留痕」
 *   24  applyLimits 热更（§14.3）          夹逼 + 上调 notify + L_target 热改
 *   25  describe() 快照形状               stats 消费面 sanity
 *
 * 运行：npm run build && node --test tests/p2b/
 * 全部经注入时钟，零真实时间流逝，完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AimdController,
  classify429,
  rateAimdPolicy,
  median,
  AIMD_TRACE_CAP,
  AIMD_ATTRIBUTION_CAP,
  RETRY_AFTER_CONCURRENCY_CEILING_MS,
  DEFAULT_LATENCY_TARGET_MS,
} from '../../dist/kernel/aimd.js';

/** 注入时钟 harness：t 手动推进；onApply/onEvent 录制到数组供断言。 */
function harness(opts = {}) {
  let t = 1000;
  const events = [];
  const applies = [];
  const ctrl = new AimdController({
    now: () => t,
    onApply: (sem, why) => applies.push([sem, why]),
    onEvent: (e) => events.push(e),
    ...opts,
  });
  return {
    ctrl,
    applies,
    events,
    advance: (ms) => { t += ms; },
    time: () => t,
  };
}

/** 令牌桶 spy：记录 applyPenalty / calibrateWindow 调用（TokenRateControl 最小实现）。 */
function bucketSpy() {
  const calls = [];
  return {
    calls,
    applyPenalty: (p) => calls.push(['penalty', p]),
    calibrateWindow: (c) => calls.push(['window', c]),
  };
}

// ---------- 1 默认参数与 median ----------

test('默认参数对齐 §5.5/§14：minC=1 maxC=8 初始4 L_target=350 settlement=5000 streak=20', () => {
  const { ctrl } = harness();
  const v = ctrl.view();
  assert.equal(v.current, 4);
  assert.equal(v.min, 1);
  assert.equal(v.max, 8);
  assert.equal(v.initial, 4);
  const d = ctrl.describe();
  assert.equal(d.latencyTargetMs, DEFAULT_LATENCY_TARGET_MS);
  assert.equal(d.latencyTargetMs, 350);
  assert.equal(d.settlementMs, 5000);
  assert.equal(d.streakNeed, 20);
  assert.equal(d.shadow, false);
  assert.equal(d.beta, 0.5);
  assert.equal(ctrl.trace().length, 1);
  assert.equal(ctrl.trace()[0].why, 'init');
  // median 纯函数：空集 / 奇数 / 偶数
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2]), 1.5);
});

// ---------- 通道一（错误，立即生效） ----------

test('通道一：并发域 429 立即乘减，minC 封底不再下降', () => {
  const { ctrl } = harness({ minC: 2, initialC: 5 });
  ctrl.onConcurrency429();
  assert.equal(ctrl.sem, 2); // floor(5 × 0.5) = 2
  ctrl.onConcurrency429();
  assert.equal(ctrl.sem, 2); // floor(2 × 0.5) = 1 < minC → 封底 2
  const d = ctrl.describe();
  assert.equal(d.counts.concurrency429, 2);
  assert.equal(d.counts.reductions, 1); // 第二次封底无实际变更
  const last = ctrl.trace().at(-1);
  assert.equal(last.why, '429-concurrency');
  assert.equal(last.detail.prev, 5);
  // 默认 minC=1：4 → 2 → 1 → 1
  const { ctrl: c2 } = harness();
  c2.onConcurrency429();
  c2.onConcurrency429();
  c2.onConcurrency429();
  assert.equal(c2.sem, 1);
});

test('通道一：超时同样乘减（429 / 超时同通道）', () => {
  const { ctrl } = harness();
  ctrl.onTimeout();
  assert.equal(ctrl.sem, 2);
  assert.equal(ctrl.describe().counts.timeouts, 1);
  assert.equal(ctrl.trace().at(-1).why, 'timeout');
});

test('5xx/网络错误：不减 sem（非拥塞信号），只断成功连击', () => {
  const { ctrl } = harness({ successStreak: 2, latencyTargetMs: null });
  ctrl.recordSuccess();
  assert.equal(ctrl.describe().streak, 1);
  ctrl.onNonCongestionFailure();
  assert.equal(ctrl.sem, 4); // 不减
  assert.equal(ctrl.describe().streak, 0); // 连击断
  ctrl.recordSuccess();
  assert.equal(ctrl.view().current, 4); // 仅 1 连击，不扩容
  ctrl.recordSuccess();
  assert.equal(ctrl.view().current, 5); // 重新攒满 2 连击 → 扩容
  assert.equal(ctrl.describe().counts.nonCongestion, 1);
});

// ---------- 通道三（成功，计数） ----------

test('通道三：连击达标扩容 + onApply notify + maxC 封顶不再扩', () => {
  const { ctrl, applies } = harness({ successStreak: 2, initialC: 4, maxC: 5, latencyTargetMs: null });
  ctrl.recordSuccess();
  assert.equal(ctrl.view().current, 4);
  ctrl.recordSuccess();
  assert.equal(ctrl.view().current, 5);
  assert.deepEqual(applies, [[5, 'success-streak']]); // notify_all 语义
  ctrl.recordSuccess();
  ctrl.recordSuccess();
  assert.equal(ctrl.view().current, 5); // maxC 封顶
  assert.equal(applies.length, 1); // 封顶不再 notify
  assert.equal(ctrl.describe().counts.expansions, 1);
  assert.equal(ctrl.trace().at(-1).why, 'success-streak');
});

test('通道三 × 通道二联合门控：延迟超标拦截扩容，连击保留，恢复后放行', () => {
  const { ctrl, applies, events } = harness({ successStreak: 2, latencyTargetMs: 100 });
  ctrl.recordLatency({ ttftMs: 500, streaming: true }); // 当窗 median 500 > 100
  ctrl.recordSuccess();
  ctrl.recordSuccess();
  assert.equal(ctrl.view().current, 4); // 双条件缺一：不扩容
  assert.equal(applies.length, 0);
  const deferred = events.find((e) => e.kind === 'expand-deferred');
  assert.ok(deferred, '应留 expand-deferred 事件');
  assert.equal(deferred.streak, 2);
  assert.equal(deferred.medianMs, 500);
  assert.equal(ctrl.describe().streak, 2); // D10：连击保留不清零
  assert.equal(ctrl.describe().counts.expandDeferred, 1);
  ctrl.settle(); // 翻窗（顺带容忍乘减判定：积压未知 → 容忍）
  ctrl.recordLatency({ ttftMs: 50, streaming: true }); // 新窗 median 50 ≤ 100
  ctrl.recordSuccess();
  assert.equal(ctrl.view().current, 5); // 恢复后扩容
  assert.deepEqual(applies, [[5, 'success-streak']]);
});

// ---------- 通道二（延迟，窗口化结算，双条件门控） ----------

test('通道二双条件：延迟超标 且 积压增速为正 → 真减（trace latency-settlement）', () => {
  const { ctrl, advance } = harness({ latencyTargetMs: 100 });
  ctrl.recordBacklog(0);
  ctrl.recordLatency({ ttftMs: 200, streaming: true });
  ctrl.recordLatency({ ttftMs: 300, streaming: true });
  advance(5000);
  const r1 = ctrl.settle(); // 积压 0 → 0：增速非正 → 容忍
  assert.equal(r1.reduced, false);
  assert.equal(r1.reason, 'latency-over-backlog-stable');
  assert.equal(ctrl.sem, 4);
  ctrl.recordBacklog(10); // 最新 10 > 窗初 0：增速为正
  ctrl.recordLatency({ ttftMs: 200, streaming: true });
  ctrl.recordLatency({ ttftMs: 300, streaming: true });
  advance(5000);
  const r2 = ctrl.settle();
  assert.equal(r2.reduced, true);
  assert.equal(r2.reason, 'latency-over-backlog-growing');
  assert.equal(r2.medianMs, 250);
  assert.equal(ctrl.sem, 2);
  assert.equal(ctrl.trace().at(-1).why, 'latency-settlement');
  assert.equal(ctrl.describe().counts.reductions, 1);
});

test('通道二：延迟超标但积压平稳/下降 → 只记日志容忍（事件钩子），sem 不动', () => {
  const { ctrl, events, advance } = harness({ latencyTargetMs: 100 });
  ctrl.recordLatency({ ttftMs: 400, streaming: true });
  ctrl.recordLatency({ ttftMs: 500, streaming: true });
  ctrl.recordBacklog(5); // 窗初 5，最新 5：平稳
  advance(5000);
  const r = ctrl.settle();
  assert.equal(r.latencyOver, true);
  assert.equal(r.backlogGrowing, false);
  assert.equal(r.reduced, false);
  assert.equal(r.medianMs, 450);
  assert.equal(ctrl.sem, 4);
  const tolerated = events.find((e) => e.kind === 'latency-tolerated');
  assert.ok(tolerated, '应留 latency-tolerated 事件钩子');
  assert.equal(tolerated.medianMs, 450);
  assert.equal(tolerated.targetMs, 100);
  assert.equal(ctrl.describe().counts.tolerated, 1);
  // 下降分支：积压 5 → 3，同样容忍
  ctrl.recordBacklog(3);
  ctrl.recordLatency({ ttftMs: 400, streaming: true });
  advance(5000);
  const r2 = ctrl.settle();
  assert.equal(r2.reduced, false);
  assert.equal(r2.backlogGrowing, false);
  assert.equal(ctrl.sem, 4);
});

test('通道二：从未喂积压（recordBacklog 缺失）→ 视为增速非正，容忍不减', () => {
  const { ctrl, advance } = harness({ latencyTargetMs: 100 });
  ctrl.recordLatency({ ttftMs: 900, streaming: true });
  advance(5000);
  const r = ctrl.settle();
  assert.equal(r.latencyOver, true);
  assert.equal(r.backlogGrowing, false);
  assert.equal(r.reduced, false);
  assert.equal(ctrl.sem, 4);
});

test('median 而非均值：长尾样本不污染超标判定（E3-e 量纲纪律）', () => {
  const { ctrl, advance } = harness({ latencyTargetMs: 100 });
  for (const ms of [50, 50, 60, 60, 10000]) {
    ctrl.recordLatency({ ttftMs: ms, streaming: true });
  }
  advance(5000);
  const r = ctrl.settle();
  assert.equal(r.medianMs, 60); // 均值 2044 会误判超标
  assert.equal(r.latencyOver, false);
  assert.equal(r.reduced, false);
  assert.equal(ctrl.sem, 4);
});

test('median 偶数窗：取中间两数平均', () => {
  const { ctrl, advance } = harness({ latencyTargetMs: 100 });
  ctrl.recordLatency({ ttftMs: 100, streaming: true });
  ctrl.recordLatency({ ttftMs: 200, streaming: true });
  advance(5000);
  const r = ctrl.settle();
  assert.equal(r.medianMs, 150);
  assert.equal(r.latencyOver, true); // 150 > 100
});

// ---------- 采样契约（调用方纪律的控制器侧守卫） ----------

test('采样契约：失败入口不产生样本；null/NaN/负值不入窗（§5.5 一律不入样本）', () => {
  const { ctrl } = harness({ latencyTargetMs: 100 });
  ctrl.onConcurrency429();
  ctrl.onTimeout();
  ctrl.onNonCongestionFailure();
  ctrl.recordLatency({ ttftMs: null, streaming: true });
  ctrl.recordLatency({ ttftMs: Number.NaN, streaming: false });
  ctrl.recordLatency({ ttftMs: -5, streaming: true });
  assert.equal(ctrl.describe().window.samples, 0);
  const r = ctrl.settle();
  assert.equal(r.settled, false); // 无样本不判定
  ctrl.recordLatency({ ttftMs: 10, streaming: true });
  ctrl.recordLatency({ ttftMs: 20, streaming: false });
  const d = ctrl.describe();
  assert.equal(d.window.samples, 2);
  assert.equal(d.window.streaming, 1);
  assert.equal(d.window.nonStreaming, 1); // 非流式总时延样本独立计数（字段标注）
});

test('L_target=null：通道二停用（超标不减），通道三延迟门视为达标', () => {
  const { ctrl } = harness({ latencyTargetMs: null, successStreak: 1 });
  ctrl.recordLatency({ ttftMs: 99999, streaming: true });
  const r = ctrl.settle();
  assert.equal(r.settled, true);
  assert.equal(r.reason, 'latency-channel-disabled');
  assert.equal(r.latencyOver, false);
  assert.equal(r.reduced, false);
  assert.equal(ctrl.sem, 4);
  ctrl.recordSuccess(); // 窗内有 99999 样本仍扩容：null 门恒过
  assert.equal(ctrl.view().current, 5);
});

// ---------- 结算窗驱动 ----------

test('结算窗惰性触发：到界后下一次公开调用先结算再执行（无定时器）', () => {
  const { ctrl, advance } = harness({ latencyTargetMs: 100 });
  ctrl.recordBacklog(0);
  ctrl.recordLatency({ ttftMs: 400, streaming: true });
  ctrl.recordBacklog(3); // 最新 3 > 窗初 0：增速为正（乘减分支）
  advance(5000);
  ctrl.recordSuccess(); // 公开调用触发惰性结算：先乘减再计连击
  assert.equal(ctrl.sem, 2);
  const d = ctrl.describe();
  assert.equal(d.counts.settlements, 1);
  assert.equal(d.lastSettlement.reason, 'latency-over-backlog-growing');
});

test('空窗结算：仅翻窗不推进 sem，后续样本归新窗', () => {
  const { ctrl, advance } = harness({ latencyTargetMs: 100 });
  const r1 = ctrl.settle();
  assert.equal(r1.settled, false);
  assert.equal(r1.reason, 'empty-window');
  assert.equal(r1.medianMs, null);
  assert.equal(ctrl.sem, 4);
  ctrl.recordLatency({ ttftMs: 50, streaming: true });
  advance(5000);
  const r2 = ctrl.settle();
  assert.equal(r2.settled, true);
  assert.equal(r2.medianMs, 50);
  assert.equal(r2.reason, 'latency-ok');
});

// ---------- 429 归因（纯函数三分支 + 控制器集成） ----------

test('归因：亚秒/近秒 Retry-After（≤1500ms）→ 并发域；分钟级 → 速率域；阈值可配', () => {
  assert.equal(RETRY_AFTER_CONCURRENCY_CEILING_MS, 1500);
  const sub = classify429({ retryAfterMs: 800 });
  assert.equal(sub.domain, 'concurrency');
  assert.equal(sub.reason, 'retry-after-at-or-below-threshold');
  assert.equal(sub.evidence.retryAfterMs, 800);
  const boundary = classify429({ retryAfterMs: 1500 });
  assert.equal(boundary.domain, 'concurrency'); // 恰在阈值 → 并发域
  const minute = classify429({ retryAfterMs: 60000 });
  assert.equal(minute.domain, 'rate');
  assert.equal(minute.reason, 'retry-after-window-boundary');
  const override = classify429({ retryAfterMs: 2000, thresholdMs: 2500 });
  assert.equal(override.domain, 'concurrency');
  const missing = classify429({ retryAfterMs: null });
  assert.equal(missing.evidence.retryAfterMs, null);
});

test('归因：X-RateLimit-* 分钟窗头 → 速率域；concurrent 字样头优先并发域；显式提示并发域', () => {
  const rl = classify429({ headers: { 'X-RateLimit-Remaining-Minute': '0' } });
  assert.equal(rl.domain, 'rate');
  assert.equal(rl.reason, 'x-ratelimit-minute-window-header');
  assert.equal(rl.evidence.rateLimitHeader, true);
  const conc = classify429({ headers: { 'x-ratelimit-remaining-concurrent': '0' } });
  assert.equal(conc.domain, 'concurrency');
  assert.equal(conc.reason, 'concurrent-hint-header');
  const explicit = classify429({ concurrencyHint: true });
  assert.equal(explicit.domain, 'concurrency');
  assert.equal(explicit.reason, 'concurrency-hint-explicit');
});

test('归因：无头启发式——令牌桶触底布尔兜底（§5.5 主路径，M7 前真实头形态缺位）', () => {
  const bottomed = classify429({ bucketBottomed: true });
  assert.equal(bottomed.domain, 'rate');
  assert.equal(bottomed.reason, 'heuristic-bucket-bottomed');
  const notBottomed = classify429({ bucketBottomed: false });
  assert.equal(notBottomed.domain, 'concurrency');
  assert.equal(notBottomed.reason, 'heuristic-bucket-not-bottomed');
  const absent = classify429({});
  assert.equal(absent.domain, 'concurrency'); // 无信号保守默认并发域
  assert.equal(absent.evidence.bucketBottomed, null);
});

test('report429 集成（并发域）：减 sem、令牌桶未动、归因决策留痕（domain+reason+证据）', () => {
  const { ctrl } = harness();
  const bucket = bucketSpy();
  const a = ctrl.report429({ retryAfterMs: 200 }, bucket);
  assert.equal(a.domain, 'concurrency');
  assert.equal(ctrl.sem, 2);
  assert.equal(bucket.calls.length, 0); // 并发域不碰令牌桶
  const log = ctrl.attributions();
  assert.equal(log.length, 1);
  assert.equal(log[0].domain, 'concurrency');
  assert.equal(log[0].reason, 'retry-after-at-or-below-threshold');
  assert.equal(log[0].action, 'reduce-sem');
  assert.equal(log[0].evidence.retryAfterMs, 200);
});

test('report429 集成（速率域）：sem 不动、罚 {factor:0.5, floor} 与校准委托桶、轨迹留痕', () => {
  const { ctrl } = harness();
  const bucket = bucketSpy();
  const a = ctrl.report429({ retryAfterMs: 60000 }, bucket);
  assert.equal(a.domain, 'rate');
  assert.equal(ctrl.sem, 4); // RPM 型 429 不动 sem（误伤防线）
  assert.equal(bucket.calls.length, 2);
  assert.deepEqual(bucket.calls[0][0], 'penalty');
  assert.equal(bucket.calls[0][1].factor, 0.5);
  assert.equal(bucket.calls[0][1].floor, 1 / 60);
  assert.deepEqual(bucket.calls[1][0], 'window');
  assert.equal(bucket.calls[1][1].windowMs, 60000);
  assert.equal(bucket.calls[1][1].source, 'retry-after-header');
  const log = ctrl.attributions();
  assert.equal(log[0].action, 'delegate-bucket');
  assert.equal(log[0].penalty.factor, 0.5);
  assert.equal(log[0].calibration.windowMs, 60000);
  assert.equal(ctrl.trace().at(-1).why, '429-rate-delegated');
  assert.equal(ctrl.describe().rate.lastPenalty.factor, 0.5);
});

test('速率域无头校准：首次退默认 60s 分钟窗；之后按相邻 429 观察间隔估计', () => {
  const { ctrl, advance } = harness();
  const bucket = bucketSpy();
  ctrl.report429({ bucketBottomed: true }, bucket);
  assert.equal(bucket.calls.at(-1)[1].source, 'default');
  assert.equal(bucket.calls.at(-1)[1].windowMs, 60000);
  advance(8000);
  ctrl.report429({ bucketBottomed: true }, bucket);
  assert.equal(bucket.calls.at(-1)[1].source, 'observed-interval');
  assert.equal(bucket.calls.at(-1)[1].windowMs, 8000);
  assert.equal(ctrl.describe().rate.delegations, 2);
});

test('rateAimdPolicy 纯函数：罚默认与自定义、三种校准源、观察间隔钳位', () => {
  const dflt = rateAimdPolicy({ now: 1000 });
  assert.equal(dflt.penalty.factor, 0.5);
  assert.equal(dflt.penalty.floor, 1 / 60);
  assert.equal(dflt.calibration.windowMs, 60000);
  assert.equal(dflt.calibration.source, 'default');
  const header = rateAimdPolicy({ now: 1000, retryAfterMs: 30000 });
  assert.deepEqual([header.calibration.windowMs, header.calibration.source], [30000, 'retry-after-header']);
  const observed = rateAimdPolicy({ now: 10000, lastRate429At: 2000 });
  assert.deepEqual([observed.calibration.windowMs, observed.calibration.source], [8000, 'observed-interval']);
  const clamped = rateAimdPolicy({ now: 1e9, lastRate429At: 0 });
  assert.equal(clamped.calibration.windowMs, 600000); // 钳位上限 10min
  const custom = rateAimdPolicy({ now: 1000, retryAfterMs: 5000, factor: 0.25, floor: 2 / 60 });
  assert.equal(custom.penalty.factor, 0.25);
  assert.equal(custom.penalty.floor, 2 / 60);
  assert.equal(custom.penalty.reason, 'rate-domain-429-symmetric-aimd');
});

// ---------- shadow 态与轨迹 ----------

test('shadow 态：只遥测不 apply——假想轨迹照常演化，onApply 永不调用', () => {
  const { ctrl, applies } = harness({ shadow: true, successStreak: 1, latencyTargetMs: null });
  ctrl.recordSuccess();
  assert.equal(ctrl.view().current, 5); // 假想扩容照记（E15 影子期观察用）
  assert.equal(applies.length, 0); // 不 notify
  ctrl.onConcurrency429();
  assert.equal(ctrl.view().current, 2); // 假想乘减照记
  assert.equal(applies.length, 0);
  assert.equal(ctrl.describe().shadow, true);
});

test('轨迹环形缓冲：容量 256 ≥ 100，滚出最老（§5.5 容量轨迹全程留痕）', () => {
  assert.ok(AIMD_TRACE_CAP >= 100);
  assert.ok(AIMD_ATTRIBUTION_CAP >= 100);
  const { ctrl } = harness({ successStreak: 1, initialC: 2, minC: 1, maxC: 3, latencyTargetMs: null });
  for (let i = 0; i < 300; i++) {
    ctrl.recordSuccess(); // 2→3（或 1→2）
    ctrl.onConcurrency429(); // →1（乘减封底）
  }
  const trace = ctrl.trace();
  assert.equal(trace.length, AIMD_TRACE_CAP);
  assert.notEqual(trace[0].why, 'init'); // init 已滚出
  assert.equal(trace[0].why, 'success-streak');
  assert.equal(trace.at(-1).why, '429-concurrency');
});

// ---------- 热更与快照 ----------

test('applyLimits 热更（§14.3）：越界夹逼、上调 notify、L_target 可热改/停用', () => {
  const { ctrl, applies } = harness({ initialC: 4, latencyTargetMs: 350 });
  ctrl.applyLimits({ maxC: 3 });
  assert.equal(ctrl.sem, 3); // 下调夹逼
  assert.equal(ctrl.trace().at(-1).why, 'limits-clamp');
  assert.equal(applies.length, 0); // 非扩容不 notify
  ctrl.applyLimits({ minC: 5 });
  assert.equal(ctrl.sem, 5); // minC 抬高 → 上调夹逼
  assert.deepEqual(applies, [[5, 'limits-clamp']]);
  assert.equal(ctrl.view().max, 5); // maxC 被抬到与 minC 平齐
  ctrl.applyLimits({ latencyTargetMs: 50 });
  assert.equal(ctrl.describe().latencyTargetMs, 50);
  ctrl.applyLimits({ latencyTargetMs: null });
  assert.equal(ctrl.describe().latencyTargetMs, null);
  ctrl.applyLimits({ successStreak: 3, settlementMs: 1000 });
  assert.equal(ctrl.describe().streakNeed, 3);
  assert.equal(ctrl.describe().settlementMs, 1000);
});

test('describe() 快照形状：窗口/积压/速率域/计数面齐备（stats 消费 sanity）', () => {
  const { ctrl } = harness({ latencyTargetMs: 100 });
  ctrl.recordLatency({ ttftMs: 10, streaming: true });
  ctrl.recordLatency({ ttftMs: 20, streaming: false });
  ctrl.recordBacklog(7);
  ctrl.onTimeout();
  const d = ctrl.describe();
  assert.equal(d.window.samples, 2);
  assert.equal(d.window.streaming, 1);
  assert.equal(d.window.nonStreaming, 1);
  assert.deepEqual(d.backlog, { latest: 7, windowStart: 7, growing: false });
  assert.equal(d.counts.timeouts, 1);
  assert.equal(d.lastSettlement, null);
  assert.deepEqual(Object.keys(d.rate).sort(), ['lastCalibration', 'lastPenalty', 'lastRate429At', 'delegations'].sort());
  assert.ok(d.trace.length >= 2); // init + timeout
  assert.ok(Array.isArray(d.attributions));
});
