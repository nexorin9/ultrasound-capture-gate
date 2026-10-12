/**
 * 待回写重试队列与出站幂等测试（Task 39）。
 *
 * 覆盖任务 steps 的四条验收：
 * ① 队列数据结构与持久化（落 SQLite，重启不丢）
 * ② 指数退避与最大尝试次数策略
 * ③ 出站幂等键去重（同一准入事件只写一次）
 * ④ 重复触发只写一次 / 重启后队列恢复 / 超上限标记需人工处理 / 队列深度可查询
 *
 * 端点全部用**本地协议替身**（注入 fetchImpl），不连任何真实 PACS；
 * 替身只存在于测试数据层，产品代码路径只认 FHIR R4 + OAuth2 client-credentials 的 HTTP 形状。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig, type EnvSource } from '../src/config.js';
import { openDatabase, type Db } from '../src/db/index.js';
import { FhirOutboundClient, type FetchLike, type FhirClientOptions } from '../src/outbound/fhir-client.js';
import {
  DEFAULT_WRITEBACK_POLICY,
  InMemoryWritebackQueue,
  OutboundIdempotencyLedger,
  SqliteWritebackQueue,
  computeBackoffDelayMs,
  type WritebackPolicy,
  type WritebackQueueEntry,
} from '../src/outbound/writeback-queue.js';
import type { CaptureRecord } from '../src/domain/capture-record.js';

const config = loadConfig({}, { strict: false });

const BASE_ENV: EnvSource = {
  FHIR_BASE_URL: 'https://fhir.example-hospital.cn',
  FHIR_CLIENT_ID: 'client-under-test',
  FHIR_CLIENT_SECRET: 'secret-under-test',
  FHIR_STATUS_DOMAIN: 'alpha-state,beta-state',
};

const SUBJECT = 'Patient/example-subject';

let db: Db;
let nowMs = Date.parse('2026-09-01T09:00:00+08:00');
const now = (): Date => new Date(nowMs);

beforeEach(() => {
  nowMs = Date.parse('2026-09-01T09:00:00+08:00');
  db = openDatabase(config, { path: ':memory:' });
  db.prepare(
    `INSERT INTO capture_record (id, accession_no, patient_id_masked, exam_no, status, captured_at)
     VALUES (7, 'ACC-EXAMPLE-0001', '00*****67', 'EX-EXAMPLE-0001', '已准入', '2026-09-01T08:30:00+08:00')`,
  ).run();
});

afterEach(() => {
  db.close();
});

function makeRecord(overrides: Partial<CaptureRecord> = {}): CaptureRecord {
  return {
    id: 7,
    accessionNo: 'ACC-EXAMPLE-0001',
    patientIdMasked: '00*****67',
    examNo: 'EX-EXAMPLE-0001',
    bodyPart: '腹部',
    examType: '超声',
    urgency: '常规',
    orderTime: '2026-09-01T08:00:00+08:00',
    status: '已准入',
    capturedAt: '2026-09-01T08:30:00+08:00',
    createdAt: '2026-09-01T08:00:00+08:00',
    updatedAt: '2026-09-01T08:35:00+08:00',
    ...overrides,
  };
}

/** 本地协议替身：按 URL 尾段分配资源 id，逐次记录出站请求用于计数。 */
function makeStub(options: { readonly failReport?: boolean; readonly failResource?: boolean } = {}): {
  fetchImpl: FetchLike;
  resourceCalls: () => number;
} {
  let resources = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes('/auth/token')) {
      return new Response(
        JSON.stringify({ access_token: 'test-access-token', expires_in: 300, token_type: 'Bearer' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (options.failResource === true) throw new Error('ECONNRESET');
    resources += 1;
    if (options.failReport === true && url.endsWith('/DiagnosticReport')) {
      return new Response(JSON.stringify({ resourceType: 'OperationOutcome' }), { status: 503 });
    }
    const id = url.endsWith('/ImagingStudy') ? 'is-1001' : 'dr-2002';
    return new Response(JSON.stringify({ resourceType: url.split('/').pop(), id }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, resourceCalls: () => resources };
}

function makeClient(
  fetchImpl: FetchLike,
  options: FhirClientOptions & { readonly queue?: FhirClientOptions['queue'] } = {},
): FhirOutboundClient {
  const env: EnvSource = { ...BASE_ENV };
  const fromEnv = FhirOutboundClient.optionsFromEnv(env as NodeJS.ProcessEnv);
  return new FhirOutboundClient(loadConfig(env, { strict: false }), {
    ...fromEnv,
    fetchImpl,
    queue: new SqliteWritebackQueue(db, DEFAULT_WRITEBACK_POLICY, now, () => {}),
    identifierSystem: 'https://example-hospital.cn/fhir/exam',
    ...options,
  });
}

function entry(overrides: Partial<WritebackQueueEntry> = {}): WritebackQueueEntry {
  return {
    idempotencyKey: 'EV-9001:ImagingStudy',
    approvalEventId: 'EV-9001',
    recordId: 7,
    examNo: 'EX-EXAMPLE-0001',
    resourceType: 'ImagingStudy',
    body: { resourceType: 'ImagingStudy', status: 'alpha-state' },
    reason: 'ImagingStudy 回写失败：503',
    attempts: 1,
    maxAttempts: DEFAULT_WRITEBACK_POLICY.maxAttempts,
    state: 'pending',
    nextAttemptAt: '2026-09-01T09:00:00.000Z',
    lastErrorCode: 'FHIR_REQUEST_FAILED',
    manualReason: null,
    enqueuedAt: '2026-09-01T09:00:00.000Z',
    ...overrides,
  };
}

/* ── ② 指数退避与最大尝试次数 ──────────────────────────────────────────── */

describe('重试策略 · 指数退避', () => {
  it('退避时长按尝试次数指数增长并封顶在 maxDelayMs', () => {
    const policy: WritebackPolicy = { maxAttempts: 5, baseDelayMs: 1_000, maxDelayMs: 10_000, backoffFactor: 2 };
    expect(computeBackoffDelayMs(1, policy)).toBe(1_000);
    expect(computeBackoffDelayMs(2, policy)).toBe(2_000);
    expect(computeBackoffDelayMs(3, policy)).toBe(4_000);
    expect(computeBackoffDelayMs(4, policy)).toBe(8_000);
    // 第 5 次本应 16s，封顶到 10s
    expect(computeBackoffDelayMs(5, policy)).toBe(10_000);
    expect(computeBackoffDelayMs(99, policy)).toBe(10_000);
  });

  it('尝试次数非法或非有限时退化为最长等待，不返回 NaN', () => {
    expect(computeBackoffDelayMs(0)).toBe(DEFAULT_WRITEBACK_POLICY.baseDelayMs);
    expect(computeBackoffDelayMs(-3)).toBe(DEFAULT_WRITEBACK_POLICY.baseDelayMs);
    expect(computeBackoffDelayMs(Number.NaN)).toBe(DEFAULT_WRITEBACK_POLICY.maxDelayMs);
  });

  it('同一幂等键重复入队时尝试次数累加、下次重试时间按累加后的次数推后', () => {
    const queue = new SqliteWritebackQueue(db, DEFAULT_WRITEBACK_POLICY, now, () => {});
    queue.enqueue(entry());
    const first = queue.list()[0];
    expect(first?.attempts).toBe(1);

    nowMs += 60_000;
    const second = queue.enqueue(entry({ attempts: 1, reason: 'ImagingStudy 回写失败：503（第二次）' }));
    expect(second.attempts).toBe(2);
    expect(second.nextAttemptAt).toBe(new Date(nowMs + computeBackoffDelayMs(2)).toISOString());
    // 同一键只留一条未完成条目，不堆重复行
    expect(queue.size()).toBe(1);
    // 首次入队即按第 1 次尝试排期（now + baseDelay）
    expect(first?.nextAttemptAt).toBe('2026-09-01T01:00:30.000Z');
  });
});

/* ── ④ 超上限标记需人工处理 ────────────────────────────────────────────── */

describe('重试队列 · 超上限转人工', () => {
  it('达到最大尝试次数后标记「需人工处理」并给出人读原因，不静默丢弃', () => {
    const queue = new SqliteWritebackQueue(
      db,
      { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 60_000, backoffFactor: 2 },
      now,
      () => {},
    );
    expect(queue.enqueue(entry()).state).toBe('pending');
    expect(queue.enqueue(entry()).state).toBe('pending');
    const third = queue.enqueue(entry());

    expect(third.state).toBe('manual_required');
    expect(third.manualReason).toContain('需人工');
    expect(third.attempts).toBe(3);
    // 超上限后不再自动排期：next_attempt_at 停在最后一次入队时刻
    expect(queue.due(nowMs).length).toBe(0);
    expect(queue.manualRequired().map((e) => e.idempotencyKey)).toEqual(['EV-9001:ImagingStudy']);
  });

  it('人工处理完重新入队后回到「待重试」且尝试次数归零', () => {
    const queue = new SqliteWritebackQueue(
      db,
      { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 60_000, backoffFactor: 2 },
      now,
      () => {},
    );
    queue.enqueue(entry());
    expect(queue.enqueue(entry()).state).toBe('manual_required');

    const requeued = queue.requeue('EV-9001:ImagingStudy');
    expect(requeued?.state).toBe('pending');
    expect(requeued?.attempts).toBe(0);
    expect(requeued?.manualReason).toBeNull();
    expect(queue.manualRequired()).toEqual([]);
  });

  it('回写成功后条目结清，不再计入队列深度', () => {
    const queue = new SqliteWritebackQueue(db, DEFAULT_WRITEBACK_POLICY, now, () => {});
    queue.enqueue(entry());
    expect(queue.size()).toBe(1);

    queue.markSent('EV-9001:ImagingStudy', 'is-1001');
    expect(queue.size()).toBe(0);
    expect(queue.depth()).toEqual({ pending: 0, manualRequired: 0, total: 0 });
    // 已 sent 的条目留在库里可追溯（不再参与未完成唯一约束）
    const rows = db
      .prepare('SELECT state, resource_id FROM outbound_writeback WHERE idempotency_key = ?')
      .all('EV-9001:ImagingStudy') as { state: string; resource_id: string | null }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('sent');
    expect(rows[0]?.resource_id).toBe('is-1001');
  });
});

/* ── ④ 队列深度可查询 ──────────────────────────────────────────────────── */

describe('重试队列 · 深度查询', () => {
  it('按待重试 / 需人工处理分桶计数，可直接进指标与结构化日志', () => {
    const queue = new SqliteWritebackQueue(
      db,
      { maxAttempts: 1, baseDelayMs: 1_000, maxDelayMs: 60_000, backoffFactor: 2 },
      now,
      () => {},
    );
    queue.enqueue(entry({ idempotencyKey: 'EV-A:ImagingStudy', approvalEventId: 'EV-A' }));
    queue.enqueue(entry({ idempotencyKey: 'EV-B:ImagingStudy', approvalEventId: 'EV-B' }));
    queue.enqueue(entry({ idempotencyKey: 'EV-C:ImagingStudy', approvalEventId: 'EV-C' }));

    // maxAttempts=1 → 首条入队即达上限，全部转人工；再补一条上限放宽的 pending
    expect(queue.depth()).toEqual({ pending: 0, manualRequired: 3, total: 3 });

    const lenient = new SqliteWritebackQueue(
      db,
      { maxAttempts: 9, baseDelayMs: 1_000, maxDelayMs: 60_000, backoffFactor: 2 },
      now,
      () => {},
    );
    lenient.enqueue(entry({ idempotencyKey: 'EV-D:ImagingStudy', approvalEventId: 'EV-D' }));
    expect(lenient.depth()).toEqual({ pending: 1, manualRequired: 3, total: 4 });
    // 未到排期时间不入 due；等过了首个退避窗口才可被重试循环取走
    expect(lenient.due(nowMs)).toEqual([]);
    expect(lenient.due(nowMs + 30_000).map((e) => e.idempotencyKey)).toEqual(['EV-D:ImagingStudy']);
  });

  it('健康检查暴露队列深度与幂等台账是否挂载', () => {
    const queue = new SqliteWritebackQueue(db, DEFAULT_WRITEBACK_POLICY, now, () => {});
    const plain = makeClient(makeStub().fetchImpl, { queue, idempotency: null });
    expect(plain.health().writebackDepth).toEqual({ pending: 0, manualRequired: 0, total: 0 });
    expect(plain.health().outboundIdempotency).toBe(false);

    const guarded = makeClient(makeStub().fetchImpl, {
      queue,
      idempotency: new OutboundIdempotencyLedger(db, now),
    });
    expect(guarded.health().outboundIdempotency).toBe(true);
    queue.enqueue(entry());
    expect(guarded.health().writebackDepth).toEqual({ pending: 1, manualRequired: 0, total: 1 });
    expect(guarded.health().pendingWriteback).toBe(1);
  });

  it('内存队列保留旧行为：depth() 与 size() 一致', () => {
    const queue = new InMemoryWritebackQueue();
    queue.enqueue(entry());
    expect(queue.depth()).toEqual({ pending: 1, manualRequired: 0, total: 1 });
    expect(queue.size()).toBe(1);
  });
});

/* ── ①③ 持久化 + 幂等去重 ──────────────────────────────────────────────── */

describe('重试队列 · 重启后恢复', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('进程重启（重新打开同一 SQLite 文件）后待回写条目与尝试次数都还在', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ucg-writeback-'));
    dirs.push(dir);
    const file = join(dir, 'gate.db');

    const first = openDatabase(config, { path: file });
    first.prepare(
      `INSERT INTO capture_record (id, accession_no, patient_id_masked, exam_no, status)
       VALUES (7, 'ACC-EXAMPLE-0001', '00*****67', 'EX-EXAMPLE-0001', '已准入')`,
    ).run();
    const queue = new SqliteWritebackQueue(
      first,
      { maxAttempts: 4, baseDelayMs: 1_000, maxDelayMs: 60_000, backoffFactor: 2 },
      now,
      () => {},
    );
    queue.enqueue(entry());
    queue.enqueue(entry());
    expect(queue.list()[0]?.attempts).toBe(2);

    // 模拟进程退出：不 close 前直接再开一个连接也能读到已提交数据（队列深度不为空）
    expect(queue.depth().total).toBe(1);
    first.close();

    const reopened = openDatabase(config, { path: file });
    const restored = new SqliteWritebackQueue(
      reopened,
      { maxAttempts: 4, baseDelayMs: 1_000, maxDelayMs: 60_000, backoffFactor: 2 },
      now,
      () => {},
    );
    const rows = restored.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.attempts).toBe(2);
    expect(rows[0]?.idempotencyKey).toBe('EV-9001:ImagingStudy');
    expect(rows[0]?.body).toEqual({ resourceType: 'ImagingStudy', status: 'alpha-state' });
    reopened.close();
  });

  it('队列 body_json 损坏时不静默丢条目，落到 _parseError 便于人工排障', () => {
    const queue = new SqliteWritebackQueue(db, DEFAULT_WRITEBACK_POLICY, now, () => {});
    queue.enqueue(entry());
    db.prepare('UPDATE outbound_writeback SET body_json = ? WHERE idempotency_key = ?').run(
      '{不是合法 JSON',
      'EV-9001:ImagingStudy',
    );

    const rows = queue.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body['_parseError']).toBe(true);
  });
});

describe('出站幂等 · 同一准入事件只写一次', () => {
  it('重复触发同一准入事件：第二次 0 次出站请求，结果标为「此前已回写」', async () => {
    const { fetchImpl, resourceCalls } = makeStub();
    const client = makeClient(fetchImpl, { idempotency: new OutboundIdempotencyLedger(db, now) });
    const args = { record: makeRecord(), subjectReference: SUBJECT, approvalEventId: 'EV-9001' };

    const first = await client.publishApprovedCapture(args);
    expect(first.ok).toBe(true);
    expect(first.outcome).toBe('written');
    expect(resourceCalls()).toBe(2); // ImagingStudy + DiagnosticReport

    const second = await client.publishApprovedCapture(args);
    expect(second.ok).toBe(true);
    expect(second.outcome).toBe('already_written');
    expect(second.meta.httpCalls).toBe(0);
    expect(resourceCalls()).toBe(2); // 没有第二次 PACS 写入
    expect(client.health().outboundIdempotency).toBe(true);
  });

  it('不同准入事件各写一次，互不压制', async () => {
    const { fetchImpl, resourceCalls } = makeStub();
    const client = makeClient(fetchImpl, { idempotency: new OutboundIdempotencyLedger(db, now) });

    await client.publishApprovedCapture({
      record: makeRecord(),
      subjectReference: SUBJECT,
      approvalEventId: 'EV-9001',
    });
    const second = await client.publishApprovedCapture({
      record: makeRecord(),
      subjectReference: SUBJECT,
      approvalEventId: 'EV-9002',
    });
    expect(second.ok).toBe(true);
    expect(second.outcome).toBe('written');
    expect(resourceCalls()).toBe(4);
  });

  it('半程失败（DiagnosticReport 挂）时只补写报告，复用已落地的 ImagingStudy id', async () => {
    const { fetchImpl, resourceCalls } = makeStub({ failReport: true });
    const queue = new SqliteWritebackQueue(db, DEFAULT_WRITEBACK_POLICY, now, () => {});
    const client = makeClient(fetchImpl, {
      queue,
      idempotency: new OutboundIdempotencyLedger(db, now),
    });

    const first = await client.publishApprovedCapture({
      record: makeRecord(),
      subjectReference: SUBJECT,
      approvalEventId: 'EV-9001',
    });
    expect(first.ok).toBe(false);
    expect(first.outcome).toBe('pending_writeback');
    expect(first.meta.imagingStudyId).toBe('is-1001');
    expect(resourceCalls()).toBe(2);

    // 队列里只有报告一条：检查已写成功，不该再排一次
    expect(queue.list().map((e) => `${e.resourceType}:${e.state}`)).toEqual(['DiagnosticReport:pending']);

    // PACS 恢复后重放同一准入事件：只补 DiagnosticReport，ImagingStudy 不重写
    const { fetchImpl: healthy, resourceCalls: calls } = makeStub();
    const retried = makeClient(healthy, {
      queue,
      idempotency: new OutboundIdempotencyLedger(db, now),
    });
    const replay = await retried.publishApprovedCapture({
      record: makeRecord(),
      subjectReference: SUBJECT,
      approvalEventId: 'EV-9001',
    });
    expect(replay.ok).toBe(true);
    expect(replay.outcome).toBe('written');
    expect(calls()).toBe(1); // 只发了 DiagnosticReport
    expect(replay.meta.imagingStudyId).toBe('is-1001');

    // 台账两份资源都 sent 后，再次触发 0 请求
    const again = await retried.publishApprovedCapture({
      record: makeRecord(),
      subjectReference: SUBJECT,
      approvalEventId: 'EV-9001',
    });
    expect(again.outcome).toBe('already_written');
    expect(calls()).toBe(1);
  });

  it('出站失败不推进也不回退业务状态：记录仍是「已准入」，失败条目落待回写', async () => {
    const { fetchImpl } = makeStub({ failResource: true });
    const queue = new SqliteWritebackQueue(db, DEFAULT_WRITEBACK_POLICY, now, () => {});
    const client = makeClient(fetchImpl, {
      queue,
      idempotency: new OutboundIdempotencyLedger(db, now),
    });

    const result = await client.publishApprovedCapture({
      record: makeRecord(),
      subjectReference: SUBJECT,
      approvalEventId: 'EV-9001',
    });
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('pending_writeback');
    expect(result.detail).toContain('记录状态保持「已准入」不变');

    const status = db.prepare('SELECT status FROM capture_record WHERE id = 7').get() as { status: string };
    expect(status.status).toBe('已准入');

    const row = queue.list()[0];
    expect(row?.state).toBe('pending');
    expect(row?.attempts).toBe(1);
    expect(row?.lastErrorCode).toBe('FHIR_REQUEST_FAILED');
    // 台账保留 claimed：下次重试仍放行，不会被幂等短路掉
    const ledger = new OutboundIdempotencyLedger(db, now);
    expect(ledger.get('EV-9001:ImagingStudy')?.state).toBe('claimed');
  });

  it('未带准入事件 ID 时退化为按检查号建键（兼容旧调用方），同检查号仍不重复写', async () => {
    const { fetchImpl, resourceCalls } = makeStub();
    const client = makeClient(fetchImpl, { idempotency: new OutboundIdempotencyLedger(db, now) });
    const args = { record: makeRecord(), subjectReference: SUBJECT };

    await client.publishApprovedCapture(args);
    const second = await client.publishApprovedCapture(args);

    // 回退键是「检查号:资源类型」：同一检查号重复触发仍被去重，但不同准入事件无法区分——
    // 这是调用方必须尽快补上 approvalEventId 的原因。
    expect(second.ok).toBe(true);
    expect(second.outcome).toBe('already_written');
    expect(second.meta.httpCalls).toBe(0);
    expect(second.meta.imagingStudyId).toBe('is-1001');
    expect(second.meta.diagnosticReportId).toBe('dr-2002');
    expect(resourceCalls()).toBe(2);

    const rows = db
      .prepare('SELECT idempotency_key FROM outbound_idempotency ORDER BY id')
      .all() as { idempotency_key: string }[];
    expect(rows.map((r) => r.idempotency_key)).toEqual([
      'EX-EXAMPLE-0001:ImagingStudy',
      'EX-EXAMPLE-0001:DiagnosticReport',
    ]);
  });

  it('未挂幂等台账时保持旧行为：每次触发都发请求（不静默改变既有调用方语义）', async () => {
    const { fetchImpl, resourceCalls } = makeStub();
    const client = makeClient(fetchImpl, { idempotency: null });
    const args = { record: makeRecord(), subjectReference: SUBJECT, approvalEventId: 'EV-9001' };

    await client.publishApprovedCapture(args);
    await client.publishApprovedCapture(args);
    expect(resourceCalls()).toBe(4);
    expect(client.health().outboundIdempotency).toBe(false);
  });
});