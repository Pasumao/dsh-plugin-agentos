# shadow-seq-notes.md — E15 累计判据 dump 序列聚合机检：口径拍板与保守性论证

> 2026-10-16，v0.9.0 批（`feat/shadow-seq` 分支）。对应登记项：DESIGN §27-E15 行
> 「高峰窗为 5s 滑窗点值，3–7 天累计须逐条聚合 dump 序列」——单拍剖面（60s 一拍
> 落盘的 shadow-profile.json）答不了「累计攒够没有」：高峰窗判据在单点上最多个位数，
> 3–7 天累计必须跨拍聚合。本批交付：`src/gateway/shadow-report.ts` §⑤ 三纯函数
> （`aggregateShadowDumps` / `judgeShadowSequence` / `readShadowDumpSequence`）+
> 操作面 CLI `scripts/shadow-judge.mjs`。实现事实来源 = 代码注释；本文只记**拍板
> 与论证**（为什么这么定、为什么保守方向正确）。

---

## 1. 判据原文与序列化问题

§27-E15 判据原文：**「≥200 个有效请求样本且含 ≥20 个 fan-out ≥4 的并发高峰窗口
——不足则延长采集（3–7 天是下限不是上限）」**。

v0.8.0 已落单拍判据器 `judgeShadowSampleSize`（映射：有效样本 = `prefixCollapse.samples`、
高峰窗 = 直方 '5-9'+'10+'）。但单拍剖面上：

- `prefixCollapse.samples` 是滚动 256 窗当前样本数（饱和下界，单拍可答）；
- `fanout4Windows` 是「**当前** 5s 滑窗内的 identityKey 数」——**点值**，单拍最多个位数，
  「≥20 个高峰窗」在单拍上永远不达标（tests 里已有判据语义如实记录的单测）。

⇒ 序列聚合器补这个维度：拍与拍之间累计，跨重启分段归位。

## 2. 口径拍板

### 2.1 `validSamples` = 序列 max(`profile.prefixCollapse.samples`)（饱和下界口径不变）

- 单拍口径不变：滚动 256 窗只进不出 ⇒ 每拍值 = **该进程启动以来累计到达数**的下界，
  饱和于 256 ≥ 200。
- 跨重启清零 ⇒ 取整条序列的 max：只要**有一个进程段**攒够 200，max 就 ≥ 200。
- 语义拍板：200 必须是**单一进程段内的连续观测**——两段各 120 拼不成一段 200
  （观测连续性语义：fan-out/到达模式是进程内行为，断档的两段不能合成一段连续观察）。
  max 不虚报这一点：max ≥ 200 ⟺ 至少一段的末拍值 ≥ 200（段内单调不减）⟺ 该段
  确实连续攒到过 200。**跨重启的 200 下界由分段（segments）+ max 补证**，聚合结果里
  两者同时在场，报告可追溯。

### 2.2 `peakWindows` = 观察到高峰的采样拍数（每拍 '5-9'+'10+' 直方和 >0 计 1 拍）

与单点判据 `fanout4Windows`（「窗内 identityKey 数」）**单位不同且方向保守**，三层论证：

1. **桶语义**（承单拍定案）：直方值 >0 落在 '5-9'/'10+' ⟹ 该拍观察到至少一个
   fan-out ≥5 的活跃窗 ⟹ ≥4。被计拍必然满足判据，**永不虚报**（'2-4' 桶含 2/3/4
   不可拆分，一律不计）。
2. **采样覆盖**：60s 采样拍只观察该时刻 ≤5s 的滑动窗（≈≤8.3% 时间覆盖），拍间
   55s 的高峰不可见 ⇒ `peakWindows` 恒为**真实高峰窗数的下界**。下界达标即可下
   「≥20 个高峰窗存在」的结论——判据要求的是「含 ≥20 个」，下界 ≥20 蕴含存在 ≥20。
3. **语义声明**：字段注释与判据 detail 均写明这是「观察到 fan-out≥5 高峰的采样拍
   累计」，不冒充「窗内键数」口径；判据阈值复用 `SHADOW_JUDGE_DEFAULTS`（数值
   单一事实源仍是 §27 原文的 200/20）。

### 2.3 `continuity`（gap）只报告不否决

- E15 判据原文**只有两条样本判据**（样本量 + 高峰窗），连续性不在其列 ⇒ 机器判定
  只看两条；gap 记入聚合与 detail，供操作者判断「快照采集是否漏拍/进程是否异常停机」，
  决定权在人（缺口多 → 延长采集的建议依据，而不是机器否决）。
- 缺口阈值 = `intervalMs × 3`（缺省 180s：60s 一拍连漏两拍即记）；**> 严格比较**
  （恰 3×interval 不算缺口——抖动余量）。
- 缺口只在**段内**计：段间大空档是进程停机，已由 `segments[]` 的 firstTs/lastTs
  如实呈现，重复计一次只会混淆「停机」与「漏采」两种不同的运维信号。

### 2.4 重启分段三信号（OR）——为什么规格主信号单独不够

规格定案「按 `timestamps.profileCollectedAt` 回退识别进程重启」，照落为信号 ①。
但真机 wall clock（`Date.now`）下，新进程的 `profileCollectedAt` 几乎必然**大于**
旧进程末拍——回退只在时钟重置/乱序修正形态出现。故补两个同进程内不变、跨进程必变
的信号，三者 OR：

| 信号 | 同进程 | 跨重启 | 承载 |
|---|---|---|---|
| ① `profileCollectedAt` 回退 | 不可能（时钟单调） | 时钟重置时出现 | 规格定案主信号（乱序/时钟重置防御） |
| ② `dumpCount` 回退 | 恒 +1 不可能回退 | 新进程从 1 重数 | **真机 wall clock 重启的实际检测者** |
| ③ `firstDumpAt` 变化 | 恒定（进程指纹） | 必变 | 兜底（快照漏采致 ② 失灵时仍命中） |

漏采不影响分段正确性（缺的拍只是不在序列里）；快照器把同一文件采两次也不虚增判据
（见 2.5）。两种形态都有单测锁定：时钟重置形态（① 命中）与 wall clock 形态
（②③ 命中、collectedAt 单调不回退）。

### 2.5 完全同拍去重（防虚增防御）

排序后相邻项 `(ts, dumpCount, profileCollectedAt, firstDumpAt)` 四元组**全等**者折叠
一拍。只在完全同一性时触发，不可能丢弃真实拍；对 `peakWindows` 只可能防虚增
（同一快照被采两次若各计一拍，可把不达标序列推过线——判据是门，方向必须保守）。

### 2.6 输入纪律

乱序输入按 top-level `ts` 升序**稳定**排序后处理（同 ts 保输入序）；形状不符条目
（缺 ts/timestamps/profile 关键字段）防御跳过——宁缺不错，同 `summarizeShadowBaseline`
纪律；`readShadowDumpSequence` 坏文件（JSON 解析失败/形状不符/io 异常）跳过并逐条
记 warning（fail-open 不抛，缺省写 stderr，测试注入 `onWarning` 收集），好文件按
传入序返回。

## 3. 判定器与 CLI 契约

- `judgeShadowSequence(agg, thresholds?)`：两条判据同单拍版阈值缺省
  （`SHADOW_JUDGE_DEFAULTS`，0/非法阈值回退语义同 `pickThreshold`）；pass 语义
  「恰压线即达标」（≥）；detail 中文含两判据数值、分段数、gap 数与最长缺口、缺口指认。
- `scripts/shadow-judge.mjs <dump.json|目录 ...> [--json]`：
  - 退出码 **pass=0 / 不达标=1**（E 系真机门脚本机判面）/ 文件缺失·参数错·无可读
    dump·dist 未编译=**2**；
  - 目录展开为其下 `*.json`（文件名升序）；`--json` 打整份
    `{inputs, skipped, aggregate, judgement}`；
  - 只用 node: 内置，从 `../dist/gateway/shadow-report.js` import（同 selfcheck 对
    dist 的引用方式）；CLI 是薄壳（展开/打印/退出码），聚合与判定逻辑全在库侧可单测。

## 4. 操作面（E15 真机门怎么用）

shadow 态挂载后 `logDir/shadow-profile.json` 由 dumper 周期原子覆盖（60s 一拍，单文件）；
**调用方自行留档序列**（如定时拷贝到快照目录），攒 3–7 天后：

```
node scripts/shadow-judge.mjs <快照目录>          # 人读中文判定，退出码即门
node scripts/shadow-judge.mjs <快照目录> --json   # 整份 JSON 入报告
```

不达标 → 延长采集（§27 原文：3–7 天是下限不是上限）；达标 → 采样照 §14 回写建议
（`suggestConfigTuning`，单拍面即可）走 E15 报告。

## 5. 测试覆盖（tests/telemetry/shadow-report.test.mjs §⑤，13 例）

① 两段重启分段（collectedAt 回退形态，段字段逐项核验）；② 真机 wall clock 重启形态
（②③ 信号、collectedAt 单调）；③ peakWindows 恰 20 达标 / 19 不达边界；④ validSamples
max 口径（后段饱和 256）；⑤ 乱序稳定排序 + 纯函数不修改输入；⑥ 完全同拍去重防虚增；
⑦ gap 恰 3×interval 不计 / 超 1ms 即计；⑧ gap 存在不否决 pass；⑨ 空序列/单拍序列；
⑩ 形状不符防御跳过；⑪ intervalMs 注入缩放 gap 阈值 + 非法回退；⑫ detail 中文非空含
数值 + JSON 可序列化 + 阈值注入；⑬ readShadowDumpSequence 坏 JSON/形状不符/io 异常
三类跳过记 warning（fail-open）。CLI 无真进程 spawn 先例（薄壳），按规格只测函数。

## 6. 所有权与冻结区声明

本批只动：`src/gateway/shadow-report.ts`（§⑤ 追加 + 文件头登记）、
`tests/telemetry/shadow-report.test.mjs`（§⑤ 增补）、新增 `scripts/shadow-judge.mjs`、
新增本文。DESIGN.md / 设计说明.md / CHANGELOG.md / README.md / package.json /
src/ 其余 / scripts/selfcheck.mjs 等冻结区未触。
