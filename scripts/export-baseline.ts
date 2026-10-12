#!/usr/bin/env tsx
/**
 * 一条命令重生成规则层基线：对照实验的数据源。
 *
 *   npm run export:baseline                       # 落 data/baselines/
 *   npm run export:baseline -- --out data/bench   # 换目录
 *   npm run export:baseline -- --stdout           # 只打印 JSONL，不落盘
 *   npm run export:baseline -- --check            # 只校验可复现性，不写文件
 *
 * 基线档走 `BASELINE_PATH` 环境变量（未设或写 `builtin` 时用内置档），
 * 与运行时门禁走同一套择档逻辑——对照实验里规则层与模型判读必须看同一档区间。
 *
 * 现场用法：基线档表调整后重跑本命令，把新的 `rules-baseline.jsonl` 交给
 * Task 35 的跑分脚本，比对「同一批记录换了档之后，规则层判出了什么变化」。
 */

import { resolve } from 'node:path';

import { loadCalibrationTable } from '../src/gate/baseline-file';
import { BASELINE_EXPORT_ERROR_CODES } from '../src/gate/baseline-export';
import type { BaselineExportErrorCode } from '../src/gate/baseline-export';
import { BaselineExportError, exportBaseline } from '../src/gate/baseline-export';
import { SAMPLE_CATEGORIES, SAMPLE_CATEGORY_LABELS, buildSampleSet, evaluateSampleSet } from '../src/gate/sample-set';

interface CliOptions {
  readonly outDir: string;
  readonly stdout: boolean;
  readonly check: boolean;
}

const USAGE = `用法：npm run export:baseline -- [选项]

选项：
  --out <dir>    基线输出目录（默认 data/baselines）
  --stdout       把 JSONL 打到标准输出，不落盘
  --check        只校验同一输入两次导出是否字节一致，不写文件
  -h, --help     显示本帮助

环境变量：
  BASELINE_PATH  基线档表 JSON 路径；未设或设为 builtin 时用内置档`;

/** 错误码 → 退出码：让 CI 与现场脚本能按类别分流处理。 */
const EXIT_CODES: Readonly<Record<BaselineExportErrorCode, number>> = {
  BASELINE_EXPORT_NO_SAMPLES: 2,
  BASELINE_EXPORT_DUPLICATE_KEY: 3,
  BASELINE_EXPORT_FIELD_ORDER: 4,
};

function parseArgs(argv: readonly string[]): CliOptions {
  let outDir = 'data/baselines';
  let stdout = false;
  let check = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--out' || arg === '-o') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--out 后面要跟目录名');
      outDir = value;
      i += 1;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
    } else if (arg === '--stdout') {
      stdout = true;
    } else if (arg === '--check') {
      check = true;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`不认识的参数：${arg}\n${USAGE}`);
    }
  }
  return { outDir, stdout, check };
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const { table, warnings, path } = loadCalibrationTable();
  for (const warning of warnings) process.stderr.write(`[基线档] ${warning}\n`);

  const cases = buildSampleSet();
  const evaluated = evaluateSampleSet(cases, table);

  if (options.check) {
    // 可复现性自检：同一输入跑两遍，逐字节 + sha256 都得一致。
    const first = exportBaseline(evaluated, table);
    const second = exportBaseline(evaluateSampleSet(cases, table), table);
    const identical = first.jsonl === second.jsonl;
    process.stdout.write(
      `可复现性自检：${identical ? '一致' : '不一致'}（${first.lines.length} 条，` +
        `sha256 ${first.manifest.jsonl_sha256.slice(0, 12)}…）\n`,
    );
    process.exit(identical ? 0 : 1);
  }

  const result = exportBaseline(evaluated, table, {
    outDir: options.stdout ? undefined : resolve(options.outDir),
    calibrationSource: path ?? 'builtin',
  });

  if (options.stdout) {
    process.stdout.write(result.jsonl);
    return;
  }

  const { manifest, lines } = result;
  process.stdout.write(
    [
      `规则层基线已生成：${lines.length} 条记录（基线档 ${manifest.calibration_source}）`,
      `  JSONL   ${result.jsonlPath}`,
      `  清单    ${result.manifestPath}`,
      `  sha256  ${manifest.jsonl_sha256}`,
      `  阻断 ${manifest.blocking_count} 条（人工标注期望 ${manifest.expected_blocking_count} 条）、` +
        `参数界外 ${manifest.out_of_range_count} 处、档位回落 ${manifest.tier_fallback_count} 条、提示 ${manifest.advisory_count} 条`,
      ...SAMPLE_CATEGORIES.map(
        (c) => `  ${SAMPLE_CATEGORY_LABELS[c]} ${String(manifest.category_counts[c] ?? 0).padStart(2, ' ')} 条`,
      ),
      '',
    ].join('\n'),
  );
}

try {
  main();
} catch (error) {
  if (error instanceof BaselineExportError) {
    process.stderr.write(`导出失败 [${error.code}]：${error.message}\n`);
    process.stderr.write(`可用错误码：${BASELINE_EXPORT_ERROR_CODES.join(' / ')}\n`);
    process.exit(EXIT_CODES[error.code] ?? 1);
  }
  process.stderr.write(`导出失败：${(error as Error).message}\n`);
  process.exit(1);
}