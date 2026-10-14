/**
 * text.test.mjs — 控制台输出解码/裁剪纯工具单测（§8.2 输出捕获与编码条款锁定）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §8.2 / src/console/text.ts 头注）：
 *   1  UTF-8 流式解码：跨 chunk 半个码点缓冲（2/3/4 字节序列切开不产替换符）  §8.2 编码
 *   2  残缺字节 end 冲洗按规范产 U+FFFD；ASCII 直通                            §8.2 编码
 *   3  行切分：\r\n 容忍、半行缓冲、flush 语义                                  哨兵行协议地基
 *   4  tailLines 尾部裁剪：截断标记/边界（n=0、恰好、空文本、尾换行）           §8.2 输出捕获
 *   5  乱码启发式：CP936 双字节误读特征命中；正常中文/ASCII/拉丁文不误报        §8.2 编码
 *
 * 运行：npm run build 后 `node --test "tests/p4/＊.test.mjs"`（星号全角防注释闭合，
 * 实跑半角）。纯内存零 IO，完全确定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUtf8Decoder, createLineSplitter, tailLines, detectMojibake } from '../../dist/console/text.js';

test('§8.2 UTF-8 跨 chunk 解码：2/3/4 字节序列被切开也零替换符', () => {
  const dec = createUtf8Decoder();
  // 2 字节（é = C3 A9）从中间切开
  assert.equal(dec.push(Buffer.from([0x43, 0xc3])), 'C');
  assert.equal(dec.push(Buffer.from([0xa9])), '\u00e9');
  // 3 字节（中 = E4 B8 AD）切开 + 常规文本混流
  const zh = Buffer.from('中文', 'utf8'); // E4 B8 AD E6 96 87
  assert.equal(dec.push(zh.subarray(0, 2)), '');
  assert.equal(dec.push(zh.subarray(2, 5)), '中');
  assert.equal(dec.push(zh.subarray(5)), '文');
  // 4 字节 emoji（😀 = F0 9F 98 80）逐字节喂
  assert.equal(dec.push(Buffer.from([0xf0])), '');
  assert.equal(dec.push(Buffer.from([0x9f])), '');
  assert.equal(dec.push(Buffer.from([0x98])), '');
  assert.equal(dec.push(Buffer.from([0x80])), '\u{1F600}');
  assert.equal(dec.end(), '');
});

test('§8.2 解码收尾：残缺码点 end 冲洗按规范产 U+FFFD；ASCII 直通', () => {
  const dec = createUtf8Decoder();
  assert.equal(dec.push(Buffer.from('plain ascii\n', 'utf8')), 'plain ascii\n');
  assert.equal(dec.push(Buffer.from([0xe4, 0xb8])), ''); // 半个「中」
  const tail = dec.end();
  assert.equal(tail, '\uFFFD');
  // 换新流不串状态（工厂无共享态）
  const dec2 = createUtf8Decoder();
  assert.equal(dec2.push(Buffer.from('ok', 'utf8')), 'ok');
  assert.equal(dec2.end(), '');
});

test('行切分：\\r\\n 容忍、半行缓冲、flush 语义（哨兵行协议地基）', () => {
  const ls = createLineSplitter();
  assert.deepEqual(ls.push('a\r\nb\nc'), ['a', 'b']);
  assert.equal(ls.flush(), 'c');
  assert.equal(ls.flush(), null);
  assert.deepEqual(ls.push('\n'), ['']); // 空行也是完整行
  assert.deepEqual(ls.push('x'), []);
  assert.deepEqual(ls.push('y\nz'), ['xy']);
  assert.equal(ls.flush(), 'z');
});

test('§8.2 tailLines 尾部裁剪：截断标记 + 边界（恰好/超出/空文本/n=0/尾换行）', () => {
  const five = 'l1\nl2\nl3\nl4\nl5';
  assert.deepEqual(tailLines(five, 3), { output: 'l3\nl4\nl5', truncated: true });
  assert.deepEqual(tailLines(five, 5), { output: five, truncated: false });
  assert.deepEqual(tailLines(five, 50), { output: five, truncated: false });
  assert.deepEqual(tailLines(five + '\n', 2), { output: 'l4\nl5', truncated: true }); // 尾换行不算行
  assert.deepEqual(tailLines(five, 0), { output: '', truncated: true });
  assert.deepEqual(tailLines(five, -1), { output: '', truncated: true });
  assert.deepEqual(tailLines('', 3), { output: '', truncated: false });
  assert.deepEqual(tailLines('one', 1), { output: 'one', truncated: false });
});

test('§8.2 乱码启发式：CP936 双字节误读特征命中；正常文本不误报', () => {
  // 命中：UTF-8 中文被 CP936 误读的典型产物
  assert.equal(detectMojibake('涓枃娴嬭瘯'), true, '「中文测试」误读形态');
  assert.equal(detectMojibake('浣犲ソ'), true, '「你好」误读形态');
  assert.equal(detectMojibake('鎴戝湪娴嬭瘯鎺ュ彛'), true, '多产字混串');
  assert.equal(detectMojibake('输出中断锟斤拷重复'), true, 'U+FFFD 再误读经典串');
  assert.equal(detectMojibake('部分\ufffd替换符'), true, '解码替换符');
  // 不误报：正常中文（含单产字「涓」）、ASCII、法文重音、日文原文
  assert.equal(detectMojibake('中文输出测试，你好，控制台'), false);
  assert.equal(detectMojibake('涓涓细流'), false, '单产字宁漏报不误报');
  assert.equal(detectMojibake('plain ascii output'), false);
  assert.equal(detectMojibake(''), false);
  assert.equal(detectMojibake('café résumé'), false);
  assert.equal(detectMojibake('テスト出力'), false, '真日文非误报');
});
