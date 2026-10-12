/**
 * 规模验收：几百条记录上，门禁判得对不对、快不快。
 *
 * 现场尺度感：超声科一个班下来一两百条采集记录，科里问「这套东西扛不扛得住」，
 * 拿 24 条样例的跑分回答不了。这里的做法是把样例集里**已知干净的采集**当底座，
 * 套一层确定性的缺陷注入器，批量放大到数百条。
 *
 * 为什么不用随机数：`Math.random()` 造出来的样例既不可复现，也让「正确率」这个数
 * 没有意义 —— 跑两次两个分，报告就没法拿去比。这里每一条记录的期望都是**构造出来的**
 * （注入了什么缺陷，就该报什么缺项），正确率因此是可核对的事实，不是运气。
 *
 * 唯一会变的数字是 P95 耗时，它本来就该随机器波动；阈值给得宽松（50ms），
 * 判的是「单条判定不会拖慢看板」这条工程底线，不是性能竞速。
 */

import { evaluateRuleGate, type RuleGateInput } from './rules';
import type { AcquisitionParam, AcquisitionTag } from '../inbound/parsers/types';
import type { GateDecision } from './postprocess';
import { buildEngineContext } from './engine';
import { applyDegradation } from './degrade';
import { buildSampleSet } from './sample-set';

/** 规模样例的基准日；与样例集同一天，便于对照时逐条核对。 */
const SCALE_DATE = '2026-03-04';

export type ScaleInjectorKind =
  | 'none'
  | 'drop'
  | 'empty'
  | 'unparsable'
  | 'out_of_range'
  | 'missing_order'
  | 'missing_urgency';

export interface ScaleCase {
  readonly recordKey: string;
  readonly baseCaseId: string;
  readonly injector: string;
  readonly injectorKind: ScaleInjectorKind;
  readonly input: RuleGateInput;
  /** 构造出来的期望缺项 tag 集合（按构造即真，不靠跑出来的结果反推） */
  readonly expectedMissingTags: readonly string[];
  /**
   * 期望是否阻断；`null` 表示该类缺陷不校验阻断结论。
   *
   * 越界类给 null 是有意的：数值冲出区间之后会不会连带命中「深部配极低帧率」这类
   * 组合规则，取决于具体档位与数值组合，构造期无法先验断定。这类样例只校验
   * 「没被当成缺项」（缺项集合必须为空），阻断与否交给看板与人工。
   */
  readonly expectBlocking: boolean | null;
}

interface Injector {
  readonly kind: ScaleInjectorKind;
  readonly label: string;
  readonly tag: AcquisitionTag | null;
  /** 是否要求该缺陷被计入期望缺项 */
  readonly countsAsMissing: boolean;
}

const INJECTORS: readonly Injector[] = [
  { kind: 'none', label: '原样（干净采集）', tag: null, countsAsMissing: false },
  { kind: 'drop', label: '缺 FREQ', tag: 'FREQ', countsAsMissing: true },
  { kind: 'drop', label: '缺 DEPTH', tag: 'DEPTH', countsAsMissing: true },
  { kind: 'drop', label: '缺 GAIN', tag: 'GAIN', countsAsMissing: true },
  { kind: 'drop', label: '缺 FRAME_RATE', tag: 'FRAME_RATE', countsAsMissing: true },
  { kind: 'drop', label: '缺 SCALE', tag: 'SCALE', countsAsMissing: true },
  { kind: 'drop', label: '缺 POSITION', tag: 'POSITION', countsAsMissing: true },
  { kind: 'empty', label: 'FREQ 空值', tag: 'FREQ', countsAsMissing: true },
  { kind: 'empty', label: 'GAIN 空值', tag: 'GAIN', countsAsMissing: true },
  { kind: 'empty', label: 'SCALE 空值', tag: 'SCALE', countsAsMissing: true },
  { kind: 'unparsable', label: 'DEPTH 不可解析', tag: 'DEPTH', countsAsMissing: true },
  { kind: 'unparsable', label: 'FRAME_RATE 不可解析', tag: 'FRAME_RATE', countsAsMissing: true },
  { kind: 'out_of_range', label: 'FREQ 越界', tag: 'FREQ', countsAsMissing: false },
  { kind: 'out_of_range', label: 'GAIN 越界', tag: 'GAIN', countsAsMissing: false },
  { kind: 'missing_order', label: '缺开单时间', tag: null, countsAsMissing: false },
  { kind: 'missing_urgency', label: '缺危急级别', tag: null, countsAsMissing: false },
];

function cloneParams(
  params: Readonly<Partial<Record<AcquisitionTag, AcquisitionParam>>>,
): Record<string, AcquisitionParam> {
  const out: Record<string, AcquisitionParam> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function applyInjector(
  params: Readonly<Partial<Record<AcquisitionTag, AcquisitionParam>>>,
  injector: Injector,
): Record<string, AcquisitionParam> {
  const next = cloneParams(params);
  const tag = injector.tag;
  if (tag === null) return next;

  switch (injector.kind) {
    case 'drop':
      delete next[tag];
      return next;
    case 'empty': {
      const origin = next[tag];
      if (origin === undefined) return next;
      next[tag] = { ...origin, value: null, numeric: null };
      return next;
    }
    case 'unparsable': {
      const origin = next[tag];
      if (origin === undefined) return next;
      next[tag] = { ...origin, value: '十二', numeric: null };
      return next;
    }
    case 'out_of_range': {
      const origin = next[tag];
      const numeric = origin?.numeric ?? null;
      if (origin === undefined || numeric === null) return next;
      // 乘 4：确保冲出「区间 ± 容差」；是否连带命中组合规则不在本类样例的校验范围内。
      next[tag] = { ...origin, value: String(numeric * 4), numeric: numeric * 4 };
      return next;
    }
    default:
      return next;
  }
}

/**
 * 构造规模样例集。目标条数向上取整到「注入器 × 干净底座」的整数轮，
 * 保证每条都落在可复现的坐标上。
 */
export function buildScaleSet(target = 320): ScaleCase[] {
  const bases = buildSampleSet().filter((sample) => sample.category === 'clean');
  const perCycle = bases.length * INJECTORS.length;
  const cycles = Math.max(1, Math.ceil(target / perCycle));
  const cases: ScaleCase[] = [];

  for (let cycle = 0; cycle < cycles; cycle += 1) {
    bases.forEach((base, baseIndex) => {
      INJECTORS.forEach((injector, injectorIndex) => {
        // 时间只在同一天内平移，且开单→采集间隔恒定 35 分钟：
        // 变的是坐标，不是结论 —— 规模集里不该混进时窗判定的不确定性。
        const hour = 6 + ((cycle * 2 + baseIndex + injectorIndex) % 8);
        const orderTime = `${SCALE_DATE}T${String(hour).padStart(2, '0')}:00:00`;
        const capturedAt = `${SCALE_DATE}T${String(hour).padStart(2, '0')}:35:00`;
        const recordKey = `SCALE-${cycle}-${base.caseId}-${String(injectorIndex + 1).padStart(2, '0')}`;
        const params = applyInjector(base.input.params, injector);
        const expectBlocking =
          injector.kind === 'out_of_range' ? null : injector.kind !== 'none';

        cases.push({
          recordKey,
          baseCaseId: base.caseId,
          injector: injector.label,
          injectorKind: injector.kind,
          input: {
            recordKey,
            bodyPart: base.input.bodyPart,
            examType: base.input.examType,
            urgency:
              injector.kind === 'missing_urgency' ? null : base.input.urgency,
            orderTime:
              injector.kind === 'missing_order' ? null : orderTime,
            capturedAt,
            params,
          },
          expectedMissingTags: injector.countsAsMissing && injector.tag !== null ? [injector.tag] : [],
          expectBlocking,
        });
      });
    });
  }

  return cases;
}

export interface ScaleThresholds {
  readonly minRecords: number;
  readonly minMissingAccuracy: number;
  readonly minBlockingAccuracy: number;
  readonly maxP95Ms: number;
}

export const DEFAULT_SCALE_THRESHOLDS: ScaleThresholds = {
  minRecords: 200,
  minMissingAccuracy: 1,
  minBlockingAccuracy: 1,
  maxP95Ms: 50,
};

export interface ScaleFailure {
  readonly recordKey: string;
  readonly injector: string;
  readonly kind: 'missing_mismatch' | 'blocking_mismatch';
  readonly expected: string;
  readonly actual: string;
}

export interface ScaleAcceptanceReport {
  readonly records: number;
  readonly missingChecked: number;
  readonly blockingChecked: number;
  readonly missingAccuracy: number;
  readonly blockingAccuracy: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly totalMs: number;
  readonly thresholds: ScaleThresholds;
  readonly failures: readonly ScaleFailure[];
  readonly passed: boolean;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

function decisionMissingTags(decision: GateDecision): string[] {
  const tags: string[] = [];
  for (const finding of decision.missing) {
    const tag = finding.tag;
    if (typeof tag === 'string' && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

/**
 * 跑一遍规模验收：逐条判定，核对缺项集合与阻断结论，记录单条耗时。
 *
 * 走的是与线上一致的降级判定（模型未配置 ⇒ 逐项提示 + 状态下限待审核），
 * 因此这里量到的耗时就是「模型不可用时看板能扛多快」的真实下限。
 */
export function runScaleAcceptance(
  cases: readonly ScaleCase[] = buildScaleSet(),
  thresholds: ScaleThresholds = DEFAULT_SCALE_THRESHOLDS,
): ScaleAcceptanceReport {
  const durations: number[] = [];
  const failures: ScaleFailure[] = [];
  let missingHits = 0;
  let blockingHits = 0;
  let missingChecked = 0;
  let blockingChecked = 0;

  for (const item of cases) {
    const startedAt = performance.now();
    const decision = applyDegradation({
      ruleResult: evaluateRuleGate(item.input),
      context: buildEngineContext(item.input),
      outcome: 'skipped',
    });
    durations.push(performance.now() - startedAt);

    missingChecked += 1;
    const actualTags = decisionMissingTags(decision);
    if (sameSet(actualTags, item.expectedMissingTags)) {
      missingHits += 1;
    } else if (failures.length < 20) {
      failures.push({
        recordKey: item.recordKey,
        injector: item.injector,
        kind: 'missing_mismatch',
        expected: item.expectedMissingTags.join(',') || '（无缺项）',
        actual: actualTags.join(',') || '（无缺项）',
      });
    }

    if (item.expectBlocking === null) continue;
    blockingChecked += 1;
    const blocked = (decision.nextState as string) === '待补';
    if (blocked === item.expectBlocking) {
      blockingHits += 1;
    } else if (failures.length < 20) {
      failures.push({
        recordKey: item.recordKey,
        injector: item.injector,
        kind: 'blocking_mismatch',
        expected: item.expectBlocking ? '待补' : '待审核',
        actual: blocked ? '待补' : '待审核',
      });
    }
  }

  const missingAccuracy = missingChecked === 0 ? 0 : Number((missingHits / missingChecked).toFixed(4));
  const blockingAccuracy =
    blockingChecked === 0 ? 0 : Number((blockingHits / blockingChecked).toFixed(4));
  const p95Ms = Number(percentile(durations, 95).toFixed(3));
  const totalMs = Number(durations.reduce((sum, value) => sum + value, 0).toFixed(3));

  const passed =
    cases.length >= thresholds.minRecords &&
    missingAccuracy >= thresholds.minMissingAccuracy &&
    blockingAccuracy >= thresholds.minBlockingAccuracy &&
    p95Ms <= thresholds.maxP95Ms &&
    failures.length === 0;

  return {
    records: cases.length,
    missingChecked,
    blockingChecked,
    missingAccuracy,
    blockingAccuracy,
    p50Ms: Number(percentile(durations, 50).toFixed(3)),
    p95Ms,
    maxMs: Number((durations.length === 0 ? 0 : Math.max(...durations)).toFixed(3)),
    totalMs,
    thresholds,
    failures,
    passed,
  };
}
