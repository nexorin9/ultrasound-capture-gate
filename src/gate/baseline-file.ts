/**
 * 参数容差基线文件：加载、合法性校验与环境变量覆盖。
 *
 * 现场说法：基线是**资产**，不是代码里的常量。科室要按本院机器型号与探头标定区间，
 * 就得能改一份文件、不重新编译。加载口径有三条：
 *
 * 1. **随仓库分发一份**：`baselines/ultrasound-baseline.json` 是现场起步用的缺省基线，
 *    内容与 `calibration.ts` 的内置表逐字一致（由 tests 对照用例守住）。
 * 2. **环境变量覆盖**：`BASELINE_PATH` 指向科室自己维护的那份；
 *    设为 `builtin`（或留空）时用内置表，便于现场排障时先绕开自定义基线。
 * 3. **非法即启动失败**：基线错了还带着跑，等于用错区间判准入。
 *    因此文件读不到 / JSON 不合法 / 区间上下限颠倒 / 容差为负，一律抛带**明确错误码**
 *    的 `BaselineError`，由启动流程转成非零退出，不做「跳过用默认」。
 */

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CALIBRATION_TIERS,
  EXAM_TYPES,
  NUMERIC_TAGS,
  createCalibrationTable,
  defaultCalibrationTable,
  resolveTier,
  type CalibrationTable,
  type CalibrationTier,
  type ExamType,
  type NumericTag,
  type RangeSpec,
  type TierBaseline,
  type TierResolution,
  type ToleranceTable,
} from './calibration.js';

/** 基线文件加载期的错误码。运维按码定位，不靠读堆栈猜。 */
export const BASELINE_ERROR_CODES = [
  'BASELINE_FILE_NOT_FOUND',
  'BASELINE_FILE_UNREADABLE',
  'BASELINE_FILE_INVALID_JSON',
  'BASELINE_FILE_INVALID_SCHEMA',
  'BASELINE_UNKNOWN_TIER',
  'BASELINE_DUPLICATE_TIER',
  'BASELINE_MISSING_TAG_RANGE',
  'BASELINE_UNKNOWN_TAG',
  'BASELINE_INVALID_RANGE',
  'BASELINE_INVALID_TOLERANCE',
  'BASELINE_INVALID_TIME_WINDOW',
  'BASELINE_UNKNOWN_EXAM_TYPE',
  'BASELINE_UNKNOWN_DEFAULT_TIER',
] as const;

export type BaselineErrorCode = (typeof BASELINE_ERROR_CODES)[number];

export class BaselineError extends Error {
  readonly code: BaselineErrorCode;
  /** 出错位置，如 `tiers[2].ranges.DEPTH` */
  readonly pointer: string;

  constructor(code: BaselineErrorCode, pointer: string, message: string) {
    super(`[${code}] ${pointer}: ${message}`);
    this.name = 'BaselineError';
    this.code = code;
    this.pointer = pointer;
  }
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** 随仓库分发的缺省基线（相对本文件 `../../baselines/ultrasound-baseline.json`）。 */
export const PACKAGED_BASELINE_PATH = resolvePath(MODULE_DIR, '../../baselines/ultrasound-baseline.json');

/** `BASELINE_PATH=builtin` 时显式回落到内置表。 */
export const BASELINE_BUILTIN_ALIAS = 'builtin';

type Json = Record<string, unknown>;

function isPlainObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, pointer: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', pointer, '必须是非空字符串');
  }
  return value.trim();
}

function requireFiniteNumber(value: unknown, pointer: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', pointer, '必须是有限数值');
  }
  return value;
}

function requireStringArray(value: unknown, pointer: string): string[] {
  if (!Array.isArray(value)) {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', pointer, '必须是字符串数组');
  }
  return value.map((item, i) => requireString(item, `${pointer}[${i}]`));
}

function requireTierName(value: unknown, pointer: string): CalibrationTier {
  const name = requireString(value, pointer);
  if (!CALIBRATION_TIERS.includes(name as CalibrationTier)) {
    throw new BaselineError(
      'BASELINE_UNKNOWN_TIER',
      pointer,
      `未知部位档「${name}」；可用档位：${CALIBRATION_TIERS.join(' / ')}`,
    );
  }
  return name as CalibrationTier;
}

function parseRange(value: unknown, pointer: string): RangeSpec {
  if (!isPlainObject(value)) {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', pointer, '必须是 { min, max, unit } 对象');
  }
  const min = requireFiniteNumber(value['min'], `${pointer}.min`);
  const max = requireFiniteNumber(value['max'], `${pointer}.max`);
  const unit = requireString(value['unit'], `${pointer}.unit`);
  if (!(max > min)) {
    throw new BaselineError(
      'BASELINE_INVALID_RANGE',
      pointer,
      `区间上下限非法：min=${min} max=${max}，必须满足 max > min（容差另由 tolerance 放宽，不写进本区间）`,
    );
  }
  return { min, max, unit };
}

function parseTier(value: unknown, index: number): TierBaseline {
  const pointer = `tiers[${index}]`;
  if (!isPlainObject(value)) {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', pointer, '必须是对象');
  }
  const tier = requireTierName(value['tier'], `${pointer}.tier`);

  const rawBodyParts = value['bodyParts'];
  const bodyParts =
    rawBodyParts === undefined ? [] : requireStringArray(rawBodyParts, `${pointer}.bodyParts`);

  const rawExamTypes = value['examTypes'];
  const examTypes: ExamType[] =
    rawExamTypes === undefined
      ? []
      : requireStringArray(rawExamTypes, `${pointer}.examTypes`).map((et, i) => {
          if (!EXAM_TYPES.includes(et as ExamType)) {
            throw new BaselineError(
              'BASELINE_UNKNOWN_EXAM_TYPE',
              `${pointer}.examTypes[${i}]`,
              `未知检查类型「${et}」；可用：${EXAM_TYPES.join(' / ')}`,
            );
          }
          return et as ExamType;
        });

  const rawRanges = value['ranges'];
  if (!isPlainObject(rawRanges)) {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', `${pointer}.ranges`, '必须是对象');
  }
  const ranges = {} as Record<NumericTag, RangeSpec>;
  for (const [key, spec] of Object.entries(rawRanges)) {
    if (!NUMERIC_TAGS.includes(key as NumericTag)) {
      throw new BaselineError(
        'BASELINE_UNKNOWN_TAG',
        `${pointer}.ranges.${key}`,
        `未定义的采集参数「${key}」；本轮门禁参数：${NUMERIC_TAGS.join(' / ')}`,
      );
    }
  }
  for (const tag of NUMERIC_TAGS) {
    const spec = rawRanges[tag];
    if (spec === undefined) {
      throw new BaselineError(
        'BASELINE_MISSING_TAG_RANGE',
        `${pointer}.ranges.${tag}`,
        `档位「${tier}」必须给 ${tag} 区间，不允许留空后由别处补`,
      );
    }
    ranges[tag] = parseRange(spec, `${pointer}.ranges.${tag}`);
  }

  return { tier, bodyParts, examTypes, ranges };
}

/**
 * 校验并装载一份基线文档（纯函数，不碰文件系统，便于单测直接喂非法文档）。
 *
 * @param raw JSON.parse 后的任意值
 * @param sourceLabel 来源标识，写进 `CalibrationTable.source` 供基准对照追溯
 * @returns 基线表 + 加载期告警（不致命，例如关键词跨档重叠）
 */
export function buildCalibrationTableFromDocument(
  raw: unknown,
  sourceLabel: string,
): { table: CalibrationTable; warnings: string[] } {
  if (!isPlainObject(raw)) {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', '$', '基线文件根节点必须是对象');
  }
  if (!Array.isArray(raw['tiers'])) {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', 'tiers', '必须是数组，且至少含默认档');
  }
  const tiersRaw = raw['tiers'] as unknown[];
  if (tiersRaw.length === 0) {
    throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', 'tiers', '至少要给一个部位档（含默认档）');
  }

  const tiers = tiersRaw.map(parseTier);
  const seen = new Set<CalibrationTier>();
  for (const [i, tier] of tiers.entries()) {
    if (seen.has(tier.tier)) {
      throw new BaselineError('BASELINE_DUPLICATE_TIER', `tiers[${i}].tier`, `档位「${tier.tier}」重复定义`);
    }
    seen.add(tier.tier);
  }

  const defaultTier =
    raw['defaultTier'] === undefined ? '默认' : requireTierName(raw['defaultTier'], 'defaultTier');
  if (!seen.has(defaultTier)) {
    throw new BaselineError(
      'BASELINE_UNKNOWN_DEFAULT_TIER',
      'defaultTier',
      `默认档「${defaultTier}」未在 tiers 中定义；缺档部位要回落到的档必须真实存在`,
    );
  }

  let tolerance: Record<string, number> | undefined;
  if (raw['tolerance'] !== undefined) {
    if (!isPlainObject(raw['tolerance'])) {
      throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', 'tolerance', '必须是对象');
    }
    for (const [tag, value] of Object.entries(raw['tolerance'])) {
      if (!NUMERIC_TAGS.includes(tag as NumericTag)) {
        throw new BaselineError('BASELINE_UNKNOWN_TAG', `tolerance.${tag}`, `未定义的采集参数「${tag}」`);
      }
      const tol = requireFiniteNumber(value, `tolerance.${tag}`);
      if (tol < 0) {
        throw new BaselineError(
          'BASELINE_INVALID_TOLERANCE',
          `tolerance.${tag}`,
          `容差必须是非负数，收到 ${tol}；容差向区间两端各放宽该值`,
        );
      }
    }
    tolerance = raw['tolerance'] as Record<string, number>;
  }

  let timeWindowMinutes: Record<string, number> | undefined;
  if (raw['timeWindowMinutes'] !== undefined) {
    if (!isPlainObject(raw['timeWindowMinutes'])) {
      throw new BaselineError('BASELINE_FILE_INVALID_SCHEMA', 'timeWindowMinutes', '必须是对象');
    }
    for (const [et, value] of Object.entries(raw['timeWindowMinutes'])) {
      if (!EXAM_TYPES.includes(et as ExamType)) {
        throw new BaselineError('BASELINE_UNKNOWN_EXAM_TYPE', `timeWindowMinutes.${et}`, `未知检查类型「${et}」`);
      }
      const minutes = requireFiniteNumber(value, `timeWindowMinutes.${et}`);
      if (minutes <= 0) {
        throw new BaselineError(
          'BASELINE_INVALID_TIME_WINDOW',
          `timeWindowMinutes.${et}`,
          `开单→采集时窗必须是正分钟数，收到 ${minutes}`,
        );
      }
    }
    timeWindowMinutes = raw['timeWindowMinutes'] as Record<string, number>;
  }

  const declaredSource = raw['source'];
  const table = createCalibrationTable({
    tiers,
    defaultTier,
    tolerance: tolerance as unknown as Partial<ToleranceTable>,
    timeWindowMinutes: timeWindowMinutes as unknown as Partial<Record<ExamType, number>>,
    source: typeof declaredSource === 'string' && declaredSource.trim() !== ''
      ? declaredSource.trim()
      : sourceLabel,
  });

  return { table, warnings: collectWarnings(table) };
}

/**
 * 加载期告警：不算错，但要让人看见。
 * 目前报的是**跨档关键词包含关系**——例如「肾」（腹部）被「肾动脉」（血管）包含。
 * 这类重叠由择档的「取最长关键词」兜住，但它同时意味着：部位里只有「肾」二字时
 * 会被判成腹部、带了「肾动脉」三字就判成血管。现场改基线时容易改出真正的冲突
 * （两个档同长关键词、或者把某档的关键词写得比另一档更泛），所以在加载期点名。
 */
function collectWarnings(table: CalibrationTable): string[] {
  interface Entry {
    readonly tier: CalibrationTier;
    readonly keyword: string;
  }
  const entries: Entry[] = [];
  for (const tier of table.tiers.values()) {
    if (tier.tier === table.defaultTier) continue;
    for (const kw of tier.bodyParts) entries.push({ tier: tier.tier, keyword: kw });
  }

  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const outer of entries) {
    for (const inner of entries) {
      if (outer.tier === inner.tier) continue;
      if (inner.keyword === outer.keyword) continue;
      if (!inner.keyword.includes(outer.keyword)) continue;
      const key = `${outer.tier}:${outer.keyword}>${inner.tier}:${inner.keyword}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push(
        `关键词「${outer.keyword}」（${outer.tier} 档）被「${inner.keyword}」（${inner.tier} 档）包含；` +
          '择档按命中最长关键词处理，现场若不认可请调整关键词粒度',
      );
    }
  }
  if (warnings.length > 0) {
    warnings.push(`本次加载共检出 ${warnings.length} 处跨档关键词包含关系`);
  }
  return warnings;
}

export interface LoadBaselineResult {
  readonly table: CalibrationTable;
  readonly warnings: string[];
  /** 实际采用的基线路径；builtin 表为 null */
  readonly path: string | null;
}

/** 从指定文件路径加载基线。 */
export function loadCalibrationTableFromFile(filePath: string): LoadBaselineResult {
  const absolute = isAbsolute(filePath) ? filePath : resolvePath(process.cwd(), filePath);
  let text: string;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new BaselineError(
        'BASELINE_FILE_NOT_FOUND',
        'BASELINE_PATH',
        `基线文件不存在：${absolute}；留空或设为 ${BASELINE_BUILTIN_ALIAS} 则使用内置基线`,
      );
    }
    throw new BaselineError('BASELINE_FILE_UNREADABLE', 'BASELINE_PATH', `基线文件读不出：${absolute}（${code ?? '未知错误'}）`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new BaselineError('BASELINE_FILE_INVALID_JSON', absolute, `JSON 解析失败：${(err as Error).message}`);
  }
  const built = buildCalibrationTableFromDocument(raw, absolute);
  return { table: built.table, warnings: built.warnings, path: absolute };
}

/**
 * 按环境变量口径装载基线：`loadCalibrationTable()` 保持零参可调用，
 * 内部读取 `process.env.BASELINE_PATH`。
 */
export function loadCalibrationTable(
  env: Record<string, string | undefined> = process.env,
): LoadBaselineResult {
  const raw = env['BASELINE_PATH']?.trim();
  if (raw === undefined || raw === '' || raw.toLowerCase() === BASELINE_BUILTIN_ALIAS) {
    return { table: defaultCalibrationTable(), warnings: [], path: null };
  }
  return loadCalibrationTableFromFile(raw);
}

/** 告警落地口：业务层注入自己的 logger，缺省走 console.warn。 */
export type BaselineWarningSink = (level: 'warn' | 'info', message: string) => void;

const CONSOLE_SINK: BaselineWarningSink = (level, message) => {
  if (level === 'warn') console.warn(message);
  else console.info(message);
};

/**
 * 拿到一个「带回落告警的择档器」。
 *
 * 择档本身是纯判定，落不到日志上；这里把 `resolveTier` 的回落事件接到 sink 上，
 * 让「这个部位没档、按默认区间判的」这件事在运行日志里留得下痕迹——
 * 否则等于拿一个不知道适不适用于本部位档的区间去判准入。
 */
export function createTierResolver(
  table: CalibrationTable,
  sink: BaselineWarningSink = CONSOLE_SINK,
): (bodyPart: string | null, examType: string | null) => TierResolution {
  return (bodyPart, examType) =>
    resolveTier(table, bodyPart, examType, {
      onFallbackWarning: (w) => sink('warn', `[BASELINE_TIER_FALLBACK] ${table.source}: ${w.message}`),
    });
}
