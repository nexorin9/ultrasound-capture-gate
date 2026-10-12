/**
 * 降级路径的验收（Task 9 · step 1）。
 *
 * 这组用例只守一条纪律，但它是最重的那条：**模型没说话时，系统不许替它签字。**
 * 具体表现为三件可核对的事：
 *   1. 任何降级 outcome 都拿不到「已准入」；
 *   2. 降级判定一定带人工复核标记；
 *   3. 每次降级都留下原因码与责任方，排障时能落到一个具体的人身上。
 */

import { describe, expect, it } from 'vitest';

import {
  DEGRADE_REASON_CODES,
  DEGRADE_REASON_LABELS,
  DEGRADE_REASON_OWNERS,
  applyDegradation,
  assertDegradedNeverApproves,
  degradeItemHints,
  degradeReasonFor,
  degradationFinding,
  degradationReport,
  inconsistentRuleReason,
  unresolvedUnitChecks,
} from '../src/gate/degrade';
import { buildEngineContext } from '../src/gate/engine';
import { evaluateRuleGate, type RuleGateInput } from '../src/gate/rules';
import { buildSampleSet } from '../src/gate/sample-set';
import type { GateDecision } from '../src/gate/postprocess';
import type { ModelOutcome } from '../src/gate/model-gateway';

function cleanInput(): RuleGateInput {
  const sample = buildSampleSet().find((item) => item.caseId === 'ACC-CLEAN-001');
  if (sample === undefined) throw new Error('样例集缺少 ACC-CLEAN-001');
  return sample.input;
}

function defectiveInput(): RuleGateInput {
  const sample = buildSampleSet().find((item) => item.caseId === 'ACC-COMBO-001');
  if (sample === undefined) throw new Error('样例集缺少 ACC-COMBO-001');
  return sample.input;
}

const NON_OK_OUTCOMES: readonly (ModelOutcome | 'skipped')[] = [
  'skipped',
  'not_configured',
  'timeout',
  'unreachable',
  'schema_invalid',
];

describe('降级原因码', () => {
  it('每种非 ok 的 outcome 都映射到一个已登记的原因码', () => {
    for (const outcome of NON_OK_OUTCOMES) {
      const code = degradeReasonFor(outcome);
      expect(code, `outcome=${outcome}`).not.toBeNull();
      expect(DEGRADE_REASON_CODES).toContain(code);
    }
  });

  it('ok 不降级；skipped 与 not_configured 归到同一个码（业务上只关心「模型没参与」）', () => {
    expect(degradeReasonFor('ok')).toBeNull();
    expect(degradeReasonFor('skipped')).toBe('DEGRADE_DISABLED');
    expect(degradeReasonFor('not_configured')).toBe('DEGRADE_DISABLED');
  });

  it('每个原因码都有中文标签与责任方，台账不能出现「原因不明」', () => {
    for (const code of DEGRADE_REASON_CODES) {
      expect(DEGRADE_REASON_LABELS[code], code).toBeTruthy();
      expect(DEGRADE_REASON_OWNERS[code], code).toBeTruthy();
    }
  });

  it('档表回退成功但一条测量都对不上时，额外记一条规则层不一致', () => {
    const input = cleanInput();
    const consistent = evaluateRuleGate(input);
    expect(consistent.tierFallback).toBe(false);
    expect(inconsistentRuleReason(consistent)).toBeNull();

    // 部位填成基线档里没有的值 ⇒ 档表回退；同时一条测量都不给 ⇒ 回退档也解析不出
    // 任何数值。此时区间判定实际没跑过，靠它放行是不可靠的，记一条规则层不一致。
    const bogus = evaluateRuleGate({
      ...input,
      bodyPart: '不存在的部位',
      params: {},
    });
    expect(bogus.tierFallback).toBe(true);
    expect(bogus.paramChecks).toHaveLength(0);
    expect(inconsistentRuleReason(bogus)).toBe('DEGRADE_INCONSISTENT');
  });
});

describe('降级判定：永不自动放行', () => {
  it('干净采集在模型缺席时也只能落到待审核，不会自动已准入', () => {
    const input = cleanInput();
    const decision = applyDegradation({
      ruleResult: evaluateRuleGate(input),
      context: buildEngineContext(input),
      outcome: 'skipped',
    });

    expect(decision.degraded).toBe(true);
    expect(decision.nextState).not.toBe('已准入');
    expect(decision.needHumanReview).toBe(true);
    // 规则层一条缺项都没有，本来会走 clear；降级把它压回待审核，由组长人工确认。
    expect(decision.nextState).toBe('待审核');
  });

  it('有缺项时落到待补，同样不是已准入，且保留人工复核标记', () => {
    const input = defectiveInput();
    const decision = applyDegradation({
      ruleResult: evaluateRuleGate(input),
      context: buildEngineContext(input),
      outcome: 'timeout',
    });

    expect(['待补', '待审核']).toContain(decision.nextState as string);
    expect(decision.nextState).not.toBe('已准入');
    expect(decision.degraded).toBe(true);
    expect(decision.needHumanReview).toBe(true);
  });

  it('五种降级情形都不产生「已准入」，且原因码都留在了结论里', () => {
    const input = cleanInput();
    const ruleResult = evaluateRuleGate(input);
    const context = buildEngineContext(input);

    for (const outcome of NON_OK_OUTCOMES) {
      const decision = applyDegradation({ ruleResult, context, outcome });
      expect(decision.nextState, outcome).not.toBe('已准入');
      const codes = decision.combinationFindings
        .filter((finding) => finding.source === 'degraded')
        .map((finding) => finding.code);
      expect(codes, outcome).toContain(degradeReasonFor(outcome));
      expect(decision.summary, outcome).toContain('降级');
    }
  });

  it('断言本身会拦住「已准入」的降级判定（造一条假判定来试）', () => {
    const input = cleanInput();
    const decision = applyDegradation({
      ruleResult: evaluateRuleGate(input),
      context: buildEngineContext(input),
      outcome: 'skipped',
    });
    const tampered = {
      ...decision,
      degraded: false,
      needHumanReview: false,
      nextState: '已准入',
    } as unknown as GateDecision;

    expect(() => assertDegradedNeverApproves(tampered)).toThrow(/GATE_DEGRADED_AUTO_APPROVE_BLOCKED/);
  });

  it('降级判定若丢了人工复核标记，断言同样会炸', () => {
    const input = cleanInput();
    const decision = applyDegradation({
      ruleResult: evaluateRuleGate(input),
      context: buildEngineContext(input),
      outcome: 'unreachable',
    });
    const tampered = { ...decision, needHumanReview: false } as unknown as GateDecision;
    expect(() => assertDegradedNeverApproves(tampered)).toThrow(/GATE_DEGRADED_REVIEW_REQUIRED/);
  });
});

describe('逐项缺项提示', () => {
  it('越界与单位未解析的测量项会变成可核对的逐项提示，且只提醒不阻断', () => {
    const input = cleanInput();
    const ruleResult = evaluateRuleGate(input);
    const hints = degradeItemHints(ruleResult);

    expect(Array.isArray(hints)).toBe(true);
    for (const hint of hints) {
      expect(hint.severity).toBe('advisory');
      expect(hint.code.startsWith('DEGRADE_ITEM_')).toBe(true);
      expect(hint.message.length).toBeGreaterThan(0);
    }
    // 提示条数有上限，避免降级把看板刷满。
    expect(hints.length).toBeLessThanOrEqual(6);
  });

  it('提示与缺项不重复报：缺项由规则车道负责，这里只报规则层算出的事实', () => {
    const input = cleanInput();
    const ruleResult = evaluateRuleGate(input);
    const missingCodes = new Set<string>(ruleResult.missing.map((item) => item.code));
    for (const hint of degradeItemHints(ruleResult)) {
      expect(missingCodes.has(hint.code)).toBe(false);
    }
  });

  it('降级说明本身是一条 advisory finding，挂组合车道', () => {
    const input = cleanInput();
    const ruleResult = evaluateRuleGate(input);
    const finding = degradationFinding('schema_invalid', ruleResult);
    expect(finding.lane).toBe('combination');
    expect(finding.source).toBe('degraded');
    expect(finding.severity).toBe('advisory');
    expect(finding.code).toBe('DEGRADE_SCHEMA_INVALID');
  });

  it('单位未解析的测量项可以被单独取出来，供导出与看板复用', () => {
    const ruleResult = evaluateRuleGate(cleanInput());
    for (const check of unresolvedUnitChecks(ruleResult)) {
      expect(check.unitResolved).toBe(false);
    }
  });
});

describe('降级台账', () => {
  it('台账只收降级判定，每条给出原因码、落到的状态与责任方', () => {
    const input = cleanInput();
    const decision = applyDegradation({
      ruleResult: evaluateRuleGate(input),
      context: buildEngineContext(input),
      outcome: 'unreachable',
    });
    const rows = degradationReport([decision]);

    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.recordKey).toBe(input.recordKey);
    expect(row?.reasonCodes).toContain('DEGRADE_UNREACHABLE');
    expect(row?.owner).toBe(DEGRADE_REASON_OWNERS.DEGRADE_UNREACHABLE);
    expect(row?.nextState).not.toBe('已准入');
  });

  it('未降级的判定不进台账（否则「降级了」这句话就不可信了）', () => {
    const input = cleanInput();
    const ruleResult = evaluateRuleGate(input);
    const decision = applyDegradation({
      ruleResult,
      context: buildEngineContext(input),
      outcome: 'skipped',
    });
    const notDegraded = { ...decision, degraded: false } as GateDecision;
    expect(degradationReport([notDegraded])).toHaveLength(0);
  });
});
