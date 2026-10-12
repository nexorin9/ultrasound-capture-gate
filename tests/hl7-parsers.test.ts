/**
 * 入站解析器验收：正常报文、缺 PV1-3、缺 OBR-3、非法消息类型、缺 OBX 的降级报错。
 *
 * 样例报文为**脱敏构造**（占位申请号/检查号/就诊号），不代表任何真实医院的接口报文，
 * 也不作为对接 RIS/工作站的数据格式承诺。
 */

import { describe, expect, it } from 'vitest';
import { parseHl7Message, type Hl7Diagnostic, type OrderMessage, type ResultMessage, type SchedulingMessage } from '../src/inbound/parsers/index';
import { ACQUISITION_TAGS } from '../src/inbound/parsers/index';

const FS = '|';

function join(...segments: string[][]): string {
  return segments.map((fields) => fields.join(FS)).join('\r');
}

/** MSH-1/2 由分隔符位置隐含，故 MSH 段第一个元素是 `MSH`，第二个是编码字符 `^~\&`。 */
function msh(messageType: string, controlId: string): string[] {
  return ['MSH', '^~\\&', 'RIS', '超声科', 'RIS', 'HOSP-A', '20260101120000', '', messageType, controlId, 'P', '2.5'];
}

const ORDER_OK = join(
  msh('ORM^O01', 'MSG000001'),
  ['PID', '1', '', 'PATIENT-EXAMPLE-001^^^HOSP-A^MR'],
  ['PV1', 'I', '', 'VISIT-EXAMPLE-001^^^HOSP-A^VN', '', '', '超声科^3'],
  ['ORC', 'NW', 'ORDER-EXAMPLE-001'],
  ['OBR', '1', '', 'ACC-EXAMPLE-001^^^RIS^ACC', 'US-ABD^肝脏+胆囊超声', 'R'],
  ['OBX', '1', 'TX', 'BODYPART', '', '肝脏、胆囊、胰腺', '', '2', '20260101120000', 'SONO-1'],
);

const SCHEDULE_OK = join(
  msh('OMG^O01', 'MSG000002'),
  ['SCH', 'APPT-EXAMPLE-001^超声腹部（加急）^RIS'],
);

const RESULT_OK = join(
  msh('ORU^R01', 'MSG000003'),
  ['OBR', '1', '', 'ACC-EXAMPLE-001^^^RIS^ACC', 'US-ABD^肝脏+胆囊超声', 'R', '', '20260101121500'],
  ['OBX', '1', 'NM', 'FREQ', '', '5.5', 'MHz', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '2', 'NM', 'DEPTH', '', '120', 'mm', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '3', 'NM', 'GAIN', '', '62', 'dB', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '4', 'NM', 'FRAME_RATE', '', '30', 'fps', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '5', 'TX', 'SCALE', '', '5cm 刻度/深度标尺', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '6', 'TX', 'POSITION', '', '右侧卧位，剑突下', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '7', 'NM', 'SERIES_NO', '', '3', '', '', '2', '20260101121500', 'SONO-1'],
);

function codesOf(diagnostics: readonly Hl7Diagnostic[]): string[] {
  return diagnostics.map((d) => d.code);
}

describe('ORM^O01 正常报文', () => {
  it('解析出就诊号、医嘱控制号、申请号与部位', () => {
    const parsed = parseHl7Message(ORDER_OK);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const order = parsed.value as OrderMessage;
    expect(order.kind).toBe('ORM^O01');
    expect(order.controlId).toBe('MSG000001');
    expect(order.visitNumber).toBe('VISIT-EXAMPLE-001');
    expect(order.patientIdentifier).toBe('PATIENT-EXAMPLE-001');
    expect(order.orderControlId).toBe('ORDER-EXAMPLE-001');
    expect(order.accessionNumber).toBe('ACC-EXAMPLE-001');
    expect(order.service.code).toBe('US-ABD');
    expect(order.priority).toBe('R');
    expect(order.bodyPart?.text).toBe('肝脏、胆囊、胰腺');
    expect(codesOf(parsed.diagnostics)).not.toContain('HL7_MISSING_OBX');
  });
});

describe('ORM^O01 缺 PV1-3', () => {
  it('返回 HL7_MISSING_FIELD 并指明 PV1-3，不抛异常', () => {
    const raw = join(
      msh('ORM^O01', 'MSG000004'),
      ['PV1', 'I', '', '', '', '', '超声科^3'],
      ['ORC', 'NW', 'ORDER-EXAMPLE-002'],
      ['OBR', '1', '', 'ACC-EXAMPLE-002', 'US-ABD^超声', 'R'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe('HL7_MISSING_FIELD');
    expect(parsed.error.segment).toBe('PV1');
    expect(parsed.error.field).toBe('PV1-3');
    expect(parsed.error.message).toContain('PV1-3');
  });

  it('整段缺失时报「缺 PV1 就诊段」', () => {
    const raw = join(
      msh('ORM^O01', 'MSG000005'),
      ['ORC', 'NW', 'ORDER-EXAMPLE-003'],
      ['OBR', '1', '', 'ACC-EXAMPLE-003', 'US-ABD^超声', 'R'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.field).toBe('PV1-3');
    expect(parsed.error.message).toContain('缺 PV1');
  });
});

describe('缺 OBR-3 申请号', () => {
  it('ORM^O01 拒收并写明 OBR-3', () => {
    const raw = join(
      msh('ORM^O01', 'MSG000006'),
      ['PV1', 'I', '', 'VISIT-EXAMPLE-002'],
      ['ORC', 'NW', 'ORDER-EXAMPLE-004'],
      ['OBR', '1', '', '', 'US-ABD^超声', 'R'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe('HL7_MISSING_FIELD');
    expect(parsed.error.segment).toBe('OBR');
    expect(parsed.error.field).toBe('OBR-3');
  });

  it('ORU^R01 缺 OBR-3 时同样拒收并写明 OBR-3', () => {
    const raw = join(msh('ORU^R01', 'MSG000007'), ['OBR', '1', '', '', 'US-ABD^超声']);
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe('HL7_MISSING_FIELD');
    expect(parsed.error.field).toBe('OBR-3');
  });
});

describe('非法消息类型', () => {
  it('ADT^A01 返回 HL7_UNSUPPORTED_MESSAGE_TYPE 并列出支持类型', () => {
    const parsed = parseHl7Message(join(msh('ADT^A01', 'MSG000008'), ['PV1', 'I', '', 'VISIT-EXAMPLE-003']));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe('HL7_UNSUPPORTED_MESSAGE_TYPE');
    expect(parsed.error.field).toBe('MSH-9');
    expect(parsed.error.message).toContain('ORM^O01');
  });

  it('缺 MSH-9 返回 HL7_MISSING_FIELD', () => {
    const raw = join(['MSH', '^~\\&', 'RIS', '超声科', 'RIS', 'HOSP-A', '20260101120000', '', '', 'MSG000009', 'P', '2.5']);
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe('HL7_MISSING_FIELD');
    expect(parsed.error.field).toBe('MSH-9');
  });

  it('缺 MSH-10 返回 HL7_MISSING_FIELD', () => {
    const raw = join(
      ['MSH', '^~\\&', 'RIS', '超声科', 'RIS', 'HOSP-A', '20260101120000', '', 'ORM^O01', '', 'P', '2.5'],
      ['PV1', 'I', '', 'VISIT-EXAMPLE-004'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.field).toBe('MSH-10');
  });

  it('不是 MSH 开头的报文返回 HL7_MISSING_MSH', () => {
    const parsed = parseHl7Message(['PID', '1', '', 'PATIENT-EXAMPLE-002'].join(FS));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe('HL7_MISSING_MSH');
  });

  it('空报文返回 HL7_EMPTY_MESSAGE', () => {
    const parsed = parseHl7Message('   ');
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe('HL7_EMPTY_MESSAGE');
  });
});

describe('OMG^O01', () => {
  it('解析出预约号', () => {
    const parsed = parseHl7Message(SCHEDULE_OK);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const schedule = parsed.value as SchedulingMessage;
    expect(schedule.kind).toBe('OMG^O01');
    expect(schedule.appointmentId).toBe('APPT-EXAMPLE-001');
    expect(schedule.appointmentText).toBe('超声腹部（加急）');
  });

  it('缺 SCH 段时报 HL7_MISSING_FIELD 并指明 SCH-1', () => {
    const parsed = parseHl7Message(join(msh('OMG^O01', 'MSG000010')));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.field).toBe('SCH-1');
  });
});

describe('ORU^R01 采集参数 OBX', () => {
  it('完整报文解析出七项参数且 missingTags 为空', () => {
    const parsed = parseHl7Message(RESULT_OK);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    expect(result.accessionNumber).toBe('ACC-EXAMPLE-001');
    expect(result.service?.code).toBe('US-ABD');
    expect(result.observationDateTime).toBe('20260101121500');
    expect(Object.keys(result.params).sort()).toEqual([...ACQUISITION_TAGS].sort());
    expect(result.missingTags).toEqual([]);
    expect(result.unknownObx).toEqual([]);
    expect(result.params.FREQ?.numeric).toBe(5.5);
    expect(result.params.FREQ?.unit).toBe('MHz');
    expect(result.params.POSITION?.value).toBe('右侧卧位，剑突下');
    expect(result.params.SERIES_NO?.numeric).toBe(3);
    expect(codesOf(parsed.diagnostics)).not.toContain('HL7_MISSING_OBX');
  });

  it('缺 OBX 时解析成功、列入 missingTags 并逐项记 HL7_MISSING_OBX', () => {
    const raw = join(msh('ORU^R01', 'MSG000011'), ['OBR', '1', '', 'ACC-EXAMPLE-004', 'US-ABD^超声', '', '20260101121500']);
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    expect(result.missingTags).toEqual([...ACQUISITION_TAGS]);
    const missingDiagnostics = parsed.diagnostics.filter((d) => d.code === 'HL7_MISSING_OBX');
    expect(missingDiagnostics).toHaveLength(ACQUISITION_TAGS.length);
    expect(missingDiagnostics.map((d) => d.message).join('/')).toContain('标尺');
  });

  it('缺 OBX-5 值时记 HL7_EMPTY_VALUE 并计入缺项', () => {
    const raw = join(
      msh('ORU^R01', 'MSG000012'),
      ['OBR', '1', '', 'ACC-EXAMPLE-005'],
      ['OBX', '1', 'NM', 'DEPTH', '', '', 'mm'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    expect(codesOf(parsed.diagnostics)).toContain('HL7_EMPTY_VALUE');
    expect(result.params.DEPTH?.value).toBeNull();
  });

  it('数值型缺单位时记 HL7_MISSING_UNIT', () => {
    const raw = join(
      msh('ORU^R01', 'MSG000013'),
      ['OBR', '1', '', 'ACC-EXAMPLE-006'],
      ['OBX', '1', 'NM', 'GAIN', '', '62'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    expect(codesOf(parsed.diagnostics)).toContain('HL7_MISSING_UNIT');
    expect(result.params.GAIN?.numeric).toBe(62);
  });

  it('非数值内容记 HL7_INVALID_NUMBER 且不冒充数值', () => {
    const raw = join(
      msh('ORU^R01', 'MSG000014'),
      ['OBR', '1', '', 'ACC-EXAMPLE-007'],
      ['OBX', '1', 'NM', 'FREQ', '', '自动', 'MHz'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    expect(codesOf(parsed.diagnostics)).toContain('HL7_INVALID_NUMBER');
    expect(result.params.FREQ?.numeric).toBeNull();
  });

  it('重复 OBX 取值一致时保留首条并记 HL7_DUPLICATE_OBX', () => {
    const raw = join(
      msh('ORU^R01', 'MSG000015'),
      ['OBR', '1', '', 'ACC-EXAMPLE-008'],
      ['OBX', '1', 'NM', 'DEPTH', '', '120', 'mm'],
      ['OBX', '2', 'NM', 'DEPTH', '', '120', 'mm'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    expect(codesOf(parsed.diagnostics)).toContain('HL7_DUPLICATE_OBX');
    expect(result.params.DEPTH?.occurrence).toBe(1);
    expect(result.params.DEPTH?.setId).toBe(1);
  });

  it('重复 OBX 取值冲突时保留首条并在诊断里点名冲突', () => {
    const raw = join(
      msh('ORU^R01', 'MSG000016'),
      ['OBR', '1', '', 'ACC-EXAMPLE-009'],
      ['OBX', '1', 'NM', 'DEPTH', '', '120', 'mm'],
      ['OBX', '2', 'NM', 'DEPTH', '', '180', 'mm'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    const dup = parsed.diagnostics.find((d) => d.code === 'HL7_DUPLICATE_OBX');
    expect(dup?.message).toContain('冲突');
    expect(result.params.DEPTH?.numeric).toBe(120);
  });

  it('未知 OBX 落入 unknownObx 并记 HL7_UNKNOWN_OBX', () => {
    const raw = join(
      msh('ORU^R01', 'MSG000017'),
      ['OBR', '1', '', 'ACC-EXAMPLE-010'],
      ['OBX', '1', 'NM', 'FREQ', '', '5', 'MHz'],
      ['OBX', '2', 'ST', 'SONO_PRIVATE', '', 'DEVICE-SETUP-42'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    expect(codesOf(parsed.diagnostics)).toContain('HL7_UNKNOWN_OBX');
    expect(result.unknownObx).toEqual([{ identifier: 'SONO_PRIVATE', value: 'DEVICE-SETUP-42' }]);
    expect(result.missingTags).toContain('DEPTH');
  });

  it('gb18030 工作站用中文标识也能认出来', () => {
    const raw = join(
      msh('ORU^R01', 'MSG000018'),
      ['OBR', '1', '', 'ACC-EXAMPLE-011'],
      ['OBX', '1', 'NM', '频率', '', '4.2', 'MHz'],
      ['OBX', '2', 'TX', '体位注释', '', '仰卧位'],
    );
    const parsed = parseHl7Message(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = parsed.value as ResultMessage;
    expect(result.params.FREQ?.numeric).toBe(4.2);
    expect(result.params.POSITION?.value).toBe('仰卧位');
  });
});