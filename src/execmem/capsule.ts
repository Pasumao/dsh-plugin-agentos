/**
 * execmem/capsule.ts — M0 记忆胶囊构建（设计书 §6.1/§6.2/§11）。
 *
 * §6.2 胶囊信息量级（不是原始转录）：
 *   [已完成] 找到配置文件位置。
 *   结论：实际文件为 <路径>，依据为一次只读目录检索。
 *   记忆：mem:01J…
 *   来源：三级短会话 exec:01J…
 *
 * 纪律对照：
 *   - 失败、取消和部分完成也必须留下胶囊（§6.2 末段）——buildCapsule 对全终态
 *     生成，label 如实（[失败]/[已取消]/[部分完成]/[已中断]）；
 *   - 胶囊只保留一个主地址（memoryId/executionId/nativeSessionId 各一），
 *     其他后代地址留在持久化目录（P1 单级无后代；P3 嵌套时子地址不进胶囊）；
 *   - 主会话胶囊大小硬上限（§11 capsuleMaxChars）：结论超限截断 + truncated=true，
 *     超出部分进入 M1（memory.ts 存全文）——「超出部分进入 M1」的落点；
 *   - 未封存（§6.5 记忆写入失败）：memoryId=null + sealed=false，胶囊文本如实
 *     标注「未封存」，绝不展示无效记忆地址；
 *   - 地址显示短编号（§6.3「对用户显示短编号，对工具传完整编号」）：胶囊文本用
 *     前 8 位 + …，结构化字段携带完整 id（工具消费面可复制完整编号）。
 *
 * @module execmem/capsule
 */
import type { Capsule, ExecStatus, ExecutionRecord } from './types.js';

/** 终态 → 中文短标签（§6.2 胶囊首行；interrupted 不是失败也不能当成功，§5.5）。 */
export function statusLabel(status: ExecStatus): string {
  switch (status) {
    case 'succeeded': return '已完成';
    case 'failed': return '失败';
    case 'partial': return '部分完成';
    case 'cancelled': return '已取消';
    case 'interrupted': return '已中断';
    default: return '未结算';
  }
}

/** 短编号显示（前 8 位 + 省略号；完整编号在结构化字段）。 */
export function shortId(id: string): string {
  return id.length <= 8 ? id : `${id.slice(0, 8)}…`;
}

/** 构建胶囊入参（delegate 引擎结算后组装）。 */
export interface CapsuleInput {
  record: ExecutionRecord;
  /** 子会话最终输出全文（M1 summary 同源；失败/取消可为空串）。 */
  fullText: string;
  /** 记忆写入是否成功（false = 未封存，§6.5）。 */
  sealed: boolean;
  /** 耗时 ms。 */
  durationMs: number;
}

/** 结论截断（按字符；截断处加省略标记，全文在 M1）。
 *  修复批 R4 Nit：标记计入预算——正文 + 标记总长 ≤ maxChars（§11 硬上限口径）。 */
function truncateConclusion(text: string, maxChars: number): { conclusion: string; truncated: boolean } {
  const t = text.trim();
  if (t.length <= maxChars) return { conclusion: t, truncated: false };
  const marker = '……（超出部分进入记忆目录 M1）';
  const budget = maxChars - marker.length;
  // 预算容不下标记（maxChars 极小）：退化为纯截断，仍守硬上限。
  if (budget <= 0) return { conclusion: t.slice(0, maxChars), truncated: true };
  return { conclusion: `${t.slice(0, budget)}${marker}`, truncated: true };
}

/**
 * 构建 M0 胶囊（纯函数；同入参同胶囊——可测性）。
 * maxChars 由调用方从配置传入（capsuleMaxChars，§11 硬上限）。
 */
export function buildCapsule(input: CapsuleInput & { maxChars: number }): Capsule {
  const { record, fullText, sealed, durationMs, maxChars } = input;
  const { conclusion, truncated } = truncateConclusion(fullText, maxChars);
  return {
    label: statusLabel(record.status),
    purpose: record.purpose,
    level: record.level,
    conclusion,
    truncated,
    memoryId: sealed ? record.memoryId : null,
    executionId: record.executionId,
    nativeSessionId: record.nativeSessionId,
    status: record.status,
    durationMs,
    sealed,
    outcomeNote: record.outcomeNote,
  };
}

/**
 * 胶囊渲染文本（工具结果里给模型看的 M0 正文；§6.2 量级）。
 * 三行式：状态+目的 / 结论 / 记忆与来源地址。
 */
export function renderCapsule(capsule: Capsule): string {
  const lines: string[] = [];
  lines.push(`[${capsule.label}] ${capsule.purpose}`);
  lines.push(`结论：${capsule.conclusion === '' ? '（无文本输出）' : capsule.conclusion}`);
  if (capsule.outcomeNote !== null && capsule.outcomeNote !== '') lines.push(`说明：${capsule.outcomeNote}`);
  lines.push(capsule.sealed && capsule.memoryId !== null
    ? `记忆：${shortId(capsule.memoryId)}（完整编号 ${capsule.memoryId}）`
    : '记忆：未封存（写入失败；结论仍以此胶囊为准，结算记录已保留可重试）');
  // P3：来源行按层级如实区分（二级 = 上下文继承会话；三级 = 零继承只读短会话）。
  const levelName = capsule.level === 2 ? '二级上下文会话' : '三级短会话';
  lines.push(`来源：${levelName} ${shortId(capsule.executionId)}（完整编号 ${capsule.executionId}）`
    + (capsule.nativeSessionId !== null ? ` · 原生会话 ${capsule.nativeSessionId}（可在 Desktop 打开完整会话核对原文）` : '（原生会话未建立）'));
  return lines.join('\n');
}