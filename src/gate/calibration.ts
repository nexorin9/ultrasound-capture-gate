/**
 * 参数容差基线（配置驱动的「这类检查通常长什么样」）。
 *
 * 现场说法：超声技师按下采集时，不同部位、不同检查类型下，频率/深度/增益/帧率
 * 本来就有一个**大致范围**。范围本身不是结论——它只是让规则层能回答
 * 「这个数有没有离谱到需要问一句」。
 *
 * 三条纪律：
 * 1. **基线只守门，不出结论**。基线判出的是「超出常规区间 ± 容差」，
 *    最终能否准入由 Task 8 的判定引擎结合申请上下文与模型判读写，且必须人工确认。
 * 2. **容差是显式配置**，不写死在比较逻辑里；边界值**算界内**（闭区间），
 *    正好等于上下限不报超界，避免各机器取整方式不同就全被判缺。
 * 3. **缺档回落必须留痕**。部位不在任何档里时回落到默认档并在 `advisories`
 *    里点名，不静默拿一个不知道适不适用的区间去判。
 *
 * 本文件只提供**内存中的基线表与区间判定**；基线按 JSON 文件分档加载、
 * 合法性校验与环境变量覆盖（BASELINE_PATH）见同目录 `baseline-file.ts`。
 */

/** 需要区间门禁的数值型采集参数（文本型 SCALE / POSITION 只走必填校验）。 */
export const NUMERIC_TAGS = ['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE'] as const;
export type NumericTag = (typeof NUMERIC_TAGS)[number];

/** 部位档：现场按这几个大类走，档内区间由本院机器型号与探头标定。 */
export const CALIBRATION_TIERS = ['腹部', '心脏', '浅表', '血管', '默认'] as const;
export type CalibrationTier = (typeof CALIBRATION_TIERS)[number];

/** 检查类型：常规 / 急诊 / 床旁，同一部位在不同类型下择档不同。 */
export const EXAM_TYPES = ['常规', '急诊', '床旁'] as const;
export type ExamType = (typeof EXAM_TYPES)[number];

/** 参数容差。单位与被检参数一致，向区间两端各放宽该值。 */
export type ToleranceTable = Readonly<Record<NumericTag, number>>;

/** 参数的常规区间（不含容差）。 */
export interface RangeSpec {
  readonly min: number;
  readonly max: number;
  readonly unit: string;
}

export interface TierBaseline {
  readonly tier: CalibrationTier;
  /** 该档覆盖的部位关键词（大小写无关的包含匹配）；默认档为空数组 */
  readonly bodyParts: readonly string[];
  /** 该档适用的检查类型；空数组表示不限 */
  readonly examTypes: readonly ExamType[];
  readonly ranges: Readonly<Record<NumericTag, RangeSpec>>;
}

export interface CalibrationTable {
  readonly tiers: ReadonlyMap<CalibrationTier, TierBaseline>;
  readonly defaultTier: CalibrationTier;
  readonly tolerance: ToleranceTable;
  /** 各检查类型允许的开单→采集时窗（分钟） */
  readonly timeWindowMinutes: Readonly<Record<ExamType, number>>;
  /** 基线来源标识，写进基准对照数据源，便于追溯是哪套基线跑出来的 */
  readonly source: string;
}

/** 默认容差：现场各机器取整与显示口径差异的允许范围。 */
export const DEFAULT_TOLERANCE: ToleranceTable = {
  FREQ: 1.0, // MHz
  DEPTH: 1.0, // cm
  GAIN: 5, // dB
  FRAME_RATE: 2, // fps
};

/** 默认时窗：常规/床旁按天，急诊收窄到小时级。 */
export const DEFAULT_TIME_WINDOW_MINUTES: Readonly<Record<ExamType, number>> = {
  常规: 24 * 60,
  急诊: 60,
  床旁: 24 * 60,
};

const DEFAULT_TIME_WINDOW_MINUTES_UNKNOWN = 24 * 60;

/**
 * 内置默认基线。与随仓库分发的 `baselines/ultrasound-baseline.json` **逐字对齐**：
 * 文件是可分发的基线资产，本表是读不到文件时（单测、离线）使用的同一份缺省值，
 * 两者由 tests/baseline-file.test.ts 的对照用例守住，不允许单边改。
 *
 * 区间取国内超声工作站的常见档位，供现场核对后再调。择档要点：
 * - 心脏/浅表两档限定了检查类型（心超不按床旁做，甲状腺急诊走默认档）；
 * - 「肾动脉」同时命中腹部（关键词「肾」）与血管（关键词「肾动脉」），
 *   按最长关键词取血管档。
 */
const BUILTIN_TIERS: readonly TierBaseline[] = [
  {
    tier: '腹部',
    bodyParts: ['腹', '肝', '胆', '胰', '脾', '肾', '肠', '盆腔'],
    examTypes: [],
    ranges: {
      FREQ: { min: 2, max: 6, unit: 'MHz' },
      DEPTH: { min: 4, max: 20, unit: 'cm' },
      GAIN: { min: 30, max: 80, unit: 'dB' },
      FRAME_RATE: { min: 15, max: 40, unit: 'fps' },
    },
  },
  {
    tier: '心脏',
    bodyParts: ['心', '心超'],
    examTypes: ['常规', '急诊'],
    ranges: {
      FREQ: { min: 2, max: 5, unit: 'MHz' },
      DEPTH: { min: 8, max: 24, unit: 'cm' },
      GAIN: { min: 40, max: 90, unit: 'dB' },
      FRAME_RATE: { min: 20, max: 60, unit: 'fps' },
    },
  },
  {
    tier: '浅表',
    bodyParts: ['浅表', '甲状腺', '乳腺', '皮下', '淋巴结', '阴'],
    examTypes: ['常规', '床旁'],
    ranges: {
      FREQ: { min: 6, max: 15, unit: 'MHz' },
      DEPTH: { min: 1, max: 5, unit: 'cm' },
      GAIN: { min: 20, max: 70, unit: 'dB' },
      FRAME_RATE: { min: 15, max: 60, unit: 'fps' },
    },
  },
  {
    tier: '血管',
    bodyParts: ['血管', '颈动脉', '颈', '静脉', '动脉', '肾动脉', '下静脉'],
    examTypes: [],
    ranges: {
      FREQ: { min: 3, max: 10, unit: 'MHz' },
      DEPTH: { min: 2, max: 10, unit: 'cm' },
      GAIN: { min: 30, max: 80, unit: 'dB' },
      FRAME_RATE: { min: 15, max: 45, unit: 'fps' },
    },
  },
  {
    tier: '默认',
    bodyParts: [],
    examTypes: [],
    ranges: {
      FREQ: { min: 1, max: 15, unit: 'MHz' },
      DEPTH: { min: 1, max: 25, unit: 'cm' },
      GAIN: { min: 10, max: 100, unit: 'dB' },
      FRAME_RATE: { min: 10, max: 70, unit: 'fps' },
    },
  },
];

/** 覆盖项：只写要改的键，其余沿用内置缺省。 */
export interface CalibrationOverrides {
  readonly tolerance?: Partial<ToleranceTable>;
  readonly timeWindowMinutes?: Partial<Record<ExamType, number>>;
  readonly tiers?: readonly TierBaseline[];
  readonly defaultTier?: CalibrationTier;
  readonly source?: string;
}

/** 构造基线表：内置缺省 + 覆盖。校验失败即抛错，不带半截基线运行。 */
export function createCalibrationTable(overrides: CalibrationOverrides = {}): CalibrationTable {
  const tiers = overrides.tiers ?? BUILTIN_TIERS;
  const defaultTier = overrides.defaultTier ?? '默认';
  const tolerance: ToleranceTable = { ...DEFAULT_TOLERANCE, ...(overrides.tolerance ?? {}) };
  const timeWindowMinutes: Record<ExamType, number> = {
    ...DEFAULT_TIME_WINDOW_MINUTES,
    ...(overrides.timeWindowMinutes ?? {}),
  };

  for (const tier of tiers) {
    for (const tag of NUMERIC_TAGS) {
      const range = tier.ranges[tag];
      if (range === undefined) {
        throw new Error(`基线档「${tier.tier}」缺参数区间：${tag}`);
      }
      if (!(range.max > range.min)) {
        throw new Error(`基线档「${tier.tier}」的 ${tag} 区间非法：min=${range.min} max=${range.max}`);
      }
      if (tolerance[tag] === undefined || tolerance[tag] < 0 || !Number.isFinite(tolerance[tag])) {
        throw new Error(`基线容差非法：${tag}=${String(tolerance[tag])}`);
      }
    }
    for (const et of tier.examTypes) {
      if (!EXAM_TYPES.includes(et)) throw new Error(`基线档「${tier.tier}」含未知检查类型：${et}`);
    }
  }
  for (const [et, minutes] of Object.entries(timeWindowMinutes)) {
    if (!Number.isFinite(minutes) || minutes <= 0) {
      throw new Error(`时窗配置非法：${et}=${String(minutes)}`);
    }
  }
  const map = new Map<CalibrationTier, TierBaseline>();
  for (const tier of tiers) map.set(tier.tier, tier);
  if (!map.has(defaultTier)) throw new Error(`默认档「${defaultTier}」在基线表中不存在`);

  return {
    tiers: map,
    defaultTier,
    tolerance,
    timeWindowMinutes,
    source: overrides.source ?? 'builtin',
  };
}

/** 默认基线表（无覆盖）。 */
export function defaultCalibrationTable(): CalibrationTable {
  return createCalibrationTable();
}

/** 择档结果。`fallback=true` 表示部位未命中任何档，已回落到默认档。 */
export interface TierResolution {
  readonly tier: CalibrationTier;
  readonly fallback: boolean;
  /** 命中的部位关键词；回落时为 null */
  readonly matchedBodyPart: string | null;
  /** 命中的检查类型约束；不限时为 null */
  readonly matchedExamType: ExamType | null;
}

function normalizeBodyPart(bodyPart: string | null): string {
  return (bodyPart ?? '').trim().toLowerCase();
}

function normalizeExamType(examType: string | null): ExamType | null {
  if (examType === null) return null;
  const hit = EXAM_TYPES.find((t) => t === examType.trim());
  return hit ?? null;
}

/**
 * 择档规则（部位档 × 检查类型）。
 *
 * 现场口径，一个部位常常同时落在好几档上：写「肾动脉」时既踩到腹部的「肾」，
 * 也踩到血管的「肾动脉」。按下面三级判定，选最贴合的那一档：
 *
 * 1. **先看检查类型约束**：某档把部位限定在某些检查类型上（心超限定常规/急诊），
 *    而本次检查类型不在其中时，该档直接出局——不是回落，是这一档不适用。
 * 2. **再取最长关键词**：多个档都命中时，关键词越长越具体，取最长的那个。
 *    「肾动脉」（3 字）胜过「肾」（1 字），所以归血管档。
 * 3. **都不命中才回落默认档**，`fallback=true`，由调用方记一条提示。
 *
 * 回落**不等于静默**：可选传入 `onFallbackWarning` 收到一条 warning，
 * 供服务启动后与看板侧写日志；`evaluateRuleGate` 另外会把回落写进
 * `RULE_BASELINE_TIER_FALLBACK` 原因码与中文提示，见 rules.ts。
 */
export interface BaselineFallbackWarning {
  readonly tier: CalibrationTier;
  readonly bodyPart: string | null;
  readonly examType: string | null;
  readonly message: string;
}

export interface ResolveTierOptions {
  readonly onFallbackWarning?: (warning: BaselineFallbackWarning) => void;
}

export function resolveTier(
  table: CalibrationTable,
  bodyPart: string | null,
  examType: string | null,
  options: ResolveTierOptions = {},
): TierResolution {
  const part = normalizeBodyPart(bodyPart);
  const type = normalizeExamType(examType);

  if (part !== '') {
    interface Candidate {
      readonly tier: TierBaseline;
      readonly keyword: string;
      readonly examTypeBound: boolean;
    }
    const candidates: Candidate[] = [];
    for (const tier of table.tiers.values()) {
      if (tier.tier === table.defaultTier) continue;
      const examTypeBound = tier.examTypes.length > 0;
      if (examTypeBound && (type === null || !tier.examTypes.includes(type))) continue;
      let best: string | null = null;
      for (const kw of tier.bodyParts) {
        const needle = kw.toLowerCase();
        if (!part.includes(needle)) continue;
        if (best === null || needle.length > best.length) best = needle;
      }
      if (best !== null) candidates.push({ tier, keyword: best, examTypeBound });
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        // 1) 明确按检查类型限定过的档更贴合现场分档意图
        if (a.examTypeBound !== b.examTypeBound) return a.examTypeBound ? -1 : 1;
        // 2) 同等条件下关键词越长越具体
        if (a.keyword.length !== b.keyword.length) return b.keyword.length - a.keyword.length;
        // 3) 仍并列时按档名定序，保证同一份输入每次择档结果稳定可复现
        return a.tier.tier.localeCompare(b.tier.tier, 'zh-Hans-CN');
      });
      const winner = candidates[0];
      if (winner === undefined) {
        // 理论上不可达：candidates.length > 0 已把关；留一道闸免得以后改排序时静默产出 undefined 档
        throw new Error(`基线择档异常：部位「${bodyPart ?? ''}」候选档取不到`);
      }
      return {
        tier: winner.tier.tier,
        fallback: false,
        matchedBodyPart: winner.keyword,
        matchedExamType: winner.examTypeBound && type !== null ? type : null,
      };
    }
  }

  const resolution: TierResolution = {
    tier: table.defaultTier,
    fallback: true,
    matchedBodyPart: null,
    matchedExamType: type,
  };
  if (options.onFallbackWarning !== undefined) {
    options.onFallbackWarning({
      tier: resolution.tier,
      bodyPart: bodyPart ?? null,
      examType: examType ?? null,
      message:
        `部位「${bodyPart ?? '（未回传）'}」未命中 ${table.source} 的任何基线档` +
        `（检查类型「${examType ?? '（未回传）'}」），已回落到默认档「${resolution.tier}」，` +
        '该档区间判定须人工复核',
    });
  }
  return resolution;
}

/** 有效区间 = 常规区间向两端各放宽容差（闭区间，边界值算界内）。 */
export function effectiveRange(
  table: CalibrationTable,
  tier: CalibrationTier,
  tag: NumericTag,
): { readonly min: number; readonly max: number; readonly unit: string; readonly base: RangeSpec } {
  const baseline = table.tiers.get(tier);
  if (baseline === undefined) throw new Error(`基线档不存在：${tier}`);
  const base = baseline.ranges[tag];
  const tol = table.tolerance[tag];
  return { min: base.min - tol, max: base.max + tol, unit: base.unit, base };
}

/** 换算系数：把设备可能上报的其它单位折算到基线单位。 */
const UNIT_FACTORS: Readonly<Record<string, number>> = {
  MHz: 1,
  kHz: 0.001,
  // Hz 与 MHz 同族：1 Hz = 1e-6 MHz。写成 1 会让「5500000 Hz」折算后仍是 5500000，
  // 被区间门禁误判成天量频率（Task 22 边界用例查出）。
  Hz: 0.000001,
  cm: 1,
  mm: 0.1,
  dB: 1,
  fps: 1,
};

/**
 * 把参数值折算到基线单位。
 *
 * 单位不认识时**不折算也不报界外**：交由规则层记一条提示，由技师确认，
 * 避免把「单位写法不同」误判成「参数离谱」。
 */
export function normalizeToBaselineUnit(
  value: number,
  unit: string | null,
  baseUnit: string,
): { readonly value: number; readonly converted: boolean; readonly unitKnown: boolean } {
  if (unit === null || unit.trim() === '') {
    return { value, converted: false, unitKnown: false };
  }
  const from = unit.trim();
  if (from === baseUnit) return { value, converted: false, unitKnown: true };
  const factor = UNIT_FACTORS[from];
  if (factor === undefined || UNIT_FACTORS[baseUnit] === undefined) {
    return { value, converted: false, unitKnown: false };
  }
  return { value: value * (factor / UNIT_FACTORS[baseUnit]), converted: true, unitKnown: true };
}

/** 值是否落在有效区间内（闭区间）。 */
export function isWithinRange(table: CalibrationTable, tier: CalibrationTier, tag: NumericTag, value: number): boolean {
  const range = effectiveRange(table, tier, tag);
  return value >= range.min && value <= range.max;
}

/** 急诊识别：OBR-5 优先级 / 危急级别。中文「急」与 HL7 `STAT` 都算。 */
export function isEmergency(urgency: string | null): boolean {
  if (urgency === null) return false;
  const text = urgency.trim();
  if (text === '') return false;
  return /stat|急诊|加急|急/i.test(text);
}

/** 该检查类型允许的开单→采集时窗（分钟）。检查类型不认识时用一天兜底。 */
export function timeWindowFor(table: CalibrationTable, examType: string | null): number {
  const normalized = normalizeExamType(examType);
  if (normalized !== null) return table.timeWindowMinutes[normalized];
  return table.timeWindowMinutes[isEmergency(examType) ? '急诊' : '常规'] ?? DEFAULT_TIME_WINDOW_MINUTES_UNKNOWN;
}
