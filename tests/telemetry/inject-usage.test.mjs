/**
 * inject-usage.test.mjs — 白名单注入器单测（§5.11 白名单注入三守卫 / F2 红线件）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §5.11「tap 抽头与白名单注入」/ proxy.ts 头注
 * 「P1 决策注释：whitelist 注入三守卫」/ F2 红线：messages 绝不动）：
 *   1  §5.11  命中注入：stream=true 且无 stream_options → 返回体带
 *             stream_options={include_usage:true}（顶层字段注入）
 *   2  §5.11  返回体是浅拷贝（非原对象；原对象引用不同）
 *   3  F2     messages 绝不动：原 body 未被原地改写 + 返回体 messages 与原**同引用**
 *   4  F2     原对象零干扰：注入后原 bodyObj 不新增 stream_options 键
 *   5  §5.11  守卫 2：stream!==true（缺省/false/'true'/1）一律 null（非流式注入
 *             会被 DeepSeek 400，M1 实测——白名单外零干扰）
 *   6  §5.11  守卫 1：body 非对象（null/数组/字符串/数字）→ null
 *   7  §5.11  守卫 3：stream_options 已是对象（含 {include_usage:false}）→ null
 *             尊重既有值不覆盖
 *   8  §5.11  stream_options=null / undefined 边界：守卫 3 只认「非 null 对象」
 *             ——null 与 undefined 都放行注入（undefined 与缺失同判）
 *   9  §5.11  顶层其余字段原样保留（model/temperature/user 等白名单外只读透传）
 *
 * 纯函数单测：零 IO、零网络、零定时器。
 * 运行：npm run build 后 `node --test "tests/telemetry/"＊.test.mjs`（星号全角防闭合）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { injectUsage } from '../../dist/kernel/proxy.js';

/** 标准命中形态（stream=true 的流式请求体）。 */
function streamBody(over) {
  return {
    model: 'deepseek-chat',
    stream: true,
    messages: [{ role: 'user', content: 'hello' }],
    ...over,
  };
}

test('命中注入：stream=true 且无 stream_options → 注入 {include_usage:true}', () => {
  const out = injectUsage(streamBody());
  assert.notEqual(out, null);
  assert.deepEqual(out['stream_options'], { include_usage: true });
  assert.equal(out['stream'], true);
});

test('返回体是浅拷贝：与原对象引用不同（原对象不承担注入结果）', () => {
  const body = streamBody();
  const out = injectUsage(body);
  assert.notEqual(out, body); // 新对象
  assert.deepEqual(out, { ...body, stream_options: { include_usage: true } });
});

test('F2 红线：messages 绝不动——原 body 未改写、返回体 messages 同引用', () => {
  const messages = [{ role: 'user', content: 'hello' }];
  const body = streamBody({ messages });
  const snapshot = JSON.stringify(messages);
  const out = injectUsage(body);
  // 同引用：浅拷贝共享、绝不复制更不重写
  assert.equal(out['messages'], messages);
  // 原 messages 内容零变化
  assert.equal(JSON.stringify(messages), snapshot);
  // 原 body 未被原地改写（无 stream_options 键）
  assert.equal('stream_options' in body, false);
});

test('F2 红线：原对象零干扰——注入前后原 bodyObj 键集不变', () => {
  const body = streamBody({ temperature: 0.7 });
  const keysBefore = Object.keys(body).sort();
  injectUsage(body);
  assert.deepEqual(Object.keys(body).sort(), keysBefore);
  assert.equal(body['stream_options'], undefined);
  assert.equal(body['temperature'], 0.7);
});

test('守卫 2：stream!==true（缺省/false/字符串"true"/1）→ null 零干扰', () => {
  assert.equal(injectUsage(streamBody({ stream: false })), null);
  assert.equal(injectUsage({ model: 'm', messages: [] }), null); // stream 缺失
  assert.equal(injectUsage(streamBody({ stream: 'true' })), null); // 字符串真值不算
  assert.equal(injectUsage(streamBody({ stream: 1 })), null); // 1 !== true
});

test('守卫 1：body 非对象（null/数组/字符串/数字）→ null', () => {
  assert.equal(injectUsage(null), null);
  assert.equal(injectUsage([{ stream: true }]), null); // 数组即便形状像也不注入
  assert.equal(injectUsage('{"stream":true}'), null);
  assert.equal(injectUsage(1), null);
  assert.equal(injectUsage(undefined), null);
});

test('守卫 3：stream_options 已是对象 → null 尊重既有值（含显式 include_usage:false）', () => {
  assert.equal(injectUsage(streamBody({ stream_options: { include_usage: false } })), null);
  assert.equal(injectUsage(streamBody({ stream_options: {} })), null);
});

test('边界：stream_options=null / undefined 都放行注入（守卫 3 只拦非 null 对象）', () => {
  const outNull = injectUsage(streamBody({ stream_options: null }));
  assert.deepEqual(outNull?.['stream_options'], { include_usage: true });
  const outUndef = injectUsage(streamBody({ stream_options: undefined }));
  assert.deepEqual(outUndef?.['stream_options'], { include_usage: true });
});

test('顶层其余字段原样保留：model/temperature/user 等白名单外只读透传', () => {
  const out = injectUsage(streamBody({ temperature: 0.7, max_tokens: 128, user: 'u-1' }));
  assert.equal(out['model'], 'deepseek-chat');
  assert.equal(out['temperature'], 0.7);
  assert.equal(out['max_tokens'], 128);
  assert.equal(out['user'], 'u-1');
  assert.equal(Object.keys(out).length, Object.keys(streamBody({ temperature: 0.7, max_tokens: 128, user: 'u-1' })).length + 1); // 恰多一个 stream_options
});
