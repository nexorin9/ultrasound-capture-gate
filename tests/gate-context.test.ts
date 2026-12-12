/**
 * 模型输入上下文组装器测试（Task 27）。
 *
 * 四组必测点：**正常上下文字段完整**、**脱敏生效**、
 * **超长截断不丢体位注释**、**缺项随上下文带给模型**。
 * 脱敏用「整份上下文 JSON 序列化后不含明文」做断言，而不是逐字段检查——
 * 漏一个新字段就等于患者标识进了 prompt，序列化断言正是卡这个的。
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ANNOTATION_BUDGET,
  ORDER_CONTEXT_FIELDS,
  buildModelContext,
  maskPatientIdentifier,
  maskPatientName,
  renderContextText,
  scrubPatientText,
} from '../src/gate/context.js';
import { evaluateRuleGate } from '../src/gate/rules.js';
import type {
  AcquisitionParam,
  AcquisitionTag,
  OrderMessage,
  ResultMessage,
} from '../src/inbound/parsers/types.js';

const PATIENT_NAME = '张小明';
const PATIENT_ID = '0038471';

function param(
  tag: AcquisitionTag,
  value: string | null,
  numeric: number | null,
  unit: string | null,
  setId: number | null = 1,
  occurrence = 1,
): AcquisitionParam {
  return { tag, identifier: tag, value, numeric, unit, setId, occurrence };
}

function order(overrides: Partial<OrderMessage> = {}): OrderMessage {
  return {
    kind: 'ORM^O01',
    controlId: 'MSG0001',
    messageTypeRaw: 'ORM^O01',
    messageType: { code: 'ORM', triggerEvent: 'O01', structure: 'ORM_O01' },
    sentAt: '2026-03-04T09:20:00+08:00',
    sendingApplication: 'RIS',
    sendingFacility: '院内自建',
    versionId: '2.5',
    processingId: 'P',
    visitNumber: 'V20260304001',
    patientClass: 'I',
    location: { code: 'US-03', text: '超声三区', system: 'LOC' },
    patientIdentifier: PATIENT_ID,
    orderControlId: 'ORC0001',
    accessionNumber: 'ACC20260304001',
    service: { code: 'US-ABD', text: '腹部超声', system: 'L' },
    priority: 'STAT',
    bodyPart: { code: 'BD-ABD', text: '肝脏+胆囊', system: 'OBX' },
    ...overrides,
  };
}

function result(overrides: Partial<ResultMessage> = {}): ResultMessage {
  return {
    kind: 'ORU^R01',
    controlId: 'MSG0002',
    messageTypeRaw: 'ORU^R01',
    messageType: { code: 'ORU', triggerEvent: 'R01', structure: 'ORU_R01' },
    sentAt: '2026-03-04T09:41:00+08:00',
    sendingApplication: 'US-STATION',
    sendingFacility: '超声科',
    versionId: '2.5',
    processingId: 'P',
    accessionNumber: 'ACC20260304001',
    service: { code: 'US-ABD', text: '腹部超声', system: 'L' },
    observationDateTime: '2026-03-04T09:40:00+08:00',
    performingStaffId: 'TECH07',
    params: {
      FREQ: param('FREQ', '3.5', 3.5, 'MHz'),
      DEPTH: param('DEPTH', '18', 18, 'cm'),
      GAIN: param('GAIN', '52', 52, null),
      FRAME_RATE: param('FRAME_RATE', '24', 24, 'fps'),
      SCALE: param('SCALE', '肝内胆管显示', null, null),
      POSITION: param('POSITION', '仰卧位', null, null),
      SERIES_NO: param('SERIES_NO', '12', 12, null),
    },
    missingTags: [],
    unknownObx: [{ identifier: 'DEV-NOTE', value: `${PATIENT_NAME}复查，第三床位` }],
    ...overrides,
  };
}

function gateOf(input: {
  urgency?: string | null;
  bodyPart?: string | null;
  capturedAt?: string | null;
  params?: ResultMessage['params'];
  missingTags?: AcquisitionTag[];
}) {
  const params = input.params ?? result().params;
  return evaluateRuleGate({
    recordKey: 'ACC20260304001',
    bodyPart: input.bodyPart === undefined ? '肝脏+胆囊' : input.bodyPart,
    examType: '常规',
    urgency: input.urgency === undefined ? 'STAT' : input.urgency,
    orderTime: '2026-03-04T09:20:00+08:00',
    capturedAt: input.capturedAt === undefined ? '2026-03-04T09:40:00+08:00' : input.capturedAt,
    params,
    ...(input.missingTags === undefined ? {} : { missingTags: input.missingTags }),
  });
}

describe('上下文组装器 · 正常字段完整', () => {
  it('申请侧、部位、参数矩阵、注释、缺项一次齐活', () => {
    const context = buildModelContext({
      ruleResult: gateOf({}),
      order: order(),
      result: result(),
      patientName: PATIENT_NAME,
      examType: '常规',
    });

    expect(context.recordKey).toBe('ACC20260304001');
    expect(context.bodyPart).toBe('肝脏+胆囊');
    expect(context.examType).toBe('常规');
    expect(context.urgency).toBe('STAT');
    expect(context.tier).not.toBe('');
    expect(context.order['accessionNo']).toBe('ACC20260304001');
    expect(context.order['serviceName']).toBe('腹部超声');
    expect(context.order['location']).toBe('超声三区');

    // 参数矩阵：七项齐全，且带院内叫法与必填标记
    expect(context.paramMatrix.map((entry) => entry.tag).sort()).toEqual([
      'DEPTH',
      'FRAME_RATE',
      'FREQ',
      'GAIN',
      'POSITION',
      'SCALE',
      'SERIES_NO',
    ]);
    const depth = context.paramMatrix.find((entry) => entry.tag === 'DEPTH');
    expect(depth?.label).toBe('深度');
    expect(depth?.required).toBe(true);
    expect(depth?.unit).toBe('cm');
    expect(depth?.inRange).toBe(true);

    // 自由文本注释：体位注释与标尺都在
    expect(context.positionNote).toBe('仰卧位');
    expect(context.annotations.some((a) => a.source === 'SCALE')).toBe(true);

    // 渲染文本里字段顺序与映射表一致
    const text = renderContextText(context);
    expect(text).toContain('比对档位：');
    expect(text).toContain('采集参数矩阵：');
    expect(text).toContain('深度(DEPTH)：18 cm');
    expect(text).toContain('[position] 仰卧位');
  });

  it('RIS 未下达或工作站未回传时不编数据，只出告警', () => {
    const noOrder = buildModelContext({ ruleResult: gateOf({}), order: null, result: result() });
    expect(noOrder.order['accessionNo']).toBeNull();
    expect(noOrder.warnings.map((w) => w.code)).toContain('CONTEXT_ORDER_MISSING');

    const noResult = buildModelContext({ ruleResult: gateOf({}), order: order(), result: null });
    expect(noResult.paramMatrix).toEqual([]);
    expect(noResult.warnings.map((w) => w.code)).toContain('CONTEXT_RESULT_MISSING');
  });
});

describe('上下文组装器 · 脱敏', () => {
  it('结构化字段只给掩码，姓名与患者标识不出现在上下文任何角落', () => {
    const context = buildModelContext({
      ruleResult: gateOf({}),
      order: order(),
      result: result(),
      patientName: PATIENT_NAME,
      examType: '常规',
    });

    expect(context.order['patientIdMasked']).toBe(maskPatientIdentifier(PATIENT_ID));
    expect(context.patientNameMasked).toBe(maskPatientName(PATIENT_NAME));

    // 关键断言：整份上下文（含渲染文本）序列化后不含明文
    const serialized = JSON.stringify(context) + renderContextText(context);
    expect(serialized).not.toContain(PATIENT_NAME);
    expect(serialized).not.toContain(PATIENT_ID);
    expect(context.warnings.map((w) => w.code)).toContain('CONTEXT_TEXT_MASKED');
  });

  it('注释里出现的姓名按掩码替换并标记 masked', () => {
    const context = buildModelContext({
      ruleResult: gateOf({}),
      order: order(),
      result: result(),
      patientName: PATIENT_NAME,
    });
    const note = context.annotations.find((a) => a.source === 'DEV-NOTE');
    expect(note?.masked).toBe(true);
    expect(note?.text).toContain('张**');
    expect(note?.text).toContain('第三床位');
  });

  it('掩码规则：短标识整条打码、长标识留头尾 2 位', () => {
    expect(maskPatientIdentifier('123')).toBe('***');
    expect(maskPatientIdentifier('0038471')).toBe('00***71');
    expect(maskPatientIdentifier(null)).toBe('');
    expect(maskPatientName('张三')).toBe('张*');
    expect(maskPatientName('李')).toBe('*');
  });

  it('scrubPatientText 对单字符秘密不做替换，避免整段文字被打乱', () => {
    const out = scrubPatientText('王主任查房', ['王'], maskPatientIdentifier, maskPatientName);
    expect(out.text).toBe('王主任查房');
    expect(out.masked).toBe(false);
  });

  it('字段映射表不暴露患者明文字段', () => {
    expect(Object.keys(ORDER_CONTEXT_FIELDS).some((k) => k === 'patientIdentifier')).toBe(false);
    expect(ORDER_CONTEXT_FIELDS['patientIdMasked']?.(order())).not.toContain(PATIENT_ID);
  });
});

describe('上下文组装器 · 超长截断', () => {
  const longNote = '肝内可见低回声区'.repeat(200);

  it('超长时低优先级文本先被砍，体位注释与最近一次标注保留', () => {
    const context = buildModelContext({
      ruleResult: gateOf({}),
      order: order(),
      result: result({ unknownObx: [{ identifier: 'DEV-NOTE', value: longNote }] }),
      patientName: PATIENT_NAME,
      annotationBudget: 120,
    });

    expect(context.truncated).toBe(true);
    expect(context.warnings.map((w) => w.code)).toContain('CONTEXT_TEXT_TRUNCATED');
    // 体位注释绝不丢
    expect(context.positionNote).toBe('仰卧位');
    const long = context.annotations.find((a) => a.source === 'DEV-NOTE');
    expect(long?.text.length).toBeLessThan(longNote.length);
    expect(long?.truncated).toBe(true);
    // 最近一次标注仍是那条长文本，优先级高于标尺
    const priorities = context.annotations.map((a) => a.priority);
    expect(priorities).toContain('position');
    expect(priorities).not.toContain('scale');
  });

  it('预算充裕时不截断、无告警', () => {
    const context = buildModelContext({
      ruleResult: gateOf({}),
      order: order(),
      result: result({ unknownObx: [{ identifier: 'DEV-NOTE', value: '机器已换探头' }] }),
      patientName: PATIENT_NAME,
      annotationBudget: DEFAULT_ANNOTATION_BUDGET,
    });
    expect(context.truncated).toBe(false);
    expect(context.warnings.map((w) => w.code)).not.toContain('CONTEXT_TEXT_TRUNCATED');
    expect(context.positionNote).toBe('仰卧位');
  });

  it('多条注释按出现次序取最近一次标注', () => {
    const context = buildModelContext({
      ruleResult: gateOf({}),
      order: order(),
      result: result({
        unknownObx: [
          { identifier: 'DEV-N1', value: '第一次按压' },
          { identifier: 'DEV-N2', value: '第二次复查段' },
        ],
      }),
      patientName: PATIENT_NAME,
      annotationBudget: 60,
    });
    const latest = context.annotations.find((a) => a.priority === 'latest');
    expect(latest?.source).toBe('DEV-N2');
    expect(context.positionNote).toBe('仰卧位');
  });
});

describe('上下文组装器 · 缺项随上下文带给模型', () => {
  it('规则层已判的缺项原样进入上下文，模型不必重算', () => {
    const params: ResultMessage['params'] = {
      FREQ: param('FREQ', '3.5', 3.5, 'MHz'),
      DEPTH: param('DEPTH', null, null, null),
    };
    const context = buildModelContext({
      ruleResult: gateOf({ params, urgency: null }),
      order: order({ priority: null }),
      result: result({ params, missingTags: ['GAIN'] }),
      patientName: PATIENT_NAME,
    });

    expect(context.urgency).toBeNull();
    expect(context.knownMissing.length).toBeGreaterThan(0);
    const labels = context.knownMissing.map((item) => item.label);
    expect(labels).toContain('深度');
    expect(labels).toContain('危急级别');
    const text = renderContextText(context);
    expect(text).toContain('规则层已发现的缺项');
    expect(text).toContain('不得判为合格');
  });

  it('部位未命中档位时回落告警随上下文下发', () => {
    const context = buildModelContext({
      ruleResult: gateOf({ bodyPart: '骶髂关节（院内自定义写法）' }),
      order: order({ bodyPart: { code: 'BD-XX', text: '骶髂关节（院内自定义写法）', system: 'OBX' } }),
      result: result(),
      patientName: PATIENT_NAME,
    });
    expect(context.warnings.some((w) => w.code === 'CONTEXT_BODY_PART_FALLBACK')).toBe(true);
  });
});