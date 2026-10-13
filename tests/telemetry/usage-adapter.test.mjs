/**
 * usage-adapter.test.mjs — B4 usage 适配层测试（telemetry-notes §1.2 映射表全行夹具）
 *
 * 跑法：npm run build && node --test "tests/telemetry/"(glob 含通配，注释内不展开)
 * 夹具 = M1/M2 实测原样：DeepSeek 949 = 768 + 181（M2 req1）、GLM 嵌套
 * completion 16 / reasoning 16 / total 41 = 25+16（M1 req4-8）。纯单元，无网络。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchUsage, mergeUsage } from '../../dist/gateway/usage-adapter.js';

test('DeepSeek 扁平（M2 实测 949=768+181）：input 取 miss、cacheRead 取 hit、total 自报', () => {
  const m = matchUsage({
    prompt_tokens: 949,
    completion_tokens: 1,
    total_tokens: 950,
    prompt_cache_hit_tokens: 768,
    prompt_cache_miss_tokens: 181,
    prompt_tokens_details: { cached_tokens: 768 },
  });
  assert.ok(m !== null);
  assert.equal(m.vendor, 'deepseek-flat');
  assert.equal(m.usage.input, 181);
  assert.equal(m.usage.cacheRead, 768);
  assert.equal(m.usage.cacheWrite, null);
  assert.equal(m.usage.output, 1);
  assert.equal(m.usage.total, 950);
});

test('扁平优先：DeepSeek 同时携带扁平+嵌套时按扁平档识别（vendor 区分）', () => {
  // 真实负载 cached=hit ⇒ 两口径 input 恒等（miss = prompt − hit = prompt − cached），
  // vendor 是唯一判别点：扁平命中 ⇒ deepseek-flat 而非 openai-details。
  const m = matchUsage({
    prompt_tokens: 100,
    completion_tokens: 10,
    prompt_cache_hit_tokens: 60,
    prompt_cache_miss_tokens: 40,
    prompt_tokens_details: { cached_tokens: 60 },
  });
  assert.equal(m.vendor, 'deepseek-flat');
  assert.equal(m.usage.input, 40); // 扁平口径取 miss
  assert.equal(m.usage.cacheRead, 60);
});

test('DeepSeek 扁平缺 miss 字段：input = prompt − hit', () => {
  const m = matchUsage({ prompt_tokens: 100, prompt_cache_hit_tokens: 40, completion_tokens: 5 });
  assert.equal(m.vendor, 'deepseek-flat');
  assert.equal(m.usage.input, 60);
  assert.equal(m.usage.cacheRead, 40);
});

test('GLM 嵌套（M1 实测）：cached=0 时 input=prompt；output 不再加 reasoning；total 自报', () => {
  const m = matchUsage({
    prompt_tokens: 25,
    completion_tokens: 16,
    total_tokens: 41,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 16 },
  });
  assert.ok(m !== null);
  assert.equal(m.vendor, 'openai-details');
  assert.equal(m.usage.input, 25); // prompt 含 cached：25 − 0
  assert.equal(m.usage.cacheRead, 0);
  assert.equal(m.usage.output, 16); // reasoning 已计入 completion，不再加成 32
  assert.equal(m.usage.total, 41);
});

test('OpenAI 嵌套 cached>0：input = prompt − cached（OpenAI 语义 prompt 含 cached）', () => {
  const m = matchUsage({
    prompt_tokens: 100,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 30 },
  });
  assert.equal(m.vendor, 'openai-details');
  assert.equal(m.usage.input, 70);
  assert.equal(m.usage.cacheRead, 30);
  assert.equal(m.usage.total, 100 + 20); // total 缺失 → input+cacheRead+output 兜底
});

test('openai-plain：无缓存字段 → cacheRead=null（未知非 0）、input 保守按全价', () => {
  const m = matchUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
  assert.ok(m !== null);
  assert.equal(m.vendor, 'openai-plain');
  assert.equal(m.usage.input, 100);
  assert.equal(m.usage.cacheRead, null);
  assert.equal(m.usage.cacheWrite, null);
  assert.equal(m.usage.total, 120);
});

test('Anthropic：read/creation 分列，input 原样（天然不含缓存）', () => {
  const m = matchUsage({
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 7,
  });
  assert.ok(m !== null);
  assert.equal(m.vendor, 'anthropic');
  assert.equal(m.usage.input, 10);
  assert.equal(m.usage.cacheRead, 100);
  assert.equal(m.usage.cacheWrite, 7);
  assert.equal(m.usage.output, 5);
});

test('不可识别 → null（调用方计 usage_absent，§5.11-3）', () => {
  assert.equal(matchUsage(null), null);
  assert.equal(matchUsage(undefined), null);
  assert.equal(matchUsage('str'), null);
  assert.equal(matchUsage(42), null);
  assert.equal(matchUsage({}), null);
  assert.equal(matchUsage({ prompt_tokens: '100' }), null); // 字符串不算在场
  assert.equal(matchUsage({ prompt_tokens: -5 }), null); // 负数不算在场
  assert.equal(matchUsage({ prompt_tokens_details: { cached_tokens: 'x' } }), null);
});

test('total 兜底：缺失时 input+cacheRead+output；全缺才 null', () => {
  const a = matchUsage({ completion_tokens: 5 }); // 只有 output
  assert.equal(a.vendor, 'openai-plain');
  assert.equal(a.usage.total, 5);
  const b = matchUsage({ prompt_cache_hit_tokens: 3 }); // 只有 hit，input/cacheRead 之外全缺
  assert.equal(b.vendor, 'deepseek-flat');
  assert.equal(b.usage.total, 3); // input=null + cacheRead=3 + output=null
});

test('mergeUsage：逐字段 MAX 不取 SUM（§17——SUM 会把 prompt 算两遍）', () => {
  const a = { input: 700, output: 3, cacheRead: 500, cacheWrite: null, total: 1203 };
  const b = { input: 181, output: 10, cacheRead: 768, cacheWrite: null, total: 959 };
  const m = mergeUsage(a, b);
  assert.equal(m.input, 700); // MAX(700,181)=700，SUM 会得 881
  assert.equal(m.output, 10);
  assert.equal(m.cacheRead, 768);
  assert.equal(m.total, 1203);
  assert.deepEqual(m, { input: 700, output: 10, cacheRead: 768, cacheWrite: null, total: 1203 });
});

test('mergeUsage：null 边界——任一侧 null 取另一侧，两侧 null 返回 null', () => {
  const x = { input: 1, output: 2, cacheRead: null, cacheWrite: null, total: 3 };
  assert.deepEqual(mergeUsage(x, null), x);
  assert.deepEqual(mergeUsage(null, x), x);
  assert.equal(mergeUsage(null, null), null);
  // 单字段 null 短路：a.cacheRead=null、b.cacheRead=5 → 5（不是 0）
  const y = mergeUsage(x, { input: 0, output: 0, cacheRead: 5, cacheWrite: null, total: 5 });
  assert.equal(y.cacheRead, 5);
});

test('mergeUsage 返回新对象，不与入参共享引用', () => {
  const a = { input: 1, output: 1, cacheRead: null, cacheWrite: null, total: 2 };
  const m = mergeUsage(a, a);
  assert.notEqual(m, a);
  assert.deepEqual(m, a);
});
