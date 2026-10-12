/**
 * 真实报文规模验收（任务 36）的单测覆盖。
 *
 * 这里断言的是「验收脚本本身可信」，不是「判定结果好看」：
 * 语料是否确定性可重放、阈值是否真的会卡人（把阈值压到不可能达到必须失败）、
 * 降级路径是否绝不自行放行、编码不变性是否真在两条链路上各走一遍。
 */

import { describe, expect, it } from 'vitest';

import {
  WIRE_CORPUS_ID,
  WIRE_CORPUS_VERSION,
  WIRE_DEFECT_CLASSES,
  WIRE_DEFECT_LABELS,
  WIRE_ENCODINGS,
  buildWireCaseWithEncoding,
  buildWireCorpus,
} from '../src/gate/wire-corpus';
import {
  DEFAULT_WIRE_THRESHOLDS,
  buildBaselineRuleInput,
  buildWireRuleInput,
  percentile,
  runWireAcceptance,
} from '../src/gate/wire-runner';
import {
  SCALE_SECTION_END,
  SCALE_SECTION_START,
  renderScaleAcceptanceDigest,
  renderWireAcceptanceMarkdown,
  summarizeWireAcceptance,
  upsertScaleSection,
} from '../src/gate/wire-accept-report';
import { runRuleOnly } from '../src/gate/comparison';

describe('wire 语料生成器', () => {
  it('同参数两次生成逐字节一致，不掺随机数与当前时间', () => {
    const left = buildWireCorpus(64);
    const right = buildWireCorpus(64);
    expect(left).toHaveLength(right.length);
    for (let i = 0; i < left.length; i += 1) {
      const a = left[i]!;
      const b = right[i]!;
      expect(a.caseId).toBe(b.caseId);
      expect(Buffer.from(a.orderBytes).equals(Buffer.from(b.orderBytes))).toBe(true);
      expect(Buffer.from(a.resultBytes).equals(Buffer.from(b.resultBytes))).toBe(true);
      expect(a.encoding).toBe(b.encoding);
      expect([...a.expectMissingTags]).toEqual([...b.expectMissingTags]);
    }
  });

  it('脏数据比例受控：clean 与非 clean 都在，且每一类缺陷都出现', () => {
    const corpus = buildWireCorpus(320);
    const classes = new Set(corpus.map((item) => item.defectClass));
    for (const key of WIRE_DEFECT_CLASSES) expect(classes.has(key)).toBe(true);
    for (const key of WIRE_ENCODINGS) {
      expect(corpus.filter((item) => item.encoding === key).length).toBeGreaterThan(0);
    }
    const dirty = corpus.filter((item) => item.defectClass !== 'clean').length / corpus.length;
    // 既不是全脏也不是全净：脏样例要撑得起「真实规模」，也要留得住干净基线。
    expect(dirty).toBeGreaterThan(0.2);
    expect(dirty).toBeLessThan(0.8);
  });

  it('编码与内容缺陷正交：gb18030 报文横跨多个内容缺陷类，不是单独一类', () => {
    const corpus = buildWireCorpus(320);
    const gbClasses = new Set(
      corpus.filter((item) => item.encoding === 'gb18030').map((item) => item.defectClass),
    );
    expect(gbClasses.size).toBeGreaterThan(1);
    // 声明出来的每一类缺陷都要真的出现：声明了却永远生成不出来，等于报告里挂空行。
    for (const key of WIRE_DEFECT_CLASSES) {
      expect(corpus.filter((item) => item.defectClass === key).length).toBeGreaterThan(0);
    }
  });

  it('每条语料的期望值是构造时写死的，不由报文反推', () => {
    const corpus = buildWireCorpus(120);
    for (const item of corpus) {
      expect(item.expectMissingTags).not.toContain('');
      // 期望缺项必须是 OBX 参数标签，不是自由文本
      for (const tag of item.expectMissingTags) expect(tag).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(item.note.length).toBeGreaterThan(0);
    }
  });

  it('语料标识带版本，便于报告与归档对账', () => {
    expect(WIRE_CORPUS_ID).toBe('ultrasound-capture-gate-wire-corpus');
    expect(WIRE_CORPUS_VERSION).toMatch(/^\d{4}\.\d+\.\d+$/);
    for (const key of Object.keys(WIRE_DEFECT_LABELS)) {
      expect(WIRE_DEFECT_LABELS[key as keyof typeof WIRE_DEFECT_LABELS].length).toBeGreaterThan(0);
    }
  });

  it('同一 caseId 换编码只改字节不改判定意图', () => {
    const gb = buildWireCorpus(320).find((item) => item.encoding === 'gb18030');
    expect(gb).toBeDefined();
    const twin = buildWireCaseWithEncoding(gb!, 'utf-8');
    expect(twin.encoding).toBe('utf-8');
    expect(twin.caseId).toBe(gb!.caseId);
    expect([...twin.expectMissingTags]).toEqual([...gb!.expectMissingTags]);
    expect(twin.expectBlocking).toBe(gb!.expectBlocking);
    expect(Buffer.from(twin.resultBytes).equals(Buffer.from(gb!.resultBytes))).toBe(false);
  });
});

describe('报文→门禁输入组装', () => {
  it('每条语料都能解出 ORM/ORU 且类型正确', () => {
    const corpus = buildWireCorpus(200);
    for (const item of corpus) {
      const wired = buildWireRuleInput(item);
      expect(wired.parseFailure, item.caseId).toBeNull();
      expect(wired.order?.kind).toBe('ORM^O01');
      expect(wired.result?.kind).toBe('ORU^R01');
      expect(wired.input).not.toBeNull();
      expect(wired.input?.recordKey.startsWith(item.caseId)).toBe(true);
    }
  });

  it('规则基线旁路与报文字节解出的缺项判定一致（找解析环节的丢失）', () => {
    const corpus = buildWireCorpus(200);
    for (const item of corpus) {
      const wired = buildWireRuleInput(item);
      const fromWire = runRuleOnly(wired.input!);
      const fromBaseline = runRuleOnly(buildBaselineRuleInput(item));
      const missingTags = (decision: ReturnType<typeof runRuleOnly>): string[] => [
        ...new Set(
          decision.missing.map((finding) => finding.tag).filter((tag) => typeof tag === 'string'),
        ),
      ].sort();
      expect(missingTags(fromWire), item.caseId).toEqual(missingTags(fromBaseline));
      expect(fromWire.nextState, item.caseId).toBe(fromBaseline.nextState);
    }
  });
});

describe('分位数口径', () => {
  it('与线性插值口径一致，且空数组不炸', () => {
    expect(percentile([], 95)).toBe(0);
    expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([4, 1, 3, 2], 95)).toBe(4);
  });
});

describe('规模验收 runner', () => {
  const report = runWireAcceptance({ target: 320 });

  it('默认阈值下全部达成，且条数与正确率达标', () => {
    expect(report.failedChecks).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.corpus.records).toBeGreaterThanOrEqual(DEFAULT_WIRE_THRESHOLDS.minRecords);
    expect(report.decisionAccuracy).toBeGreaterThanOrEqual(DEFAULT_WIRE_THRESHOLDS.minDecisionAccuracy);
    expect(report.missingRecall).toBeGreaterThanOrEqual(DEFAULT_WIRE_THRESHOLDS.minMissingRecall);
    expect(report.parseSuccessRate).toBe(1);
    expect(report.mismatches).toEqual([]);
  });

  it('降级路径绝不自行放行：全部 needHumanReview，无一条到已准入', () => {
    expect(report.safety.autoApproved).toBe(0);
    expect(report.safety.degradedCases).toBe(report.corpus.records);
    expect(report.safety.needHumanReviewCases).toBe(report.corpus.records);
    expect(report.safety.longestFindingMessage).toBeLessThanOrEqual(
      DEFAULT_WIRE_THRESHOLDS.maxFindingMessageLength,
    );
  });

  it('单条 P95 在阈值内，且各类缺陷都有耗时统计', () => {
    expect(report.latency.p95).toBeLessThanOrEqual(DEFAULT_WIRE_THRESHOLDS.maxP95Ms);
    expect(report.latency.p50).toBeLessThanOrEqual(report.latency.p95);
    expect(report.latencyByDefectClass.length).toBe(WIRE_DEFECT_CLASSES.length);
  });

  it('编码不变性成对核对：gb18030 与 utf-8 孪生报文判定完全一致', () => {
    expect(report.encodingInvariancePairs).toBeGreaterThan(0);
    expect(report.encodingInvariance).toBe(1);
  });

  it('单位/区间异常与重复 OBX 诊断必须看得见（断言可见，不断言阻断）', () => {
    expect(report.unitAnomalyVisibleRate).toBe(1);
    expect(report.duplicateDiagnosticRate).toBe(1);
  });

  it('阈值真的会卡人：把 P95 上限压到 0ms 必须未通过并给出可读原因', () => {
    const strict = runWireAcceptance({ target: 320, thresholds: { maxP95Ms: 0 } });
    expect(strict.passed).toBe(false);
    expect(strict.failedChecks.some((check) => check.includes('P95'))).toBe(true);
  });

  it('阈值真的会卡人：要求正确率超过 1 必须未通过', () => {
    const strict = runWireAcceptance({
      target: 320,
      thresholds: { minDecisionAccuracy: 1.0001 },
    });
    expect(strict.passed).toBe(false);
    expect(strict.failedChecks.some((check) => check.includes('判定正确率'))).toBe(true);
  });

  it('条数不足直接判失败，不允许用小语料凑一份「通过」报告', () => {
    const small = runWireAcceptance({ target: 12 });
    expect(small.corpus.records).toBe(12);
    expect(small.passed).toBe(false);
    expect(small.failedChecks.some((check) => check.includes('语料条数'))).toBe(true);
  });

  it('口径说明随报告一起输出，避免把「不阻断」读成漏检', () => {
    expect(report.notes.length).toBeGreaterThanOrEqual(3);
    expect(report.notes.join('\n')).toContain('不阻断');
    expect(report.notes.join('\n')).toContain('降级路径');
  });
});

describe('报告渲染', () => {
  const report = runWireAcceptance({ target: 320 });

  it('Markdown 报告带表头、数字与阈值断言小节', () => {
    const markdown = renderWireAcceptanceMarkdown(report);
    expect(markdown).toContain(`\`${WIRE_CORPUS_ID}@${WIRE_CORPUS_VERSION}\``);
    expect(markdown).toContain(String(report.corpus.records));
    expect(markdown).toContain('结论：通过');
    expect(markdown).toContain('## ');
    expect(markdown).toContain('|');
    expect(markdown).toContain('P95');
    for (const key of WIRE_DEFECT_CLASSES) expect(markdown).toContain(WIRE_DEFECT_LABELS[key]);
  });

  it('未通过时报告直接写明未达成条数与原因', () => {
    const strict = runWireAcceptance({ target: 320, thresholds: { maxP95Ms: 0 } });
    const markdown = renderWireAcceptanceMarkdown(strict);
    expect(markdown).toContain('结论：未通过');
    expect(markdown).toContain('P95');
  });

  it('终端摘要含正确率、召回、P95 与自行放行计数', () => {
    const summary = summarizeWireAcceptance(report, [
      'data/bench/scale-acceptance.json',
      'docs/benchmarks/scale-acceptance.md',
    ]);
    expect(summary).toContain('判定正确率');
    expect(summary).toContain('缺项召回');
    expect(summary).toContain('P95');
    expect(summary).toContain('自行放行 0 条');
    expect(summary).toContain('结论：通过');
    expect(summary).toContain('data/bench/scale-acceptance.json');
  });
});

describe('追加到对照报告的摘要块', () => {
  const report = runWireAcceptance({ target: 320 });
  const digest = renderScaleAcceptanceDigest(report, 'benchmarks/scale-acceptance.md');

  it('摘要块带标记对、关键指标与报告链接', () => {
    expect(digest.startsWith(SCALE_SECTION_START)).toBe(true);
    expect(digest.trimEnd().endsWith(SCALE_SECTION_END)).toBe(true);
    expect(digest).toContain('## 附：真实报文规模验收摘要');
    expect(digest).toContain('判定正确率');
    expect(digest).toContain('结论：通过');
    expect(digest).toContain('./benchmarks/scale-acceptance.md');
    expect(digest).toContain('needHumanReview');
  });

  it('无标记对的文档直接追加到末尾', () => {
    const base = '# 门禁对照报告\n\n正文一节。\n';
    const merged = upsertScaleSection(base, digest);
    expect(merged.startsWith(base.trimEnd())).toBe(true);
    expect(merged).toContain(SCALE_SECTION_START);
    expect(merged.match(new RegExp(SCALE_SECTION_START, 'g'))).toHaveLength(1);
  });

  it('幂等：再写一次整段替换，不堆叠、不重复标记', () => {
    const once = upsertScaleSection('# 对照报告\n\n正文。\n', digest);
    const twice = upsertScaleSection(once, digest);
    expect(twice).toBe(once);
    expect(twice.match(new RegExp(SCALE_SECTION_START, 'g'))).toHaveLength(1);
    expect(twice.match(new RegExp(SCALE_SECTION_END, 'g'))).toHaveLength(1);
  });

  it('替换后仍保留标记对之后的手写小节', () => {
    const first = upsertScaleSection('# 对照报告\n\n正文。\n', digest);
    const withTail = `${first}\n## 后续人工补充\n\n保留我。\n`;
    const merged = upsertScaleSection(withTail, digest);
    expect(merged).toContain('## 后续人工补充');
    expect(merged).toContain('保留我。');
    expect(merged).not.toContain('判定正确率 100.00%｜判定正确率');
  });

  it('未通过时摘要直接写出未达成项', () => {
    const strict = runWireAcceptance({ target: 320, thresholds: { maxP95Ms: 0 } });
    const badDigest = renderScaleAcceptanceDigest(strict, 'benchmarks/scale-acceptance.md');
    expect(badDigest).toContain('结论：未通过');
    expect(badDigest).toContain('- 单条 P95');
  });
});