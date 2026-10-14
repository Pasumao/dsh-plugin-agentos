/**
 * discipline.ts — AGENTS 纪律段（设计书 §13.1/§30-P3：systemPrompt.section 通道，
 * enforce 才注入）。
 *
 * 条款 ↔ 契约对照：
 *   §30-P3「AGENTS 纪律段」   走 dsh 官方 `ctx.systemPrompt.section()`（KB：
 *                             官方功能映射表点名「AGENTS.md → section 提供方」），
 *                             天然可被 context-trim 门控（§30-P7）
 *   enforce 才注入            gateway mode='shadow' 时 buildDisciplineSection()
 *                             返回 null（不注入——影子期零干扰 §12）；
 *                             mode='enforce' 返回段落
 *   段落内容                  准入纪律：并发分批（≤ 容量）、429 语义（结构化错误
 *                             BACKPRESSURE → 分批重试而非硬刚）、mem 易失性提醒
 *                             （§31「易失性靠纪律」：提示层三重提醒之一）、
 *                             console async 模式语义（受理≠完成，等待中断）
 *
 * 本文件为契约+骨架（2026-10-13 勘误横幅：P5/P7 壳件批次丢失，本批重建），
 * Agent C 填实文案与 tests/p5 单测锁定「shadow→null / enforce→非空且含关键句」。
 * 零依赖纪律：仅 node: 内置类型。
 */

/** 纪律段构造选项。 */
export interface DisciplineOptions {
  /** 网关模式：shadow 不注入（null），enforce 注入。 */
  mode: 'shadow' | 'enforce';
  /** 段落名（systemPrompt.section name；缺省 'agentos-discipline'）。 */
  name?: string;
  /** 排序键（dsh 按 order 升序拼接；缺省排在官方段之后）。 */
  order?: number;
  /** 上游显示名清单（文案中点名各池容量提示；缺省不点名）。 */
  upstreamNames?: readonly string[];
}

/**
 * 构造纪律段（PromptSection 的结构化子集——壳层直接喂 ctx.systemPrompt.section；
 * text 为纯静态字符串，无函数形式，避免宿主端插值歧义）。
 * shadow 模式恒返回 null（不注入）。
 */
export function buildDisciplineSection(options: DisciplineOptions): {
  name: string;
  order: number;
  text: string;
} | null {
  // 骨架期：Agent C 按上述契约填实文案（shadow→null 必须先行锁定）。
  if (options.mode !== 'enforce') return null;
  return {
    name: options.name ?? 'agentos-discipline',
    order: options.order ?? 900,
    text: '[agentos] 纪律段骨架——待 P5 批次填实。',
  };
}
