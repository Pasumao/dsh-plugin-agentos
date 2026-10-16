#!/usr/bin/env node
/**
 * shadow-judge.mjs — E15 影子序列判据 CLI（DESIGN §27-E15 真机门操作面）。
 *
 * 聚合跨拍 dump 序列（logDir/shadow-profile.json 的周期快照，60s 一拍；快照采集
 * 由调用方自行留档）并跑 E15 累计判据的序列版：有效样本 ≥200（序列 max 口径）+
 * 高峰拍 ≥20（观察到 fan-out≥5 高峰的采样拍累计，保守下界）。口径拍板与保守性
 * 论证见 docs/shadow-seq-notes.md；实现：src/gateway/shadow-report.ts §⑤
 * （aggregateShadowDumps / judgeShadowSequence / readShadowDumpSequence）。
 *
 * 用法：
 *   node scripts/shadow-judge.mjs <dump.json> [more.json|目录 ...] [--json]
 *   - 目录展开为其下 *.json（文件名升序）；聚合内部再按 ts 升序稳定排序，
 *     完全同拍去重（快照器双采防御）。
 *
 * 输出：缺省人读中文（两条判据数值 / 分段 / gap / 逐段明细）；--json 打整份
 * JSON（inputs / skipped / aggregate / judgement）。
 *
 * 退出码：判据达标 = 0；不达标 = 1（供 E 系真机门脚本机判）；文件缺失 /
 * 参数错 / 无可读 dump / dist 未编译 = 2。
 */
import { readdirSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'

let report
try {
  report = await import('../dist/gateway/shadow-report.js')
} catch {
  console.error('shadow-judge: 无法加载 ../dist/gateway/shadow-report.js — 请先 `npm run build`')
  process.exit(2)
}
const { aggregateShadowDumps, judgeShadowSequence, readShadowDumpSequence } = report

const argv = process.argv.slice(2)
const jsonMode = argv.includes('--json')
const inputs = argv.filter((a) => a !== '--json')
if (inputs.length === 0) {
  console.error(`用法：node scripts/shadow-judge.mjs <dump.json> [more.json|目录 ...] [--json]

  聚合 shadow-profile.json 周期快照序列，跑 E15 累计判据（≥200 有效样本 + ≥20 高峰拍）。
  目录展开为其下 *.json；--json 输出整份 JSON。
  退出码：达标 0 / 不达标 1 / 用法或文件错误 2。`)
  process.exit(2)
}

// 展开：文件直收；目录取其下 *.json（文件名升序——时间戳命名天然有序）。
const paths = []
for (const input of inputs) {
  let st
  try {
    st = statSync(input)
  } catch {
    console.error(`shadow-judge: 路径不存在或不可访问：${input}`)
    process.exit(2)
  }
  if (st.isDirectory()) {
    const found = readdirSync(input)
      .filter((f) => extname(f).toLowerCase() === '.json')
      .sort()
      .map((f) => join(input, f))
    if (found.length === 0) {
      console.error(`shadow-judge: 目录下无 *.json：${input}`)
      process.exit(2)
    }
    paths.push(...found)
  } else {
    paths.push(input)
  }
}

const skipped = []
const dumps = readShadowDumpSequence(paths, undefined, (p, why) => skipped.push({ path: p, why }))
for (const s of skipped) console.error(`shadow-judge: 跳过 ${s.path}（${s.why}）`)

if (dumps.length === 0) {
  console.error('shadow-judge: 无可读 dump（输入全缺失/全坏）——先确认 shadow 态已挂载且快照采集在跑')
  process.exit(2)
}

const aggregate = aggregateShadowDumps(dumps)
const judgement = judgeShadowSequence(aggregate)

if (jsonMode) {
  console.log(JSON.stringify({ inputs: paths.length, skipped, aggregate, judgement }, null, 2))
} else {
  const iso = (ts) => new Date(ts).toISOString()
  console.log('== AgentOS E15 影子序列判据（shadow-judge）==')
  console.log(
    `输入 ${paths.length} 个文件（跳过 ${skipped.length}）→ 采样拍 ${aggregate.dumps}，分段 ${aggregate.segments.length} 段`,
  )
  console.log(`  ${judgement.detail}`)
  for (const [i, seg] of aggregate.segments.entries()) {
    console.log(`  段 ${i + 1}：${iso(seg.firstTs)} ~ ${iso(seg.lastTs)}，${seg.dumps} 拍，末拍样本 ${seg.endSamples}`)
  }
  console.log(`→ 判定：${judgement.pass ? '达标（可停采集）' : '未达标（延长采集）'}`)
}

process.exitCode = judgement.pass ? 0 : 1
