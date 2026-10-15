/**
 * pack-core.mjs — M3/M8-live 配置切换包生成核心（m3-m8-pack.mjs 的纯逻辑半边）。
 *
 * 产出三件（写盘由 CLI 层做，本模块只产文本/对象，全部可单测）：
 *   CHANGES.md        改什么 + 为什么 + 回滚步骤（人读）
 *   changes.json      机器可读 diff（逐字段 pointer 级 before/after）
 *   rollback/         backup.json（**脱敏**原文件参考件）+ manifest.json（逆向条目）
 *                     + restore.mjs（字段级还原脚本，对 live 文件做逆向 diff）
 *
 * 🔒 秘密纪律：绝不读取/输出完整 API key —— 遍历 provider 配置时，凡命中
 * key 形态字段名（apiKey/api_key/token/secret/password/authorization…）的值
 * 一律以「<redacted>」出现；rollback 的 backup.json 同样脱敏，因此还原走
 * 「字段级逆向 diff」而非整文件覆盖（整文件覆盖会拿脱敏件炸掉真 key，
 * 且会把用户其余在改的字段一并回滚——两个都是事故）。
 *
 * 改动清单（执行单 §0-2/§0-3 三件同改，docs/e-series-device-checklist.md）：
 *   baseURL              → http://127.0.0.1:8391/<upstreamId>/v1   （§5.1 路径寻址）
 *   retryPolicy.maxRetries → 1                                     （=dshMaxRetries，总尝试 ≤6 唯一取值）
 *   retryPolicy.maxDelayMs → 35000（若已 ≥35000 则不动）            （> 网关最大冷却窗 30s）
 */

export const REDACTED = '<redacted>';
export const DEFAULT_GATEWAY_BASE = 'http://127.0.0.1:8391';
export const DEFAULT_UPSTREAM = 'glm-main';
export const MIN_MAX_DELAY_MS = 35000;

/** key 形态字段名（小写化比对；含连体/下划线变体）。 */
const KEY_FIELD_NAMES = new Set([
  'apikey', 'api_key', 'api-key', 'key', 'token', 'access_token', 'secret',
  'secretkey', 'secret_key', 'password', 'authorization', 'auth',
]);

const BASE_URL_FIELD_NAMES = new Set(['baseurl', 'base_url', 'apiBase', 'apibase']);

export const isKeyFieldName = (name) => KEY_FIELD_NAMES.has(String(name).toLowerCase());
export const isBaseUrlFieldName = (name) => BASE_URL_FIELD_NAMES.has(String(name).toLowerCase());

/** 深遍历：对每个命中字段执行回调 (value, pointer)；不修改原对象。 */
export function walkFields(obj, predicate, cb, prefix = '') {
  if (obj === null || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    const pointer = prefix === '' ? k : `${prefix}.${k}`;
    if (predicate(k, v)) cb(v, pointer);
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) walkFields(v, predicate, cb, pointer);
  }
}

/** 脱敏深拷贝：key 形态字段值 → <redacted>（结构与其余字段原样保留）。 */
export function redactDeep(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redactDeep);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = isKeyFieldName(k) && v !== null && v !== undefined && v !== '' ? REDACTED : redactDeep(v);
  }
  return out;
}

/** 收集原配置里所有 key 形态字段的真实值（仅供「泄漏断言」比对用，不得打印）。 */
export function collectSecretValues(obj) {
  const out = [];
  walkFields(obj, (k, v) => isKeyFieldName(k) && typeof v === 'string' && v !== '', (v) => out.push(v));
  return out;
}

/** 单字段变更条目。 */
// { pointer, field, before, after, hadBefore, note }

/**
 * 计算变更集（纯函数）：
 *   - 全部 baseURL 形态字段 → gatewayBase + '/' + upstream + '/v1'
 *     （已指向网关的跳过）；多于 1 处时逐处记录并在 notes 里提示人工复核；
 *   - retryPolicy.maxRetries → 1（已为 1 跳过）；
 *   - retryPolicy.maxDelayMs → 35000（已是 ≥35000 的数字跳过，记入 unchanged）。
 */
export function computeChanges(original, { gatewayBase = DEFAULT_GATEWAY_BASE, upstream = DEFAULT_UPSTREAM } = {}) {
  const changes = [];
  const unchanged = [];
  const targetUrl = `${gatewayBase.replace(/\/+$/, '')}/${upstream}/v1`;

  walkFields(original, (k) => isBaseUrlFieldName(k), (v, pointer) => {
    if (v === targetUrl) {
      unchanged.push({ pointer, reason: `已是网关地址 ${targetUrl}` });
      return;
    }
    if (typeof v !== 'string' || v === '') {
      unchanged.push({ pointer, reason: `非字符串值（${JSON.stringify(v)}），不自动改` });
      return;
    }
    changes.push({ pointer, field: 'baseURL', before: v, after: targetUrl, hadBefore: true, note: '§5.1 路径寻址：provider 经网关别名接入' });
  });

  const retryPolicy = (original !== null && typeof original === 'object' && !Array.isArray(original))
    ? /** @type {any} */ (original).retryPolicy
    : undefined;
  const rpIsObj = retryPolicy !== null && typeof retryPolicy === 'object' && !Array.isArray(retryPolicy);
  if (!rpIsObj) {
    changes.push({
      pointer: 'retryPolicy', field: 'retryPolicy', before: retryPolicy === undefined ? null : retryPolicy,
      after: { maxRetries: 1, maxDelayMs: MIN_MAX_DELAY_MS }, hadBefore: retryPolicy !== undefined,
      note: 'provider 配置缺 retryPolicy 段 → 新增（normal mode 最小面；initialDelayMs/jitterRatio 等其余字段用 dsh 默认）',
    });
  } else {
    const mr = retryPolicy.maxRetries;
    if (mr === 1) {
      unchanged.push({ pointer: 'retryPolicy.maxRetries', reason: '已是 1' });
    } else {
      changes.push({
        pointer: 'retryPolicy.maxRetries', field: 'maxRetries',
        before: mr === undefined ? null : mr, after: 1, hadBefore: mr !== undefined,
        note: '= dshMaxRetries：维持端到端总尝试 ≤6 的唯一取值（§5.12）',
      });
    }
    const md = retryPolicy.maxDelayMs;
    if (typeof md === 'number' && md >= MIN_MAX_DELAY_MS) {
      unchanged.push({ pointer: 'retryPolicy.maxDelayMs', reason: `已 ≥${MIN_MAX_DELAY_MS}（${md}）` });
    } else {
      changes.push({
        pointer: 'retryPolicy.maxDelayMs', field: 'maxDelayMs',
        before: md === undefined ? null : md, after: MIN_MAX_DELAY_MS, hadBefore: md !== undefined,
        note: `> 网关最大冷却窗 30s（熔断 openMs 默认）：否则 Retry-After 协调半途失效（§5.12 配套条件）`,
      });
    }
  }
  return { changes, unchanged, targetUrl };
}

/** pointer 取值（'a.b.c'；中段缺失 → undefined）。 */
export function getAtPointer(obj, pointer) {
  let cur = obj;
  for (const seg of pointer.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

/** pointer 写值（中段缺失自动建对象）。返回新对象（浅拷贝路径上）。 */
export function setAtPointer(obj, pointer, value) {
  const segs = pointer.split('.');
  const out = Array.isArray(obj) ? [...obj] : { ...obj };
  let cur = out;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    const next = cur[seg];
    cur[seg] = (next !== null && typeof next === 'object') ? (Array.isArray(next) ? [...next] : { ...next }) : {};
    cur = cur[seg];
  }
  cur[segs[segs.length - 1]] = value;
  return out;
}

/** pointer 删值（仅末段；父链存在才删）。 */
export function deleteAtPointer(obj, pointer) {
  const segs = pointer.split('.');
  const out = Array.isArray(obj) ? [...obj] : { ...obj };
  let cur = out;
  for (let i = 0; i < segs.length - 1; i++) {
    const next = cur[segs[i]];
    if (next === null || typeof next !== 'object') return out;
    cur[segs[i]] = Array.isArray(next) ? [...next] : { ...next };
    cur = cur[segs[i]];
  }
  if (cur !== null && typeof cur === 'object') delete cur[segs[segs.length - 1]];
  return out;
}

/** 应用变更集到配置对象（返回新对象；原对象不动）。 */
export function applyChanges(original, changes) {
  let cur = original;
  for (const ch of changes) {
    cur = setAtPointer(cur, ch.pointer, ch.after);
    // retryPolicy 整段新增形态：maxRetries/maxDelayMs 两字段若挂在同一新增段里
    // 已由 setAtPointer 逐条建链，无需特判。
  }
  return cur;
}

/** CHANGES.md 渲染。 */
export function renderChangesMd({ sourcePath, targetUrl, changes, unchanged, upstream, gatewayBase }) {
  const lines = [];
  const ts = new Date().toISOString();
  lines.push(`# M3/M8-live 配置切换包（scripts/e-gates/m3-m8-pack.mjs 生成于 ${ts}）`);
  lines.push('');
  lines.push(`- 目标 provider 配置：\`${sourcePath}\``);
  lines.push(`- 网关地址：\`${gatewayBase}\`（upstreamId：\`${upstream}\`）`);
  lines.push('- 配套执行单：docs/e-series-device-checklist.md §0-2/§0-3（三件必须同改）');
  lines.push('');
  lines.push('## 改什么');
  lines.push('');
  if (changes.length === 0) {
    lines.push('（无需改动——各项已满足）');
  }
  for (const ch of changes) {
    lines.push(`### \`${ch.pointer}\``);
    lines.push('');
    lines.push('```json');
    lines.push(JSON.stringify(ch.hadBefore ? ch.before : '(字段缺席)', null, 2));
    lines.push('↓');
    lines.push(JSON.stringify(ch.after, null, 2));
    lines.push('```');
    lines.push('');
    lines.push(ch.note);
    lines.push('');
  }
  if (unchanged.length > 0) {
    lines.push('## 已满足（不动）');
    lines.push('');
    for (const u of unchanged) lines.push(`- \`${u.pointer}\`：${u.reason}`);
    lines.push('');
  }
  lines.push('## 生效方式');
  lines.push('');
  lines.push('1. 本包只生成，不直接改 live 配置——按上面 diff 手工改（或对照 changes.json 用脚本改）。');
  lines.push('2. dsh 配置改动后需重启客户端生效。');
  lines.push('3. 重启时逐条看 stderr 有无 `skipping profile bundle`（有 = 兼容闸门拦截，先处理）。');
  lines.push('');
  lines.push('## 回滚步骤');
  lines.push('');
  lines.push('1. 关闭 dsh desktop。');
  lines.push(`2. 跑 \`node rollback/restore.mjs\`（在本目录）——按 rollback/manifest.json 对 live 文件做**字段级**还原`);
  lines.push('   （只回滚本包动过的字段，不整文件覆盖；冲突时逐条报错并要求 --force）。');
  lines.push('3. rollback/backup.json 是原文件的**脱敏**参考件（key 字段 = <redacted>），仅作人工比对，');
  lines.push('   **不可**直接拷回覆盖——会把 <redacted> 写进真配置。');
  lines.push('4. 重启 dsh，确认 provider 直连恢复正常（/agentos/status 应显示网关 client/降级态而非接管态）。');
  return lines.join('\n');
}

/** rollback/restore.mjs 的脚本正文（静态模板；manifest.json 与其同目录）。 */
export function renderRestoreScript() {
  return `#!/usr/bin/env node
/**
 * restore.mjs — M3/M8 切换包回滚脚本（由 m3-m8-pack.mjs 生成）。
 *
 * 按 manifest.json 对 live provider 配置做**字段级**逆向还原：
 *   hadBefore=true  → 把字段写回 before 值
 *   hadBefore=false → 把字段删除（恢复「字段缺席」原貌）
 * 冲突检测：当前值 ≠ manifest.after 时拒绝该条（说明 live 已被别的手改过），
 * 逐条汇报；全部条目处理完再退出（退出码：全成功 0，任一失败 1）。
 * --force 跳过冲突检测（把 before 硬写回去）。
 *
 * 零依赖、UTF-8 无 BOM 写回。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const force = process.argv.includes('--force');
const liveOverrideIdx = process.argv.indexOf('--live');
const liveOverride = liveOverrideIdx !== -1 ? process.argv[liveOverrideIdx + 1] : undefined;

const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'));

let failures = 0;
for (const entry of manifest.entries) {
  const livePath = liveOverride ?? entry.livePath;
  let doc;
  try {
    doc = JSON.parse(readFileSync(livePath, 'utf8'));
  } catch (e) {
    console.error('FAIL 读 live 文件 ' + livePath + '：' + e.message);
    failures++;
    continue;
  }
  const current = getAt(doc, entry.pointer);
  if (!force && JSON.stringify(current) !== JSON.stringify(entry.after)) {
    console.error('FAIL ' + entry.pointer + '：当前值 ' + JSON.stringify(current) + ' ≠ 包内 after ' + JSON.stringify(entry.after) + '（live 已被手改；确认后加 --force）');
    failures++;
    continue;
  }
  doc = entry.hadBefore ? setAt(doc, entry.pointer, entry.before) : delAt(doc, entry.pointer);
  writeFileSync(livePath, JSON.stringify(doc, null, 2) + '\\n', 'utf8');
  console.log('OK ' + entry.pointer + ' @ ' + livePath);
}
process.exit(failures === 0 ? 0 : 1);

function getAt(obj, pointer) {
  let cur = obj;
  for (const seg of pointer.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}
function setAt(obj, pointer, value) {
  const segs = pointer.split('.');
  const out = Array.isArray(obj) ? [...obj] : { ...obj };
  let cur = out;
  for (let i = 0; i < segs.length - 1; i++) {
    const next = cur[segs[i]];
    cur[segs[i]] = (next !== null && typeof next === 'object') ? (Array.isArray(next) ? [...next] : { ...next }) : {};
    cur = cur[segs[i]];
  }
  cur[segs[segs.length - 1]] = value;
  return out;
}
function delAt(obj, pointer) {
  const segs = pointer.split('.');
  const out = Array.isArray(obj) ? [...obj] : { ...obj };
  let cur = out;
  for (let i = 0; i < segs.length - 1; i++) {
    const next = cur[segs[i]];
    if (next === null || typeof next !== 'object') return out;
    cur = cur[segs[i]];
  }
  if (cur !== null && typeof cur === 'object') delete cur[segs[segs.length - 1]];
  return out;
}
`;
}

/**
 * 组包（纯）：original = provider 配置对象；livePath = 其来源路径。
 * 返回各产出物文本/对象；任何输出物都不含原 key 值（buildPack 内自检，
 * 泄漏即抛——宁可不出包也不出带 key 的包）。
 */
export function buildPack({ original, livePath, upstream = DEFAULT_UPSTREAM, gatewayBase = DEFAULT_GATEWAY_BASE, now = new Date().toISOString() }) {
  const { changes, unchanged, targetUrl } = computeChanges(original, { gatewayBase, upstream });
  const backup = redactDeep(original);
  const manifest = {
    generatedAt: now,
    sourcePath: livePath,
    upstream,
    gatewayBase,
    targetUrl,
    entries: changes.map((ch) => ({ pointer: ch.pointer, before: ch.before, after: ch.after, hadBefore: ch.hadBefore, livePath })),
  };
  const changesJson = { generatedAt: now, sourcePath: livePath, upstream, gatewayBase, targetUrl, changes, unchanged };
  const changesMd = renderChangesMd({ sourcePath: livePath, targetUrl, changes, unchanged, upstream, gatewayBase });
  const restoreScript = renderRestoreScript();

  // ---- 泄漏自检：任何 key 形态字段的真实值不得出现在任何产出物 ----
  const serialized = JSON.stringify({ changesJson, changesMd, backup, manifest }) + restoreScript;
  for (const secret of collectSecretValues(original)) {
    if (secret.length >= 4 && serialized.includes(secret)) {
      throw new Error('secret leak detected in pack outputs — aborting (绝不输出完整 API key)');
    }
  }
  return { changesJson, changesMd, backup, manifest, restoreScript };
}

/**
 * 扫描 provider 配置候选路径：walk scanRoot（限深、跳过噪音目录），
 * 命中「.json 文件内容含 baseURL 形态字段名」即候选。只返回路径，不读出内容。
 */
export async function scanProviderCandidates(scanRoot, { maxDepth = 6, maxFileBytes = 512 * 1024, fsImpl } = {}) {
  const fs = fsImpl ?? await import('node:fs/promises');
  const path = await import('node:path');
  const SKIP_DIRS = new Set([
    'node_modules', '.git', 'storages', 'sessions', 'logs', 'attachments',
    'agent-mem', 'm-results', 'reports', 'backups', 'dist', '.本地编码工具', 'cache',
  ]);
  const hits = [];
  let walk;
  walk = async (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) await walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      let content;
      try {
        const stat = await fs.stat(full);
        if (stat.size > maxFileBytes) continue;
        content = await fs.readFile(full, 'utf8');
      } catch {
        continue;
      }
      if (/"?(baseURL|baseUrl|base_url)"?\s*:/.test(content)) hits.push(full);
    }
  };
  await walk(scanRoot, 0);
  return hits;
}
