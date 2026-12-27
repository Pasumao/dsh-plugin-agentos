/**
 * retention.ts — §6.9 转录保留期（P5，纯函数面）。
 *
 * 设计条款（设计书 §6.9「保留和删除」）：L3 默认保留原文，用户可配置保留时长
 * （transcriptRetentionDays，缺省 null = 无限期）；过期后摘要可以保留，但
 * integrity 必须变为「证据已失效」（transcript-expired），不能再提供「核对原文」。
 *
 * 标记方式沿用 §6.9 懒核对口径（与 transcript-missing 一致）：无后台清扫器——
 * 读面（memory_read transcript 档 / 面板 transcript 路由）在尝试读原文时懒判
 * 过期、落失效标记并拒绝提供核对。「过期前必须明确标记」以读时懒判 + 面板
 * 如实展示 integrity 标记实现（无主动巡检——漂移注记见 DESIGN.md §32.9）。
 *
 * 无消息级锚点的节点恒不过期：原文本就不可读（UNAVAILABLE 档另行如实）。
 * 零依赖纪律：纯函数、零 import（工具面与路由面共用同一判定口径）。
 *
 * @module execmem/retention
 */

/** 一天的毫秒数。 */
export const RETENTION_DAY_MS = 86_400_000;

/**
 * 原文是否已过保留期（§6.9）。
 *
 * @param node 记忆节点轻面（结算时间/创建时间/证据坐标——结构类型，MemoryNode 直接适配）
 * @param transcriptRetentionDays 配置保留天数；null/undefined/非数/≤0 = 无限期保留（恒 false）
 * @param now 当前时间戳（调用方注入，测试可确定性）
 */
export function isTranscriptExpired(
  node: {
    settledAt: number | null;
    createdAt: number;
    evidenceRefs: ReadonlyArray<{ sourceEventSeq: number | null }>;
  },
  transcriptRetentionDays: number | null | undefined,
  now: number,
): boolean {
  if (typeof transcriptRetentionDays !== 'number' || !Number.isFinite(transcriptRetentionDays) || transcriptRetentionDays <= 0) {
    return false; // 无限期保留（缺省档）
  }
  let hasAnchor = false;
  for (const ref of node.evidenceRefs) {
    if (ref.sourceEventSeq !== null) { hasAnchor = true; break; }
  }
  if (!hasAnchor) return false; // 无原文可读，谈不上过期
  const base = node.settledAt ?? node.createdAt;
  return base + transcriptRetentionDays * RETENTION_DAY_MS <= now;
}