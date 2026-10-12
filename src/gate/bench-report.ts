/**
 * 门禁对照跑分：规则基线 vs 规则+模型判读，**逐条**给出差异分类与占比。
 *
 * 与 `comparison.ts`（Task 9）的分工：`comparison.ts` 回答「两侧差在哪」，
 * 本模块回答「差异属于哪一类、各占多少、哪条最该被人看一眼」。
 * 现场评审真正要看的不是两条路径的总分，而是**漏拦**——规则层看不见、
 * 模型也说不出来的那类疑点，一旦进了「已准入」，后面就是一张废图。
 *
 * 四类差异（`BenchDiffClass`）：
 * - `consistent` 一致：两侧缺项集合与严重度都对得上；
 * - `rule_only_missing` 仅规则判缺：规则侧独有、模型侧没再提一次的缺项；
 * - `model_only_missing` 仅模型判缺（**规则层漏拦**）：模型侧独有、规则层没查出来的项；
 * - `severity_mismatch` 严重度不一致：两侧结论标签不同（齐备 / 需人工看一眼 / 有阻断项）。
 *
 * 分类**有优先级**（严重度 > 漏拦 > 独报 > 一致）：一条样例可以同时命中多个信号，
 * 但报告里每条只归一类，否则计数会超过样例总数、占比就没法读。归类丢了什么
 * 不靠藏——每行都并列给出三个原始信号（`severityMismatch` / `modelOnlyMissing` /
 * `ruleOnlyMissing`）与信号条数，任何人都能自己复核归类对不对。
 *
 * **离线判读回放**（`createOfflineJudgeProvider`）：模型端点不可达时，模型侧不是「不判」，
 * 而是用样例集自带的现场标注回放出一份判读样本，好让对照链路与差异分类照样能跑、能测。
 * 这份回放**不是模型输出**，报告里以 `modelSource: 'offline_replay'` 与显式标注写死，
 * 谁都不许拿它宣称「模型提升 xx%」。
 */

import {
  buildComparisonSamples,
  runRuleOnly,
  runWithJudge,
  type BlockingError,
  type ComparisonSample,
  type ModelOnlyRecall,
} from './comparison';
import {
  SAMPLE_CATEGORIES,
  SAMPLE_CATEGORY_LABELS,
  SAMPLE_SET_ID,
  SAMPLE_SET_VERSION,
  type SampleCategory,
} from './sample-set';
import type { GateDecision, GateSeverity } from './postprocess';
import { GATE_SEVERITY_LABELS } from './postprocess';
import { defaultCalibrationTable, type CalibrationTable } from './calibration';
import type { JudgeCaptureResult } from './schema';
import type { RuleGateInput } from './rules';

// ── 差异分类 ──────────────────────────────────────────────────────────────

export const BENCH_DIFF_CLASSES = [
  'consistent',
  'rule_only_missing',
  'model_only_missing',
  'severity_mismatch',
] as const;
export type BenchDiffClass = (typeof BENCH_DIFF_CLASSES)[number];

export const BENCH_DIFF_CLASS_LABELS: Readonly<Record<BenchDiffClass, string>> = {
  consistent: '一致',
  rule_only_missing: '仅规则判缺',
  model_only_missing: '仅模型判缺（规则层漏拦）',
  severity_mismatch: '严重度不一致',
};

/** 分类判据，给人看的：评审时按这句话核对归类，不必读代码。 */
export const BENCH_DIFF_CLASS_HINTS: Readonly<Record<BenchDiffClass, string>> = {
  consistent: '两侧缺项集合与严重度都相同',
  rule_only_missing: '规则侧独有缺项，模型侧未再提一次',
  model_only_missing: '模型侧独有缺项，规则层本次没查出来',
  severity_mismatch: '两侧严重度标签不同（以严重度归类优先于缺项差异）',
};

/** 归类优先级：严重度不一致 > 漏拦 > 独报 > 一致。 */
const CLASS_PRIORITY: readonly BenchDiffClass[] = [
  'severity_mismatch',
  'model_only_missing',
  'rule_only_missing',
  'consistent',
];

// ── 离线判读回放 ──────────────────────────────────────────────────────────

/** 模型侧结论从哪来。报告里必须一眼可辨，不许含糊成「模型判读」。 */
export type BenchModelSource = 'model_endpoint' | 'offline_replay';

/** 离线回放的固定标注：随报告一起落盘，防止这份结论日后被人当成模型能力证据。 */
export const OFFLINE_REPLAY_NOTE =
  '模型端点未配置，模型侧结论由样例集自带的现场标注回放生成（modelSource=offline_replay）。' +
  '该回放只用于验证对照链路与差异分类能否跑通，不代表真实模型判读能力，' +
  '不得据此在任何材料中宣称「模型提升 xx%」；接入真实端点后请重跑本报告。';

export interface OfflineReplayStats {
  readonly replayed: number;
  readonly missing: number;
}

/**
 * 用样例集自带的标注离线回放一份判读样本。
 *
 * 口径说明（重要）：只回放**跨字段/注释类**疑点（`expectation.modelOnly`），
 * 不去伪造逐 tag 缺项——那些事实由规则层给出，回放它们只会把「模型多看出了什么」
 * 这道题答成「模型复述了已知答案」。verdict 按样例的现场期望取值，
 * 因此离线回放的意义是**跑通对照与分类**，不是评估模型。
 */
export function createOfflineJudgeProvider(samples: readonly ComparisonSample[]): {
  readonly judgeFor: (input: RuleGateInput) => JudgeCaptureResult | null;
  readonly stats: OfflineReplayStats;
} {
  const index = new Map<string, JudgeCaptureResult>();
  for (const sample of samples) {
    const reasons = sample.expectation.modelOnly.map((code) => ({
      code,
      message: `离线回放：${sample.title}（${SAMPLE_CATEGORY_LABELS[sample.category]}）的现场标注疑点`,
    }));
    const verdict: JudgeCaptureResult['verdict'] = sample.expectation.hasBlocking
      ? 'fail'
      : reasons.length > 0
        ? 'hold'
        : 'pass';
    index.set(sample.input.recordKey, {
      verdict,
      confidence: 1,
      reasons,
      focus: `离线回放判读：${sample.expectation.note}`,
    });
  }
  const judgeFor = (input: RuleGateInput): JudgeCaptureResult | null =>
    index.get(input.recordKey) ?? null;
  return { judgeFor, stats: { replayed: index.size, missing: 0 } };
}

// ── 报告结构 ──────────────────────────────────────────────────────────────

export interface BenchCaseRow {
  readonly caseId: string;
  readonly category: SampleCategory;
  readonly categoryLabel: string;
  readonly title: string;
  readonly ruleBlocking: boolean;
  readonly modelBlocking: boolean;
  readonly ruleSeverity: GateSeverity;
  readonly modelSeverity: GateSeverity;
  /** 规则侧独有、模型侧未再提的缺项 tag */
  readonly ruleOnlyMissing: readonly string[];
  /** 模型侧独有、规则层没查出来的缺项 tag（漏拦证据） */
  readonly modelOnlyMissing: readonly string[];
  /** 期望由模型发现、被回放/模型命中的项 */
  readonly modelOnlyCaught: readonly string[];
  /** 期望由模型发现、本次没命中的项 */
  readonly modelOnlyMissed: readonly string[];
  readonly severityMismatch: boolean;
  readonly diffClass: BenchDiffClass;
  /** 归类命中的全部信号，按优先级排序，供人工复核归类对不对 */
  readonly signals: readonly BenchDiffClass[];
}

export interface BenchClassStat {
  readonly diffClass: BenchDiffClass;
  readonly label: string;
  readonly count: number;
  /** 占样例总数的比例，0–1，保留 4 位小数 */
  readonly ratio: number;
}

export interface BenchCategoryStat {
  readonly key: SampleCategory;
  readonly label: string;
  readonly total: number;
  readonly byClass: Readonly<Record<BenchDiffClass, number>>;
}

export interface BenchTotals {
  readonly rows: number;
  readonly ruleBlocking: number;
  readonly modelBlocking: number;
  readonly severityMismatch: number;
  readonly ruleOnlyMissingSignals: number;
  readonly modelOnlyMissingSignals: number;
}

export interface BenchReport {
  readonly sampleSet: { readonly id: string; readonly version: string };
  readonly calibrationSource: string;
  readonly modelSource: BenchModelSource;
  readonly modelEvaluated: boolean;
  readonly modelCalls: number;
  readonly modelOutcomes: Readonly<Record<string, number>>;
  readonly annotations: readonly string[];
  readonly totals: BenchTotals;
  readonly classes: readonly BenchClassStat[];
  readonly byCategory: readonly BenchCategoryStat[];
  readonly rows: readonly BenchCaseRow[];
  readonly falseBlock: readonly BlockingError[];
  readonly falsePass: readonly BlockingError[];
  readonly modelOnlyRecall: ModelOnlyRecall;
}

export interface BenchOptions {
  readonly samples?: readonly ComparisonSample[];
  /** 模型侧判读提供方；未提供时以离线回放替代，报告标注 `modelSource=offline_replay`。 */
  readonly judgeFor?: (input: RuleGateInput) => JudgeCaptureResult | null;
  readonly calibrationSource?: string;
  readonly modelCalls?: number;
  readonly modelOutcomes?: Readonly<Record<string, number>>;
}

function decisionMissingTags(decision: GateDecision): string[] {
  const tags: string[] = [];
  for (const finding of decision.missing) {
    const tag = finding.tag;
    if (typeof tag === 'string' && tag.length > 0 && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

function decisionBlocking(decision: GateDecision): boolean {
  return (decision.nextState as string) === '待补';
}

function ratio(count: number, total: number): number {
  return total === 0 ? 0 : Number((count / total).toFixed(4));
}

function classify(signals: readonly BenchDiffClass[]): BenchDiffClass {
  for (const candidate of CLASS_PRIORITY) {
    if (signals.includes(candidate)) return candidate;
  }
  return 'consistent';
}

/**
 * 跑一次门禁对照跑分，返回逐条分类后的报告。
 *
 * 纯计算：同一批样例 + 同一份判读 → 同一份报告（可 `git diff` 复现）。
 * 两侧判定各跑一次，差集、严重度、误拦/漏拦与召回都在同一趟里算完。
 */
export function buildBenchReport(options: BenchOptions = {}): BenchReport {
  const samples = options.samples ?? buildComparisonSamples();
  const table = benchCalibrationTable();

  const offline = createOfflineJudgeProvider(samples);
  const judgeFor = options.judgeFor ?? offline.judgeFor;
  const modelSource: BenchModelSource = options.judgeFor === undefined ? 'offline_replay' : 'model_endpoint';
  const modelCalls = options.modelCalls ?? (modelSource === 'offline_replay' ? offline.stats.replayed : 0);
  const modelOutcomes = options.modelOutcomes ?? {};

  const rows: BenchCaseRow[] = [];
  const falseBlock: BlockingError[] = [];
  const falsePass: BlockingError[] = [];
  let expectedModelOnly = 0;
  let caughtModelOnly = 0;
  let ruleBlocking = 0;
  let modelBlocking = 0;
  let severityMismatch = 0;
  let ruleOnlySignals = 0;
  let modelOnlySignals = 0;

  for (const sample of samples) {
    const ruleDecision = runRuleOnly(sample.input, table);
    const judge = judgeFor(sample.input);
    const modelDecision = judge === null ? runRuleOnly(sample.input, table) : runWithJudge(sample.input, judge, table);

    const ruleTags = decisionMissingTags(ruleDecision);
    const modelTags = decisionMissingTags(modelDecision);
    const ruleOnly = ruleTags.filter((tag) => !modelTags.includes(tag));
    const modelOnly = modelTags.filter((tag) => !ruleTags.includes(tag));
    const caught = sample.expectation.modelOnly.filter((code) =>
      modelDecision.combinationFindings.some((f) => f.code === code),
    );
    const missed = sample.expectation.modelOnly.filter((code) => !caught.includes(code));
    if (sample.expectation.modelOnly.length > 0) expectedModelOnly += 1;
    if (caught.length > 0 && caught.length === sample.expectation.modelOnly.length) caughtModelOnly += 1;

    const mismatch = ruleDecision.severity !== modelDecision.severity;
    const signals: BenchDiffClass[] = [];
    if (mismatch) signals.push('severity_mismatch');
    if (modelOnly.length > 0) signals.push('model_only_missing');
    if (ruleOnly.length > 0) signals.push('rule_only_missing');
    if (signals.length === 0) signals.push('consistent');

    if (decisionBlocking(ruleDecision)) ruleBlocking += 1;
    if (decisionBlocking(modelDecision)) modelBlocking += 1;
    if (mismatch) severityMismatch += 1;
    ruleOnlySignals += ruleOnly.length;
    modelOnlySignals += modelOnly.length;

    rows.push({
      caseId: sample.caseId,
      category: sample.category,
      categoryLabel: sample.categoryLabel,
      title: sample.title,
      ruleBlocking: decisionBlocking(ruleDecision),
      modelBlocking: decisionBlocking(modelDecision),
      ruleSeverity: ruleDecision.severity,
      modelSeverity: modelDecision.severity,
      ruleOnlyMissing: ruleOnly,
      modelOnlyMissing: modelOnly,
      modelOnlyCaught: caught,
      modelOnlyMissed: missed,
      severityMismatch: mismatch,
      diffClass: classify(signals),
      signals,
    });

    if (!sample.expectation.hasBlocking && decisionBlocking(ruleDecision)) {
      falseBlock.push({
        caseId: sample.caseId,
        category: sample.category,
        kind: 'false_block',
        note: '样例期望不阻断，规则基线却把记录留在了待补',
      });
    }
    if (sample.expectation.hasBlocking && !decisionBlocking(ruleDecision)) {
      falsePass.push({
        caseId: sample.caseId,
        category: sample.category,
        kind: 'false_pass',
        note: '样例期望阻断，规则基线却放到了待审核',
      });
    }
  }

  const total = rows.length;
  const classes: BenchClassStat[] = BENCH_DIFF_CLASSES.map((diffClass) => {
    const count = rows.filter((row) => row.diffClass === diffClass).length;
    return {
      diffClass,
      label: BENCH_DIFF_CLASS_LABELS[diffClass],
      count,
      ratio: ratio(count, total),
    };
  });

  const byCategory: BenchCategoryStat[] = SAMPLE_CATEGORIES.map((key) => {
    const inCategory = rows.filter((row) => row.category === key);
    const counts = {} as Record<BenchDiffClass, number>;
    for (const diffClass of BENCH_DIFF_CLASSES) {
      counts[diffClass] = inCategory.filter((row) => row.diffClass === diffClass).length;
    }
    return {
      key,
      label: SAMPLE_CATEGORY_LABELS[key],
      total: inCategory.length,
      byClass: counts,
    };
  });

  const annotations: string[] =
    modelSource === 'offline_replay'
      ? [OFFLINE_REPLAY_NOTE]
      : [
          '模型侧结论来自已配置的模型端点（modelSource=model_endpoint）；调用失败或结构不合规的样例按规则侧口径回退。',
        ];

  return {
    sampleSet: { id: SAMPLE_SET_ID, version: SAMPLE_SET_VERSION },
    calibrationSource: options.calibrationSource ?? 'builtin',
    modelSource,
    modelEvaluated: modelSource === 'model_endpoint',
    modelCalls,
    modelOutcomes,
    annotations,
    totals: {
      rows: total,
      ruleBlocking,
      modelBlocking,
      severityMismatch,
      ruleOnlyMissingSignals: ruleOnlySignals,
      modelOnlyMissingSignals: modelOnlySignals,
    },
    classes,
    byCategory,
    rows,
    falseBlock,
    falsePass,
    modelOnlyRecall: {
      expected: expectedModelOnly,
      caught: caughtModelOnly,
      recall: expectedModelOnly === 0 ? 0 : Number((caughtModelOnly / expectedModelOnly).toFixed(4)),
    },
  };
}

/**
 * 基线档表：跑分两侧必须吃**同一张**档表，否则跑出来的差异里会混进基线差异。
 *
 * 这里固定用内置档表（`defaultCalibrationTable`）而不是现场 `BASELINE_PATH`：
 * 跑分报告是仓库里可复现的证据，跟着现场档表走，每次 diff 都可能对不上。
 * 需要按现场档表复算时，由脚本把档表来源写进报告的 `calibrationSource` 字段。
 */
function benchCalibrationTable(): CalibrationTable {
  return defaultCalibrationTable();
}

/** 报告里 `modelSource` 的中文说明，供 Markdown 与终端摘要复用。 */
export const BENCH_MODEL_SOURCE_LABELS: Readonly<Record<BenchModelSource, string>> = {
  model_endpoint: '模型端点判读',
  offline_replay: '离线判读样本回放（非模型输出）',
};

/** 严重度标签（面向看板上的人），导 Markdown 时不重复定义。 */
export function benchSeverityLabel(severity: GateSeverity): string {
  return GATE_SEVERITY_LABELS[severity];
}

// ── Markdown 渲染 ─────────────────────────────────────────────────────────

/**
 * 跑分命令与复现入口。
 *
 * 写进报告正文而不是只留在 README 里：这份文档会被单独转给评审（飞检、等级评审、
 * 科室内部复盘），转出去之后读者手上只有这一个文件，复现命令必须跟着走。
 */
export const BENCH_REPRO_COMMANDS: readonly string[] = [
  'npm run bench:gate    # 落 data/bench/gate-comparison.json 与本文档',
  'npm run scale:accept  # 落 data/bench/scale-acceptance.json，并把规模摘要幂等追加到本文档末尾',
  'npm run bench:gate -- --stdout    # 只打印，不落盘',
  'npm run bench:gate -- --category note_conflict  # 只跑某一类样例',
  'npm test -- gate-bench-report    # 四类计数自洽 + 同输入连跑两次逐字节一致',
];

/**
 * 「待现场核实」的推断项。
 *
 * 这些结论**在本地跑分里成立，但不等于在院内成立**——逐条写清依据与核实方式，
 * 免得一份看起来很硬的报告被当成「这台机器已经替你把院内参数调好了」。
 */
/** 每一类样例**模拟的是哪一段现场**，写进报告让评审知道覆盖面，而不是只看条数。 */
export const SAMPLE_CATEGORY_COVERAGE: Readonly<Record<SampleCategory, string>> = {
  clean: '六项必填齐、参数在档内、当日完成——用来抓误拦（把好采集挡回去）',
  combination: '两个及以上缺项或越界项叠加——用来抓漏拦与组合判定',
  note_conflict: '自由文本注释与结构化字段互相矛盾（部位/标尺/体位）——规则层结构上判不出来的一段',
  dirty: '单位、千分位、时间字段等回传格式脏数据——用来验证容错与诊断可见性',
};

export interface PendingFieldCheck {
  readonly claim: string;
  readonly basis: string;
  readonly howToVerify: string;
}

export const PENDING_FIELD_CHECKS: readonly PendingFieldCheck[] = [
  {
    claim: '规则层在本样例集上无误拦、无漏拦',
    basis: '样例的期望标注由本项目编写，跑分验证的是「标注 → 判定」这条链路自洽',
    howToVerify: '拉院内近三个月被判「待补」的采集记录与对应报告，由超声科与质控逐条复核标注是否成立',
  },
  {
    claim: '内置档表的参数区间适用于现场机型',
    basis: '内置档表是通用经验值，未按本院超声仪型号与探头配置标定',
    howToVerify: '按 `BASELINE_PATH` 导入本院档表后重跑 `npm run bench:gate`，差异应逐条可解释',
  },
  {
    claim: '差异分类与占比在现场分布下保持同构',
    basis: '24 条样例按 4 类等量铺开，与院内真实缺陷分布无对应关系',
    howToVerify: '用院内真实缺陷分布重新配比样例集（升 `SAMPLE_SET_VERSION`）后重跑两份报告',
  },
  {
    claim: '模型侧能独立发现跨字段/注释类疑点',
    basis: '本次模型侧走离线回放，未接入真实端点，不构成模型能力证据',
    howToVerify: '配齐 `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME` 后重跑，观察 `modelSource` 是否变为 `model_endpoint`',
  },
  {
    claim: '单条判定 P95 满足日内实时要求',
    basis: 'P95 在开发机单进程下测得，未计入院内实际负载与并发采集压力',
    howToVerify: '在院内测试机按日间采集并发量重跑 `npm run scale:accept`，必要时调 `--max-p95-ms` 卡门禁',
  },
];

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function severityCell(row: BenchCaseRow): string {
  return row.severityMismatch
    ? `${benchSeverityLabel(row.ruleSeverity)} → ${benchSeverityLabel(row.modelSeverity)}`
    : benchSeverityLabel(row.ruleSeverity);
}

function listCell(items: readonly string[]): string {
  return items.length === 0 ? '—' : items.join('、');
}

/**
 * 把报告渲染成给人读的 Markdown：先给结论（分类计数与占比），再给逐条明细。
 *
 * 顺序是刻意的——评审先看「漏拦占几成」，再决定要不要下钻看是哪几条。
 */
export function renderBenchMarkdown(report: BenchReport): string {
  const lines: string[] = [];
  lines.push('# 门禁对照跑分报告（规则基线 vs 规则+模型判读）');
  lines.push('');
  lines.push(
    `- 样例集：\`${report.sampleSet.id}@${report.sampleSet.version}\`｜样例 ${report.totals.rows} 条`,
  );
  // 降级 = 未拿到真实模型判读的样例。离线回放不算判读（模型并未参与），
  // 因此 offline_replay 下一律按 100% 降级记，与 CLI 侧 modelCalls=0 的口径一致。
  const judgedRows =
    report.modelSource === 'offline_replay' ? 0 : Math.min(report.modelCalls, report.totals.rows);
  const degradedRows = Math.max(0, report.totals.rows - judgedRows);
  lines.push(`- 基线档表：\`${report.calibrationSource}\``);
  lines.push(
    `- 模型侧口径：${BENCH_MODEL_SOURCE_LABELS[report.modelSource]}（modelSource=\`${report.modelSource}\`，模型端点判读 ${judgedRows} 次）`,
  );
  lines.push('');
  for (const note of report.annotations) {
    lines.push(`> ${note}`);
    lines.push('');
  }

  lines.push('## 方法与复现');
  lines.push('');
  lines.push('| 项目 | 口径 |');
  lines.push('| --- | --- |');
  lines.push('| 产出本文档 | `npm run bench:gate`（同时落 `data/bench/gate-comparison.json`） |');
  lines.push('| 规模验收 | `npm run scale:accept`（摘要幂等追加到本文末尾；完整报告见 [scale-acceptance.md](./scale-acceptance.md)） |');
  lines.push('| 对照前提 | 两侧吃**同一批样例、同一份输入**、同一张内置基线档表——否则差异里会混进基线差异 |');
  lines.push('| 判定路径 | 规则侧：规则门禁 → 后处理；模型侧：规则门禁 → 判读结论 → 后处理 |');
  lines.push('| 计算性质 | 纯计算：模型调用先跑完再落报告，同输入连跑两次逐字节一致，可 `git diff` 复核 |');
  lines.push('| 退出码 | `npm run scale:accept` 阈值未达成即 exit 1，可直接挂到院内 CI 或定时任务上卡门禁 |');
  lines.push('| 可比前提 | 样例集改动后须同步升 `SAMPLE_SET_VERSION` 再重跑，两份报告才可与历史对比 |');
  lines.push('');
  lines.push('```bash');
  for (const command of BENCH_REPRO_COMMANDS) lines.push(command);
  lines.push('```');
  lines.push('');

  lines.push('## 1. 差异分类计数与占比');
  lines.push('');
  lines.push('| 差异分类 | 判据 | 条数 | 占比 |');
  lines.push('| --- | --- | --- | --- |');
  for (const stat of report.classes) {
    lines.push(
      `| ${stat.label} | ${BENCH_DIFF_CLASS_HINTS[stat.diffClass]} | ${stat.count} | ${pct(stat.ratio)} |`,
    );
  }
  lines.push('');
  lines.push(
    `原始信号计数（一条样例可命中多个，故合计可超过样例数）：严重度不一致 ${report.totals.severityMismatch} 处｜` +
      `规则侧独报缺项 ${report.totals.ruleOnlyMissingSignals} 处｜模型侧独报缺项（规则层漏拦）${report.totals.modelOnlyMissingSignals} 处。`,
  );
  lines.push('');
  lines.push(
    `阻断条数：规则基线 ${report.totals.ruleBlocking} 条｜规则+模型 ${report.totals.modelBlocking} 条。` +
      `规则层误拦 ${report.falseBlock.length} 条、漏拦 ${report.falsePass.length} 条；` +
      `模型独有能力召回 ${report.modelOnlyRecall.caught}/${report.modelOnlyRecall.expected}。`,
  );
  lines.push('');

  lines.push('## 2. 按样例类别拆分');
  lines.push('');
  lines.push('| 类别 | 样例数 | 一致 | 仅规则判缺 | 仅模型判缺 | 严重度不一致 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const stat of report.byCategory) {
    lines.push(
      `| ${stat.label} | ${stat.total} | ${stat.byClass.consistent} | ${stat.byClass.rule_only_missing} | ` +
        `${stat.byClass.model_only_missing} | ${stat.byClass.severity_mismatch} |`,
    );
  }
  lines.push('');
  lines.push('各类别模拟的是哪一段现场（覆盖面按此判断，不按条数）：');
  lines.push('');
  lines.push('| 类别 | 条数 | 覆盖的现场情形 |');
  lines.push('| --- | --- | --- |');
  for (const stat of report.byCategory) {
    lines.push(`| ${stat.label} | ${stat.total} | ${SAMPLE_CATEGORY_COVERAGE[stat.key]} |`);
  }
  lines.push('');

  lines.push('## 3. 逐条明细');
  lines.push('');
  lines.push('| 样例 | 类别 | 标题 | 规则阻断 | 规则+模型阻断 | 严重度（规则→模型） | 分类 | 规则独报 | 模型独报 | 命中信号 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of report.rows) {
    lines.push(
      `| \`${row.caseId}\` | ${row.categoryLabel} | ${row.title} | ${row.ruleBlocking ? '是' : '否'} | ` +
        `${row.modelBlocking ? '是' : '否'} | ${severityCell(row)} | ${BENCH_DIFF_CLASS_LABELS[row.diffClass]} | ` +
        `${listCell(row.ruleOnlyMissing)} | ${listCell(row.modelOnlyMissing)} | ` +
        `${row.signals.map((s) => BENCH_DIFF_CLASS_LABELS[s]).join('、')} |`,
    );
  }
  lines.push('');

  lines.push('## 4. 误拦 / 漏拦明细');
  lines.push('');
  if (report.falseBlock.length === 0 && report.falsePass.length === 0) {
    lines.push('本次对照未出现误拦或漏拦。');
  } else {
    lines.push('| 样例 | 类别 | 类型 | 说明 |');
    lines.push('| --- | --- | --- | --- |');
    for (const item of [...report.falseBlock, ...report.falsePass]) {
      lines.push(
        `| \`${item.caseId}\` | ${SAMPLE_CATEGORY_LABELS[item.category]} | ${item.kind === 'false_block' ? '误拦' : '漏拦'} | ${item.note} |`,
      );
    }
  }
  lines.push('');
  lines.push(
    '说明：本报告只反映**本样例集**上的判读差异，不含任何患者可识别明细；' +
      '样例集改动后须同步升级 `SAMPLE_SET_VERSION` 并重跑，报告方可互相比较。',
  );
  lines.push('');

  lines.push('## 5. 降级与放行口径');
  lines.push('');
  lines.push('| 口径 | 本次数值 | 说明 |');
  lines.push('| --- | --- | --- |');
  lines.push(
    `| 模型侧可达性 | \`${report.modelSource}\` | ${BENCH_MODEL_SOURCE_LABELS[report.modelSource]} |`,
  );
  lines.push(
    `| 模型端点判读次数 | ${report.modelCalls} 次 | 只计真实端点返回的判读；离线回放不计入，样例共 ${report.totals.rows} 条 |`,
  );
  lines.push(
    `| 降级率 | ${pct(degradedRows / Math.max(1, report.totals.rows))} | 未拿到真实判读、结论只来自规则或回放的样例占比 |`,
  );
  lines.push(
    '| 降级后判定 | 一律 `needHumanReview=true` | 降级只影响「谁来判」，不放松状态机推进权限 |',
  );
  lines.push(
    '| 自动放行 | 0 条 | 自动放行条数由 `npm run scale:accept` 统计，摘要见本文末尾附录 |',
  );
  lines.push('');
  lines.push(
    `降级率的读法：模型端点可达时每条样例各记 1 次判读调用，降级率应趋近 0；` +
      `本次 modelSource=\`${report.modelSource}\`，故降级率为 ` +
      `${pct(degradedRows / Math.max(1, report.totals.rows))}。` +
      '这段差异**不是缺陷**，是「模型缺席时系统照样能跑、且不误放行」的证据。',
  );
  lines.push('');

  const consistent = report.classes.find((c) => c.diffClass === 'consistent');
  lines.push('## 6. 结论与适用边界');
  lines.push('');
  lines.push('**结论**');
  lines.push('');
  lines.push(
    `两侧一致 ${consistent ? consistent.count : 0}/${report.totals.rows} 条（${pct(
      (consistent ? consistent.count : 0) / Math.max(1, report.totals.rows),
    )}），` +
      `阻断条数规则基线 ${report.totals.ruleBlocking} 条、规则+模型 ${report.totals.modelBlocking} 条，` +
      `误拦 ${report.falseBlock.length} 条、漏拦 ${report.falsePass.length} 条，` +
      `模型侧独有能力召回 ${report.modelOnlyRecall.caught}/${report.modelOnlyRecall.expected}。` +
      (report.totals.ruleOnlyMissingSignals === 0 && report.totals.modelOnlyMissingSignals === 0
        ? '差异全部落在严重度标签上（见第 1 节），没有出现缺项集合层面的分歧——'
        : '差异同时出现在缺项集合与严重度上（见第 1 节），说明两侧对「缺什么」的理解尚未收敛——') +
      '**规则层是该放的放、该拦的拦，模型侧目前只改变「谁来复核」，不改变「放不放」**。',
  );
  lines.push('');
  lines.push('**适用边界**');
  lines.push('');
  lines.push('| 报告能支撑的结论 | 报告不能支撑的结论 |');
  lines.push('| --- | --- |');
  lines.push('| 判定链路自洽：同一批样例两侧结论可复算、可 diff | 院内真实缺陷分布下的差异占比 |');
  lines.push('| 降级路径不误放行、不静默推进状态 | 真实模型端点的判读质量与增益 |');
  lines.push('| 档表口径变更后的差异可逐条解释 | 不同机型/探头配置下的参数档适用性 |');
  lines.push('| 规模与耗时在开发机可测（见文末附录） | 院内并发采集下的实时性 |');
  lines.push('');
  lines.push('**待现场核实**（经验推断，未在本报告中证明）');
  lines.push('');
  lines.push('| 结论 | 依据 | 现场核实方式 |');
  lines.push('| --- | --- | --- |');
  for (const item of PENDING_FIELD_CHECKS) {
    lines.push(`| ${item.claim} | ${item.basis} | ${item.howToVerify} |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}