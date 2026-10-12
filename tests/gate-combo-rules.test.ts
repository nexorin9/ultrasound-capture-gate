/**
 * 表驱动跨字段组合缺陷规则集测试。
 *
 * 三组用例：
 *   1) 命中：每条内置规则一条真实现场组合（各字段单项都合规，凑一起不像话）。
 *   2) 边界不命中：贴着阈值差一格（7.9/8、比值整 4、帧率整 12、整 60 分钟…），
 *      确认闭区间端点该进进、不该进的不进，不靠「差不多」。
 *   3) 加载校验：12 个 COMBO_RULE_* 错误码各一条，确认坏规则在启动期就报出来，
 *      而不是带着一条永不命中的规则上产线。
 *
 * 判定口径统一走规则层入口 evaluateRuleGate（与现场同一条路径），
 * 只在装载校验那组直接调 DSL，避免测一套、跑另一套。
 */

import { describe, expect, it } from 'vitest';
import {
  loadComboRules,
  predicateTags,
  validateComboRules,
  type ComboRule,
  type ComboPredicate,
} from '../src/gate/combo-rules';
import { createCalibrationTable, defaultCalibrationTable } from '../src/gate/calibration';
import { evaluateRuleGate, type RuleGateInput, type RuleGateResult } from '../src/gate/rules';
import type { AcquisitionParam, AcquisitionTag } from '../src/inbound/parsers/types';

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

function p(
  tag: AcquisitionTag,
  value: string | null,
  numeric: number | null,
  unit: string | null,
): AcquisitionParam {
  return { tag, identifier: tag, value, numeric, unit, setId: 1, occurrence: 1 };
}

/** 各档一套「单项都合规」的基准参数，用例只改动自己关心的那几个。 */
const BASE_BY_TIER = {
  腹部: {
    FREQ: p('FREQ', '3.5', 3.5, 'MHz'),
    DEPTH: p('DEPTH', '12', 12, 'cm'),
    GAIN: p('GAIN', '55', 55, 'dB'),
    FRAME_RATE: p('FRAME_RATE', '25', 25, 'fps'),
    SCALE: p('SCALE', '12cm', null, null),
    POSITION: p('POSITION', '仰卧位', null, null),
  },
  心脏: {
    FREQ: p('FREQ', '3.5', 3.5, 'MHz'),
    DEPTH: p('DEPTH', '12', 12, 'cm'),
    GAIN: p('GAIN', '55', 55, 'dB'),
    FRAME_RATE: p('FRAME_RATE', '30', 30, 'fps'),
    SCALE: p('SCALE', '12cm', null, null),
    POSITION: p('POSITION', '左侧卧位', null, null),
  },
  浅表: {
    FREQ: p('FREQ', '10', 10, 'MHz'),
    DEPTH: p('DEPTH', '3', 3, 'cm'),
    GAIN: p('GAIN', '45', 45, 'dB'),
    FRAME_RATE: p('FRAME_RATE', '30', 30, 'fps'),
    SCALE: p('SCALE', '3cm', null, null),
    POSITION: p('POSITION', '仰卧位', null, null),
  },
} as const;

type TierKey = keyof typeof BASE_BY_TIER;

function input(tier: TierKey, overrides: Partial<RuleGateInput> = {}): RuleGateInput {
  return {
    recordKey: 'EX-2026-0001',
    bodyPart: tier,
    examType: '常规',
    urgency: 'ROUTINE',
    orderTime: '2026-03-04T09:00:00+08:00',
    capturedAt: '2026-03-04T10:00:00+08:00',
    params: { ...BASE_BY_TIER[tier] },
    ...overrides,
  };
}

/** 只替换 param 表里的某几项，其余沿用该档基准。 */
function withParams(
  tier: TierKey,
  params: Partial<Record<AcquisitionTag, AcquisitionParam>>,
): RuleGateInput {
  return input(tier, { params: { ...BASE_BY_TIER[tier], ...params } });
}

function gate(inp: RuleGateInput): RuleGateResult {
  return evaluateRuleGate(inp);
}

function ruleIds(result: RuleGateResult): readonly string[] {
  return result.comboFindings.map((h) => h.ruleId);
}

function hit(result: RuleGateResult, ruleId: string) {
  const found = result.comboFindings.find((h) => h.ruleId === ruleId);
  expect(found, `期望命中 ${ruleId}，实际命中：${JSON.stringify(ruleIds(result))}`).toBeDefined();
  return found!;
}

function assertNotHit(result: RuleGateResult, ruleId: string): void {
  expect(ruleIds(result), `${ruleId} 不该在边界值上命中`).not.toContain(ruleId);
}

/* ------------------------------------------------------------------ *
 * 前提：择档与部位关键词
 * ------------------------------------------------------------------ */

describe('组合规则 · 前提', () => {
  it('部位关键词能把记录送进预期部位档（用例的择档前提）', () => {
    expect(gate(input('腹部')).tier).toBe('腹部');
    expect(gate(input('心脏')).tier).toBe('心脏');
    expect(gate(input('浅表')).tier).toBe('浅表');
  });

  it('基准夹具本身不触发任何组合规则（用例只改动自己关心的字段）', () => {
    for (const tier of Object.keys(BASE_BY_TIER) as TierKey[]) {
      expect(ruleIds(gate(input(tier))), `${tier} 基准夹具不该命中组合规则`).toEqual([]);
    }
  });
});

/* ------------------------------------------------------------------ *
 * 命中 + 边界不命中
 * ------------------------------------------------------------------ */

describe('COMBO_SHALLOW_ABDOMINAL_DEPTH · 浅表部位用了腹部级深度', () => {
  const deep = (depth: string, numeric: number): RuleGateInput =>
    withParams('浅表', { DEPTH: p('DEPTH', depth, numeric, 'cm') });

  it('命中：甲状腺照到了 10cm 深（浅表探头照不到那么深，要么部位写错要么机器档位没切）', () => {
    const r = gate(deep('10', 10));
    const h = hit(r, 'COMBO_SHALLOW_ABDOMINAL_DEPTH');
    expect(h.severity).toBe('blocking');
    expect(h.reasonCode).toBe('COMBO_RULE_BLOCKING');
    expect(h.message).toContain('浅表');
  });

  it('边界不命中：深度 7.9cm（低于阈值 8）', () => {
    assertNotHit(gate(deep('7.9', 7.9)), 'COMBO_SHALLOW_ABDOMINAL_DEPTH');
  });

  it('边界命中：深度正好 8cm（闭区间下界含端点）', () => {
    hit(gate(deep('8', 8)), 'COMBO_SHALLOW_ABDOMINAL_DEPTH');
  });
});

describe('COMBO_SCALE_EXCEEDS_DEPTH · 标尺刻度与深度对不上', () => {
  it('命中：深度 10cm 但标尺刻到 10.5cm', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '10', 10, 'cm'), SCALE: p('SCALE', '10.5cm', null, null) }),
    );
    expect(hit(r, 'COMBO_SCALE_EXCEEDS_DEPTH').severity).toBe('blocking');
  });

  it('边界不命中：标尺与深度完全相等（gt 不含等号）', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '10', 10, 'cm'), SCALE: p('SCALE', '10.0cm', null, null) }),
    );
    assertNotHit(r, 'COMBO_SCALE_EXCEEDS_DEPTH');
  });

  it('边界命中：标尺仅大 0.1cm 也要拦（刻度错一点就是屏幕与实际对不上）', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '10', 10, 'cm'), SCALE: p('SCALE', '10.1cm', null, null) }),
    );
    hit(r, 'COMBO_SCALE_EXCEEDS_DEPTH');
  });
});

describe('COMBO_DEEP_LOW_FRAME_RATE · 高深度低帧率', () => {
  it('命中：深度 12cm、帧率 11fps', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '12', 12, 'cm'), FRAME_RATE: p('FRAME_RATE', '11', 11, 'fps') }),
    );
    expect(hit(r, 'COMBO_DEEP_LOW_FRAME_RATE').severity).toBe('blocking');
  });

  it('边界不命中：帧率正好 12fps（maxExclusive 不含端点）', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '12', 12, 'cm'), FRAME_RATE: p('FRAME_RATE', '12', 12, 'fps') }),
    );
    assertNotHit(r, 'COMBO_DEEP_LOW_FRAME_RATE');
  });

  it('边界命中：帧率 11.9fps', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '12', 12, 'cm'), FRAME_RATE: p('FRAME_RATE', '11.9', 11.9, 'fps') }),
    );
    hit(r, 'COMBO_DEEP_LOW_FRAME_RATE');
  });
});

describe('COMBO_DEEP_HIGH_GAIN · 深部采集仍压高增益', () => {
  it('命中：深度 15cm、增益 85dB', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '15', 15, 'cm'), GAIN: p('GAIN', '85', 85, 'dB') }),
    );
    expect(hit(r, 'COMBO_DEEP_HIGH_GAIN').severity).toBe('advisory');
  });

  it('边界不命中：深度 14.9cm', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '14.9', 14.9, 'cm'), GAIN: p('GAIN', '85', 85, 'dB') }),
    );
    assertNotHit(r, 'COMBO_DEEP_HIGH_GAIN');
  });

  it('边界不命中：深度达标但增益 84.9dB', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '15', 15, 'cm'), GAIN: p('GAIN', '84.9', 84.9, 'dB') }),
    );
    assertNotHit(r, 'COMBO_DEEP_HIGH_GAIN');
  });
});

describe('COMBO_GAIN_DEPTH_MISMATCH · 增益与深度显著不匹配', () => {
  it('命中：增益 30dB 配深度 12cm（比值 2.5）', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '12', 12, 'cm'), GAIN: p('GAIN', '30', 30, 'dB') }),
    );
    expect(hit(r, 'COMBO_GAIN_DEPTH_MISMATCH').severity).toBe('advisory');
  });

  it('边界不命中：比值正好 4（48dB / 12cm，maxExclusive 不含端点）', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '12', 12, 'cm'), GAIN: p('GAIN', '48', 48, 'dB') }),
    );
    assertNotHit(r, 'COMBO_GAIN_DEPTH_MISMATCH');
  });

  it('边界命中：比值 3.9（46.8dB / 12cm）', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', '12', 12, 'cm'), GAIN: p('GAIN', '46.8', 46.8, 'dB') }),
    );
    hit(r, 'COMBO_GAIN_DEPTH_MISMATCH');
  });

  it('深度缺数时判不命中（宁可漏报不误报，缺项另有规则报）', () => {
    const r = gate(
      withParams('腹部', { DEPTH: p('DEPTH', null, null, null), GAIN: p('GAIN', '30', 30, 'dB') }),
    );
    assertNotHit(r, 'COMBO_GAIN_DEPTH_MISMATCH');
    expect(r.missing.map((m) => m.tag)).toContain('DEPTH');
  });
});

describe('COMBO_SHALLOW_NO_POSITION_NOTE · 浅表缺体位注释', () => {
  it('命中：体位注释为空', () => {
    const r = gate(withParams('浅表', { POSITION: p('POSITION', null, null, null) }));
    expect(hit(r, 'COMBO_SHALLOW_NO_POSITION_NOTE').severity).toBe('advisory');
  });

  it('不命中：写了字但不含「位」（如「颈前横切」），规则层不抠字面', () => {
    // 体位栏是自由文本，「颈前横切」「右颈横切」是合规描述，按字面抠「位」会误报。
    // 栏里填的到底算不算体位描述交给模型判读，规则层只管「空栏」这一种确定情况。
    const r = gate(withParams('浅表', { POSITION: p('POSITION', '颈前横切', null, null) }));
    assertNotHit(r, 'COMBO_SHALLOW_NO_POSITION_NOTE');
  });

  it('不命中：只填了准备事项（如「需憋气」）也不是空栏', () => {
    const r = gate(withParams('浅表', { POSITION: p('POSITION', '需憋气', null, null) }));
    assertNotHit(r, 'COMBO_SHALLOW_NO_POSITION_NOTE');
  });

  it('边界不命中：写了「仰卧位」', () => {
    const r = gate(withParams('浅表', { POSITION: p('POSITION', '仰卧位', null, null) }));
    assertNotHit(r, 'COMBO_SHALLOW_NO_POSITION_NOTE');
  });

  it('腹部缺体位不报这条：规则按档限定，不是所有部位都要写体位', () => {
    const r = gate(withParams('腹部', { POSITION: p('POSITION', null, null, null) }));
    assertNotHit(r, 'COMBO_SHALLOW_NO_POSITION_NOTE');
  });
});

describe('COMBO_EMERGENCY_WINDOW_MISMATCH · 急诊时窗与开单时间不匹配', () => {
  const stat = (orderTime: string): RuleGateInput =>
    input('腹部', { urgency: 'STAT', orderTime, capturedAt: '2026-03-04T10:00:00+08:00' });

  it('命中：STAT 检查过了 60 分钟才采', () => {
    const h = hit(gate(stat('2026-03-04T08:59:00+08:00')), 'COMBO_EMERGENCY_WINDOW_MISMATCH');
    expect(h.severity).toBe('blocking');
    // 依据是开单与采集两个时刻，不落在 OBX 采集字段上，故 evidence 如实为空
    expect(h.evidence).toEqual([]);
    expect(h.evidenceResolved).toBe(true);
  });

  it('边界不命中：STAT 检查 59 分钟', () => {
    assertNotHit(gate(stat('2026-03-04T09:01:00+08:00')), 'COMBO_EMERGENCY_WINDOW_MISMATCH');
  });

  it('边界不命中：正好 60 分钟算压线界内，与 timeWindow 的闭区间口径一致', () => {
    // 这条若在 60 分钟也报，同一条记录会同时「时窗界内」又「组合阻断」，
    // 两种说法并存报到人手里无法自洽，所以下界取开区间。
    const r = gate(stat('2026-03-04T09:00:00+08:00'));
    expect(r.timeWindow.elapsedMinutes).toBe(60);
    expect(r.timeWindow.withinWindow).toBe(true);
    assertNotHit(r, 'COMBO_EMERGENCY_WINDOW_MISMATCH');
  });

  it('边界命中：STAT 检查 61 分钟（超过 60 即报）', () => {
    const r = gate(stat('2026-03-04T08:59:00+08:00'));
    expect(r.timeWindow.elapsedMinutes).toBe(61);
    hit(r, 'COMBO_EMERGENCY_WINDOW_MISMATCH');
  });

  it('间隔按整分钟四舍五入，组合规则与 timeWindow 读同一个数，不会两套说法', () => {
    // 60 分 29 秒 → 60，仍算压线界内；组合规则与 timeWindow 共用 timeWindow.elapsedMinutes，
    // 同一条记录不可能既「界内」又「越界」。
    const r = gate(stat('2026-03-04T08:59:31+08:00'));
    expect(r.timeWindow.elapsedMinutes).toBe(60);
    expect(r.timeWindow.withinWindow).toBe(true);
    assertNotHit(r, 'COMBO_EMERGENCY_WINDOW_MISMATCH');

    // 60 分 30 秒 → 61，越界，两处一致地报出来
    const over = gate(stat('2026-03-04T08:59:30+08:00'));
    expect(over.timeWindow.elapsedMinutes).toBe(61);
    expect(over.timeWindow.withinWindow).toBe(false);
    hit(over, 'COMBO_EMERGENCY_WINDOW_MISMATCH');
  });

  it('常规检查等 60 分钟不报这条（急诊限定）', () => {
    assertNotHit(gate(input('腹部')), 'COMBO_EMERGENCY_WINDOW_MISMATCH');
  });
});

describe('COMBO_CARDIAC_LOW_FRAME_RATE · 心脏档帧率过低', () => {
  it('命中：心超帧率 14fps', () => {
    const r = gate(withParams('心脏', { FRAME_RATE: p('FRAME_RATE', '14', 14, 'fps') }));
    expect(hit(r, 'COMBO_CARDIAC_LOW_FRAME_RATE').severity).toBe('advisory');
  });

  it('边界不命中：帧率正好 15fps', () => {
    const r = gate(withParams('心脏', { FRAME_RATE: p('FRAME_RATE', '15', 15, 'fps') }));
    assertNotHit(r, 'COMBO_CARDIAC_LOW_FRAME_RATE');
  });

  it('腹部帧率 14fps 不报这条：规则按部位档限定', () => {
    const r = gate(withParams('腹部', { FRAME_RATE: p('FRAME_RATE', '14', 14, 'fps') }));
    assertNotHit(r, 'COMBO_CARDIAC_LOW_FRAME_RATE');
  });
});

describe('COMBO_LOW_FREQ_FOR_SHALLOW · 浅表用了过低频率', () => {
  it('命中：浅表频率 3MHz', () => {
    const r = gate(withParams('浅表', { FREQ: p('FREQ', '3', 3, 'MHz') }));
    expect(hit(r, 'COMBO_LOW_FREQ_FOR_SHALLOW').severity).toBe('advisory');
  });

  it('边界不命中：频率正好 3.1MHz（max 含端点）', () => {
    const r = gate(withParams('浅表', { FREQ: p('FREQ', '3.1', 3.1, 'MHz') }));
    assertNotHit(r, 'COMBO_LOW_FREQ_FOR_SHALLOW');
  });

  it('边界命中：频率正好 3MHz（max 含端点）', () => {
    const r = gate(withParams('浅表', { FREQ: p('FREQ', '3', 3, 'MHz') }));
    hit(r, 'COMBO_LOW_FREQ_FOR_SHALLOW');
  });
});

describe('COMBO_ABDOMINAL_HIGH_FREQ · 腹部深部用高频探头', () => {
  it('命中：深度 12cm、频率 10MHz', () => {
    const r = gate(withParams('腹部', { FREQ: p('FREQ', '10', 10, 'MHz') }));
    expect(hit(r, 'COMBO_ABDOMINAL_HIGH_FREQ').severity).toBe('advisory');
  });

  it('边界不命中：频率 9.9MHz', () => {
    const r = gate(withParams('腹部', { FREQ: p('FREQ', '9.9', 9.9, 'MHz') }));
    assertNotHit(r, 'COMBO_ABDOMINAL_HIGH_FREQ');
  });

  it('边界不命中：频率 10MHz 但深度 11.9cm（两项都要达标）', () => {
    const r = gate(
      withParams('腹部', { FREQ: p('FREQ', '10', 10, 'MHz'), DEPTH: p('DEPTH', '11.9', 11.9, 'cm') }),
    );
    assertNotHit(r, 'COMBO_ABDOMINAL_HIGH_FREQ');
  });
});

/* ------------------------------------------------------------------ *
 * 阻断口径
 * ------------------------------------------------------------------ */

describe('组合缺陷 · 阻断口径', () => {
  it('blocking 组合命中会把记录留在「不能进人工确认」，但不禁用', () => {
    const r = gate(withParams('浅表', { DEPTH: p('DEPTH', '10', 10, 'cm') }));
    expect(r.comboBlocking).toBe(true);
    expect(r.hasBlocking).toBe(true);
    // 阻断不等于缺项：缺项集合里不该凭空多出组合规则的结论
    expect(r.missing.map((m) => m.code)).not.toContain('COMBO_SHALLOW_ABDOMINAL_DEPTH');
    // 原因码仍归逐项校验，组合结论由 comboFindings 自带，两边各归各的泳道
    expect(r.reasonCodes).not.toContain('COMBO_SHALLOW_ABDOMINAL_DEPTH');
  });

  it('advisory 组合命中不算阻断', () => {
    const r = gate(withParams('浅表', { FREQ: p('FREQ', '3', 3, 'MHz') }));
    expect(ruleIds(r)).toContain('COMBO_LOW_FREQ_FOR_SHALLOW');
    expect(r.comboBlocking).toBe(false);
    expect(r.hasBlocking).toBe(false);
  });

  it('空规则集：规则层照常逐项校验，只是不出组合结论', () => {
    const r = evaluateRuleGate(
      withParams('浅表', { DEPTH: p('DEPTH', '10', 10, 'cm') }),
      defaultCalibrationTable(),
      loadComboRules([], defaultCalibrationTable()),
    );
    expect(r.comboFindings).toEqual([]);
    expect(r.comboBlocking).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * 加载校验（启动期 fail-fast）
 * ------------------------------------------------------------------ */

const TABLE = defaultCalibrationTable();

function rule(partial: Partial<ComboRule> & { when: ComboPredicate }): ComboRule {
  return {
    id: 'COMBO_TEST_RULE',
    name: '测试规则',
    severity: 'advisory',
    explain: '测试用规则',
    evidence: ['DEPTH'],
    ...partial,
  };
}

function codesOf(rules: readonly ComboRule[], table = TABLE): readonly string[] {
  return validateComboRules(rules, table).map((p) => p.code);
}

describe('组合规则 · 加载校验（12 个错误码）', () => {
  it('内置规则集本身能通过全部校验', () => {
    expect(validateComboRules([], TABLE)).toEqual([]);
  });

  it('COMBO_RULE_DUPLICATE_ID：规则号撞车（后写的会盖掉先写的）', () => {
    const a = rule({ when: { op: 'param', tag: 'DEPTH', min: 8 } });
    const b = rule({ when: { op: 'param', tag: 'GAIN', min: 80 } });
    expect(codesOf([a, b])).toContain('COMBO_RULE_DUPLICATE_ID');
  });

  it('COMBO_RULE_DUPLICATE_ID：规则号不合规（漏写 COMBO_ 前缀）', () => {
    expect(codesOf([rule({ id: 'depth_too_deep', when: { op: 'param', tag: 'DEPTH', min: 8 } })])).toContain(
      'COMBO_RULE_DUPLICATE_ID',
    );
  });

  it('COMBO_RULE_UNKNOWN_OP：比较方式写错', () => {
    const codes = codesOf([
      rule({
        when: {
          op: 'compare',
          cmp: '约等于',
          left: { kind: 'numeric', tag: 'DEPTH' },
          right: { kind: 'numeric', tag: 'GAIN' },
        },
      } as unknown as ComboRule),
    ]);
    expect(codes).toContain('COMBO_RULE_UNKNOWN_OP');
  });

  it('COMBO_RULE_UNKNOWN_OP：未知谓词类型', () => {
    const codes = codesOf([rule({ when: { op: 'phaseOfMoon' } as unknown as ComboPredicate })]);
    expect(codes).toContain('COMBO_RULE_UNKNOWN_OP');
  });

  it('COMBO_RULE_UNKNOWN_OP：未知严重度', () => {
    expect(codesOf([rule({ severity: 'fatal' as never, when: { op: 'param', tag: 'DEPTH', min: 8 } })])).toContain(
      'COMBO_RULE_UNKNOWN_OP',
    );
  });

  it('COMBO_RULE_UNKNOWN_TAG：文本谓词错用在数值型参数上', () => {
    const codes = codesOf([
      rule({ when: { op: 'textParam', tag: 'DEPTH', match: 'empty' } } as unknown as ComboRule),
    ]);
    expect(codes).toContain('COMBO_RULE_UNKNOWN_TAG');
  });

  it('COMBO_RULE_UNKNOWN_TAG：文本谓词缺 tag', () => {
    const codes = codesOf([rule({ when: { op: 'textParam', tag: '  ', match: 'empty' } } as unknown as ComboRule)]);
    expect(codes).toContain('COMBO_RULE_UNKNOWN_TAG');
  });

  it('COMBO_RULE_INVALID_NUMERIC_TAG：数值谓词用了文本型字段', () => {
    const codes = codesOf([rule({ when: { op: 'param', tag: 'SCALE', min: 1 } } as unknown as ComboRule)]);
    expect(codes).toContain('COMBO_RULE_INVALID_NUMERIC_TAG');
  });

  it('COMBO_RULE_INVALID_NUMERIC_TAG：比值侧用了文本型字段', () => {
    const codes = codesOf([
      rule({
        when: {
          op: 'ratio',
          left: { kind: 'numeric', tag: 'SCALE' },
          right: { kind: 'const', value: 1 },
          max: 4,
        },
      } as unknown as ComboRule),
    ]);
    expect(codes).toContain('COMBO_RULE_INVALID_NUMERIC_TAG');
  });

  it('COMBO_RULE_UNKNOWN_TIER：部位档名不存在', () => {
    const codes = codesOf([rule({ when: { op: 'tier', tiers: ['妇科'] } as never })]);
    expect(codes).toContain('COMBO_RULE_UNKNOWN_TIER');
  });

  it('COMBO_RULE_UNKNOWN_TIER：档名合法但本轮基线里没有这一档（缺失部位档）', () => {
    const abdominalOnly = createCalibrationTable({
      tiers: [...TABLE.tiers.values()].filter((t) => t.tier === '腹部'),
      defaultTier: '腹部',
      source: 'test:abdominal-only',
    });
    const codes = codesOf([rule({ when: { op: 'tier', tiers: ['浅表'] } })], abdominalOnly);
    expect(codes).toContain('COMBO_RULE_UNKNOWN_TIER');
    expect(validateComboRules([rule({ when: { op: 'tier', tiers: ['浅表'] } })], abdominalOnly)[0]?.message).toContain(
      '不存在',
    );
  });

  it('COMBO_RULE_UNKNOWN_EXAM_TYPE：检查类型名不存在', () => {
    const codes = codesOf([rule({ when: { op: 'examType', examTypes: ['夜间'] } as never })]);
    expect(codes).toContain('COMBO_RULE_UNKNOWN_EXAM_TYPE');
  });

  it('COMBO_RULE_INVALID_RANGE：区间写反（max < min）', () => {
    expect(codesOf([rule({ when: { op: 'param', tag: 'DEPTH', min: 20, max: 5 } })])).toContain(
      'COMBO_RULE_INVALID_RANGE',
    );
  });

  it('COMBO_RULE_INVALID_RANGE：两端都没给（恒真条件，规则永中）', () => {
    expect(codesOf([rule({ when: { op: 'param', tag: 'DEPTH' } })])).toContain('COMBO_RULE_INVALID_RANGE');
  });

  it('COMBO_RULE_BAD_RATIO：比值侧用了文本转数值操作数', () => {
    const codes = codesOf([
      rule({
        when: {
          op: 'ratio',
          left: { kind: 'asNumber', tag: 'SCALE' },
          right: { kind: 'numeric', tag: 'DEPTH' },
          max: 4,
        },
      } as unknown as ComboRule),
    ]);
    expect(codes).toContain('COMBO_RULE_BAD_RATIO');
  });

  it('COMBO_RULE_BAD_RATIO：数值操作数误用了 asNumber 包装', () => {
    const codes = codesOf([
      rule({
        when: {
          op: 'ratio',
          left: { kind: 'asNumber', tag: 'DEPTH' },
          right: { kind: 'numeric', tag: 'GAIN' },
          max: 4,
        },
      } as unknown as ComboRule),
    ]);
    expect(codes).toContain('COMBO_RULE_BAD_RATIO');
  });

  it('COMBO_RULE_EMPTY_WHEN：规则没有命中条件', () => {
    expect(codesOf([rule({ when: undefined as unknown as ComboPredicate })])).toContain('COMBO_RULE_EMPTY_WHEN');
  });

  it('COMBO_RULE_EMPTY_WHEN：all 子谓词集合为空（规则永不命中）', () => {
    expect(codesOf([rule({ when: { op: 'all', of: [] } })])).toContain('COMBO_RULE_EMPTY_WHEN');
  });

  it('COMBO_RULE_PREDICATE_TOO_DEEP：嵌套超过 4 层', () => {
    let pred: ComboPredicate = { op: 'param', tag: 'DEPTH', min: 8 };
    for (let i = 0; i < 4; i += 1) pred = { op: 'not', of: pred };
    expect(codesOf([rule({ when: pred })])).toContain('COMBO_RULE_PREDICATE_TOO_DEEP');
  });

  it('COMBO_RULE_MISSING_EXPLANATION：规则没写中文说明', () => {
    expect(codesOf([rule({ explain: '   ', when: { op: 'param', tag: 'DEPTH', min: 8 } })])).toContain(
      'COMBO_RULE_MISSING_EXPLANATION',
    );
  });

  it('COMBO_RULE_EMPTY_EVIDENCE：用了采集字段却没点名依据', () => {
    expect(codesOf([rule({ evidence: [], when: { op: 'param', tag: 'DEPTH', min: 8 } })])).toContain(
      'COMBO_RULE_EMPTY_EVIDENCE',
    );
  });

  it('依据留空对「不看采集字段」的规则是合法的（急诊时窗只看两个时刻）', () => {
    expect(
      codesOf([
        rule({
          id: 'COMBO_TIME_ONLY',
          evidence: [],
          when: { op: 'all', of: [{ op: 'emergency', is: true }, { op: 'elapsedMinutes', min: 60 }] },
        }),
      ]),
    ).not.toContain('COMBO_RULE_EMPTY_EVIDENCE');
  });

  it('loadComboRules 遇到问题即抛错，不返回半截规则集', () => {
    expect(() =>
      loadComboRules([rule({ when: { op: 'param', tag: 'SCALE', min: 1 } as never })], TABLE),
    ).toThrowError(/组合缺陷规则集加载失败/);
  });

  it('校验一次收集齐全部问题，不是一条一条挤牙膏', () => {
    const problems = validateComboRules(
      [
        rule({ explain: '', evidence: [], when: { op: 'param', tag: 'DEPTH' } }),
        rule({ id: 'bad-id', when: { op: 'tier', tiers: ['妇科'] } as never }),
      ],
      TABLE,
    );
    expect(problems.length).toBeGreaterThanOrEqual(4);
    expect(new Set(problems.map((p) => p.code))).toEqual(
      new Set([
        'COMBO_RULE_DUPLICATE_ID',
        'COMBO_RULE_MISSING_EXPLANATION',
        'COMBO_RULE_EMPTY_EVIDENCE',
        'COMBO_RULE_INVALID_RANGE',
        'COMBO_RULE_UNKNOWN_TIER',
      ]),
    );
  });
});

/* ------------------------------------------------------------------ *
 * 谓词遍历辅助
 * ------------------------------------------------------------------ */

describe('predicateTags · 谓词里的采集字段', () => {
  it('递归收集 all/any/not 下的全部字段', () => {
    const tags = predicateTags({
      op: 'all',
      of: [
        { op: 'tier', tiers: ['浅表'] },
        { op: 'any', of: [{ op: 'textParam', tag: 'POSITION', match: 'empty' }] },
        {
          op: 'ratio',
          left: { kind: 'numeric', tag: 'GAIN' },
          right: { kind: 'numeric', tag: 'DEPTH' },
          max: 4,
        },
      ],
    });
    expect([...tags].sort()).toEqual(['DEPTH', 'GAIN', 'POSITION']);
  });

  it('常数操作数不算采集字段；时刻类谓词返回空集', () => {
    expect(predicateTags({ op: 'compare', cmp: 'gt', left: { kind: 'numeric', tag: 'DEPTH' }, right: { kind: 'const', value: 5 } })).toEqual(
      new Set(['DEPTH']),
    );
    expect(predicateTags({ op: 'elapsedMinutes', min: 60 }).size).toBe(0);
    expect(predicateTags(null).size).toBe(0);
  });
});