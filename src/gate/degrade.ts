/**
 * 降级路径：模型不可用时门禁怎么活下来。
 *
 * 为什么要有这一层：判读模型是**旁证**，不是**票子**。端点抖动、超时、返回垃圾 JSON，
 * 在医院超声科的高峰时段是常态而不是事故。如果这时候系统要么罢工、要么偷偷把记录
 * 放过去，两种都是事故：前者科室退回手工，后者出问题没人知道是谁放的。
 *
 * 所以降级的口径是死的：
 * 1. **永不自动放行**。降级只把判定状态压到「待审核」这条**下限**，绝不产出「已准入」。
 *    即使规则层一条缺项都没查出来（本来会走 clear），降级也至少落在「待审核」，
 *    由组长人工确认 —— 模型没说话的时候，没人替它签字。
 * 2. **逐项缺项提示**。模型那一层原本要回答的「组合是否成立」「注释与测量是否自洽」
 *    问不到了，就把它拆成一条条可核对的缺项提示挂回组合车道，让超声医师自己看。
 *    提示只陈述事实（哪项越界、哪项没解析出来），不下诊断结论。
 * 3. **原因码留痕**。每次降级都必须能说清是哪种降级（未配置 / 超时 / 不可达 / 结构不合规 /
 *    规则层自身不一致），以及**该找谁**。没有原因码的降级等于没发生，排障时无从下手。
 *
 * 本文件只负责「怎么降」，不负责「降级率多少、怎么展示」——那是原因码目录与看板的事。
 * 这里的 `DEGRADE_REASON_CODES` 是那份目录的**唯一真源**，两边共用同一份字符串。
 */

import {
  postProcess,
  truncateText,
  type GateDecision,
  type GateEngineContext,
  type GateFinding,
  type GateSeverity,
} from './postprocess';
import { MODEL_OUTCOME_LABELS, type ModelOutcome } from './model-gateway';
import type { ParamCheck, RuleGateResult } from './rules';
import type { AcquisitionTag } from '../inbound/parsers/types';

/** 降级原因码。与看板 / 导出共用同一份字符串，勿在别处另起名。 */
export const DEGRADE_REASON_CODES = [
  'DEGRADE_DISABLED',
  'DEGRADE_TIMEOUT',
  'DEGRADE_UNREACHABLE',
  'DEGRADE_SCHEMA_INVALID',
  'DEGRADE_INCONSISTENT',
] as const;
export type DegradeReasonCode = (typeof DEGRADE_REASON_CODES)[number];

export const DEGRADE_REASON_LABELS: Readonly<Record<DegradeReasonCode, string>> = {
  DEGRADE_DISABLED: '模型判读未启用',
  DEGRADE_TIMEOUT: '模型判读超时',
  DEGRADE_UNREACHABLE: '模型端点不可达',
  DEGRADE_SCHEMA_INVALID: '模型结构化输出不合规',
  DEGRADE_INCONSISTENT: '规则层未给出可用测量事实',
};

/**
 * 每个原因码对应谁去处理。责任边界写在这里，是为了让「降级了」这句话在科室里能落地成
 * 一个具体动作，而不是变成互相猜：超声医师只管补缺项，模型这条线归信息科。
 */
export const DEGRADE_REASON_OWNERS: Readonly<Record<DegradeReasonCode, string>> = {
  DEGRADE_DISABLED: '信息科确认模型端点是否已配置（MODEL_BASE_URL / MODEL_NAME）',
  DEGRADE_TIMEOUT: '信息科排查推理服务负载或调整 MODEL_TIMEOUT_MS',
  DEGRADE_UNREACHABLE: '信息科排查网络与端点地址，确认院内推理服务在跑',
  DEGRADE_SCHEMA_INVALID: '信息科核对端点是否支持 response_format.json_schema',
  DEGRADE_INCONSISTENT: '超声医师确认部位与检查类型是否填写正确',
};

/** 逐项缺项提示的上限，与后处理的车道容量对齐，避免降级把看板刷满。 */
const MAX_ITEM_HINTS = 6;
const MAX_MESSAGE_LENGTH = 160;

/**
 * 模型 outcome → 降级原因码。
 *
 * 注意 `skipped` 与 `not_configured` 归到同一个码：业务上没人关心「是压根没配端点，
 * 还是这次压根没打算调」，只关心「模型判读这一层没参与」。审计元数据里分得开。
 */
export function degradeReasonFor(outcome: ModelOutcome | 'skipped'): DegradeReasonCode | null {
  switch (outcome) {
    case 'ok':
      return null;
    case 'not_configured':
    case 'skipped':
      return 'DEGRADE_DISABLED';
    case 'timeout':
      return 'DEGRADE_TIMEOUT';
    case 'unreachable':
      return 'DEGRADE_UNREACHABLE';
    case 'schema_invalid':
      return 'DEGRADE_SCHEMA_INVALID';
    default:
      return 'DEGRADE_UNREACHABLE';
  }
}

/**
 * 规则层自己也不可信时的额外降级码。
 *
 * 场景：部位填了个表里没有的值，基线档回退成功但一条测量都对不上（没有任何可解析的
 * 数值），此时模型判读即便成功也无从对照。这种「降级叠加降级」要单独记一条，
 * 否则排障时会误以为是模型的问题。
 */
export function inconsistentRuleReason(ruleResult: RuleGateResult): DegradeReasonCode | null {
  if (ruleResult.tierFallback && ruleResult.paramChecks.length === 0) {
    return 'DEGRADE_INCONSISTENT';
  }
  return null;
}

export interface DegradeItemHint {
  /** 稳定码，便于看板按项聚合计数 */
  readonly code: string;
  /** 涉及的采集参数；与字段无关的提示为 null */
  readonly tag: AcquisitionTag | null;
  readonly label: string;
  readonly message: string;
  /** 逐项提示只会提醒，不会阻断；故此处没有 clear */
  readonly severity: Exclude<GateSeverity, 'clear'>;
}

/**
 * 把模型那一层「问不到」的东西拆成逐项提示。
 *
 * 只覆盖规则层已经算出来、但模型本该做交叉印证的三类事实：测量越界、单位没解析出来、
 * 数值不可解析、以及规则层给的提醒项。缺项（哪个 tag 没填）由规则车道自己报，
 * 这里不重复 —— 同一件事在两处出现，会让看板上的计数对不上。
 */
export function degradeItemHints(ruleResult: RuleGateResult): DegradeItemHint[] {
  const hints: DegradeItemHint[] = [];

  for (const check of ruleResult.paramChecks) {
    if (!check.inRange) {
      hints.push({
        code: `DEGRADE_ITEM_OUT_OF_RANGE_${check.tag}`,
        tag: check.tag,
        label: `${check.label}越界`,
        message: truncateText(
          `${check.label}采集 ${check.raw}，参考区间 ${check.min}~${check.max}${check.unitResolved}，请超声医师确认`,
          MAX_MESSAGE_LENGTH,
        ).value,
        severity: 'advisory',
      });
      continue;
    }
    if (!check.unitResolved) {
      hints.push({
        code: `DEGRADE_ITEM_UNIT_UNRESOLVED_${check.tag}`,
        tag: check.tag,
        label: `${check.label}单位未识别`,
        message: truncateText(
          `${check.label}采集 ${check.raw}，单位未解析，参考区间无法核对，请人工确认`,
          MAX_MESSAGE_LENGTH,
        ).value,
        severity: 'advisory',
      });
    }
  }

  ruleResult.advisories.forEach((advisory, index) => {
    hints.push({
      code: `DEGRADE_ITEM_ADVISORY_${index + 1}`,
      tag: null,
      label: '规则层提醒',
      message: truncateText(advisory, MAX_MESSAGE_LENGTH).value,
      severity: 'advisory',
    });
  });

  return hints.slice(0, MAX_ITEM_HINTS);
}

/** 降级说明 finding（挂组合车道，source=degraded）。 */
export function degradationFinding(
  outcome: ModelOutcome | 'skipped',
  ruleResult: RuleGateResult,
  extra: DegradeReasonCode | null = null,
): GateFinding {
  const reason = degradeReasonFor(outcome) ?? 'DEGRADE_DISABLED';
  const code = extra === null ? reason : extra;
  const outcomeLabel = MODEL_OUTCOME_LABELS[outcome as ModelOutcome] ?? '未参与判读';
  return {
    lane: 'combination',
    source: 'degraded',
    code,
    label: DEGRADE_REASON_LABELS[reason],
    message: truncateText(
      `模型判读未参与（${outcomeLabel}），本次按逐项缺项提示处理，状态下限为待审核，需组长人工确认`,
      MAX_MESSAGE_LENGTH,
    ).value,
    severity: 'advisory',
  };
}

/** 逐项提示 → GateFinding，便于与模型车道同构地落到看板 / 导出上。 */
export function hintFindings(hints: readonly DegradeItemHint[]): GateFinding[] {
  return hints.map((hint) => ({
    lane: 'combination',
    source: 'degraded',
    code: hint.code,
    label: hint.label,
    ...(hint.tag === null ? {} : { tag: hint.tag }),
    message: hint.message,
    severity: hint.severity,
  }));
}

/**
 * 降级判定：跑一遍确定性后处理，再把降级痕迹叠上去。
 *
 * 状态口径：postProcess 已经保证「缺项 → 待补、无缺项 → 待审核」。降级在此之上抬不出
 * 「已准入」，也不允许把「待审核」抬成别的。这里显式再钉一次 —— postProcess 未来若被
 * 改动，这条断言会立刻炸，而不是悄悄放行。
 */
export function applyDegradation(args: {
  readonly ruleResult: RuleGateResult;
  readonly context: GateEngineContext;
  readonly outcome: ModelOutcome | 'skipped';
}): GateDecision {
  const { ruleResult, context, outcome } = args;
  const decision = postProcess({
    ruleResult,
    context,
    judge: null,
    modelOutcome: outcome,
    remediation: null,
    remediationOutcome: 'skipped',
  });

  const extra = inconsistentRuleReason(ruleResult);
  const finding = degradationFinding(outcome, ruleResult, extra);
  const hints = hintFindings(degradeItemHints(ruleResult));

  const degraded: GateDecision = {
    ...decision,
    degraded: true,
    combinationFindings: [...decision.combinationFindings, finding, ...hints],
    summary: truncateText(
      `${decision.summary}｜降级：${DEGRADE_REASON_LABELS[finding.code as DegradeReasonCode]}`,
      MAX_MESSAGE_LENGTH,
    ).value,
  };

  assertDegradedNeverApproves(degraded);
  return degraded;
}

/**
 * 责任边界的运行时断言：降级判定**不允许**出现在「已准入」上。
 *
 * 这是本任务最硬的一条纪律，写成函数而不是注释，是因为它要能在测试里被直接调用，
 * 也因为 postProcess / 状态机将来任何人改动时，这里都会立刻炸出来。
 */
export function assertDegradedNeverApproves(decision: GateDecision): void {
  if ((decision.nextState as string) === '已准入') {
    throw new Error(
      '[GATE_DEGRADED_AUTO_APPROVE_BLOCKED] 降级判定不得推进到「已准入」；模型未参与时只能停在待审核或待补',
    );
  }
  if (decision.degraded && !decision.needHumanReview) {
    throw new Error('[GATE_DEGRADED_REVIEW_REQUIRED] 降级判定必须保留人工复核标记');
  }
}

export interface DegradationReportEntry {
  readonly recordKey: string;
  readonly outcome: ModelOutcome | 'skipped';
  readonly reasonCodes: readonly DegradeReasonCode[];
  readonly nextState: string;
  readonly owner: string;
  readonly hintCount: number;
}

/**
 * 降级台账：给排障用的「谁、因为什么、被谁接手」。
 *
 * 只留可复现的事实：记录键、原因码、落到的状态、提示条数与责任方。**不**留患者可识别
 * 字段，也不留端点地址 —— 这张表是要能直接贴进工单的。
 */
export function degradationReport(decisions: readonly GateDecision[]): DegradationReportEntry[] {
  return decisions
    .filter((decision) => decision.degraded)
    .map((decision) => {
      const codes = decision.combinationFindings
        .filter((f) => f.source === 'degraded')
        .map((f) => f.code)
        .filter((code): code is DegradeReasonCode =>
          (DEGRADE_REASON_CODES as readonly string[]).includes(code),
        );
      const reasonCodes: DegradeReasonCode[] = codes.length > 0 ? codes : ['DEGRADE_DISABLED'];
      return {
        recordKey: decision.recordKey,
        outcome: decision.modelOutcome,
        reasonCodes,
        nextState: decision.nextState as string,
        owner: DEGRADE_REASON_OWNERS[reasonCodes[0] as DegradeReasonCode],
        hintCount: decision.combinationFindings.filter(
          (f) => f.source === 'degraded' && f.code.startsWith('DEGRADE_ITEM_'),
        ).length,
      };
    });
}

/** 便捷读取：测量检查里单位没解析出来的项，导出与看板共用。 */
export function unresolvedUnitChecks(ruleResult: RuleGateResult): ParamCheck[] {
  return ruleResult.paramChecks.filter((check) => !check.unitResolved);
}
