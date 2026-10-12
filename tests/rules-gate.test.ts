/**
 * 确定性规则门禁与参数容差基线测试。
 *
 * 覆盖 Task 6 的四类必测点：**边界值（正好等于容差上下限）**、**缺项**、
 * **时窗越界**、**危急级别缺失**；另加择档回落、单位折算与基准对照产物结构。
 * 脏数据与生僻边界的扩展用例由 `tests/rules-boundary/` 单独成组维护。
 */

import { describe, expect, it } from 'vitest';

import {
  ACQUISITION_TAG_LABELS,
  type AcquisitionParam,
  type AcquisitionTag,
} from '../src/inbound/parsers/types.js';
import {
  createCalibrationTable,
  defaultCalibrationTable,
  effectiveRange,
  isEmergency,
  normalizeToBaselineUnit,
  resolveTier,
  timeWindowFor,
} from '../src/gate/calibration.js';
import {
  REQUIRED_ACQUISITION_TAGS,
  collectMissingItems,
  evaluateRuleGate,
  parseGateTimestamp,
  toBaselineRecord,
  toBaselineRecords,
  type RuleGateInput,
} from '../src/gate/rules.js';

function param(tag: AcquisitionTag, value: string | null, numeric: number | null, unit: string | null): AcquisitionParam {
  return { tag, identifier: tag, value, numeric, unit, setId: 1, occurrence: 1 };
}

function num(tag: AcquisitionTag, value: number, unit: string): AcquisitionParam {
  return param(tag, String(value), value, unit);
}

function text(tag: AcquisitionTag, value: string): AcquisitionParam {
  return param(tag, value, null, null);
}

/** 一条「各项齐全、完全合格」的腹部常规采集，用作各用例的基线输入。 */
function completeInput(overrides: Partial<RuleGateInput> = {}): RuleGateInput {
  return {
    recordKey: 'ACC-0001',
    bodyPart: '肝脏+胆囊',
    examType: '常规',
    urgency: 'ROUTINE',
    orderTime: '2026-03-04T09:00:00',
    capturedAt: '2026-03-04T10:00:00',
    params: {
      FREQ: num('FREQ', 3.5, 'MHz'),
      DEPTH: num('DEPTH', 12, 'cm'),
      GAIN: num('GAIN', 55, 'dB'),
      FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
      SCALE: text('SCALE', 'A 段 5cm 间隔'),
      POSITION: text('POSITION', '右肝斜位'),
    },
    ...overrides,
  };
}

describe('参数容差基线：择档与有效区间', () => {
  const table = defaultCalibrationTable();

  it('按部位关键词命中档位，且不回落', () => {
    expect(resolveTier(table, '肝脏+胆囊', '常规')).toMatchObject({ tier: '腹部', fallback: false });
    expect(resolveTier(table, '甲状腺', '常规').tier).toBe('浅表');
    expect(resolveTier(table, '心脏', '常规').tier).toBe('心脏');
    expect(resolveTier(table, '颈动脉', '常规').tier).toBe('血管');
  });

  it('部位未命中任何档时回落到默认档并标记 fallback', () => {
    const hit = resolveTier(table, '眼球', '常规');
    expect(hit).toMatchObject({ tier: '默认', fallback: true, matchedBodyPart: null });
  });

  it('有效区间 = 常规区间向两端各放宽容差，且为闭区间', () => {
    // 腹部 FREQ 常规 2–6 MHz，容差 1.0 → 有效区间 [1, 7]
    const range = effectiveRange(table, '腹部', 'FREQ');
    expect(range.base).toMatchObject({ min: 2, max: 6, unit: 'MHz' });
    expect(range.min).toBe(1);
    expect(range.max).toBe(7);
  });

  it('容差可配置：覆盖 GAIN 容差后有效区间随之改变', () => {
    const custom = createCalibrationTable({ tolerance: { GAIN: 20 }, source: 'test' });
    const range = effectiveRange(custom, '腹部', 'GAIN');
    expect(range.base).toMatchObject({ min: 30, max: 80 });
    expect(range.min).toBe(10);
    expect(range.max).toBe(100);
    expect(custom.source).toBe('test');
  });

  it('基线非法即抛错，不带半截基线运行', () => {
    expect(() =>
      createCalibrationTable({
        tolerance: { FREQ: -1 },
      }),
    ).toThrow(/容差非法/);
  });

  it('单位折算：kHz 折 MHz、mm 折 cm；不认识的单位不折算也不报界外', () => {
    expect(normalizeToBaselineUnit(3500, 'kHz', 'MHz')).toMatchObject({ value: 3.5, unitKnown: true, converted: true });
    expect(normalizeToBaselineUnit(120, 'mm', 'cm')).toMatchObject({ value: 12, unitKnown: true });
    expect(normalizeToBaselineUnit(3.5, 'MHz', 'MHz')).toMatchObject({ value: 3.5, unitKnown: true, converted: false });
    expect(normalizeToBaselineUnit(3.5, '伏特', 'MHz')).toMatchObject({ value: 3.5, unitKnown: false });
  });

  it('时窗按检查类型取，急诊收窄到 60 分钟', () => {
    expect(timeWindowFor(table, '常规')).toBe(1440);
    expect(timeWindowFor(table, '急诊')).toBe(60);
    expect(timeWindowFor(table, '床旁')).toBe(1440);
  });

  it('危急级别识别 STAT / 急诊 / 空白', () => {
    expect(isEmergency('STAT')).toBe(true);
    expect(isEmergency('急诊')).toBe(true);
    expect(isEmergency('ROUTINE')).toBe(false);
    expect(isEmergency('  ')).toBe(false);
    expect(isEmergency(null)).toBe(false);
  });
});

describe('时间解析', () => {
  it('解析 ISO、HL7 TS 原串与 SQLite 本地串', () => {
    expect(parseGateTimestamp('2026-03-04T10:00:00')).not.toBeNull();
    expect(parseGateTimestamp('20260304100000')).not.toBeNull();
    expect(parseGateTimestamp('202603041000')).not.toBeNull();
    expect(parseGateTimestamp('2026-03-04 10:00:00')).toBe(parseGateTimestamp('2026-03-04T10:00:00'));
  });

  it('不可解析的写法返回 null，不抛错', () => {
    expect(parseGateTimestamp('待补')).toBeNull();
    expect(parseGateTimestamp('20261304092000')).toBeNull();
    expect(parseGateTimestamp('')).toBeNull();
    expect(parseGateTimestamp(null)).toBeNull();
  });

  it('带时区偏移的 HL7 串与同一时刻的 ISO 串解析到同一刻', () => {
    expect(parseGateTimestamp('20260304100000+0800')).toBe(parseGateTimestamp('2026-03-04T10:00:00'));
  });
});

describe('逐 tag 必填校验与缺项集合', () => {
  it('各项齐全时无缺项', () => {
    const { missing } = collectMissingItems(completeInput());
    expect(missing).toEqual([]);
  });

  it('缺整条 OBX（解析层已判定 missingTags）与缺空值分别成条目，同一 tag 不重复计数', () => {
    const input = completeInput({
      missingTags: ['DEPTH', 'SCALE'],
      params: {
        ...completeInput().params,
        POSITION: param('POSITION', '   ', null, null),
      },
    });
    const { missing, codes } = collectMissingItems(input);
    expect(missing.map((m) => m.tag)).toEqual(['DEPTH', 'SCALE', 'POSITION']);
    expect(codes).toEqual(['RULE_MISSING_TAG', 'RULE_MISSING_TAG', 'RULE_TAG_EMPTY_VALUE']);
    const labels = missing.map((m) => (m.tag === null ? m.label : ACQUISITION_TAG_LABELS[m.tag]));
    expect(labels).toEqual([ACQUISITION_TAG_LABELS.DEPTH, ACQUISITION_TAG_LABELS.SCALE, ACQUISITION_TAG_LABELS.POSITION]);
  });

  it('数值型参数有值但不是数字，记「取不到数值」', () => {
    const base = completeInput();
    const { missing, codes } = collectMissingItems({
      ...base,
      params: { ...base.params, FREQ: param('FREQ', 'NA', null, 'MHz') },
    });
    expect(codes).toContain('RULE_TAG_NOT_NUMERIC');
    expect(missing[0]).toMatchObject({ tag: 'FREQ', code: 'RULE_TAG_NOT_NUMERIC' });
  });

  it('必填清单覆盖六个采集项', () => {
    expect([...REQUIRED_ACQUISITION_TAGS]).toEqual(['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE', 'SCALE', 'POSITION']);
  });

  it('缺项时规则层 hasBlocking=true，但不给出任何准入结论字段', () => {
    const result = evaluateRuleGate(completeInput({ missingTags: ['GAIN'] }));
    expect(result.hasBlocking).toBe(true);
    expect(result.reasonCodes).toContain('RULE_MISSING_TAG');
    expect(JSON.stringify(result)).not.toMatch(/准入|放行|approve|allow/i);
  });
});

describe('危急级别必填', () => {
  it('危急级别缺失进缺项集合并阻断', () => {
    const result = evaluateRuleGate(completeInput({ urgency: null }));
    expect(result.reasonCodes).toContain('RULE_MISSING_URGENCY');
    expect(result.missing).toContainEqual(expect.objectContaining({ label: '危急级别', tag: null }));
    expect(result.hasBlocking).toBe(true);
  });

  it('空白串等同缺失', () => {
    const result = evaluateRuleGate(completeInput({ urgency: '   ' }));
    expect(result.reasonCodes).toContain('RULE_MISSING_URGENCY');
  });
});

describe('时间窗越界', () => {
  it('常规采集 1 小时内完成不越界', () => {
    const result = evaluateRuleGate(completeInput());
    expect(result.timeWindow.elapsedMinutes).toBe(60);
    expect(result.timeWindow.withinWindow).toBe(true);
    expect(result.timeWindow.windowMinutes).toBe(1440);
    expect(result.hasBlocking).toBe(false);
  });

  it('急诊采集超出 60 分钟时窗即越界', () => {
    const result = evaluateRuleGate(
      completeInput({
        urgency: 'STAT',
        orderTime: '2026-03-04T09:00:00',
        capturedAt: '2026-03-04T11:00:00',
      }),
    );
    expect(result.timeWindow.windowMinutes).toBe(60);
    expect(result.timeWindow.elapsedMinutes).toBe(120);
    expect(result.timeWindow.withinWindow).toBe(false);
    expect(result.reasonCodes).toContain('RULE_TIME_OUT_OF_WINDOW');
    expect(result.hasBlocking).toBe(true);
  });

  it('时窗边界值：正好等于时窗上限不判越界，超一分钟即越界', () => {
    const atLimit = evaluateRuleGate(
      completeInput({ urgency: 'STAT', orderTime: '2026-03-04T09:00:00', capturedAt: '2026-03-04T10:00:00' }),
    );
    expect(atLimit.timeWindow.elapsedMinutes).toBe(60);
    expect(atLimit.reasonCodes).not.toContain('RULE_TIME_OUT_OF_WINDOW');
    expect(atLimit.hasBlocking).toBe(false);

    const overLimit = evaluateRuleGate(
      completeInput({ urgency: 'STAT', orderTime: '2026-03-04T09:00:00', capturedAt: '2026-03-04T10:01:00' }),
    );
    expect(overLimit.reasonCodes).toContain('RULE_TIME_OUT_OF_WINDOW');
    expect(overLimit.hasBlocking).toBe(true);
  });

  it('采集早于开单独算一条原因码', () => {
    const result = evaluateRuleGate(
      completeInput({ orderTime: '2026-03-04T10:00:00', capturedAt: '2026-03-04T09:00:00' }),
    );
    expect(result.timeWindow.beforeOrder).toBe(true);
    expect(result.reasonCodes).toContain('RULE_TIME_BEFORE_ORDER');
    expect(result.hasBlocking).toBe(true);
  });

  it('开单/采集时间缺失各成一条缺项，时间不可解析只记提示不阻断', () => {
    const noTimes = evaluateRuleGate(completeInput({ orderTime: null, capturedAt: null }));
    expect(noTimes.reasonCodes).toContain('RULE_MISSING_ORDER_TIME');
    expect(noTimes.reasonCodes).toContain('RULE_MISSING_CAPTURE_TIME');

    const dirty = evaluateRuleGate(completeInput({ capturedAt: '待补' }));
    expect(dirty.reasonCodes).toContain('RULE_TIME_UNPARSABLE');
    expect(dirty.advisories.join()).toContain('不是可解析的时间格式');
  });
});

describe('参数区间与容差边界', () => {
  it('参数落在有效区间内不报超界', () => {
    const result = evaluateRuleGate(completeInput());
    expect(result.paramChecks).toHaveLength(4);
    expect(result.paramChecks.every((c) => c.inRange)).toBe(true);
    expect(result.reasonCodes).not.toContain('RULE_PARAM_OUT_OF_RANGE');
  });

  it('边界值：正好等于容差上下限算界内，越过 0.1 即判超界', () => {
    const table = defaultCalibrationTable();
    const range = effectiveRange(table, '腹部', 'FREQ'); // 2–6 MHz，容差 1 → [1, 7]

    const atMin = evaluateRuleGate(
      completeInput({ params: { ...completeInput().params, FREQ: num('FREQ', range.min, 'MHz') } }),
    );
    expect(atMin.paramChecks.find((c) => c.tag === 'FREQ')?.inRange).toBe(true);
    expect(atMin.reasonCodes).not.toContain('RULE_PARAM_OUT_OF_RANGE');

    const atMax = evaluateRuleGate(
      completeInput({ params: { ...completeInput().params, FREQ: num('FREQ', range.max, 'MHz') } }),
    );
    expect(atMax.paramChecks.find((c) => c.tag === 'FREQ')?.inRange).toBe(true);
    expect(atMax.reasonCodes).not.toContain('RULE_PARAM_OUT_OF_RANGE');

    const below = evaluateRuleGate(
      completeInput({ params: { ...completeInput().params, FREQ: num('FREQ', range.min - 0.1, 'MHz') } }),
    );
    expect(below.paramChecks.find((c) => c.tag === 'FREQ')?.inRange).toBe(false);
    expect(below.reasonCodes).toContain('RULE_PARAM_OUT_OF_RANGE');
    // 超界只记不阻断：区间是给模型判读的结构化输入，能不能准入由判定引擎看上下文后定
    expect(below.hasBlocking).toBe(false);
  });

  it('同一部位不同档位给出不同区间判定（浅表深度 12cm 判超界，腹部不判）', () => {
    const params = { ...completeInput().params, DEPTH: num('DEPTH', 12, 'cm') };
    const abdomen = evaluateRuleGate(completeInput({ params }));
    const thyroid = evaluateRuleGate(completeInput({ params, bodyPart: '甲状腺' }));
    expect(abdomen.paramChecks.find((c) => c.tag === 'DEPTH')?.inRange).toBe(true);
    expect(thyroid.paramChecks.find((c) => c.tag === 'DEPTH')?.inRange).toBe(false);
    expect(thyroid.reasonCodes).toContain('RULE_PARAM_OUT_OF_RANGE');
  });

  it('单位折算后再判区间：3500 kHz 折 3.5 MHz 属腹部界内', () => {
    const result = evaluateRuleGate(
      completeInput({ params: { ...completeInput().params, FREQ: num('FREQ', 3500, 'kHz') } }),
    );
    const check = result.paramChecks.find((c) => c.tag === 'FREQ');
    expect(check).toMatchObject({ raw: 3500, value: 3.5, unitResolved: true, inRange: true });
  });

  it('单位不认识时记提示，区间结论不当作已核', () => {
    const result = evaluateRuleGate(
      completeInput({ params: { ...completeInput().params, GAIN: num('GAIN', 55, '档') } }),
    );
    expect(result.advisories.join()).toContain('单位');
    expect(result.paramChecks.find((c) => c.tag === 'GAIN')?.unitResolved).toBe(false);
  });

  it('部位缺档回落时用默认档判，并在提示里点名', () => {
    const result = evaluateRuleGate(completeInput({ bodyPart: '眼球' }));
    expect(result.tier).toBe('默认');
    expect(result.tierFallback).toBe(true);
    expect(result.reasonCodes).toContain('RULE_BASELINE_TIER_FALLBACK');
    expect(result.advisories.join()).toContain('眼球');
  });

  it('取不到数值的参数不参与区间判定（已由必填校验记缺项）', () => {
    const result = evaluateRuleGate(
      completeInput({ params: { ...completeInput().params, FRAME_RATE: param('FRAME_RATE', 'NA', null, 'fps') } }),
    );
    expect(result.paramChecks.map((c) => c.tag)).not.toContain('FRAME_RATE');
    expect(result.reasonCodes).toContain('RULE_TAG_NOT_NUMERIC');
  });
});

describe('基准对照数据源', () => {
  it('规则结果转成字段顺序稳定的基准记录', () => {
    const result = evaluateRuleGate(completeInput({ missingTags: ['SCALE'] }));
    const record = toBaselineRecord(result);
    expect(Object.keys(record)).toEqual([
      'record_key',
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
    ]);
    expect(record.record_key).toBe('ACC-0001');
    expect(record.tier).toBe('腹部');
    expect(record.missing_count).toBe(1);
    expect(record.missing_tags).toEqual(['SCALE']);
    expect(record.elapsed_minutes).toBe(60);
    expect(record.window_minutes).toBe(1440);
    expect(record.within_window).toBe(1);
    expect(record.has_blocking).toBe(1);
    expect(record.param_checks[0]).toMatchObject({ tag: 'FREQ', value: 3.5, min: 1, max: 7, in_range: 1 });
  });

  it('批量转换保持与输入一一对应（基准对照按 record_key 配对）', () => {
    const results = [
      evaluateRuleGate(completeInput({ recordKey: 'ACC-0001' })),
      evaluateRuleGate(completeInput({ recordKey: 'ACC-0002', urgency: null })),
    ];
    const records = toBaselineRecords(results);
    expect(records.map((r) => r.record_key)).toEqual(['ACC-0001', 'ACC-0002']);
    const second = records[1];
    expect(second?.has_blocking).toBe(1);
    expect(second?.reason_codes).toContain('RULE_MISSING_URGENCY');
  });

  it('基准记录不含患者可识别字段：只回显申请号与参数数值', () => {
    const serialized = JSON.stringify(toBaselineRecord(evaluateRuleGate(completeInput())));
    expect(serialized).not.toContain('POSITION');
    expect(serialized).not.toMatch(/右肝/);
  });
});
