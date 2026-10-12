/**
 * 自由文本注释的**双轨**语义一致 / 冲突判定。
 *
 * 现场问题一句话说得清：申请单写「胆囊」，技师在工作站自由文本里写「肝下缘可见」
 * 或者干脆只写「常规」。前者在机器眼里是部位对不上，后者在机器眼里是——
 * 其实什么都不是，因为「常规」不承载任何部位信息。
 *
 * 为什么要两条轨：
 * - **规则关键词轨（确定性）**：命中**明确冲突词表**（如「非本次」「改侧」「取消」）
 *   直接判冲突，**不等模型**。模型端点挂了、超时、返回垃圾，冲突照样报得出来。
 * - **模型语义轨**：处理「肝下缘可见」这类换一种说法仍然是同一部位的情形，
 *   以及「肝下缘可见」对「胆囊」这种隐含冲突。规则认不出、模型认得出。
 *
 * 三条硬纪律（与 `postprocess.ts` / `conflict.ts` 一致）：
 * 1. **模糊不等于一致**。只写「常规」这类不承载部位信息的文本，结论是第四态
 *    `vague`（说不清），不是 `consistent`。模型说一致也救不回来——这正是
 *    「模型 + 规则双轨」存在的意义：任何一轨含糊，最终结论最高只到需人工看一眼。
 * 2. **双轨不一致一律升级**：结论按 `conflict` 记，强制 `forcedNextState='待审核'`，
 *    绝不因为「模型说没事」就放行。合成只走 `stricterState`，出口天然不含「已准入」。
 * 3. **不给诊断、不给治疗建议**。本模块只回答「注释与申请部位对不对得上」，
 *    不解释影像所见、不猜病变。`vague` / `conflict` 都要求医务人员人工复核。
 *
 * 原因码统一走 `ANNOTATION_` 前缀：`postprocess.ts` 的 `isAnnotationCode` 会把它们
 * 归到既有的「注释一致性」泳道，本模块因此**不需要**改动判定引擎的泳道路由。
 */

import type { GateForcedNextState } from './conflict';
import { stricterState } from './conflict';
import type { GateFinding } from './postprocess';
import type { JudgeCaptureResult, JudgeReason } from './schema';

// ---------------------------------------------------------------------------
// 结论取值：四态，而不是两态
// ---------------------------------------------------------------------------

/**
 * 注释一致性四态。
 *
 * `vague`（说不清）与 `no_evidence`（没材料）都**不是** `consistent`：前者是文本
 * 有但没信息量，后者是压根没给注释位。两者都只能推出「需人工看一眼」。
 */
export const ANNOTATION_CONSISTENCIES = ['consistent', 'conflict', 'vague', 'no_evidence'] as const;
export type AnnotationConsistency = (typeof ANNOTATION_CONSISTENCIES)[number];

export const ANNOTATION_CONSISTENCY_LABELS: Readonly<Record<AnnotationConsistency, string>> = {
  consistent: '与申请部位一致',
  conflict: '与申请部位冲突',
  vague: '表述含糊，说不清部位',
  no_evidence: '无可比对的注释',
};

export const ANNOTATION_REASON_CODES = [
  'ANNOTATION_RULE_CONFLICT',
  'ANNOTATION_RULE_VAGUE',
  'ANNOTATION_RULE_CONSISTENT',
  'ANNOTATION_RULE_BODYPART_UNMAPPED',
  'ANNOTATION_MODEL_CONFLICT',
  'ANNOTATION_MODEL_VAGUE',
  'ANNOTATION_MODEL_CONSISTENT',
  'ANNOTATION_TRACK_DISAGREE',
  'ANNOTATION_POSITION_NOTE_MISSING',
  'ANNOTATION_ORDER_BODYPART_MISSING',
] as const;
export type AnnotationReasonCode = (typeof ANNOTATION_REASON_CODES)[number];

/**
 * 原因码 → 语义一致性档位的**单源对照表**，供落库之后**只读复述**（看板详情、导出）用。
 *
 * 为什么需要它：一致性结论只活在判定当时的 `AnnotationDecision` 里，**不单独落库**。
 * 事后从 `gate_decision` / `audit_event` 取回的只有原因码与消息，而组长点开详情时
 * 要回答的恰恰是「这条注释到底算一致还是冲突」。缺了这张表，看板就只能把
 * `ANNOTATION_RULE_CONFLICT` 这种机器码原样丢给非技术岗看。
 *
 * **`null` 的含义是「不能反推」，不是「没查到」**：模型轨在「没给出注释依据」与
 * 「判为与申请部位一致」两种情形下共用 `ANNOTATION_MODEL_CONSISTENT`
 * （见 `evaluateModelAnnotation` 的两处 `no_evidence` 分支）。遇到它必须明说
 * 「需回看判读当时的合并结论」，不许挑一个像样的档位出来充数。
 *
 * 另外：模型自由文本原因码只要命中 `isAnnotationCode()` 就会被并入本泳道，
 * 其中大量码**不在** `ANNOTATION_REASON_CODES` 里（本模块 10 个码之外的），
 * 因此查表一律走 `consistencyForAnnotationCode()`，返回 null 就如实说 null。
 */
export const ANNOTATION_CODE_CONSISTENCY: Readonly<
  Record<AnnotationReasonCode, AnnotationConsistency | null>
> = {
  ANNOTATION_RULE_CONFLICT: 'conflict',
  ANNOTATION_RULE_VAGUE: 'vague',
  ANNOTATION_RULE_CONSISTENT: 'consistent',
  ANNOTATION_RULE_BODYPART_UNMAPPED: 'vague',
  ANNOTATION_MODEL_CONFLICT: 'conflict',
  ANNOTATION_MODEL_VAGUE: 'vague',
  // 见上方说明：这一码同时表示「一致」与「无依据」，不能反推
  ANNOTATION_MODEL_CONSISTENT: null,
  ANNOTATION_TRACK_DISAGREE: 'conflict',
  ANNOTATION_POSITION_NOTE_MISSING: 'no_evidence',
  ANNOTATION_ORDER_BODYPART_MISSING: 'no_evidence',
};

/** 查一致性档位；表外或不可反推的码一律给 null，**不猜**。 */
export function consistencyForAnnotationCode(code: string): AnnotationConsistency | null {
  const key = code.trim().toUpperCase();
  if ((ANNOTATION_REASON_CODES as readonly string[]).includes(key)) {
    return ANNOTATION_CODE_CONSISTENCY[key as AnnotationReasonCode] ?? null;
  }
  return null;
}

/** 与 `JUDGE_CAPTURE_JSON_SCHEMA` 对齐的长度上限，防止模型塞长文本进看板。 */
const MAX_REASON_CODE = 64;
const MAX_REASON_MESSAGE = 200;

// ---------------------------------------------------------------------------
// 规则关键词轨：部位词典 + 冲突词表 + 含糊词表
// ---------------------------------------------------------------------------

interface AnatomyGroup {
  readonly key: string;
  readonly label: string;
  /** 同组关键词按长优先匹配：先比「输尿管」再比「肾」，避免短词吃掉长词。 */
  readonly keywords: readonly string[];
}

/**
 * 部位分组词典。**只做分组，不做临床解释**——它回答的是
 * 「这两串字说的是不是同一片解剖区域」，不回答「片子有没有问题」。
 *
 * 覆盖的是申请单与工作站注释里最常出现的几组；认不出来时返回 null（进 `vague`），
 * 绝不猜：词典认不出就交给模型与人，而不是让关键词轨蒙一个结论出来。
 */
export const ANATOMY_GROUPS: readonly AnatomyGroup[] = [
  { key: 'liver_gallbladder', label: '肝胆', keywords: ['肝下缘', '肝脏', '肝内', '肝', '胆总管', '胆管', '胆囊', '胆道'] },
  { key: 'pancreas_spleen', label: '胰脾', keywords: ['胰腺', '胰头', '胰体', '胰尾', '胰', '脾脏', '脾'] },
  { key: 'urinary', label: '泌尿', keywords: ['输尿管', '膀胱', '肾盂', '肾皮质', '肾脏', '肾'] },
  { key: 'cardiac', label: '心脏', keywords: ['左心室', '右心室', '左室', '右室', '心尖', '心包', '心脏', '心'] },
  { key: 'thyroid', label: '甲状腺', keywords: ['甲状腺', '甲状'] },
  { key: 'breast', label: '乳腺', keywords: ['乳腺', '乳房', '乳腺腺体'] },
  { key: 'gynecology', label: '妇科', keywords: ['子宫附件', '附件区', '卵巢', '子宫', '宫颈'] },
  { key: 'obstetric', label: '产科', keywords: ['胎盘', '羊水', '胎儿', '宫颈长度'] },
  { key: 'abdomen_gut', label: '腹腔肠管', keywords: ['阑尾', '肠管', '结肠', '回肠', '腹腔积液', '腹水', '腹腔'] },
  { key: 'soft_tissue', label: '浅表软组织', keywords: ['皮下', '浅表', '体表'] },
] as const;

/**
 * 明确冲突词表：命中即判冲突，**不依赖模型**。
 *
 * 为什么可以硬判：这些词表达的是「技师明确说了本次不是这个部位 / 改过了 / 不做了」，
 * 这不是语义推断，是事实陈述。模型不可达时这些冲突照样报得出来。
 */
export const ANNOTATION_CONFLICT_WORDS: readonly string[] = [
  '非本次部位',
  '不是本次',
  '非申请部位',
  '本次不做',
  '已改侧',
  '改侧',
  '换部位',
  '另约',
  '另做',
  '重新开单',
  '取消',
  '部位不符',
  '以医嘱为准另计',
];

/**
 * 含糊词表：只写这些词，注释**没有承载任何部位信息**。
 *
 * 「常规」「按常规」「无特殊要求」在科室里天天写，谁也看不出指的是哪个部位——
 * 机器把它当成一致，就会让一份没有部位信息的注释凭空通过语义核对。
 * 结论因此是 `vague`，要求人工看一眼，而不是 `consistent`。
 */
export const ANNOTATION_VAGUE_WORDS: readonly string[] = [
  '按常规',
  '无特殊要求',
  '无特殊',
  '常规检查',
  '常规',
  '正常范围',
  '都行',
];

/** 输入：模型上下文里已经取好的两段文本（都经过脱敏与裁剪）。 */
export interface AnnotationRuleInput {
  /** 申请单部位，如「胆囊」「甲状腺」 */
  readonly bodyPart: string | null;
  /** 工作站体位/所见自由文本注释 */
  readonly positionNote: string | null;
}

export interface AnnotationTrackResult {
  readonly track: 'rule' | 'model';
  readonly consistency: AnnotationConsistency;
  /** 本轨的判定依据码；`consistent` 也带一个码，便于审计对账 */
  readonly code: AnnotationReasonCode;
  /** 命中 / 认出的关键词，给看板显示用 */
  readonly matched: readonly string[];
  readonly message: string;
}

/**
 * 文本归一：全角转半角、去空白、转小写。
 *
 * 现场输入从 HIS、申请单模板、拼音输入法各路进来，「胆 囊」「胆　囊」「ＣＢ」都见过，
 * 不归一就会出现「明明一致判成冲突」这种最招人烦的误报。
 */
export function normalizeAnnotationText(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, '')
    .trim();
}

/** 在归一后的文本里找命中的关键词，长词优先。 */
function findHits(normalized: string, words: readonly string[]): string[] {
  const ordered = [...words].sort((a, b) => b.length - a.length);
  const hits: string[] = [];
  for (const word of ordered) {
    if (normalized.includes(normalizeAnnotationText(word)) && !hits.includes(word)) {
      hits.push(word);
    }
  }
  return hits;
}

/** 关键词 → 解剖分组；认不出返回 null（**不猜**）。 */
export function resolveAnatomyGroup(raw: string | null | undefined): AnatomyGroup | null {
  const normalized = normalizeAnnotationText(raw);
  if (normalized === '') return null;
  for (const group of ANATOMY_GROUPS) {
    const ordered = [...group.keywords].sort((a, b) => b.length - a.length);
    for (const keyword of ordered) {
      if (normalized.includes(normalizeAnnotationText(keyword))) return group;
    }
  }
  return null;
}

/**
 * 规则关键词轨。
 *
 * 判定顺序是**故意**的，从最硬的证据往软的证据退：
 * 1. 冲突词表命中 → `conflict`（不依赖模型，最硬）；
 * 2. 部位认不出 / 注释为空 → `no_evidence`；
 * 3. 只剩含糊词、没有部位关键词 → `vague`（**不是** `consistent`）；
 * 4. 注释含部位关键词且与申请部位同组 → `consistent`；不同组 → `conflict`。
 */
export function evaluateRuleAnnotation(input: AnnotationRuleInput): AnnotationTrackResult {
  const bodyPart = input.bodyPart ?? null;
  const note = input.positionNote ?? null;
  const normalizedNote = normalizeAnnotationText(note);

  if (normalizedNote === '') {
    return {
      track: 'rule',
      consistency: 'no_evidence',
      code: 'ANNOTATION_POSITION_NOTE_MISSING',
      matched: [],
      message: '工作站没有写体位注释，没有可与申请部位比对的内容',
    };
  }

  const conflicts = findHits(normalizedNote, ANNOTATION_CONFLICT_WORDS);
  if (conflicts.length > 0) {
    return {
      track: 'rule',
      consistency: 'conflict',
      code: 'ANNOTATION_RULE_CONFLICT',
      matched: conflicts,
      message: `注释里出现明确冲突表述「${conflicts.join('、')}」，与申请部位「${bodyPart ?? '未填'}」对不上`,
    };
  }

  const orderGroup = resolveAnatomyGroup(bodyPart);
  if (orderGroup === null) {
    return {
      track: 'rule',
      consistency: 'vague',
      code: 'ANNOTATION_RULE_BODYPART_UNMAPPED',
      matched: [],
      message: `申请部位「${bodyPart ?? '未填'}」不在部位词典里，关键词轨不猜，交人工与模型判断`,
    };
  }

  const noteGroup = resolveAnatomyGroup(normalizedNote);
  if (noteGroup === null) {
    const vagues = findHits(normalizedNote, ANNOTATION_VAGUE_WORDS);
    return {
      track: 'rule',
      consistency: 'vague',
      code: 'ANNOTATION_RULE_VAGUE',
      matched: vagues,
      message:
        vagues.length > 0
          ? `注释只写了「${vagues.join('、')}」，没说清是哪个部位，不能算与申请部位「${bodyPart}」一致`
          : `注释没有出现任何部位词，与申请部位「${bodyPart}」是否一致无法据此断定`,
    };
  }

  if (noteGroup.key === orderGroup.key) {
    return {
      track: 'rule',
      consistency: 'consistent',
      code: 'ANNOTATION_RULE_CONSISTENT',
      matched: [noteGroup.label],
      message: `注释部位与申请部位「${bodyPart}」同属${noteGroup.label}区域`,
    };
  }

  return {
    track: 'rule',
    consistency: 'conflict',
    code: 'ANNOTATION_RULE_CONFLICT',
    matched: [noteGroup.label],
    message: `注释写的是${noteGroup.label}区域，申请部位「${bodyPart}」是${orderGroup.label}区域，对不上`,
  };
}

// ---------------------------------------------------------------------------
// 模型语义轨
// ---------------------------------------------------------------------------

/**
 * 模型轨的输入形态刻意做窄：只认 `judge_capture` 链路已经产出的结构化结果。
 *
 * 本模块**不自己发 HTTP**——凭据、超时、重试、审计元数据全在 `ModelGateway` 里，
 * 这里只读它的产物。这样模型调用次数、重试口径、审计行数都不会因为加一条语义轨
 * 而发生变化（`tests/gate-engine.test.ts` 里有对调用次数的硬断言）。
 */
export interface AnnotationModelInput {
  readonly judge: JudgeCaptureResult | null;
  /** 模型链路的 outcome（`not_configured` / `timeout` / …），仅用于降级说明 */
  readonly outcome?: string | null;
}

const MODEL_CONFLICT_MARKERS = ['CONFLICT', 'MISMATCH', 'DISAGREE', 'INCONSISTENT'];
const MODEL_VAGUE_MARKERS = ['VAGUE', 'UNCLEAR', 'AMBIGUOUS', 'INSUFFICIENT'];

/** 与 `postprocess.ts` 的 `isAnnotationCode` 同一套前缀规则，两处保持一致。 */
function isAnnotationReasonCode(code: string): boolean {
  const upper = code.trim().toUpperCase();
  return upper.startsWith('ANNOTATION_') || upper.startsWith('COMMENT_');
}

function truncate(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

function pickReason(
  reasons: readonly JudgeReason[],
  markers: readonly string[],
): JudgeReason | null {
  for (const reason of reasons) {
    if (!isAnnotationReasonCode(reason.code)) continue;
    const upper = reason.code.trim().toUpperCase();
    if (markers.some((marker) => upper.includes(marker))) return reason;
  }
  return null;
}

/**
 * 模型轨：只看 `ANNOTATION_*` / `COMMENT_*` 原因条目，别的（参数缺项之类）不看。
 *
 * 模型没提注释 → `no_evidence`（不是 `consistent`）。把「没说话」当「同意」，
 * 是这类双轨设计最容易踩的坑：一旦模型变懒，兜底轨就成了摆设。
 */
export function evaluateModelAnnotation(input: AnnotationModelInput): AnnotationTrackResult {
  const judge = input.judge;
  if (judge === null) {
    return {
      track: 'model',
      consistency: 'no_evidence',
      code: 'ANNOTATION_MODEL_CONSISTENT',
      matched: [],
      message: `模型未给出注释一致性结论（${input.outcome ?? '无返回'}），本轨不出结论`,
    };
  }

  const conflict = pickReason(judge.reasons, MODEL_CONFLICT_MARKERS);
  if (conflict !== null) {
    return {
      track: 'model',
      consistency: 'conflict',
      code: 'ANNOTATION_MODEL_CONFLICT',
      matched: [truncate(conflict.code, MAX_REASON_CODE)],
      message: truncate(conflict.message || '模型判定注释与申请部位冲突', MAX_REASON_MESSAGE),
    };
  }

  const vague = pickReason(judge.reasons, MODEL_VAGUE_MARKERS);
  if (vague !== null) {
    return {
      track: 'model',
      consistency: 'vague',
      code: 'ANNOTATION_MODEL_VAGUE',
      matched: [truncate(vague.code, MAX_REASON_CODE)],
      message: truncate(vague.message || '模型判定注释表述含糊', MAX_REASON_MESSAGE),
    };
  }

  const mentioned = judge.reasons.find((r) => isAnnotationReasonCode(r.code));
  if (mentioned !== undefined) {
    return {
      track: 'model',
      consistency: 'consistent',
      code: 'ANNOTATION_MODEL_CONSISTENT',
      matched: [truncate(mentioned.code, MAX_REASON_CODE)],
      message: truncate(mentioned.message || '模型判定注释与申请部位一致', MAX_REASON_MESSAGE),
    };
  }

  return {
    track: 'model',
    consistency: 'no_evidence',
    code: 'ANNOTATION_MODEL_CONSISTENT',
    matched: [],
    message: '模型未就注释与申请部位的一致性给出理由，本轨按无结论处理',
  };
}

// ---------------------------------------------------------------------------
// 双轨合并
// ---------------------------------------------------------------------------

export interface AnnotationDecision {
  /** 合并后的最终一致性结论 */
  readonly consistency: AnnotationConsistency;
  readonly rule: AnnotationTrackResult;
  readonly model: AnnotationTrackResult;
  /** 两轨是否给出**互不相容**的结论 */
  readonly disagreement: boolean;
  /** 是否必须人工复核（`vague` / `conflict` / 不一致均为 true） */
  readonly requiresHumanReview: boolean;
  /** 强制状态；本模块只有「待审核」一种取值，且 `null` 表示不强制 */
  readonly forcedNextState: GateForcedNextState | null;
  readonly findings: readonly GateFinding[];
}

function finding(
  code: AnnotationReasonCode,
  message: string,
  severity: GateFinding['severity'],
  source: GateFinding['source'] = 'rule',
): GateFinding {
  return { lane: 'annotation', source, code, label: '注释一致性', message, severity };
}

/**
 * 严重度只在两轨结论**冲突且一致方向**相反时阻断；含糊始终不阻断
 * （含糊不是错，是说不清——阻断它等于逼技师重采一份本来没问题的片子）。
 * 真正的去留由 `forcedNextState='待审核'` 交给组长，本模块**不产**「已准入」。
 */
export function decideAnnotation(input: {
  readonly rule: AnnotationTrackResult;
  readonly model: AnnotationTrackResult;
}): AnnotationDecision {
  const { rule, model } = input;
  const findings: GateFinding[] = [];

  const usable = [rule, model].filter((t) => t.consistency !== 'no_evidence');
  const consistencySet = new Set(usable.map((t) => t.consistency));

  // 规则轨硬冲突不可被模型推翻：命中冲突词表的结论是事实陈述，不是推断。
  const ruleHardConflict = rule.consistency === 'conflict';
  const disagreement = ruleHardConflict
    ? model.consistency === 'consistent' || model.consistency === 'vague'
    : consistencySet.size > 1;

  if (ruleHardConflict) {
    findings.push(finding(rule.code, rule.message, 'blocking'));
  }

  if (disagreement) {
    findings.push(
      finding(
        'ANNOTATION_TRACK_DISAGREE',
        `关键词轨判「${ANNOTATION_CONSISTENCY_LABELS[rule.consistency]}」，` +
          `模型轨判「${ANNOTATION_CONSISTENCY_LABELS[model.consistency]}」，` +
          '两轨不一致，按冲突升级并交人工复核',
        'blocking',
        'degraded',
      ),
    );
  }

  // 关键不变量：任一轨含糊或冲突，合并结论最高只能到 conflict / vague，
  // **绝不能**因为另一轨说 consistent 就升成 consistent。
  let finalConsistency: AnnotationConsistency;
  if (disagreement || rule.consistency === 'conflict' || model.consistency === 'conflict') {
    finalConsistency = 'conflict';
  } else if (rule.consistency === 'vague' || model.consistency === 'vague') {
    finalConsistency = 'vague';
    const vagueTrack = rule.consistency === 'vague' ? rule : model;
    findings.push(
      finding(
        vagueTrack.code,
        `${vagueTrack.message}；判为说不清，不按一致放行`,
        'advisory',
        vagueTrack.track === 'rule' ? 'rule' : 'model',
      ),
    );
  } else if (usable.length === 0) {
    finalConsistency = 'no_evidence';
  } else {
    // 两轨都没说冲突、没含糊，且至少一轨给出一致结论 → 采信一致。
    finalConsistency = 'consistent';
  }

  const requiresHumanReview = finalConsistency !== 'consistent';
  const forcedNextState: GateForcedNextState | null = requiresHumanReview ? '待审核' : null;

  return {
    consistency: finalConsistency,
    rule,
    model,
    disagreement,
    requiresHumanReview,
    // 合成口只有 stricterState：入参排除「已准入」，出口就不可能是「已准入」。
    forcedNextState:
      forcedNextState === null ? null : stricterState(forcedNextState, forcedNextState),
    findings,
  };
}

/**
 * 一步到位：给上下文与模型判读产物，出合并结论。
 * 判定引擎与 CLI 都走这个入口，避免两处各自拼一遍合并逻辑。
 */
export function judgeAnnotationSemantics(args: {
  readonly bodyPart: string | null;
  readonly positionNote: string | null;
  readonly judge: JudgeCaptureResult | null;
  readonly outcome?: string | null;
}): AnnotationDecision {
  return decideAnnotation({
    rule: evaluateRuleAnnotation({ bodyPart: args.bodyPart, positionNote: args.positionNote }),
    model: evaluateModelAnnotation({ judge: args.judge, outcome: args.outcome }),
  });
}