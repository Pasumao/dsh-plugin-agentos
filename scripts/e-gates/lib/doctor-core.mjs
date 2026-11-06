/**
 * doctor-core.mjs — E14 共挂自动格判定核心（e14-doctor.mjs 的纯逻辑半边）。
 *
 * 三项判定（对照 docs/e-series-device-checklist.md §4 的可机判子集）：
 *   D1 /agentos/status 可达且 ok=true；doctor 视图工具重名检测为空（E14 判据）
 *   D2 /agentos/tasks 路由 Bearer 探活：无 token → 401；有 token → 200
 *      （网关未配置 adminToken 时鉴权不启用 ⇒ 该项降级 SKIP 并注明）
 *   D3 /scheduler/stats 可读且 upstreams.glm-main 在场
 *
 * 设计书口径：dsh 工具注册表是平铺名字、同层重名直接失败（§12.2），doctor
 * 重名检测必做。插件自持工具面 = mem＿＊九件 + console＿＊两件（前缀隔离靠纪律）；
 * v0.11 中批⑪起 /agentos/status 恒回显 doctor.toolNames（注册清单），重名检测
 * 消费该视图做真核对（含插件名与外部名相撞检测）；视图缺席 = 矩阵漂移判 FAIL
 * （v0.7.0–v0.10.x 的「退化常真断言」已去除）。
 *
 * fetch 全程注入 seam：runDoctor({ fetchImpl }) 零网络可单测。
 */

/** 插件自持工具面（src/tools/mem-tools.ts + console-tools.ts 的注册名单）。 */
export const AGENTOS_KNOWN_TOOLS = Object.freeze([
  'mem_alloc', 'mem_read', 'mem_write', 'mem_free', 'mem_persist',
  'mem_share', 'release_share', 'mem_gc', 'mem_stat',
  'console_run', 'console_status',
]);

export const DEFAULT_BASE = 'http://127.0.0.1:8391';

/**
 * 网关基址缺省（2026-10-21 真机修正）：D1/D2 的 /agentos/* 路由挂在宿主
 * webServer（desktop GUI 端口，doctor 须 --base 指过去），D3 的 /scheduler/stats
 * 在网关端口（插件恒 8391）——两者分开缺省，双基址各自独立传参。
 */
export const DEFAULT_GATEWAY_BASE = 'http://127.0.0.1:8391';

/**
 * 从 status 载荷提取「doctor 视图工具名列表」（约定位置逐个探；缺席 → null）。
 * 兼容三种形态：string[]、{name}[]、{ names: string[] }。
 */
export function extractToolNameView(statusPayload) {
  if (statusPayload === null || typeof statusPayload !== 'object') return null;
  const p = /** @type {Record<string, unknown>} */ (statusPayload);
  const subs = (p.subsystems !== null && typeof p.subsystems === 'object') ? p.subsystems : null;
  const candidates = [
    p.doctor?.toolNames, p.doctor?.tools, p.tools,
    subs?.doctor?.toolNames, subs?.doctor?.tools, subs?.tools?.names,
  ];
  for (const c of candidates) {
    const names = normalizeNameList(c);
    if (names !== null) return names;
  }
  return null;
}

function normalizeNameList(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const item of v) {
    if (typeof item === 'string') out.push(item);
    else if (item !== null && typeof item === 'object' && typeof /** @type {any} */ (item).name === 'string') out.push(/** @type {any} */ (item).name);
    else return null; // 形状不符 → 视作「不是工具名视图」
  }
  return out;
}

/**
 * 工具重名检测：入参 nameLists（依次为视图名单与插件已知名单，null 跳过）。
 * 返回冲突明细数组（空 = 通过）：
 *   { kind: 'duplicate', name }  同一名出现 ≥2 次（视图名单内部——同层重名，
 *                                dsh 工具注册表会直接失败，§12.2）
 *   { kind: 'missing', name }    插件已知名单未出现在视图里（注册漂移：工具
 *                                注册失败 / 名单被裁剪）
 * v0.11 中批⑪口径更替：视图 = status 回显的**插件自身注册清单**（doctor.toolNames），
 * 自回显必然包含已知名单，旧「view∩known = collision（外部撞名）」判据不再成立，
 * 已移除——外部撞名本来也无法从插件自视图中看出，转 desktop 启动日志人工项。
 */
export function collectToolNameConflicts(viewNames, knownNames = AGENTOS_KNOWN_TOOLS) {
  const conflicts = [];
  for (const names of [viewNames, knownNames]) {
    if (names === null) continue;
    const seen = new Set();
    for (const n of names) {
      if (seen.has(n)) conflicts.push({ kind: 'duplicate', name: n });
      seen.add(n);
    }
  }
  if (viewNames !== null && knownNames !== null) {
    const view = new Set(viewNames);
    for (const n of knownNames) {
      // 已知工具没被回显 = 注册漂移（tools service 缺席 / 注册被门控裁剪）
      if (!view.has(n)) conflicts.push({ kind: 'missing', name: n });
    }
  }
  return conflicts;
}

/** 单次 GET JSON；任何网络/解析异常 → { ok:false, error }（不抛，判定层收敛）。 */
export async function fetchJson(fetchImpl, url, headers = {}) {
  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(8000) });
    const status = res.status;
    let body = null;
    try { body = await res.json(); } catch { /* 非 JSON 也算可用响应 */ }
    return { ok: true, status, body };
  } catch (e) {
    return { ok: false, status: 0, body: null, error: String(/** @type {any} */ (e)?.message ?? e) };
  }
}

/**
 * 跑全部 E14 判定。fetchImpl 注入（缺省全局 fetch）；token 可空（= 鉴权未配置形态）。
 * 返回 { rows, pass }：rows = [{ id, title, status: 'PASS'|'FAIL'|'SKIP', detail }]。
 */
export async function runDoctor({ fetchImpl = globalThis.fetch, base = DEFAULT_BASE, gatewayBase = DEFAULT_GATEWAY_BASE, token = '', upstreamAlias = 'glm-main' } = {}) {
  const authHeaders = token !== '' ? { authorization: `Bearer ${token}` } : {};
  const rows = [];

  // ---- D1 /agentos/status ----
  const st = await fetchJson(fetchImpl, `${base}/agentos/status`, authHeaders);
  const statusPayload = st.ok && st.status === 200 ? st.body : null;
  const statusOk = statusPayload !== null
    && typeof statusPayload === 'object'
    && /** @type {any} */ (statusPayload).ok === true;
  if (!st.ok) {
    rows.push(row('D1', '/agentos/status 可达', 'FAIL', `不可达：${st.error}（desktop 未起或网关降级？先跑 preflight）`));
  } else if (!statusOk) {
    rows.push(row('D1', '/agentos/status 可达', 'FAIL', `HTTP ${st.status}，ok!==true（网关降级或插件未挂载）`));
  } else {
    rows.push(row('D1', '/agentos/status 可达', 'PASS', `ok=true，version=${/** @type {any} */ (statusPayload)?.version ?? '?'}`));
  }

  // ---- D1b doctor 视图工具重名检测 ----
  const viewNames = extractToolNameView(statusPayload);
  const conflicts = collectToolNameConflicts(viewNames);
  if (!statusOk) {
    rows.push(row('D1b', 'doctor 视图工具重名检测为空', 'SKIP', 'status 不可达，无从检测'));
  } else if (viewNames === null) {
    // v0.11 中批⑪去退化：/agentos/status 自此恒回显 doctor.toolNames（注册清单）。
    // 视图缺席 = 矩阵漂移（旧版本挂载副本 / status 视图被改）→ FAIL，不再常真放行。
    rows.push(row('D1b', 'doctor 视图工具重名检测为空', 'FAIL',
      `status 未回显工具名视图（v0.11 起应为 doctor.toolNames）→ 判 FAIL（矩阵漂移：旧版本挂载副本或 status 视图被改；请重挂插件后复跑）`));
  } else if (conflicts.length === 0) {
    rows.push(row('D1b', 'doctor 视图工具重名检测为空', 'PASS', `视图 ${viewNames.length} 件，零重名零相撞`));
  } else {
    rows.push(row('D1b', 'doctor 视图工具重名检测为空', 'FAIL',
      `冲突 ${conflicts.length} 处：${conflicts.map((c) => `${c.kind}:${c.name}`).join(', ')}`));
  }

  // ---- D2 /agentos/tasks Bearer 探活 ----
  // taskmgr 鉴权态以 status 自报为准（subsystems.taskmgr.auth）。v0.20.1 C-1 起
  // 生成态网关 token 回灌 taskmgr（三路由一律 Bearer），token 经
  // subsystems.taskmgr.token 披露——探活无 --token/env 时优先回读 status。
  const statusToken = statusOk && statusPayload !== null && typeof statusPayload === 'object'
    ? /** @type {any} */ (statusPayload).subsystems?.taskmgr?.token
    : undefined;
  let probeToken = token;
  let tokenSourceNote = '';
  if (probeToken === '' && typeof statusToken === 'string' && statusToken !== '') {
    probeToken = statusToken;
    tokenSourceNote = '（token= status 回读·生成态）';
  }
  const probeAuthHeaders = probeToken !== '' ? { authorization: `Bearer ${probeToken}` } : {};
  const authRaw = statusOk && statusPayload !== null && typeof statusPayload === 'object'
    ? /** @type {any} */ (statusPayload).subsystems?.taskmgr?.auth
    : undefined;
  const taskmgrAuth = authRaw === true || authRaw === false ? authRaw : null; // 缺席 = 未知 → 走原判据
  const tasksPath = `${base}/agentos/tasks`;
  const anon = await fetchJson(fetchImpl, tasksPath, {});
  if (taskmgrAuth === false) {
    rows.push(row('D2', '/agentos/tasks Bearer 探活', 'SKIP', 'taskmgr 鉴权未启用（status 自报 auth:false——v0.20.1 起仅网关 degraded 态可见）；可复跑确认网关态'));
  } else if (probeToken === '') {
    if (!anon.ok) rows.push(row('D2', '/agentos/tasks Bearer 探活', 'SKIP', `不可达：${anon.error}`));
    else if (anon.status === 200) rows.push(row('D2', '/agentos/tasks 路由探活', 'SKIP', '无 token 来源（--token/env/status 均空）且匿名 200——网关 degraded 或旧版本挂载副本'));
    else rows.push(row('D2', '/agentos/tasks Bearer 探活', 'FAIL', `无 token 来源时匿名预期 200（鉴权未启用形态），实际 HTTP ${anon.status}`));
  } else {
    const authed = await fetchJson(fetchImpl, tasksPath, probeAuthHeaders);
    if (anon.status === 401 && authed.ok && authed.status === 200) {
      rows.push(row('D2', '/agentos/tasks Bearer 探活', 'PASS', `无 token 401 / 有 token 200，鉴权闸门生效${tokenSourceNote}`));
    } else {
      const parts = [];
      parts.push(anon.status === 401 ? '匿名 401 ✓' : `匿名预期 401 实际 ${anon.status}${anon.ok ? '' : `（${anon.error}）`}`);
      parts.push(authed.ok && authed.status === 200 ? '带 token 200 ✓' : `带 token 预期 200 实际 ${authed.status}${authed.ok ? '' : `（${authed.error}）`}`);
      rows.push(row('D2', '/agentos/tasks Bearer 探活', 'FAIL', parts.join('；')));
    }
  }

  // ---- D3 /scheduler/stats + upstreams 在场（网关端口基址） ----
  const stats = await fetchJson(fetchImpl, `${gatewayBase}/scheduler/stats`, {});
  const upstreams = stats.ok && stats.body !== null && typeof stats.body === 'object'
    ? /** @type {any} */ (stats.body)?.scheduler?.upstreams ?? /** @type {any} */ (stats.body)?.upstreams
    : undefined;
  if (!stats.ok) {
    rows.push(row('D3', '/scheduler/stats 可读', 'FAIL', `不可达：${stats.error}`));
  } else if (stats.status !== 200 || upstreams === undefined || upstreams === null || typeof upstreams !== 'object') {
    rows.push(row('D3', '/scheduler/stats 可读', 'FAIL', `HTTP ${stats.status}，upstreams 视图缺席`));
  } else if (upstreamAlias in upstreams) {
    rows.push(row('D3', '/scheduler/stats 可读', 'PASS', `upstreams.${upstreamAlias} 在场（busy/sem/queues 视图齐）`));
  } else {
    rows.push(row('D3', '/scheduler/stats 可读', 'FAIL', `upstreams.${upstreamAlias} 缺席，实际 keys=${Object.keys(upstreams).join(',') || '(空)'}`));
  }

  const pass = rows.every((r) => r.status !== 'FAIL');
  return { rows, pass };
}

function row(id, title, status, detail) {
  return { id, title, status, detail };
}

/** 判定表渲染（CLI 输出与单测共用）。 */
export function renderDoctorTable(rows, { pass } = {}) {
  const lines = [];
  lines.push('=== E14 共挂自动格判定（docs/e-series-device-checklist.md §4 机判子集）===');
  for (const r of rows) {
    const mark = r.status === 'PASS' ? '✅' : r.status === 'FAIL' ? '❌' : '⏭';
    lines.push(`${mark} [${r.id}] ${r.title} — ${r.status}`);
    lines.push(`    ${r.detail}`);
  }
  if (pass !== undefined) {
    lines.push('');
    lines.push(pass ? 'E14 自动格：PASS（人工项见执行单 §4 其余五插件冒烟）' : 'E14 自动格：FAIL（见上 ❌ 项）');
  }
  return lines.join('\n');
}
