/**
 * 规则 ∪ 模型冲突消解、严重度分级与结论可解释性（Task 29）。
 *
 * 一句话：**当规则与模型说法不一致时，本模块把「谁说了算、这次怎么处置、
 * 凭什么这么说」三件事写成一张可查的表，而不是让模型最后一个说话的人赢。**
 *
 * 为什么不能「谁后说谁算数」（现场真的吵过这件事）：
 * 技师看到模型说「参数齐备」，而规则层已经报出「缺体位注释」，第一反应是
 * 「到底哪个是真的」；组长被叫过来以后还要再问一句「你凭什么这么说」。
 * 没有一张表，两个人就得在群里来回问，看板上那条卡片始终没人敢点确认。
 *
 * 三条口径（本模块的全部判断都从这三行推出来）：
 * 1. **逐 tag 事实以规则层为准**。必填、区间、时窗这类能从设备回传值当场算出来的
 *    事实在 `rules.ts` 里，模型看不到也不该推翻；模型判读的定位是**跨字段组合**。
 *    → 规则判缺而模型称通过：**以规则为准**，缺项照旧阻断。
 * 2. **模型判缺而规则通过 → 不阻断，但要人看**。模型看到的是组合语义（取景对不对、
 *    体位注释与申请部位是不是一回事），规则层没有也不该有这种判断。此时采信模型
 *    会把一次正常采集推成重采；忽略模型又等于白花钱调了一次。折中是**升级严重度、
 *    强制进人工复核**，阻断与否仍由组长点。
 * 3. **两者都判通过也不自动放行**。模型判读是草稿，规则通过也只是「不缺项」，
 *    两者一致**不等于**可以准入；放行只能由组长确认（`approveAdmission`）。
 *
 * 「强制进待审核」为什么在缺项存在时落成「待补」：状态机里 `待补` 排在 `待审核`
 * 之前（`db/schema.ts` 的 `CAPTURE_STATES`），含义是「还有活没干完，不该进审核队列」。
 * 缺项没补齐就送去组长审核，等于把没做完的活推给别人。所以冲突消解一律**取更严的
 * 一侧**：模型称通过而规则判缺时，冲突要求的人工闸门是「待审核」，但最终状态按
 * 规则取「待补」——人工闸门只会更严，绝不会更松（`resolveConflicts` 里
 * `stricterState` 是唯一的状态合成出口）。
 *
 * 结论可解释性：每条 finding 带 `evidence`（触发它的字段名 + 实际取值 + 期望值），
 * 让组长在卡片上直接核对，而不是回头翻报文。**只记设备回传的字段与取值**，
 * 不记患者可识别字段（见 `engine.ts` 文件头硬纪律 4）。
 * 模型条目如果指不出具体字段，evidence 为空并标 `evidenceResolved: false`——
 * **宁可承认说不出依据，也不替模型编一个字段名**。
 */

import type { CaptureState } from '../domain/state-machine';
import { ACQUISITION_TAGS, ACQUISITION_TAG_LABELS, type AcquisitionTag } from '../inbound/parsers/types';
import type { GateEngineContext, GateFinding, GateSeverity } from './postprocess';
import type { RuleGateResult } from './rules';
import type { JudgeCaptureResult } from './schema';

/* ── 1. 冲突分类与口径表 ───────────────────────────────────────────────── */

/**
 * 三类冲突。**只有**规则层与模型都给出了结论、且结论方向相反或都是「通过」时才成冲突；
 * 模型未配置 / 超时 / 结构不合规属降级，**不是**冲突（那叫「没判」，不叫「判得不一样」）。
 */
export const GATE_CONFLICT_CLASSES = [
  /** 规则判缺（阻断）而模型称通过 */
  'rule_blocks_model_passes',
  /** 规则通过而模型判缺 */
  'rule_passes_model_blocks',
  /** 规则与模型都称通过 */
  'both_pass',
] as const;
export type GateConflictClass = (typeof GATE_CONFLICT_CLASSES)[number];

/** 谁说了算。`rule` = 规则层权威；`human` = 两边都不能拍板，只能交组长。 */
export type GateConflictAuthority = 'rule' | 'human';

/** 冲突对结论严重度的影响。 */
export type GateSeverityAction =
  /** 严重度照旧（规则判缺本来就是 blocking），只是把「模型说通过」这条压下去 */
  | 'hold'
  /** 严重度上调一级（clear → advisory），结论不得停在「齐备」 */
  | 'escalate'
  /** 严重度不变，但强制人工确认，不确认不放行 */
  | 'confirm-only';

/** 冲突强制落到的**最低**人工闸门；实际状态取它与规则结论中更严的一侧。 */
export type GateForcedNextState = Exclude<CaptureState, '已准入'>;

export interface GateConflictPolicy {
  readonly conflictClass: GateConflictClass;
  readonly label: string;
  readonly authority: GateConflictAuthority;
  readonly severityAction: GateSeverityAction;
  readonly forcedNextState: GateForcedNextState;
  /** 一句话口径，直接给组长看 */
  readonly rule: string;
}

/**
 * 冲突消解规则表。三行就是全部策略，改口径只改这张表，不改判定流程。
 *
 * 第一行 `forcedNextState` 写的是**人工闸门**（待审核），实际落库状态由
 * `stricterState` 与规则结论合成：规则判缺时落「待补」，缺项补齐复提后才轮到审核。
 */
export const GATE_CONFLICT_POLICIES: readonly GateConflictPolicy[] = [
  {
    conflictClass: 'rule_blocks_model_passes',
    label: '规则判缺 · 模型称通过',
    authority: 'rule',
    severityAction: 'hold',
    forcedNextState: '待审核',
    rule: '以规则为准：必填项缺失是逐 tag 事实，模型无权推翻；缺项照旧阻断，模型那句「通过」不作数',
  },
  {
    conflictClass: 'rule_passes_model_blocks',
    label: '规则通过 · 模型判缺',
    authority: 'human',
    severityAction: 'escalate',
    forcedNextState: '待审核',
    rule: '记为待人工复核：规则层不判组合语义，采信模型会误推重采、忽略模型等于白调一次；严重度上调一级，由组长决定是否重采',
  },
  {
    conflictClass: 'both_pass',
    label: '规则与模型均通过',
    authority: 'human',
    severityAction: 'confirm-only',
    forcedNextState: '待审核',
    rule: '仍进待审核：模型判读是草稿、规则通过只说明不缺项，两者一致也不构成自动放行',
  },
];

export const GATE_CONFLICT_LABELS: Readonly<Record<GateConflictClass, string>> = {
  rule_blocks_model_passes: '规则判缺 · 模型称通过',
  rule_passes_model_blocks: '规则通过 · 模型判缺',
  both_pass: '规则与模型均通过',
};

export const GATE_AUTHORITY_LABELS: Readonly<Record<GateConflictAuthority, string>> = {
  rule: '以规则层为准',
  human: '交组长人工判定',
};

export const GATE_SEVERITY_ACTION_LABELS: Readonly<Record<GateSeverityAction, string>> = {
  hold: '严重度不变（规则判缺已阻断）',
  escalate: '严重度上调一级',
  'confirm-only': '严重度不变，强制人工确认',
};

function policyOf(conflictClass: GateConflictClass): GateConflictPolicy {
  const found = GATE_CONFLICT_POLICIES.find((p) => p.conflictClass === conflictClass);
  /* istanbul ignore next —— 三类全覆盖，缺一条属于表被改坏了 */
  if (found === undefined) throw new Error(`[CONFLICT_POLICY_MISSING] 冲突口径表缺少 ${conflictClass}`);
  return found;
}

/* ── 2. 可解释性：触发字段与取值 ───────────────────────────────────────── */

/**
 * 一条证据 = 一个字段 + 它此刻的实际取值 + 期望值（能算出才算）。
 *
 * 刻意只有这三项：再多就会变成把整段报文抄进看板，而看板是用来核对结论的，
 * 不是用来复现报文的。`expected` 允许缺省——「缺体位注释」这类事实没有区间可写。
 */
export interface GateEvidence {
  /** 院内叫法的字段名，如「深度」「危急级别」 */
  readonly field: string;
  /** 设备/申请单此刻的实际取值；缺项写「（未回传）」 */
  readonly value: string;
  /** 期望值或区间；算不出来时省略 */
  readonly expected?: string;
  readonly source: 'rule' | 'model';
}

const MISSING_VALUE = '（未回传）';

function paramValueText(param: { value: string | null; unit: string | null } | undefined): string {
  if (param === undefined || param.value === null || param.value.trim() === '') return MISSING_VALUE;
  const unit = param.unit === null ? '' : param.unit.trim();
  return unit === '' ? param.value.trim() : `${param.value.trim()}${unit}`;
}

/**
 * 规则层证据：缺项取「该字段此刻是什么」，越界项取「实测值 + 有效区间」。
 *
 * 缺项的实际取值要从 `context.params` 回读——`RuleMissingItem` 只带 tag 与文案，
 * 不带设备回传的原值（规则层判定时看的正是这份 context，所以两边对得上）。
 */
export function buildRuleEvidence(
  result: RuleGateResult,
  context: GateEngineContext,
): GateEvidence[] {
  const out: GateEvidence[] = [];
  for (const item of result.missing) {
    if (item.tag !== null) {
      out.push({
        field: item.label,
        value: paramValueText(context.params[item.tag]),
        expected: '必填且需落在档位区间内',
        source: 'rule',
    });
      continue;
    }
    out.push({ field: item.label, value: MISSING_VALUE, expected: '必填', source: 'rule' });
  }
  for (const check of result.paramChecks) {
    if (check.inRange) continue;
    out.push({
      field: check.label,
      value: `${check.raw}${check.unit ?? ''}`,
      expected: `${check.min}~${check.max}${check.unit ?? ''}（容差 ${check.tolerance}）`,
      source: 'rule',
    });
  }
  return out;
}

/** 从一句话里认出它说的是哪个采集项：tag 名、院内叫法、OBX 原文标识都算。 */
function matchTags(text: string): AcquisitionTag[] {
  const upper = text.toUpperCase();
  return ACQUISITION_TAGS.filter((tag) => upper.includes(tag) || upper.includes(ACQUISITION_TAG_LABELS[tag]));
}

/**
 * 模型条目的证据归属：认出它说的是哪个采集项，就附上那个字段的实测值与档位区间；
 * **认不出就返回空数组**（调用方标 `evidenceResolved: false`）。
 *
 * 刻意不做模糊匹配：宁可让组长看到「模型未指明字段」，也不要替模型猜一个字段名——
 * 猜错的依据比没有依据更坏，它会被当成已核过的结论采信。
 */
export function attributeModelEvidence(
  finding: Pick<GateFinding, 'code' | 'message'>,
  context: GateEngineContext,
): GateEvidence[] {
  const out: GateEvidence[] = [];
  for (const tag of matchTags(`${finding.code} ${finding.message}`)) {
    const param = context.params[tag];
    const numeric = param?.numeric ?? null;
    const unit = param?.unit ?? '';
    out.push({
      field: ACQUISITION_TAG_LABELS[tag],
      value: paramValueText(param),
      ...(numeric !== null ? { expected: `实测 ${numeric}${unit}` } : {}),
      source: 'model',
    });
  }
  return out;
}

/** 给一条 finding 补上证据；认不出依据时显式标 `evidenceResolved: false`。 */
export function withEvidence(
  finding: GateFinding,
  context: GateEngineContext,
): GateFinding & { readonly evidence: readonly GateEvidence[]; readonly evidenceResolved: boolean } {
  const evidence = finding.source === 'model'
    ? attributeModelEvidence(finding, context)
    : evidenceForRuleFinding(finding, context);
  return { ...finding, evidence, evidenceResolved: evidence.length > 0 };
}

/** 规则层 finding 的证据：优先取缺项本身，其次按 tag 找对应实测值。 */
function evidenceForRuleFinding(finding: GateFinding, context: GateEngineContext): GateEvidence[] {
  const tag = finding.tag ?? matchTags(`${finding.code} ${finding.message}`)[0] ?? null;
  if (tag === null) return [];
  return [
    {
      field: ACQUISITION_TAG_LABELS[tag],
      value: paramValueText(context.params[tag]),
      expected: '必填且需落在档位区间内',
      source: 'rule',
    },
  ];
}

/* ── 3. 严重度 → 看板颜色 / 泳道归属 ────────────────────────────────────── */

export type GateSeverityLane = 'blocking' | 'advisory' | 'confirm';

export interface GateSeverityVisual {
  readonly severity: GateSeverity;
  /** 看板卡片上的判定口径标签：阻断 / 提示 / 放行待确认 */
  readonly displayLabel: string;
  /** 卡片归属的队列：阻断队列 / 提示队列 / 待确认队列 */
  readonly lane: GateSeverityLane;
  readonly laneLabel: string;
  readonly badge: string;
  /** 主色（文字 / 关键数字），浅底上可读 */
  readonly color: string;
  /** 卡片底色 */
  readonly background: string;
  /** 卡片描边 */
  readonly border: string;
  /** 给组长的一句话：这个颜色意味着什么、能不能点确认 */
  readonly hint: string;
}

/**
 * 严重度 → 看板映射。色值直接给前端用，避免每个页面各挑一次颜色。
 *
 * 三档对应现场三种处置，**第三档不是「绿灯放行」**：齐备只说明不缺项，
 * 放行仍要组长点确认，所以用的是蓝（待确认）而不是绿（已通过）。
 * 看板若把「齐备」画成绿色，技师会以为系统已经放行了。
 */
export const GATE_SEVERITY_VISUALS: Readonly<Record<GateSeverity, GateSeverityVisual>> = {
  blocking: {
    severity: 'blocking',
    displayLabel: '阻断',
    lane: 'blocking',
    laneLabel: '阻断队列',
    badge: '阻断',
    color: '#B42318',
    background: '#FEF3F2',
    border: '#FDA29B',
    hint: '有缺项或时窗说不通，补齐后重提；不要送组长审核',
  },
  advisory: {
    severity: 'advisory',
    displayLabel: '提示',
    lane: 'advisory',
    laneLabel: '提示队列',
    badge: '待复核',
    color: '#B54708',
    background: '#FFFAEB',
    border: '#FEC84B',
    hint: '缺项齐备但有需人判断的判读提示，转组长审核',
  },
  clear: {
    severity: 'clear',
    displayLabel: '放行待确认',
    lane: 'confirm',
    laneLabel: '待确认队列',
    badge: '待确认',
    color: '#175CD3',
    background: '#EFF8FF',
    border: '#B2DDFF',
    hint: '缺项齐备且无判读提示，仍需组长确认后才准入',
  },
};

export function severityVisualFor(severity: GateSeverity): GateSeverityVisual {
  return GATE_SEVERITY_VISUALS[severity];
}

/* ── 4. 冲突识别与消解 ─────────────────────────────────────────────────── */

/** 规则层是否阻断（缺项 / 采集早于开单 / 超出时窗）。 */
export function ruleBlocks(result: RuleGateResult): boolean {
  return result.missing.length > 0 || result.hasBlocking;
}

/**
 * 模型是否给出了可用结论。
 *
 * `modelOutcome !== 'ok'` 一律算「没判」：降级下的 verdict 是被压平的，
 * 拿它跟规则比大小会得出「模型也这么说」的假象。
 */
function modelVerdict(judge: JudgeCaptureResult | null, modelOutcome: string): JudgeCaptureResult['verdict'] | null {
  if (judge === null || modelOutcome !== 'ok') return null;
  return judge.verdict;
}

/**
 * 判定这属于哪一类冲突；不是冲突返回 null。
 *
 * 只有「规则有结论 ∧ 模型有结论」才进入冲突表——模型未配置、超时、返回结构不合规
 * 属降级，那条路已经在 `postprocess.ts` 里以 `GATE_MODEL_DEGRADED` 留痕，
 * 再按冲突处理会把「没判」说成「判得不一样」。
 */
export function classifyConflict(args: {
  readonly ruleResult: RuleGateResult;
  readonly judge: JudgeCaptureResult | null;
  readonly modelOutcome: string;
}): GateConflictClass | null {
  const verdict = modelVerdict(args.judge, args.modelOutcome);
  if (verdict === null) return null;
  const blocked = ruleBlocks(args.ruleResult);
  if (blocked && verdict === 'pass') return 'rule_blocks_model_passes';
  if (!blocked && verdict === 'fail') return 'rule_passes_model_blocks';
  if (!blocked && verdict === 'pass') return 'both_pass';
  return null; // 规则通过 + 模型 hold：不矛盾，各自都说了「要人看」
}

export interface GateConflict {
  readonly conflictClass: GateConflictClass;
  readonly label: string;
  readonly authority: GateConflictAuthority;
  readonly authorityLabel: string;
  readonly severityAction: GateSeverityAction;
  readonly severityActionLabel: string;
  /** 冲突要求的人工闸门；实际落库状态取它与规则结论中更严的一侧 */
  readonly forcedNextState: GateForcedNextState;
  readonly rule: string;
  readonly ruleCodes: readonly string[];
  readonly modelCodes: readonly string[];
  readonly modelVerdict: JudgeCaptureResult['verdict'];
  readonly severityBefore: GateSeverity;
  readonly severityAfter: GateSeverity;
  readonly evidence: readonly GateEvidence[];
}

export interface GateConflictResolution {
  readonly conflicts: readonly GateConflict[];
  /** 是否必须人工确认（恒为 true——本模块不存在任何自动放行分支） */
  readonly forcedReview: true;
  /** 严重度上调一级（clear → advisory）；其余情况为 null */
  readonly escalatedFrom: GateSeverity | null;
  /** 严重度取值 */
  readonly severity: GateSeverity;
  /** 与规则结论合成后的、真正要落的状态 */
  readonly nextState: GateForcedNextState;
}

/** 严重度上调一级：clear → advisory（advisory / blocking 不再往上加档）。 */
function escalateSeverity(severity: GateSeverity): GateSeverity {
  return severity === 'clear' ? 'advisory' : severity;
}

/**
 * 状态合成出口：取更严的一侧。
 *
 * 「更严」= 在 `CAPTURE_STATES` 里更靠前（`待补` 早于 `待审核`）：还有活没干完的
 * 采集不该先进审核队列。两边相同时取前者。
 */
export function stricterState(
  a: GateForcedNextState,
  b: GateForcedNextState,
): GateForcedNextState {
  const order: readonly GateForcedNextState[] = ['待补', '待审核'];
  return order.indexOf(a) <= order.indexOf(b) ? a : b;
}

/**
 * 冲突消解主入口：识别冲突 → 查口径表 → 调严重度 → 合成状态 → 附上依据。
 *
 * `severityBefore` 是冲突消解**之前**的严重度（由 `postProcess` 传入），
 * 结论里两个都留着：飞检复算时要能看出「这条原本齐备，因为模型判缺被升成提示」。
 */
export function resolveConflicts(args: {
  readonly ruleResult: RuleGateResult;
  readonly judge: JudgeCaptureResult | null;
  readonly modelOutcome: string;
  readonly severityBefore: GateSeverity;
  /** 规则层算出来的落库状态（缺项 → 待补，否则待审核） */
  readonly ruleNextState: GateForcedNextState;
  /** 参数矩阵：给规则层证据回读设备回传原值 */
  readonly context: GateEngineContext;
}): GateConflictResolution {
  const conflictClass = classifyConflict(args);
  if (conflictClass === null) {
    return {
      conflicts: [],
      forcedReview: true,
      escalatedFrom: null,
      severity: args.severityBefore,
      nextState: args.ruleNextState,
    };
  }

  const policy = policyOf(conflictClass);
  const severityAfter = policy.severityAction === 'escalate'
    ? escalateSeverity(args.severityBefore)
    : args.severityBefore;
  const nextState = stricterState(policy.forcedNextState, args.ruleNextState);
  const modelVerdictValue = modelVerdict(args.judge, args.modelOutcome) as JudgeCaptureResult['verdict'];

  return {
    conflicts: [
      {
        conflictClass,
        label: GATE_CONFLICT_LABELS[conflictClass],
        authority: policy.authority,
        authorityLabel: GATE_AUTHORITY_LABELS[policy.authority],
        severityAction: policy.severityAction,
        severityActionLabel: GATE_SEVERITY_ACTION_LABELS[policy.severityAction],
        forcedNextState: policy.forcedNextState,
        rule: policy.rule,
        ruleCodes: [...args.ruleResult.reasonCodes],
        modelCodes: (args.judge?.reasons ?? []).map((r) => r.code.trim()).filter((c) => c !== ''),
        modelVerdict: modelVerdictValue,
        severityBefore: args.severityBefore,
        severityAfter,
        evidence: buildRuleEvidence(args.ruleResult, args.context),
      },
    ],
    forcedReview: true,
    escalatedFrom: severityAfter === args.severityBefore ? null : args.severityBefore,
    severity: severityAfter,
    // 模型永不自动放行：nextState 的类型是 Exclude<CaptureState,'已准入'>，
    // 且唯一出口 stricterState 的入参同样排除它——「已准入」在这条路径上不可表达。
    nextState,
  };
}