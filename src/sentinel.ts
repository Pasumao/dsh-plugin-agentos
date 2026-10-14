/**
 * sentinel.ts — C7 持续哨兵（设计书 §11/§29.3：只告警不自愈）。
 *
 * 条款 ↔ 契约对照（DESIGN §29.3-C7 / §11）：
 *   核对面        定时（60s，可注入）核对五项：网关健康、实例数=1、接管清单 vs
 *                 实际 provider 配置、loop lag、RSS/fd
 *   告警通道      告警回调 seam（壳层桥接 stderr + AgentosBus 'sentinel' 频道 +
 *                 dsh-notify 通道——dsh-notify 接线随 P3 接管之日落，内核只出回调）
 *   纪律          **不加自愈**（自动改 baseURL 风险大于收益，§29.3 原文）
 *   语义          防抖（连续 N 次异常才告警）/ 去重（同项活跃告警不重复发）/
 *                 恢复（异常→正常边界发 resolved，恰一次）
 *
 * 本文件为契约+骨架（2026-10-13 勘误横幅：P5/P7 壳件批次丢失，本批重建），
 * Agent C 填实实现与 tests/p5 单测；check 面全注入保证零网络单测。
 * 零依赖纪律：仅 node: 内置类型。
 */

/** 单项核对结果。 */
export interface SentinelCheckResult {
  /** 检查项键（gateway-health / instance-count / takeover-map / loop-lag / rss-fd）。 */
  item: string;
  ok: boolean;
  /** 人读详情（告警文案 / 恢复文案共用）。 */
  detail: string;
}

/** 哨兵核对注入面（五项全可注入；缺省项由壳层组装真实探针）。 */
export interface SentinelChecks {
  /** 网关自健康（fetch 127.0.0.1:port/__agentos/health；null=不可达）。 */
  gatewayHealth(): Promise<{ ok: boolean; detail: string }>;
  /** 实例数核对（探活复用 §5.9；>1 红灯——§31 单例是全局性的前提）。 */
  instanceCount(): Promise<{ ok: boolean; detail: string }>;
  /** 接管清单 vs 实际 provider 配置（P3 接管前恒 ok: true + 'not-taken-over'）。 */
  takeoverMap(): Promise<{ ok: boolean; detail: string }>;
  /** loop lag（SelfHealth P95 直通；超 E8 阈值即异常）。 */
  loopLag(): Promise<{ ok: boolean; detail: string }>;
  /** RSS/fd 预算。 */
  rssFd(): Promise<{ ok: boolean; detail: string }>;
}

/** 哨兵选项（注入时钟/间隔/防抖窗——单测确定性）。 */
export interface SentinelOptions {
  checks: SentinelChecks;
  /** 核对间隔 ms（缺省 60_000 = §29.3「定时（60s）」）。 */
  intervalMs?: number;
  /** 防抖：连续异常 ≥N 次才告警（缺省 2）。 */
  debounceN?: number;
  /** 告警回调（壳层桥接 stderr/总线/dsh-notify）。 */
  alert?: (entry: SentinelAlert) => void;
  now?: () => number;
}

/** 告警/恢复事件（恢复 kind='resolved'，恰一次）。 */
export interface SentinelAlert {
  kind: 'alert' | 'resolved';
  item: string;
  detail: string;
  t: number;
}

/**
 * Sentinel — 定时核对 + 防抖/去重/恢复状态机。
 * start() 幂等；stop() 后 checkOnce 仍可手动驱动（doctor 视图复用 §31.1）。
 */
export class Sentinel {
  /** 骨架期：Agent C 按上述契约填实（防抖/去重/恢复状态机）。 */
  constructor(_options: SentinelOptions) {
    void _options;
  }
  /** 启动定时核对（幂等；已启动返回 false）。 */
  start(): boolean {
    return false;
  }
  /** 停止（幂等；定时器清空，活跃告警保留——恢复语义跨 stop 仍成立）。 */
  stop(): void {}
  /** 手动执行一轮核对（返回五项结果；定时路径内部也走这里）。 */
  async checkOnce(): Promise<SentinelCheckResult[]> {
    return [];
  }
  /** 当前活跃告警项键集（面板/doctor 消费）。 */
  activeItems(): readonly string[] {
    return [];
  }
}
