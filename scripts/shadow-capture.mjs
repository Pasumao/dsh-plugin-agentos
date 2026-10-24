#!/usr/bin/env node
/**
 * shadow-capture.mjs — E15 影子序列采样器（docs/e-series-device-checklist.md §E15）。
 *
 * 周期拷贝 <logDir>/shadow-profile.json 到序列目录（时间戳命名），供
 * scripts/shadow-judge.mjs 聚合判据（≥200 有效样本 + ≥20 高峰拍）。
 * 设计口径（shadow-seq-notes）：60s 一拍由调用方留档；本脚本单拍执行、幂等——
 * 同一拍（同 ts）重复拷贝时后者覆盖前者（时间戳文件名含 ts）。
 *
 * 用法：node shadow-capture.mjs [--src <file>] [--dir <dir>] [--keep <n>]
 *   --src  快照源（缺省 %USERPROFILE%\.dsh\agentos\shadow-profile.json）
 *   --dir  序列目录（缺省 <repo>\reports\shadow-series）
 *   --keep 最多保留拍数（缺省 20000 ≈ 60s×14 天；超量删最旧）
 *
 * 退出码：0 = 已拷贝或同拍幂等跳过；1 = 源缺席（网关未起/未配 logDir，静默容忍——
 * 由 schtasks 周期重试）；2 = 参数错。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const argv = process.argv.slice(2)
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const src = arg('src', join(homedir(), '.dsh', 'agentos', 'shadow-profile.json'))
const dir = arg('dir', join(import.meta.dirname, '..', 'reports', 'shadow-series'))
const keep = Number(arg('keep', '20000'))

if (!existsSync(src)) process.exit(1) // 网关未起或 logDir 未配：静默容忍

let ts = null
try { ts = JSON.parse(readFileSync(src, 'utf8'))?.ts ?? null } catch { /* 读失败按当前时刻 */ }
const stamp = typeof ts === 'number' ? ts : Date.now()
const tmp = join(dir, `.tmp-${process.pid}.json`)
const dst = join(dir, `${String(stamp).padStart(13, '0')}.json`)
mkdirSync(dir, { recursive: true })
copyFileSync(src, tmp)
renameSync(tmp, dst) // 原子落名（同拍重拷覆盖同名）

// 超量裁剪（文件名升序 = 时间升序）
const files = readdirSync(dir).filter((f) => /^\d{13}\.json$/.test(f)).sort()
for (const f of files.slice(0, Math.max(0, files.length - keep))) {
  try { rmSync(join(dir, f)) } catch { /* 尽力而为 */ }
}
console.log(`shadow-capture: ${dst} (${statSync(dst).size}B, series=${files.length})`)
