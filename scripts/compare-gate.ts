#!/usr/bin/env tsx
/**
 * 规则基线 vs 规则+模型判读 —— 一条命令产出差异报告。
 *
 *   npm run compare:gate                       # 落 data/bench/rule-vs-model.json
 *   npm run compare:gate -- --stdout           # 只打印，不落盘
 *   npm run compare:gate -- --out data/bench   # 换目录
 *   npm run compare:gate -- --category clean   # 只跑某一类样例
 *
 * 两条路径吃的是**同一批样例、同一份输入**（对照的唯一前提）。规则侧永远走确定性规则层；
 * 模型侧只有在 `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME` 配齐时才真的去调院内推理
 * 端点。未配置时不编造判读：报告里写 `modelEvaluated:false`，差异恒为空，并在摘要里点明
 * 「模型未参与，本次对照只证明了规则侧自身的误拦/漏拦」。这条比凑一张好看的对比表重要得多
 * —— 拿占位判读编出来的「模型提升 xx%」是会误导评审的假账。
 *
 * 环境变量：
 *   MODEL_BASE_URL / MODEL_API_KEY / MODEL_NAME / MODEL_TIMEOUT_MS   模型端点（不配即降级）
 *   BASELINE_PATH                                                    基线档表；未设或 builtin 时用内置档
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { loadConfig } from '../src/config';
import { loadCalibrationTable } from '../src/gate/baseline-file';
import { ModelGateway } from '../src/gate/model-gateway';
import type { JudgeCaptureResult } from '../src/gate/schema';
import { evaluateRuleGate, type RuleGateInput } from '../src/gate/rules';
import {
  buildComparisonSamples,
  compareGateSides,
  type ComparisonReport,
  type ComparisonSample,
} from '../src/gate/comparison';
import { runScaleAcceptance, type ScaleAcceptanceReport } from '../src/gate/scale-acceptance';
import type { SampleCategory } from '../src/gate/sample-set';

interface CliOptions {
  readonly outFile: string;
  readonly stdout: boolean;
  readonly category: SampleCategory | null;
  readonly withScale: boolean;
}

const USAGE = `用法：npm run compare:gate -- [选项]

选项：
  --out <file>     报告输出路径（默认 data/bench/rule-vs-model.json）
  --stdout         把 JSON 打到标准输出，不落盘
  --category <k>   只跑某一类样例（clean / combination / note_conflict / dirty）
  --no-scale       跳过几百条记录的规模验收（默认一并跑）
  -h, --help       显示本帮助`;

function parseArgs(argv: readonly string[]): CliOptions {
  let outFile = 'data/bench/rule-vs-model.json';
  let stdout = false;
  let category: SampleCategory | null = null;
  let withScale = true;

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
    } else if (arg === '--stdout') {
      stdout = true;
    } else if (arg === '--category') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--category 后面要跟类别名');
      category = value as SampleCategory;
      i += 1;
    } else if (arg.startsWith('--category=')) {
      category = arg.slice('--category='.length) as SampleCategory;
    } else if (arg === '--no-scale') {
      withScale = false;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`不认识的参数：${arg}\n${USAGE}`);
    }
  }
  return { outFile, stdout, category, withScale };
}

interface CollectedRun {
  readonly comparison: ComparisonReport;
  readonly modelCalls: number;
  readonly modelOutcomes: Readonly<Record<string, number>>;
  readonly scale: ScaleAcceptanceReport | null;
  readonly calibrationSource: string;
}

/**
 * 先把模型判读一次性跑完，再交给对照函数做纯计算比对。
 *
 * 分两步是有意的：对照报告要能被 `git diff` 出可复现结果，不能夹着网络抖动。
 * 模型调用只在这一步发生，之后两侧判定都是同步的。
 */
async function collect(samples: readonly ComparisonSample[]): Promise<CollectedRun> {
  const { table, path } = loadCalibrationTable();
  const config = loadConfig(process.env, { strict: false });
  const gateway = new ModelGateway({ config });
  const judgments = new Map<string, JudgeCaptureResult>();
  const outcomes: Record<string, number> = {};

  if (gateway.isConfigured()) {
    for (const sample of samples) {
      const result = await gateway.judgeCapture(evaluateRuleGate(sample.input, table));
      if (result.ok) {
        judgments.set(sample.input.recordKey, result.value);
      } else {
        outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1;
      }
    }
  }

  const comparison = compareGateSides({
    samples,
    judgeFor: gateway.isConfigured()
      ? (input: RuleGateInput): JudgeCaptureResult | null => judgments.get(input.recordKey) ?? null
      : undefined,
  });

  const scale = samples.length > 0 ? runScaleAcceptance() : null;

  return {
    comparison,
    modelCalls: judgments.size,
    modelOutcomes: outcomes,
    scale,
    calibrationSource: path ?? 'builtin',
  };
}

function summarize(run: CollectedRun): string {
  const { comparison, scale } = run;
  const lines = [
    `对照报告：样例集 ${comparison.sampleSet.id}@${comparison.sampleSet.version}（基线档 ${run.calibrationSource}）`,
    `  样例 ${comparison.diffs.length} 条｜模型端点：${comparison.modelEvaluated ? '已接入' : '未配置，两侧同为降级口径'}`,
    `  规则基线   阻断 ${comparison.rule.blocking} 条，缺项 tag 命中 ${comparison.rule.missingTagHits} 处`,
    `  规则+模型  阻断 ${comparison.withModel.blocking} 条，缺项 tag 命中 ${comparison.withModel.missingTagHits} 处`,
    `  误拦 ${comparison.falseBlock.length} 条｜漏拦 ${comparison.falsePass.length} 条` +
      `｜模型独有能力召回 ${comparison.modelOnlyRecall.caught}/${comparison.modelOnlyRecall.expected}`,
  ];
  if (!comparison.modelEvaluated) {
    lines.push(
      '  注意：本次未配置模型端点，差异列表为空属预期；此结果只反映规则层自身的误拦/漏拦。',
    );
  }
  if (scale !== null) {
    lines.push(
      `  规模验收 ${scale.records} 条｜缺项判定正确率 ${(scale.missingAccuracy * 100).toFixed(2)}%` +
        `｜阻断判定正确率 ${(scale.blockingAccuracy * 100).toFixed(2)}%` +
        `｜P95 ${scale.p95Ms.toFixed(3)}ms｜${scale.passed ? '通过' : '未通过'}`,
    );
    if (scale.failures.length > 0) {
      lines.push(...scale.failures.slice(0, 5).map((f) => `    ! ${f.recordKey} ${f.kind} 期望 ${f.expected} 实际 ${f.actual}`));
    }
  }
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

  const run = await collect(samples);
  const payload = {
    generatedBy: 'npm run compare:gate',
    modelEvaluated: run.comparison.modelEvaluated,
    modelCalls: run.modelCalls,
    modelOutcomes: run.modelOutcomes,
    calibrationSource: run.calibrationSource,
    comparison: run.comparison,
    scale: run.scale,
  };
  const json = `${JSON.stringify(payload, null, 2)}\n`;

  if (options.stdout) {
    process.stdout.write(json);
  } else {
    const target = resolve(options.outFile);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, json, 'utf8');
    process.stdout.write(`${summarize(run)}  报告 ${target}\n`);
  }

  // 规模验收不过就是不过：退出码留给 CI 与现场脚本，不靠人肉读摘要。
  if (run.scale !== null && !run.scale.passed) process.exit(1);
}

main().catch((error: unknown) => {
  process.stderr.write(`对照运行失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});