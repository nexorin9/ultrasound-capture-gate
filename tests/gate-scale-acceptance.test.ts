/**
 * 规模验收的验收（Task 9 · step 4）。
 *
 * 这组用例要证明的不是「跑得快」，而是**正确率这个数有出处**：
 * 期望不是跑完再拿结果反推的，是构造出来的 —— 注入了什么缺陷，就该报什么缺项。
 * 所以下面先钉死样例集的可复现性与规模，再用默认阈值跑一遍几百条记录。
 *
 * 阈值为什么卡在 100%：这里没有病历分布，也没有真实缺陷率，「误判率多低算好」
 * 是没有依据的编造。构造样例的正确率不该有任何水分 —— 有水分就是构造错了，
 * 该修的是构造，不是把阈值调松。
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SCALE_THRESHOLDS,
  buildScaleSet,
  percentile,
  runScaleAcceptance,
} from '../src/gate/scale-acceptance';
import { evaluateRuleGate } from '../src/gate/rules';
import { buildSampleSet } from '../src/gate/sample-set';

describe('规模样例集的构造', () => {
  it('默认构造出数百条记录（超声科一个班次的量级）', () => {
    const cases = buildScaleSet();
    expect(cases.length).toBeGreaterThanOrEqual(DEFAULT_SCALE_THRESHOLDS.minRecords);
    expect(cases.length).toBeGreaterThanOrEqual(300);
  });

  it('每条记录的 recordKey 唯一，否则耗时统计会互相覆盖', () => {
    const keys = buildScaleSet().map((item) => item.recordKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('两次构造逐字段相同：没有随机数，正确率才是事实不是运气', () => {
    expect(JSON.stringify(buildScaleSet())).toBe(JSON.stringify(buildScaleSet()));
  });

  it('构造覆盖了缺 tag、空值、不可解析、越界、缺开单时间、缺危急级别几类注入', () => {
    const kinds = new Set(buildScaleSet().map((item) => item.injectorKind));
    for (const kind of [
      'none',
      'drop',
      'empty',
      'unparsable',
      'out_of_range',
      'missing_order',
      'missing_urgency',
    ] as const) {
      expect(kinds.has(kind), kind).toBe(true);
    }
  });

  it('原样注入的干净底座不该被期望成有缺项', () => {
    for (const item of buildScaleSet()) {
      if (item.injectorKind !== 'none') continue;
      expect(item.expectedMissingTags, item.recordKey).toHaveLength(0);
      expect(item.expectBlocking, item.recordKey).toBe(false);
    }
  });

  it('注入器不改动原样输入的键集合以外的东西：清干净后与底座一致', () => {
    const base = buildSampleSet().find((sample) => sample.caseId === 'ACC-CLEAN-001');
    if (base === undefined) throw new Error('样例集缺少 ACC-CLEAN-001');
    const cleanScale = buildScaleSet().filter(
      (item) => item.baseCaseId === 'ACC-CLEAN-001' && item.injectorKind === 'none',
    );
    expect(cleanScale.length).toBeGreaterThan(0);
    for (const item of cleanScale) {
      expect(Object.keys(item.input.params).sort(), item.recordKey).toEqual(
        Object.keys(base.input.params).sort(),
      );
    }
  });

  it('期望缺项与期望阻断互相自洽：有期望缺项就必须期望拦住', () => {
    for (const item of buildScaleSet()) {
      if (item.expectedMissingTags.length > 0) {
        expect(item.expectBlocking, item.recordKey).toBe(true);
      }
    }
  });

  it('缺开单时间 / 缺危急级别这两类不进缺项集合，但会拦住记录', () => {
    const affected = buildScaleSet().filter(
      (item) => item.injectorKind === 'missing_order' || item.injectorKind === 'missing_urgency',
    );
    expect(affected.length).toBeGreaterThan(0);
    for (const item of affected) {
      expect(item.expectedMissingTags, item.recordKey).toHaveLength(0);
      expect(item.expectBlocking, item.recordKey).toBe(true);
      const ruleResult = evaluateRuleGate(item.input);
      expect(ruleResult.hasBlocking, item.recordKey).toBe(true);
    }
  });
});

describe('百分位', () => {
  it('取值落在给定样本内，空集返回 0 而不是 NaN', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(values, 50)).toBe(5);
    expect(percentile(values, 95)).toBe(10);
    expect(percentile(values, 100)).toBe(10);
    expect(percentile([], 95)).toBe(0);
  });

  it('不改动传入的数组', () => {
    const values = [3, 1, 2];
    percentile(values, 95);
    expect(values).toEqual([3, 1, 2]);
  });
});

describe('规模验收跑分', () => {
  const report = runScaleAcceptance();

  it('几百条记录全部判对：缺项与阻断两条轴都没有偏差', () => {
    expect(report.records).toBeGreaterThanOrEqual(DEFAULT_SCALE_THRESHOLDS.minRecords);
    expect(report.missingChecked).toBe(report.records);
    expect(report.blockingChecked).toBeGreaterThan(0);
    expect(report.missingAccuracy).toBe(1);
    expect(report.blockingAccuracy).toBe(1);
    expect(report.failures).toHaveLength(0);
  });

  it('单条 P95 判定耗时不拖慢看板', () => {
    expect(report.p95Ms).toBeLessThanOrEqual(DEFAULT_SCALE_THRESHOLDS.maxP95Ms);
    expect(report.p50Ms).toBeLessThanOrEqual(report.p95Ms);
    expect(report.p95Ms).toBeLessThanOrEqual(report.maxMs);
    expect(report.totalMs).toBeGreaterThan(0);
  });

  it('跑分本身给出通过结论，并附带阈值，供现场与 CI 复核', () => {
    expect(report.passed).toBe(true);
    expect(report.thresholds).toEqual(DEFAULT_SCALE_THRESHOLDS);
  });

  it('阈值收紧到不可能达成时必须报未通过：阈值不是摆设', () => {
    const strict = runScaleAcceptance(undefined, {
      ...DEFAULT_SCALE_THRESHOLDS,
      minRecords: 100000,
    });
    expect(strict.passed).toBe(false);
  });

  it('越界类样例只校验缺项轴，阻断结论不被声称——报告里的数字要对得上校验范围', () => {
    const outOfRange = buildScaleSet().filter((item) => item.injectorKind === 'out_of_range');
    expect(outOfRange.length).toBeGreaterThan(0);
    for (const item of outOfRange) {
      expect(item.expectBlocking, item.recordKey).toBeNull();
    }
    // 越界样例确实全部落在「未被当成缺项」上：这是它被校验的那一轴。
    for (const item of outOfRange) {
      expect(item.expectedMissingTags, item.recordKey).toHaveLength(0);
    }
  });
});
