/**
 * 单位换算与单位缺失的处理路径。
 *
 * 现场现实：同一台机器，腹部探头报 `cm`、浅表工作站报 `mm`；
 * 有的老工作站频率写 `kHz`，更老的直接写 `Hz`；偶尔单位栏干脆空着。
 * 规则层对这些的处理有一条统一纪律：
 *
 * - **认识就折算**（mm→cm、kHz/Hz→MHz），折算后的值才拿去比区间；
 * - **不认识就不折算、也不据此判超界**，只记一条中文提示交给技师确认量纲；
 * - **缺单位同理**：值照常参与核验，但不因为「看不懂单位」就悄悄放行或拦停。
 *
 * 本文件同时守住 Task 22 期间修掉的两处真实缺陷：
 * `Hz` 的换算系数曾写成 1（5500000 Hz 折算后仍是 5500000，被误判天量频率），
 * 带时区偏移的 ISO 时间曾解析不出来（`2026-03-04T09:20:00+08:00`，见 time-window.test.ts）。
 */

import { describe, expect, it } from 'vitest';

import { defaultCalibrationTable, effectiveRange, normalizeToBaselineUnit } from '../../src/gate/calibration.js';
import { evaluateRuleGate } from '../../src/gate/rules.js';
import { checkOf, completeInput, num } from './fixtures.js';

const TABLE = defaultCalibrationTable();

/** 腹部档 DEPTH 有效区间 3–21 cm；FREQ 1–7 MHz。 */
function withParam(tag: 'FREQ' | 'DEPTH' | 'GAIN' | 'FRAME_RATE', value: number, unit: string | null) {
  const input = completeInput();
  return evaluateRuleGate({ ...input, params: { ...input.params, [tag]: num(tag, value, unit) } });
}

describe('单位折算（normalizeToBaselineUnit）', () => {
  it('单位与基线单位相同不折算，标记为已识别', () => {
    expect(normalizeToBaselineUnit(12, 'cm', 'cm')).toEqual({ value: 12, converted: false, unitKnown: true });
  });

  it('mm 折算到 cm：180mm → 18cm', () => {
    expect(normalizeToBaselineUnit(180, 'mm', 'cm')).toEqual({ value: 18, converted: true, unitKnown: true });
  });

  it('kHz 折算到 MHz：5500kHz → 5.5MHz', () => {
    expect(normalizeToBaselineUnit(5500, 'kHz', 'MHz')).toEqual({ value: 5.5, converted: true, unitKnown: true });
  });

  it('Hz 折算到 MHz：5500000Hz → 5.5MHz（Task 22 修掉：系数曾是 1）', () => {
    expect(normalizeToBaselineUnit(5_500_000, 'Hz', 'MHz')).toEqual({
      value: 5.5,
      converted: true,
      unitKnown: true,
    });
  });

  it('单位为空或纯空白时既不折算也不认得，值原样返回', () => {
    expect(normalizeToBaselineUnit(12, null, 'cm')).toEqual({ value: 12, converted: false, unitKnown: false });
    expect(normalizeToBaselineUnit(12, '  ', 'cm')).toEqual({ value: 12, converted: false, unitKnown: false });
  });

  it('大小写不同写法（如 `mhz`）不认得，不做猜测性折算', () => {
    expect(normalizeToBaselineUnit(3.5, 'mhz', 'MHz')).toEqual({
      value: 3.5,
      converted: false,
      unitKnown: false,
    });
  });
});

describe('折算后的值参与区间判定', () => {
  it('180mm 折成 18cm 落在腹部深度有效区间内，不再误报超界', () => {
    const result = withParam('DEPTH', 180, 'mm');
    const check = checkOf(result, 'DEPTH');
    expect(check?.value).toBe(18);
    expect(check?.raw).toBe(180);
    expect(check?.unit).toBe('mm');
    expect(check?.unitResolved).toBe(true);
    expect(check?.inRange).toBe(true);
    expect(result.reasonCodes).not.toContain('RULE_PARAM_OUT_OF_RANGE');
    expect(result.hasBlocking).toBe(false);
  });

  it('5500kHz 折成 5.5MHz 落在腹部频率有效区间内', () => {
    const check = checkOf(withParam('FREQ', 5500, 'kHz'), 'FREQ');
    expect(check?.value).toBe(5.5);
    expect(check?.inRange).toBe(true);
  });

  it('5500000Hz 折成 5.5MHz 落在区间内（未折算前会被误判成 550 万 MHz）', () => {
    const result = withParam('FREQ', 5_500_000, 'Hz');
    const check = checkOf(result, 'FREQ');
    expect(check?.value).toBe(5.5);
    expect(check?.inRange).toBe(true);
    expect(result.reasonCodes).not.toContain('RULE_PARAM_OUT_OF_RANGE');
  });

  it('折算后确实超界才记 RULE_PARAM_OUT_OF_RANGE：250mm → 25cm 超出上限 21cm', () => {
    const result = withParam('DEPTH', 250, 'mm');
    const check = checkOf(result, 'DEPTH');
    expect(check?.value).toBe(25);
    expect(check?.inRange).toBe(false);
    expect(result.reasonCodes).toContain('RULE_PARAM_OUT_OF_RANGE');
    // 超界不阻断：是否准入交判定引擎与人工确认
    expect(result.hasBlocking).toBe(false);
  });

  it('折算后的值与常规区间一并给出，提示里能看到折算前后两个数', () => {
    const check = checkOf(withParam('DEPTH', 180, 'mm'), 'DEPTH');
    expect(check).toMatchObject({ raw: 180, value: 18, baseMin: 4, baseMax: 20, min: 3, max: 21 });
    expect(effectiveRange(TABLE, '腹部', 'DEPTH').unit).toBe('cm');
  });

  it('同单位取值（12cm）不折算也不产生单位提示', () => {
    const result = withParam('DEPTH', 12, 'cm');
    expect(checkOf(result, 'DEPTH')?.unitResolved).toBe(true);
    expect(result.advisories.filter((a) => a.includes('单位'))).toHaveLength(0);
  });
});

describe('单位不认识 / 缺单位：不折算、不据此判超界，但要人知道', () => {
  it('单位写法不认识：值照常核验，记一条点名单位的中文提示', () => {
    const result = withParam('FREQ', 3.5, 'MHZ');
    const check = checkOf(result, 'FREQ');
    expect(check?.unitResolved).toBe(false);
    expect(check?.value).toBe(3.5);
    expect(check?.inRange).toBe(true);
    const advisory = result.advisories.find((a) => a.includes('不认识'));
    expect(advisory).toContain('MHZ');
    expect(advisory).toContain('人工复核');
    expect(result.hasBlocking).toBe(false);
  });

  it('单位为空：提示里以「（空）」占位，不出现 undefined/null 字样', () => {
    const result = withParam('GAIN', 55, null);
    const check = checkOf(result, 'GAIN');
    expect(check?.unit).toBeNull();
    expect(check?.unitResolved).toBe(false);
    expect(check?.inRange).toBe(true);
    const advisory = result.advisories.find((a) => a.includes('（空）'));
    expect(advisory).toBeDefined();
    expect(advisory).not.toMatch(/null|undefined/);
  });

  it('单位不认识时不因「看不懂单位」而判超界：值仍在常规区间内即界内', () => {
    const result = withParam('DEPTH', 12, '厘米');
    expect(checkOf(result, 'DEPTH')?.inRange).toBe(true);
    expect(result.reasonCodes).not.toContain('RULE_PARAM_OUT_OF_RANGE');
  });

  it('单位不认识但数值确实离谱时，仍按数值记超界（提示与超界并存，均不阻断）', () => {
    const result = withParam('DEPTH', 400, null);
    expect(checkOf(result, 'DEPTH')?.inRange).toBe(false);
    expect(result.reasonCodes).toContain('RULE_PARAM_OUT_OF_RANGE');
    expect(result.advisories.some((a) => a.includes('（空）'))).toBe(true);
    expect(result.hasBlocking).toBe(false);
  });

  it('四个参数单位全不认得时，逐条点名，不合并成一条笼统提示', () => {
    const input = completeInput();
    const result = evaluateRuleGate({
      ...input,
      params: {
        ...input.params,
        FREQ: num('FREQ', 3.5, 'MHZ'),
        DEPTH: num('DEPTH', 12, '厘米'),
        GAIN: num('GAIN', 55, null),
        FRAME_RATE: num('FRAME_RATE', 25, ''),
      },
    });
    const unitNotices = result.advisories.filter((a) => a.includes('不认识'));
    expect(unitNotices).toHaveLength(4);
    expect(result.paramChecks).toHaveLength(4);
    expect(result.hasBlocking).toBe(false);
  });

  it('文本型参数（SCALE / POSITION）不参与单位折算，也不因缺单位报提示', () => {
    const result = evaluateRuleGate(completeInput());
    expect(result.paramChecks.map((c) => c.tag)).not.toContain('SCALE');
    expect(result.advisories.filter((a) => a.includes('单位'))).toHaveLength(0);
  });
});