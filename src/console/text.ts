/**
 * text.ts — 控制台输出解码/裁剪纯工具（设计书 §8.2 输出捕获与编码条款，P4 批次）
 *
 * 设计条款 ↔ 本模块对照（DESIGN.md §8.2）：
 *   编码    Windows 强制 UTF-8 输出管道——壳初始化设
 *           [Console]::OutputEncoding=UTF8（host.ts 职责）；本模块负责管道
 *           字节流 → 文本的无损解码：跨 chunk 被切开的半个多字节码点由
 *           StringDecoder 缓冲（绝不产 U+FFFD 替换符）。
 *   乱码    CP936 双字节误读启发式检测：命令侧经 Base64(ASCII) 提交已免疫
 *           代码页（host.ts 提交纪律），但输出侧若壳初始化失败或用户命令
 *           自改代码页，中文会以「UTF-8 字节被 CP936 两两配对」的误读形态
 *           出现（如「中文」→「涓枃」、「你好」→「浣犲ソ」）——检出供壳层
 *           提示重试，内核不自动转码（宁提示不猜测）。
 *   裁剪    tailLines 尾部 N 行裁剪：工具返回只带尾部 N 行 + truncated
 *           截断标记（§8.2 输出捕获：全量在 jobs/<id>.log）。
 *
 * 纯函数 + 无状态工厂，零模块级可变状态；仅 node:string_decoder（node: 内置）。
 */
import { StringDecoder } from 'node:string_decoder';

// ---------- UTF-8 流式解码（跨 chunk 半个码点缓冲） ----------

/** 流式 UTF-8 解码器最小面（push 逐 chunk 喂字节，end 冲洗收尾）。 */
export interface Utf8StreamDecoder {
  /** 喂入一个字节块，返回其中完整解码出的文本（不完整的码点尾部留待下次）。 */
  push(chunk: Buffer): string;
  /** 流结束：冲洗残留缓冲（残缺码点按规范产一个 U+FFFD）。 */
  end(): string;
}

/** 创建流式 UTF-8 解码器（§8.2 编码：跨 chunk 半个码点缓冲，无替换符损伤）。 */
export function createUtf8Decoder(): Utf8StreamDecoder {
  const dec = new StringDecoder('utf8');
  return {
    push: (chunk: Buffer): string => dec.write(chunk),
    end: (): string => dec.end(),
  };
}

// ---------- 行切分（管道行协议：哨兵扫描按行、输出按行落盘） ----------

/** 流式行切分器：push 返回本次喂入中「完整换行」的行（去 \r 尾），flush 返回残留半行。 */
export interface LineSplitter {
  push(text: string): string[];
  /** 流/命令结束时的残留半行；无残留返回 null。 */
  flush(): string | null;
}

/** 创建行切分器（\n 分行、容忍 \r\n；§8.2 哨兵行扫描与增量落盘共用）。 */
export function createLineSplitter(): LineSplitter {
  let buf = '';
  return {
    push(text: string): string[] {
      buf += text;
      const out: string[] = [];
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        out.push(buf.slice(0, idx).replace(/\r$/, ''));
        buf = buf.slice(idx + 1);
        idx = buf.indexOf('\n');
      }
      return out;
    },
    flush(): string | null {
      if (buf === '') return null;
      const line = buf.replace(/\r$/, '');
      buf = '';
      return line;
    },
  };
}

// ---------- CP936 双字节误读启发式 ----------

/**
 * UTF-8 中文被 CP936 两两配对误读后的高频产字集（启发式特征位，非穷举）：
 * 「中」→涓、「文」→枃、「你」→浣、「好」→犲+假名、「测」→娴、「试」→瘯、
 * 「的」→鐨、「在」→鍦、「我」→鎴、「也」→涔 等。真实中文含其中单字属正常
 * （如「涓涓细流」），故判定用「不同特征字 ≥2」阈值而非单命中。
 */
const GBK_MISREAD_PRODUCTS: ReadonlySet<string> = new Set([
  '涓', '枃', '浣', '犲', '娴', '嬭', '瘯', '鐨', '鍦', '鎴', '鍚', '涔', '绔', '鎺', 'ㄦ', 'ュ', 'ョ', 'ソ',
]);

/**
 * 乱码启发式检测（§8.2 编码：检出 CP936 双字节误读特征，供壳层提示）。
 * 判据（满足任一即真）：
 *   1. 含 U+FFFD 替换符（字节层已损伤）；
 *   2. 含「锟斤拷」（U+FFFD 的 EF BF BD 三字节再被 CP936 误读的经典产物）；
 *   3. ≥2 个不同误读产字，或 1 个产字 + 半角假名混入（GBK 尾字节伪迹特征）；
 *   4. 半角假名语境混入成串拉丁扩展字母（CP1252 路误读特征，如「ä¸­æ」）。
 * 已知局限（宁漏报不误报）：恰好含单个产字的正常中文（涓涓细流）不标记；
 * 纯 ASCII、正常多语种（含全角假名的日文原文）不标记。
 */
export function detectMojibake(text: string): boolean {
  if (text === '') return false;
  if (text.includes('\uFFFD')) return true;
  if (text.includes('锟斤拷')) return true;
  const distinct = new Set<string>();
  let halfKana = 0;
  let latinPairs = 0;
  let prevLatin = false;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x4e00 && c <= 0x9fff) {
      if (GBK_MISREAD_PRODUCTS.has(ch)) distinct.add(ch);
      prevLatin = false;
    } else if (c >= 0xff61 && c <= 0xff9f) {
      halfKana++; // 半角假名（全角假名属正常日文，不作判据——「テスト出力」不误报）
      prevLatin = false;
    } else if (c >= 0x00c0 && c <= 0x024f) {
      if (prevLatin) latinPairs++;
      prevLatin = true;
    } else {
      prevLatin = false;
    }
  }
  if (distinct.size >= 2) return true;
  if (distinct.size >= 1 && halfKana >= 1) return true;
  if (latinPairs >= 2 && halfKana >= 1) return true;
  return false;
}

// ---------- 尾部裁剪 ----------

/** tailLines 裁剪结果：output = 尾部行文本（\n 连接），truncated = 发生了裁剪。 */
export interface TailCrop {
  output: string;
  truncated: boolean;
}

/**
 * 尾部 N 行裁剪（§8.2 输出捕获：工具返回只带尾部 N 行，truncated 为截断标记，
 * 全量在 logPath）。maxLines 非正 → 空 output + truncated（非空文本时）；
 * 空文本恒 { '', false }。按 \n 切行、容忍结尾多余换行。
 */
export function tailLines(text: string, maxLines: number): TailCrop {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (body === '') return { output: '', truncated: false };
  const n = typeof maxLines === 'number' && Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : 0;
  if (n <= 0) return { output: '', truncated: true };
  const lines = body.split('\n');
  if (lines.length <= n) return { output: body, truncated: false };
  return { output: lines.slice(lines.length - n).join('\n'), truncated: true };
}
