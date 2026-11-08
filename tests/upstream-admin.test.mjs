// v0.19.0 上游管理单元测试：patch 消毒 / 候选校验 / 落内存 / 启动合并 / 覆盖文件往返。
// 契约：src/upstream/upstream-admin.ts（面板 upstream-set 动作的宿主执行底座）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  sanitizePatch,
  validateEntry,
  applyPatchTo,
  mergeUpstreamOverride,
  loadUpstreamOverride,
  saveUpstreamOverride,
  upstreamDetails,
  overridePath,
} from '../dist/upstream/upstream-admin.js';

function baseUpstream() {
  return { baseUrl: 'https://open.bigmodel.cn', apiKeyEnv: 'ZAI_CODING_CN_API_KEY', defaultPriority: 'normal', class: 'big' };
}

test('sanitizePatch：全字段合法 → 原样收下', () => {
  const r = sanitizePatch({
    baseUrl: 'https://open.bigmodel.cn',
    apiKey: 'sk-test',
    apiKeyEnv: 'GLM_API_KEY',
    rewrite: { from: '/v1', to: '/api/paas/v4' },
    class: 'little',
    defaultPriority: 'batch',
    baseConcurrency: 3,
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.patch, {
    baseUrl: 'https://open.bigmodel.cn',
    apiKey: 'sk-test',
    apiKeyEnv: 'GLM_API_KEY',
    rewrite: { from: '/v1', to: '/api/paas/v4' },
    class: 'little',
    defaultPriority: 'batch',
    baseConcurrency: 3,
  });
});

test('sanitizePatch：未知键整体拒绝（键面契约显式）', () => {
  const r = sanitizePatch({ baseUrl: 'https://x.example',evil: 1 });
  assert.equal(r.patch, undefined);
  assert.match(r.error, /unknown field/);
});

test('sanitizePatch：域检——非 http(s) baseUrl / 空 env 名 / 半截 rewrite / 非法枚举', () => {
  assert.match(sanitizePatch({ baseUrl: 'ftp://x' }).error, /http\(s\) URL/);
  assert.match(sanitizePatch({ apiKeyEnv: 'A B' }).error, /without whitespace/);
  assert.match(sanitizePatch({ rewrite: { from: '/v1' } }).error, /rewrite/);
  assert.match(sanitizePatch({ class: 'medium' }).error, /'big' or 'little'/);
  assert.match(sanitizePatch({ defaultPriority: 'urgent' }).error, /defaultPriority/);
  assert.match(sanitizePatch({ baseConcurrency: 0 }).error, /integer >= 1/);
  assert.match(sanitizePatch({ baseConcurrency: 1.5 }).error, /integer >= 1/);
});

test('sanitizePatch：null 语义——apiKey/rewrite 显式清除', () => {
  const r = sanitizePatch({ apiKey: null, rewrite: null });
  assert.deepEqual(r.patch, { apiKey: null, rewrite: null });
});

test('validateEntry：key 源双缺拒绝；baseUrl 域检', () => {
  assert.equal(validateEntry({ baseUrl: 'https://x', apiKeyEnv: 'K' }), null);
  assert.equal(validateEntry({ baseUrl: 'https://x', apiKey: 'sk' }), null);
  assert.match(validateEntry({ baseUrl: 'https://x' }), /no API key source/);
  assert.match(validateEntry({ baseUrl: 'not-a-url', apiKeyEnv: 'K' }), /http\(s\) URL/);
});

test('applyPatchTo：字段赋值原对象 + null 删除 + 不换对象', () => {
  const u = baseUpstream();
  u.rewrite = { from: '/v1', to: '/api/coding/paas/v4' };
  const ref = u;
  applyPatchTo(u, { baseUrl: 'https://x.example', apiKey: null, rewrite: null, class: 'little' });
  assert.equal(ref, u);
  assert.equal(u.baseUrl, 'https://x.example');
  assert.equal('apiKey' in u, false);
  assert.equal('rewrite' in u, false);
  assert.equal(u.class, 'little');
  assert.equal(u.apiKeyEnv, 'ZAI_CODING_CN_API_KEY'); // 未提字段不动
});

test('mergeUpstreamOverride：启动合并进 cfg + 未知 alias 告警', () => {
  const cfg = { upstreams: { 'glm-main': baseUpstream() } };
  const u = cfg.upstreams['glm-main'];
  const notes = mergeUpstreamOverride(cfg, { 'glm-main': { baseUrl: 'https://y.example' }, 'ghost': { baseUrl: 'https://z.example' } });
  assert.equal(u.baseUrl, 'https://y.example');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /ghost not in config/);
});

test('mergeUpstreamOverride：改坏 key 源 → 响亮告警（fail-open，不炸宿主）', () => {
  const cfg = { upstreams: { 'glm-main': baseUpstream() } };
  const notes = mergeUpstreamOverride(cfg, { 'glm-main': { apiKeyEnv: '', apiKey: null } });
  assert.match(notes[0], /rejected for glm-main.*no API key source/);
});

test('覆盖文件：save → load 往返一致；损坏文件 fail-open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-upstream-test-'));
  try {
    const path = join(dir, 'agentos-upstreams.json');
    assert.equal(overridePath(dir), path);
    const patches = { 'glm-main': { baseUrl: 'https://x.example', rewrite: { from: '/v1', to: '/api/paas/v4' } } };
    await saveUpstreamOverride(path, patches);
    const loaded = await loadUpstreamOverride(path);
    assert.deepEqual(loaded, { upstreams: patches, invalid: [] });
    // 0600 权限含内联 key 场景：文件存在且可解析（Windows 忽略 mode，仅验证落盘）
    assert.equal(existsSync(path), true);
    // 损坏内容 → 空表 + invalid
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path, '{broken json', 'utf8');
    const broken = await loadUpstreamOverride(path);
    assert.deepEqual(broken.upstreams, {});
    assert.equal(broken.invalid.length, 1);
    // 不存在 → 正常空表（不算 invalid）
    const missing = await loadUpstreamOverride(join(dir, 'nope.json'));
    assert.deepEqual(missing, { upstreams: {}, invalid: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upstreamDetails：脱敏——env 名可回传、内联 key 只回布尔', () => {
  const cfg = { upstreams: { 'glm-main': { ...baseUpstream(), apiKey: 'sk-secret' } } };
  const [d] = upstreamDetails(cfg);
  assert.equal(d.alias, 'glm-main');
  assert.equal(d.apiKeyEnv, 'ZAI_CODING_CN_API_KEY');
  assert.equal(d.hasInlineKey, true);
  assert.equal(JSON.stringify(d).includes('sk-secret'), false);
});
