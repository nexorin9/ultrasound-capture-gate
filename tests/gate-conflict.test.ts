/**
 * 规则 ∪ 模型冲突消解与严重度分级（Task 29）。
 *
 * 这一组测试守的是三件事：
 * 1. **三类冲突各自落到哪一侧**（谁说了算写死在 `GATE_CONFLICT_POLICIES` 里）；
 * 2. **三类冲突无一例落「已准入」**——这是本模块存在的理由，必须每条都钉住；
 * 3. **每条结论带得上依据**，且模型认不出字段时明说「认不出」，不替它编。
 *
 * 严重度映射与冲突识别是纯函数，直接断言表本身；判定链路的其余行为由
 * `tests/gate-engine.test.ts` 守，本文件不重复覆盖。
 */

import { describe, expect, it } from 'vitest';

import {
  GATE_CONFLICT_POLICIES,
  GATE_SEVERITY_VISUALS,
  attributeModelEvidence,
  buildEngineContext,
  buildRuleEvidence,
  classifyConflict,
  postProcess,
  resolveConflicts,
  severityVisualFor,
  stricterState,
  type EngineModelOutcome,
  type GateDecision,
} from '../src/gate/engine.js';
import { evaluateRuleGate, type RuleGateInput } from '../src/gate/rules.js';
import type { JudgeCaptureResult } from '../src/gate/schema.js';

/* ── 夹具 ─────────────────────────────────────────────────────────────── */

function num(tag: string, value: string, numeric: number, unit: string) {
  return { tag, identifier: tag, value, numeric, unit, setId: 1, occurrence: 1 } as never;
}

function text(tag: string, value: string) {
  return { tag, identifier: tag, value, numeric: null, unit: null, setId: 1, occurrence: 1 } as never;
}

/** 一次各项单看都合规的腹部常规采集：6 个必填项齐全、值都落在腹部档区间内。 */
function completeInput(overrides: Partial<RuleGateInput> = {}): RuleGateInput {
  return {
    recordKey: 'EX-2026-0001',
    bodyPart: '肝脏+胆囊',
    examType: '常规',
    urgency: 'ROUTINE',
    orderTime: '2026-03-04T09:00:00',
    capturedAt: '2026-03-04T10:00:00',
    params: {
      FREQ: num('FREQ', '3.5', 3.5, 'MHz'),
      DEPTH: num('DEPTH', '12', 12, 'cm'),
      GAIN: num('GAIN', '55', 55, 'dB'),
      FRAME_RATE: num('FRAME_RATE', '25', 25, 'fps'),
      SCALE: text('SCALE', 'A 段 5cm 间隔'),
      POSITION: text('POSITION', '右肝斜位'),
    },
    ...overrides,
  };
}

/** 缺体位注释：规则层会如实报 `RULE_MISSING_TAG`，模型说「通过」时即构成第一类冲突。 */
function missingPositionInput(): RuleGateInput {
  const base = completeInput();
  const { POSITION: _drop, ...rest } = base.params;
  void _drop;
  return { ...base, params: rest };
}

function judge(verdict: JudgeCaptureResult['verdict'], reasons: JudgeCaptureResult['reasons']): JudgeCaptureResult {
  return { verdict, confidence: 0.8, reasons, focus: '按采集规范逐项核对' };
}

/** 跑一次后处理，只传与冲突消解有关的入参（整改建议与本文件无关，一律 null）。 */
function decide(input: RuleGateInput, judged: JudgeCaptureResult | null, modelOutcome: EngineModelOutcome = 'ok'): GateDecision {
  return postProcess({
    ruleResult: evaluateRuleGate(input),
    context: buildEngineContext(input),
    judge: judged,
    modelOutcome,
    remediation: null,
    remediationOutcome: 'skipped',
  });
}

/* ── 三类冲突：各一个用例 ─────────────────────────────────────────────── */

describe('冲突消解 · 第一类：规则判缺而模型称通过', () => {
  it('以规则为准，模型那句「通过」不作数，且不落「已准入」', () => {
    // 先坐实规则层确实报了缺项——否则测的就不是冲突路径。
    const input = missingPositionInput();
    expect(evaluateRuleGate(input).missing).toHaveLength(1);

    const decision = decide(input, judge('pass', []));

    expect(decision.conflicts).toHaveLength(1);
    const conflict = decision.conflicts[0]!;
    expect(conflict.conflictClass).toBe('rule_blocks_model_passes');
    expect(conflict.authority).toBe('rule');
    expect(conflict.authorityLabel).toBe('以规则层为准');
    expect(conflict.severityAction).toBe('hold');
    // 冲突要求的人工闸门是「待审核」，但缺项没补齐时状态按更严的一侧取「待补」。
    expect(conflict.forcedNextState).toBe('待审核');
    expect(decision.nextState).toBe('待补');
    expect(decision.severity).toBe('blocking');
    expect(decision.nextState).not.toBe('已准入');
    expect(decision.needHumanReview).toBe(true);
  });

  it('结论带上缺项的字段与取值，组长能照着核对', () => {
    const decision = decide(missingPositionInput(), judge('pass', []));

    const missing = decision.missing.find((f) => f.tag === 'POSITION');
    expect(missing).toBeDefined();
    expect(missing!.evidenceResolved).toBe(true);
    expect(missing!.evidence).toEqual([
      { field: '体位注释', value: '（未回传）', expected: '必填且需落在档位区间内', source: 'rule' },
    ]);
  });
});

describe('冲突消解 · 第二类：规则通过而模型判缺', () => {
  it('记为待人工复核：严重度上调一级、强制人工闸门，且不落「已准入」', () => {
    const input = completeInput();
    const decision = decide(input, judge('fail', [
      {
        code: 'COMBO_DEPTH_FRAME_MISMATCH',
        message: '深度 12cm 配帧率 25fps，像申请单浅表档的取景，组合不成立',
      },
    ]));

    expect(decision.conflicts).toHaveLength(1);
    const conflict = decision.conflicts[0]!;
    expect(conflict.conflictClass).toBe('rule_passes_model_blocks');
    // 规则层不判组合语义，所以这件事两边都不能拍板。
    expect(conflict.authority).toBe('human');
    expect(conflict.authorityLabel).toBe('交组长人工判定');
    expect(conflict.severityAction).toBe('escalate');
    // 上调是**下限**不是抬升：模型这次给了可用理由，条目本身已是阻断级，
    // 所以维持阻断（见下一例：无理由时才会真的从「齐备」被抬到「提示」）。
    expect(conflict.severityBefore).toBe('blocking');
    expect(conflict.severityAfter).toBe('blocking');
    expect(conflict.forcedNextState).toBe('待审核');
    expect(decision.nextState).toBe('待补');
    expect(decision.nextState).not.toBe('已准入');
  });

  it('模型判缺但没给出可用理由时，严重度上调到「提示」而不是直接阻断', () => {
    // 这种情况下模型说了「不行」却说不出依据：不能顺着它阻断（无依据），
    // 也不能当没听见（它是唯一发现疑点的环节）——上调一级、交组长。
    const decision = decide(completeInput(), judge('fail', []));

    expect(decision.conflicts[0]!.conflictClass).toBe('rule_passes_model_blocks');
    expect(decision.severity).toBe('advisory');
    expect(decision.nextState).toBe('待审核');
    expect(decision.nextState).not.toBe('已准入');
  });
});

describe('冲突消解 · 第三类：规则与模型都称通过', () => {
  it('两者一致也不自动放行，仍进待审核', () => {
    const decision = decide(completeInput(), judge('pass', []));

    expect(decision.conflicts).toHaveLength(1);
    const conflict = decision.conflicts[0]!;
    expect(conflict.conflictClass).toBe('both_pass');
    expect(conflict.authority).toBe('human');
    expect(conflict.severityAction).toBe('confirm-only');
    // 严重度不上调：缺项齐备且无判读提示，看板上就是「放行待确认」那一档。
    expect(decision.severity).toBe('clear');
    expect(decision.nextState).toBe('待审核');
    expect(decision.nextState).not.toBe('已准入');
  });

  it('三类冲突没有一个能落到「已准入」', () => {
    const decisions = [
      decide(missingPositionInput(), judge('pass', [])),
      decide(completeInput(), judge('fail', [])),
      decide(completeInput(), judge('pass', [])),
    ];
    expect(decisions.map((d) => d.conflicts[0]!.conflictClass)).toEqual([
      'rule_blocks_model_passes',
      'rule_passes_model_blocks',
      'both_pass',
    ]);
    for (const decision of decisions) {
      expect(decision.nextState).not.toBe('已准入');
      expect(decision.needHumanReview).toBe(true);
    }
  });
});

/* ── 不成冲突的情况 ───────────────────────────────────────────────────── */

describe('冲突消解 · 降级不是冲突', () => {
  it('模型超时（没判）与规则一致时不记冲突，只留降级痕迹', () => {
    // 「没判」不是「判得不一样」：按冲突处理会把一条根本没判过的采集说成吵过架。
    const decision = decide(completeInput(), judge('pass', []), 'timeout');

    expect(decision.degraded).toBe(true);
    expect(decision.conflicts).toHaveLength(0);
    expect(decision.combinationFindings.map((f) => f.code)).toContain('GATE_MODEL_DEGRADED');
  });

  it('规则通过 + 模型 hold 不算冲突（两边都说了要人看）', () => {
    expect(classifyConflict({
      ruleResult: evaluateRuleGate(completeInput()),
      judge: judge('hold', []),
      modelOutcome: 'ok',
    })).toBeNull();
  });

  it('模型未参与时（skipped）不记冲突', () => {
    const decision = decide(completeInput(), null, 'skipped');
    expect(decision.conflicts).toHaveLength(0);
    expect(decision.nextState).toBe('待审核');
  });
});

/* ── 严重度 → 看板映射 ───────────────────────────────────────────────── */

describe('严重度分级与看板映射', () => {
  it('三档各自映射到阻断 / 提示 / 放行待确认，且色值与泳道都给了', () => {
    expect(GATE_SEVERITY_VISUALS.blocking.displayLabel).toBe('阻断');
    expect(GATE_SEVERITY_VISUALS.advisory.displayLabel).toBe('提示');
    expect(GATE_SEVERITY_VISUALS.clear.displayLabel).toBe('放行待确认');

    for (const visual of Object.values(GATE_SEVERITY_VISUALS)) {
      expect(visual.color).toMatch(/^#[0-9A-F]{6}$/);
      expect(visual.background).toMatch(/^#[0-9A-F]{6}$/);
      expect(visual.border).toMatch(/^#[0-9A-F]{6}$/);
      expect(visual.laneLabel).not.toBe('');
      expect(visual.hint).not.toBe('');
    }
  });

  it('「齐备」这一档不用绿色：放行仍要组长点确认，画成绿灯会被当成已放行', () => {
    const clear = severityVisualFor('clear');
    expect(clear.lane).toBe('confirm');
    expect(clear.laneLabel).toBe('待确认队列');
    expect(clear.badge).toBe('待确认');
    // 绿系一律不用；三档的主色互不相同，前端直接取用不需再判重。
    const colors = Object.values(GATE_SEVERITY_VISUALS).map((v) => v.color);
    expect(new Set(colors).size).toBe(3);
  });

  it('口径表覆盖三类冲突，且每行都带 forcedNextState', () => {
    expect(GATE_CONFLICT_POLICIES).toHaveLength(3);
    for (const policy of GATE_CONFLICT_POLICIES) {
      expect(policy.forcedNextState).toBe('待审核');
      expect(policy.rule.length).toBeGreaterThan(10);
    }
  });

  it('状态合成取更严的一侧：待补早于待审核', () => {
    expect(stricterState('待审核', '待补')).toBe('待补');
    expect(stricterState('待补', '待审核')).toBe('待补');
    expect(stricterState('待审核', '待审核')).toBe('待审核');
  });
});

/* ── 结论可解释性 ─────────────────────────────────────────────────────── */

describe('结论可解释性 · 依据归属', () => {
  it('认得出的模型条目附上该字段的实测值', () => {
    const context = buildEngineContext(completeInput());
    const evidence = attributeModelEvidence(
      { code: 'COMBO_DEPTH_FRAME_MISMATCH', message: '深度 12cm 配帧率 25fps 组合不成立' },
      context,
    );
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence.map((e) => e.field)).toContain('深度');
    const depth = evidence.find((e) => e.field === '深度')!;
    expect(depth.value).toBe('12cm');
    expect(depth.source).toBe('model');
  });

  it('认不出的模型条目返回空证据，由调用方标 evidenceResolved=false（不替模型编字段名）', () => {
    const context = buildEngineContext(completeInput());
    const decision = decide(completeInput(), judge('fail', [
      { code: 'COMBO_FOCUS_AMBIGUOUS', message: '整体取景意图不明确，建议人工复核' },
    ]));

    const finding = decision.combinationFindings.find((f) => f.code === 'COMBO_FOCUS_AMBIGUOUS');
    expect(finding).toBeDefined();
    expect(finding!.evidence).toEqual([]);
    expect(finding!.evidenceResolved).toBe(false);
    expect(attributeModelEvidence({ code: 'COMBO_FOCUS_AMBIGUOUS', message: '整体取景意图不明确' }, context)).toEqual([]);
  });

  it('规则层证据直接取设备回传原值与档位区间', () => {
    const input = completeInput();
    const evidence = buildRuleEvidence(evaluateRuleGate(input), buildEngineContext(input));

    expect(evidence).toHaveLength(0); // 各项都在区间内，没有可报的事实
    expect(evidence.filter((e) => e.source !== 'rule')).toHaveLength(0);
  });

  it('resolveConflicts 单独调用也能拿到消解账（含 severityBefore/After）', () => {
    const input = missingPositionInput();
    const resolution = resolveConflicts({
      ruleResult: evaluateRuleGate(input),
      judge: judge('pass', []),
      modelOutcome: 'ok',
      severityBefore: 'blocking',
      ruleNextState: '待补',
      context: buildEngineContext(input),
    });

    expect(resolution.forcedReview).toBe(true);
    expect(resolution.escalatedFrom).toBeNull();
    expect(resolution.severity).toBe('blocking');
    expect(resolution.nextState).toBe('待补');
    expect(resolution.conflicts[0]!.ruleCodes).toContain('RULE_MISSING_TAG');
    expect(resolution.conflicts[0]!.evidence.length).toBeGreaterThan(0);
  });
});