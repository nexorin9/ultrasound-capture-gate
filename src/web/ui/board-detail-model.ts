/**
 * 记录详情抽屉的**数据层**：把一条采集记录摊成组长点开「详情」后要核对的五块内容。
 *
 * 与 `board-model.ts`、`src/view/*-present.ts` 同规矩：**纯函数出模型**，渲染层只负责
 * 把模型画成字符串，不碰 DOM、不发请求。
 *
 * ## 这个抽屉最要紧的一条纪律：哪里没有依据，就把哪里写出来
 *
 * 首屏卡只下发判定摘要，采集参数矩阵**没有随判定落库**（`capture_record` 无参数列，
 * `gate_decision` 只存缺项 / 组合结论 / 整改草稿三类 JSON）。也就是说：判读当时看过的
 * 实测值，事后再也取不回来。
 *
 * 这里的态度是**不补造**：
 * - **区间**（基线区间 / 有效区间 / 容差）是**代码里的配置常量**，可以从记录的
 *   `部位 + 急诊级别` 重新投进 `resolveTier()` + `effectiveRange()` 复算出来，并标出
 *   `table.source` 供追溯——这一列是真依据；
 * - **实测值**只在 `GateEvidence[].value` 真正回传过时才画，缺失一律写 `（未回传）`
 *   （与 `conflict.ts` 的 `paramValueText` 同一句话），画成显式的「无依据」状态，
 *   而不是留空、更不是猜一个看着像真的数；
 * - **模型没指明触发字段**的结论单独归到「模型未指明字段」区，**不替模型编字段名**——
 *   编出来的依据会被当成已核过的结论采信，比没有依据更坏。
 */

import {
  defaultCalibrationTable,
  effectiveRange,
  NUMERIC_TAGS,
  resolveTier,
  type CalibrationTable,
  type CalibrationTier,
  type NumericTag,
  type TierResolution,
} from '../../gate/calibration.js';
import { ACQUISITION_TAG_LABELS, type AcquisitionTag } from '../../inbound/parsers/types.js';
import { severityVisualFor, type GateSeverityVisual } from '../../gate/conflict.js';
import type { GateSeverity } from '../../gate/postprocess.js';
import {
  ANNOTATION_CONSISTENCY_LABELS,
  consistencyForAnnotationCode,
  type AnnotationConsistency,
} from '../../gate/annotation-semantics.js';
import { REQUIRED_ACQUISITION_TAGS, type RequiredAcquisitionTag } from '../../gate/rules.js';
import { toBoardDecision } from './board-model.js';
import { degradeBadgeFromCodes, type DegradeBadge } from '../../view/degrade-present.js';
import type { CallChainSummary } from '../../audit/model-call-log.js';
import type { GateDecisionRow } from '../../db/dao.js';
import type { CaptureRecord } from '../../domain/capture-record.js';
import type { AuditEntry } from '../../domain/state-machine.js';
import type { IdempotencyRow } from '../../domain/idempotency.js';

/** 与 `conflict.ts` 的 `paramValueText` **同源同字**：缺一个说法，组长就要问两遍。 */
export const MISSING_MEASURED = '（未回传）';
/** 文本型采集项只走必填校验，没有区间可判——矩阵里如实写明，不画一条假区间。 */
export const NO_RANGE_TEXT = '—（文本项不设区间）';

/**
 * 四种状态，**「缺项」与「未回传」必须分开**。
 *
 * `missing` 只在规则层真的把这一项报成缺项时才用；判读当时看过的实测值没有随判定落库，
 * 事后再取不回来——那是 `unreported`（没回传），不是「缺项」（技师没填）。
 * 两者混同会让人白跑一趟：看到「缺项」去问技师补录，其实根本无从判断他填没填。
 */
export type DetailMatrixState = 'missing' | 'out-of-range' | 'in-range' | 'reported' | 'unreported';

export const DETAIL_MATRIX_STATE_LABELS: Readonly<Record<DetailMatrixState, string>> = {
  missing: '缺项',
  'out-of-range': '超出档位区间',
  'in-range': '区间内',
  reported: '已回传',
  unreported: '未回传',
};

/** 一行参数矩阵：区间列是真依据（配置常量可复算），实测列只在真回传过时才填。 */
export interface DetailMatrixRow {
  readonly tag: RequiredAcquisitionTag;
  readonly label: string;
  readonly kind: 'number' | 'text';
  /** 实测值文本；未回传时为 `（未回传）` */
  readonly measured: string;
  /** 从实测文本解析出的数值；未回传或非数值时为 null */
  readonly numeric: number | null;
  /** 判读实际使用的区间（基线 ± 容差） */
  readonly rangeText: string;
  /** 基线区间（不含容差），让组长看「本来该是多少」 */
  readonly baseRangeText: string;
  readonly toleranceText: string;
  /** 三态：true 区间内 / false 超界 / null 无实测可判 */
  readonly inRange: boolean | null;
  readonly state: DetailMatrixState;
  readonly stateLabel: string;
  /** 这行的取值来自哪一层证据；无实测时为 null */
  readonly evidenceSource: 'rule' | 'model' | null;
  readonly evidenceSourceLabel: string;
  /** 判定当时写的期望值（如 `3.5~5.5cm（容差 1）`），有就原样带出来 */
  readonly expected: string;
}

/** 一条触发字段（`GateEvidence` 的页面形态）。 */
export interface DetailEvidenceItem {
  readonly field: string;
  readonly value: string;
  readonly expected: string;
  readonly source: 'rule' | 'model';
  readonly sourceLabel: string;
}

/** 一条判读理由（规则缺项或模型组合结论），带严重度视觉与触发字段。 */
export interface DetailReasonItem {
  readonly code: string;
  readonly label: string;
  readonly message: string;
  readonly severity: GateSeverity;
  readonly visual: GateSeverityVisual;
  readonly source: 'rule' | 'model';
  readonly sourceLabel: string;
  /** `evidenceResolved === true` 且确实带出了字段；false 时**不猜字段名** */
  readonly evidenceResolved: boolean;
  readonly evidence: readonly DetailEvidenceItem[];
  /** 触发字段的院内叫法 */
  readonly triggerFields: readonly string[];
}

/** 「原文不落库」时页面必须给出的**显式说明**，不给它就得让组长以为原文就在下面。 */
export const ANNOTATION_RAW_NOTE_HINT =
  '采集端自由文本注释原文不随判定落库（不入库也不出接口，避免把可识别信息带出采集系统）；下方是判读当时摘出的命中片段与部位，需看原文请回采集端调阅。';

const CONSISTENCY_UNKNOWN_LABEL = '需回看判读当时的合并结论（该原因码承载了多个档位，不能反推）';

/**
 * 一条注释一致性判读。
 *
 * `consistency` 只在**原因码能唯一反推档位**时才有值；反推不出就是 null，
 * 页面上必须照实说「不能反推」，不许挑一个像样的档位出来充数。
 */
export interface DetailAnnotationItem {
  readonly code: string;
  readonly consistency: AnnotationConsistency | null;
  readonly consistencyLabel: string;
  readonly severity: GateSeverity;
  readonly visual: GateSeverityVisual;
  readonly message: string;
}

export interface DetailTierView {
  readonly tier: string;
  /** 部位不在任何档内、回落默认档——必须显式提示，不静默拿一套不知适不适用的区间去判 */
  readonly fallback: boolean;
  readonly matchedBodyPart: string | null;
  readonly matchedExamType: string | null;
  /** 基线来源标识，追溯是哪套基线跑出来的区间 */
  readonly source: string;
  /** 开单→采集时窗（分钟）；检查类型不在基线口径内时为 null */
  readonly timeWindowMinutes: number | null;
  readonly note: string;
}

export interface DetailAuditRow {
  readonly clock: string;
  readonly actor: string;
  readonly action: string;
  readonly transition: string;
  readonly reason: string;
  readonly source: string;
}

export interface DetailInboundRow {
  readonly fingerprint: string;
  readonly replayCount: number;
  readonly receivedAt: string;
}

export interface RecordDetailModel {
  readonly recordId: number;
  readonly examNo: string;
  readonly accessionNo: string;
  /** **掩码**，明文不出接口；矩阵与审计里也不出现患者可识别明细 */
  readonly patientIdMasked: string;
  readonly bodyPart: string | null;
  readonly examType: string | null;
  readonly urgency: string | null;
  readonly status: string;
  readonly capturedAt: string | null;
  readonly updatedAt: string;
  readonly tier: DetailTierView;
  readonly matrix: readonly DetailMatrixRow[];
  readonly missing: readonly DetailReasonItem[];
  readonly combination: readonly DetailReasonItem[];
  /** 注释一致性判读：原文不落库，只带原因码、档位与判读当时摘出的命中片段 */
  readonly annotation: readonly DetailAnnotationItem[];
  /** 模型未指明字段的结论：单列一区，让组长看得见「模型自己也没说清」 */
  readonly unresolved: readonly DetailReasonItem[];
  readonly severity: GateSeverityVisual | null;
  readonly needHumanReview: boolean;
  readonly remediationSummary: string | null;
  readonly remediationSteps: readonly string[];
  readonly degrade: DegradeBadge;
  /** 复用 `renderCallChain` 的既有文案；无判读时那句「结论全部来自规则引擎」也出自这里 */
  readonly callChainText: string;
  readonly callSummary: CallChainSummary | null;
  readonly audit: readonly DetailAuditRow[];
  readonly inbound: readonly DetailInboundRow[];
  readonly generatedAt: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 从「4.5cm」这类文本里取数值；取不出就返回 null，绝不四舍五入出一个看着像真的数。 */
function numericOf(text: string): number | null {
  const m = /^[+-]?\d+(?:\.\d+)?/.exec(text.trim());
  if (m === null) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

const SOURCE_LABELS = { rule: '规则层', model: '模型判读' } as const;

function evidenceItems(raw: unknown): DetailEvidenceItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DetailEvidenceItem[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const field = str(rec.field);
    if (field === '') continue;
    const source: 'rule' | 'model' = rec.source === 'model' ? 'model' : 'rule';
    const value = str(rec.value);
    out.push({
      field,
      value: value === '' ? MISSING_MEASURED : value,
      expected: str(rec.expected),
      source,
      sourceLabel: SOURCE_LABELS[source],
    });
  }
  return out;
}

function reasonItems(raw: readonly unknown[] | undefined, source: 'rule' | 'model'): DetailReasonItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DetailReasonItem[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const label = str(rec.label);
    const message = str(rec.message);
    if (label === '' && message === '') continue;
    const actual: 'rule' | 'model' = str(rec.source) === 'model' ? 'model' : source;
    const severity: GateSeverity = rec.severity === 'advisory' ? 'advisory' : 'blocking';
    const evidence = evidenceItems(rec.evidence);
    out.push({
      code: str(rec.code) === '' ? 'UNKNOWN' : str(rec.code),
      label: label === '' ? '未标注项' : label,
      message,
      severity,
      // 色值/徽标一律取 gate 层真源，页面不自己挑颜色
      visual: severityVisualFor(severity),
      source: actual,
      sourceLabel: SOURCE_LABELS[actual],
      evidenceResolved: rec.evidenceResolved === true && evidence.length > 0,
      evidence,
      triggerFields: evidence.map((ev) => ev.field),
    });
  }
  return out;
}

/**
 * 注释一致性：取**最近一次**带注释判读的审计明细。
 *
 * 为什么不从 `gate_decision` 取：`gate_decision` 只有 missing / combination / remediation
 * 三列 JSON，注释泳道落在 `audit_event.detail_json` 里（见 `applyGateDecision`）。
 * 判读可能重跑过多次（`listAuditEvents` 按 `id` 升序），取**最后一条**才与当前状态一致；
 * 一条都没有就是「本次判定没有注释判读」。
 */
function annotationItems(audit: readonly AuditEntry[]): DetailAnnotationItem[] {
  for (let i = audit.length - 1; i >= 0; i -= 1) {
    const raw = auditDetailOf(audit[i] as AuditEntry)?.annotation;
    if (!Array.isArray(raw) || raw.length === 0) continue;
    const out: DetailAnnotationItem[] = [];
    for (const item of raw) {
      const rec = asRecord(item);
      if (rec === null) continue;
      const code = str(rec.code);
      if (code === '') continue;
      // 反推不出就是反推不出：null 进 null 出，页面上明说「不能反推」
      const consistency = consistencyForAnnotationCode(code);
      const severity: GateSeverity = rec.severity === 'advisory' ? 'advisory' : 'blocking';
      out.push({
        code,
        consistency,
        consistencyLabel: consistency === null ? CONSISTENCY_UNKNOWN_LABEL : ANNOTATION_CONSISTENCY_LABELS[consistency],
        severity,
        visual: severityVisualFor(severity),
        message: str(rec.message),
      });
    }
    // 这一条明细里写了注释判读就以它为准；只有空数组才继续往前找更早的
    if (out.length > 0) return out;
  }
  return [];
}

/** 审计明细可能不是合法 JSON（旧记录或手写行）；解不开就当没有，不抛给页面。 */
function auditDetailOf(entry: AuditEntry): Record<string, unknown> | null {
  const raw = entry.detailJson;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** 从落库的缺项 JSON 里取 tag——矩阵判缺看 tag，比对理由行上的文案稳。 */
function missingTagsOf(raw: readonly unknown[] | undefined): ReadonlySet<RequiredAcquisitionTag> {
  const tags = new Set<RequiredAcquisitionTag>();
  if (!Array.isArray(raw)) return tags;
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const tag = str(rec.tag);
    if ((REQUIRED_ACQUISITION_TAGS as readonly string[]).includes(tag)) {
      tags.add(tag as RequiredAcquisitionTag);
    }
  }
  return tags;
}

/**
 * 区间复算：把记录的部位 / 急诊级别重新投进基线表，算出判读当时用的那套区间。
 *
 * 矩阵里的区间因此**不是现编的数**，而是可以回溯到 `table.source` 的配置；部位落到
 * 默认档时把回落事实写出来，组长能自己判断这套区间适不适用于本例。
 */
function tierView(table: CalibrationTable, record: CaptureRecord): DetailTierView {
  const resolution: TierResolution = resolveTier(table, record.bodyPart, record.urgency);
  // 时窗只在检查类型真的落在基线口径（常规/急诊/床旁）内才有值；`普通` 这类
  // 急诊级别字段的取值解析不到检查类型时给 null，不拿别的档位的时窗凑数
  const window = resolution.matchedExamType === null ? null : table.timeWindowMinutes[resolution.matchedExamType];
  return {
    tier: resolution.tier,
    fallback: resolution.fallback,
    matchedBodyPart: resolution.matchedBodyPart,
    matchedExamType: resolution.matchedExamType,
    source: table.source,
    timeWindowMinutes: window,
    note: resolution.fallback
      ? `部位「${record.bodyPart ?? '未回传'}」不在任何档内，本次区间按默认档「${resolution.tier}」复算，请人工确认是否适用。`
      : `按部位「${resolution.matchedBodyPart ?? record.bodyPart ?? ''}」${
          resolution.matchedExamType === null ? '' : `、检查类型「${resolution.matchedExamType}」`
        }取档「${resolution.tier}」。`,
  };
}

function matrixRow(
  table: CalibrationTable,
  tier: CalibrationTier,
  tag: RequiredAcquisitionTag,
  isMissing: boolean,
  evidence: readonly DetailEvidenceItem[],
): DetailMatrixRow {
  const label = ACQUISITION_TAG_LABELS[tag] ?? tag;
  const isNumeric = (NUMERIC_TAGS as readonly string[]).includes(tag);
  // 「（未回传）」是**没有实测**的标记，不是一条实测值，不能拿它去判区间
  const usable = evidence.find((ev) => ev.value !== MISSING_MEASURED) ?? null;
  const measured = usable?.value ?? MISSING_MEASURED;
  const numeric = isNumeric ? numericOf(measured) : null;

  let rangeText = NO_RANGE_TEXT;
  let baseRangeText = NO_RANGE_TEXT;
  let toleranceText = NO_RANGE_TEXT;
  let inRange: boolean | null = null;
  let state: DetailMatrixState;

  if (isNumeric) {
    const range = effectiveRange(table, tier, tag as NumericTag);
    const tol = table.tolerance[tag as NumericTag];
    rangeText = `${range.min}~${range.max}${range.unit}`;
    baseRangeText = `${range.base.min}~${range.base.max}${range.base.unit}`;
    toleranceText = `±${tol}${range.base.unit}`;
    if (numeric === null) {
      // 没有实测可判就写「未回传」，不写「已回传」——那一列此刻是空的，
      // 说成已回传等于替技师编了一个他没做过的事
      state = isMissing ? 'missing' : 'unreported';
    } else {
      inRange = numeric >= range.min && numeric <= range.max;
      state = inRange ? 'in-range' : 'out-of-range';
    }
  } else {
    // 文本项只走必填校验：没有区间可判。规则层没报缺、又没有实测依据，就是「未回传」，
    // **不能**顺着数值项一起写成「缺项」——那是替技师认领了一个他可能根本没缺的项
    state = isMissing ? 'missing' : usable === null ? 'unreported' : 'reported';
  }

  return {
    tag,
    label,
    kind: isNumeric ? 'number' : 'text',
    measured,
    numeric,
    rangeText,
    baseRangeText,
    toleranceText,
    inRange,
    state,
    stateLabel: DETAIL_MATRIX_STATE_LABELS[state],
    evidenceSource: usable?.source ?? null,
    evidenceSourceLabel: usable?.sourceLabel ?? '（无实测依据）',
    expected: usable?.expected ?? '',
  };
}

/**
 * 参数矩阵：行序固定为规则层的 `REQUIRED_ACQUISITION_TAGS`，组长横向扫一遍就能对齐
 * 「该有的六项现在各有几项到位」。区间列是复算出来的，实测列只填真回传过的。
 */
export function buildParameterMatrix(
  table: CalibrationTable,
  tier: CalibrationTier,
  missingTags: ReadonlySet<RequiredAcquisitionTag>,
  missing: readonly DetailReasonItem[],
  combination: readonly DetailReasonItem[],
): readonly DetailMatrixRow[] {
  const allEvidence = [...missing, ...combination].flatMap((item) => item.evidence);
  return REQUIRED_ACQUISITION_TAGS.map((tag) => {
    const label = ACQUISITION_TAG_LABELS[tag] ?? tag;
    const tagEvidence = allEvidence.filter((ev) => ev.field === label);
    return matrixRow(table, tier, tag, missingTags.has(tag), tagEvidence);
  });
}

export interface BuildRecordDetailInput {
  readonly record: CaptureRecord;
  readonly decision: GateDecisionRow | null;
  readonly callSummary: CallChainSummary | null;
  /** `renderCallChain` 的既有文案由调用方传入，模型层不重复拼字符串 */
  readonly callChainText: string;
  readonly audit: readonly AuditEntry[];
  readonly inbound: readonly IdempotencyRow[];
  readonly table?: CalibrationTable;
  readonly generatedAt?: string;
}

export function buildRecordDetailModel(input: BuildRecordDetailInput): RecordDetailModel {
  const table = input.table ?? defaultCalibrationTable();
  const tier = tierView(table, input.record);
  const decision = input.decision ?? null;

  const missing = reasonItems(decision?.missing, 'rule');
  const combination = reasonItems(decision?.combination, 'model');
  const matrix = buildParameterMatrix(
    table,
    resolveTier(table, input.record.bodyPart, input.record.urgency).tier,
    missingTagsOf(decision?.missing),
    missing,
    combination,
  );

  // 没有依据的结论单列：模型或规则没能说清触发字段时，页面必须自己承认「没依据」
  const unresolved = [...missing, ...combination].filter((item) => item.evidence.length === 0);

  const degradeCodes = (decision?.degradeReason ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const degrade = degradeBadgeFromCodes(decision?.degraded ?? false, degradeCodes, combination.length);
  const boardView = toBoardDecision(decision);

  return {
    recordId: input.record.id,
    examNo: input.record.examNo,
    accessionNo: input.record.accessionNo,
    patientIdMasked: input.record.patientIdMasked,
    bodyPart: input.record.bodyPart,
    examType: input.record.examType,
    urgency: input.record.urgency,
    status: input.record.status,
    capturedAt: input.record.capturedAt,
    updatedAt: input.record.updatedAt,
    tier,
    matrix,
    missing,
    combination,
    annotation: annotationItems(input.audit),
    unresolved,
    // 色值与文案一律来自 gate 层真源，看板只做搬运
    severity: boardView?.severity ?? null,
    needHumanReview: decision?.needHumanReview ?? false,
    remediationSummary: boardView?.remediation?.summary ?? null,
    remediationSteps:
      boardView?.remediation?.steps.map((s) =>
        s.expect === '' ? s.action : `${s.action}（验收：${s.expect}）`,
      ) ?? [],
    degrade,
    callChainText: input.callChainText,
    callSummary: input.callSummary,
    audit: input.audit.map((row) => ({
      clock: row.createdAt,
      actor: row.actor,
      action: row.action,
      transition: row.fromState !== null && row.toState !== null ? `${row.fromState} → ${row.toState}` : (row.toState ?? '—'),
      reason: row.reason ?? row.reasonCode ?? '',
      source: row.source,
    })),
    inbound: input.inbound.map((row) => ({
      fingerprint: `${row.examNo} / ${row.controlId} / ${row.segmentType}`,
      replayCount: row.replayCount,
      receivedAt: row.receivedAt,
    })),
    generatedAt: input.generatedAt ?? input.record.updatedAt,
  };
}

export type { AcquisitionTag };
