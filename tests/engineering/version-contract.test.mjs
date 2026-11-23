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

test('AG-33: engines.dsh 契约在场且覆盖当前桌面挂载环境 0.2.1-rc.3', () => {
  const range = pkg.engines?.dsh
  assert.equal(typeof range, 'string', 'engines.dsh 必须声明（KB publish.md 兼容闸门主环）')
  assert.equal(range, '>=0.2.1-rc.3 <0.2.2-0', '范围锁定：下界 = 当前桌面环境 0.2.1-rc.3（覆盖，勿失效自家挂载），上界 <0.2.2-0（0.2.2 破坏点未适配，P1-4）')
  // 形状自检：范围含显式下界与上界（防手滑删半边）。
  assert.ok(range.startsWith('>='), '下界必须显式（>=0.2.1-rc.3）')
  assert.ok(range.includes('<0.2.2-0'), '上界必须显式（<0.2.2-0）')
})
