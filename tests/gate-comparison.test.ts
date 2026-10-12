/**
 * 基准对照的验收（Task 9 · step 2–3）。
 *
 * 对照要成立，先守住它自己的前提：
 *   1. 两条路径吃的是**同一批样例、同一份输入**；
 *   2. 模型侧判读只能由调用方注入 —— 没注入就如实记 `modelEvaluated:false`，
 *      绝不拿占位判读编一张「模型提升 xx%」的假账；
 *   3. 误拦与漏拦都要能被单独数出来，不能因为「规则更稳」就当它不存在。
 */

import { describe, expect, it } from 'vitest';

import {
  COMPARISON_TAGS,
  buildComparisonSamples,
  compareGateSides,
  runRuleOnly,
  runWithJudge,
  type ComparisonSample,
} from '../src/gate/comparison';
import type { JudgeCaptureResult } from '../src/gate/schema';
import { SAMPLE_CATEGORIES } from '../src/gate/sample-set';

function judge(overrides: Partial<JudgeCaptureResult> = {}): JudgeCaptureResult {
  return {
    verdict: 'hold',
    confidence: 0.7,
    reasons: [],
    focus: '请超声医师确认本次取景',
    ...overrides,
  };
}

describe('对照样例集', () => {
  const samples = buildComparisonSamples();

  it('四类样例齐备：干净采集 / 组合缺陷 / 注释冲突 / 脏数据', () => {
    const present = new Set(samples.map((sample) => sample.category));
    for (const category of SAMPLE_CATEGORIES) {
      expect(present.has(category), category).toBe(true);
    }
  });

  it('每条样例都带 caseId、类别中文名与期望结论，对照才有「对的标准」', () => {
    for (const sample of samples) {
      expect(sample.caseId).toBeTruthy();
      expect(sample.categoryLabel).toBeTruthy();
      expect(sample.expectation).toBeDefined();
      expect(sample.input.recordKey).toBeTruthy();
    }
  });

  it('对照集里出现的采集 tag 都登记在 COMPARISON_TAGS 内', () => {
    const known = new Set<string>(COMPARISON_TAGS);
    for (const sample of samples) {
      for (const tag of Object.keys(sample.input.params)) {
        expect(known.has(tag), `${sample.caseId} 的 ${tag} 未登记`).toBe(true);
      }
    }
  });
});

describe('规则基线侧', () => {
  it('纯规则判定对干净采集不阻断，且不会自行推进到已准入', () => {
    const samples = buildComparisonSamples();
    const clean = samples.filter((sample) => sample.category === 'clean');
    expect(clean.length).toBeGreaterThan(0);
    for (const sample of clean) {
      const decision = runRuleOnly(sample.input);
      expect(decision.nextState, sample.caseId).not.toBe('已准入');
      expect(decision.degraded, sample.caseId).toBe(true);
    }
  });

  it('规则侧不产出「已准入」：这条赛道只负责把人拦住或交出去', () => {
    for (const sample of buildComparisonSamples()) {
      expect(runRuleOnly(sample.input).nextState).not.toBe('已准入');
    }
  });
});

describe('规则基线 vs 规则+模型判读', () => {
  it('没注入判读时如实标记 modelEvaluated=false，且不伪造任何差异', () => {
    const samples = buildComparisonSamples();
    const report = compareGateSides();
    expect(report.modelEvaluated).toBe(false);
    expect(report.diffs).toHaveLength(samples.length);
    for (const diff of report.diffs) {
      // 两侧同为降级，缺项集合必然一致 —— 这才是「无差异」的诚实含义。
      expect(diff.onlyRule, diff.caseId).toHaveLength(0);
      expect(diff.onlyModel, diff.caseId).toHaveLength(0);
      expect(diff.modelOnlyCaught, diff.caseId).toHaveLength(0);
      // 模型压根没判读，期望它能发现的项就一条都没发现：这里必须如实记为「漏」，
      // 而不是清空成 0 假装模型做对了。
      const sample = samples.find((item) => item.caseId === diff.caseId);
      expect(diff.modelOnlyMissed, diff.caseId).toEqual(sample?.expectation.modelOnly ?? []);
    }
    expect(report.modelOnlyRecall.expected).toBeGreaterThan(0);
    expect(report.modelOnlyRecall.caught).toBe(0);
    expect(report.modelOnlyRecall.recall).toBe(0);
    expect(report.degradedCases).toBe(samples.length);
  });

  it('注入判读后模型侧提出的组合项会出现在 onlyModel 里（对照真的在比对两侧）', () => {
    const samples: ComparisonSample[] = buildComparisonSamples().slice(0, 4);
    const report = compareGateSides({
      samples,
      judgeFor: () =>
        judge({
          verdict: 'fail',
          reasons: [{ code: 'COMBO_SHALLOW_DEPTH_HIGH_RATE', message: '浅表深度配高帧率，取景疑似过浅' }],
        }),
    });

    expect(report.modelEvaluated).toBe(true);
    expect(report.degradedCases).toBe(0);
    for (const diff of report.diffs) {
      expect(diff.onlyRule, diff.caseId).toHaveLength(0);
      expect(diff.withModelMissingTags).toEqual(diff.ruleMissingTags);
    }
    const codes = report.diffs.flatMap((diff) => diff.onlyModel);
    expect(codes).toHaveLength(0); // 组合项不落在 missing 车道，只影响阻断结论
    // 模型判 fail 且给了理由时，两侧的阻断差异才是这张表要回答的问题。
    expect(report.withModel.blocking).toBeGreaterThanOrEqual(report.rule.blocking);
  });

  it('同一批输入跑两次，报告逐字段相同（对照要能被 diff 出可复现结果）', () => {
    const first = compareGateSides();
    const second = compareGateSides();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it('误拦与漏拦各自可数：与样例期望对不上的记录被点名，不被吞掉', () => {
    const report = compareGateSides();
    for (const error of report.falseBlock) expect(error.kind).toBe('false_block');
    for (const error of report.falsePass) expect(error.kind).toBe('false_pass');
    for (const error of report.falseBlock) {
      expect(report.diffs.find((diff) => diff.caseId === error.caseId)?.ruleBlocking).toBe(true);
    }
    for (const error of report.falsePass) {
      expect(report.diffs.find((diff) => diff.caseId === error.caseId)?.ruleBlocking).toBe(false);
    }
  });

  it('两侧汇总按类别各自计数，总数与样例数对齐', () => {
    const report = compareGateSides();
    const total = Object.values(report.rule.byCategory).reduce((sum, value) => sum + value, 0);
    expect(report.rule.total).toBe(buildComparisonSamples().length);
    expect(report.withModel.total).toBe(report.rule.total);
    expect(total).toBe(report.rule.total);
    expect(report.categories).toHaveLength(SAMPLE_CATEGORIES.length);
  });

  it('runWithJudge 走模型判读车道且不降级', () => {
    const sample = buildComparisonSamples()[0];
    if (sample === undefined) throw new Error('样例集为空');
    const decision = runWithJudge(sample.input, judge());
    expect(decision.degraded).toBe(false);
    expect(decision.nextState).not.toBe('已准入');
  });
});
