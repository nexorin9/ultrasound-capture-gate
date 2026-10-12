/**
 * 门禁对照跑分的自检（Task 35）。
 *
 * 盯住三件事：
 * 1. **四类计数与逐条归类自洽**——分类计数之和等于样例数，占比之和为 1；
 * 2. **可复现**——同一批输入连跑两次，报告逐字节一致（跑分报告要能被 diff 复核）；
 * 3. **离线回放不冒充模型**——未接端点时 `modelSource` 必须是 `offline_replay`，
 *    且报告里带那句禁止宣称提升的标注。
 */

import { describe, expect, it } from 'vitest';

import {
  BENCH_DIFF_CLASSES,
  BENCH_REPRO_COMMANDS,
  OFFLINE_REPLAY_NOTE,
  PENDING_FIELD_CHECKS,
  SAMPLE_CATEGORY_COVERAGE,
  buildBenchReport,
  createOfflineJudgeProvider,
  renderBenchMarkdown,
} from '../src/gate/bench-report';
import { buildComparisonSamples } from '../src/gate/comparison';
import {
  SCALE_SECTION_END,
  SCALE_SECTION_START,
  extractScaleSection,
  upsertScaleSection,
} from '../src/gate/wire-accept-report';

/** 与报告里的 pct() 同口径：一位小数 + 百分号。 */
function pctForTest(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

describe('门禁对照跑分 · 离线回放', () => {
  it('未传 judgeFor 时标注离线回放，并写明不得据此宣称模型提升', () => {
    const report = buildBenchReport();
    expect(report.modelSource).toBe('offline_replay');
    expect(report.modelEvaluated).toBe(false);
    expect(report.annotations).toContain(OFFLINE_REPLAY_NOTE);
    expect(report.annotations.join('\n')).toContain('不得据此');
  });

  it('离线回放只回放跨字段疑点，不伪造逐 tag 缺项', () => {
    const samples = buildComparisonSamples();
    const { judgeFor, stats } = createOfflineJudgeProvider(samples);
    expect(stats.replayed).toBe(samples.length);
    for (const sample of samples) {
      const judge = judgeFor(sample.input);
      expect(judge).not.toBeNull();
      const codes = (judge?.reasons ?? []).map((r) => r.code);
      expect(codes).toEqual([...sample.expectation.modelOnly]);
    }
  });

  it('离线回放能命中样例标注里的模型独有能力项（对照链路可跑通）', () => {
    const report = buildBenchReport();
    expect(report.modelOnlyRecall.expected).toBeGreaterThan(0);
    expect(report.modelOnlyRecall.caught).toBe(report.modelOnlyRecall.expected);
    expect(report.modelOnlyRecall.recall).toBe(1);
  });
});

describe('门禁对照跑分 · 四类差异统计', () => {
  it('分类计数之和等于样例数，占比之和为 1', () => {
    const report = buildBenchReport();
    const sum = report.classes.reduce((acc, stat) => acc + stat.count, 0);
    expect(sum).toBe(report.rows.length);
    expect(sum).toBe(report.totals.rows);
    const ratioSum = Number(report.classes.reduce((acc, s) => acc + s.ratio, 0).toFixed(4));
    expect(ratioSum).toBe(1);
    expect(report.classes.map((s) => s.diffClass)).toEqual([...BENCH_DIFF_CLASSES]);
  });

  it('每行的归类都命中该行自己列出的信号（优先级：严重度 > 漏拦 > 独报 > 一致）', () => {
    const report = buildBenchReport();
    for (const row of report.rows) {
      expect(row.signals.length).toBeGreaterThan(0);
      const expected = row.severityMismatch
        ? 'severity_mismatch'
        : row.modelOnlyMissing.length > 0
          ? 'model_only_missing'
          : row.ruleOnlyMissing.length > 0
            ? 'rule_only_missing'
            : 'consistent';
      expect(row.diffClass).toBe(expected);
      if (row.diffClass !== 'consistent') expect(row.signals).toContain(row.diffClass);
    }
  });

  it('按类别拆分的计数与逐条明细一致', () => {
    const report = buildBenchReport();
    const total = report.byCategory.reduce((acc, stat) => acc + stat.total, 0);
    expect(total).toBe(report.rows.length);
    for (const stat of report.byCategory) {
      const rows = report.rows.filter((row) => row.category === stat.key);
      for (const diffClass of BENCH_DIFF_CLASSES) {
        expect(stat.byClass[diffClass]).toBe(rows.filter((r) => r.diffClass === diffClass).length);
      }
    }
  });

  it('误拦 / 漏拦沿用样例标注口径，不被四类统计覆盖掉', () => {
    const report = buildBenchReport();
    for (const item of report.falseBlock) {
      expect(item.kind).toBe('false_block');
      expect(report.rows.some((row) => row.caseId === item.caseId)).toBe(true);
    }
    for (const item of report.falsePass) {
      expect(item.kind).toBe('false_pass');
      expect(report.rows.some((row) => row.caseId === item.caseId)).toBe(true);
    }
  });
});

describe('门禁对照跑分 · 可复现', () => {
  it('同一输入连跑两次，报告逐字节一致（计数与明细都不许飘）', () => {
    const first = buildBenchReport();
    const second = buildBenchReport();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(second.classes).toEqual(first.classes);
    expect(second.totals).toEqual(first.totals);
  });

  it('跑分报告不含患者可识别字段（只有样例编号、类别与采集参数 tag）', () => {
    const json = JSON.stringify(buildBenchReport());
    expect(json).not.toMatch(/patient(Name|Id|No)/i);
    expect(json).not.toMatch(/姓名|住院号|门诊号/);
  });
});

describe('门禁对照跑分 · Markdown 渲染', () => {
  it('四节齐活：分类计数、类别拆分、逐条明细、误拦漏拦', () => {
    const report = buildBenchReport();
    const md = renderBenchMarkdown(report);
    expect(md).toContain('# 门禁对照跑分报告');
    expect(md).toContain('## 1. 差异分类计数与占比');
    expect(md).toContain('## 2. 按样例类别拆分');
    expect(md).toContain('## 3. 逐条明细');
    expect(md).toContain('## 4. 误拦 / 漏拦明细');
    for (const label of ['一致', '仅规则判缺', '仅模型判缺（规则层漏拦）', '严重度不一致']) {
      expect(md).toContain(label);
    }
    expect(md).toContain(OFFLINE_REPLAY_NOTE);
    // 每条样例都要能在这张表里被看到
    for (const row of report.rows) expect(md).toContain(row.caseId);
  });
});

describe('门禁对照跑分 · 交付文档（Task 37）', () => {
  it('方法、覆盖面、降级口径、结论与边界四块都在，且能照着复现', () => {
    const md = renderBenchMarkdown(buildBenchReport());
    expect(md).toContain('## 方法与复现');
    expect(md).toContain('## 5. 降级与放行口径');
    expect(md).toContain('## 6. 结论与适用边界');
    for (const command of BENCH_REPRO_COMMANDS) {
      expect(md).toContain(command.trim().split('#')[0]!.trim());
    }
    // 每一类样例都要说明它覆盖哪一段现场，否则「24 条」无从判断代表性
    for (const stat of buildBenchReport().byCategory) {
      expect(md).toContain(SAMPLE_CATEGORY_COVERAGE[stat.key]);
    }
  });

  it('降级率由 modelSource / 判读次数算出来，不是写死的数字', () => {
    const report = buildBenchReport();
    const md = renderBenchMarkdown(report);
    // 离线回放不算判读 ⇒ 全部样例走降级；接上端点后按「样例数 − 端点判读数」算
    const judged = report.modelSource === 'offline_replay' ? 0 : Math.min(report.modelCalls, report.totals.rows);
    const expected = Math.max(0, report.totals.rows - judged);
    expect(md).toContain(`| 降级率 | ${pctForTest(expected / Math.max(1, report.totals.rows))} |`);
    expect(md).toContain(`模型端点判读 ${judged} 次`);
    expect(md).toContain('| 自动放行 | 0 条 |');
  });

  it('接上模型端点后降级率随判读数下降，而不是恒为 100%', () => {
    const report = buildBenchReport({
      judgeFor: () => ({ verdict: 'hold', confidence: 0.5, reasons: [], focus: '复核采集注释与标尺是否一致' }),
      modelCalls: 0,
    });
    const md = renderBenchMarkdown(report);
    // 端点配了却一条都没判回来 ⇒ 仍按未判读处理，降级率 100%，但 modelSource 已是端点
    expect(report.modelSource).toBe('model_endpoint');
    expect(md).toContain('| 降级率 | 100.0% |');
  });

  it('经验推断项一律标「待现场核实」，且每条都写清依据与核实方式', () => {
    const md = renderBenchMarkdown(buildBenchReport());
    expect(md).toContain('**待现场核实**');
    expect(PENDING_FIELD_CHECKS.length).toBeGreaterThan(0);
    for (const item of PENDING_FIELD_CHECKS) {
      expect(md).toContain(item.claim);
      expect(md).toContain(item.basis);
      expect(md).toContain(item.howToVerify);
    }
  });

  it('交付文档不含患者可识别明细，也不含上游开源项目名', () => {
    const md = renderBenchMarkdown(buildBenchReport());
    expect(md).not.toMatch(/patient(Name|Id|No)/i);
    expect(md).not.toMatch(/姓名|住院号|门诊号|身份证/);
    expect(md.toLowerCase()).not.toContain('medplum');
    expect(md).not.toMatch(/基于\s*\S+\s*项目|fork\s+自/i);
  });
});

describe('门禁对照跑分 · 与规模报告合并（Task 37）', () => {
  const digest = `${SCALE_SECTION_START}\n## 附：真实报文规模验收摘要\n\n占位摘要\n${SCALE_SECTION_END}`;

  it('bench 重写时把规模摘要摘出来再贴回去，两份报告合成一份', () => {
    const withScale = upsertScaleSection(renderBenchMarkdown(buildBenchReport()), digest);
    const carried = extractScaleSection(withScale);
    expect(carried).not.toBeNull();
    const rebuilt = upsertScaleSection(renderBenchMarkdown(buildBenchReport()), carried!);
    expect(rebuilt).toBe(withScale);
    expect(rebuilt.match(/scale-acceptance:start/g)).toHaveLength(1);
    expect(rebuilt).toContain('占位摘要');
  });

  it('没有规模摘要时不凭空造一节', () => {
    const plain = renderBenchMarkdown(buildBenchReport());
    expect(extractScaleSection(plain)).toBeNull();
    expect(plain).not.toContain(SCALE_SECTION_START);
  });
});