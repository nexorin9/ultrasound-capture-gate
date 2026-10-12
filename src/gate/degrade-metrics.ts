/**
 * 降级率指标：从判定结果或审计行聚合出「今天有多少条是降级来的」。
 *
 * 为什么要有这个指标：降级本身不是事故，但**降级率悄悄涨上去**是事故的前兆——
 * 组长只会看到一屏卡片，看不到「上周 2%，今天 18%」。所以指标是给排障用的，不是给考核用的，
 * 分母口径（分母是**判定总数**而不是记录总数）必须写在界面上，避免两种分母各说各话。
 *
 * 确定性：同输入必同输出，不读时钟、不读随机数。`windowLabel` 由调用方给（看板写「今日」、
 * 交接班写「8-11 夜班」），本文件不自己算时间窗。
 */

import {
  DEGRADE_REASON_CODES,
  DEGRADE_REASON_LABELS,
  type DegradeReasonCode,
} from './degrade.js';
import {
  DEGRADE_DISCLAIMER,
  degradeReasonEntry,
  reasonCodesOf,
  type DegradeReasonEntry,
} from './degrade-catalog.js';
import type { GateDecision } from './postprocess.js';
import type { ModelOutcome } from './model-gateway.js';

/** 聚合的最小输入：只需要知道「这条判定是不是降级、带哪些原因码」。 */
export interface DegradeCountable {
  readonly recordKey: string;
  readonly degraded: boolean;
  readonly reasonCodes: readonly DegradeReasonCode[];
}

export interface DegradeMetrics {
  /** 判定总数 = 降级数 + 未降级数 */
  readonly totalDecisions: number;
  readonly degradedCount: number;
  readonly normalCount: number;
  /** 降级率，0~1，保留四位小数；分母为 0 时取 0（空集不假装 100% 或 NaN） */
  readonly degradeRate: number;
  /** 五个原因码全部出现，零计数也保留，看板上五格不会被折叠 */
  readonly byReasonCode: Readonly<Record<DegradeReasonCode, number>>;
  /** 按模型 outcome 分布，用于区分「没配端点」和「端点不稳」 */
  readonly byOutcome: Readonly<Record<string, number>>;
  /** 责任方去重清单：降了级以后，科室该找谁 */
  readonly owners: readonly string[];
  /** 界面上必须原样出现的免责句 */
  readonly disclaimer: string;
  /** 时间窗标签，由调用方给定 */
  readonly windowLabel: string;
  /** 分母口径说明，随指标一起上界面，避免两种分母各说各话 */
  readonly denominatorNote: string;
}

/** 判定 → 可聚合形状。 */
export function countableFromDecision(decision: GateDecision): DegradeCountable {
  return { recordKey: decision.recordKey, degraded: decision.degraded, reasonCodes: reasonCodesOf(decision) };
}

/** 空的五码桶，保证界面上五格永远在。 */
function emptyReasonBucket(): Record<DegradeReasonCode, number> {
  return {
    DEGRADE_DISABLED: 0,
    DEGRADE_TIMEOUT: 0,
    DEGRADE_UNREACHABLE: 0,
    DEGRADE_SCHEMA_INVALID: 0,
    DEGRADE_INCONSISTENT: 0,
  };
}

/** 四位小数的比率，避免浮点尾数在界面上抖成 0.30000000000000004。 */
export function rateOf(degradedCount: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((degradedCount / total) * 10000) / 10000;
}

/**
 * 聚合降级率。
 *
 * 一条判定命中多个原因码（例如模型超时叠加规则层不一致）时，各码各计一次，
 * 但 `degradedCount` 仍只计这一条一次——所以 `byReasonCode` 之和可能大于 `degradedCount`，
 * 这是有意的：组长要知道「主要是哪一条线坏了」，不能因为叠加而把主因吃掉。
 */
export function aggregateDegradeMetrics(
  items: readonly (DegradeCountable | GateDecision)[],
  options: { readonly windowLabel?: string; readonly outcomes?: readonly (ModelOutcome | 'skipped')[] } = {},
): DegradeMetrics {
  const windowLabel = options.windowLabel ?? '当前统计窗口';
  const byReasonCode = emptyReasonBucket();
  const byOutcome: Record<string, number> = {};
  let degradedCount = 0;
  let totalDecisions = 0;

  // 先按调用方给的 outcome 列表铺零格，界面上这几个格子不会被折叠掉。
  for (const outcome of options.outcomes ?? []) byOutcome[outcome] = 0;

  for (const raw of items) {
    const item: DegradeCountable =
      'combinationFindings' in raw ? countableFromDecision(raw as GateDecision) : (raw as DegradeCountable);
    totalDecisions += 1;
    if (item.degraded) degradedCount += 1;
    for (const code of item.reasonCodes) byReasonCode[code] += 1;
    if ('modelOutcome' in raw) {
      const outcome = (raw as GateDecision).modelOutcome;
      byOutcome[outcome] = (byOutcome[outcome] ?? 0) + 1;
    }
  }

  const owners: string[] = [];
  for (const code of DEGRADE_REASON_CODES) {
    if (byReasonCode[code] === 0) continue;
    const entry = degradeReasonEntry(code);
    if (entry && !owners.includes(entry.owner)) owners.push(entry.owner);
  }

  return {
    totalDecisions,
    degradedCount,
    normalCount: totalDecisions - degradedCount,
    degradeRate: rateOf(degradedCount, totalDecisions),
    byReasonCode,
    byOutcome,
    owners,
    disclaimer: DEGRADE_DISCLAIMER,
    windowLabel,
    denominatorNote: '分母为门禁判定总数（含未降级），非申请单数',
  };
}

/** 百分比字符串，供界面与导出共用一种写法。 */
export function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

/** 排序后的原因码列表（按次数降序、同数按字典序），用于「主要来源」。 */
export function topReasonCodes(
  byReasonCode: Readonly<Record<DegradeReasonCode, number>>,
): { code: DegradeReasonCode; label: string; count: number; entry: DegradeReasonEntry | null }[] {
  return DEGRADE_REASON_CODES.map((code) => ({
    code,
    label: DEGRADE_REASON_LABELS[code],
    count: byReasonCode[code],
    entry: degradeReasonEntry(code),
  }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

/**
 * 一行指标摘要：看板顶部与交接班导出共用。
 *
 * 格式固定为「窗口｜降级率｜主要来源｜免责句」，因为组长每周就是照着这一行去问信息科的。
 */
export function renderDegradeRateLine(metrics: DegradeMetrics): string {
  const top = topReasonCodes(metrics.byReasonCode);
  const topText = top.length === 0 ? '无' : top.map((row) => `${row.label}×${row.count}`).join('、');
  return `${metrics.windowLabel}｜降级 ${metrics.degradedCount}/${metrics.totalDecisions}（${formatRate(
    metrics.degradeRate,
  )}）｜主要来源：${topText}｜${metrics.disclaimer}`;
}

/**
 * 降级率是否越过关注阈值。
 *
 * 阈值 0.2 是运营口径而不是技术口径：五分之一的采集要靠组长逐条兜底，交接班就兜不住了。
 * 越线时返回的是**关注**而不是**拦截**——本系统任何情况下都不阻断采集，阻断权在科室。
 */
export const DEGRADE_RATE_ALERT_THRESHOLD = 0.2;

export function degradeRateAlert(metrics: DegradeMetrics): {
  readonly alerting: boolean;
  readonly threshold: number;
  readonly message: string;
} {
  const alerting = metrics.totalDecisions > 0 && metrics.degradeRate >= DEGRADE_RATE_ALERT_THRESHOLD;
  return {
    alerting,
    threshold: DEGRADE_RATE_ALERT_THRESHOLD,
    message: alerting
      ? `${metrics.windowLabel}降级率 ${formatRate(metrics.degradeRate)} 已达关注阈值 ${formatRate(
          DEGRADE_RATE_ALERT_THRESHOLD,
        )}，建议排查：${metrics.owners[0] ?? DEGRADE_DISCLAIMER}`
      : `${metrics.windowLabel}降级率 ${formatRate(metrics.degradeRate)}，在关注阈值内`,
  };
}