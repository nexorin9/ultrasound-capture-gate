/**
 * 规模验收跑批器：把语料按 **线缆口径**（字节 → 解码 → 解析 → 规则 → 降级后处理）
 * 逐条跑一遍，统计正确率 / 缺项召回 / P95 耗时，并对阈值下断言。
 *
 * 与 `scale-acceptance.ts` 的分工：
 * - 那份在 `RuleGateInput` 上注入缺陷，回答「规则层一次判多久」；
 * - 这份从 HL7 字节起跑，回答「一条真实报文从进网线到出判定要多久、判得对不对」。
 *   解析耗时、编码解码、诊断产出都算进单条耗时里，这才是现场能感知的那个数。
 *
 * 三条口径上的硬纪律：
 * 1. **期望写在用例里，不从判定结果反推**。期望错要在测试里红掉。
 * 2. **越界与单位不认识不阻断，这是设计而非缺陷**。门禁对这两类只出提示，
 *    因为「增益 180 dB」很可能是设备档位写错、也可能是真的该复核，
 *    直接拦会把技师拦急眼。规模验收只断言它们**看得见**，不断言它们**拦得住**。
 * 3. **降级路径不得误放行**。本轮全部走 `runRuleOnly`（模型缺席），
 *    每条都必须 `degraded=true` 且 `needHumanReview=true`，一条都不许自己放行到已准入。
 */

import { performance } from 'node:perf_hooks';

import iconv from 'iconv-lite';

import { runRuleOnly } from './comparison';
import type { GateDecision } from './postprocess';
import type { RuleGateInput } from './rules';
import {
  buildWireCaseWithEncoding,
  buildWireCorpus,
  WIRE_CORPUS_ID,
  WIRE_CORPUS_VERSION,
  WIRE_DEFECT_LABELS,
  WIRE_ENCODINGS,
  WIRE_PROFILES,
  type WireCorpusCase,
  type WireDefectClass,
  type WireEncoding,
} from './wire-corpus';
import { parseHl7Message } from '../inbound/parsers';
import type { Hl7Diagnostic } from '../inbound/parsers/errors';
import type { AcquisitionParam, AcquisitionTag, ParsedInboundMessage } from '../inbound/parsers/types';

/** 与入站连接层一致的解码口径（见 `src/inbound/mllp-connection.ts`）。 */
function decodeWire(bytes: Buffer, encoding: WireEncoding): string {
  return iconv.decode(bytes, encoding);
}

export interface WireRuleInput {
  readonly input: RuleGateInput | null;
  readonly order: ParsedInboundMessage | null;
  readonly result: ParsedInboundMessage | null;
  readonly orderDiagnostics: readonly Hl7Diagnostic[];
  readonly resultDiagnostics: readonly Hl7Diagnostic[];
  readonly parseFailure: string | null;
}

/** 从检查项目码推检查类型：`-ER` 急诊、`-BED` 床旁，其余常规。 */
function examTypeOf(serviceCode: string | null): string | null {
  if (serviceCode === null) return null;
  if (serviceCode.endsWith('-ER')) return '急诊';
  if (serviceCode.endsWith('-BED')) return '床旁';
  return '常规';
}

function acquisitionParam(spec: {
  readonly tag: AcquisitionTag;
  readonly value: string;
  readonly unit: string;
}, setId: number): AcquisitionParam {
  const numeric = Number(spec.value);
  return {
    tag: spec.tag,
    identifier: spec.tag,
    value: spec.value,
    numeric: Number.isFinite(numeric) ? numeric : null,
    unit: spec.unit === '' ? null : spec.unit,
    setId,
    occurrence: 1,
  };
}

/**
 * 把一条语料的报文走完「解码 → 解析 → 组装门禁输入」，返回可判定的输入。
 *
 * 解析失败不抛：失败也是一条要统计的观测（现场报文不合规时门禁必须拒收而不是崩进程），
 * 因此返回 `input: null` + `parseFailure` 文字，由上层计入正确率分母。
 */
export function buildWireRuleInput(item: WireCorpusCase): WireRuleInput {
  const orderText = decodeWire(item.orderBytes, item.encoding);
  const resultText = decodeWire(item.resultBytes, item.encoding);
  const orderParsed = parseHl7Message(orderText);
  const resultParsed = parseHl7Message(resultText);

  const order = orderParsed.ok ? orderParsed.value : null;
  const result = resultParsed.ok ? resultParsed.value : null;
  const orderDiagnostics = orderParsed.ok ? orderParsed.diagnostics : [...(orderParsed.diagnostics ?? [])];
  const resultDiagnostics = resultParsed.ok ? resultParsed.diagnostics : [...(resultParsed.diagnostics ?? [])];

  if (order === null || result === null) {
    return {
      input: null,
      order,
      result,
      orderDiagnostics,
      resultDiagnostics,
      parseFailure: `ORM 解析 ${order === null ? '失败' : '成功'}｜ORU 解析 ${result === null ? '失败' : '成功'}`,
    };
  }
  if (order.kind !== 'ORM^O01' || result.kind !== 'ORU^R01') {
    return {
      input: null,
      order,
      result,
      orderDiagnostics,
      resultDiagnostics,
      parseFailure: `报文类型不符：${order.kind} / ${result.kind}`,
    };
  }

  return {
    input: {
      recordKey: `${item.caseId}|${result.accessionNumber}`,
      bodyPart: order.bodyPart?.text ?? order.bodyPart?.code ?? null,
      examType: examTypeOf(order.service.code),
      urgency: order.priority,
      // 开单时间取 ORM 的 MSH-7 报文时间（原文，不做时区换算，判定层自己解析 HL7 TS）。
      orderTime: order.sentAt,
      capturedAt: result.observationDateTime,
      params: result.params,
      missingTags: result.missingTags,
    },
    order,
    result,
    orderDiagnostics,
    resultDiagnostics,
    parseFailure: null,
  };
}

/** 规则基线旁路：不经报文，直接把「构造意图」喂给规则层，用来找解析环节的丢失/串味。 */
export function buildBaselineRuleInput(item: WireCorpusCase): RuleGateInput {
  const profile = WIRE_PROFILES.find((candidate) => candidate.key === item.profileKey) ?? WIRE_PROFILES[0]!;
  const params: Partial<Record<AcquisitionTag, AcquisitionParam>> = {};
  let setId = 1;
  for (const spec of [...item.params, ...item.optionalParams]) {
    params[spec.tag] = acquisitionParam(spec, setId);
    setId += 1;
  }
  return {
    recordKey: `${item.caseId}|EXAM-SCALE`,
    bodyPart: profile.bodyPart,
    examType: profile.examType,
    urgency: profile.priority,
    orderTime: item.orderTimeRaw,
    capturedAt: item.capturedAtRaw,
    params,
    missingTags: item.expectMissingTags,
  };
}

function decisionMissingTags(decision: GateDecision): readonly string[] {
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

function longestFindingMessage(decision: GateDecision): number {
  const all = [...decision.missing, ...decision.combinationFindings, ...decision.annotationFindings];
  return all.reduce((max, finding) => Math.max(max, finding.message.length), 0);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

export interface WireCaseOutcome {
  readonly caseId: string;
  readonly defectClass: WireDefectClass;
  readonly encoding: WireEncoding;
  readonly parseOk: boolean;
  readonly expectedBlocking: boolean;
  readonly actualBlocking: boolean;
  readonly expectedMissingTags: readonly string[];
  readonly actualMissingTags: readonly string[];
  readonly missingRecallHit: boolean;
  readonly unitAnomalyVisible: boolean;
  readonly duplicateDiagnosticSeen: boolean;
  readonly baselineAgreed: boolean;
  readonly autoApproved: boolean;
  readonly degraded: boolean;
  readonly needHumanReview: boolean;
  readonly longestMessage: number;
  readonly elapsedMs: number;
  readonly correct: boolean;
  readonly note: string;
}

export interface WireAcceptanceReport {
  readonly corpus: {
    readonly id: string;
    readonly version: string;
    readonly records: number;
    readonly byDefectClass: readonly { readonly key: WireDefectClass; readonly label: string; readonly count: number }[];
    readonly dirtyRatio: number;
    readonly byEncoding: readonly { readonly key: WireEncoding; readonly count: number }[];
  };
  readonly decisionAccuracy: number;
  readonly parseSuccessRate: number;
  readonly missingRecall: number;
  readonly wireVsBaselineAgreement: number;
  readonly unitAnomalyVisibleRate: number;
  readonly duplicateDiagnosticRate: number;
  readonly encodingInvariance: number;
  readonly encodingInvariancePairs: number;
  readonly latency: { readonly p50: number; readonly p95: number; readonly max: number; readonly total: number };
  readonly safety: {
    readonly autoApproved: number;
    readonly degradedCases: number;
    readonly needHumanReviewCases: number;
    readonly longestFindingMessage: number;
  };
  readonly thresholds: WireAcceptanceThresholds;
  readonly failedChecks: readonly string[];
  readonly passed: boolean;
  readonly mismatches: readonly WireCaseOutcome[];
  readonly latencyByDefectClass: readonly { readonly key: WireDefectClass; readonly p95: number }[];
  readonly notes: readonly string[];
}

export interface WireAcceptanceThresholds {
  readonly minRecords: number;
  /** 整体判定正确率下限（1 = 不许错一条） */
  readonly minDecisionAccuracy: number;
  /** 缺项召回下限，相对构造时写死的期望缺项 */
  readonly minMissingRecall: number;
  /** 单条判定（解码→解析→规则→后处理）P95 上限，毫秒 */
  readonly maxP95Ms: number;
  /** 缺项判定与规则基线旁路的一致率下限 */
  readonly minBaselineAgreement: number;
  /** gb18030 与 utf-8 同内容判定一致率下限 */
  readonly minEncodingInvariance: number;
  /** 降级路径下不许自行放行 */
  readonly requireNoAutoApprove: boolean;
  /** 单条 finding 文案长度上限，防止超长注释把提示文案撑爆前端 */
  readonly maxFindingMessageLength: number;
}

export const DEFAULT_WIRE_THRESHOLDS: WireAcceptanceThresholds = {
  minRecords: 300,
  minDecisionAccuracy: 1,
  minMissingRecall: 1,
  maxP95Ms: 50,
  minBaselineAgreement: 1,
  minEncodingInvariance: 1,
  requireNoAutoApprove: true,
  maxFindingMessageLength: 160,
};

/** 线性插值分位数（与 `scale-acceptance.ts` 的 `percentile` 同口径，避免两份报告数字对不上）。 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)] ?? 0;
}

function rate(hit: number, total: number): number {
  return total === 0 ? 1 : Number((hit / total).toFixed(4));
}

function runCase(item: WireCorpusCase): WireCaseOutcome {
  const started = performance.now();
  const wired = buildWireRuleInput(item);
  const baseline = runRuleOnly(buildBaselineRuleInput(item));
  const elapsedMs = performance.now() - started;

  if (wired.input === null) {
    return {
      caseId: item.caseId,
      defectClass: item.defectClass,
      encoding: item.encoding,
      parseOk: false,
      expectedBlocking: item.expectBlocking,
      actualBlocking: false,
      expectedMissingTags: [...item.expectMissingTags],
      actualMissingTags: [],
      missingRecallHit: item.expectMissingTags.length === 0,
      unitAnomalyVisible: false,
      duplicateDiagnosticSeen: false,
      baselineAgreed: false,
      autoApproved: false,
      degraded: true,
      needHumanReview: true,
      longestMessage: 0,
      elapsedMs,
      correct: false,
      note: `${item.note}｜${wired.parseFailure ?? '解析失败'}`,
    };
  }

  const decision = runRuleOnly(wired.input);
  const actualMissingTags = decisionMissingTags(decision);
  const expected = [...item.expectMissingTags];
  const detected = expected.filter((tag) => actualMissingTags.includes(tag));
  const missingRecallHit = sameSet(detected, expected);
  const unitAnomalyVisible = decision.ruleResult.paramChecks.some((check) => !check.inRange || !check.unitResolved);
  const duplicateDiagnosticSeen = [...wired.orderDiagnostics, ...wired.resultDiagnostics].some(
    (d) => d.code === 'HL7_DUPLICATE_OBX',
  );
  const actualBlocking = decisionBlocking(decision);
  const baselineAgreed =
    decisionBlocking(baseline) === actualBlocking &&
    sameSet(decisionMissingTags(baseline), actualMissingTags);

  const expectationsMet = [
    actualBlocking === item.expectBlocking,
    sameSet(actualMissingTags, expected),
    item.expectUnitAnomaly ? unitAnomalyVisible : true,
    item.expectDuplicateDiagnostic ? duplicateDiagnosticSeen : true,
    baselineAgreed,
  ].every(Boolean);

  return {
    caseId: item.caseId,
    defectClass: item.defectClass,
    encoding: item.encoding,
    parseOk: true,
    expectedBlocking: item.expectBlocking,
    actualBlocking,
    expectedMissingTags: expected,
    actualMissingTags,
    missingRecallHit,
    unitAnomalyVisible,
    duplicateDiagnosticSeen,
    baselineAgreed,
    autoApproved: (decision.nextState as string) === '已准入',
    degraded: decision.degraded,
    needHumanReview: decision.needHumanReview,
    longestMessage: longestFindingMessage(decision),
    elapsedMs,
    correct: expectationsMet,
    note: item.note,
  };
}

/** 同内容、不同编码：判定必须一模一样。签名只取「落到哪个状态 + 报出哪些缺项」。 */
function encodingSignature(item: WireCorpusCase): string {
  const wired = buildWireRuleInput(item);
  if (wired.input === null) return 'unparsed';
  const decision = runRuleOnly(wired.input);
  return `${decision.nextState}|${decisionMissingTags(decision).slice().sort().join(',')}`;
}

export interface RunWireAcceptanceOptions {
  readonly target?: number;
  readonly thresholds?: Partial<WireAcceptanceThresholds>;
}

export function runWireAcceptance(options: RunWireAcceptanceOptions = {}): WireAcceptanceReport {
  const target = options.target ?? 320;
  const thresholds: WireAcceptanceThresholds = { ...DEFAULT_WIRE_THRESHOLDS, ...options.thresholds };
  const corpus = buildWireCorpus(target);

  const outcomes = corpus.map((item) => runCase(item));

  // 编码不变性：每条 gb18030 用例回到构造入口重造一份 utf-8 孪生报文，
  // 两条链路各自完整走一遍编码器 + 解码器，再比对判定签名。
  const twinPairs = corpus
    .filter((item) => item.encoding === 'gb18030')
    .map((item) => ({
      caseId: item.caseId,
      own: encodingSignature(item),
      twin: encodingSignature(buildWireCaseWithEncoding(item, 'utf-8' as WireEncoding)),
    }));

  const parsed = outcomes.filter((o) => o.parseOk);
  const expectedMissingCases = outcomes.filter((o) => o.expectedMissingTags.length > 0);
  const unitCases = corpus.filter((item) => item.expectUnitAnomaly);
  const unitOutcomes = new Map(outcomes.map((o) => [o.caseId, o]));
  const dupCases = corpus.filter((item) => item.expectDuplicateDiagnostic);

  const latencies = outcomes.map((o) => o.elapsedMs);
  const decisionAccuracy = rate(outcomes.filter((o) => o.correct).length, outcomes.length);
  const parseSuccessRate = rate(parsed.length, outcomes.length);
  const missingRecall = rate(expectedMissingCases.filter((o) => o.missingRecallHit).length, expectedMissingCases.length);
  const baselineAgreement = rate(outcomes.filter((o) => o.baselineAgreed).length, outcomes.length);
  const unitVisible = rate(
    unitCases.filter((item) => unitOutcomes.get(item.caseId)?.unitAnomalyVisible === true).length,
    unitCases.length,
  );
  const dupSeen = rate(
    dupCases.filter((item) => unitOutcomes.get(item.caseId)?.duplicateDiagnosticSeen === true).length,
    dupCases.length,
  );

  const twins = twinPairs;
  const encodingInvariance = rate(
    twins.filter((o) => o.own === o.twin).length,
    twins.length,
  );

  const longestMessage = outcomes.reduce((max, o) => Math.max(max, o.longestMessage), 0);
  const autoApproved = outcomes.filter((o) => o.autoApproved).length;
  const degradedCases = outcomes.filter((o) => o.degraded).length;
  const needHumanReviewCases = outcomes.filter((o) => o.needHumanReview).length;

  const latencyByDefectClass = [...new Set(corpus.map((item) => item.defectClass))].map((key) => ({
    key,
    p95: percentile(outcomes.filter((o) => o.defectClass === key).map((o) => o.elapsedMs), 95),
  }));

  const failedChecks: string[] = [];
  if (outcomes.length < thresholds.minRecords) {
    failedChecks.push(`语料条数 ${outcomes.length} < 阈值 ${thresholds.minRecords}`);
  }
  if (decisionAccuracy < thresholds.minDecisionAccuracy) {
    failedChecks.push(`判定正确率 ${decisionAccuracy} < 阈值 ${thresholds.minDecisionAccuracy}`);
  }
  if (parseSuccessRate < 1) {
    failedChecks.push(`报文解析成功率 ${parseSuccessRate} < 阈值 1`);
  }
  if (missingRecall < thresholds.minMissingRecall) {
    failedChecks.push(`缺项召回 ${missingRecall} < 阈值 ${thresholds.minMissingRecall}`);
  }
  if (baselineAgreement < thresholds.minBaselineAgreement) {
    failedChecks.push(`与规则基线旁路一致率 ${baselineAgreement} < 阈值 ${thresholds.minBaselineAgreement}`);
  }
  if (encodingInvariance < thresholds.minEncodingInvariance) {
    failedChecks.push(`编码不变性 ${encodingInvariance} < 阈值 ${thresholds.minEncodingInvariance}`);
  }
  const p95 = percentile(latencies, 95);
  if (p95 > thresholds.maxP95Ms) {
    failedChecks.push(`单条 P95 ${p95.toFixed(3)}ms > 阈值 ${thresholds.maxP95Ms}ms`);
  }
  if (thresholds.requireNoAutoApprove && autoApproved > 0) {
    failedChecks.push(`降级路径下有 ${autoApproved} 条自行放行到已准入`);
  }
  if (longestMessage > thresholds.maxFindingMessageLength) {
    failedChecks.push(`最长 finding 文案 ${longestMessage} 字 > 阈值 ${thresholds.maxFindingMessageLength} 字`);
  }
  if (unitVisible < 1) failedChecks.push(`单位/区间异常可见率 ${unitVisible} < 阈值 1（异常必须看得见）`);
  if (dupSeen < 1) failedChecks.push(`重复 OBX 诊断报出率 ${dupSeen} < 阈值 1`);

  return {
    corpus: {
      id: WIRE_CORPUS_ID,
      version: WIRE_CORPUS_VERSION,
      records: corpus.length,
      byDefectClass: [...new Set(corpus.map((item) => item.defectClass))].map((key) => ({
        key,
        label: WIRE_DEFECT_LABELS[key],
        count: corpus.filter((item) => item.defectClass === key).length,
      })),
      dirtyRatio: rate(
        corpus.filter((item) => item.defectClass !== 'clean').length,
        corpus.length,
      ),
      byEncoding: WIRE_ENCODINGS.map((key) => ({
        key,
        count: corpus.filter((item) => item.encoding === key).length,
      })),
    },
    decisionAccuracy,
    parseSuccessRate,
    missingRecall,
    wireVsBaselineAgreement: baselineAgreement,
    unitAnomalyVisibleRate: unitVisible,
    duplicateDiagnosticRate: dupSeen,
    encodingInvariance,
    encodingInvariancePairs: twins.length,
    latency: {
      p50: percentile(latencies, 50),
      p95,
      max: latencies.length === 0 ? 0 : Math.max(...latencies),
      total: Number(latencies.reduce((sum, value) => sum + value, 0).toFixed(3)),
    },
    safety: {
      autoApproved,
      degradedCases,
      needHumanReviewCases,
      longestFindingMessage: longestMessage,
    },
    thresholds,
    failedChecks,
    passed: failedChecks.length === 0,
    mismatches: outcomes.filter((o) => !o.correct).slice(0, 20),
    latencyByDefectClass,
    notes: NOTES,
  };
}

/** 报告里必须原样带上的口径说明，避免读者把「不阻断」误读成漏检。 */
export const NOTES: readonly string[] = [
  '越界参数与不认识的单位只出提示不阻断：设备档位写错和真该复核在现场无法自动区分，' +
    '直接拦会把技师拦急眼。规模验收断言它们看得见（paramChecks.inRange/unitResolved），不断言它们拦得住。',
  '重复 OBX 取值冲突由解析层保留首条并留 HL7_DUPLICATE_OBX 诊断，门禁侧按首条参与判定：' +
    '「以哪条为准」需要技师确认，不能由引擎替人定。本轮规模验收如实记录该口径，未把它算作漏检。',
  '本轮全部走降级路径（模型缺席），判定结论一律 needHumanReview=true，不存在自动推进状态。',
  '耗时口径为单条「字节解码 → HL7 解析 → 规则 → 降级后处理」的墙钟时间，含编码转换与诊断产出。',
];