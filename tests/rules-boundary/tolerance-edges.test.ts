/**
 * 边界值：正好等于「区间 ± 容差」的上下限，以及刚越界一步的值。
 *
 * 现场口径：各工作站取整口径不同（深度 11.8 显示 12、频率 3.45 显示 3.5），
 * 所以边界值**算界内**，只有真正越过容差才提示。Task 6 的用例覆盖了单侧，
 * 这里逐档逐参数把**两侧**都钉死，并守住「超界不阻断」——参数超界要交判定
 * 引擎与模型结合申请上下文看，规则层自己不放行也不拦停。
 */

import { describe, expect, it } from 'vitest';

import { defaultCalibrationTable, effectiveRange, NUMERIC_TAGS } from '../../src/gate/calibration.js';
import { evaluateRuleGate } from '../../src/gate/rules.js';
import { checkOf, completeInput, num } from './fixtures.js';

/** 腹部档有效区间：FREQ 1–7 / DEPTH 3–21 / GAIN 25–85 / FRAME_RATE 13–42。 */
const TABLE = defaultCalibrationTable();

function withParam(tag: (typeof NUMERIC_TAGS)[number], value: number) {
  const input = completeInput();
  const base = { FREQ: 'MHz', DEPTH: 'cm', GAIN: 'dB', FRAME_RATE: 'fps' }[tag];
  return evaluateRuleGate({
    ...input,
    params: { ...input.params, [tag]: num(tag, value, base) },
  });
}

describe('容差边界值（腹部常规档）', () => {
  it('四个数值参数的有效区间 = 常规区间 ± 容差，且记清用了哪套容差', () => {
    expect(effectiveRange(TABLE, '腹部', 'FREQ')).toMatchObject({ min: 1, max: 7, unit: 'MHz' });
    expect(effectiveRange(TABLE, '腹部', 'DEPTH').min).toBe(3);
    expect(effectiveRange(TABLE, '腹部', 'DEPTH').max).toBe(21);
    expect(effectiveRange(TABLE, '腹部', 'GAIN').min).toBe(25);
    expect(effectiveRange(TABLE, '腹部', 'GAIN').max).toBe(85);
    expect(effectiveRange(TABLE, '腹部', 'FRAME_RATE').min).toBe(13);
    expect(effectiveRange(TABLE, '腹部', 'FRAME_RATE').max).toBe(42);
  });

  for (const tag of NUMERIC_TAGS) {
    const range = effectiveRange(TABLE, '腹部', tag);

    it(`${tag} 恰好等于容差下限 ${range.min} 判界内`, () => {
      const result = withParam(tag, range.min);
      const check = checkOf(result, tag);
      expect(check?.inRange).toBe(true);
      expect(result.reasonCodes).not.toContain('RULE_PARAM_OUT_OF_RANGE');
    });

    it(`${tag} 恰好等于容差上限 ${range.max} 判界内`, () => {
      const result = withParam(tag, range.max);
      expect(checkOf(result, tag)?.inRange).toBe(true);
      expect(result.reasonCodes).not.toContain('RULE_PARAM_OUT_OF_RANGE');
    });

    it(`${tag} 刚越过下限（${range.min} - 0.001）判超界`, () => {
      const result = withParam(tag, Number((range.min - 0.001).toFixed(3)));
      expect(checkOf(result, tag)?.inRange).toBe(false);
      expect(result.reasonCodes).toContain('RULE_PARAM_OUT_OF_RANGE');
    });

    it(`${tag} 刚越过上限（${range.max} + 0.001）判超界`, () => {
      const result = withParam(tag, Number((range.max + 0.001).toFixed(3)));
      expect(checkOf(result, tag)?.inRange).toBe(false);
      expect(result.reasonCodes).toContain('RULE_PARAM_OUT_OF_RANGE');
    });
  }

  it('核验结果同时带上常规区间与含容差区间，便于人工回看差在哪一档', () => {
    const check = checkOf(withParam('DEPTH', 21), 'DEPTH');
    expect(check).toMatchObject({ tag: 'DEPTH', value: 21, baseMin: 4, baseMax: 20, min: 3, max: 21, tolerance: 1, inRange: true });
  });

  it('常规区间内取值（深度 12cm）不因容差而误判', () => {
    const check = checkOf(withParam('DEPTH', 12), 'DEPTH');
    expect(check?.inRange).toBe(true);
    expect(check?.value).toBe(12);
  });

  it('四个参数全部越界时规则层也不阻断——只记原因码，判定交给判定引擎', () => {
    const result = evaluateRuleGate({
      ...completeInput(),
      params: {
        ...completeInput().params,
        FREQ: num('FREQ', 18, 'MHz'),
        DEPTH: num('DEPTH', 40, 'cm'),
        GAIN: num('GAIN', 5, 'dB'),
        FRAME_RATE: num('FRAME_RATE', 120, 'fps'),
      },
    });
    expect(result.missing).toHaveLength(0);
    expect(result.reasonCodes.filter((c) => c === 'RULE_PARAM_OUT_OF_RANGE')).toHaveLength(1); // 同一原因码只记一次
    expect(result.reasonCodes).toContain('RULE_PARAM_OUT_OF_RANGE');
    expect(result.paramChecks.filter((c) => !c.inRange)).toHaveLength(4);
    expect(result.hasBlocking).toBe(false);
  });
});