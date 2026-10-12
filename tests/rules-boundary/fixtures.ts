/**
 * 规则层边界/脏数据用例的共用夹具。
 *
 * Task 22 的用例全部是**非 happy-path**：容差上下限两侧、空值/非数值/缺单位、
 * 重复 OBX、时窗越界与不可解析时间。本文件只提供构造器，不写断言，
 * 断言留在各 `*.test.ts` 里，便于按「边界 / 脏数据 / 单位 / 时窗」四类对照。
 *
 * 样例值为**脱敏构造**（占位申请号、示意部位），不代表任何真实医院的设备参数。
 */

import type { AcquisitionParam, AcquisitionTag } from '../../src/inbound/parsers/types.js';
import type { ParamCheck, RuleGateInput } from '../../src/gate/rules.js';

export function param(
  tag: AcquisitionTag,
  value: string | null,
  numeric: number | null,
  unit: string | null,
  extra: Partial<Pick<AcquisitionParam, 'setId' | 'occurrence'>> = {},
): AcquisitionParam {
  return {
    tag,
    identifier: tag,
    value,
    numeric,
    unit,
    setId: extra.setId ?? 1,
    occurrence: extra.occurrence ?? 1,
  };
}

/** 数值型采集参数。 */
export function num(tag: AcquisitionTag, value: number, unit: string | null): AcquisitionParam {
  return param(tag, String(value), value, unit);
}

/** 文本型采集参数（SCALE / POSITION）。 */
export function text(tag: AcquisitionTag, value: string): AcquisitionParam {
  return param(tag, value, null, null);
}

/** OBX 在但取值为空（设备按键后没填上 / 工作站导出丢了 OBX-5）。 */
export function blank(tag: AcquisitionTag): AcquisitionParam {
  return param(tag, null, null, null);
}

/**
 * 一条「各项齐全、完全合格」的腹部常规采集，用作各边界用例的对照基线。
 * 腹部档有效区间（区间±容差）：FREQ 1–7 MHz / DEPTH 3–21 cm / GAIN 25–85 dB / FRAME_RATE 13–42 fps。
 */
export function completeInput(overrides: Partial<RuleGateInput> = {}): RuleGateInput {
  return {
    recordKey: 'ACC-BOUNDARY-001',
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
      SCALE: text('SCALE', '5cm 刻度'),
      POSITION: text('POSITION', '右上腹平卧位'),
    },
    ...overrides,
  };
}

/** 从参数表里去掉某个 tag（模拟 OBX 整段缺失）。 */
export function withoutTag(input: RuleGateInput, tag: AcquisitionTag): RuleGateInput {
  const params: Record<string, AcquisitionParam> = { ...input.params };
  delete params[tag];
  return { ...input, params };
}

/** 取出某个数值参数的核验结果；缺则返回 undefined（断言里用 ?. 明确表达）。 */
export function checkOf(result: { paramChecks: readonly ParamCheck[] }, tag: string): ParamCheck | undefined {
  return result.paramChecks.find((c) => c.tag === tag);
}

/** 组装一条脱敏 ORU 报文（只为重复 OBX / 脏 OBX 的解析—规则贯通用例）。 */
export function oru(controlId: string, segments: readonly (readonly string[])[]): string {
  const header = [
    'MSH',
    '^~\\&',
    'RIS',
    '超声科',
    'RIS',
    'HOSP-A',
    '20260304100000',
    '',
    'ORU^R01',
    controlId,
    'P',
    '2.5',
  ];
  return [header, ...segments].map((fields) => fields.join('|')).join('\r');
}