#!/usr/bin/env tsx
/**
 * 真实报文规模验收跑批：一条命令出正确率 / 召回 / P95 与阈值断言报告。
 *
 *   npm run scale:accept                              # 落 data/bench/scale-acceptance.json + docs/benchmarks/scale-acceptance.md
 *   npm run scale:accept -- --stdout                  # 只打印 Markdown，不落盘
 *   npm run scale:accept -- --records 400             # 换语料条数（默认 320）
 *   npm run scale:accept -- --md docs/benchmarks/x.md # 换 Markdown 输出路径
 *
 * 与 `npm run bench:gate` 的分工：那一条比的是「规则基线 vs 规则+模型」两侧差在哪，
 * 这一条从**报文字节**起跑，回答「一条真实报文从进网线到出判定，判得准不准、有多快」，
 * 并对阈值下断言。判定未达成阈值时**以退出码 1 结束**，可直接挂到 CI 上卡门禁。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import {
  runWireAcceptance,
  type WireAcceptanceThresholds,
} from '../src/gate/wire-runner';
import {
  renderScaleAcceptanceDigest,
  renderWireAcceptanceMarkdown,
  summarizeWireAcceptance,
  upsertScaleSection,
} from '../src/gate/wire-accept-report';

interface CliOptions {
  readonly outFile: string;
  readonly mdFile: string;
  readonly appendTo: string | null;
  readonly stdout: boolean;
  readonly records: number;
  readonly thresholds: Partial<WireAcceptanceThresholds>;
}

const USAGE = `用法：npm run scale:accept -- [选项]

选项：
  --out <file>       报告 JSON 输出路径（默认 data/bench/scale-acceptance.json）
  --md <file>        报告 Markdown 输出路径（默认 docs/benchmarks/scale-acceptance.md）
  --append-to <file> 把摘要幂等追加到对照报告（默认 docs/benchmarks/gate-comparison.md；传 --no-append 跳过）
  --records <n>      语料条数（默认 320，建议取 20 的整数倍以保证缺陷排布完整）
  --max-p95-ms <ms>  覆盖单条 P95 阈值
  --stdout           把 Markdown 打到标准输出，不落盘
  -h, --help         显示本帮助

退出码：0 = 全部阈值达成；1 = 有未达成项；2 = 参数错误。`;

function parseArgs(argv: readonly string[]): CliOptions {
  let outFile = 'data/bench/scale-acceptance.json';
  let mdFile = 'docs/benchmarks/scale-acceptance.md';
  let stdout = false;
  let appendTo: string | null = 'docs/benchmarks/gate-comparison.md';
  let records = 320;
  // 契约在 runner 一侧保持 readonly；这里只是 CLI 覆盖值的暂存区，故去掉 readonly 再赋值。
  const thresholds: { -readonly [K in keyof WireAcceptanceThresholds]?: WireAcceptanceThresholds[K] } = {};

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
    } else if (arg === '--no-append') {
      appendTo = null;
    } else if (arg === '--append-to') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--append-to 后面要跟文件路径');
      appendTo = value;
      i += 1;
    } else if (arg.startsWith('--append-to=')) {
      appendTo = arg.slice('--append-to='.length);
    } else if (arg === '--records') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--records 后面要跟条数');
      records = Number.parseInt(value, 10);
      i += 1;
    } else if (arg.startsWith('--records=')) {
      records = Number.parseInt(arg.slice('--records='.length), 10);
    } else if (arg === '--max-p95-ms') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--max-p95-ms 后面要跟毫秒数');
      thresholds.maxP95Ms = Number.parseInt(value, 10);
      i += 1;
    } else if (arg.startsWith('--max-p95-ms=')) {
      thresholds.maxP95Ms = Number.parseInt(arg.slice('--max-p95-ms='.length), 10);
    } else if (arg === '--stdout') {
      stdout = true;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`不认识的参数：${arg}\n${USAGE}`);
    }
  }

  if (!Number.isInteger(records) || records <= 0) {
    throw new Error(`--records 需要正整数，收到 ${String(records)}\n${USAGE}`);
  }
  return { outFile, mdFile, appendTo, stdout, records, thresholds };
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const report = runWireAcceptance({ target: options.records, thresholds: options.thresholds });
  const markdown = renderWireAcceptanceMarkdown(report);

  if (options.stdout) {
    process.stdout.write(markdown);
  } else {
    const jsonTarget = resolve(options.outFile);
    const mdTarget = resolve(options.mdFile);
    mkdirSync(dirname(jsonTarget), { recursive: true });
    mkdirSync(dirname(mdTarget), { recursive: true });
    writeFileSync(jsonTarget, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    writeFileSync(mdTarget, markdown, 'utf8');
    const targets = [jsonTarget, mdTarget];

    // 步骤 3：把规模结果追加到对照报告。标记对整段替换，再跑一次不会堆叠。
    if (options.appendTo !== null) {
      const appendTarget = resolve(options.appendTo);
      let existing = '';
      try {
        existing = readFileSync(appendTarget, 'utf8');
      } catch {
        process.stderr.write(`对照报告不存在，改为新建：${appendTarget}\n`);
      }
      mkdirSync(dirname(appendTarget), { recursive: true });
      const link = relative(dirname(appendTarget), mdTarget).split('\\').join('/');
      writeFileSync(appendTarget, upsertScaleSection(existing, renderScaleAcceptanceDigest(report, link)), 'utf8');
      targets.push(appendTarget);
    }

    process.stdout.write(summarizeWireAcceptance(report, targets));
  }

  if (!report.passed) process.exit(1);
}

try {
  main();
} catch (error: unknown) {
  process.stderr.write(`规模验收失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
