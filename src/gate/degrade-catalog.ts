/**
 * 降级原因码字典：把 `degrade.ts` 里的五个原因码变成**组长一眼看得懂**的一行卡片。
 *
 * 为什么要有这一层（`degrade.ts` 的文件头已经把分工划死了）：
 *   - `degrade.ts` 负责「怎么降」——判定、逐项提示、状态下限。
 *   - 本文件负责「降的是什么、归谁、卡片长什么样」——目录、卡片字段、看板/导出的措辞。
 *   两边共用 `DEGRADE_REASON_CODES` 同一份字符串，**不在此处另起名**。
 *
 * 这一层最要紧的一件事，是让「降级」在界面上和「模型判读过」**长得不一样**：
 * 降级记录必须显式标黄、标上「模型未参与判定，仅规则层缺项」，而不是混进模型判读的
 * 正常卡片里。否则组长会把「模型没说话、只按规则查了缺项」误读成「模型看过、没问题」，
 * 那是本项目最危险的一种误读。
 */

import {
  DEGRADE_REASON_CODES,
  DEGRADE_REASON_LABELS,
  DEGRADE_REASON_OWNERS,
  degradeReasonFor,
  inconsistentRuleReason,
  type DegradeReasonCode,
} from './degrade.js';
import type { GateDecision } from './postprocess.js';
import type { ModelOutcome } from './model-gateway.js';
import type { RuleGateResult } from './rules.js';

/**
 * 界面上必须原样出现的免责句。
 *
 * 写在这里而不是散落在看板文案里，是为了让看板、导出、README、测试断言引用**同一个字符串**；
 * 改一次就全改，不会出现看板说「仅规则层缺项」而导出说「模型未参与」的分裂口径。
 */
export const DEGRADE_DISCLAIMER = '模型未参与判定，仅规则层缺项';

/** 逐项缺项提示在 finding 上的前缀，与 `degrade.ts` 生成码时保持一致。 */
export const DEGRADE_ITEM_CODE_PREFIX = 'DEGRADE_ITEM_';

export interface DegradeReasonEntry {
  readonly code: DegradeReasonCode;
  /** 卡片主标题：这是什么。 */
  readonly label: string;
  /** 卡片副标题：现场会看到什么现象。 */
  readonly symptom: string;
  /** 处理指引：第一步该做什么（与 `degrade.ts` 的责任方口径同源，不打架）。 */
  readonly action: string;
  /** 责任方完整描述，直接贴工单。 */
  readonly owner: string;
  /** 卡片徽标文字。 */
  readonly badgeText: string;
  /** 徽标色值（黄底深字），与正常判读卡片（灰/绿）明确区分。 */
  readonly tint: { readonly bg: string; readonly fg: string; readonly border: string };
  /** 该原因码由哪些模型 outcome 触发；DEGRADE_INCONSISTENT 为规则层自触发，故为空。 */
  readonly originOutcomes: readonly (ModelOutcome | 'skipped')[];
  /** 是否算作「模型未参与」——恒为 true，保留为字段是为了卡片渲染时不必再判一次。 */
  readonly modelParticipated: false;
}

/**
 * 五类降级字典。
 *
 * `originOutcomes` 是给排障用的反查表：拿到模型调用日志里的 outcome，就知道该落到哪个码，
 * 不必再猜（「超时」和「不可达」在现场听起来像一回事，实际责任方向不同）。
 */
export const DEGRADE_REASON_CATALOG: Readonly<Record<DegradeReasonCode, DegradeReasonEntry>> = {
  DEGRADE_DISABLED: {
    code: 'DEGRADE_DISABLED',
    label: DEGRADE_REASON_LABELS.DEGRADE_DISABLED,
    symptom: '本次未产生模型判读调用，卡片缺少模型交叉印证一栏',
    action: '确认院内判读端点是否已配置后重启编排，或按科室要求接受纯规则层判定',
    owner: DEGRADE_REASON_OWNERS.DEGRADE_DISABLED,
    badgeText: '降级·模型未启用',
    tint: { bg: '#FFF4CC', fg: '#7A4B00', border: '#E0A800' },
    originOutcomes: ['not_configured', 'skipped'],
    modelParticipated: false,
  },
  DEGRADE_TIMEOUT: {
    code: 'DEGRADE_TIMEOUT',
    label: DEGRADE_REASON_LABELS.DEGRADE_TIMEOUT,
    symptom: '模型调用已发出但超出 MODEL_TIMEOUT_MS，判读结论未回来',
    action: '先按规则层缺项处理本次采集，同时排查推理服务负载',
    owner: DEGRADE_REASON_OWNERS.DEGRADE_TIMEOUT,
    badgeText: '降级·模型超时',
    tint: { bg: '#FFF4CC', fg: '#7A4B00', border: '#E0A800' },
    originOutcomes: ['timeout'],
    modelParticipated: false,
  },
  DEGRADE_UNREACHABLE: {
    code: 'DEGRADE_UNREACHABLE',
    label: DEGRADE_REASON_LABELS.DEGRADE_UNREACHABLE,
    symptom: '模型端点连接失败，无响应或被拒绝',
    action: '先按规则层缺项处理本次采集，同时排查网络与端点地址',
    owner: DEGRADE_REASON_OWNERS.DEGRADE_UNREACHABLE,
    badgeText: '降级·端点不可达',
    tint: { bg: '#FFF4CC', fg: '#7A4B00', border: '#E0A800' },
    originOutcomes: ['unreachable'],
    modelParticipated: false,
  },
  DEGRADE_SCHEMA_INVALID: {
    code: 'DEGRADE_SCHEMA_INVALID',
    label: DEGRADE_REASON_LABELS.DEGRADE_SCHEMA_INVALID,
    symptom: '模型有返回，但结构化字段缺失或不合规，结论不可用',
    action: '先按规则层缺项处理本次采集，同时核对端点结构化输出能力',
    owner: DEGRADE_REASON_OWNERS.DEGRADE_SCHEMA_INVALID,
    badgeText: '降级·输出不合规',
    tint: { bg: '#FFF4CC', fg: '#7A4B00', border: '#E0A800' },
    originOutcomes: ['schema_invalid'],
    modelParticipated: false,
  },
  DEGRADE_INCONSISTENT: {
    code: 'DEGRADE_INCONSISTENT',
    label: DEGRADE_REASON_LABELS.DEGRADE_INCONSISTENT,
    symptom: '规则层基线档回退后没有解析出任何测量事实，无从核对',
    action: '由超声医师核对部位与检查类型填写是否正确后重跑判定',
    owner: DEGRADE_REASON_OWNERS.DEGRADE_INCONSISTENT,
    badgeText: '降级·规则层不一致',
    tint: { bg: '#FFF4CC', fg: '#7A4B00', border: '#E0A800' },
    originOutcomes: [],
    modelParticipated: false,
  },
};

/** 正常判读（非降级）卡片的中性色，与降级黄明确区分。 */
export const JUDGEMENT_TINT = { bg: '#F2F4F7', fg: '#1F2933', border: '#C8CED6' } as const;

export function isDegradeReasonCode(value: unknown): value is DegradeReasonCode {
  return typeof value === 'string' && (DEGRADE_REASON_CODES as readonly string[]).includes(value);
}

/** 查字典；非原因码返回 null（调用方多半在处理外部输入，不能直接抛）。 */
export function degradeReasonEntry(code: unknown): DegradeReasonEntry | null {
  return isDegradeReasonCode(code) ? DEGRADE_REASON_CATALOG[code] : null;
}

/**
 * 本次降级的主原因码。
 *
 * 口径：先看模型 outcome（**即使 `ok`，规则层自身不一致时仍算降级**），再叠加规则层
 * 不一致。规则层不一致优先——它是更靠前、更该先修的那条。
 */
export function primaryDegradeReason(args: {
  readonly outcome: ModelOutcome | 'skipped';
  readonly ruleResult: RuleGateResult;
}): DegradeReasonCode {
  return inconsistentRuleReason(args.ruleResult) ?? degradeReasonFor(args.outcome) ?? 'DEGRADE_DISABLED';
}

/**
 * 从判定结果上取出全部降级原因码（可能有规则层不一致叠加在模型降级之上）。
 *
 * 只认 `source === 'degraded'` 且属于五类原因码的 finding；逐项提示（DEGRADE_ITEM_*）
 * 不算原因码，它们是现象不是原因。
 */
export function reasonCodesOf(decision: GateDecision): DegradeReasonCode[] {
  const codes = decision.combinationFindings
    .filter((f) => f.source === 'degraded')
    .map((f) => f.code)
    .filter(isDegradeReasonCode);
  return codes.length > 0 ? codes : decision.degraded ? ['DEGRADE_DISABLED'] : [];
}

/** 逐项缺项提示条数（看板/导出共用，与 `degradationReport` 的 hintCount 同口径）。 */
export function degradeHintCount(decision: GateDecision): number {
  return decision.combinationFindings.filter(
    (f) => f.source === 'degraded' && f.code.startsWith(DEGRADE_ITEM_CODE_PREFIX),
  ).length;
}

/** 判定来源口径：降级 = 纯规则层；非降级 = 模型判读 + 规则层。导出与看板据此分列。 */
export function judgementSourceOf(decision: GateDecision): '规则层（模型未参与）' | '模型判读 + 规则层' {
  return decision.degraded ? '规则层（模型未参与）' : '模型判读 + 规则层';
}