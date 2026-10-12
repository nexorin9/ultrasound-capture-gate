/**
 * 交接班导出测试（任务 41）。
 *
 * 三组断言，对应任务的三个验收点：
 *   1. **分组正确**：五类状态各一记录（含「已准入但没回写」这一类）各归各组，
 *      互不重叠；已下达 / 采集中落「进行中」兜底。
 *   2. **信息够用**：缺项摘要、严重度、降级标记、回写状态与时间戳、审计引用
 *      都真的落到行上——交班表若只剩状态，接班人还得回头点系统，交接就是白做。
 *   3. **脱敏**：导出的字段名与内容里都不许出现患者标识。
 *      这一条最要紧，因为这份 CSV 会被邮件发出去；测试里用**真实的掩码值**
 *      去撞，不是靠「字段名里没写患者」这种表面检查蒙过去。
 *
 * 另含空队列导出（表头仍在）与 HTTP 端点的往返。
 */

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { GateDao } from '../src/db/dao.js';
import { openDatabase, type Db } from '../src/db/index.js';
import type { CaptureState } from '../src/db/schema.js';
import { createCaptureRecord, type CaptureRecord } from '../src/domain/capture-record.js';
import {
  SqliteWritebackQueue,
  listAllWritebackEntries,
  type WritebackQueueEntry,
} from '../src/outbound/writeback-queue.js';
import {
  AUDIT_REF_LIMIT,
  FORBIDDEN_EXPORT_TOKENS,
  HANDOVER_CATEGORIES,
  HANDOVER_EXPORT_COLUMNS,
  NO_WRITEBACK_LABEL,
  type HandoverRow,
  assertDeidentified,
  buildHandoverExport,
  renderHandover,
  renderHandoverCsv,
  summarizeMissing,
} from '../src/web/hand-over-export.js';

const config = loadConfig({}, { strict: false });
const FIXED_NOW = '2026-10-12T01:30:00.000Z';

let db: Db;
let dao: GateDao;
let queue: SqliteWritebackQueue;
let server: Server;
let baseUrl: string;
let seq = 0;

beforeEach(async () => {
  db = openDatabase(config, { path: ':memory:' });
  dao = GateDao.open(db);
  queue = new SqliteWritebackQueue(db);
  seq = 0;

  const app = express();
  app.use(express.json());
  app.use('/api', (await import('../src/web/api.js')).createApiRouter({ dao, writeback: listAllWritebackEntries(db) }));
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

/* ── 造数 ───────────────────────────────────────────────────────────────── */

function seed(status: CaptureState): CaptureRecord {
  seq += 1;
  const record = createCaptureRecord(db, {
    accessionNo: `ACC-${String(seq).padStart(3, '0')}`,
    patientId: `P0001234${String(seq).padStart(3, '0')}`,
    bodyPart: '甲状腺',
    examType: '超声',
    urgency: '普通',
  });
  db.prepare('UPDATE capture_record SET status = ? WHERE id = ?').run(status, record.id);
  return dao.records.get(record.id) as CaptureRecord;
}

function decide(
  record: CaptureRecord,
  args: {
    missing?: { code: string; label: string }[];
    severity?: '阻断' | '提示' | '放行待确认';
    degraded?: boolean;
    degradeReason?: string;
    needHumanReview?: boolean;
  } = {},
): void {
  dao.decisions.insert({
    recordId: record.id,
    missing: args.missing ?? [],
    severity: args.severity ?? '提示',
    degraded: args.degraded ?? false,
    degradeReason: args.degradeReason ?? null,
    needHumanReview: args.needHumanReview ?? true,
  });
}

function enqueue(record: CaptureRecord, resourceType: 'ImagingStudy' | 'DiagnosticReport'): WritebackQueueEntry {
  return queue.enqueue({
    idempotencyKey: `evt-${record.id}:${resourceType}`,
    approvalEventId: `evt-${record.id}`,
    recordId: record.id,
    examNo: record.examNo,
    resourceType,
    body: { resourceType },
    reason: '准入后回写 PACS',
    attempts: 1,
    maxAttempts: 5,
    state: 'pending',
    nextAttemptAt: new Date(Date.parse('2026-10-12T02:00:00.000Z')).toISOString(),
    lastErrorCode: null,
    manualReason: null,
    enqueuedAt: new Date(Date.parse('2026-10-12T01:00:00.000Z')).toISOString(),
  });
}

function exportNow(filter: { status?: string } = {}) {
  return buildHandoverExport(
    { dao, writeback: listAllWritebackEntries(db), now: () => new Date(FIXED_NOW) },
    filter,
  );
}

/** 按申请号取行；取不到就报错，免得断言后面拿到 undefined 还报一堆无关的错。 */
function findRow(rows: readonly HandoverRow[], accessionNo: string): HandoverRow {
  const row = rows.find((r) => r.accessionNo === accessionNo);
  if (row === undefined) throw new Error(`导出里没有 ${accessionNo}`);
  return row;
}

/* ── 1. 分组 ────────────────────────────────────────────────────────────── */

describe('交接班分组', () => {
  it('五类状态各归各组，互不重叠；采集中落「进行中」兜底', () => {
    const needMore = seed('待补');
    decide(needMore, { missing: [{ code: 'M001', label: '标准切面缺失' }], severity: '阻断' });
    const needReview = seed('待审核');
    decide(needReview, { severity: '放行待确认' });
    const approvedSent = seed('已准入');
    const entry = enqueue(approvedSent, 'ImagingStudy');
    queue.markSent(entry.idempotencyKey, 'ImagingStudy/1');
    const approvedPending = seed('已准入');
    enqueue(approvedPending, 'ImagingStudy');
    const rejected = seed('已驳回');
    decide(rejected, { severity: '阻断' });
    const collecting = seed('采集中');

    const payload = exportNow();
    expect(payload.rows).toHaveLength(6);
    expect(payload.counts).toEqual({ 待补: 1, 待审核: 1, 待回写: 1, 已准入: 1, 已驳回: 1, 进行中: 1 });
    expect(findRow(payload.rows, needMore.accessionNo).category).toBe('待补');
    expect(findRow(payload.rows, needReview.accessionNo).category).toBe('待审核');
    expect(findRow(payload.rows, approvedSent.accessionNo).category).toBe('已准入');
    expect(findRow(payload.rows, approvedPending.accessionNo).category).toBe('待回写');
    expect(findRow(payload.rows, rejected.accessionNo).category).toBe('已驳回');
    expect(findRow(payload.rows, collecting.accessionNo).category).toBe('进行中');
  });

  it('已准入但出站还没回写，不许显示成「已回写」——空头承诺比欠账更麻烦', () => {
    const approved = seed('已准入');
    const entry = enqueue(approved, 'ImagingStudy');
    const payload = exportNow();
    const row = findRow(payload.rows, approved.accessionNo);
    expect(row.category).toBe('待回写');
    expect(row.writebackLabel).toBe('待重试');
    // 回写时间取的是「下次可重试时刻」：nextAttemptAt 由队列按退避策略自己算，
    // 所以拿条目自己的值对账，不在测试里另造一个时刻。
    expect(row.writebackAt).toBe(entry.nextAttemptAt);
    expect(payload.counts.已准入).toBe(0);
  });

  it('一条记录两个资源类型时，取更需要人管的那条（已回写一条 + 还欠一条 → 仍算欠账）', () => {
    const approved = seed('已准入');
    const sent = enqueue(approved, 'ImagingStudy');
    queue.markSent(sent.idempotencyKey, 'ImagingStudy/1');
    enqueue(approved, 'DiagnosticReport');

    const payload = exportNow();
    const row = findRow(payload.rows, approved.accessionNo);
    expect(row.category).toBe('待回写');
    expect(row.writebackLabel).toBe('待重试');
  });

  it('没接出站时不装作已兑现：已准入显示「未回写」并落待回写组', () => {
    const approved = seed('已准入');
    const payload = exportNow();
    const row = findRow(payload.rows, approved.accessionNo);
    expect(row.category).toBe('待回写');
    expect(row.writebackLabel).toBe(NO_WRITEBACK_LABEL);
    expect(row.writebackAt).toBeNull();
  });

  it('按采集状态过滤时把状态下推到库；按分组名过滤时走分组筛选', () => {
    const needReview = seed('待审核');
    const approved = seed('已准入');
    enqueue(approved, 'ImagingStudy');

    const byCaptureState = exportNow({ status: '待审核' });
    expect(byCaptureState.rows.map((r) => r.accessionNo)).toEqual([needReview.accessionNo]);

    const byCategory = exportNow({ status: '待回写' });
    expect(byCategory.rows.map((r) => r.accessionNo)).toEqual([approved.accessionNo]);
    expect(byCategory.filter.category).toBe('待回写');
    expect(byCategory.counts.待回写).toBe(1);
  });
});

/* ── 2. 内容 ────────────────────────────────────────────────────────────── */

describe('交接班行的内容', () => {
  it('缺项摘要按 label 拼接，超出上限写「等 N 项」而不是静默截断', () => {
    expect(summarizeMissing(['甲', '乙'], 3)).toBe('甲、乙');
    expect(summarizeMissing([], 3)).toBe('');
    expect(summarizeMissing(['甲', '乙', '丙', '丁', '戊'], 3)).toBe('甲、乙、丙 等 5 项');
  });

  it('缺项数、缺项摘要、严重度、降级标记与降级原因原样落到行上', () => {
    const record = seed('待补');
    decide(record, {
      missing: [
        { code: 'M001', label: '标准切面缺失' },
        { code: 'M002', label: '增益不足' },
      ],
      severity: '阻断',
      degraded: true,
      degradeReason: '模型端点不可达，走确定性兜底',
      needHumanReview: true,
    });

    const row = findRow(exportNow().rows, record.accessionNo);
    expect(row.missingCount).toBe(2);
    expect(row.missingSummary).toBe('标准切面缺失、增益不足');
    expect(row.severity).toBe('阻断');
    expect(row.degraded).toBe(true);
    expect(row.degradeReason).toBe('模型端点不可达，走确定性兜底');
    expect(row.needHumanReview).toBe(true);
  });

  it('审计引用取最近若干条 id 并记总数：迎检时能顺着 id 回放', () => {
    const record = seed('待审核');
    // 建记录本身已经写过审计，这里先量基数再追加，
    // 这样断言的是「总数 = 原有 + 新增」，而不是把起始条数写死。
    const before = dao.audit.forRecord(record.id).length;
    // append 直接返回新审计行的 id，按追加顺序收下来，避免在断言里假设起始 id
    const appended: number[] = [];
    for (let i = 0; i < AUDIT_REF_LIMIT + 2; i += 1) {
      appended.push(dao.audit.append({ recordId: record.id, actor: '组长A', action: 'REVIEW', reason: `第 ${i} 次复核` }));
    }
    const row = findRow(exportNow().rows, record.accessionNo);
    expect(row.auditEventCount).toBe(before + AUDIT_REF_LIMIT + 2);
    expect(row.auditRefs).toHaveLength(AUDIT_REF_LIMIT);
    // 取最近若干条：就地对着刚追加的 id 取尾段，避免把起始 id 写死在断言里
    expect(row.auditRefs).toEqual(appended.slice(-AUDIT_REF_LIMIT));
  });

  it('已回写的行记「已回写」与入队时刻；待重试行给出下次可重试时刻', () => {
    const done = seed('已准入');
    const doneEntry = enqueue(done, 'ImagingStudy');
    queue.markSent(doneEntry.idempotencyKey, 'ImagingStudy/1');
    const pending = seed('已准入');
    const pendingEntry = enqueue(pending, 'ImagingStudy');

    const rows = exportNow().rows;
    const doneRow = findRow(rows, done.accessionNo);
    const pendingRow = findRow(rows, pending.accessionNo);
    expect(doneRow.writebackLabel).toBe('已回写');
    expect(doneRow.writebackAt).toBe(doneEntry.enqueuedAt);
    expect(pendingRow.writebackLabel).toBe('待重试');
    // 待重试行显示下次可重试时刻，取的是条目自己的退避计算结果
    expect(pendingRow.writebackAt).toBe(pendingEntry.nextAttemptAt);
  });
});

/* ── 3. 脱敏 ────────────────────────────────────────────────────────────── */

describe('导出脱敏', () => {
  it('表头里没有患者标识这一列（不是拿掩码顶替）', () => {
    for (const column of HANDOVER_EXPORT_COLUMNS) {
      for (const token of FORBIDDEN_EXPORT_TOKENS) {
        expect(column.toLowerCase().includes(token.toLowerCase())).toBe(false);
      }
    }
    expect(HANDOVER_EXPORT_COLUMNS.some((c) => c.includes('患者'))).toBe(false);
  });

  it('导出内容不含掩码患者标识：库里有的值一个都不许出现在导出里', () => {
    const a = seed('待审核');
    const b = seed('已准入');
    queue.markSent(enqueue(b, 'ImagingStudy').idempotencyKey, 'ImagingStudy/1');

    const payload = exportNow();
    // 从记录对象上直接取掩码值，不凭「字段名里没写患者」蒙混过关
    const masked = [a.patientIdMasked, b.patientIdMasked];
    expect(masked.every((m) => m !== '')).toBe(true);

    for (const format of ['csv', 'json'] as const) {
      const body = renderHandover(payload, format);
      for (const value of masked) {
        expect(body).not.toContain(value);
      }
      expect(() => assertDeidentified(body)).not.toThrow();
    }
  });

  it('assertDeidentified 会拦下夹带患者标识的文本（这里用真掩码值去撞，不是靠猜）', () => {
    const record = seed('待审核');
    const leaky = `交班分组,患者标识\n待审核,${record.patientIdMasked}\n`;
    expect(() => assertDeidentified(leaky)).toThrow(/HANDOVER_DEIDENTIFY_VIOLATION/);
  });

  it('CSV 带 UTF-8 BOM 与 CRLF，Excel 双击不乱码', () => {
    seed('待审核');
    const body = renderHandoverCsv(exportNow());
    expect(body.charCodeAt(0)).toBe(0xfeff);
    // BOM 就在正文里，所以第一行是「BOM + 表头」，比对时得把它算进去
    expect(body.split('\r\n').filter((l) => l.trim() !== '')[0]).toBe(`﻿${HANDOVER_EXPORT_COLUMNS.join(',')}`);
    expect(body.endsWith('\r\n')).toBe(true);
  });
});

/* ── 4. 空队列 ──────────────────────────────────────────────────────────── */

describe('空队列导出', () => {
  it('一条记录都没有时仍出表头与全零计数，不是空白页让人以为导出坏了', () => {
    const payload = exportNow();
    expect(payload.rows).toHaveLength(0);
    for (const category of HANDOVER_CATEGORIES) expect(payload.counts[category]).toBe(0);
    expect(payload.generatedAt).toBe(FIXED_NOW);

    const csv = renderHandoverCsv(payload);
    expect(csv).toBe(`﻿${HANDOVER_EXPORT_COLUMNS.join(',')}\r\n`);
    expect(JSON.parse(renderHandover(payload, 'json')).rows).toEqual([]);
  });
});

/* ── 5. HTTP 端点 ───────────────────────────────────────────────────────── */

describe('GET /api/handover', () => {
  it('CSV 走真 HTTP：带 BOM、正确 content-type 与 RFC 5987 文件名', async () => {
    const record = seed('待补');
    decide(record, { missing: [{ code: 'M001', label: '标准切面缺失' }], severity: '阻断' });

    const res = await fetch(`${baseUrl}/api/handover`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const text = bytes.toString('utf8');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(res.headers.get('content-disposition')).toContain('filename="handover.csv"');
    expect(res.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent('handover-all.csv')}`);
    expect(text).toContain('待补');
    expect(text).toContain('标准切面缺失');
    expect(text).toContain('阻断');
    expect(text.split('\r\n').filter((l) => l.trim() !== '')).toHaveLength(2);
  });

  it('JSON 格式带分组计数，可直接 parse', async () => {
    seed('待审核');
    const approved = seed('已准入');
    enqueue(approved, 'ImagingStudy');

    const res = await fetch(`${baseUrl}/api/handover?format=json`);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = JSON.parse(await res.text());
    expect(body.counts).toMatchObject({ 待审核: 1, 待回写: 1 });
    expect(body.rows).toHaveLength(2);
    expect(body.filter).toEqual({ status: null, category: null });
  });

  it('按交班分组名过滤（分组名不是采集状态，别让它查空表）', async () => {
    seed('待审核');
    const approved = seed('已准入');
    enqueue(approved, 'ImagingStudy');

    const res = await fetch(`${baseUrl}/api/handover?format=json&status=${encodeURIComponent('待回写')}`);
    expect(res.status).toBe(200);
    const body = JSON.parse(await res.text());
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].category).toBe('待回写');
    expect(body.counts.待回写).toBe(1);
  });

  it('过滤值不认识就 400，不静默当全量导出', async () => {
    const bad = await fetch(`${baseUrl}/api/handover?status=${encodeURIComponent('已归档')}`);
    expect(bad.status).toBe(400);
    // res.json() 回来是 unknown，取错误码前先声明形状，免得断言落在 unknown 上
    const badBody = (await bad.json()) as { error: { code: string; message: string } };
    expect(badBody.error.code).toBe('API_BAD_REQUEST');

    const badFormat = await fetch(`${baseUrl}/api/handover?format=xlsx`);
    expect(badFormat.status).toBe(400);
    const badFormatBody = (await badFormat.json()) as { error: { code: string; message: string } };
    expect(badFormatBody.error.code).toBe('API_BAD_REQUEST');
  });
});