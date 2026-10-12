/**
 * 提示词 / schema 指纹回归：与基线逐条比对。
 *
 * 这是 Task 24 的核心断言：模板话术或 schema 版本一旦改动，`compareSignatures`
 * 必须**报出**改动，而不是让 `npm test` 继续绿着放过去。基线重刷是显式动作
 * （`npm run test:prompts -- --write-baseline`），不是测试里自动发生的。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  buildPromptRegressionCases,
  buildPromptSignatures,
  compareSignatures,
  formatReport,
  fromBaselineFile,
  toBaselineFile,
} from '../../src/gate/prompt-regression';
import { SAMPLE_CATEGORIES } from '../../src/gate/sample-set';

const BASELINE_PATH = fileURLToPath(new URL('./baseline/prompt-signatures.json', import.meta.url));

function loadBaseline() {
  return fromBaselineFile(JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as unknown);
}

describe('提示词指纹回归', () => {
  it('当前渲染结果与基线逐条一致（判定一致率 100%）', () => {
    const report = compareSignatures(loadBaseline(), buildPromptSignatures());
    expect(
      report.changedCount,
      `提示词/基线出现变动：\n${formatReport(report)}`,
    ).toBe(0);
    expect(report.consistencyRate).toBe(1);
    expect(report.diffs).toEqual([]);
  });

  it('基线文件覆盖四类样例与两套模板，不是只留了干净采集一条线', () => {
    const base = loadBaseline();
    const categories = new Set(base.map((s) => s.category));
    for (const category of SAMPLE_CATEGORIES) {
      expect(categories.has(category), `基线缺类别 ${category}`).toBe(true);
    }
    const templates = new Set(base.map((s) => s.templateId));
    expect(templates.size).toBe(2);
  });

  it('基线文件记录了样例集、模板族与 schema 版本，可直接对账', () => {
    const raw = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as {
      setId: string;
      setVersion: string;
      promptFamilyVersion: string;
      schemaVersions: Record<string, string>;
      signatures: unknown[];
    };
    expect(raw.setId).toBe('ultrasound-capture-gate-prompt-regression');
    expect(raw.setVersion).toBe('r1');
    expect(raw.promptFamilyVersion).toBe('p1');
    expect(raw.schemaVersions.judge_capture).toBe('s1');
    expect(raw.schemaVersions.suggest_remediation).toBe('s1');
    expect(raw.signatures.length).toBeGreaterThan(0);
  });

  it('把某条基线的 system 指纹改掉，比对必须点名「system 段话术变了」', () => {
    const base = loadBaseline();
    const mutated = base.map((s, i) =>
      i === 0 ? { ...s, systemDigest: 'deadbeefdeadbeef' } : s,
    );
    const report = compareSignatures(mutated, buildPromptSignatures());
    expect(report.changedCount).toBe(1);
    expect(report.consistencyRate).toBeLessThan(1);
    expect(report.diffs[0]?.changed).toContain('system 段话术变了');
  });

  it('模板版本号变化被单独报出，便于区分「改话术」与「升版本」', () => {
    const base = loadBaseline();
    // 指纹按「样例 × 模板」成对排列，取一条判读链路的基线来改版本号
    const target = base.findIndex((s) => s.templateId === 'judge_capture');
    expect(target).toBeGreaterThanOrEqual(0);
    const mutated = base.map((s, i) =>
      i === target ? { ...s, promptVersion: 'p2.judge-capture' } : s,
    );
    const report = compareSignatures(mutated, buildPromptSignatures());
    expect(report.changedCount).toBe(1);
    expect(report.diffs[0]?.changed).toContain('模板版本 p2.judge-capture → p1.judge-capture');
  });

  it('schema 版本不一致被报出，并按类别汇总变动数', () => {
    const base = loadBaseline();
    const mutated = base.map((s) => ({ ...s, schemaVersion: 's0' }));
    const report = compareSignatures(mutated, buildPromptSignatures());
    expect(report.changedCount).toBe(base.length);
    expect(report.consistencyRate).toBe(0);
    expect(report.diffs.every((d) => d.changed?.includes('schema 版本 s0 → s1'))).toBe(true);
    const counted = Object.values(report.changedByCategory).reduce((a, b) => a + b, 0);
    expect(counted).toBe(base.length);
  });

  it('基线缺条目（新增样例或改了模板 id）按变动报出，不当作一致', () => {
    const report = compareSignatures(loadBaseline().slice(1), buildPromptSignatures());
    expect(report.changedCount).toBe(1);
    expect(report.diffs[0]?.changed).toContain('基线中无此条目');
  });

  it('基线多出的条目（样例被删或改名）同样按变动报出', () => {
    const report = compareSignatures(loadBaseline(), buildPromptSignatures().slice(1));
    expect(report.changedCount).toBe(1);
    expect(report.diffs[0]?.changed).toContain('当前缺失');
  });

  it('toBaselineFile 的输出能原样读回（基线文件可往返）', () => {
    const file = toBaselineFile(buildPromptSignatures(buildPromptRegressionCases()));
    expect(fromBaselineFile(JSON.parse(JSON.stringify(file)) as unknown)).toEqual(
      buildPromptSignatures(),
    );
  });

  it('基线内容不含患者可识别字段（姓名 / 住院号 / 患者标识）', () => {
    const raw = readFileSync(BASELINE_PATH, 'utf8');
    for (const forbidden of ['姓名', '住院号', '患者标识', '身份证']) {
      expect(raw.includes(forbidden), `基线里出现了「${forbidden}」`).toBe(false);
    }
  });
});
