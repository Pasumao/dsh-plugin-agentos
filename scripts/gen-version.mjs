/**
 * gen-version.mjs — AG-32 版本单源化：package.json version → src/version.gen.ts
 * （P3-12 起兼收 package-lock.json 顶版本防漂移）。
 *
 * 背景（审计 AG-32）：gateway.ts 的 VERSION 常量停在 0.20.2 与 package.json 0.20.4
 * 漂移——两次发版忘改，status/面板/CLI 横幅全消费，排障误导。单源化后发版只改
 * package.json（VERSION 文件为仓库面顺手同步件），`npm run build` 先生成
 * src/version.gen.ts 再跑 tsc，常量不再可能漂移。
 *
 * P3-12（v0.20.8）：package-lock.json 顶部 version / packages[""].version 此前
 * 停在 0.20.1 与 package.json 脱节（发版卫生）。防漂移选型 = 本脚本顺手同步
 * （build 必经路径、纯本地零网络、幂等不写），而非发版纪律口头的
 * `npm install --package-lock-only`（多一步必忘动作，正是本次漂移的成因）。
 *
 * 幂等：内容不变不写（保 tsc 增量缓存与文件 mtime）。src/version.gen.ts 进
 * .gitignore（生成物不入库；新检出先 build 即得）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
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

// ---- P3-12：package-lock.json 顶版本顺手同步（幂等；文件缺席静默跳过） ----
const lockPath = join(root, 'package-lock.json')
if (existsSync(lockPath)) {
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    let changed = false
    if (lock.version !== v) { lock.version = v; changed = true }
    if (lock.packages && typeof lock.packages === 'object' && lock.packages[''] && lock.packages[''].version !== v) {
      lock.packages[''].version = v
      changed = true
    }
    if (changed) {
      // npm lockfile 标准格式：2 空格缩进 + 尾换行；键序 = JSON.parse 插入序，
      // round-trip 只动版本两字段，不重排其余内容。
      writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n', 'utf8')
      console.log(`gen-version: package-lock.json -> ${v}`)
    }
  } catch (e) {
    // lock 损坏/不可解析不阻断 build（非本脚本职责），只响亮提示
    console.error(`gen-version: package-lock.json 同步失败: ${e?.message ?? e}`)
  }
}
