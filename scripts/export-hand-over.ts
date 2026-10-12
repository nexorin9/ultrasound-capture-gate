#!/usr/bin/env tsx
/**
 * 一条命令出交接班清单：五类状态分组 + 回写兑现状态 + 审计引用，CSV / JSON 两格式。
 *
 *   npm run export:handover                          # 落 data/handover/handover.csv
 *   npm run export:handover -- --format json         # 换成 JSON（含分组计数）
 *   npm run export:handover -- --status 待回写        # 只导某一类
 *   npm run export:handover -- --db data/gate.db     # 指定库文件
 *   npm run export:handover -- --stdout              # 只打印，不落盘
 *
 * 现场用法：早交班 / 迎检前跑一次，把 CSV 发给接班人或放进迎检材料。
 * 导出的表**不含患者标识**（连字段都没有，不是拿掩码顶替），见 docs/handover-export.md。
 *
 * 与 HTTP 的 `/api/handover` 共用同一份组装逻辑（src/web/hand-over-export.ts），
 * 两个入口的字段契约因此不会漂。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { loadConfig } from '../src/config';
import { GateDao } from '../src/db/dao';
import { openDatabase } from '../src/db';
import { listAllWritebackEntries } from '../src/outbound/writeback-queue';
import {
  HANDOVER_CATEGORIES,
  assertDeidentified,
  buildHandoverExport,
  renderHandover,
} from '../src/web/hand-over-export';

export const HANDOVER_CLI_ERROR_CODES = [
  'HANDOVER_CLI_BAD_ARG',
  'HANDOVER_CLI_DB_UNAVAILABLE',
  'HANDOVER_CLI_WRITE_FAILED',
] as const;
export type HandoverCliErrorCode = (typeof HANDOVER_CLI_ERROR_CODES)[number];

class HandoverCliError extends Error {
  constructor(
    readonly code: HandoverCliErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'HandoverCliError';
  }
}

const EXIT_CODES: Readonly<Record<HandoverCliErrorCode, number>> = {
  HANDOVER_CLI_BAD_ARG: 2,
  HANDOVER_CLI_DB_UNAVAILABLE: 3,
  HANDOVER_CLI_WRITE_FAILED: 4,
};

interface CliOptions {
  readonly dbPath: string | null;
  readonly format: 'csv' | 'json';
  readonly status: string | undefined;
  readonly out: string | null;
  readonly stdout: boolean;
}

const USAGE = `用法：npm run export:handover -- [选项]

选项：
  --db <path>      SQLite 库文件路径（默认取 DB_PATH，缺省 ./data/gate.db）
  --format <fmt>   csv | json（默认 csv）
  --status <状态>  只导某一类：${HANDOVER_CATEGORIES.join(' / ')}，或采集状态全名
  --out <file>     输出文件；不给则落到 --format 对应的默认路径
  --stdout         打到标准输出，不落盘
  -h, --help       显示本帮助

环境变量：
  DB_PATH          库文件路径（等价于 --db）
  凭据类变量本命令不读：导出只读本地库，不发任何外部请求`;

function parseArgs(argv: readonly string[]): CliOptions {
  let dbPath: string | null = null;
  let format: 'csv' | 'json' = 'csv';
  let status: string | undefined;
  let out: string | null = null;
  let stdout = false;

  const takeValue = (arg: string, value: string | undefined, i: number): { value: string; next: number } => {
    if (value === undefined || value.startsWith('--')) {
      throw new HandoverCliError('HANDOVER_CLI_BAD_ARG', `${arg} 后面要跟值`);
    }
    return { value, next: i };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--db') {
      const taken = takeValue(arg, argv[i + 1], i);
      dbPath = taken.value;
      i = taken.next;
    } else if (arg.startsWith('--db=')) {
      dbPath = arg.slice('--db='.length);
    } else if (arg === '--format' || arg === '-f') {
      const taken = takeValue(arg, argv[i + 1], i);
      format = parseFormat(taken.value);
      i = taken.next;
    } else if (arg.startsWith('--format=')) {
      format = parseFormat(arg.slice('--format='.length));
    } else if (arg === '--status') {
      const taken = takeValue(arg, argv[i + 1], i);
      status = taken.value;
      i = taken.next;
    } else if (arg.startsWith('--status=')) {
      status = arg.slice('--status='.length);
    } else if (arg === '--out' || arg === '-o') {
      const taken = takeValue(arg, argv[i + 1], i);
      out = taken.value;
      i = taken.next;
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length);
    } else if (arg === '--stdout') {
      stdout = true;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new HandoverCliError('HANDOVER_CLI_BAD_ARG', `不认识的参数：${arg}\n${USAGE}`);
    }
  }
  return { dbPath, format, status, out, stdout };
}

function parseFormat(raw: string): 'csv' | 'json' {
  const value = raw.trim().toLowerCase();
  if (value !== 'csv' && value !== 'json') {
    throw new HandoverCliError('HANDOVER_CLI_BAD_ARG', `--format 只支持 csv / json，收到 ${raw}`);
  }
  return value;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  // 非严格模式装载：导出只读本地库，不需要 PACS 凭据，缺凭据不该拦住交班。
  const config = loadConfig(process.env, { strict: false, requireOutbound: false });
  const dbPath = options.dbPath ?? config.db.path;

  let db;
  try {
    db = openDatabase(config, options.dbPath === null ? {} : { path: options.dbPath });
  } catch (error) {
    throw new HandoverCliError('HANDOVER_CLI_DB_UNAVAILABLE', `打不开库 ${dbPath}：${(error as Error).message}`);
  }

  try {
    const dao = GateDao.open(db);
    const payload = buildHandoverExport(
      // 含已回写的完整快照：少了它，已准入会被一律显示成「未回写」。
      { dao, writeback: listAllWritebackEntries(db) },
      options.status === undefined ? {} : { status: options.status },
    );
    const body = renderHandover(payload, options.format);
    // 导出纪律的兜底闸门：真的生成出患者标识字段就别写文件，先报错让人回来看。
    assertDeidentified(body);

    if (options.stdout) {
      process.stdout.write(body);
      return;
    }

    const target = resolve(options.out ?? `data/handover/handover.${options.format}`);
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body, 'utf8');
    } catch (error) {
      throw new HandoverCliError('HANDOVER_CLI_WRITE_FAILED', `写不出 ${target}：${(error as Error).message}`);
    }

    process.stdout.write(
      [
        `交接班清单已生成：${payload.rows.length} 条`,
        `  文件    ${target}`,
        `  生成时刻 ${payload.generatedAt}`,
        ...HANDOVER_CATEGORIES.map((c) => `  ${c} ${String(payload.counts[c]).padStart(3, ' ')} 条`),
        '',
      ].join('\n'),
    );
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  if (error instanceof HandoverCliError) {
    process.stderr.write(`${error.message}\n`);
    process.stderr.write(`可用错误码：${HANDOVER_CLI_ERROR_CODES.join(' / ')}\n`);
    process.exit(EXIT_CODES[error.code] ?? 1);
  }
  process.stderr.write(`交接班导出失败：${(error as Error).message}\n`);
  process.exit(1);
}
