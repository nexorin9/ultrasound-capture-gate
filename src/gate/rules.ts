/**
 * 确定性规则门禁（只守门，不产出结论）。
 *
 * 现场说法：技师按下采集之后，系统要能在**不等模型、不问人**的情况下先答一句
 * 「这条至少齐不齐」——缺哪些采集项、采集时间有没有离谱到出时窗、
 * 参数有没有超出这类检查的常规区间。这些答案只回答「齐不齐、像不像」，
 * **不回答「能不能进 PACS」**；准入结论由判定引擎在人工确认后才落。
 *
 * 三条纪律：
 * 1. **只守门，不给结论**。本模块的产物是缺项集合与结构化参数核验，
 *    没有任何字段表示「建议准入 / 建议驳回」；拿规则结果当放行依据是被禁止的用法。
 * 2. **不抛异常**。与入站解析一致，脏值（时间解析不了、数值非数字）一律降级为
 *    缺项或提示，走值对象返回，不打断一条采集记录的其它检查。
 * 3. **边界值算界内**。参数正好等于「区间 ± 容差」的上下限不判超界，
 *    避免各工作站取整口径不同就把正常采集整片拦下。
 *
 * 产物 `RuleGateResult` 是后续两个环节的**基准对照数据源**：
 * 模型判读与规则基线跑同一批记录、比同一组字段，才谈得上「模型有没有多看出东西」。
 */

import {
  ACQUISITION_TAG_LABELS,
  ACQUISITION_VALUE_KINDS,
  type AcquisitionParam,
  type AcquisitionTag,
} from '../inbound/parsers/types.js';
import {
  defaultCalibrationTable,
  effectiveRange,
  isEmergency,
  normalizeToBaselineUnit,
  resolveTier,
  timeWindowFor,
  type CalibrationTable,
  type NumericTag,
} from './calibration.js';
import {
  buildNumericMap,
  defaultComboRuleSet,
  evaluateComboRules,
  type ComboContext,
  type ComboRuleHit,
  type CompiledComboRuleSet,
} from './combo-rules.js';

/** 规则层原因码。与绑定层的 `BIND_*` 分属不同前缀，看板按码聚合时不混淆。 */
export const RULE_REASON_CODES = [
  'RULE_MISSING_TAG',
  'RULE_TAG_EMPTY_VALUE',
  'RULE_TAG_NOT_NUMERIC',
  'RULE_MISSING_URGENCY',
  'RULE_MISSING_ORDER_TIME',
  'RULE_MISSING_CAPTURE_TIME',
  'RULE_TIME_UNPARSABLE',
  'RULE_TIME_BEFORE_ORDER',
  'RULE_TIME_OUT_OF_WINDOW',
  'RULE_PARAM_OUT_OF_RANGE',
  'RULE_BASELINE_TIER_FALLBACK',
] as const;

export type RuleReasonCode = (typeof RULE_REASON_CODES)[number];

/** 必填采集参数。缺任一项即进缺项集合（非空即由判定引擎转「待补」）。 */
export const REQUIRED_ACQUISITION_TAGS = ['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE', 'SCALE', 'POSITION'] as const;
export type RequiredAcquisitionTag = (typeof REQUIRED_ACQUISITION_TAGS)[number];

/** 危急级别必填：优先级 / 危急级别取不到就无法定急诊时窗，也不允许进人工确认队列。 */
export const URGENCY_FIELD_LABEL = '危急级别';

/** 缺项条目：一个字段一句人话，供「待补」清单直接展示给技师。 */
export interface RuleMissingItem {
  readonly code: Extract<
    RuleReasonCode,
    | 'RULE_MISSING_TAG'
    | 'RULE_TAG_EMPTY_VALUE'
    | 'RULE_TAG_NOT_NUMERIC'
    | 'RULE_MISSING_URGENCY'
    | 'RULE_MISSING_ORDER_TIME'
    | 'RULE_MISSING_CAPTURE_TIME'
  >;
  /** 缺的是哪个采集 tag；非 tag 缺项（如危急级别）为 null */
  readonly tag: AcquisitionTag | null;
  /** 院内叫法，如「深度」 */
  readonly label: string;
  readonly message: string;
}

/** 单个数值参数的核验结果：给模型判读与基准对照提供同一份事实。 */
export interface ParamCheck {
  readonly tag: NumericTag;
  readonly label: string;
  /** 设备上报的原始数值 */
  readonly raw: number;
  /** 折算到基线单位后的值 */
  readonly value: number;
  /** 上报单位；无单位时为 null */
  readonly unit: string | null;
  /** 单位是否可识别并已折算到基线单位 */
  readonly unitResolved: boolean;
  /** 常规区间（不含容差） */
  readonly baseMin: number;
  readonly baseMax: number;
  /** 有效区间（已含容差，闭区间） */
  readonly min: number;
  readonly max: number;
  readonly tolerance: number;
  readonly inRange: boolean;
}

/** 时间窗核验。 */
export interface TimeWindowCheck {
  readonly orderTime: string | null;
  readonly capturedAt: string | null;
  /** 开单→采集间隔分钟数；任一时间不可用时为 null */
  readonly elapsedMinutes: number | null;
  /** 允许时窗（分钟），由检查类型/危急级别决定 */
  readonly windowMinutes: number;
  readonly orderTimeParsed: boolean;
  readonly capturedAtParsed: boolean;
  /** 采集早于开单；仅两时间均可解析时可能为 true */
  readonly beforeOrder: boolean;
  readonly withinWindow: boolean;
}

export interface RuleGateInput {
  /** 基准对照用的稳定主键：申请号优先，缺失时用检查号 */
  readonly recordKey: string;
  /** 部位（如「肝脏+胆囊」），用于择档 */
  readonly bodyPart: string | null;
  /** 检查类型：常规 / 急诊 / 床旁 */
  readonly examType: string | null;
  /** 危急级别 / 优先级（如 STAT、急诊）；必填 */
  readonly urgency: string | null;
  /** 开单时间（OBR-7 / ORM 报文时间），ISO 或 HL7 原串均可 */
  readonly orderTime: string | null;
  /** 采集时间（OBR-7），ISO 或 HL7 原串均可 */
  readonly capturedAt: string | null;
  /** 采集参数表，来自 ORU 解析结果 */
  readonly params: Readonly<Partial<Record<AcquisitionTag, AcquisitionParam>>>;
  /** 解析层已判定的缺项标签；与规则层自身判出的缺项取并集 */
  readonly missingTags?: readonly AcquisitionTag[];
}

export interface RuleGateResult {
  readonly recordKey: string;
  /** 命中的部位档；回落时为默认档 */
  readonly tier: string;
  /** 部位未命中任何档，已回落到默认档 */
  readonly tierFallback: boolean;
  readonly baselineSource: string;
  readonly missing: readonly RuleMissingItem[];
  readonly reasonCodes: readonly RuleReasonCode[];
  readonly paramChecks: readonly ParamCheck[];
  readonly timeWindow: TimeWindowCheck;
  /** 不阻断、但要人知道（如单位写法不认识、部位缺档回落） */
  readonly advisories: readonly string[];
  /**
   * 跨字段组合缺陷命中（表驱动规则 DSL，见 combo-rules.ts）。
   * 与 `missing` 分开：缺项答「缺什么」，组合答「这些数凑在一起像不像别的检查」。
   */
  readonly comboFindings: readonly ComboRuleHit[];
  /** 组合缺陷里有没有严重度为 blocking 的；这类会把记录留在待补而不是直接进人工确认 */
  readonly comboBlocking: boolean;
  /** 存在缺项、时窗说不通或阻断级组合缺陷；**不等于**不准入，仅表示还不能进人工确认 */
  readonly hasBlocking: boolean;
}

/* ------------------------------------------------------------------ *
 * 时间解析
 * ------------------------------------------------------------------ */

/**
 * 解析开单/采集时间。
 *
 * 支持三种现场写法：ISO 串（`2026-03-04T09:20:00+08:00`）、
 * HL7 TS 原串（`20260304092000+0800`、`202603040920`、`20260304`）、
 * SQLite 本地时间串（`2026-03-04 09:20:00`）。
 *
 * **不带时区的串按本地时间解释**（院内工作站与库都记本地时间），
 * 不做时区搬移——跨时钟口径的换算属于数据治理，不在守门环节悄悄做。
 */
export function parseGateTimestamp(raw: string | null): number | null {
  if (raw === null) return null;
  const text = raw.trim();
  if (text === '') return null;

  const hl7 = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(?:(\d{2})(?:(\d{1,4}))?)?)?(?:([+-])(\d{4}))?$/.exec(text);
  if (hl7 !== null) {
    const [, y, mo, d, h = '00', mi = '00', s = '00', frac = '0', sign, off] = hl7;
    const year = Number(y);
    const month = Number(mo);
    const day = Number(d);
    const hour = Number(h);
    const minute = Number(mi);
    const second = Number(s);
    const ms = Number(frac.padEnd(3, '0').slice(0, 3));
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) {
      return null;
    }
    const local = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    if (Number.isNaN(local)) return null;
    if (sign !== undefined && off !== undefined) {
      return local - explicitOffsetMs(sign, off.slice(0, 2), off.slice(2, 4));
    }
    return local - localTimeOffsetMs(year, month - 1, day, hour, minute, second, ms);
  }

  // ISO 串：末尾可带 `+08:00` / `-0500` 形式的显式时区偏移（带偏移则不按本机时区解释）
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:([+-])(\d{2}):?(\d{2}))?$/.exec(text);
  if (iso !== null) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const hour = Number(iso[4]);
    const minute = Number(iso[5]);
    const second = iso[6] === undefined ? 0 : Number(iso[6]);
    const ms = iso[7] === undefined ? 0 : Number(iso[7].padEnd(3, '0'));
    const sign = iso[8];
    const offHours = iso[9];
    const offMinutes = iso[10];
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) {
      return null;
    }
    const local = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    if (sign !== undefined && offHours !== undefined && offMinutes !== undefined) {
      return local - explicitOffsetMs(sign, offHours, offMinutes);
    }
    return local - localTimeOffsetMs(year, month - 1, day, hour, minute, second, ms);
  }

  return null;
}

/** 本机在该时刻的 UTC 偏移（毫秒）；用于把「本地墙上时间」落到同一条时间轴上比较。 */
function localTimeOffsetMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
): number {
  const asUtc = Date.UTC(year, month, day, hour, minute, second, ms);
  const local = new Date(asUtc);
  return local.getTimezoneOffset() * 60_000 * -1;
}

/** 报文里显式带的时区偏移（`+0800` / `+08:00`）折成毫秒；带偏移的时间不按本机时区解释。 */
function explicitOffsetMs(sign: string, hours: string, minutes: string): number {
  const offsetMinutes = (Number(hours) * 60 + Number(minutes)) * (sign === '-' ? -1 : 1);
  return offsetMinutes * 60_000;
}

function formatMinutes(minutes: number): string {
  return minutes >= 60 ? `${(minutes / 60).toFixed(1)} 小时` : `${minutes} 分钟`;
}

/* ------------------------------------------------------------------ *
 * 必填校验
 * ------------------------------------------------------------------ */

function paramIsEmpty(param: AcquisitionParam | undefined): boolean {
  if (param === undefined) return true;
  return param.value === null || param.value.trim() === '';
}

/**
 * 逐 tag 必填校验，产出缺项集合。
 *
 * 缺项来源两路取并集：解析层已知的 `missingTags`（根本没这条 OBX），
 * 与规则层自己判的「有 OBX 但值为空 / 数值型取不到数」。
 * 同一个 tag 只出现一次，解析层与规则层的判断不重复计数。
 */
export function collectMissingItems(
  input: Pick<RuleGateInput, 'params' | 'missingTags'>,
): { missing: RuleMissingItem[]; codes: RuleReasonCode[] } {
  const missing: RuleMissingItem[] = [];
  const codes: RuleReasonCode[] = [];
  const seen = new Set<AcquisitionTag>();
  const declared = new Set<AcquisitionTag>(input.missingTags ?? []);

  for (const tag of REQUIRED_ACQUISITION_TAGS) {
    const param = input.params[tag];
    const label = ACQUISITION_TAG_LABELS[tag];
    if (declared.has(tag) || param === undefined) {
      seen.add(tag);
      missing.push({
        code: 'RULE_MISSING_TAG',
        tag,
        label,
        message: `缺${label}：本次采集参数里没有 ${tag} 这一项`,
      });
      codes.push('RULE_MISSING_TAG');
      continue;
    }
    if (paramIsEmpty(param)) {
      seen.add(tag);
      missing.push({
        code: 'RULE_TAG_EMPTY_VALUE',
        tag,
        label,
        message: `${label}为空：${tag} 有 OBX 但取值是空的`,
      });
      codes.push('RULE_TAG_EMPTY_VALUE');
      continue;
    }
    if (ACQUISITION_VALUE_KINDS[tag] === 'number' && param.numeric === null) {
      seen.add(tag);
      missing.push({
        code: 'RULE_TAG_NOT_NUMERIC',
        tag,
        label,
        message: `${label}取不到数值：${tag} 上报的是「${param.value ?? ''}」，不是可判读的数值`,
      });
      codes.push('RULE_TAG_NOT_NUMERIC');
    }
  }

  void seen;
  return { missing, codes };
}

/* ------------------------------------------------------------------ *
 * 主入口
 * ------------------------------------------------------------------ */

/**
 * 跑完整规则门禁。
 *
 * 输出**只是事实集合**：缺了什么、时间差多少、参数落在哪、有没有超出常规区间、
 * 有没有哪几个字段凑在一起不像本次检查。调用方（判定引擎）负责与模型判读、
 * 申请上下文合并，且必须在人工确认后才推进状态。
 *
 * `comboSet` 默认取内置组合规则集（对传入基线表校验过一次）。
 * 传 `emptyComboRuleSet()` 可只跑逐项校验——离线基准对照脚本就是这么用的：
 * 与模型判读逐条比对时，不希望规则集里的组合规则跟着一起动。
 */
export function evaluateRuleGate(
  input: RuleGateInput,
  table: CalibrationTable = defaultCalibrationTable(),
  comboSet: CompiledComboRuleSet = defaultComboRuleSet(table),
): RuleGateResult {
  const missing: RuleMissingItem[] = [];
  const reasonCodes: RuleReasonCode[] = [];
  const advisories: string[] = [];

  // 1) 必填 tag 与缺项集合
  const required = collectMissingItems(input);
  missing.push(...required.missing);
  reasonCodes.push(...required.codes);

  // 2) 危急级别必填
  const urgencyText = (input.urgency ?? '').trim();
  if (urgencyText === '') {
    missing.push({
      code: 'RULE_MISSING_URGENCY',
      tag: null,
      label: URGENCY_FIELD_LABEL,
      message: `缺${URGENCY_FIELD_LABEL}：申请单上没有优先级/危急级别，无法定急诊时窗`,
    });
    reasonCodes.push('RULE_MISSING_URGENCY');
  }

  // 3) 择档（部位未命中 → 默认档，并在提示里点名）
  const resolution = resolveTier(table, input.bodyPart, input.examType);
  if (resolution.fallback) {
    advisories.push(
      `部位「${input.bodyPart ?? '（未回传）'}」未命中任何基线档，已回落到默认档「${resolution.tier}」，区间判定请人工复核`,
    );
    reasonCodes.push('RULE_BASELINE_TIER_FALLBACK');
  }

  // 4) 时间窗
  const orderMs = parseGateTimestamp(input.orderTime);
  const capturedMs = parseGateTimestamp(input.capturedAt);
  const windowMinutes = timeWindowFor(table, isEmergency(urgencyText) ? '急诊' : input.examType);

  if (input.orderTime === null || input.orderTime.trim() === '') {
    missing.push({
      code: 'RULE_MISSING_ORDER_TIME',
      tag: null,
      label: '开单时间',
      message: '缺开单时间：无法核采集是否落在开单后的允许时窗内',
    });
    reasonCodes.push('RULE_MISSING_ORDER_TIME');
  }
  if (input.capturedAt === null || input.capturedAt.trim() === '') {
    missing.push({
      code: 'RULE_MISSING_CAPTURE_TIME',
      tag: null,
      label: '采集时间',
      message: '缺采集时间：OBR-7 没回传采集时刻，无法核时窗',
    });
    reasonCodes.push('RULE_MISSING_CAPTURE_TIME');
  }

  const elapsedMinutes =
    orderMs !== null && capturedMs !== null ? Math.round((capturedMs - orderMs) / 60_000) : null;
  const beforeOrder = elapsedMinutes !== null && elapsedMinutes < 0;
  const withinWindow = elapsedMinutes !== null && elapsedMinutes >= 0 && elapsedMinutes <= windowMinutes;

  if (input.orderTime !== null && input.orderTime.trim() !== '' && orderMs === null) {
    reasonCodes.push('RULE_TIME_UNPARSABLE');
    advisories.push(`开单时间「${input.orderTime}」不是可解析的时间格式，时窗未核`);
  }
  if (input.capturedAt !== null && input.capturedAt.trim() !== '' && capturedMs === null) {
    reasonCodes.push('RULE_TIME_UNPARSABLE');
    advisories.push(`采集时间「${input.capturedAt}」不是可解析的时间格式，时窗未核`);
  }
  if (beforeOrder) {
    reasonCodes.push('RULE_TIME_BEFORE_ORDER');
    advisories.push(
      `采集时间早于开单时间 ${formatMinutes(Math.abs(elapsedMinutes ?? 0))}，请核对工作站时钟`,
    );
  }
  if (elapsedMinutes !== null && elapsedMinutes > windowMinutes) {
    reasonCodes.push('RULE_TIME_OUT_OF_WINDOW');
    advisories.push(
      `开单到采集间隔 ${formatMinutes(elapsedMinutes)}（${elapsedMinutes} 分钟），超出${isEmergency(urgencyText) ? '急诊' : input.examType ?? '常规'}允许的时窗 ${windowMinutes} 分钟（${formatMinutes(windowMinutes)}），需人工确认是否重采`,
    );
  }

  const timeWindow: TimeWindowCheck = {
    orderTime: input.orderTime,
    capturedAt: input.capturedAt,
    elapsedMinutes,
    windowMinutes,
    orderTimeParsed: orderMs !== null,
    capturedAtParsed: capturedMs !== null,
    beforeOrder,
    withinWindow,
  };

  // 5) 数值参数区间（含容差，闭区间）
  const paramChecks: ParamCheck[] = [];
  for (const tag of ['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE'] as const) {
    const param = input.params[tag];
    if (param === undefined || paramIsEmpty(param) || param.numeric === null) continue;
    const range = effectiveRange(table, resolution.tier, tag);
    const norm = normalizeToBaselineUnit(param.numeric, param.unit, range.unit);
    if (!norm.unitKnown) {
      advisories.push(
        `${ACQUISITION_TAG_LABELS[tag]}单位「${param.unit ?? '（空）'}」不认识，未折算到 ${range.unit}，区间结论请人工复核`,
      );
    }
    const inRange = norm.value >= range.min && norm.value <= range.max;
    if (!inRange) {
      reasonCodes.push('RULE_PARAM_OUT_OF_RANGE');
    }
    paramChecks.push({
      tag,
      label: ACQUISITION_TAG_LABELS[tag],
      raw: param.numeric,
      value: norm.value,
      unit: param.unit,
      unitResolved: norm.unitKnown,
      baseMin: range.base.min,
      baseMax: range.base.max,
      min: range.min,
      max: range.max,
      tolerance: table.tolerance[tag],
      inRange,
    });
  }

  // 6) 跨字段组合缺陷（表驱动规则 DSL）
  //
  // 逐项校验到这里就结束了：四项参数各自都在容差里，看起来没问题。
  // 但「浅表部位的深度设成 12cm」「标尺比深度还长」这类问题，
  // 每一项单看都合法，合起来说明这次采集多半照抄了别的检查的预设。
  // 这类结论单独收在 comboFindings 里，与缺项分开报，不互相顶替。
  const comboContext: ComboContext = {
    recordKey: input.recordKey,
    bodyPart: input.bodyPart,
    examType: input.examType,
    tier: resolution.tier,
    tierFallback: resolution.fallback,
    urgency: urgencyText === '' ? null : urgencyText,
    elapsedMinutes,
    params: input.params,
    numeric: buildNumericMap(input.params, table, resolution.tier),
  };
  const comboFindings = evaluateComboRules(comboContext, comboSet);
  const comboBlocking = comboFindings.some((hit) => hit.severity === 'blocking');
  // 组合原因码刻意**不进** `reasonCodes`：那 11 个码是逐项校验的出口，
  // 组合缺陷由 comboFindings 自带 reasonCode（COMBO_RULE_*）与逐条依据，
  // 两边各归各的泳道，看板上「缺什么」与「哪里凑不像」不搅在一起。

  // 阻断项三类：缺项要补、时间说不通要核工作站时钟、
  // 组合上根本对不上的（如浅表部位用了腹部级深度）要重采。
  // 单项参数超界**不**阻断——它连同区间、容差一起作为结构化输入交给判定引擎与模型，
  // 由后者结合申请上下文判断（浅表深度 6cm 可能正是一颗大结节的正常取景）；
  // 只有「几项一起凑不像」才升级成阻断，且仍须人工确认后才推进状态。
  const hasBlocking =
    missing.length > 0 ||
    beforeOrder ||
    (elapsedMinutes !== null && elapsedMinutes > windowMinutes) ||
    comboBlocking;

  return {
    recordKey: input.recordKey,
    tier: resolution.tier,
    tierFallback: resolution.fallback,
    baselineSource: table.source,
    missing,
    reasonCodes: [...new Set(reasonCodes)],
    paramChecks,
    timeWindow,
    advisories,
    comboFindings,
    comboBlocking,
    hasBlocking,
  };
}

/* ------------------------------------------------------------------ *
 * 基准对照数据源
 * ------------------------------------------------------------------ */

/** 单条基准对照记录：字段顺序固定，导出为 JSONL 后可直接做前后对比。 */
export interface BaselineRecord {
  readonly record_key: string;
  readonly tier: string;
  readonly tier_fallback: 0 | 1;
  readonly baseline_source: string;
  readonly missing_count: number;
  readonly missing_tags: readonly string[];
  readonly reason_codes: readonly string[];
  readonly elapsed_minutes: number | null;
  readonly window_minutes: number;
  readonly within_window: 0 | 1;
  readonly param_checks: readonly {
    readonly tag: string;
    readonly value: number;
    readonly min: number;
    readonly max: number;
    readonly in_range: 0 | 1;
  }[];
  readonly advisory_count: number;
  readonly has_blocking: 0 | 1;
}

/**
 * 把规则结果转成**基准对照记录**。
 *
 * 这是 Task 6 的收口产物：同一批采集记录上，规则基线与模型判读各跑一次，
 * 用同一条 `record_key` 与同一组字段对照，才知道模型多看出了什么、
 * 又看错了什么。本模块只负责产出规则侧的记录，不做对比（对比在降级与基准对照环节）。
 */
export function toBaselineRecord(result: RuleGateResult): BaselineRecord {
  return {
    record_key: result.recordKey,
    tier: result.tier,
    tier_fallback: result.tierFallback ? 1 : 0,
    baseline_source: result.baselineSource,
    missing_count: result.missing.length,
    missing_tags: result.missing.map((m) => m.tag ?? m.label),
    reason_codes: [...result.reasonCodes],
    elapsed_minutes: result.timeWindow.elapsedMinutes,
    window_minutes: result.timeWindow.windowMinutes,
    within_window: result.timeWindow.withinWindow ? 1 : 0,
    param_checks: result.paramChecks.map((p) => ({
      tag: p.tag,
      value: p.value,
      min: p.min,
      max: p.max,
      in_range: p.inRange ? 1 : 0,
    })),
    advisory_count: result.advisories.length,
    has_blocking: result.hasBlocking ? 1 : 0,
  };
}

/** 批量转基准对照记录（导出脚本与对照环节共用）。 */
export function toBaselineRecords(results: readonly RuleGateResult[]): BaselineRecord[] {
  return results.map(toBaselineRecord);
}
