/**
 * 集成级健壮性用例集（任务 45）。
 *
 * 与 `tests/integration-e2e.test.ts`（任务 13）的关系：那份是**主路径 + 单点异常**的端到端验证，
 * 这份是**异常与脏数据的汇总集**——把分散在各模块单测里的失败路径，按任务 45 的口径收成
 * 一套能在真实服务进程（真 MLLP 长连接 + 真 HTTP + 真 SQLite）上跑通的用例，并补上任务 13
 * 没有做的组合：同连接混编、半包多条连发、模型不可达后的看板、FHIR 失败后的**重试成功**、
 * 以及贯穿全程的「确认前出站调用次数恒为 0」硬断言。
 *
 * 八组用例与任务 45 的验收口径一一对应：
 * 1. 启动失败：端口占用 → `MLLP_PORT_IN_USE` + `retryable` + 重试可成功；
 * 2. 编码：utf-8 与 gb18030 在同一条 TCP 连接上混编；
 * 3. 半包与多条报文连发：一条连接挤 4 条报文，按奇数块切碎；
 * 4. 幂等：同一条 ORM 重复回传 3 次，记录数与判定台账都不增；
 * 5. 非法状态迁移 / 三键串台：被拒 + 审计留痕 + 状态不推进；
 * 6. 降级：模型端点不可达时仍逐项给缺项、状态进「待补」、**绝不**自动放行；
 * 7. 回写：FHIR 5xx 入重试队列且状态不回退，重投后落 `sent`；
 * 8. 硬断言：组长确认之前，出站 fetch 调用次数**恒为 0**，且凭据与患者标识不进日志/审计/看板。
 *
 * FHIR 端与模型端用的是**协议级替身**，它们站在集成边界上（分别是「对端 PACS」与
 * 「院内部署的判读模型」），不冒充本产品代码，也不进业务链路。真实凭据位仍然是
 * `FHIR_CLIENT_SECRET` / `MODEL_API_KEY` 两个环境变量，只是本轮不连真端点。
 */

import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { startServer, type RunningServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { decodeFrame, encodeFrame, extractFrames } from '../src/inbound/mllp-connection.js';
import { DEFAULT_PORT_RETRY_DELAY_MS, MllpServerError } from '../src/inbound/mllp-server.js';
import { applyGateDecision, createEngineGateway, decideCapture } from '../src/gate/engine.js';
import { REQUIRED_ACQUISITION_TAGS } from '../src/gate/rules.js';
import { ACQUISITION_TAG_LABELS } from '../src/inbound/parsers/types.js';
import { getCaptureRecord } from '../src/domain/capture-record.js';
import { FhirOutboundClient, type FetchLike } from '../src/outbound/fhir-client.js';
import {
  OutboundIdempotencyLedger,
  SqliteWritebackQueue,
  listAllWritebackEntries,
} from '../src/outbound/writeback-queue.js';

/* ── HL7 报文构造（与任务 13 同口径，避免两套夹具各说各话） ──────────── */

const FS = '|';
const CR = '\r';

function join(...segments: string[][]): string {
  return segments.map((f) => f.join(FS)).join(CR);
}

/** MSH 数组下标 k 对应 MSH-(k+1)，故 MSH-18（字符集）落在下标 17。 */
function msh(messageType: string, controlId: string, charset = 'UNICODE UTF-8'): string[] {
  return ['MSH', '^~\\&', '超声工作站', '示例医院超声科', '超声准入节点', '示例医院', '20260101120000', '', messageType, controlId, 'P', '2.5', '', '', '', '', '', charset];
}

function order(accessionNo: string, patientId: string, controlId: string, charset?: string): string {
  return join(
    charset === undefined ? msh('ORM^O01', controlId) : msh('ORM^O01', controlId, charset),
    ['PID', '1', '', `${patientId}^^^HOSP-A^MR`],
    ['PV1', 'I', '', 'VISIT-ROBUST-001^^^HOSP-A^VN', '', '', '超声科^3'],
    ['ORC', 'NW', 'ORDER-ROBUST-001'],
    ['OBR', '1', '', `${accessionNo}^^^RIS^ACC`, 'US-ABD^肝脏+胆囊超声', 'R'],
    ['OBX', '1', 'TX', 'BODYPART', '', '肝脏、胆囊、胰腺', '', '2', '20260101120000', 'SONO-1'],
  );
}

const ALL_TAG_OBX: string[][] = [
  ['OBX', '1', 'NM', 'FREQ', '', '5.5', 'MHz', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '2', 'NM', 'DEPTH', '', '120', 'mm', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '3', 'NM', 'GAIN', '', '62', 'dB', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '4', 'NM', 'FRAME_RATE', '', '30', 'fps', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '5', 'TX', 'SCALE', '', '5cm 刻度/深度标尺', '', '2', '20260101121500', 'SONO-1'],
  ['OBX', '6', 'TX', 'POSITION', '', '右侧卧位，剑突下', '', '2', '20260101121500', 'SONO-1'],
];

function result(accessionNo: string, examNo: string, patientId: string, controlId: string, tags: number = ALL_TAG_OBX.length, charset?: string): string {
  return join(
    charset === undefined ? msh('ORU^R01', controlId) : msh('ORU^R01', controlId, charset),
    ['PID', '1', '', `${patientId}^^^HOSP-A^MR`],
    ['OBR', '1', '', `${examNo}^^^PACS^ACC`, 'US-ABD^肝脏+胆囊超声', 'R', '', '20260101121500'],
    ...ALL_TAG_OBX.slice(0, tags),
  );
}

/* ── MLLP 客户端 ──────────────────────────────────────────────────────── */

interface Client {
  send(bytes: Buffer): void;
  /** 把一个大缓冲按固定块大小切碎写出去，专门用来制造半包。 */
  sendChunked(bytes: Buffer, chunkSize: number): void;
  waitAcks(count: number): Promise<string[]>;
  close(): Promise<void>;
}

function decodeAckish(frame: Buffer): string {
  try {
    return decodeFrame(frame, 'utf-8');
  } catch {
    return decodeFrame(frame, 'gb18030');
  }
}

function connect(port: number): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const received: string[] = [];
    const waiters: { count: number; resolve: (v: string[]) => void }[] = [];
    let buffer: Buffer = Buffer.alloc(0);

    const pump = (): void => {
      const { frames, rest } = extractFrames(buffer);
      if (frames.length === 0) return;
      buffer = rest;
      for (const frame of frames) {
        received.push(decodeAckish(frame));
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (received.length >= w.count) {
            waiters.splice(i, 1);
            w.resolve([...received]);
          }
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      pump();
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      resolve({
        send: (bytes) => socket.write(bytes),
        sendChunked: (bytes, chunkSize) => {
          for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            socket.write(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
          }
        },
        waitAcks: (count) => {
          if (received.length >= count) return Promise.resolve([...received]);
          return new Promise<string[]>((res) => waiters.push({ count, resolve: res }));
        },
        close: () =>
          new Promise<void>((res) => {
            socket.end(() => {
              socket.destroy();
              res();
            });
          }),
      });
    });
  });
}

/** 取 ACK 的 MSA-1（确认码）与 MSA-2（被确认的原始报文号）。 */
function msa(ack: string): { code: string; originalControlId: string; text: string } {
  const fields = ack.split(CR)[1]!.split(FS);
  return { code: fields[1]!, originalControlId: fields[2]!, text: fields[3] ?? '' };
}

/* ── FHIR 协议级替身 ──────────────────────────────────────────────────── */

interface Call {
  url: string;
  method: string;
  authorization: string;
  body: string;
}

interface StubOptions {
  resourceStatus?: number;
  tokenStatus?: number;
}

function makeFetchStub(options: StubOptions = {}): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const resourceStatus = options.resourceStatus ?? 201;
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method, authorization: headers['authorization'] ?? headers['Authorization'] ?? '', body: String(init?.body ?? '') });

    if (url.includes('/auth/token')) {
      return new Response(JSON.stringify({ access_token: 'token-robust', token_type: 'Bearer', expires_in: 3600 }), {
        status: options.tokenStatus ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ resourceType: 'ImagingStudy', id: 'is-robust-1001' }), {
      status: resourceStatus,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

/* ── 服务启停夹具 ──────────────────────────────────────────────────────── */

const BASE_ENV: NodeJS.ProcessEnv = {
  FHIR_BASE_URL: 'https://fhir.example-hospital.cn',
  FHIR_CLIENT_ID: 'client-under-test',
  FHIR_CLIENT_SECRET: 'secret-under-test',
  FHIR_STATUS_DOMAIN: 'registered,available,completed',
  MLLP_ENCODINGS: 'utf-8,gb18030',
};

const running: RunningServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
});

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/** 每个用例自带独立 SQLite 文件：入站幂等账本会认上次跑测留下的指纹。 */
async function boot(options: { fetchImpl?: FetchLike; mllpPort?: number; dbPath?: string } = {}): Promise<RunningServer> {
  let dbPath = options.dbPath;
  if (dbPath === undefined) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucg-robust-'));
    tempDirs.push(dir);
    dbPath = path.join(dir, 'gate.db');
  }
  const server = await startServer({
    env: BASE_ENV,
    dbPath,
    httpPort: 0,
    mllpPort: options.mllpPort ?? 0,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });
  running.push(server);
  return server;
}

async function getJson(server: RunningServer, urlPath: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${server.httpPort}${urlPath}`);
  return { status: res.status, body: await res.json() };
}

async function postJson(server: RunningServer, urlPath: string, payload: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${server.httpPort}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

async function findRecordId(server: RunningServer, accessionNo: string): Promise<number> {
  const { body } = await getJson(server, '/api/queue?limit=200');
  const hit = (body.items as any[]).find((c) => c.accessionNo === accessionNo);
  if (hit === undefined) throw new Error(`看板上找不到申请号 ${accessionNo} 的采集记录`);
  return hit.id;
}

function countRows(db: { prepare: (sql: string) => { get: () => unknown } }, sql: string): number {
  const row = db.prepare(sql).get() as { n: number } | undefined;
  return row?.n ?? 0;
}

/* ── 1. 启动失败：端口占用 ────────────────────────────────────────────── */

describe('健壮性 · 启动失败', () => {
  it('端口占用时以 MLLP_PORT_IN_USE 明确失败并标记可重试，腾出端口后重试能起来', async () => {
    const first = await boot({ fetchImpl: makeFetchStub().fetchImpl });
    const takenPort = first.mllpPort;

    let caught: unknown = null;
    try {
      await startServer({ env: BASE_ENV, dbPath: ':memory:', httpPort: 0, mllpPort: takenPort, fetchImpl: makeFetchStub().fetchImpl });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MllpServerError);
    expect(caught).toMatchObject({ code: 'MLLP_PORT_IN_USE', retryable: true, retryAfterMs: DEFAULT_PORT_RETRY_DELAY_MS });

    // 失败的那个没留下 HTTP 监听，第一个实例照常应答
    const stillAlive = await fetch(`http://127.0.0.1:${first.httpPort}/api/queue?limit=10`);
    expect(stillAlive.status).toBe(200);

    // 按 retryable=true 的口径重试：端口腾出来后同一个端口能正常监听并应答 MLLP
    running.pop();
    await first.stop();
    const retried = await boot({ fetchImpl: makeFetchStub().fetchImpl, mllpPort: takenPort });
    expect(retried.mllpPort).toBe(takenPort);

    const client = await connect(retried.mllpPort);
    client.send(encodeFrame(order('ACC-ROBUST-PORT-RETRY', 'PATIENT-ROBUST-PORT-RETRY', 'MSG-R-PORT-RETRY'), 'utf-8'));
    const acks = await client.waitAcks(1);
    expect(msa(acks[0]!).code).toBe('AA');
    await client.close();
  });
});

/* ── 2. 编码：同连接 utf-8 + gb18030 混编 ──────────────────────────────── */

describe('健壮性 · 编码协商', () => {
  it('同一条 TCP 连接上先 utf-8 后 gb18030：两条都 AA，gb18030 报文的中文部位完整入库', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-ROBUST-ENC-01';
    const PATIENT = 'PATIENT-ROBUST-ENC-01';
    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG-R-ENC-001'), 'utf-8'));
    const utf8Acks = await client.waitAcks(1);
    expect(msa(utf8Acks[0]!).code).toBe('AA');

    // 换一台工作站：第二条按 MSH-18=GB18030 编码发，检查号里带中文。
    // 连接层必须按帧内声明切换编码——拿第一条的 utf-8 去解 gb18030，
    // 这条会被解成乱码，三键绑定拿到的 examNo 也就跟着错。
    const GB_EXAM_NO = 'US-检查-ROBUST-ENC-01';
    client.send(encodeFrame(result(ACCESSION, GB_EXAM_NO, PATIENT, 'MSG-R-ENC-002', ALL_TAG_OBX.length, 'GB18030'), 'gb18030'));
    const acks = await client.waitAcks(2);
    expect(msa(acks[1]!).code).toBe('AA');

    const { body } = await getJson(server, `/api/records/${await findRecordId(server, ACCESSION)}`);
    // 这三段中文全部来自 gb18030 帧：解错编码这里就是乱码或空
    expect(body.record.examNo).toBe(GB_EXAM_NO);
    expect(body.record.examType).toBe('肝脏+胆囊超声');
    expect(body.record.bodyPart).toBe('肝脏、胆囊、胰腺');
    expect(JSON.stringify(body.record)).not.toMatch(/�/);
    expect(body.record.status).toBe('待审核');

    await client.close();
  });
});

/* ── 3. 半包与多条报文连发 ─────────────────────────────────────────────── */

describe('健壮性 · 半包与连发', () => {
  it('同一条连接挤 4 条报文并按 7 字节切碎：ACK 不多不少、顺序正确、记录数一致', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const burst = Buffer.concat([
      encodeFrame(order('ACC-ROBUST-HALF-01', 'PATIENT-ROBUST-HALF-01', 'MSG-R-HALF-001'), 'utf-8'),
      encodeFrame(result('ACC-ROBUST-HALF-01', 'US-EX-ROBUST-HALF-01', 'PATIENT-ROBUST-HALF-01', 'MSG-R-HALF-002', 2), 'utf-8'),
      encodeFrame(order('ACC-ROBUST-HALF-02', 'PATIENT-ROBUST-HALF-02', 'MSG-R-HALF-003'), 'utf-8'),
      encodeFrame(result('ACC-ROBUST-HALF-02', 'US-EX-ROBUST-HALF-02', 'PATIENT-ROBUST-HALF-02', 'MSG-R-HALF-004'), 'utf-8'),
    ]);

    // 7 字节一刀：每条报文都被切成十几片，帧边界只能靠 VT/FS/CR 重组
    client.sendChunked(burst, 7);
    const acks = await client.waitAcks(4);

    expect(acks).toHaveLength(4);
    expect(acks.map((a) => msa(a).originalControlId)).toEqual([
      'MSG-R-HALF-001',
      'MSG-R-HALF-002',
      'MSG-R-HALF-003',
      'MSG-R-HALF-004',
    ]);
    expect(acks.map((a) => msa(a).code)).toEqual(['AA', 'AA', 'AA', 'AA']);

    const { body } = await getJson(server, '/api/queue?limit=200');
    expect(body.total).toBe(2);
    expect(stub.calls).toHaveLength(0);

    await client.close();
  });
});

/* ── 4. 幂等：重复回传不新增记录 ──────────────────────────────────────── */

describe('健壮性 · 重复回传幂等', () => {
  it('同一条 ORM 连发 3 次：3 个 AA 都标 replayed，记录数与判定台账数不变', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const frame = encodeFrame(order('ACC-ROBUST-IDEM-01', 'PATIENT-ROBUST-IDEM-01', 'MSG-R-IDEM-001'), 'utf-8');
    client.send(frame);
    const first = await client.waitAcks(1);

    const recordsAfterFirst = countRows(server.db, 'SELECT COUNT(*) AS n FROM capture_record');
    const decisionsAfterFirst = countRows(server.db, 'SELECT COUNT(*) AS n FROM gate_decision');

    client.send(frame);
    client.send(frame);
    const acks = await client.waitAcks(3);

    expect(msa(first[0]!).code).toBe('AA');
    expect(msa(first[0]!).text).not.toContain('replayed');
    for (const replay of acks.slice(1)) {
      expect(msa(replay).code).toBe('AA');
      expect(msa(replay).text).toContain('replayed');
    }

    expect(countRows(server.db, 'SELECT COUNT(*) AS n FROM capture_record')).toBe(recordsAfterFirst);
    expect(countRows(server.db, 'SELECT COUNT(*) AS n FROM gate_decision')).toBe(decisionsAfterFirst);
    expect(stub.calls).toHaveLength(0);

    await client.close();
  });
});

/* ── 5. 非法状态迁移 / 三键串台被拒并留审计 ────────────────────────────── */

describe('健壮性 · 非法迁移与串台拒收', () => {
  it('已下达直接确认：409 API_ILLEGAL_TRANSITION，状态与审计都不动，出站 0 次', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    client.send(encodeFrame(order('ACC-ROBUST-IMM-01', 'PATIENT-ROBUST-IMM-01', 'MSG-R-IMM-001'), 'utf-8'));
    await client.waitAcks(1);
    const recordId = await findRecordId(server, 'ACC-ROBUST-IMM-01');

    const before = await getJson(server, `/api/records/${recordId}`);
    const rejected = await postJson(server, `/api/records/${recordId}/confirm`, { actor: '超声科组长-示例' });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe('API_ILLEGAL_TRANSITION');

    const after = await getJson(server, `/api/records/${recordId}`);
    expect(after.body.record.status).toBe('已下达');
    expect(after.body.audit.length).toBe(before.body.audit.length);
    expect(stub.calls).toHaveLength(0);

    await client.close();
  });

  it('三键串台：回 AE BIND_KEY_CONFLICT，拒收审计留 reason_code，原记录状态不推进', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-ROBUST-IMM-02';
    const EXAM_NO = 'US-EX-ROBUST-IMM-02';
    const PATIENT = 'PATIENT-ROBUST-IMM-02';
    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG-R-IMM-011'), 'utf-8'));
    await client.waitAcks(1);
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG-R-IMM-012'), 'utf-8'));
    const bound = await client.waitAcks(2);
    expect(msa(bound[1]!).code).toBe('AA');

    const recordId = await findRecordId(server, ACCESSION);
    const boundState = await getJson(server, `/api/records/${recordId}`);
    expect(boundState.body.record.status).toBe('待审核');

    // 检查号相同、患者标识换成另一串：走到三键核对分支被判串台
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, 'OTHER-VISIT-ROBUST-777', 'MSG-R-IMM-013'), 'utf-8'));
    const acks = await client.waitAcks(3);
    expect(msa(acks[2]!).code).toBe('AE');
    expect(msa(acks[2]!).text).toContain('BIND_KEY_CONFLICT');

    const rejections = server.db
      .prepare(`SELECT actor, reason_code, reason, source, detail_json FROM audit_event WHERE action = '入站拒收' ORDER BY id`)
      .all() as any[];
    const conflict = rejections.find((r) => r.reason_code === 'BIND_KEY_CONFLICT');
    expect(conflict).toBeDefined();
    expect(conflict!.reason).toContain('患者标识');
    expect(conflict!.reason).toContain('串了台');
    expect(conflict!.source).toBe('integration');

    const after = await getJson(server, `/api/records/${recordId}`);
    expect(after.body.record.status).toBe('待审核');
    expect(stub.calls).toHaveLength(0);

    await client.close();
  });
});

/* ── 6. 降级：模型不可达 ───────────────────────────────────────────────── */

describe('健壮性 · 模型不可达降级', () => {
  it('判读端点不可达：结论降级但仍逐项给缺项、状态进待补、绝不自动放行，且凭据不入审计', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-ROBUST-DEG-01';
    const PATIENT = 'PATIENT-ROBUST-DEG-01';
    // 先走完一条正常回传：记录到「待审核」。挑这个前置状态是因为状态机只允许
    // 「待审核 → 待补」（审核退回补录），让下面引擎给出的「待补」是**合法迁移**
    // 而不是被状态机挡下来的非法迁移——降级路径要证明的是判定与落库，不是迁移表。
    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG-R-DEG-001'), 'utf-8'));
    await client.waitAcks(1);
    client.send(encodeFrame(result(ACCESSION, 'US-ROBUST-DEG-01', PATIENT, 'MSG-R-DEG-002'), 'utf-8'));
    await client.waitAcks(1);
    const recordId = await findRecordId(server, ACCESSION);
    expect(getCaptureRecord(server.db, recordId)!.status).toBe('待审核');

    const record = getCaptureRecord(server.db, recordId);
    expect(record).not.toBeNull();

    // 判读模型指向一个没人监听的端口：用真实 fetch，拿到的是 ECONNREFUSED
    const config = loadConfig(
      {
        ...BASE_ENV,
        MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
        MODEL_API_KEY: 'model-secret-under-test',
        MODEL_NAME: 'judge-under-test',
        MODEL_TIMEOUT_MS: '400',
        MODEL_MAX_RETRIES: '0',
      },
      { strict: false },
    );
    const gateway = createEngineGateway({ config, db: server.db, recordId, onError: () => undefined });

    const decision = await decideCapture({
      input: {
        recordKey: record!.examNo,
        bodyPart: record!.bodyPart ?? null,
        examType: record!.examType ?? null,
        urgency: record!.urgency ?? null,
        orderTime: record!.orderTime ?? null,
        capturedAt: record!.capturedAt ?? null,
        params: {},
      },
      gateway,
    });

    expect(decision.modelOutcome).toBe('unreachable');
    expect(decision.degraded).toBe(true);
    expect(decision.needHumanReview).toBe(true);
    expect(decision.nextState).toBe('待补');
    expect(decision.nextState).not.toBe('已准入');
    // 缺项标签形如「频率（FREQ）」：按中文词匹配，编码里带上 tag 便于定位
    const missingLabels = decision.missing.map((f) => f.label);
    for (const tag of REQUIRED_ACQUISITION_TAGS) {
      expect(missingLabels.some((label) => label.includes(ACQUISITION_TAG_LABELS[tag]))).toBe(true);
    }

    const applied = applyGateDecision(server.db, decision, { recordId, actor: 'gate-engine' });
    expect(applied.applied).toBe(true);

    const detail = await getJson(server, `/api/records/${recordId}`);
    expect(detail.body.record.status).toBe('待补');
    expect(detail.body.latestDecision.degraded).toBe(true);
    expect(detail.body.latestDecision.degradeReason).toBe('model:unreachable');
    expect(detail.body.latestDecision.needHumanReview).toBe(true);

    // 看板技师卡片仍逐项列出中文缺项——降级不是「什么都不说」
    const sync = await getJson(server, '/board/sync');
    const lane = (sync.body.lanes.technician as any[]).find((c) => c.recordId === recordId);
    expect(lane).toBeDefined();
    for (const tag of REQUIRED_ACQUISITION_TAGS) {
      expect(lane!.html).toContain(ACQUISITION_TAG_LABELS[tag]);
    }

    // 模型调用元数据落审计，且凭据只出现在 authorization 头、不进任何一列
    const calls = server.db.prepare('SELECT outcome, degraded, detail, model FROM model_call ORDER BY id').all() as any[];
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.outcome === 'unreachable')).toBe(true);
    expect(calls.every((c) => c.degraded === 1)).toBe(true);
    expect(JSON.stringify(calls)).not.toContain('model-secret-under-test');
    expect(JSON.stringify(detail.body.audit)).not.toContain('model-secret-under-test');
    expect(JSON.stringify(detail.body.audit)).not.toContain(PATIENT);

    await client.close();
  });
});

/* ── 7. 回写：FHIR 5xx 入重试队列且状态不回退 ─────────────────────────── */

describe('健壮性 · 出站失败与重试', () => {
  it('FHIR 5xx：准入状态不回退、条目 pending 且约了退避时刻；同 approvalEventId 重投后落 sent', async () => {
    const failing = makeFetchStub({ resourceStatus: 503 });
    const server = await boot({ fetchImpl: failing.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-ROBUST-WB-01';
    const EXAM_NO = 'US-EX-ROBUST-WB-01';
    const PATIENT = 'PATIENT-ROBUST-WB-01';
    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG-R-WB-001'), 'utf-8'));
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG-R-WB-002'), 'utf-8'));
    const acks = await client.waitAcks(2);
    expect(msa(acks[1]!).code).toBe('AA');

    const recordId = await findRecordId(server, ACCESSION);
    const confirmed = await postJson(server, `/api/records/${recordId}/confirm`, { actor: '超声科组长-示例' });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.record.status).toBe('已准入');
    expect(confirmed.body.outbound.outcome).toBe('pending_writeback');

    const queued = listAllWritebackEntries(server.db);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.state).toBe('pending');
    expect(queued[0]!.resourceType).toBe('ImagingStudy');
    expect(queued[0]!.attempts).toBe(1);
    expect(Date.parse(queued[0]!.nextAttemptAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(queued[0]!.lastErrorCode).toBe('FHIR_REQUEST_FAILED');

    const sync = await getJson(server, '/board/sync');
    const wbLane = (sync.body.lanes.writeback as any[]).find((c) => c.recordId === recordId);
    expect(wbLane).toBeDefined();
    expect(wbLane!.html).not.toContain('已回写');

    // 重投：换一个能通的 FHIR 替身，拿同一个 approvalEventId 再跑一次出站
    const healthy = makeFetchStub();
    const retryClient = new FhirOutboundClient(loadConfig(BASE_ENV, { strict: false }), {
      queue: new SqliteWritebackQueue(server.db),
      idempotency: new OutboundIdempotencyLedger(server.db),
      fetchImpl: healthy.fetchImpl,
    });
    const record = server.dao.records.get(recordId)!;
    const retried = await retryClient.publishApprovedCapture({
      record,
      subjectReference: `Patient/${PATIENT}`,
      approvalEventId: queued[0]!.approvalEventId,
    });

    expect(retried.ok).toBe(true);
    expect(retried.outcome).toBe('written');
    const resourceCalls = healthy.calls.filter((c) => !c.url.includes('/auth/token'));
    expect(resourceCalls.map((c) => c.url)).toEqual([
      expect.stringContaining('/ImagingStudy'),
      expect.stringContaining('/DiagnosticReport'),
    ]);

    const settled = listAllWritebackEntries(server.db);
    expect(settled.every((e) => e.state === 'sent')).toBe(true);

    // 再投一次：幂等账本挡住，一个字节都不发
    const third = await retryClient.publishApprovedCapture({
      record,
      subjectReference: `Patient/${PATIENT}`,
      approvalEventId: queued[0]!.approvalEventId,
    });
    expect(third.outcome).toBe('already_written');
    expect(third.meta.httpCalls).toBe(0);
    expect(healthy.calls.filter((c) => !c.url.includes('/auth/token'))).toHaveLength(2);

    await client.close();
  });
});

/* ── 8. 硬断言：确认前出站调用恒为 0，且凭据与患者标识不外泄 ──────────── */

describe('健壮性 · 确认前出站恒为 0', () => {
  it('从下达、回传缺项、补齐到待审核的每一步，出站 fetch 次数都必须是 0；确认后才允许发出', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-ROBUST-ZERO-01';
    const EXAM_NO = 'US-EX-ROBUST-ZERO-01';
    const PATIENT = 'PATIENT-ROBUST-ZERO-01';

    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG-R-ZERO-001'), 'utf-8'));
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG-R-ZERO-002', 2), 'utf-8'));
    const first = await client.waitAcks(2);
    expect(msa(first[1]!).code).toBe('AA');
    expect(stub.calls).toHaveLength(0);

    const recordId = await findRecordId(server, ACCESSION);
    expect((await getJson(server, `/api/records/${recordId}`)).body.record.status).toBe('待补');
    await getJson(server, '/api/queue?limit=200');
    await getJson(server, '/board/sync');
    expect(stub.calls).toHaveLength(0);

    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG-R-ZERO-003'), 'utf-8'));
    const second = await client.waitAcks(3);
    expect(msa(second[2]!).code).toBe('AA');
    expect(stub.calls).toHaveLength(0);

    const beforeConfirm = await getJson(server, `/api/records/${recordId}`);
    expect(beforeConfirm.body.record.status).toBe('待审核');
    expect(beforeConfirm.body.audit.length).toBeGreaterThan(0);
    expect(stub.calls).toHaveLength(0);

    // 看板与导出里也不许出现明文患者标识
    const boardHtml = await (await fetch(`http://127.0.0.1:${server.httpPort}/board`)).text();
    expect(boardHtml).not.toContain(PATIENT);
    const exportText = await (await fetch(`http://127.0.0.1:${server.httpPort}/api/export`)).text();
    expect(exportText).not.toContain(PATIENT);
    expect(JSON.stringify(beforeConfirm.body.audit)).not.toContain(PATIENT);

    const confirmed = await postJson(server, `/api/records/${recordId}/confirm`, { actor: '超声科组长-示例' });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.record.status).toBe('已准入');

    // 只有组长点了确认，出站才开始发；且凭据只在 authorization 头里
    expect(stub.calls.length).toBeGreaterThan(0);
    expect(stub.calls.filter((c) => c.url.includes('/auth/token'))).toHaveLength(1);
    for (const call of stub.calls) {
      expect(call.authorization).not.toContain('secret-under-test');
    }
    expect(JSON.stringify(stub.calls)).not.toContain('secret-under-test');

    await client.close();
  });
});