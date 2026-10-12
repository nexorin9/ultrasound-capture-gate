/**
 * 对照对照：规则基线 vs 规则+模型判读。
 *
 * 这份对照不是为了「证明模型有用」——那要靠真实病历量的事，不是靠跑分能证的。
 * 它要回答的是一个更朴素、也更能落地的问题：**同一批样例，两条路径给出的缺项集合
 * 差在哪，哪一条误拦、哪一条漏拦。** 没有这个对照，评审会上「加了模型」这句话就只能
 * 靠嘴说；有了它，差异是可以逐条打印出来给超声医师看的。
 *
 * 口径上的三条硬纪律：
 * 1. **同一批输入**。两条路径吃的是同一个 `RuleGateInput`，不允许一边用清洗过的数据、
 *    一边用原始数据，否则对照出来的差异全是数据差异。
 * 2. **不编造模型结论**。模型侧判读由调用方传入；没接端点时报告里写 `modelEvaluated:false`
 *    并把两侧差异如实报成「无差异（两侧同为降级）」，不拿假判读凑一张好看的表。
 * 3. **不掩盖误拦**。规则层在这批样例上误拦了多少条，直接写进 `falseBlock` 列表，
 *    不因为「规则更稳」就当它不存在 —— 技师被无理由拦住一次，信任就没了。
 */

import { buildEngineContext } from './engine';
import { postProcess, type GateDecision } from './postprocess';
import { evaluateRuleGate, type RuleGateInput } from './rules';
import { ACQUISITION_TAGS, type AcquisitionTag } from '../inbound/parsers/types';
import { defaultCalibrationTable } from './calibration';
import type { JudgeCaptureResult } from './schema';
import { applyDegradation } from './degrade';
import {
  SAMPLE_CATEGORIES,
  SAMPLE_CATEGORY_LABELS,
  SAMPLE_SET_ID,
  SAMPLE_SET_VERSION,
  buildSampleSet,
  type SampleCategory,
  type SampleExpectation,
} from './sample-set';

export interface ComparisonSample {
  readonly caseId: string;
  readonly category: SampleCategory;
  readonly categoryLabel: string;
  readonly title: string;
  readonly input: RuleGateInput;
  readonly expectation: SampleExpectation;
}

export function buildComparisonSamples(): ComparisonSample[] {
  return buildSampleSet().map((sample) => ({
    caseId: sample.caseId,
    category: sample.category,
    categoryLabel: SAMPLE_CATEGORY_LABELS[sample.category],
    title: sample.title,
    input: sample.input,
    expectation: sample.expectation,
  }));
}

export type GateSideRunner = (input: RuleGateInput) => GateDecision;

/** 规则基线：纯规则逐 tag 校验，模型侧缺席（降级口径与线上一致）。 */
export function runRuleOnly(
  input: RuleGateInput,
  table?: Parameters<typeof evaluateRuleGate>[1],
): GateDecision {
  return applyDegradation({
    ruleResult: evaluateRuleGate(input, table ?? defaultCalibrationTable()),
    context: buildEngineContext(input),
    outcome: 'skipped',
  });
}

/** 规则 + 模型判读：模型判读进来了，但状态推进权仍在组长手里。 */
export function runWithJudge(
  input: RuleGateInput,
  judge: JudgeCaptureResult,
  table?: Parameters<typeof evaluateRuleGate>[1],
): GateDecision {
  return postProcess({
    ruleResult: evaluateRuleGate(input, table ?? defaultCalibrationTable()),
    context: buildEngineContext(input),
    judge,
    modelOutcome: 'ok',
    remediation: null,
    remediationOutcome: 'skipped',
  });
}

export interface SideSummary {
  readonly total: number;
  readonly blocking: number;
  readonly missingTagHits: number;
  readonly degraded: number;
  readonly byCategory: Readonly<Record<string, number>>;
}

export interface CaseDiff {
  readonly caseId: string;
  readonly category: SampleCategory;
  readonly title: string;
  readonly ruleBlocking: boolean;
  readonly withModelBlocking: boolean;
  readonly ruleMissingTags: readonly string[];
  readonly withModelMissingTags: readonly string[];
  /** 只在规则侧出现的缺项 tag（模型侧没再提一次） */
  readonly onlyRule: readonly string[];
  /** 只在模型侧出现的缺项 tag（规则层没查出来的） */
  readonly onlyModel: readonly string[];
  /** 模型侧独有、且期望只有模型能发现的项 */
  readonly modelOnlyCaught: readonly string[];
  /** 期望由模型发现、但模型侧没发现的项 */
  readonly modelOnlyMissed: readonly string[];
}

export interface BlockingError {
  readonly caseId: string;
  readonly category: SampleCategory;
  readonly kind: 'false_block' | 'false_pass';
  readonly note: string;
}

export interface ModelOnlyRecall {
  /** 期望里点名「只有模型能发现」的样例条数 */
  readonly expected: number;
  readonly caught: number;
  readonly recall: number;
}

export interface ComparisonReport {
  readonly sampleSet: { readonly id: string; readonly version: string };
  readonly categories: readonly { readonly key: SampleCategory; readonly label: string; readonly count: number }[];
  /** 模型侧是否真的参与过判读。false 时两侧差异必然为空，报告里必须看得出来。 */
  readonly modelEvaluated: boolean;
  readonly rule: SideSummary;
  readonly withModel: SideSummary;
  readonly diffs: readonly CaseDiff[];
  readonly falseBlock: readonly BlockingError[];
  readonly falsePass: readonly BlockingError[];
  readonly modelOnlyRecall: ModelOnlyRecall;
  readonly degradedCases: number;
}

function decisionMissingTags(decision: GateDecision): string[] {
  const tags: string[] = [];
  for (const finding of decision.missing) {
    const tag = finding.tag;
    if (typeof tag === 'string' && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

function decisionBlocking(decision: GateDecision): boolean {
  return (decision.nextState as string) === '待补';
}

function summarize(decisions: readonly GateDecision[], samples: readonly ComparisonSample[]): SideSummary {
  const byCategory: Record<string, number> = {};
  for (const sample of samples) {
    byCategory[sample.category] = (byCategory[sample.category] ?? 0) + 1;
  }
  let blocking = 0;
  let missingTagHits = 0;
  let degraded = 0;
  for (const decision of decisions) {
    if (decisionBlocking(decision)) blocking += 1;
    missingTagHits += decisionMissingTags(decision).length;
    if (decision.degraded) degraded += 1;
  }
  return { total: decisions.length, blocking, missingTagHits, degraded, byCategory };
}

export interface CompareOptions {
  readonly samples?: readonly ComparisonSample[];
  /**
   * 模型侧判读提供方。未提供时 `modelEvaluated=false`，两侧都走降级路径，
   * 报告如实记录「模型未参与，差异为空」——不拿占位判读伪造提升。
   */
  readonly judgeFor?: (input: RuleGateInput) => JudgeCaptureResult | null;
  readonly ruleRunner?: GateSideRunner;
  readonly modelRunner?: GateSideRunner;
}

/**
 * 跑一次对照。同一个样例集、同一份输入，两条路径各判一遍，再逐条对齐。
 *
 * 同步执行：判读由调用方以 `judgeFor` 注入（真实端点的话在调用前 await 完），
 * 这样本函数保持纯计算 —— 跑分报告要能被 diff 出可复现结果，不能带网络抖动。
 */
export function compareGateSides(options: CompareOptions = {}): ComparisonReport {
  const samples = options.samples ?? buildComparisonSamples();
  const ruleRunner = options.ruleRunner ?? ((input) => runRuleOnly(input));
  const modelEvaluated = options.judgeFor !== undefined || options.modelRunner !== undefined;
  const modelRunner =
    options.modelRunner ??
    ((input: RuleGateInput) => {
      const judge = options.judgeFor?.(input) ?? null;
      return judge === null ? runRuleOnly(input) : runWithJudge(input, judge);
    });

  const diffs: CaseDiff[] = [];
  const falseBlock: BlockingError[] = [];
  const falsePass: BlockingError[] = [];
  const ruleDecisions: GateDecision[] = [];
  const modelDecisions: GateDecision[] = [];
  let expectedModelOnly = 0;
  let caughtModelOnly = 0;
  let degradedCases = 0;

  for (const sample of samples) {
    const ruleDecision = ruleRunner(sample.input);
    const modelDecision = modelRunner(sample.input);
    // 每条样例只判一次，两侧结果复用给 diff 与汇总 —— 跑两遍会让耗时统计翻倍，
    // 也让「同一次对照」在日志里对不上。
    ruleDecisions.push(ruleDecision);
    modelDecisions.push(modelDecision);
    if (modelDecision.degraded) degradedCases += 1;

    const ruleTags = decisionMissingTags(ruleDecision);
    const modelTags = decisionMissingTags(modelDecision);
    const onlyRule = ruleTags.filter((tag) => !modelTags.includes(tag));
    const onlyModel = modelTags.filter((tag) => !ruleTags.includes(tag));
    const caught = sample.expectation.modelOnly.filter((code) =>
      modelDecision.combinationFindings.some((f) => f.code === code),
    );
    const missed = sample.expectation.modelOnly.filter((code) => !caught.includes(code));
    if (sample.expectation.modelOnly.length > 0) expectedModelOnly += 1;
    if (caught.length === sample.expectation.modelOnly.length && caught.length > 0) {
      caughtModelOnly += 1;
    }

    diffs.push({
      caseId: sample.caseId,
      category: sample.category,
      title: sample.title,
      ruleBlocking: decisionBlocking(ruleDecision),
      withModelBlocking: decisionBlocking(modelDecision),
      ruleMissingTags: ruleTags,
      withModelMissingTags: modelTags,
      onlyRule,
      onlyModel,
      modelOnlyCaught: caught,
      modelOnlyMissed: missed,
    });

    if (!sample.expectation.hasBlocking && decisionBlocking(ruleDecision)) {
      falseBlock.push({
        caseId: sample.caseId,
        category: sample.category,
        kind: 'false_block',
        note: '样例期望不阻断，规则基线却把记录留在了待补',
      });
    }
    if (sample.expectation.hasBlocking && !decisionBlocking(ruleDecision)) {
      falsePass.push({
        caseId: sample.caseId,
        category: sample.category,
        kind: 'false_pass',
        note: '样例期望阻断，规则基线却放到了待审核',
      });
    }
  }

  return {
    sampleSet: { id: SAMPLE_SET_ID, version: SAMPLE_SET_VERSION },
    categories: SAMPLE_CATEGORIES.map((key) => ({
      key,
      label: SAMPLE_CATEGORY_LABELS[key],
      count: samples.filter((sample) => sample.category === key).length,
    })),
    modelEvaluated,
    rule: summarize(ruleDecisions, samples),
    withModel: summarize(modelDecisions, samples),
    diffs,
    falseBlock,
    falsePass,
    modelOnlyRecall: {
      expected: expectedModelOnly,
      caught: caughtModelOnly,
      recall: expectedModelOnly === 0 ? 0 : Number((caughtModelOnly / expectedModelOnly).toFixed(4)),
    },
    degradedCases,
  };
}

/**
 * 对照集里的采集 tag 全集，供导出报告枚举用。
 *
 * 直接取自 `ACQUISITION_TAGS` 而不是另抄一份：手抄的清单早晚会漏项
 * （初版就漏了序列数，报告导出时那一列会凭空消失，且没人会发现）。
 */
export const COMPARISON_TAGS: readonly AcquisitionTag[] = [...ACQUISITION_TAGS];
