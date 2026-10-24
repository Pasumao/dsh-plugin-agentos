/**
 * cells.mjs — E11 八格矩阵（单一事实来源，docs/e-series-device-checklist.md §1 表格的机读形态）
 *
 * 每格描述符：
 *   id               格号（1..8，与执行单表格行号一一对应）
 *   key              机器名（worksheet/日志用）
 *   injection        执行单「注入手法」列原文
 *   mockArgs         mock-upstream.mjs 的 CLI 注入参数（--key value 数组形态）
 *   gatewayOverrides 网关临时配置的深合并覆盖（叠在 baseGatewayConfig() 之上）
 *   expected         执行单「网关错误 / 预期 dsh 行为 / 特别断言」三列
 *   manualSteps      dsh 侧人工观察步骤（跑完自动装配后照着看）
 *   traffic          装配器自动驱动计划（kind 供 e11-cell.mjs 分派）
 *
 * 纯数据 + 纯函数，零依赖零 IO —— tests/e-gates/kit.test.mjs 逐格断言本表
 * 与执行单表格一致（矩阵漂移 = 测试红）。
 */

/** 独立网关基础临时配置（每格叠加 gatewayOverrides 后落盘为 --config JSON）。
 *
 * 说明：
 *  - upstream 用「内联 apiKey」形态（normalizeConfig 支持，优先于 env）——cell
 *    装配不依赖任何环境变量（§14.2：env 缺失该 upstream 会被拒绝启用）。
 *  - 端口缺省 8397：**刻意避开插件网关的 8391**——§5.9 单例探活按端口识别，
 *    desktop 已起时 8391 被插件壳占用，standalone 再抢 8391 会降级 client 模式
 *    （网关不监听，八格全瞎）。跑格时 desktop 若未起也无妨，8397 独立无冲突。
 *  - adminToken 固定值：cell 5 的 admin/drain 需要回环 + Bearer，装配器据此拼头。
 */
export function baseGatewayConfig({ port = 8397, logDir } = {}) {
  return {
    port,
    ...(logDir !== undefined ? { logDir } : {}),
    adminToken: 'e11-cell-admin-token',
    upstreams: {
      'glm-main': {
        baseUrl: 'http://127.0.0.1:9001',
        apiKey: 'sk-e11-mock-not-a-real-key',
        defaultPriority: 'normal',
        class: 'big',
      },
    },
    gateway: {
      mode: 'enforce',
      concurrency: 4,
      admissionTimeoutMs: 10000,
      deadlineMs: 60000,
      drainMs: 5000,
    },
    retry: { gate1MaxAttempts: 3, maxTotalAttempts: 6, absorb429Max: 3 },
    circuit: { windowMs: 60000, failRatio: 0.5, openMs: 30000 },
  };
}

/** 深合并（仅普通对象递归；数组与标量整体替换）——覆盖语义与宿主壳的浅合并
 * 不同，这里刻意深合并：格覆盖只写差异路径，读起来逐格对照执行单更直观。 */
export function mergeOverrides(base, overrides) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(overrides)) {
    const b = out[k];
    out[k] = isPlainObj(b) && isPlainObj(v) ? mergeOverrides(b, v) : v;
  }
  return out;
}

const isPlainObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 八格矩阵（对照 docs/e-series-device-checklist.md §1 表格逐格转录；
 * 「预期」三列 = 执行单原文，装配器只负责把注入手法落成参数与流量，
 * 判定永远留给人工 + mock 自报）。
 */
export const E11_CELLS = [
  {
    id: 1,
    key: 'queue-timeout-echo',
    injection: 'mock --hang-rate 1.0 + 网关 admissionTimeoutMs=5000',
    mockArgs: ['--hang-rate', '1.0'],
    gatewayOverrides: { gateway: { admissionTimeoutMs: 5000 } },
    expected: {
      http: 503,
      code: 'QUEUE_TIMEOUT',
      dshBehavior: '自动重发（retryableCodes 含 TIMEOUT）',
      specialAssert: '指纹回声提级在审计可见（echo）',
    },
    manualSteps: [
      '在 dsh 里对同一会话连发同一问题两次（60s 内），观察第一次 503 后 dsh 是否自动重发（不弹错、会话不终结）',
      '查审计 scheduler.ndjson：两次同指纹 QUEUE_TIMEOUT 行在场，第二次请求按提级后优先级排队（echo 提级）',
    ],
    traffic: { kind: 'echo-resend', sends: 2, note: '两次发送带同一 X-AgentOS-Identity（同指纹，60s 回声窗内）' },
  },
  {
    id: 2,
    key: 'admission-timeout-deep-queue',
    injection: '排队深度超 admission 预算（8 并发全 hang，并发 2）',
    mockArgs: ['--hang-rate', '1.0'],
    gatewayOverrides: { gateway: { concurrency: 2, admissionTimeoutMs: 5000, deadlineMs: 60000 } },
    expected: {
      http: 503,
      // 判据修正（2026-10-21，v0.10.0 审计复核）：normalizeConfig 强制
      // deadlineMs ≥ admissionTimeoutMs（gateway.ts §5.2 机检），网关侧 admission
      // race（admissionTimeoutMs）恒早于调度核 T1 硬顶（deadlineMs）——客户端
      // 可见结局恒为 QUEUE_TIMEOUT（gateway.ts onAdmissionTimeout 帧，
      // retryAfterMs=1000 ⇒ Retry-After 在场）。ADMISSION_TIMEOUT 帧当前仅
      // 16MB 请求体路径例外可达；「race 超时交还调度核裁决」属高-2 专项批，
      // 落地后本格预期应恢复 ADMISSION_TIMEOUT。
      code: 'QUEUE_TIMEOUT',
      dshBehavior: '自动重发（同格 1）',
      specialAssert: 'Retry-After 头在场（网关 admission race 帧 retryAfterMs=1000）',
    },
    manualSteps: [
      '在 dsh 侧短窗内并发多条消息制造深队列（2 占槽挂死 + 6 排队），观察 dsh 对 503 的重发节奏（不是立即放弃）',
      '确认响应头 retry-after 在场（装配器已自动记录该头，此处核对 dsh 是否按头等待）',
    ],
    traffic: { kind: 'fanout-hang', fanout: 8, note: '8 并发全 hang：2 占槽挂死 + 6 排队，admissionTimeoutMs=5000 在网关侧 race 先杀 → 503 QUEUE_TIMEOUT（T1 deadlineMs 保持默认 60s 不参与客户端结局）' },
  },
  {
    id: 3,
    key: 'backpressure-queue-full',
    injection: '先打满 queueMax（64）再发 1 条',
    mockArgs: ['--hang-rate', '1.0'],
    gatewayOverrides: { gateway: { concurrency: 1, admissionTimeoutMs: 30000, deadlineMs: 60000 } },
    expected: {
      http: 429,
      code: 'BACKPRESSURE',
      dshBehavior: '不被无脑重试；结构化错误到模型（模型促分批）',
      specialAssert: 'mock 收到该请求次数 = 注入次数（无放大）',
    },
    manualSteps: [
      '确认 dsh 收到 429 后**不**走盲目重试（BACKPRESSURE 的 Retry-After ≥15s > maxDelayMs ⇒ dsh 应放弃并把结构化错误交给模型）',
      '对 mock /__stats 的 received 计数：探针请求恰 1 次（装配器自动记录），放大 = 映射有缺陷',
    ],
    traffic: { kind: 'fill-queue-probe', fillFanout: 65, queueWaitTarget: 64, note: '1 占槽挂死 + 64 排满队列，第 66 条为探针' },
  },
  {
    id: 4,
    key: 'circuit-open',
    injection: 'mock --fail-rate 0.8 触发熔断 open',
    mockArgs: ['--fail-rate', '0.8'],
    // minSamplesToOpen 默认 5：收紧窗口让 10 连发必触发；openMs 收短便于人工复跑
    gatewayOverrides: { circuit: { windowMs: 10000, failRatio: 0.5, openMs: 15000 }, retry: { gate1MaxAttempts: 1, maxTotalAttempts: 6, absorb429Max: 3 } },
    expected: {
      http: 503,
      // 判据修正（2026-10-21 真机 E11 首跑）：§5.7 方向差异定版——open 期间
      // 「排队不转发，fail-open 于用户」（circuit.ts 头注 / E3-d 验收原文
      // 「open 期间排队不转发而非 503 砸脸」）。§5.12 的 CIRCUIT_OPEN 契约行
      // 在准入路径不可达（全树无 throw 点；open 态排队者由 admission race
      // 收成 QUEUE_TIMEOUT）——与 ADMISSION_TIMEOUT 同族的死契约行，
      // 契约行回收/取舍归高-2 关联批仲裁。
      code: 'QUEUE_TIMEOUT',
      dshBehavior: '自动重发（QUEUE_TIMEOUT 同族；open 窗内请求不被 503 砸脸，排队等半开探针）',
      specialAssert: 'open 窗内 mock 收到请求 ≈0（排队不转发，§5.7 定版/E3-d）',
    },
    manualSteps: [
      '熔断 open 后排队请求不吃 CIRCUIT_OPEN 即时 503（§5.7 定版：排队不转发）；open 态排队者在 admission 预算耗尽收 503 QUEUE_TIMEOUT，核对 dsh 对其自动重发',
      '对 mock /__stats：open 窗内 received 计数不增长（装配器已采 open 窗前后两个快照——排队不转发的实证）',
    ],
    traffic: { kind: 'trip-circuit', maxBurst: 12, openWindowProbes: 2, note: 'gate1MaxAttempts=1 让每请求快速失败入窗，连发至熔断 open' },
  },
  {
    id: 5,
    key: 'drain-refuse',
    injection: '网关 admin/drain 后立刻发请求',
    mockArgs: ['--latency-ms', '8000'],
    gatewayOverrides: { gateway: { drainMs: 20000 } },
    expected: {
      http: 503,
      code: 'DRAIN',
      dshBehavior: '退避自然对齐重启窗',
      specialAssert: 'Retry-After ≥ 剩余排水秒数',
    },
    manualSteps: [
      'dsh 在网关排水窗内发的请求应收到 503 DRAIN 并按头退避（对齐重启窗），而不是立刻报致命错误',
      '留意 dsh 是否在 Retry-After 到期后自然恢复（网关重启完成后下一发成功）',
    ],
    traffic: { kind: 'drain-probe', note: '先发一条慢请求占住在途（排水不提前收摊）→ POST /drain → 立即探针' },
  },
  {
    id: 6,
    key: 'absorb429-exhausted',
    injection: 'mock capacity 429 + absorb429Max 用尽',
    mockArgs: ['--capacity', '1'],
    gatewayOverrides: { retry: { gate1MaxAttempts: 3, maxTotalAttempts: 6, absorb429Max: 1 } },
    expected: {
      http: 429,
      code: null, // 上游 429 透传形态：无 X-AgentOS-Error 码头，仅 429 + Retry-After
      dshBehavior: '按头等待重试',
      specialAssert: '吸收次数 ≤2（审计 429_ABSORB）',
    },
    manualSteps: [
      'dsh 收到带 Retry-After 的 429 后应按头等待再重试（头为亚秒 0.2 ⇒ 应远小于 maxDelayMs，直接等）',
      '查审计 429_ABSORB 行：attempt ≤ absorb429Max(=1)，多余 429 必须透传而非继续吸收',
    ],
    traffic: { kind: 'fanout', fanout: 3, note: 'mock 容量 1，3 并发必产 429；吸收 1 次后透传' },
  },
  {
    id: 7,
    key: 'gate1-exhausted',
    injection: 'mock --fail-rate 1.0（持续 5xx）',
    mockArgs: ['--fail-rate', '1.0'],
    gatewayOverrides: { retry: { gate1MaxAttempts: 3, maxTotalAttempts: 6, absorb429Max: 3 } },
    expected: {
      http: 500,
      code: null, // 定版（2026-10-15）：末个上游 5xx 原样透传，无 X-AgentOS-Error 码头
      dshBehavior: 'dsh 按 5xx 自身 retryableCodes 重发或放弃，不终结会话',
      specialAssert: '总尝试 ≤6（mock 自报：Gate1 3 次 × dsh ≤2 次）',
    },
    // ✅ 2026-10-15 架构师定版（DESIGN §5.12「Gate1 耗尽的返回形态」定版注）：
    // 持续 5xx 打满 Gate1 = 「返回形态」——末个上游 5xx 原样透传（无 X-AgentOS-Error
    // 码头，审计 outcome=ok status=500），保留上游错误体供模型侧诊断；§5.12 冻结表
    // 本就无 Gate1 耗尽行，旧「502 GATE1_EXHAUSTED」预期是实现内部表衍生的幻影。
    // 502 GATE1_EXHAUSTED 帧只在抛出形态（传输层耗尽，无上游响应可透传）在场。
    // ≤6 判据看 mock 自报尝试数（§23 纪律 2），与响应形态无关。
    note: '定版 2026-10-15：持续 5xx 耗尽=末个上游 5xx 原样透传（返回形态）；502 GATE1_EXHAUSTED 仅传输层耗尽（抛出形态）在场',
    manualSteps: [
      'dsh 收到上游原始 5xx 后按其 retryableCodes 重发或放弃——会话必须存活（不终结）',
      '对 mock /__stats：单条逻辑请求 received = 3（Gate1 三连）；dsh 侧 ≤2 派发 = 总尝试 ≤6',
    ],
    traffic: { kind: 'single', note: '单请求打满 Gate1 三连失败 → 末个上游 5xx 透传' },
  },
  {
    id: 8,
    key: 'queue-timeout-loop-cap',
    injection: '持续 QUEUE_TIMEOUT 循环（全 hang + 客户端自动重发脚本）',
    mockArgs: ['--hang-rate', '1.0'],
    gatewayOverrides: { gateway: { concurrency: 1, admissionTimeoutMs: 2000, deadlineMs: 60000 } },
    expected: {
      http: 503,
      code: 'QUEUE_TIMEOUT',
      dshBehavior: 'dsh 重发链有限',
      specialAssert: '总尝试 ≤6（R2 口径：QUEUE_TIMEOUT 重发计入同一上限）',
    },
    manualSteps: [
      '在 dsh 里制造持续排队超时（长会话深队列），确认重发链条在 ≤6 次总尝试内收敛（不死循环）',
      '装配器以 R2 口径自演重发链（上限 6）作对照：真机 dsh 的重发次数应与之一致',
    ],
    traffic: { kind: 'resend-cap', maxTotalAttempts: 6, note: '同一指纹连发，503 QUEUE_TIMEOUT 即重发，硬顶 6 次（R2：重发计入同一上限）' },
  },
];

/** 按格号取格描述符；未知格号返回 undefined。 */
export function cellById(id) {
  return E11_CELLS.find((c) => c.id === Number(id));
}

/** 叠加该格覆盖后的完整临时网关配置。 */
export function gatewayConfigFor(cell, baseArgs = {}) {
  return mergeOverrides(baseGatewayConfig(baseArgs), cell.gatewayOverrides);
}

/** 摘要一行（--list / worksheet 用）：格号、注入、预期码、mock 参数串。 */
export function cellSummaryLine(cell) {
  const mock = cell.mockArgs.length > 0 ? `mock ${cell.mockArgs.join(' ')}` : 'mock 默认参数';
  const code = cell.expected.code ?? '上游透传（无码头）';
  return `cell ${cell.id} [${cell.key}] ${cell.injection} → ${cell.expected.http} ${code} ｜ ${mock}`;
}
