import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BASELINE_FIELD_ORDER,
  BASELINE_JSONL_FILENAME,
  BASELINE_JSONL_SCHEMA_VERSION,
  BASELINE_MANIFEST_FILENAME,
  BaselineExportError,
  exportBaseline,
  sha256,
  toJsonl,
  toJsonlLinesFromResults,
} from '../src/gate/baseline-export';
import {
  SAMPLE_CATEGORIES,
  SAMPLE_SET_VERSION,
  buildSampleSet,
  evaluateSampleSet,
} from '../src/gate/sample-set';
import { defaultCalibrationTable } from '../src/gate/calibration';

const cases = buildSampleSet();
const table = defaultCalibrationTable();
const evaluated = evaluateSampleSet(cases, table);

describe('对照样例集', () => {
  it('样例记录键唯一，四类现场都各有覆盖', () => {
    const keys = cases.map((c) => c.caseId);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBeGreaterThanOrEqual(20);

    for (const category of SAMPLE_CATEGORIES) {
      const bucket = cases.filter((c) => c.category === category);
      expect(bucket.length).toBeGreaterThanOrEqual(4);
    }
  });

  it('同一份代码两次构造的样例集逐字节一致（无随机、无当前时间）', () => {
    expect(JSON.stringify(buildSampleSet())).toBe(JSON.stringify(buildSampleSet()));
  });

  it('样例集版本号与 id 落在源模块常量上', () => {
    expect(SAMPLE_SET_VERSION).toMatch(/^\d{4}\.\d+\.\d+$/);
  });
});

describe('规则层基线导出', () => {
  it('同一输入两次导出字节完全一致', () => {
    const first = exportBaseline(evaluated, table);
    const second = exportBaseline(evaluateSampleSet(buildSampleSet(), table), table);

    expect(first.jsonl).toBe(second.jsonl);
    expect(first.manifest.jsonl_sha256).toBe(second.manifest.jsonl_sha256);
    expect(first.manifest.jsonl_bytes).toBe(second.manifest.jsonl_bytes);
    expect(JSON.stringify(first.manifest)).toBe(JSON.stringify(second.manifest));
    expect(first.jsonl.split('\n').filter(Boolean)).toHaveLength(cases.length);
  });

  it('每行 JSON 的键顺序与 BASELINE_FIELD_ORDER 契约一致', () => {
    const { lines } = exportBaseline(evaluated, table);
    for (const line of lines) {
      expect(Object.keys(line)).toEqual([...BASELINE_FIELD_ORDER]);
      expect(line.schema).toBe(BASELINE_JSONL_SCHEMA_VERSION);
    }
  });

  it('清单里的统计口径与行内容自洽', () => {
    const { lines, manifest } = exportBaseline(evaluated, table);
    expect(manifest.record_count).toBe(lines.length);
    expect(manifest.jsonl_lines).toBe(lines.length);
    expect(manifest.jsonl_sha256).toBe(sha256(exportBaseline(evaluated, table).jsonl));

    const byCategory = new Map<string, number>();
    for (const line of lines) byCategory.set(line.category, (byCategory.get(line.category) ?? 0) + 1);
    for (const category of SAMPLE_CATEGORIES) {
      expect(manifest.category_counts[category]).toBe(byCategory.get(category));
    }
    expect(manifest.blocking_count).toBe(lines.filter((l) => l.has_blocking === 1).length);
    expect(manifest.out_of_range_count).toBe(
      lines.reduce((acc, l) => acc + l.param_checks.filter((p) => p.in_range === 0).length, 0),
    );
    expect(manifest.tier_fallback_count).toBe(lines.filter((l) => l.tier_fallback === 1).length);
  });

  it('干净采集在规则层全绿：不缺项、不阻断、无界外', () => {
    const { lines } = exportBaseline(evaluated, table);
    for (const line of lines.filter((l) => l.category === 'clean')) {
      expect(line.missing_count, `${line.case_id} 缺项`).toBe(0);
      expect(line.has_blocking).toBe(0);
      expect(line.reason_codes).toEqual([]);
      expect(line.tier_fallback).toBe(0);
      expect(line.param_checks.every((p) => p.in_range === 1)).toBe(true);
    }
  });

  it('缺陷类样例：规则层判定与人工标注一致，标注为缺陷的必留原因码', () => {
    const { lines } = exportBaseline(evaluated, table);
    const defects = lines.filter((l) => l.category === 'combination' || l.category === 'dirty');
    expect(defects.length).toBeGreaterThanOrEqual(8);

    for (const line of defects) {
      // 判定值与标注值必须对齐——标注错了要改标注，不能让基线替规则背锅。
      expect(line.has_blocking, `${line.case_id} 阻断结论`).toBe(line.expected_blocking);
      for (const tag of line.expected_missing_tags) {
        expect(line.missing_tags, `${line.case_id} 缺项应含 ${tag}`).toContain(tag);
      }
      // 标成有缺陷的必须留下可追的原因码；
      // 规则层能自己吸收的脏数据（单位可折算、时间不可解析但只记提示）不硬要求，
      // 否则会把「不误报」这条结论逼成误报。
      if (line.expected_blocking === 1 || line.expected_missing_tags.length > 0) {
        expect(line.reason_codes.length, `${line.case_id} 应至少给出一条原因码`).toBeGreaterThan(0);
      }
    }

    // 反向：脏数据里必须真的存在「规则层自行吸收、不误报」的样本，
    // 这是对照实验要量的一件事（规则层误报率）。
    expect(defects.some((l) => l.has_blocking === 0 && l.reason_codes.length === 0)).toBe(true);
  });

  it('注释冲突类样例：数值全在容差内，多数仍只落在 model_only 字段', () => {
    const { lines } = exportBaseline(evaluated, table);
    const notes = lines.filter((l) => l.category === 'note_conflict');
    expect(notes.length).toBeGreaterThanOrEqual(4);
    for (const line of notes) {
      expect(line.param_checks.every((p) => p.in_range === 1), `${line.case_id} 数值应在容差内`).toBe(true);
    }

    // 对照组仍需成立：绝大多数注释冲突是规则层看不见的，疑点只落在 model_only。
    // 不是全部——标尺与深度的量程矛盾是可判定的跨字段冲突，组合缺陷规则会先拦下，
    // 那是规则层能力变强，不是样例标错，标注按实际行为改。
    const blind = notes.filter((l) => l.has_blocking === 0 && l.model_only.length > 0);
    expect(blind.length, '注释冲突对照组不能被组合规则吃光').toBeGreaterThanOrEqual(4);
    for (const line of blind) {
      expect(line.has_blocking).toBe(0);
      expect(line.model_only.length, `${line.case_id} 应留待模型判读的疑点`).toBeGreaterThan(0);
    }

    // 被组合规则拦下的那一条必须真的走了组合缺陷通道，而不是别的规则顺手报的
    const caught = notes.filter((l) => l.has_blocking === 1);
    expect(caught.map((l) => l.case_id)).toEqual(['ACC-NOTE-002']);
    expect(caught[0]!.model_only, '已被规则拦下，不该再算作模型专属疑点').toEqual([]);
    expect(caught[0]!.expected_blocking, '标注须跟着实际行为一起改').toBe(1);

    const hit = evaluated.find((e) => e.sample.caseId === 'ACC-NOTE-002')?.result.comboFindings ?? [];
    expect(hit.map((h) => h.ruleId)).toEqual(['COMBO_SCALE_EXCEEDS_DEPTH']);
  });

  it('单位可折算的脏数据不误判界外：mm→cm、Hz→MHz', () => {
    const { lines } = exportBaseline(evaluated, table);
    const mm = lines.find((l) => l.case_id === 'ACC-DIRTY-005');
    expect(mm).toBeDefined();
    const depth = mm?.param_checks.find((p) => p.tag === 'DEPTH');
    expect(depth?.value).toBe(12);
    expect(depth?.in_range).toBe(1);

    const hz = lines.find((l) => l.case_id === 'ACC-DIRTY-006');
    const freq = hz?.param_checks.find((p) => p.tag === 'FREQ');
    expect(freq?.value).toBe(5.5);
    expect(freq?.in_range).toBe(1);
  });

  it('部位无对应档时记档位回落，并把疑点写进 model_only', () => {
    const { lines } = exportBaseline(evaluated, table);
    const fallback = lines.filter((l) => l.tier_fallback === 1);
    expect(fallback.length).toBeGreaterThanOrEqual(1);
    for (const line of fallback) {
      expect(line.tier).toBe('默认');
      expect(line.advisory_count).toBeGreaterThan(0);
    }
  });

  it('时间不可解析的样例不给编造的间隔分钟数', () => {
    const { lines } = exportBaseline(evaluated, table);
    const dirty = lines.find((l) => l.case_id === 'ACC-DIRTY-003');
    expect(dirty?.elapsed_minutes).toBeNull();
    expect(dirty?.within_window).toBe(0);
    expect(dirty?.reason_codes).toContain('RULE_TIME_UNPARSABLE');
  });

  it('记录键重复与空样例集都被显式拒绝，不产出半截基线', () => {
    expect(() => exportBaseline([], table)).toThrow(BaselineExportError);
    expect(() => exportBaseline([], table)).toThrow(/拒绝导出空基线/);

    const duplicated = [
      evaluated[0]!,
      { sample: { ...evaluated[0]!.sample, title: '重复键' }, result: evaluated[0]!.result },
    ];
    expect(() => exportBaseline(duplicated, table)).toThrow(/样例记录键重复/);
  });

  it('无样例标注的规则结果也能导出，供真实记录走同一条导出路径', () => {
    const { lines } = exportBaseline(evaluated, table);
    const bare = toJsonlLinesFromResults(evaluated.map((e) => e.result));
    expect(bare).toHaveLength(lines.length);
    expect(Object.keys(bare[0]!)).toEqual([...BASELINE_FIELD_ORDER]);
    expect(bare[0]!.category).toBe('unlabeled');
    expect(bare[0]!.model_only).toEqual([]);
    expect(toJsonl(bare).split('\n').filter(Boolean)).toHaveLength(evaluated.length);
  });

  it('落盘产出的文件内容与内存结果一致', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ugc-baseline-'));
    try {
      const result = exportBaseline(evaluated, table, { outDir: dir, calibrationSource: 'builtin' });
      expect(readFileSync(result.jsonlPath!, 'utf8')).toBe(result.jsonl);
      const manifest = JSON.parse(readFileSync(result.manifestPath!, 'utf8')) as Record<string, unknown>;
      expect(manifest['jsonl_sha256']).toBe(result.manifest.jsonl_sha256);
      expect(manifest['jsonl_file']).toBe(BASELINE_JSONL_FILENAME);
      expect(result.manifestPath!.endsWith(BASELINE_MANIFEST_FILENAME)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});