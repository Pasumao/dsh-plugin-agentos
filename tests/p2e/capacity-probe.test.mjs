/**
 * tests/p2e/capacity-probe.test.mjs — 容量探测单测（§29.4-13，src/gateway/capacity-probe.ts）。
 *
 * 验证：本地 http 假上游 listen(0)（随机端口，无并行冲突）——成功 RTT 采集、
 * model+apiKey 同时在场才追加 chat TTFT 探测（POST max_tokens=1）、单次超时
 * AbortController 生效、全失败 ok:false 且绝不 throw、fetchImpl 注入、
 * suggestedSem 映射表（含边界）、served 请求次数 = requests。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { probeCapacity, semForRttP50 } from '../../dist/gateway/capacity-probe.js';

/**
 * 假上游：GET /models 回 200 JSON；POST /chat/completions 回 200 最小 chat 形。
 * 记录全部 (method, path, auth, body) 供断言；delayMs 可注入响应延迟（超时测试）；
 * status 可注入响应码（全失败测试）。
 */
async function startFakeUpstream({ delayMs = 0, status = 200 } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    res.on('error', () => {}) // 客户端超时 abort 掉连接后，服务端写响应会 EPIPE——吞掉
    let body = '';
    req.on('data', (c) => { body += c });
    req.on('end', () => {
      seen.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
      const reply = () => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(status === 200
          ? JSON.stringify({ data: [{ id: 'test-model' }], choices: [{ message: { role: 'assistant', content: 'k' } }] })
          : JSON.stringify({ error: 'nope' }));
      };
      if (delayMs > 0) setTimeout(reply, delayMs);
      else reply();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, seen, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('probe: 成功路径——GET /models 采到 RTT，suggestedSem 非空', async () => {
  const up = await startFakeUpstream();
  try {
    const r = await probeCapacity({ baseUrl: up.baseUrl, requests: 2, intervalMs: 1, timeoutMs: 2000 });
    assert.equal(r.ok, true);
    assert.equal(r.rttMs.length, 2, '每次探测一条成功 RTT 样本');
    for (const ms of r.rttMs) {
      assert.equal(typeof ms, 'number');
      assert.ok(ms >= 0 && ms < 2000, `RTT 合理量级（实得 ${ms}）`);
    }
    assert.equal(r.ttftMs, null, '无 model/apiKey 不做 chat 探测');
    assert.equal(typeof r.suggestedSem, 'number');
    assert.ok(r.suggestedSem >= 1 && r.suggestedSem <= 8);
    assert.equal(r.error, undefined, '成功无 error 字段');
    const gets = up.seen.filter((s) => s.method === 'GET');
    assert.equal(gets.length, 2, 'served 请求次数 = requests');
    assert.equal(gets[0].path, '/models');
  } finally {
    up.server.close();
  }
});

test('probe: 仅 model+apiKey 同时在场才追加 chat 探测（POST max_tokens=1 + Bearer）', async () => {
  const up = await startFakeUpstream();
  try {
    const r = await probeCapacity({
      baseUrl: up.baseUrl, requests: 2, intervalMs: 1, timeoutMs: 2000,
      model: 'test-model', apiKey: 'sk-test',
    });
    assert.equal(r.ok, true);
    assert.ok(Array.isArray(r.ttftMs), '启用 chat 探测 → ttftMs 是数组');
    assert.equal(r.ttftMs.length, 2);
    for (const ms of r.ttftMs) assert.ok(ms >= 0, 'TTFT 样本非负');
    const posts = up.seen.filter((s) => s.method === 'POST');
    assert.equal(posts.length, 2, 'chat 探测次数 = requests');
    assert.equal(posts[0].path, '/chat/completions');
    assert.equal(posts[0].auth, 'Bearer sk-test');
    const parsed = JSON.parse(posts[0].body);
    assert.equal(parsed.model, 'test-model');
    assert.equal(parsed.max_tokens, 1, '最小探测：max_tokens=1');
  } finally {
    up.server.close();
  }
});

test('probe: model 或 apiKey 缺一 → 不发任何 POST（boot 期外部副作用保守）', async () => {
  const upA = await startFakeUpstream();
  const upB = await startFakeUpstream();
  try {
    const onlyModel = await probeCapacity({ baseUrl: upA.baseUrl, requests: 1, intervalMs: 1, model: 'm' });
    assert.equal(onlyModel.ttftMs, null);
    const onlyKey = await probeCapacity({ baseUrl: upB.baseUrl, requests: 1, intervalMs: 1, apiKey: 'k' });
    assert.equal(onlyKey.ttftMs, null);
    assert.equal(upA.seen.filter((s) => s.method === 'POST').length, 0);
    assert.equal(upB.seen.filter((s) => s.method === 'POST').length, 0);
  } finally {
    upA.server.close();
    upB.server.close();
  }
});

test('probe: 单次超时 AbortController 生效——慢上游全部失败、不 throw、error 摘要在场', async () => {
  const up = await startFakeUpstream({ delayMs: 500 });
  try {
    const r = await probeCapacity({ baseUrl: up.baseUrl, requests: 2, intervalMs: 1, timeoutMs: 60 });
    assert.equal(r.ok, false, '全超时 → ok:false');
    assert.deepEqual(r.rttMs, [], '失败样本不掺入 RTT');
    assert.equal(r.suggestedSem, null);
    assert.equal(typeof r.error, 'string');
    assert.ok(r.error.length > 0);
  } finally {
    up.server.close();
  }
});

test('probe: HTTP 层失败（全 500）→ ok:false 不 throw，error 摘要截前 4 条', async () => {
  const up = await startFakeUpstream({ status: 500 });
  try {
    const r = await probeCapacity({ baseUrl: up.baseUrl, requests: 3, intervalMs: 1, timeoutMs: 2000 });
    assert.equal(r.ok, false);
    assert.deepEqual(r.rttMs, []);
    assert.equal(up.seen.length, 3, '失败也确实发满 requests 次');
    assert.match(r.error, /HTTP 500/);
    assert.ok(!r.error.includes('; ;'), '摘要格式干净');
  } finally {
    up.server.close();
  }
});

test('probe: 上游连不上（连接拒绝）→ ok:false 不 throw（绝不 throw 契约）', async () => {
  // 占一个端口再关掉——对已关闭端口发起连接最稳的 ECONNREFUSED 场景
  const up = await startFakeUpstream();
  const { baseUrl } = up;
  await new Promise((r) => up.server.close(r));
  const r = await probeCapacity({ baseUrl, requests: 1, intervalMs: 1, timeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.equal(r.suggestedSem, null);
  assert.equal(typeof r.error, 'string');
});

test('probe: fetchImpl 注入——完全不碰网络，URL/method/headers 组装正确', async () => {
  const calls = [];
  const r = await probeCapacity({
    baseUrl: 'http://fake.invalid', path: '/v1/models', requests: 2, intervalMs: 1,
    apiKey: 'sk-inject',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers.authorization, aborted: init.signal.aborted });
      return { ok: true, status: 200 };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://fake.invalid/v1/models', 'baseUrl 尾斜杠归一 + path 拼接');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].auth, 'Bearer sk-inject');
  assert.equal(calls[0].aborted, false);
  assert.ok(r.rttMs.length === 2);
});

test('probe: 尾斜杠 baseUrl 归一（双斜杠不出现）', async () => {
  let url = '';
  const r = await probeCapacity({
    baseUrl: 'http://fake.invalid/', requests: 1, intervalMs: 1,
    fetchImpl: async (u) => { url = u; return { ok: true, status: 200 } },
  });
  assert.equal(r.ok, true);
  assert.equal(url, 'http://fake.invalid/models');
});

test('probe: semMap 覆盖——P50 经注入映射改写 suggestedSem', async () => {
  const r = await probeCapacity({
    baseUrl: 'http://fake.invalid', requests: 1, intervalMs: 1,
    fetchImpl: async () => ({ ok: true, status: 200 }),
    semMap: () => 7,
  });
  assert.equal(r.suggestedSem, 7);
});

test('probe: 全部 RTT 失败但有 TTFT 成功 → ok 仍为 true、suggestedSem 退 null', async () => {
  const r = await probeCapacity({
    baseUrl: 'http://fake.invalid', requests: 1, intervalMs: 1, timeoutMs: 1000,
    model: 'm', apiKey: 'k',
    fetchImpl: async (url) => {
      if (url.includes('/models')) throw new Error('models endpoint blocked');
      return { ok: true, status: 200 };
    },
  });
  assert.equal(r.ok, true, 'TTFT 成功也算探测成功');
  assert.deepEqual(r.rttMs, []);
  assert.equal(r.ttftMs.length, 1);
  assert.equal(r.suggestedSem, null, '无 RTT 样本无法映射 → null');
});

test('probe: requests 钳制（0 与超配防打爆）', async () => {
  let calls = 0;
  const r0 = await probeCapacity({
    baseUrl: 'http://fake.invalid', requests: 0, intervalMs: 1,
    fetchImpl: async () => { calls++; return { ok: true, status: 200 } },
  });
  assert.equal(r0.ok, true);
  assert.equal(calls, 1, 'requests=0 钳到下限 1');
  const rBig = await probeCapacity({
    baseUrl: 'http://fake.invalid', requests: 999, intervalMs: 1,
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(rBig.rttMs.length, 16, 'requests 超配钳到上限 16');
});

test('semForRttP50: 经验映射表逐档 + 边界（左闭右开）', () => {
  assert.equal(semForRttP50(0), 8);
  assert.equal(semForRttP50(100), 8);
  assert.equal(semForRttP50(149), 8, '<150 → 8');
  assert.equal(semForRttP50(150), 6, '恰等于阈值落下一档');
  assert.equal(semForRttP50(399), 6);
  assert.equal(semForRttP50(400), 4);
  assert.equal(semForRttP50(999), 4);
  assert.equal(semForRttP50(1000), 2);
  assert.equal(semForRttP50(2499), 2);
  assert.equal(semForRttP50(2500), 1);
  assert.equal(semForRttP50(10000), 1, '极慢保守起步');
});
