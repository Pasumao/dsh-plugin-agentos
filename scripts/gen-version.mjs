/**
 * gen-version.mjs — AG-32 版本单源化：package.json version → src/version.gen.ts。
 *
 * 背景（审计 AG-32）：gateway.ts 的 VERSION 常量停在 0.20.2 与 package.json 0.20.4
 * 漂移——两次发版忘改，status/面板/CLI 横幅全消费，排障误导。单源化后发版只改
 * package.json（VERSION 文件为仓库面顺手同步件），`npm run build` 先生成
 * src/version.gen.ts 再跑 tsc，常量不再可能漂移。
 *
 * 幂等：内容不变不写（保 tsc 增量缓存与文件 mtime）。src/version.gen.ts 进
 * .gitignore（生成物不入库；新检出先 build 即得）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const v = pkg?.version
if (typeof v !== 'string' || !/^\d+\.\d+\.\d+/.test(v)) {
  console.error(`gen-version: package.json version 非法: ${JSON.stringify(v)}`)
  process.exit(1)
}
const target = join(root, 'src', 'version.gen.ts')
const body = [
  '/**',
  ' * 本文件由 scripts/gen-version.mjs 从 package.json 生成（AG-32 版本单源化）——',
  ' * 勿手改、勿入库（.gitignore）。改版本号请改 package.json 后重新构建。',
  ' */',
  `export const VERSION = ${JSON.stringify(v)}`,
  '',
].join('\n')
let prev = null
try { prev = readFileSync(target, 'utf8') } catch { /* 首次生成 */ }
if (prev !== body) {
  writeFileSync(target, body, 'utf8')
  console.log(`gen-version: src/version.gen.ts -> ${v}`)
}
