/**
 * worksheet.mjs — E11 记录表（reports/e11-worksheet.md）渲染与追加。
 *
 * 形态：markdown 表格，每格一行四元组记录（执行单 §1 口径）：
 *   时间戳 ｜ 格号 ｜ 网关码（HTTP + X-AgentOS-Error）｜ 观察到的行为 ｜ mock 尝试数 ｜ 判定
 * 「判定」列恒为「⬜ 待判定」——装配器只采集机器侧证据，判定按执行单纪律留给
 * 人工（mock 自报为裁判，§23）。
 *
 * 纯渲染函数与 FS 追加分离：renderHeadless/renderRow 可单测；
 * appendWorksheet 负责「不存在则建头、存在则续行」的幂等追加。
 */

export const WORKSHEET_TITLE = 'E11 八格装配记录（scripts/e-gates/e11-cell.mjs 自动生成）';
export const PENDING_VERDICT = '⬜ 待判定';

/** 表头行（含列名与分隔行）。 */
export function worksheetHeaderRows() {
  return [
    `| 时间 | 格号 | 网关码 | 观察到的行为 | mock 尝试数 | 判定 |`,
    `|---|---|---|---|---|---|`,
  ];
}

/** 单条记录行。字段内竖线转义，换行压成「；」——保证 markdown 单行表格。 */
export function renderRow({ timestamp, cellId, gatewayCode, observed, mockAttempts }) {
  const cell = `cell-${cellId}`;
  const code = gatewayCode || '(无响应)';
  const obs = oneLine(observed || ''); // oneLine 已含转义，不再二次 esc（避免 \| 变 \\|）
  const attempts = mockAttempts === undefined || mockAttempts === null ? 'n/a' : String(mockAttempts);
  return `| ${oneLine(timestamp)} | ${cell} | ${esc(code)} | ${obs} | ${attempts} | ${PENDING_VERDICT} |`;
}

/** 现有内容 + 新记录 → 新内容（不存在则先落标题与表头）。纯函数，供单测。 */
export function renderAppend(existing, record) {
  const row = renderRow(record);
  if (existing === undefined || existing === null || existing.trim() === '') {
    const head = [`# ${WORKSHEET_TITLE}`, '', ...worksheetHeaderRows()];
    return `${head.join('\n')}\n${row}\n`;
  }
  const base = existing.endsWith('\n') ? existing : `${existing}\n`;
  return `${base}${row}\n`;
}

/** 落盘追加（幂等建头）。零依赖 node:fs。 */
export async function appendWorksheet(filePath, record, fsImpl = undefined) {
  const fs = fsImpl ?? await import('node:fs/promises');
  let existing = null;
  try {
    existing = await fs.readFile(filePath, 'utf8');
  } catch { /* 首次创建 */ }
  const next = renderAppend(existing, record);
  const dir = filePath.replace(/[\\/][^\\/]+$/, '');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(filePath, next, 'utf8');
  return { created: existing === null, row: renderRow(record) };
}

/* ---------------- 内部 ---------------- */

function esc(s) {
  return String(s).replaceAll('|', '\\|');
}

function oneLine(s) {
  return esc(String(s)).replaceAll('\r', ' ').replaceAll('\n', '；').trim();
}
