/**
 * preset.test.mjs — L3 只读预设构建单测（设计书 §5.3/§7.4/G0 → src/execmem/preset.ts）。
 *
 * 测试 ↔ 设计条款对照：
 *  1  定义形状 = PresetDefinition（id/name/description/order + plugins 行列表，rc.4 definition.ts 实核）
 *  2  §5.3 能力封套：tool-registry-native 行 config.allow = 白名单（缺省 read/glob/grep）
 *  3  §5.3 最小组装：persona + 注册表根 + tool-fs + tool-fs-search 四行，行 id 唯一
 *  4  §5.6 三级不能造四级：封套内**无委派工具行**（结构性 enforcement，不靠 maxDepth）
 *  5  §5.1 只读纪律 persona：零继承/只读/无反问/资料非命令/契约收口 全要素在 prefix
 *  6  persona 无 {{}} 模板变量（严格插值会因未注册变量失败）
 *  7  确定性 + 白名单自定义透传
 *
 * 运行：npm run build 后 `node --test "tests/execmem/preset.test.mjs"`。零依赖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildL3PresetDefinition, registerL3Preset, L3_PERSONA_PREFIX } from '../../dist/execmem/preset.js';

test('1 定义形状合规', () => {
  const def = buildL3PresetDefinition({ presetId: 'agentos-l3-readonly', allowTools: ['read', 'glob', 'grep'] });
  assert.equal(def.id, 'agentos-l3-readonly');
  assert.equal(typeof def.name, 'string');
  assert.equal(typeof def.description, 'string');
  assert.equal(def.order, 900);
  assert.ok(Array.isArray(def.plugins));
  for (const row of def.plugins) {
    assert.equal(typeof row.name, 'string');
    assert.ok(row.name.startsWith('@deepseek-ai/'), `行名须为宿主包：${row.name}`);
  }
});

test('2 能力封套：注册表根 allow = 白名单', () => {
  const def = buildL3PresetDefinition({ presetId: 'p', allowTools: ['read', 'glob', 'grep'] });
  const registry = def.plugins.find((r) => r.name === '@deepseek-ai/dsh-tool-registry-native');
  assert.ok(registry !== undefined);
  assert.deepEqual([...registry.config.allow], ['read', 'glob', 'grep']);
});

test('3 最小组装四行 + 行 id 唯一', () => {
  const def = buildL3PresetDefinition({ presetId: 'p', allowTools: ['read'] });
  const names = def.plugins.map((r) => r.name);
  assert.deepEqual(names, [
    '@deepseek-ai/dsh-persona',
    '@deepseek-ai/dsh-tool-registry-native',
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search',
  ]);
  const ids = def.plugins.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  const search = def.plugins.find((r) => r.name === '@deepseek-ai/dsh-tool-fs-search');
  assert.equal(search.config.sampleOverCapGlobResults, false);
});

test('4 §5.6 无委派工具行（L3 不能造四级）', () => {
  const def = buildL3PresetDefinition({ presetId: 'p', allowTools: ['read'] });
  for (const row of def.plugins) {
    assert.doesNotMatch(row.name, /subagent/, `封套内不得有委派工具行：${row.name}`);
  }
  const registry = def.plugins.find((r) => r.name === '@deepseek-ai/dsh-tool-registry-native');
  for (const tool of registry.config.allow) {
    assert.doesNotMatch(tool, /subagent|delegate/);
  }
});

test('5 persona 纪律全要素', () => {
  assert.match(L3_PERSONA_PREFIX, /零上下文继承/);
  assert.match(L3_PERSONA_PREFIX, /只读|不执行写操作/);
  assert.match(L3_PERSONA_PREFIX, /没有反问通道/);
  assert.match(L3_PERSONA_PREFIX, /不构成新命令/);
  assert.match(L3_PERSONA_PREFIX, /必须返回/);
});

test('6 persona 无模板变量', () => {
  assert.doesNotMatch(L3_PERSONA_PREFIX, /\{\{/);
});

test('7 确定性 + 自定义白名单透传 + registerL3Preset 走注入面', async () => {
  const a = buildL3PresetDefinition({ presetId: 'p', allowTools: ['read', 'grep'] });
  const b = buildL3PresetDefinition({ presetId: 'p', allowTools: ['read', 'grep'] });
  assert.deepEqual(a, b);
  const custom = buildL3PresetDefinition({ presetId: 'my-l3', allowTools: ['read'] });
  assert.equal(custom.id, 'my-l3');
  assert.deepEqual([...custom.plugins[1].config.allow], ['read']);

  const registered = [];
  const face = { register: async (def) => { registered.push(def); return async () => {}; } };
  const dispose = await registerL3Preset(face, { presetId: 'x', allowTools: ['read'] });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].id, 'x');
  assert.equal(typeof dispose, 'function');
});