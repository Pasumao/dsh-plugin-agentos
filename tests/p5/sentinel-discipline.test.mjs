/**
 * sentinel-discipline.test.mjs — C7 持续哨兵 + AGENTS 纪律段单测（§29.3-C7 / §11 / §30-P3）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §29.3-C7 / §11 / §30-P3 / 契约 src/governance/sentinel.ts、src/governance/discipline.ts 头注）：
 *   1  C7      checkOnce 返回五项固定核对（键集与契约一致）
 *   2  C7 防抖  连续 1 次异常不告警；连续 ≥N（缺省 2）次才告警
 *   3  C7 去重  活跃告警项持续异常不重复发（第三次、第四次静默）
 *   4  C7 恢复  异常→正常边界发 resolved 恰一次；再次正常无事件；恢复后重异常重新防抖
 *   5  C7       逐项独立：A 项告警不阻塞 B 项各自的防抖/恢复
 *   6  C7       单项 check 抛错 = 该项异常（detail 带 check-error），不炸整轮
 *   7  C7       start 幂等（第二次 false）；stop 后定时器断链（fake 定时器不再触发）
 *   8  C7       stop 后 checkOnce 仍可手动驱动（doctor 复用）且恢复语义跨 stop 成立
 *   9  C7       注入定时器驱动周期核对（fake setTimeout 触发 → checkOnce 跑了一轮）
 *  10  C7       自定义 debounceN=1（一次异常即告警）与 intervalMs 注入
 *  11  §30-P3   shadow 恒返回 null（默认与带 upstreamNames 双口径锁死——影子期零干扰）
 *  12  §30-P3   enforce 返回非空段落：name/order 缺省值、≤12 行、四主题关键句齐备
 *  13  §30-P3   upstreamNames 点名各池（①句内出现、顿号连接）；空清单不点名
 *  14  §30-P3   自定义 name/order 透传（context-trim 定位与排序用）
 *
 * 全 fake 定时器 + 注入 checks，零真实等待、零网络。
 * 运行：npm run build 后 `node --test "tests/p5/＊.test.mjs"`（星号全角防闭合，实跑半角）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sentinel } from '../../dist/governance/sentinel.js';
import { buildDisciplineSection } from '../../dist/governance/discipline.js';

/** 五项 checks stub：okMap 控制各项结果，可按项注入抛错。 */
function stubChecks(okMap = {}) {
  const calls = [];
  const mk = (item, def) => async () => {
    calls.push(item);
    const conf = okMap[item] ?? def;
    if (conf instanceof Error) throw conf;
    if (typeof conf === 'string') return { ok: true, detail: conf };
    return { ok: conf ?? true, detail: `${item}: ${conf === false ? 'bad' : 'fine'}` };
  };
  return {
    calls,
    checks: {
      gatewayHealth: mk('gateway-health'),
      instanceCount: mk('instance-count'),
      takeoverMap: mk('takeover-map'),
      loopLag: mk('loop-lag'),
      rssFd: mk('rss-fd'),
    },
  };
}

/** 事件收集器。 */
function collector() {
  const events = [];
  return { events, alert: (e) => events.push(e) };
}

// ================= C7 哨兵 =================

test('C7 checkOnce：返回五项固定核对（键集与契约一致）', async () => {
  const { checks } = stubChecks();
  const s = new Sentinel({ checks });
  const results = await s.checkOnce();
  assert.deepEqual(results.map((r) => r.item), [
    'gateway-health', 'instance-count', 'takeover-map', 'loop-lag', 'rss-fd',
  ]);
  assert.ok(results.every((r) => r.ok === true && typeof r.detail === 'string' && r.detail.length > 0));
  assert.deepEqual(s.activeItems(), []);
});

test('C7 防抖：连续 1 次异常不告警；连续 ≥2（缺省）次才告警', async () => {
  const { checks } = stubChecks({ 'gateway-health': false });
  const { events, alert } = collector();
  const s = new Sentinel({ checks, alert });
  await s.checkOnce();
  assert.deepEqual(events, []); // 第 1 次异常：防抖窗内
  await s.checkOnce();
  assert.equal(events.length, 1); // 第 2 次连续异常：告警
  assert.equal(events[0].kind, 'alert');
  assert.equal(events[0].item, 'gateway-health');
  assert.equal(typeof events[0].t, 'number');
});

test('C7 去重：活跃告警项持续异常不重复发', async () => {
  const { checks } = stubChecks({ 'loop-lag': false });
  const { events, alert } = collector();
  const s = new Sentinel({ checks, alert, debounceN: 1 });
  await s.checkOnce(); // alert
  await s.checkOnce(); // 活跃：静默
  await s.checkOnce(); // 仍活跃：静默
  const loopAlerts = events.filter((e) => e.item === 'loop-lag');
  assert.equal(loopAlerts.length, 1);
  assert.deepEqual(s.activeItems(), ['loop-lag']);
});

test('C7 恢复：异常→正常边界 resolved 恰一次；再正常无事件；复异常重新防抖', async () => {
  const { checks } = stubChecks();
  const { events, alert } = collector();
  const s = new Sentinel({ checks, alert, debounceN: 1 });
  checks.loopLag = async () => ({ ok: false, detail: 'p95 8ms > 5ms' });
  await s.checkOnce();
  assert.equal(events.length, 1);
  checks.loopLag = async () => ({ ok: true, detail: 'p95 1ms' });
  await s.checkOnce();
  assert.equal(events.length, 2);
  assert.equal(events[1].kind, 'resolved');
  assert.equal(events[1].detail, 'p95 1ms'); // 恢复文案用核对详情
  assert.deepEqual(s.activeItems(), []);
  await s.checkOnce(); // 持续正常：无事件
  assert.equal(events.length, 2);
  // 复异常：重新走防抖（不残留旧闩）
  checks.loopLag = async () => ({ ok: false, detail: 'p95 9ms' });
  await s.checkOnce();
  assert.equal(events.length, 3);
  assert.equal(events[2].kind, 'alert');
});

test('C7 逐项独立：A 项活跃告警不阻塞 B 项的防抖与恢复', async () => {
  const { checks } = stubChecks({ 'gateway-health': false, 'rss-fd': false });
  const { events, alert } = collector();
  const s = new Sentinel({ checks, alert, debounceN: 2 });
  await s.checkOnce(); // 两项 streak=1：都未告警
  assert.deepEqual(events, []);
  await s.checkOnce(); // 两项 streak=2：各自告警
  assert.deepEqual(events.map((e) => [e.item, e.kind]).sort(), [
    ['gateway-health', 'alert'], ['rss-fd', 'alert'],
  ]);
  checks.rssFd = async () => ({ ok: true, detail: 'rss fine' });
  await s.checkOnce(); // rss 恢复，gateway 仍异常（去重静默）
  assert.equal(events.length, 3);
  assert.equal(events[2].item, 'rss-fd');
  assert.equal(events[2].kind, 'resolved');
  assert.deepEqual(s.activeItems(), ['gateway-health']);
});

test('C7 单项 check 抛错 = 该项异常（detail 带 check-error），不炸整轮', async () => {
  const { checks } = stubChecks({ 'instance-count': new Error('probe exploded') });
  const { events, alert } = collector();
  const s = new Sentinel({ checks, alert, debounceN: 1 });
  const results = await s.checkOnce();
  const ic = results.find((r) => r.item === 'instance-count');
  assert.equal(ic.ok, false);
  assert.match(ic.detail, /check-error: probe exploded/);
  assert.equal(events.length, 1); // 抛错视为异常 → 防抖后告警
  assert.ok(results.filter((r) => r.ok).length, 4); // 其余四项照常
});

test('C7 start 幂等；stop 后定时器断链（fake 定时器不再触发）', () => {
  const { checks } = stubChecks();
  const timers = [];
  const setTimeoutFn = (cb, ms) => { timers.push({ cb, ms }); return timers.length; };
  const clearTimeoutFn = (handle) => { timers[handle - 1].cleared = true; };
  const { calls } = stubChecks();
  const s = new Sentinel({ checks, intervalMs: 1000, setTimeoutFn, clearTimeoutFn });
  assert.equal(s.start(), true);
  assert.equal(s.start(), false); // 幂等
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1000);
  // 链式自续：触发一次 → 恰一个新定时器
  timers[0].cb();
  assert.equal(timers.length, 2);
  s.stop();
  assert.equal(timers[1].cleared, true);
  s.stop(); // stop 幂等
  timers[1].cb(); // 断链后不再续
  assert.equal(timers.length, 2);
});

test('C7 stop 后 checkOnce 仍可手动驱动（doctor 复用）且恢复语义跨 stop 成立', async () => {
  const { checks } = stubChecks({ 'rss-fd': false });
  const { events, alert } = collector();
  const s = new Sentinel({ checks, alert, debounceN: 1 });
  s.start();
  s.stop();
  await s.checkOnce(); // 手动驱动照常
  assert.equal(events.length, 1);
  checks.rssFd = async () => ({ ok: true, detail: 'back to normal' });
  await s.checkOnce(); // 恢复语义跨 stop：resolved 照发
  assert.equal(events.length, 2);
  assert.equal(events[1].kind, 'resolved');
});

test('C7 注入定时器驱动周期核对：触发回调即跑一轮 checkOnce', async () => {
  const stub = stubChecks();
  const timers = [];
  const setTimeoutFn = (cb, ms) => { timers.push({ cb, ms }); return timers.length; };
  const clearTimeoutFn = () => {};
  const s = new Sentinel({ checks: stub.checks, intervalMs: 500, setTimeoutFn, clearTimeoutFn });
  s.start();
  assert.equal(stub.calls.length, 0); // 首核在 interval 后（启动即核走 checkOnce）
  timers[0].cb();
  await new Promise((r) => setImmediate(r)); // 定时回调内部异步核对
  assert.equal(stub.calls.length, 5); // 一轮五项
  s.stop();
});

test('C7 自定义 debounceN=1 与 now 注入（告警时间戳可控）', async () => {
  const { checks } = stubChecks({ 'takeover-map': false });
  const { events, alert } = collector();
  const s = new Sentinel({ checks, alert, debounceN: 1, now: () => 42 });
  await s.checkOnce();
  assert.equal(events.length, 1);
  assert.equal(events[0].t, 42);
});

// ================= §30-P3 纪律段 =================

test('§30-P3 shadow 恒返回 null（默认与带 upstreamNames 双口径——影子期零干扰）', () => {
  assert.equal(buildDisciplineSection({ mode: 'shadow' }), null);
  assert.equal(buildDisciplineSection({ mode: 'shadow', upstreamNames: ['deepseek', 'glm'] }), null);
  assert.equal(buildDisciplineSection({ mode: 'shadow', name: 'x', order: 1 }), null);
});

test('§30-P3 enforce 非空段落：缺省 name/order、≤12 行、四主题关键句齐备', () => {
  const section = buildDisciplineSection({ mode: 'enforce' });
  assert.ok(section);
  assert.equal(section.name, 'agentos-discipline');
  assert.equal(section.order, 900);
  assert.equal(typeof section.text, 'string');
  assert.ok(section.text.length > 0);
  const lines = section.text.split('\n');
  assert.ok(lines.length <= 12, `纪律段 ≤12 行，实得 ${lines.length}`);
  // 四主题各一句（关键词锁定）
  assert.match(section.text, /分批/); // ① 并发分批
  assert.match(section.text, /信号量/);
  assert.match(section.text, /BACKPRESSURE/); // ② 限流语义
  assert.match(section.text, /QUEUE_TIMEOUT/);
  assert.match(section.text, /降速/);
  assert.match(section.text, /mem_persist/); // ③ mem 易失性
  assert.match(section.text, /清空/);
  assert.match(section.text, /console_run/); // ④ console async
  assert.match(section.text, /受理/);
  assert.match(section.text, /轮询/);
  // text 是纯静态字符串（无函数形式——KB §1.3 主动不用的形态）
  assert.equal(typeof section.text, 'string');
});

test('§30-P3 upstreamNames 点名各池（①句内顿号连接）；空/脏清单不点名', () => {
  const named = buildDisciplineSection({ mode: 'enforce', upstreamNames: ['deepseek', 'glm-4池'] });
  assert.match(named.text, /上游池：deepseek、glm-4池/);
  const unnamed = buildDisciplineSection({ mode: 'enforce' });
  assert.doesNotMatch(unnamed.text, /上游池/);
  const dirty = buildDisciplineSection({ mode: 'enforce', upstreamNames: ['', '  ', 42] });
  assert.doesNotMatch(dirty.text, /上游池/); // 全脏 → 与缺省同形
});

test('§30-P3 自定义 name/order 透传（context-trim 定位与排序用）', () => {
  const section = buildDisciplineSection({ mode: 'enforce', name: 'agentos-discipline-test', order: 42 });
  assert.equal(section.name, 'agentos-discipline-test');
  assert.equal(section.order, 42);
});
