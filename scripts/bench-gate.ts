#!/usr/bin/env tsx
/**
 * 门禁对照跑分：规则基线 vs 规则+模型判读，一条命令出差异报告。
 *
 *   npm run bench:gate                                # 落 data/bench/gate-comparison.json + docs/benchmarks/gate-comparison.md
 *   npm run bench:gate -- --offline                    # 强制离线判读回放（不等模型端点）
 *   npm run bench:gate -- --stdout                     # 只打印 Markdown，不落盘
 *   npm run bench:gate -- --category note_conflict      # 只跑某一类样例
 *   npm run bench:gate -- --md docs/benchmarks/x.md     # 换 Markdown 输出路径
 *
 * 与 `npm run compare:gate` 的分工：那一条出的是「两侧差在哪」的原始对照（Task 9），
 * 这一条在此之上再判一层**差异属于哪一类**（一致 / 仅规则判缺 / 仅模型判缺·规则层漏拦 /
 * 严重度不一致）并统计占比，写进 docs 供评审逐条下钻。
 *
 * 重写 Markdown 时会**保留**上一轮 `npm run scale:accept` 追加的规模验收摘要，
 * 两份报告始终是同一份可交付文档。
 *
 * 模型侧口径两条，按可用性自动选，报告里必写明走的是哪条：
 * 1. `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME` 配齐 → 真调院内推理端点，
 *    `modelSource=model_endpoint`，逐条记录调用结果；
 * 2. 未配置或全部失败 → 用样例集自带标注离线回放一份判读样本，
 *    `modelSource=offline_replay`，报告头部打印标注：它只证明对照链路能跑，
 *    不代表模型能力。**不编造判读**，也不用它宣称提升。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { loadConfig } from '../src/config';
import { loadCalibrationTable } from '../src/gate/baseline-file';
import { ModelGateway } from '../src/gate/model-gateway';
import type { JudgeCaptureResult } from '../src/gate/schema';
import { evaluateRuleGate, type RuleGateInput } from '../src/gate/rules';
import { buildComparisonSamples, type ComparisonSample } from '../src/gate/comparison';
import {
  BENCH_MODEL_SOURCE_LABELS,
  buildBenchReport,
  renderBenchMarkdown,
  type BenchReport,
} from '../src/gate/bench-report';
import type { SampleCategory } from '../src/gate/sample-set';
import { extractScaleSection, upsertScaleSection } from '../src/gate/wire-accept-report';

interface CliOptions {
  readonly outFile: string;
  readonly mdFile: string;
  readonly stdout: boolean;
  readonly offline: boolean;
  readonly category: SampleCategory | null;
}

const USAGE = `用法：npm run bench:gate -- [选项]

选项：
  --out <file>       报告 JSON 输出路径（默认 data/bench/gate-comparison.json）
  --md <file>        报告 Markdown 输出路径（默认 docs/benchmarks/gate-comparison.md）
  --offline          强制离线判读回放，不调用模型端点
  --stdout           把 Markdown 打到标准输出，不落盘
  --category <k>     只跑某一类样例（clean / combination / note_conflict / dirty）
  -h, --help         显示本帮助

环境变量：
  MODEL_BASE_URL / MODEL_API_KEY / MODEL_NAME / MODEL_TIMEOUT_MS   模型端点（不配即走离线回放）
  BASELINE_PATH                                                     基线档表（仅用于标注报告来源）`;

function parseArgs(argv: readonly string[]): CliOptions {
  let outFile = 'data/bench/gate-comparison.json';
  let mdFile = 'docs/benchmarks/gate-comparison.md';
  let stdout = false;
  let offline = false;
  let category: SampleCategory | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--out' || arg === '-o') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--out 后面要跟文件路径');
      outFile = value;
      i += 1;
    } else if (arg.startsWith('--out=')) {
      outFile = arg.slice('--out='.length);
    } else if (arg === '--md') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--md 后面要跟文件路径');
      mdFile = value;
      i += 1;
    } else if (arg.startsWith('--md=')) {
      mdFile = arg.slice('--md='.length);
    } else if (arg === '--offline') {
      offline = true;
    } else if (arg === '--stdout') {
      stdout = true;
    } else if (arg === '--category') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--category 后面要跟类别名');
      category = value as SampleCategory;
      i += 1;
    } else if (arg.startsWith('--category=')) {
      category = arg.slice('--category='.length) as SampleCategory;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`不认识的参数：${arg}\n${USAGE}`);
    }
  }
  return { outFile, mdFile, stdout, offline, category };
}

interface ModelRun {
  readonly judgeFor: ((input: RuleGateInput) => JudgeCaptureResult | null) | undefined;
  readonly modelCalls: number;
  readonly modelOutcomes: Readonly<Record<string, number>>;
  readonly source: 'model_endpoint' | 'offline_replay';
}

/**
 * 先把模型判读一次性跑完，再交给报告函数做纯计算。
 *
 * 与 Task 9 的 `collect` 同一个理由：报告要能被 `git diff` 出可复现结果，
 * 网络抖动不能夹在计算过程里。
 */
async function collectModel(
  samples: readonly ComparisonSample[],
  options: CliOptions,
): Promise<ModelRun> {
  if (options.offline) {
    return { judgeFor: undefined, modelCalls: 0, modelOutcomes: {}, source: 'offline_replay' };
  }
  const { table } = loadCalibrationTable();
  const config = loadConfig(process.env, { strict: false });
  const gateway = new ModelGateway({ config });
  if (!gateway.isConfigured()) {
    return { judgeFor: undefined, modelCalls: 0, modelOutcomes: {}, source: 'offline_replay' };
  }

  const judgments = new Map<string, JudgeCaptureResult>();
  const outcomes: Record<string, number> = {};
  for (const sample of samples) {
    const result = await gateway.judgeCapture(evaluateRuleGate(sample.input, table));
    if (result.ok) {
      judgments.set(sample.input.recordKey, result.value);
    } else {
      outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1;
    }
  }
  // 一条都没判回来时退回离线回放，而不是让两侧同为降级——报告里必须写明走的哪条口径。
  if (judgments.size === 0) {
    return {
      judgeFor: undefined,
      modelCalls: 0,
      modelOutcomes: outcomes,
      source: 'offline_replay',
    };
  }
  return {
    judgeFor: (input: RuleGateInput): JudgeCaptureResult | null =>
      judgments.get(input.recordKey) ?? null,
    modelCalls: judgments.size,
    modelOutcomes: outcomes,
    source: 'model_endpoint',
  };
}

function summarize(report: BenchReport, targets: readonly string[]): string {
  const lines = [
    `门禁对照：样例集 ${report.sampleSet.id}@${report.sampleSet.version}｜样例 ${report.totals.rows} 条`,
    `  模型侧口径：${BENCH_MODEL_SOURCE_LABELS[report.modelSource]}（判读 ${report.modelCalls} 次）`,
    `  阻断：规则基线 ${report.totals.ruleBlocking} 条｜规则+模型 ${report.totals.modelBlocking} 条`,
  ];
  for (const stat of report.classes) {
    lines.push(
      `  ${stat.label.padEnd(20, '　')} ${String(stat.count).padStart(3)} 条｜${(stat.ratio * 100).toFixed(1)}%`,
    );
  }
  lines.push(
    `  误拦 ${report.falseBlock.length} 条｜漏拦 ${report.falsePass.length} 条｜` +
      `模型独有能力召回 ${report.modelOnlyRecall.caught}/${report.modelOnlyRecall.expected}`,
  );
  for (const note of report.annotations) lines.push(`  说明：${note}`);
  lines.push(`  报告 ${targets.join(' ｜ ')}`);
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const all = buildComparisonSamples();
  const samples = options.category === null ? all : all.filter((s) => s.category === options.category);
  if (samples.length === 0) {
    process.stderr.write(`没有属于 ${String(options.category)} 的样例\n`);
    process.exit(2);
  }

  const model = await collectModel(samples, options);
  const { path: calibrationPath } = loadCalibrationTable();
  const report = buildBenchReport({
    samples,
    judgeFor: model.judgeFor,
    modelCalls: model.modelCalls,
    modelOutcomes: model.modelOutcomes,
    calibrationSource: calibrationPath ?? 'builtin',
  });
  const markdown = renderBenchMarkdown(report);

  if (options.stdout) {
    process.stdout.write(markdown);
    return;
  }

  const jsonTarget = resolve(options.outFile);
  const mdTarget = resolve(options.mdFile);
  mkdirSync(dirname(jsonTarget), { recursive: true });
  mkdirSync(dirname(mdTarget), { recursive: true });
  // 重写前先把上一轮 scale:accept 追加的规模摘要摘出来，等写完再贴回去——
  // 否则每跑一次 bench:gate 就会把对照与规模两份报告的合并产物掐掉一截。
  const previous = existsSync(mdTarget) ? readFileSync(mdTarget, 'utf8') : '';
  const carried = extractScaleSection(previous);
  const mdText = carried === null ? markdown : upsertScaleSection(markdown, carried);
  writeFileSync(jsonTarget, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(mdTarget, mdText, 'utf8');
  process.stdout.write(summarize(report, [jsonTarget, mdTarget]));
}

main().catch((error: unknown) => {
  process.stderr.write(`门禁跑分失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});