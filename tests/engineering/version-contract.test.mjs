/**
 * version-contract.test.mjs — AG-32/AG-33 修复回归：版本单源化 + dsh 版本契约。
 *
 * AG-32：gateway.ts 的 VERSION 常量曾停在 0.20.2 与 package.json 0.20.4 漂移
 * （两次发版忘改，status/面板/CLI 横幅全消费）。修复：单一事实源 = package.json
 * ——scripts/gen-version.mjs 在 build 前生成 src/version.gen.ts（gitignore），
 * gateway.ts 转发导出。本测试锁「dist 常量 === package.json」。
 * AG-33：未声明任何 dsh 版本契约 → 0.2.0 兼容闸门无从校验（KB publish.md：
 * engines.dsh → peer 回退链两环皆空）。修复：engines.dsh 显式区间
 * （必须覆盖当前桌面挂载环境 0.2.1-rc.3，别把自家挂载弄失效）。
 * 2026-11-23 审计批 P1-4：上界收紧 <0.2.2-0（0.2.2 已知破坏点未适配，诚实声明）。
 * 2026-11-23 同日晚些：批G 前向兼容已落地 + 本机桌面实证 0.2.2-rc.5（asar 内核验），
 * 范围改双分支显式覆盖 0.2.1/0.2.2 两条预发布线（node-semver 预发布元组规则：
 * 单支 `<0.3.0` 不含 0.2.2-rc.x，必须给 0.2.2 元组自己的带预发布比较器）。
 * 2026-12-26 v0.23.0 兼容面放宽批：宿主升 0.3.0-rc.5，旧上界 `<0.2.3-0` 不盖 0.3 线
 * 致启动闸门静默跳过；只读校对（工作区 docs/插件校对-2026-12-26/agentos.md）对 0.3.0-rc.1~rc.4
 * 全部指南变更零命中，范围改 `>=0.2.1-rc.3 <0.3.0-0 || >=0.3.0-rc.0`——0.2.x 线保留
 * 原已验证双分支，0.3 线不带预发布上界（rc.5 官方指南缺失下给上界是假精度；单支
 * `>=0.3.0` 仍不含 0.3.0-rc.x，预发布比较器照旧不可省）。若未来 0.4 实证破坏再收上界。
 *
 * 运行：`node --test tests/engineering/version-contract.test.mjs`（不依赖 dist 重建
 * ——VERSION 断言读 dist 产物，需先 npm run build）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { VERSION } from '../../dist/gateway/core.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('AG-32: dist VERSION === package.json version（单源化锁定，发版不再漂移）', () => {
  assert.equal(typeof pkg.version, 'string')
  assert.equal(VERSION, pkg.version, `gateway VERSION (${VERSION}) 与 package.json (${pkg.version}) 必须同源`)
})

test('AG-32: 仓库根 VERSION 文件与 package.json 同步（仓库面顺手件）', () => {
  const v = readFileSync(join(root, 'VERSION'), 'utf8').trim()
  assert.equal(v, pkg.version, `VERSION 文件 (${v}) 应与 package.json (${pkg.version}) 同步`)
})

test('AG-33: engines.dsh 契约在场且覆盖 0.2.x 已验证线与 0.3.x 无上限线', () => {
  const range = pkg.engines?.dsh
  assert.equal(typeof range, 'string', 'engines.dsh 必须声明（KB publish.md 兼容闸门主环）')
  assert.equal(range, '>=0.2.1-rc.3 <0.3.0-0 || >=0.3.0-rc.0', '范围锁定：0.2.x 线（≥0.2.1-rc.3 且 <0.3.0-0，保留 0.22.0 真机实证面）+ 0.3 线（≥0.3.0-rc.0 不带上界——rc.5 官方指南缺失下上界是假精度；0.4 实证破坏再收）')
  // 形状自检：各分支显式边界与预发布比较器在场（防手滑删半边 / 防元组规则回潮）。
  assert.ok(range.startsWith('>='), '下界必须显式（>=0.2.1-rc.3）')
  assert.ok(range.includes('<0.3.0-0'), '0.2.x 分支上界必须显式（<0.3.0-0）')
  assert.ok(range.includes('>=0.3.0-rc.0'), '0.3 预发布分支必须在场（否则 0.3.0-rc.x 被元组规则排除：单支 >=0.3.0 不含预发布）')
  assert.ok(!/<0\.3\.1-0|<0\.4-0|<0\.4\.0-0/.test(range), '0.3 线不得带上界（放宽是有意的；如需收口须另立批次并更新本断言）')
  // peer dsh-llm 区间与 engines 同步（闸门回退链第二环）。
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/dsh-llm'], range, 'peer dsh-llm 区间必须与 engines.dsh 一致')
})
