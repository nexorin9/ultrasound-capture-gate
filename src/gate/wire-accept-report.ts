/**
 * 规模验收报告的**纯渲染**：输入一份 `WireAcceptanceReport`，输出 Markdown。
 *
 * 单独成文件是为了让渲染可被单测覆盖，也为了让跑批脚本只负责「收集 → 渲染 → 落盘」。
 * 报告里凡是带口径判断的地方（为什么不阻断、覆盖到哪一层为止）都必须印出来，
 * 免得评审把「不阻断」当成漏检、把「跑了 320 条」当成「验证过 320 种现场情况」。
 */

import type { WireAcceptanceReport } from './wire-runner';
import { WIRE_DEFECT_LABELS } from './wire-corpus';

function pct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function ms(value: number): string {
  return `${value.toFixed(3)}ms`;
}

export function renderWireAcceptanceMarkdown(report: WireAcceptanceReport): string {
  const lines: string[] = [];

  lines.push('# 真实报文规模验收报告');
  lines.push('');
  lines.push(
    `> 语料 \`${report.corpus.id}@${report.corpus.version}\`｜` +
      `${report.corpus.records} 条成对 ORM^O01 / ORU^R01 报文字节｜` +
      `判定路径：字节解码 → HL7 解析 → 规则门禁 → 降级后处理`,
  );
  lines.push('');
  lines.push(
    report.passed
      ? '**结论：通过。** 下列阈值全部达成，未达成项见「阈值断言」小节的空列表。'
      : `**结论：未通过。** 未达成 ${report.failedChecks.length} 项，见「阈值断言」。`,
  );
  lines.push('');

  lines.push('## 1. 语料构成');
  lines.push('');
  lines.push('| 缺陷类别 | 说明 | 条数 | 占比 |');
  lines.push('| --- | --- | ---: | ---: |');
  for (const row of report.corpus.byDefectClass) {
    lines.push(
      `| \`${row.key}\` | ${row.label} | ${row.count} | ${pct(row.count / report.corpus.records)} |`,
    );
  }
  lines.push(
    `| **合计** | 脏数据占比 ${pct(report.corpus.dirtyRatio)} | ${report.corpus.records} | 100% |`,
  );
  lines.push('');
  lines.push('报文编码分布：');
  lines.push('');
  for (const row of report.corpus.byEncoding) {
    lines.push(`- \`${row.key}\`：${row.count} 条`);
  }
  lines.push('');

  lines.push('## 2. 判定质量');
  lines.push('');
  lines.push('| 指标 | 实测 | 口径 |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| 报文解析成功率 | ${pct(report.parseSuccessRate)} | ORM 与 ORU 均须解析成功并落到门禁输入 |`);
  lines.push(`| 判定正确率 | ${pct(report.decisionAccuracy)} | 逐条比对构造时写死的期望（状态 + 缺项 + 诊断） |`);
  lines.push(`| 缺项召回 | ${pct(report.missingRecall)} | 仅统计构造时注入了必填项缺失的用例 |`);
  lines.push(`| 与规则基线旁路一致率 | ${pct(report.wireVsBaselineAgreement)} | 同一用例不经报文直喂规则层，结论须完全一致 |`);
  lines.push(`| 单位/区间异常可见率 | ${pct(report.unitAnomalyVisibleRate)} | 越界或单位未折算须出现在 \`paramChecks\` 中（不阻断） |`);
  lines.push(`| 重复 OBX 诊断报出率 | ${pct(report.duplicateDiagnosticRate)} | 解析层须留下 \`HL7_DUPLICATE_OBX\` |`);
  lines.push(`| 编码不变性 | ${pct(report.encodingInvariance)} | ${report.encodingInvariancePairs} 对 gb18030 / utf-8 同内容孪生报文判定签名一致 |`);
  lines.push('');

  if (report.mismatches.length === 0) {
    lines.push('本轮无判定与期望不一致的用例。');
  } else {
    lines.push('### 与期望不一致的用例（最多列 20 条）');
    lines.push('');
    lines.push('| 用例 | 缺陷类别 | 编码 | 期望阻断 | 实际阻断 | 期望缺项 | 实际缺项 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const row of report.mismatches) {
      lines.push(
        `| ${row.caseId} | ${WIRE_DEFECT_LABELS[row.defectClass]} | \`${row.encoding}\` | ` +
          `${row.expectedBlocking ? '是' : '否'} | ${row.actualBlocking ? '是' : '否'} | ` +
          `${row.expectedMissingTags.join('、') || '—'} | ${row.actualMissingTags.join('、') || '—'} |`,
      );
    }
  }
  lines.push('');

  lines.push('## 3. 判定耗时');
  lines.push('');
  lines.push('单条耗时口径为「字节解码 → HL7 解析 → 规则门禁 → 降级后处理」的墙钟时间，含编码转换与诊断产出。');
  lines.push('');
  lines.push('| 分位 | 耗时 |');
  lines.push('| --- | ---: |');
  lines.push(`| P50 | ${ms(report.latency.p50)} |`);
  lines.push(`| P95 | ${ms(report.latency.p95)} |`);
  lines.push(`| 最大 | ${ms(report.latency.max)} |`);
  lines.push(`| 合计 | ${ms(report.latency.total)} |`);
  lines.push('');
  lines.push('| 缺陷类别 | P95 |');
  lines.push('| --- | ---: |');
  for (const row of report.latencyByDefectClass) {
    lines.push(`| ${WIRE_DEFECT_LABELS[row.key]} | ${ms(row.p95)} |`);
  }
  lines.push('');

  lines.push('## 4. 降级与放行');
  lines.push('');
  lines.push('| 指标 | 实测 |');
  lines.push('| --- | ---: |');
  lines.push(`| 走降级路径的判定数 | ${report.safety.degradedCases} / ${report.corpus.records} |`);
  lines.push(`| 需人工确认的判定数 | ${report.safety.needHumanReviewCases} / ${report.corpus.records} |`);
  lines.push(`| 自行放行到「已准入」 | ${report.safety.autoApproved} |`);
  lines.push(`| 最长 finding 文案 | ${report.safety.longestFindingMessage} 字 |`);
  lines.push('');

  lines.push('## 5. 阈值断言');
  lines.push('');
  lines.push('| 阈值 | 取值 |');
  lines.push('| --- | ---: |');
  lines.push(`| 最少语料条数 | ${report.thresholds.minRecords} |`);
  lines.push(`| 判定正确率下限 | ${report.thresholds.minDecisionAccuracy} |`);
  lines.push(`| 缺项召回下限 | ${report.thresholds.minMissingRecall} |`);
  lines.push(`| 与规则基线一致率下限 | ${report.thresholds.minBaselineAgreement} |`);
  lines.push(`| 编码不变性下限 | ${report.thresholds.minEncodingInvariance} |`);
  lines.push(`| 单条 P95 上限 | ${report.thresholds.maxP95Ms}ms |`);
  lines.push(`| 降级路径禁止自行放行 | ${report.thresholds.requireNoAutoApprove ? '是' : '否'} |`);
  lines.push(`| finding 文案长度上限 | ${report.thresholds.maxFindingMessageLength} 字 |`);
  lines.push('');
  if (report.failedChecks.length === 0) {
    lines.push('未达成项：无。');
  } else {
    lines.push('未达成项：');
    lines.push('');
    for (const check of report.failedChecks) lines.push(`- ${check}`);
  }
  lines.push('');

  lines.push('## 6. 口径与覆盖边界');
  lines.push('');
  for (const note of report.notes) lines.push(`- ${note}`);
  lines.push('');
  lines.push(
    '- 本轮覆盖的是「报文进 → 判定出」这一段。三键绑定、幂等去重与回写属另一条链路，' +
      '由入站持久化侧的单元测试覆盖，本报告不对其正确性作任何声明。',
  );
  lines.push(
    '- 语料是确定性构造的 `*-SCALE-*` 占位数据，不含患者可识别字段，' +
      '也不代表任何一家医院的真实报文分布；占比数字只用于说明本轮脏数据配比。',
  );
  lines.push('');
  lines.push('## 7. 与门禁对照报告的关系');
  lines.push('');
  lines.push(
    '「门禁对照」(`docs/benchmarks/gate-comparison.md`) 比的是**规则基线 vs 规则+模型判读**，' +
      '样例在 `RuleGateInput` 这一层构造；本报告比的是**判定链路自身判得对不对、有多快**，' +
      '样例是真实报文字节。两份报告的语料、时间窗口径与阈值互相独立，' +
      '因此数值不要求对齐，**放在一起看**才完整：前者说「该不该拦」，本报告说「拦得准不准、够不够快」。',
  );
  lines.push('');

  return `${lines.join('\n')}\n`;
}

export function summarizeWireAcceptance(report: WireAcceptanceReport, targets: readonly string[]): string {
  const lines = [
    `规模验收：语料 ${report.corpus.id}@${report.corpus.version}｜${report.corpus.records} 条报文字节（脏 ${pct(report.corpus.dirtyRatio)}）`,
    `  判定正确率 ${pct(report.decisionAccuracy)}｜缺项召回 ${pct(report.missingRecall)}｜与规则基线一致 ${pct(report.wireVsBaselineAgreement)}`,
    `  耗时 P50 ${ms(report.latency.p50)}｜P95 ${ms(report.latency.p95)}｜最大 ${ms(report.latency.max)}`,
    `  编码不变性 ${pct(report.encodingInvariance)}（${report.encodingInvariancePairs} 对）｜自行放行 ${report.safety.autoApproved} 条`,
  ];
  for (const check of report.failedChecks) lines.push(`  未达成：${check}`);
  lines.push(`  ${report.passed ? '结论：通过' : '结论：未通过'}`);
  lines.push(`  报告 ${targets.join(' ｜ ')}`);
  return `${lines.join('\n')}\n`;
}

/** 追加到对照报告里的标记对：整段替换，保证反复跑批不会把同一节堆成十几份。 */
export const SCALE_SECTION_START = '<!-- scale-acceptance:start -->';
export const SCALE_SECTION_END = '<!-- scale-acceptance:end -->';

/**
 * 写进「门禁对照报告」末尾的规模验收摘要。
 *
 * 刻意做成**摘要**而不是把整份报告复制过去：对照报告回答「该不该拦」，
 * 规模报告回答「拦得准不准、有多快」，数字各说各的表会互相污染口径。
 */
export function renderScaleAcceptanceDigest(report: WireAcceptanceReport, reportPath: string): string {
  const lines = [
    SCALE_SECTION_START,
    '## 附：真实报文规模验收摘要',
    '',
    `> 本节由 \`npm run scale:accept\` 自动写入，完整报告见 [${reportPath}](./${reportPath.replace(/^docs\//, '')})。`,
    `> 语料 \`${report.corpus.id}@${report.corpus.version}\`：${report.corpus.records} 条成对 ORM^O01 / ORU^R01 **报文字节**，脏 ${pct(report.corpus.dirtyRatio)}。`,
    '',
    '| 指标 | 实测 | 本报告阈值 |',
    '| --- | ---: | ---: |',
    `| 判定正确率 | ${pct(report.decisionAccuracy)} | ${report.thresholds.minDecisionAccuracy} |`,
    `| 缺项召回 | ${pct(report.missingRecall)} | ${report.thresholds.minMissingRecall} |`,
    `| 与规则基线一致率 | ${pct(report.wireVsBaselineAgreement)} | ${report.thresholds.minBaselineAgreement} |`,
    `| 编码不变性（${report.encodingInvariancePairs} 对） | ${pct(report.encodingInvariance)} | ${report.thresholds.minEncodingInvariance} |`,
    `| 单条耗时 P95 | ${ms(report.latency.p95)} | ≤ ${report.thresholds.maxP95Ms}ms |`,
    `| 降级路径自行放行 | ${report.safety.autoApproved} 条 | 0 条 |`,
    '',
    `**结论：${report.passed ? '通过' : `未通过（${report.failedChecks.length} 项未达成）`}。**`,
    '',
    ...(report.failedChecks.length === 0
      ? ['未达成项：无。', '']
      : ['未达成项：', '', ...report.failedChecks.map((check) => `- ${check}`), '']),
    '口径提醒：规模验收全程走降级路径（模型缺席），判定一律 `needHumanReview=true`，' +
      '不存在自动推进到「已准入」的情况；「越界参数/未知单位」只断言看得见（`paramChecks`），不断言拦得住。',
    SCALE_SECTION_END,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * 从已有对照报告里取出规模验收摘要段（含标记对），没有则返回 null。
 *
 * `npm run bench:gate` 会整篇重写对照报告，直接写会把 `npm run scale:accept`
 * 追加的这段冲掉；重写前先摘出来、再用 {@link upsertScaleSection} 贴回去，
 * 两份报告才不会互相打架。
 */
export function extractScaleSection(existing: string): string | null {
  const start = existing.indexOf(SCALE_SECTION_START);
  const end = existing.indexOf(SCALE_SECTION_END);
  if (start < 0 || end <= start) return null;
  return `${existing.slice(start, end + SCALE_SECTION_END.length).trimEnd()}\n`;
}

/** 幂等写入：标记对之间整段替换，尾部无标记对则追加；再跑一次结果不变。 */
export function upsertScaleSection(existing: string, digest: string): string {
  const start = existing.indexOf(SCALE_SECTION_START);
  const end = existing.indexOf(SCALE_SECTION_END);
  if (start >= 0 && end > start) {
    const head = existing.slice(0, start);
    const tail = existing.slice(end + SCALE_SECTION_END.length).replace(/^\n+/, '');
    return `${head}${digest.trimEnd()}\n${tail === '' ? '' : `\n${tail}`}`.replace(/\n*$/, '\n');
  }
  const head = existing.replace(/\s*$/, '');
  return `${head === '' ? '' : `${head}\n\n`}${digest.trimEnd()}\n`;
}
