#!/usr/bin/env tsx
/**
 * 提示词回归：改模板 / 改 schema 前后各跑一次，输出判定一致率的前后对比。
 *
 *   npm run test:prompts                                   # 与基线比，有变动即退出码 1
 *   npm run test:prompts -- --write-baseline               # 认可改动后重刷基线
 *   npm run test:prompts -- --baseline <path>              # 比对另一份基线（如上一版）
 *   npm run test:prompts -- --per-category 4              # 每类样例多取几条
 *   npm run test:prompts -- --json                         # 报告按 JSON 打到标准输出
 *
 * 用法上的关键点：模板话术**本来就是放行口径的一部分**，所以改了就得有人看见。
 * 这条命令不查「模型答得对不对」，只查「送进模型的那段文字有没有变」——
 * 前者要等端点，后者本地就能复现，跑一次几秒。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  buildPromptRegressionCases,
  buildPromptSignatures,
  compareSignatures,
  formatReport,
  fromBaselineFile,
  toBaselineFile,
  PROMPT_REGRESSION_SET_VERSION,
  type PromptSignature,
} from '../src/gate/prompt-regression';
import { PromptTemplateError } from '../src/gate/prompt-templates';
import { SchemaVersionError } from '../src/gate/schema';

interface CliOptions {
  readonly baselinePath: string;
  readonly writeBaseline: boolean;
  readonly json: boolean;
  readonly perCategory: number;
}

const DEFAULT_BASELINE = 'tests/prompts-regression/baseline/prompt-signatures.json';

const USAGE = `用法：npm run test:prompts -- [选项]

选项：
  --baseline <path>  基线文件（默认 ${DEFAULT_BASELINE}）
  --write-baseline   用当前渲染结果重刷基线（确认改动是有意之后再用）
  --per-category <n> 每类样例取几条（默认 2）
  --json             报告以 JSON 打到标准输出
  -h, --help         显示本帮助

退出码：0 一致；1 存在变动或基线不可读。`;

function parseArgs(argv: readonly string[]): CliOptions {
  let baselinePath = DEFAULT_BASELINE;
  let writeBaseline = false;
  let json = false;
  let perCategory = 2;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--baseline' || arg === '-b') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--baseline 后面要跟文件路径');
      baselinePath = value;
      i += 1;
    } else if (arg.startsWith('--baseline=')) {
      baselinePath = arg.slice('--baseline='.length);
    } else if (arg === '--write-baseline' || arg === '-w') {
      writeBaseline = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--per-category') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--per-category 后面要跟数字');
      perCategory = Number.parseInt(value, 10);
      if (!Number.isInteger(perCategory) || perCategory < 1) {
        throw new Error(`--per-category 需要正整数，收到「${value}」`);
      }
      i += 1;
    } else if (arg.startsWith('--per-category=')) {
      perCategory = Number.parseInt(arg.slice('--per-category='.length), 10);
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`不认识的参数：${arg}\n${USAGE}`);
    }
  }
  return { baselinePath, writeBaseline, json, perCategory };
}

function loadBaseline(path: string): readonly PromptSignature[] {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  return fromBaselineFile(raw);
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const cases = buildPromptRegressionCases(options.perCategory);
  const current = buildPromptSignatures(cases);

  if (options.writeBaseline) {
    const file = toBaselineFile(current);
    const target = resolve(options.baselinePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    process.stdout.write(
      [
        `提示词回归基线已重刷：${target}`,
        `  样例集 ${file.setId}@${file.setVersion}，模板族 ${file.promptFamilyVersion}，指纹 ${current.length} 条`,
        '  下次改动后请重新跑 `npm run test:prompts` 比对，不要习惯性 --write-baseline',
        '',
      ].join('\n'),
    );
    return;
  }

  const base = loadBaseline(resolve(options.baselinePath));
  const report = compareSignatures(base, current);

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReport(report)}\n`);
  }

  if (report.changedCount > 0) {
    process.stderr.write(
      [
        `提示词或 schema 相对基线有 ${report.changedCount} 处变动（样例集 ${PROMPT_REGRESSION_SET_VERSION}）。`,
        '确认改动是有意的：先跑窄回归，再 `--write-baseline` 重刷基线，并在改动说明里写清哪条话术变了、为什么。',
        '',
      ].join('\n'),
    );
    process.exit(1);
  }
}

try {
  main();
} catch (error) {
  if (error instanceof PromptTemplateError) {
    process.stderr.write(`提示词回归失败 [${error.code}]：${error.message}\n`);
    process.exit(1);
  }
  if (error instanceof SchemaVersionError) {
    process.stderr.write(`提示词回归失败 [${error.code}]：${error.message}\n`);
    process.exit(1);
  }
  process.stderr.write(`提示词回归失败：${(error as Error).message}\n`);
  process.exit(1);
}
