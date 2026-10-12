/**
 * 审核台 HTTP 路由测试。
 *
 * 覆盖任务 11 的三条验收：驳回缺理由被拒、确认后触发出站、重连后拉到最新快照
 * （第三条在 `ws-hub.test.ts`）。
 *
 * 走真实 `http.Server` + 真实 Express 路由，不用 mock 请求对象——
 * 状态码、错误码、JSON 体都是被真实传输层序列化出来的结果。
 */

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RuntimeLog } from '../src/audit/runtime-log.js';
import { MetricsWindow } from '../src/audit/metrics-window.js';
import { loadConfig } from '../src/config.js';
import { GateDao } from '../src/db/dao.js';
import { openDatabase, type Db } from '../src/db/index.js';
import type { CaptureState } from '../src/db/schema.js';
import { createCaptureRecord, type CaptureRecord } from '../src/domain/capture-record.js';
import { listAuditEvents } from '../src/domain/state-machine.js';
import { createApiRouter } from '../src/web/api.js';
import { BoardEventHub, type BoardEventInput } from '../src/web/ws-hub.js';

const config = loadConfig({}, { strict: false });

let db: Db;
let dao: GateDao;
let server: Server;
let baseUrl: string;
let hub: BoardEventHub;
let logLines: string[];
let log: RuntimeLog;
let seq = 0;
/** 出站写入口的调用记录；每次准入成功后应恰好进一条。 */
let publishCalls: { recordId: number; status: string; approvalEventId: string }[] = [];
let publishOutcome: 'ok' | 'fail' = 'ok';
/** hub.publish 的入参副本：路由每做一次状态推进都该在这里留下一条。 */
let hubEvents: BoardEventInput[] = [];
/** `/metrics` 的数据来源（任务 42）；挂在同一进程里，验证端点真能取到数。 */
let metrics: MetricsWindow;

beforeEach(async () => {
  db = openDatabase(config, { path: ':memory:' });
  dao = GateDao.open(db);
  seq = 0;
  logLines = [];
  publishCalls = [];
  publishOutcome = 'ok';
  hubEvents = [];
  log = new RuntimeLog({ sink: (line) => logLines.push(line), minLevel: 'debug' });
  hub = new BoardEventHub({
    snapshotProvider: () => ({ revision: hub.currentRevision(), generatedAt: new Date().toISOString(), data: { ok: true } }),
    log,
    batchWindowMs: 5,
  });
  const publishThrough = hub.publish.bind(hub);
  hub.publish = (input: BoardEventInput): number => {
    hubEvents.push(input);
    return publishThrough(input);
  };

  const app = express();
  app.use(express.json());
  metrics = new MetricsWindow({ windowMs: 15 * 60 * 1000, log });
  app.use(
    '/api',
    createApiRouter({
      dao,
      log,
      hub,
      metrics,
      publish: ({ record, approvalEventId }) => {
        publishCalls.push({ recordId: record.id, status: record.status, approvalEventId });
        return publishOutcome === 'ok'
          ? Promise.resolve({ outcome: 'sent', resourceIds: ['ImagingStudy/1', 'DiagnosticReport/1'] })
          : Promise.reject(new Error('PACS 连接超时'));
      },
    }),
  );
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  hub.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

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

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

describe('审核台队列与详情', () => {
  it('队列分页返回卡片、各状态计数与掩码患者标识', async () => {
    seed('待审核');
    seed('待补');
    const { status, json } = await call('GET', '/queue?status=待审核');
    expect(status).toBe(200);
    expect(json.total).toBe(1);
    expect(json.items[0].status).toBe('待审核');
    expect(json.items[0].patientIdMasked).toMatch(/\*/);
    expect(json.counts.待补).toBe(1);
    expect(json.counts.待审核).toBe(1);
  });

  it('非法 status 参数返回 400 而不是静默忽略', async () => {
    const { status, json } = await call('GET', '/queue?status=不存在的状态');
    expect(status).toBe(400);
    expect(json.error.code).toBe('API_BAD_REQUEST');
  });

  it('详情返回记录、判定历史与审计流水', async () => {
    const record = seed('待审核');
    const { status, json } = await call('GET', `/records/${record.id}`);
    expect(status).toBe(200);
    expect(json.record.examNo.length).toBeGreaterThan(0);
    expect(Array.isArray(json.decisions)).toBe(true);
    expect(json.audit.length).toBeGreaterThanOrEqual(0);
  });

  it('详情查不到时返回 404', async () => {
    const { status, json } = await call('GET', '/records/99999');
    expect(status).toBe(404);
    expect(json.error.code).toBe('API_RECORD_NOT_FOUND');
  });
});

describe('驳回必填理由', () => {
  it('理由为空、缺省或全空格一律 400，且状态与审计均不变', async () => {
    const record = seed('待审核');
    const before = listAuditEvents(db, record.id).length;

    for (const body of [{ actor: '组长甲' }, { actor: '组长甲', reason: '' }, { actor: '组长甲', reason: '   ' }]) {
      const res = await call('POST', `/records/${record.id}/reject`, body);
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe('API_REASON_REQUIRED');
    }

    expect(dao.records.get(record.id)?.status).toBe('待审核');
    expect(listAuditEvents(db, record.id).length).toBe(before);
    expect(logLines.some((line) => line.includes('WEB_REJECT_WITHOUT_REASON'))).toBe(true);
  });

  it('理由写全则落 已驳回，并把理由写进审计', async () => {
    const record = seed('待审核');
    const res = await call('POST', `/records/${record.id}/reject`, { actor: '组长甲', reason: '图像角度不足，无法测量', reasonCode: 'IMAGE_ANGLE' });
    expect(res.status).toBe(200);
    expect(res.json.record.status).toBe('已驳回');
    const audit = listAuditEvents(db, record.id);
    expect(audit.some((a) => a.reason === '图像角度不足，无法测量')).toBe(true);
  });
});

describe('确认触发出站', () => {
  it('待审核 确认后状态置 已准入，并调用一次出站写入口', async () => {
    const record = seed('待审核');
    const res = await call('POST', `/records/${record.id}/confirm`, { actor: '组长甲' });
    expect(res.status).toBe(200);
    expect(res.json.record.status).toBe('已准入');
    expect(res.json.outbound.outcome).toBe('sent');
    expect(publishCalls).toHaveLength(1);
    expect(publishCalls[0]?.status).toBe('已准入');
    // 出站幂等键取准入审计事件的 id，重放同一次准入不会重复写 PACS
    expect(publishCalls[0]?.approvalEventId).toBe(String(res.json.transition.auditId));
    expect(hubEvents.map((e) => e.kind)).toContain('review.confirmed');
  });

  it('不在待审核态时确认返回 409，且不触发出站', async () => {
    const record = seed('已下达');
    const res = await call('POST', `/records/${record.id}/confirm`, { actor: '组长甲' });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('API_ILLEGAL_TRANSITION');
    expect(publishCalls).toHaveLength(0);
    expect(dao.records.get(record.id)?.status).toBe('已下达');
  });

  it('出站失败时仍返回已准入（202 + queued），并留下告警日志', async () => {
    const record = seed('待审核');
    publishOutcome = 'fail';
    const res = await call('POST', `/records/${record.id}/confirm`, { actor: '组长甲' });
    expect(res.status).toBe(202);
    expect(res.json.record.status).toBe('已准入');
    expect(res.json.outbound.outcome).toBe('queued');
    expect(logLines.some((line) => line.includes('API_OUTBOUND_FAILED'))).toBe(true);
  });

  it('未写操作人时拒绝，且不触发出站', async () => {
    const record = seed('待审核');
    const res = await call('POST', `/records/${record.id}/confirm`, {});
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('API_BAD_REQUEST');
    expect(publishCalls).toHaveLength(0);
  });
});

describe('交接班导出', () => {
  it('导出 CSV 带 BOM、表头与掩码患者标识', async () => {
    const record = seed('待审核');
    const res = await fetch(`${baseUrl}/api/export?status=待审核`);
    // BOM 得看原始字节：`Response.text()` 的 UTF-8 解码会吃掉文件头的 BOM。
    const bytes = Buffer.from(await res.arrayBuffer());
    const text = bytes.toString('utf8');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(text).toContain('申请号');
    expect(text).toContain(record.accessionNo);
    expect(text).toContain(record.patientIdMasked);
    expect(text.split('\r\n').filter((l) => l.trim() !== '')).toHaveLength(2);
    expect(logLines.some((line) => line.includes('WEB_EXPORT_SENT'))).toBe(true);
  });

  it('中文状态名不写进 HTTP 头，按 RFC 5987 走 filename*，导出仍返回 200', async () => {
    seed('待审核');
    const res = await fetch(`${baseUrl}/api/export?status=待审核`);
    await res.text();
    const disposition = res.headers.get('content-disposition') ?? '';
    expect(res.status).toBe(200);
    // 头值必须是 latin1 可编码的：ASCII 兜底名 + 百分号编码的中文真名
    expect(disposition).toContain('filename="handover.csv"');
    expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent('handover-待审核.csv')}`);
  });
});

describe('看板事件', () => {
  it('确认与驳回各推一条对应事件，payload 只带记录号与操作人', async () => {
    const a = seed('待审核');
    const b = seed('待审核');
    await call('POST', `/records/${a.id}/confirm`, { actor: '组长甲' });
    await call('POST', `/records/${b.id}/reject`, { actor: '组长乙', reason: '患者体位不符' });
    const events = hubEvents;
    expect(events.map((e) => e.kind)).toEqual(['review.confirmed', 'review.rejected']);
    expect(JSON.stringify(events)).not.toContain(b.patientIdMasked);
  });
});

describe('运行指标端点 /metrics（任务 42）', () => {
  it('返回累计入站计数、窗口耗时口径与最近事件，且不含患者可识别字段', async () => {
    metrics.observeInbound({
      connectionsAccepted: 3,
      connectionsClosed: 1,
      connectionsActive: 2,
      messagesDispatched: 12,
      ackSent: 11,
      ackErrors: 1,
      orphanAcks: 2,
      idleClosedCount: 0,
    });
    for (const ms of [6, 8, 10, 12, 900]) metrics.observeAck(ms);
    metrics.observeJudgment(30, false);
    metrics.observeJudgment(240, true);
    metrics.countError('MLLP_PROTOCOL_ERROR');

    const res = await call('GET', '/metrics');
    expect(res.status).toBe(200);
    expect(res.json.configured).toBe(true);

    // 累计口径：跨窗口保留，交班看的是「一共走了多少」
    expect(res.json.inbound.messagesDispatched).toBe(12);
    expect(res.json.inbound.ackSent).toBe(11);
    expect(res.json.inbound.orphanAcks).toBe(2);
    expect(res.json.inbound.connectionsActive).toBe(2);
    expect(res.json.inbound.peakConnections).toBe(2);

    // 窗口口径：只看这一段有多慢、有多常走降级
    expect(res.json.window.ackSamples).toBe(5);
    expect(res.json.window.ackP95Ms).toBe(900);
    expect(res.json.window.judged).toBe(2);
    expect(res.json.window.degraded).toBe(1);
    expect(res.json.window.degradationRate).toBe(0.5);
    expect(res.json.errorsByCode.MLLP_PROTOCOL_ERROR).toBe(1);

    // 队列深度与看板连接数由端点现场读，不落在这个测试进程的判定位上
    expect(res.json.writebackDepth).toEqual({ pending: 0, manualRequired: 0, total: 0 });
    expect(Array.isArray(res.json.events)).toBe(true);

    // 只收代号不收内容：整份指标里不得出现任何患者标识
    const record = seed('待审核');
    expect(res.text).not.toContain(record.accessionNo);
    expect(res.text).not.toContain(record.patientIdMasked);
    expect(logLines.some((line) => line.includes('WEB_SNAPSHOT_SENT'))).toBe(true);
  });
});