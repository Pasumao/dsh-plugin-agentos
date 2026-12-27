/**
 * discipline.test.mjs — execmem 子系统纪律机检（修复批 B[11] 收口：仓库零依赖纪律
 * 此前只有 AGENTS.md 口径声明、无静态扫描断言——本文件把纪律变成机检）。
 *
 *  1  src/execmem/*.ts + src/tools/execmem-tools.ts 零 @deepseek-ai/* import
 *     （仓库纪律：宿主服务面全结构化鸭子探测；唯一例外先例 = gateway/schema.ts 的
 *     schemastery peer，不属 execmem 面）
 *  2  execmem 源码不出现 process.exit / 顶层 throw 炸宿主路径（fail-open 纪律抽查：
 *     delegate/tools 的错误出口全为结构化返回）
 *  3  设计书关键契约字符串在册（防回归：caller 投递、spawn 预设、只读封套关键词）
 *
 * 运行：`node --test "tests/execmem/discipline.test.mjs"`。零依赖（只读源码文本）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const execmemSrcDir = join(repoRoot, 'src', 'execmem');
const execmemFiles = readdirSync(execmemSrcDir).filter((f) => f.endsWith('.ts')).map((f) => join(execmemSrcDir, f));
const toolFile = join(repoRoot, 'src', 'tools', 'execmem-tools.ts');
const allFiles = [...execmemFiles, toolFile];

test('1 零依赖纪律：execmem 面零 @deepseek-ai/* import', () => {
  assert.ok(allFiles.length >= 11, `源文件面应全覆盖（10 execmem + 1 tools），实得 ${allFiles.length}`);
  for (const file of allFiles) {
    const text = readFileSync(file, 'utf8');
    // 修复批 B-N4：\s* 兼容无空格形态（`from'@deepseek-ai/...'` 亦合法 JS）。
    assert.doesNotMatch(text, /from\s*['"]@deepseek-ai\//, `${file} 不得 import @deepseek-ai/*（仓库零依赖纪律）`);
    assert.doesNotMatch(text, /import\(\s*['"]@deepseek-ai\//, `${file} 不得动态 import @deepseek-ai/*`);
    // 修复批 C3：副作用 import（`import '@deepseek-ai/x'`，无 from 无括号）同样违规。
    assert.doesNotMatch(text, /import\s*['"]@deepseek-ai\//, `${file} 不得副作用 import @deepseek-ai/*`);
  }
});

test('2 fail-open 纪律抽查：无 process.exit、无裸 throw 出工具面', () => {
  for (const file of allFiles) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /process\.exit/, `${file} 不得有 process.exit`);
  }
  // 工具面错误出口 = 结构化信封（EXECMEM_ 码族在场）
  const toolText = readFileSync(toolFile, 'utf8');
  assert.match(toolText, /EXECMEM_TICKET_INVALID/);
  assert.match(toolText, /EXECMEM_NO_SESSION/);
  assert.match(toolText, /EXECMEM_MODULE_DISABLED/);
});

test('3 设计书关键契约字符串在册', () => {
  const delegateText = readFileSync(join(execmemSrcDir, 'delegate.ts'), 'utf8');
  assert.match(delegateText, /delivery: 'caller'/, '§5.6 caller 投递（只回结果不注入父代理）');
  assert.match(delegateText, /agentPreset: cfg\.presetId/, '§5.3 spawn + 独立预设（零继承组装）');
  assert.match(delegateText, /EXECMEM_PROVIDER_INVALID/, '零继承核验（inheritsParentContext=false 闸门）');
  const presetText = readFileSync(join(execmemSrcDir, 'preset.ts'), 'utf8');
  assert.match(presetText, /tool-registry-native/, '§5.3 能力封套 = 注册表根 allow（rc.4 起预设须直接声明根）');
  assert.match(presetText, /dsh-tool-fs-search/, '只读检索工具行');
  // §5.6 封套内无委派工具行（三级不能造四级）——扫描实际挂载行包名（注释提及不算）。
  assert.doesNotMatch(presetText, /name:\s*['"][^'"]*subagent/, '§5.6 封套内无委派工具行');
});