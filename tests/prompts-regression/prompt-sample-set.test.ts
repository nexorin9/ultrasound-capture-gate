/**
 * 固定样例集本身的形状校验：四类各若干、逐条可重现、条数不为零。
 *
 * 这一层不比对基线指纹（那是 regression-baseline.test.ts 的事），只回答一个问题：
 * 「回归到底在拿什么跑」。如果样例集某天被人改成只剩干净采集，
 * 指纹回归会全绿，但组合缺陷与注释冲突这两类形态就再没人守着了。
 */

import { describe, expect, it } from 'vitest';

import {
  PROMPT_REGRESSION_PER_CATEGORY,
  PROMPT_REGRESSION_SET_ID,
  buildPromptRegressionCases,
  buildPromptSignatures,
} from '../../src/gate/prompt-regression';
import { PROMPT_TEMPLATE_IDS } from '../../src/gate/prompt-templates';
import { SAMPLE_CATEGORIES, SAMPLE_CATEGORY_LABELS } from '../../src/gate/sample-set';

describe('提示词回归样例集', () => {
  it('四类样例（干净采集 / 组合缺陷 / 注释冲突 / 脏数据）每类都取到默认条数', () => {
    const cases = buildPromptRegressionCases();
    expect(cases).toHaveLength(SAMPLE_CATEGORIES.length * PROMPT_REGRESSION_PER_CATEGORY);
    for (const category of SAMPLE_CATEGORIES) {
      const picked = cases.filter((c) => c.category === category);
      expect(picked.length, `类别 ${category} 的样例数`).toBe(PROMPT_REGRESSION_PER_CATEGORY);
      for (const c of picked) {
        expect(c.categoryLabel).toBe(SAMPLE_CATEGORY_LABELS[category]);
        expect(c.caseId).toMatch(/^ACC-/);
        expect(c.title.length).toBeGreaterThan(0);
      }
    }
  });

  it('caseId 在样例集内唯一，避免指纹主键撞车', () => {
    const cases = buildPromptRegressionCases(3);
    const ids = cases.map((c) => c.caseId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('同一输入两次构建的指纹完全一致（无随机、无当前时间）', () => {
    const first = buildPromptSignatures(buildPromptRegressionCases());
    const second = buildPromptSignatures(buildPromptRegressionCases());
    expect(second).toEqual(first);
  });

  it('每条样例对两套模板各出一条指纹，且版本号带链路后缀', () => {
    const signatures = buildPromptSignatures();
    expect(signatures).toHaveLength(
      PROMPT_REGRESSION_PER_CATEGORY * SAMPLE_CATEGORIES.length * PROMPT_TEMPLATE_IDS.length,
    );
    for (const s of signatures) {
      expect(s.promptVersion.startsWith('p1.')).toBe(true);
      expect(s.promptVersion.endsWith(s.templateId.replace('_', '-'))).toBe(true);
      expect(s.schemaVersion).toBe('s1');
      expect(s.systemDigest).toMatch(/^[0-9a-f]{16}$/);
      expect(s.userDigest).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it('组合缺陷与干净采集在阻断结论上确实不同（样例集没有退化成同一形态）', () => {
    const cases = buildPromptRegressionCases();
    const clean = cases.filter((c) => c.category === 'clean');
    const combo = cases.filter((c) => c.category === 'combination');
    expect(clean.every((c) => c.result.hasBlocking === false)).toBe(true);
    expect(combo.every((c) => c.result.hasBlocking === true)).toBe(true);
  });

  it('样例集标识稳定，便于回归报告与基线文件对账', () => {
    expect(PROMPT_REGRESSION_SET_ID).toBe('ultrasound-capture-gate-prompt-regression');
  });
});
