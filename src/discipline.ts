/**
 * discipline.ts — AGENTS 纪律段（设计书 §13.1/§30-P3：systemPrompt.section 通道，
 * enforce 才注入）。
 *
 * 条款 ↔ 契约对照：
 *   §30-P3「AGENTS 纪律段」   走 dsh 官方 `ctx.systemPrompt.section()`（KB：
 *                             官方功能映射表点名「AGENTS.md → section 提供方」），
 *                             天然可被 context-trim 门控（§30-P7）
 *   enforce 才注入            gateway mode='shadow' 时 buildDisciplineSection()
 *                             返回 null（不注入——影子期零干扰 §12，单测锁死）；
 *                             mode='enforce' 返回段落
 *   段落内容                  四主题各一句（中文，总 ≤12 行）：
 *                             ① 并发分批：超过单池容量的批量任务拆批发，勿硬刚
 *                               信号量；upstreamNames 有值时点名各池；
 *                             ② 限流语义：收 BACKPRESSURE / QUEUE_TIMEOUT 结构化
 *                               错误 = 主动分批/降速重试，勿原样硬重试；
 *                             ③ mem 易失性：.agent-mem 会话归档即清空，需保留用
 *                               mem_persist 落正式路径（§31「易失性靠纪律」的
 *                               提示层三重提醒之一）；
 *                             ④ console async：console_run async 模式受理≠完成，
 *                               等中断消息，勿轮询空转。
 *   纯静态                    text 为纯静态字符串（无函数形式），避免宿主端插值
 *                             歧义（KB §1.3：PromptSection.text 允许函数，主动不用）。
 *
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

/** 缺省段落名（§30-P3；dsh 按 name 去重/遮蔽，固定名便于 context-trim 定位）。 */
export const DISCIPLINE_SECTION_NAME = 'agentos-discipline';

/** 缺省排序键：官方段（AGENTS.md 提供方等）之后。 */
export const DISCIPLINE_SECTION_ORDER = 900;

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
  if (options.mode !== 'enforce') return null;

  const lines: string[] = [];
  lines.push('[agentos] 调度纪律：以下四条在网关 enforce 期强制适用：');
  const pools = (options.upstreamNames ?? [])
    .filter((n) => typeof n === 'string' && n.trim().length > 0)
    .map((n) => n.trim());
  const poolNote = pools.length > 0 ? `（上游池：${pools.join('、')}）` : '';
  lines.push(`1. 并发分批${poolNote}：批量任务超过单池并发容量时先拆成小批逐批投放，勿硬刚信号量上限。`);
  lines.push('2. 限流语义：收到 BACKPRESSURE 或 QUEUE_TIMEOUT 结构化错误，表示应主动分批或降速后重试，勿原样硬重试。');
  lines.push('3. 内存易失：.agent-mem 会话归档即清空，需长期保留的内容用 mem_persist 落到正式工作区路径。');
  lines.push('4. 异步控制台：console_run 的 async 模式受理不等于完成，等待中断消息再继续，勿轮询空转。');
  lines.push('（违反以上纪律不会报错，但会触发排队、限流或内存回收——按纪律行事即最快路径。）');

  return {
    name: options.name ?? DISCIPLINE_SECTION_NAME,
    order: options.order ?? DISCIPLINE_SECTION_ORDER,
    text: lines.join('\n'),
  };
}
