/**
 * 规则层基准输出导出：把规则判定结果落成**稳定结构**的 JSONL。
 *
 * 这是「规则基线 vs 模型判读」对照实验的数据源（Task 9 降级与基准对照、
 * Task 35 门禁跑分、Task 36 规模验收都喂这一份）。对照实验成立的前提是：
 *
 * 1. **同一输入两次导出逐字节一致**——不含当前时间、不含随机、不依赖目录遍历顺序；
 * 2. **字段顺序固定**——键按 `BASELINE_FIELD_ORDER` 声明顺序插入，不靠对象字面量顺序碰运气；
 * 3. **字段一经确定不再随意变更**——新增字段须升 `BASELINE_JSONL_SCHEMA_VERSION`，
 *    旧基线文件才能被识别为「不是同一套口径」而不是静默错位。
 *
 * 领域背景：这份 JSONL 是院内做「同一批采集记录，规则看一遍、模型看一遍」
 * 的底稿，不是给人直接读的报表——数字给对照脚本用，人看的清单在判定侧。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CalibrationTable } from './calibration';
import type { BaselineRecord, RuleGateResult } from './rules';
import { toBaselineRecord } from './rules';
import type { EvaluatedSample, SampleCase, SampleCategory } from './sample-set';
import { SAMPLE_CATEGORIES, SAMPLE_SET_ID, SAMPLE_SET_VERSION } from './sample-set';

/** JSONL 行结构版本。字段增删改一律升版本号。 */
export const BASELINE_JSONL_SCHEMA_VERSION = 'baseline.rules.v1';

/** JSONL 文件名与清单文件名。 */
export const BASELINE_JSONL_FILENAME = 'rules-baseline.jsonl';
export const BASELINE_MANIFEST_FILENAME = 'baseline-manifest.json';

export const BASELINE_EXPORT_ERROR_CODES = [
  'BASELINE_EXPORT_NO_SAMPLES',
  'BASELINE_EXPORT_DUPLICATE_KEY',
  'BASELINE_EXPORT_FIELD_ORDER',
] as const;
export type BaselineExportErrorCode = (typeof BASELINE_EXPORT_ERROR_CODES)[number];

export class BaselineExportError extends Error {
  readonly code: BaselineExportErrorCode;

  constructor(code: BaselineExportErrorCode, message: string) {
    super(message);
    this.name = 'BaselineExportError';
    this.code = code;
  }
}

/** 参数核验行。字段顺序同样固定。 */
export interface BaselineParamCheckLine {
  readonly tag: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly in_range: 0 | 1;
}

/**
 * JSONL 的一行 = 样例标识 + 规则层判定结果 + 人工标注的期望值。
 *
 * 期望值（`expected_*`）跟判定值同表存放，是为了让对照脚本在同一次读取里
 * 既能算模型判读的召回（对着 `expected_*` 算），又能算规则层的误报——
 * 标签只作参照，**不参与**任何门禁判定。
 */
export interface BaselineJsonlLine {
  readonly schema: string;
  readonly case_id: string;
  readonly category: string;
  readonly title: string;
  readonly tier: string;
  readonly tier_fallback: 0 | 1;
  readonly baseline_source: string;
  readonly missing_count: number;
  readonly missing_tags: readonly string[];
  readonly reason_codes: readonly string[];
  readonly elapsed_minutes: number | null;
  readonly window_minutes: number;
  readonly within_window: 0 | 1;
  readonly param_checks: readonly BaselineParamCheckLine[];
  readonly advisory_count: number;
  readonly has_blocking: 0 | 1;
  readonly expected_blocking: 0 | 1;
  readonly expected_missing_tags: readonly string[];
  readonly model_only: readonly string[];
}

/**
 * JSONL 字段顺序（**契约**）。新增字段只能追加在末尾，且必须同时升
 * `BASELINE_JSONL_SCHEMA_VERSION`——对照脚本按此顺序校验，不按运行时对象顺序。
 */
export const BASELINE_FIELD_ORDER = [
  'schema',
  'case_id',
  'category',
  'title',
  'category_label',
  'tier',
  'tier_fallback',
  'baseline_source',
  'missing_count',
  'missing_tags',
  'reason_codes',
  'elapsed_minutes',
  'window_minutes',
  'within_window',
  'param_checks',
  'advisory_count',
  'has_blocking',
  'expected_blocking',
  'expected_missing_tags',
  'model_only',
] as const;

/** 对照脚本取「这条记录该不该被模型看出来的疑点」时读的字段。 */
export const MODEL_ONLY_FIELD = 'model_only';

function orderedParamChecks(record: BaselineRecord): BaselineParamCheckLine[] {
  return record.param_checks.map((p) => ({
    tag: p.tag,
    value: p.value,
    min: p.min,
    max: p.max,
    in_range: p.in_range,
  }));
}

/**
 * 把一次规则判定 + 样例标注转成 JSONL 行。
 *
 * 键按 `BASELINE_FIELD_ORDER` 逐个插入：`JSON.stringify` 对非数字字符串键
 * 按插入顺序输出，因此这里显式构造就是显式定序。
 */
export function toJsonlLine(
  record: BaselineRecord,
  sample?: Pick<SampleCase, 'caseId' | 'category' | 'title' | 'expectation'>,
): BaselineJsonlLine {
  const line = {
    schema: BASELINE_JSONL_SCHEMA_VERSION,
    case_id: record.record_key,
    category: sample?.category ?? 'unlabeled',
    title: sample?.title ?? '',
    category_label: sample ? CATEGORY_LABELS[sample.category] : '',
    tier: record.tier,
    tier_fallback: record.tier_fallback,
    baseline_source: record.baseline_source,
    missing_count: record.missing_count,
    missing_tags: [...record.missing_tags],
    reason_codes: [...record.reason_codes],
    elapsed_minutes: record.elapsed_minutes,
    window_minutes: record.window_minutes,
    within_window: record.within_window,
    param_checks: orderedParamChecks(record),
    advisory_count: record.advisory_count,
    has_blocking: record.has_blocking,
    expected_blocking: sample ? (sample.expectation.hasBlocking ? 1 : 0) : 0,
    expected_missing_tags: sample ? [...sample.expectation.missingTags] : [],
    model_only: sample ? [...sample.expectation.modelOnly] : [],
  } as const;

  // 顺序校验：漏写字段会在这里当场暴露，不留到导出后才发现。
  assertFieldOrder(line);
  return line;
}

const CATEGORY_LABELS: Record<SampleCategory, string> = {
  clean: '干净采集',
  combination: '组合缺陷',
  note_conflict: '注释冲突',
  dirty: '脏数据',
};

/** 键顺序与契约不符时抛错——宁可导出失败，也不要产出一份口径错位的基线。 */
function assertFieldOrder(line: BaselineJsonlLine): void {
  const actual = Object.keys(line);
  const expected = [...BASELINE_FIELD_ORDER];
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) {
    throw new BaselineExportError(
      'BASELINE_EXPORT_FIELD_ORDER',
      `JSONL 字段顺序与 BASELINE_FIELD_ORDER 不一致：实际 [${actual.join(',')}]`,
    );
  }
}

/** 行数组 → JSONL 文本。每行以 \n 结尾（含最后一行），便于 `wc -l` 直接数条数。 */
export function toJsonl(lines: readonly BaselineJsonlLine[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join('');
}

/** 规则判定结果数组 → JSONL 行数组（无样例标注，对真实记录用）。 */
export function toJsonlLinesFromResults(results: readonly RuleGateResult[]): BaselineJsonlLine[] {
  return results.map((result) => toJsonlLine(toBaselineRecord(result)));
}

export interface BaselineManifest {
  readonly schema: string;
  readonly sample_set_id: string;
  readonly sample_set_version: string;
  readonly calibration_source: string;
  readonly calibration_default_tier: string;
  readonly record_count: number;
  readonly category_counts: Readonly<Record<string, number>>;
  readonly blocking_count: number;
  readonly expected_blocking_count: number;
  readonly out_of_range_count: number;
  readonly tier_fallback_count: number;
  readonly advisory_count: number;
  readonly jsonl_file: string;
  readonly jsonl_bytes: number;
  readonly jsonl_lines: number;
  readonly jsonl_sha256: string;
}

export interface BaselineExportResult {
  readonly jsonl: string;
  readonly lines: readonly BaselineJsonlLine[];
  readonly manifest: BaselineManifest;
  readonly jsonlPath: string | null;
  readonly manifestPath: string | null;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface ExportBaselineOptions {
  /** 输出目录；不传则只返回文本，不落盘 */
  readonly outDir?: string;
  /** 基线档来源标识，写进每一行与 manifest */
  readonly calibrationSource?: string;
}

/**
 * 生成规则层基线。
 *
 * 不传 `outDir` 时纯内存计算，便于测试断言「两次导出字节一致」；
 * 传 `outDir` 时额外落 `rules-baseline.jsonl` 与 `baseline-manifest.json`。
 */
export function exportBaseline(
  evaluated: readonly EvaluatedSample[],
  table: CalibrationTable,
  options: ExportBaselineOptions = {},
): BaselineExportResult {
  if (evaluated.length === 0) {
    throw new BaselineExportError('BASELINE_EXPORT_NO_SAMPLES', '样例集为空，拒绝导出空基线');
  }

  const seen = new Set<string>();
  for (const { sample, result } of evaluated) {
    if (seen.has(sample.caseId)) {
      throw new BaselineExportError(
        'BASELINE_EXPORT_DUPLICATE_KEY',
        `样例记录键重复：${sample.caseId}。对照实验要求 record_key 唯一，请先修样例集`,
      );
    }
    seen.add(sample.caseId);
    if (result.recordKey !== sample.caseId) {
      throw new BaselineExportError(
        'BASELINE_EXPORT_DUPLICATE_KEY',
        `样例 ${sample.caseId} 的判定结果记录键为 ${result.recordKey}，两者须一致`,
      );
    }
  }

  const calibrationSource = options.calibrationSource ?? table.source;
  const lines = evaluated.map(({ sample, result }) =>
    toJsonlLine(toBaselineRecord(result), sample),
  );
  const jsonl = toJsonl(lines);

  const categoryCounts: Record<string, number> = {};
  for (const category of SAMPLE_CATEGORIES) categoryCounts[category] = 0;
  for (const line of lines) categoryCounts[line.category] = (categoryCounts[line.category] ?? 0) + 1;

  const manifest: BaselineManifest = {
    schema: BASELINE_JSONL_SCHEMA_VERSION,
    sample_set_id: SAMPLE_SET_ID,
    sample_set_version: SAMPLE_SET_VERSION,
    calibration_source: calibrationSource,
    calibration_default_tier: table.defaultTier,
    record_count: lines.length,
    category_counts: categoryCounts,
    blocking_count: lines.filter((l) => l.has_blocking === 1).length,
    expected_blocking_count: lines.filter((l) => l.expected_blocking === 1).length,
    out_of_range_count: lines.reduce(
      (acc, l) => acc + l.param_checks.filter((p) => p.in_range === 0).length,
      0,
    ),
    tier_fallback_count: lines.filter((l) => l.tier_fallback === 1).length,
    advisory_count: lines.reduce((acc, l) => acc + l.advisory_count, 0),
    jsonl_file: BASELINE_JSONL_FILENAME,
    jsonl_bytes: Buffer.byteLength(jsonl, 'utf8'),
    jsonl_lines: lines.length,
    jsonl_sha256: sha256(jsonl),
  };

  if (options.outDir === undefined) {
    return { jsonl, lines, manifest, jsonlPath: null, manifestPath: null };
  }

  mkdirSync(options.outDir, { recursive: true });
  const jsonlPath = join(options.outDir, BASELINE_JSONL_FILENAME);
  const manifestPath = join(options.outDir, BASELINE_MANIFEST_FILENAME);
  writeFileSync(jsonlPath, jsonl, 'utf8');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { jsonl, lines, manifest, jsonlPath, manifestPath };
}