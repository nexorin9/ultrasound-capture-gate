/**
 * 脏数据用例：缺 OBX、空取值、非数值、危急级别缺失，以及**重复同 tag OBX** 的取值策略。
 *
 * 一条纪律贯穿本文件：**规则层只陈述事实，不替技师决定**。
 * 缺什么、空什么、哪条重复冲突，都写成结构化缺项/诊断并转「待补」，
 * 不静默取一个值糊过去，也不因为一条脏参数就丢掉整条记录的其它检查。
 */

import { describe, expect, it } from 'vitest';

import { parseHl7Message, type Hl7Diagnostic, type ResultMessage } from '../../src/inbound/parsers/index.js';
import { collectMissingItems, evaluateRuleGate } from '../../src/gate/rules.js';
import { blank, completeInput, num, param, oru, text, withoutTag } from './fixtures.js';

function codesOf(diagnostics: readonly Hl7Diagnostic[]): string[] {
  return diagnostics.map((d) => d.code);
}

function parseResult(raw: string): { result: ResultMessage; diagnostics: readonly Hl7Diagnostic[] } {
  const parsed = parseHl7Message(raw);
  if (!parsed.ok) throw new Error(`样例报文应可解析，实际失败：${parsed.error.code}`);
  return { result: parsed.value as ResultMessage, diagnostics: parsed.diagnostics };
}

describe('缺项与空值', () => {
  it('OBX 整段缺失记 RULE_MISSING_TAG，缺项带院内叫法', () => {
    const result = evaluateRuleGate(withoutTag(completeInput(), 'GAIN'));
    expect(result.reasonCodes).toContain('RULE_MISSING_TAG');
    const missing = result.missing.find((m) => m.tag === 'GAIN');
    expect(missing?.code).toBe('RULE_MISSING_TAG');
    expect(missing?.label).toBe('增益');
    expect(missing?.message).toContain('增益');
    expect(result.hasBlocking).toBe(true);
  });

  it('OBX 在但 OBX-5 为空记 RULE_TAG_EMPTY_VALUE，不再叠加 RULE_MISSING_TAG', () => {
    const input = completeInput();
    const result = evaluateRuleGate({ ...input, params: { ...input.params, DEPTH: blank('DEPTH') } });
    const missing = result.missing.filter((m) => m.tag === 'DEPTH');
    expect(missing).toHaveLength(1);
    expect(missing[0]?.code).toBe('RULE_TAG_EMPTY_VALUE');
    expect(result.hasBlocking).toBe(true);
  });

  it('OBX-5 是纯空白也算空值', () => {
    const input = completeInput();
    const result = evaluateRuleGate({
      ...input,
      params: { ...input.params, SCALE: param('SCALE', '   ', null, null) },
    });
    expect(result.missing.map((m) => m.code)).toContain('RULE_TAG_EMPTY_VALUE');
  });

  it('解析层已声明的 missingTags 与规则层判断取并集，同一 tag 只记一次', () => {
    const input = withoutTag(completeInput(), 'FRAME_RATE');
    const { missing, codes } = collectMissingItems({ params: input.params, missingTags: ['FRAME_RATE', 'GAIN'] });
    expect(missing.filter((m) => m.tag === 'FRAME_RATE')).toHaveLength(1);
    // GAIN 解析层说缺、但参数表里其实有值：仍按缺项记，不因参数表存在就翻供
    expect(codes.filter((c) => c === 'RULE_MISSING_TAG')).toHaveLength(2);
    const evaluated = evaluateRuleGate({ ...input, missingTags: ['FRAME_RATE', 'GAIN'] });
    expect(evaluated.missing.filter((m) => m.tag === 'GAIN')).toHaveLength(1);
  });

  it('必填项全部缺失时缺项数为六，缺项集合本身去重', () => {
    const result = evaluateRuleGate({
      ...completeInput(),
      params: {},
      missingTags: ['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE', 'SCALE', 'POSITION'],
    });
    expect(result.missing).toHaveLength(6);
    expect(new Set(result.missing.map((m) => m.tag)).size).toBe(6);
    expect(result.hasBlocking).toBe(true);
  });
});

describe('非数值取值', () => {
  it('数值型 tag 上报文字记 RULE_TAG_NOT_NUMERIC，并点名上报原文', () => {
    const input = completeInput();
    const result = evaluateRuleGate({
      ...input,
      params: { ...input.params, FREQ: param('FREQ', '自动', null, 'MHz') },
    });
    const missing = result.missing.find((m) => m.tag === 'FREQ');
    expect(missing?.code).toBe('RULE_TAG_NOT_NUMERIC');
    expect(missing?.message).toContain('自动');
    expect(result.hasBlocking).toBe(true);
  });

  it('取不到数值的参数不产出区间结论（不拿 0 或 NaN 去比区间）', () => {
    const input = completeInput();
    const result = evaluateRuleGate({
      ...input,
      params: { ...input.params, DEPTH: param('DEPTH', '待调', null, 'cm') },
    });
    expect(result.paramChecks.map((c) => c.tag)).not.toContain('DEPTH');
    expect(result.paramChecks).toHaveLength(3);
  });

  it('文本型 tag 不因没有数值而判缺（SCALE / POSITION 走必填不走区间）', () => {
    const result = evaluateRuleGate(completeInput());
    expect(result.missing).toHaveLength(0);
    expect(result.paramChecks.map((c) => c.tag)).toEqual(['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE']);
  });
});

describe('危急级别与关键时间缺失', () => {
  for (const urgency of [null, '', '   ']) {
    it(`危急级别 ${JSON.stringify(urgency)} 记 RULE_MISSING_URGENCY`, () => {
      const result = evaluateRuleGate({ ...completeInput(), urgency });
      expect(result.reasonCodes).toContain('RULE_MISSING_URGENCY');
      expect(result.missing.some((m) => m.tag === null && m.label === '危急级别')).toBe(true);
      expect(result.hasBlocking).toBe(true);
    });
  }

  it('「急诊」「STAT」等写法不算缺失', () => {
    for (const urgency of ['ROUTINE', '急诊', 'STAT', '加急']) {
      expect(evaluateRuleGate({ ...completeInput(), urgency }).reasonCodes).not.toContain('RULE_MISSING_URGENCY');
    }
  });

  it('缺开单时间 / 缺采集时间分别记对应原因码，且都阻断', () => {
    const noOrder = evaluateRuleGate({ ...completeInput(), orderTime: null });
    expect(noOrder.reasonCodes).toContain('RULE_MISSING_ORDER_TIME');
    expect(noOrder.hasBlocking).toBe(true);

    const noCapture = evaluateRuleGate({ ...completeInput(), capturedAt: '  ' });
    expect(noCapture.reasonCodes).toContain('RULE_MISSING_CAPTURE_TIME');
    expect(noCapture.hasBlocking).toBe(true);
    expect(noCapture.timeWindow.elapsedMinutes).toBeNull();
  });
});

describe('重复同 tag OBX 的取值策略', () => {
  const DUP_CONFLICT = oru('MSG-DUP-001', [
    ['OBR', '1', '', 'ACC-DUP-001^^^RIS^ACC', 'US-ABD^肝脏+胆囊超声', 'R', '', '20260304100000'],
    ['OBX', '1', 'NM', 'FREQ', '', '3.5', 'MHz'],
    ['OBX', '2', 'NM', 'FREQ', '', '3.5', 'MHz'],
    ['OBX', '3', 'NM', 'DEPTH', '', '120', 'mm'],
    ['OBX', '4', 'NM', 'DEPTH', '', '120', 'mm'],
    ['OBX', '5', 'NM', 'GAIN', '', '55', 'dB'],
    ['OBX', '6', 'NM', 'FRAME_RATE', '', '25', 'fps'],
    ['OBX', '7', 'TX', 'SCALE', '', '5cm 刻度'],
    ['OBX', '8', 'TX', 'POSITION', '', '右上腹平卧位'],
  ]);

  it('取值一致的重复 OBX 记 HL7_DUPLICATE_OBX 且只保留首条', () => {
    const { result, diagnostics } = parseResult(DUP_CONFLICT);
    expect(codesOf(diagnostics)).toContain('HL7_DUPLICATE_OBX');
    expect(result.params.FREQ?.value).toBe('3.5');
    expect(result.params.FREQ?.setId).toBe(1);
    expect(result.params.FREQ?.occurrence).toBe(1);
    const dup = diagnostics.find((d) => d.code === 'HL7_DUPLICATE_OBX');
    expect(dup?.message).toContain('取值一致');
    expect(dup?.message).toContain('保留首条');
  });

  it('取值冲突的重复 OBX 保留**首条**，并在诊断里点名冲突要求技师确认', () => {
    const raw = oru('MSG-DUP-002', [
      ['OBR', '1', '', 'ACC-DUP-002^^^RIS^ACC', 'US-ABD^肝脏+胆囊超声', 'R', '', '20260304100000'],
      ['OBX', '1', 'NM', 'DEPTH', '', '220', 'mm'],
      ['OBX', '2', 'NM', 'DEPTH', '', '120', 'mm'],
    ]);
    const { result, diagnostics } = parseResult(raw);
    const dup = diagnostics.find((d) => d.code === 'HL7_DUPLICATE_OBX');
    expect(dup?.message).toContain('冲突');
    expect(dup?.message).toContain('待补');
    expect(result.params.DEPTH?.numeric).toBe(220);
    expect(result.params.DEPTH?.setId).toBe(1);
  });

  it('冲突重复的值按**首条**参与区间判定，不静默取末条把超界洗掉', () => {
    const raw = oru('MSG-DUP-003', [
      ['OBR', '1', '', 'ACC-DUP-003^^^RIS^ACC', 'US-ABD^肝脏+胆囊超声', 'R', '', '20260304100000'],
      ['OBX', '1', 'NM', 'DEPTH', '', '220', 'mm'],
      ['OBX', '2', 'NM', 'DEPTH', '', '120', 'mm'],
    ]);
    const { result } = parseResult(raw);
    const gate = evaluateRuleGate({
      ...completeInput(),
      params: { ...completeInput().params, DEPTH: result.params.DEPTH! },
      urgency: 'ROUTINE',
    });
    // 220mm = 22cm，超出腹部档含容差上限 21cm
    const check = gate.paramChecks.find((c) => c.tag === 'DEPTH');
    expect(check?.value).toBe(22);
    expect(check?.inRange).toBe(false);
    expect(gate.reasonCodes).toContain('RULE_PARAM_OUT_OF_RANGE');
  });

  it('重复 OBX 的诊断进入审计时带 OBX-3 段位，信息科能定位到具体项', () => {
    const raw = oru('MSG-DUP-004', [
      ['OBR', '1', '', 'ACC-DUP-004^^^RIS^ACC'],
      ['OBX', '1', 'NM', 'GAIN', '', '55', 'dB'],
      ['OBX', '2', 'NM', 'GAIN', '', '60', 'dB'],
    ]);
    const { diagnostics } = parseResult(raw);
    const dup = diagnostics.find((d) => d.code === 'HL7_DUPLICATE_OBX');
    expect(dup?.segment).toBe('OBX');
    expect(dup?.field).toBe('OBX-3(GAIN)');
  });
});

describe('其它脏 OBX 不影响同一条记录的正常判定', () => {
  it('未知 OBX 与缺单位 OBX 各记一条诊断，数值仍可判读', () => {
    const raw = oru('MSG-DIRTY-001', [
      ['OBR', '1', '', 'ACC-DIRTY-001^^^RIS^ACC', 'US-ABD^肝脏+胆囊超声', 'R', '', '20260304100000'],
      ['OBX', '1', 'NM', 'FREQ', '', '3.5'],
      ['OBX', '2', 'NM', 'DEPTH', '', '12', 'cm'],
      ['OBX', '3', 'NM', 'GAIN', '', '55', 'dB'],
      ['OBX', '4', 'NM', 'FRAME_RATE', '', '25', 'fps'],
      ['OBX', '5', 'TX', 'SCALE', '', '5cm 刻度'],
      ['OBX', '6', 'TX', 'POSITION', '', '右上腹平卧位'],
      ['OBX', '7', 'NM', 'TIS', '', '0.8'],
    ]);
    const { result, diagnostics } = parseResult(raw);
    const codes = codesOf(diagnostics);
    expect(codes).toContain('HL7_MISSING_UNIT');
    expect(codes).toContain('HL7_UNKNOWN_OBX');
    expect(result.params.FREQ?.numeric).toBe(3.5);

    const gate = evaluateRuleGate({
      ...completeInput(),
      params: { ...completeInput().params, FREQ: result.params.FREQ! },
    });
    // 缺单位不阻断，但要在提示里点名，要求人工复核量纲
    expect(gate.advisories.some((a) => a.includes('单位'))).toBe(true);
    expect(gate.hasBlocking).toBe(false);
  });

  it('空 OBX：解析层已记 HL7_EMPTY_VALUE 并把取值留成 null，规则层按「空值」而非「缺段」判一次', () => {
    const raw = oru('MSG-DIRTY-002', [
      ['OBR', '1', '', 'ACC-DIRTY-002^^^RIS^ACC', 'US-ABD^肝脏+胆囊超声', 'R', '', '20260304100000'],
      ['OBX', '1', 'NM', 'FREQ', '', '3.5', 'MHz'],
      ['OBX', '2', 'NM', 'DEPTH', '', '12', 'cm'],
      ['OBX', '3', 'NM', 'GAIN', '', '55', 'dB'],
      ['OBX', '4', 'NM', 'FRAME_RATE', '', '25', 'fps'],
      ['OBX', '5', 'TX', 'SCALE', '', ''],
      ['OBX', '6', 'TX', 'POSITION', '', '右上腹平卧位'],
    ]);
    const { result, diagnostics } = parseResult(raw);
    const empty = diagnostics.find((d) => d.code === 'HL7_EMPTY_VALUE');
    expect(empty?.field).toBe('OBX-5');
    expect(empty?.message).toContain('计为缺项');
    // OBX 段在、取值空：参数条目保留（技师能看到「这项传了但没填」），值与数值均为空
    expect(result.params.SCALE).toMatchObject({ tag: 'SCALE', value: null, numeric: null });
    // 整段没来的才是 missingTags；本例只缺非必填的序列号
    expect(result.missingTags).toEqual(['SERIES_NO']);

    const gate = evaluateRuleGate({
      ...completeInput(),
      params: result.params,
      missingTags: result.missingTags,
    });
    const scaleMissing = gate.missing.filter((m) => m.tag === 'SCALE');
    expect(scaleMissing).toHaveLength(1);
    expect(scaleMissing[0]?.code).toBe('RULE_TAG_EMPTY_VALUE');
    // 非必填的缺项（如序列号）不混进「待补」清单
    expect(gate.missing.some((m) => m.tag === 'SERIES_NO')).toBe(false);
    expect(gate.hasBlocking).toBe(true);
  });

  it('数值正常但文本项缺失时，只报缺文本项，数值参数核验照常产出', () => {
    const input = withoutTag(completeInput(), 'POSITION');
    const result = evaluateRuleGate(input);
    expect(result.missing.map((m) => m.tag)).toEqual(['POSITION']);
    expect(result.paramChecks).toHaveLength(4);
    expect(text('POSITION', '右上腹平卧位').value).toBe('右上腹平卧位');
    expect(num('GAIN', 55, 'dB').numeric).toBe(55);
  });
});