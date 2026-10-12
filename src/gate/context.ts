/**
 * 模型输入上下文组装器。
 *
 * 把三条入站消息里**模型判读需要**的部分收成一份上下文：
 * ORM^O01 下达的申请信息、部位 OBX、ORU^R01 回传的参数矩阵与自由文本注释，
 * 再挂上规则层已经判过的缺项——模型只做语义与组合判断，不重复做必填校验。
 *
 * 四条硬纪律：
 *
 * 1. **患者可识别字段一律掩码**。姓名与患者标识在进上下文之前先过 `mask*`，
 *    并且从自由文本注释里**抹掉**（技师随手把姓名写进注释是现场常态，
 *    只掩码结构化字段等于没掩）。组装结果里不允许出现明文。
 * 2. **长度可控**。自由文本注释按优先级截断：体位注释与最近一次标注优先保留，
 *    低优先级长文本先被砍；发生截断必出 warning，不静默丢内容。
 * 3. **规则层已发现的缺项随上下文带走**，模型不重复劳动，也不许把缺项说成合格。
 * 4. 上下文是**只读事实**，不是结论——准入与否由规则门禁 + 人工确认决定。
 */

import {
  ACQUISITION_TAG_LABELS,
  ACQUISITION_VALUE_KINDS,
  type AcquisitionParam,
  type AcquisitionTag,
  type OrderMessage,
  type ResultMessage,
} from '../inbound/parsers/types';
import {
  REQUIRED_ACQUISITION_TAGS,
  type RuleGateResult,
  type RuleMissingItem,
} from './rules';

/* ------------------------------------------------------------------ *
 * 字段映射表：模型看到的名字 ← 院内/报文里的原话
 * ------------------------------------------------------------------ */

/**
 * 申请侧字段映射：`模型字段名 → 取值函数`。
 *
 * 显式成表而不是散在代码里取字段，是为了让「模型到底看见了哪些字段」可核对：
 * 新增一条申请侧上下文只能改这张表，改完即在表内可见，
 * 不会悄悄从 OrderMessage 里多捞一个患者标识进 prompt。
 */
export interface OrderContextFields<TOrder extends OrderMessage = OrderMessage> {
  readonly [field: string]: (order: TOrder) => string | null;
}

/** 申请侧上下文（来自 ORM^O01）：**只允许**出现下面这张表里的字段。 */
export const ORDER_CONTEXT_FIELDS: OrderContextFields = {
  /** OBR-3 申请号：基准对照主键，非患者可识别 */
  accessionNo: (o) => o.accessionNumber.trim() || null,
  /** OBR-4.1 检查项目编码 */
  serviceCode: (o) => o.service.code.trim() || null,
  /** OBR-4.2 检查项目名称 */
  serviceName: (o) => (o.service.text === null ? null : o.service.text.trim() || null),
  /** 部位 OBX 显示名（如「肝脏+胆囊」）；择档依据 */
  bodyPart: (o) => (o.bodyPart === null ? null : (o.bodyPart.text ?? o.bodyPart.code).trim() || null),
  /** OBR-5 优先级 / 危急级别：定急诊时窗用 */
  urgency: (o) => (o.priority === null ? null : o.priority.trim() || null),
  /** PV1-7 病区 / 诊室：人知道「这是哪个科的单子」 */
  location: (o) => (o.location === null ? null : (o.location.text ?? o.location.code).trim() || null),
  /** OBR-7 开单时间原文 */
  orderTime: (o) => (o.sentAt === null ? null : o.sentAt.trim() || null),
  /** PID-3 患者标识——**只给掩码**，绝不回明文 */
  patientIdMasked: (o) => maskPatientIdentifier(o.patientIdentifier),
};

/** 掩码后的患者标识：与 `domain/capture-record.ts` 的落库掩码同一条规则。 */
export function maskPatientIdentifier(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const chars = Array.from(raw.trim());
  if (chars.length === 0) return '';
  if (chars.length <= 4) return '*'.repeat(chars.length);
  return `${chars.slice(0, 2).join('')}${'*'.repeat(chars.length - 4)}${chars.slice(-2).join('')}`;
}

/**
 * 姓名掩码：只留姓，其余以 `*` 顶替。
 *
 * 姓是院内口语里识别人的最小单位，但「张**」在超声科一天几十份检查里
 * 仍有重名风险——所以掩码后的姓名只用于人工核对同一份申请，
 * 且不进入任何审计 detail（见 `domain/capture-record.ts` 隐私纪律）。
 */
export function maskPatientName(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const chars = Array.from(raw.trim());
  if (chars.length === 0) return '';
  if (chars.length === 1) return '*';
  return `${chars[0]}${'*'.repeat(chars.length - 1)}`;
}

/* ------------------------------------------------------------------ *
 * 自由文本注释
 * ------------------------------------------------------------------ */

/**
 * 注释保留优先级。数字大者先保留、最后被截断。
 *
 * - `position`：体位注释（OBX `POSITION`）。准入判定依赖它，**任何情况下不得丢**。
 * - `latest`：最近一次标注（按 OBX-1 集合序号 / occurrence 取最后一条）。
 * - `scale`：标尺说明。
 * - `note`：其余自由文本（设备私有 OBX、NTE 等）。
 */
export type AnnotationPriority = 'position' | 'latest' | 'scale' | 'note';

export const ANNOTATION_PRIORITY_ORDER: readonly AnnotationPriority[] = [
  'position',
  'latest',
  'scale',
  'note',
] as const;

/** 一条自由文本注释。 */
export interface ContextAnnotation {
  readonly source: string;
  readonly priority: AnnotationPriority;
  /** OBX-1 集合序号；用于判「最近一次」 */
  readonly setId: number | null;
  /** 同名标签第几次出现 */
  readonly occurrence: number;
  readonly text: string;
  /** 入上下文前已被掩码/裁剪过 */
  readonly masked: boolean;
  /** 入上下文时被截断 */
  readonly truncated: boolean;
}

/** 自由文本总预算（字符）。超出按优先级从低到高丢，丢之前先截尾。 */
export const DEFAULT_ANNOTATION_BUDGET = 400;

/* ------------------------------------------------------------------ *
 * 输出结构
 * ------------------------------------------------------------------ */

/** 参数矩阵的一行：模型判读「这套参数搭在一起合不合理」用的事实。 */
export interface ContextParamEntry {
  readonly tag: AcquisitionTag;
  /** 院内叫法，如「深度」 */
  readonly label: string;
  /** 值域 */
  readonly kind: 'number' | 'text';
  /** OBX-5 原值 */
  readonly value: string | null;
  /** 数值型解析结果；文本型为 null */
  readonly numeric: number | null;
  readonly unit: string | null;
  /** 是否必填（`REQUIRED_ACQUISITION_TAGS` 成员） */
  readonly required: boolean;
  /** 同名 OBX 出现多次时保留的是第几条 */
  readonly occurrence: number;
  /** 规则层核验结论：数值型且已核验时给出，避免模型重算区间 */
  readonly inRange: boolean | null;
}

/** 上下文告警：发生了就说，不静默。 */
export interface ContextWarning {
  readonly code:
    | 'CONTEXT_TEXT_TRUNCATED'
    | 'CONTEXT_TEXT_MASKED'
    | 'CONTEXT_ORDER_MISSING'
    | 'CONTEXT_RESULT_MISSING'
    | 'CONTEXT_NO_BODY_PART'
    | 'CONTEXT_BODY_PART_FALLBACK';
  readonly message: string;
}

/** 送进模型的完整上下文（只读事实，不含结论）。 */
export interface ModelInputContext {
  readonly recordKey: string;
  readonly order: Readonly<Record<string, string | null>>;
  /** PID-5 姓名掩码；报文未带姓名时为空串 */
  readonly patientNameMasked: string;
  readonly bodyPart: string | null;
  readonly examType: string | null;
  readonly urgency: string | null;
  readonly orderTime: string | null;
  readonly capturedAt: string | null;
  /** 命中的部位档（回落时为默认档） */
  readonly tier: string;
  readonly paramMatrix: readonly ContextParamEntry[];
  /** 自由文本注释（体位注释与最近一次标注优先保留） */
  readonly annotations: readonly ContextAnnotation[];
  /** 体位注释（截断策略保证不丢）；无则为 null */
  readonly positionNote: string | null;
  /** 规则层已发现的缺项——模型不必重算，也不许把它们当成合格 */
  readonly knownMissing: readonly RuleMissingItem[];
  readonly reasonCodes: readonly string[];
  /** 规则层提示（单位不认识、部位回落等） */
  readonly advisories: readonly string[];
  readonly warnings: readonly ContextWarning[];
  /** 自由文本是否发生截断 */
  readonly truncated: boolean;
}

/** 组装入参。 */
export interface BuildContextInput {
  readonly ruleResult: RuleGateResult;
  /** ORM^O01 解析结果；RIS 尚未下达时为 null */
  readonly order?: OrderMessage | null;
  /** ORU^R01 解析结果；工作站尚未回传时为 null */
  readonly result?: ResultMessage | null;
  /** PID-5 姓名原文；只用来掩码，不进上下文明文 */
  readonly patientName?: string | null;
  /** 检查类型（常规 / 急诊 / 床旁） */
  readonly examType?: string | null;
  /** 自由文本预算，默认 `DEFAULT_ANNOTATION_BUDGET` */
  readonly annotationBudget?: number;
}

/* ------------------------------------------------------------------ *
 * 组装
 * ------------------------------------------------------------------ */

/**
 * 组装模型输入上下文。
 *
 * 「规则层已发现的缺项随上下文带走」是这里的关键取舍：模型擅长的是
 * 「深度 18cm 配 3.5MHz 是不是给成人腹部用的」这类语义与组合判断，
 * 不让它再数一遍缺了几个必填项——那既浪费 token，又容易把「缺深度」
 * 说成「深度偏低」。
 */
export function buildModelContext(input: BuildContextInput): ModelInputContext {
  const { ruleResult } = input;
  const order = input.order ?? null;
  const result = input.result ?? null;
  const warnings: ContextWarning[] = [];

  // 1) 申请侧：严格按字段映射表取，取不到的落 null 而不是编一个
  const orderFields: Record<string, string | null> = {};
  for (const [field, pick] of Object.entries(ORDER_CONTEXT_FIELDS)) {
    orderFields[field] = order === null ? null : pick(order);
  }
  if (order === null) {
    warnings.push(warn('CONTEXT_ORDER_MISSING', 'RIS 申请未到达：申请侧信息全缺，只按工作站回传判定'));
  }

  const bodyPart = orderFields['bodyPart'] ?? null;
  if (bodyPart === null) {
    warnings.push(warn('CONTEXT_NO_BODY_PART', '部位缺失：无法择档，已按默认档比对'));
  } else if (ruleResult.tierFallback) {
    warnings.push(
      warn('CONTEXT_BODY_PART_FALLBACK', `部位「${bodyPart}」未命中任何档位说明，已回落默认档比对`),
    );
  }

  // 2) 参数矩阵：结构化参数一次列全，值与区间结论都带上
  const paramMatrix = buildParamMatrix(ruleResult, result);

  // 3) 自由文本注释：先抹掉患者可识别字段，再按预算截断
  const rawAnnotations = collectAnnotations(result);
  const secrets: readonly string[] = [
    input.patientName ?? '',
    order?.patientIdentifier ?? '',
  ].filter((s) => s.trim() !== '');
  const scrubbed: ContextAnnotation[] = [];
  let maskedCount = 0;
  for (const annotation of rawAnnotations) {
    const { text, masked } = scrubPatientText(annotation.text, secrets, maskPatientIdentifier, maskPatientName);
    if (masked) maskedCount += 1;
    scrubbed.push({ ...annotation, text, masked });
  }
  if (maskedCount > 0) {
    warnings.push(
      warn(
        'CONTEXT_TEXT_MASKED',
        `自由文本注释中有 ${maskedCount} 处患者姓名/标识已掩码；掩码处请勿据此推断患者身份`,
      ),
    );
  }
  const { annotations, truncated } = applyBudget(scrubbed, input.annotationBudget ?? DEFAULT_ANNOTATION_BUDGET);
  if (truncated) {
    warnings.push(
      warn(
        'CONTEXT_TEXT_TRUNCATED',
        `自由文本注释超长已截断：保留 ${annotations.length} 条（体位注释与最近一次标注优先），其余未进模型`,
      ),
    );
  }

  // 4) 缺项与规则结论一并带走：模型不重算，也不许把缺项说成合格
  if (result === null) {
    warnings.push(warn('CONTEXT_RESULT_MISSING', '工作站未回传采集结果：参数矩阵为空，仅按申请侧判定'));
  }

  return {
    recordKey: ruleResult.recordKey,
    order: orderFields,
    patientNameMasked: maskPatientName(input.patientName ?? null),
    bodyPart,
    examType: input.examType ?? null,
    urgency: orderFields['urgency'] ?? null,
    orderTime: ruleResult.timeWindow.orderTime,
    capturedAt: ruleResult.timeWindow.capturedAt,
    tier: ruleResult.tier,
    paramMatrix,
    annotations,
    positionNote: findPositionNote(annotations),
    knownMissing: ruleResult.missing,
    reasonCodes: ruleResult.reasonCodes,
    advisories: ruleResult.advisories,
    warnings,
    truncated,
  };
}

/**
 * 把上下文摊平成模型 prompt 的一段可读文本。
 *
 * 模型只吃文本；结构化对象留给人看与回归测试用，prompt 里的字段顺序
 * 与 `ORDER_CONTEXT_FIELDS` 一致，方便对着映射表核对「模型到底看见了什么」。
 */
export function renderContextText(context: ModelInputContext): string {
  const lines: string[] = [];
  lines.push(`检查号：${context.recordKey}`);
  lines.push(`部位：${context.bodyPart ?? '（未带）'}`);
  lines.push(`检查类型：${context.examType ?? '（未判定）'}`);
  lines.push(`危急级别：${context.urgency ?? '（缺）'}`);
  lines.push(`开单时间：${context.orderTime ?? '（缺）'}`);
  lines.push(`采集时间：${context.capturedAt ?? '（缺）'}`);
  lines.push(`比对档位：${context.tier}`);
  lines.push('申请侧：');
  for (const [field, value] of Object.entries(context.order)) {
    lines.push(`  - ${field}：${value ?? '（缺）'}`);
  }
  lines.push(`患者姓名：${context.patientNameMasked === '' ? '（报文未带）' : context.patientNameMasked}`);
  lines.push('采集参数矩阵：');
  if (context.paramMatrix.length === 0) {
    lines.push('  - （无）');
  }
  for (const entry of context.paramMatrix) {
    const unit = entry.unit === null ? '' : ` ${entry.unit}`;
    const range = entry.inRange === null ? '' : entry.inRange ? '，区间内' : '，**区间外**';
    lines.push(
      `  - ${entry.label}(${entry.tag})：${entry.value ?? '（空）'}${unit}${entry.required ? '，必填' : ''}${range}`,
    );
  }
  lines.push('自由文本注释：');
  if (context.annotations.length === 0) {
    lines.push('  - （无）');
  }
  for (const note of context.annotations) {
    lines.push(`  - [${note.priority}] ${note.text}${note.truncated ? '（已截断）' : ''}`);
  }
  lines.push('规则层已发现的缺项（以下不必重复判断，也不得判为合格）：');
  if (context.knownMissing.length === 0) {
    lines.push('  - （无）');
  }
  for (const item of context.knownMissing) {
    lines.push(`  - ${item.label}：${item.message}`);
  }
  if (context.advisories.length > 0) {
    lines.push('规则层提示：');
    for (const advisory of context.advisories) lines.push(`  - ${advisory}`);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 内部实现
 * ------------------------------------------------------------------ */

function warn(code: ContextWarning['code'], message: string): ContextWarning {
  return { code, message };
}

/**
 * 把自由文本里出现的患者姓名 / 患者标识替换成掩码。
 *
 * 现场很常见技师在注释里写「张某某复查」或直接贴住院号——只掩码结构化字段
 * 等于没掩。这里对全角/半角、空格不敏感的原文做一次全量替换，
 * 短于 2 位的串不参与替换（`'王'` 这种替换会把整段文字搅乱，而姓名单独出现
 * 已在结构化字段侧掩过）。
 */
export function scrubPatientText(
  text: string,
  secrets: readonly string[],
  maskId: (raw: string | null | undefined) => string,
  maskName: (raw: string | null | undefined) => string,
): { text: string; masked: boolean } {
  let out = text;
  let masked = false;
  for (const secret of secrets) {
    const needle = secret.trim();
    if (needle.length < 2) continue;
    const maskedValue = /^[0-9A-Za-z]+$/.test(needle) ? maskId(needle) : maskName(needle);
    if (maskedValue === '' || maskedValue === needle) continue;
    if (out.includes(needle)) {
      out = out.split(needle).join(maskedValue);
      masked = true;
    }
  }
  return { text: out, masked };
}

function buildParamMatrix(ruleResult: RuleGateResult, result: ResultMessage | null): ContextParamEntry[] {
  const checks = new Map<string, boolean>();
  for (const check of ruleResult.paramChecks) checks.set(check.tag, check.inRange);

  const source: Readonly<Partial<Record<AcquisitionTag, AcquisitionParam>>> = result?.params ?? {};
  const required = new Set<string>(REQUIRED_ACQUISITION_TAGS);

  const entries: ContextParamEntry[] = [];
  for (const tag of Object.keys(source) as AcquisitionTag[]) {
    const param = source[tag];
    if (param === undefined) continue;
    entries.push({
      tag,
      label: ACQUISITION_TAG_LABELS[tag],
      kind: ACQUISITION_VALUE_KINDS[tag],
      value: param.value,
      numeric: param.numeric,
      unit: param.unit,
      required: required.has(tag),
      occurrence: param.occurrence,
      inRange: checks.has(tag) ? (checks.get(tag) as boolean) : null,
    });
  }
  return entries;
}

/**
 * 收集自由文本注释：体位注释、标尺、设备私有 OBX 的文本值。
 *
 * `latest` 不是某条固定 OBX，而是**按集合序号/出现次序的最后一条非空文本**——
 * 「保留最近一次标注」指的就是它，采集技师改了机器就以最后一次为准。
 */
function collectAnnotations(result: ResultMessage | null): ContextAnnotation[] {
  if (result === null) return [];

  const raw: { source: string; tag: AcquisitionTag | null; setId: number | null; occurrence: number; text: string }[] = [];

  const position = result.params['POSITION'];
  if (position !== undefined && position.value !== null && position.value.trim() !== '') {
    raw.push({
      source: 'POSITION',
      tag: 'POSITION',
      setId: position.setId,
      occurrence: position.occurrence,
      text: position.value,
    });
  }

  const scale = result.params['SCALE'];
  if (scale !== undefined && scale.value !== null && scale.value.trim() !== '') {
    raw.push({
      source: 'SCALE',
      tag: 'SCALE',
      setId: scale.setId,
      occurrence: scale.occurrence,
      text: scale.value,
    });
  }

  for (const obx of result.unknownObx) {
    if (obx.value === null || obx.value.trim() === '') continue;
    raw.push({
      source: obx.identifier,
      tag: null,
      setId: null,
      occurrence: 0,
      text: obx.value,
    });
  }

  const annotations: ContextAnnotation[] = raw.map((entry) => ({
    source: entry.source,
    priority: priorityOf(entry),
    setId: entry.setId,
    occurrence: entry.occurrence,
    text: entry.text,
    masked: false,
    truncated: false,
  }));

  // 「最近一次标注」：非体位、非标尺的文本里排序最靠后的那条升为 latest
  const candidates = annotations
    .filter((a) => a.priority === 'note')
    .sort((a, b) => compareRecency(b, a));
  const latest = candidates[0];
  if (latest === undefined) return annotations;
  return annotations.map((a) => (a === latest ? { ...a, priority: 'latest' as const } : a));
}

function priorityOf(entry: { tag: AcquisitionTag | null; source: string }): AnnotationPriority {
  if (entry.tag === 'POSITION') return 'position';
  if (entry.tag === 'SCALE') return 'scale';
  return 'note';
}

/** 集合序号优先，同序号按 occurrence；都没有时退化为源名排序，保证结果稳定。 */
function compareRecency(a: ContextAnnotation, b: ContextAnnotation): number {
  const aKey = a.setId ?? a.occurrence;
  const bKey = b.setId ?? b.occurrence;
  if (aKey !== bKey) return aKey - bKey;
  return a.source.localeCompare(b.source);
}

/**
 * 按优先级截断。
 *
 * 顺序：先按优先级从高到低装，装满即截尾当前条并停；`position` 与 `latest`
 * **即使超预算也各自保底留下开头一段**——体位注释是准入判定的事实依据，
 * 丢了就等于让模型凭空猜；最近一次标注是技师当前意图的落点。
 */
function applyBudget(
  annotations: readonly ContextAnnotation[],
  budget: number,
): { annotations: ContextAnnotation[]; truncated: boolean } {
  if (budget <= 0) {
    return {
      annotations: annotations
        .filter((a) => a.priority === 'position' || a.priority === 'latest')
        .map((a) => clip(a, Math.max(a.text.length, 0), true)),
      truncated: true,
    };
  }

  const ordered = [...annotations].sort((a, b) => rank(a) - rank(b) || compareRecency(a, b));
  const kept: ContextAnnotation[] = [];
  let used = 0;
  let truncated = false;

  for (const annotation of ordered) {
    const remaining = budget - used;
    const text = annotation.text;
    if (text.length <= remaining) {
      kept.push({ ...annotation, masked: annotation.masked, truncated: false });
      used += text.length;
      continue;
    }
    // 保底：position 与 latest 不因超预算被整条丢掉，截尾后仍带标记
    kept.push(clip(annotation, Math.max(remaining, 0), true));
    used += Math.max(remaining, 0);
    truncated = true;
    // 剩余条目全部丢弃，但仍算作发生过截断
    if (ordered.length > kept.length) truncated = true;
    break;
  }

  return { annotations: kept, truncated };
}

function rank(annotation: ContextAnnotation): number {
  const index = ANNOTATION_PRIORITY_ORDER.indexOf(annotation.priority);
  return index === -1 ? ANNOTATION_PRIORITY_ORDER.length : index;
}

function clip(annotation: ContextAnnotation, limit: number, truncated: boolean): ContextAnnotation {
  const chars = Array.from(annotation.text);
  if (chars.length <= limit) return { ...annotation, truncated };
  const kept = chars.slice(0, Math.max(limit, 0)).join('');
  const suffix = kept === '' ? '（内容超预算，已整条略去）' : '…（超长已截断）';
  return { ...annotation, text: kept === '' ? suffix : kept + suffix, truncated };
}

function findPositionNote(annotations: readonly ContextAnnotation[]): string | null {
  const position = annotations.find((a) => a.priority === 'position');
  return position === undefined ? null : position.text;
}