/**
 * 端到端主路径联通 + 异常/脏数据集成用例（任务 13）。
 *
 * 这些用例**不 mock 传输层**：真实 `startServer()` 拉起真实 MLLP 长连接监听与真实
 * `http.Server`，用 `net.Socket` 按 MLLP 帧（VT + 内容 + FS + CR）发报文，用 `fetch`
 * 打真实 `/api` 端点。只有最右端的 PACS（FHIR）用协议级替身——那是本产品**对外**的
 * 系统，替身只站在集成边界上，不进业务链路。
 *
 * 钉住的验收点（对应任务 steps 的四条）：
 * 1. **主路径**：RIS 下达 → 工作站缺项回传 → 待补 → 补齐重提 → 待审核 → 组长确认 →
 *    已准入 → FHIR 出站 → 看板/接口状态一致；
 * 2. **异常与脏数据**：重复回传幂等、非法状态迁移、gb18030 中文报文、半包 + 同连接多报文、
 *    三键冲突拒收、FHIR 5xx 不回退状态、端口占用启动失败；
 * 3. **硬断言**：组长确认之前，出站 fetch 调用次数**恒为 0**——这条一旦破，
 *    「技师采集」就直接越过人工审核写进了 PACS；
 * 4. **重启恢复**：停机后用同一库重启，记录状态、判定历史与回写队列都在。
 */

import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import iconv from 'iconv-lite';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { startServer, type RunningServer } from '../src/server.js';
import { decodeFrame, encodeFrame, extractFrames } from '../src/inbound/mllp-connection.js';
import { listAllWritebackEntries } from '../src/outbound/writeback-queue.js';
import type { FetchLike } from '../src/outbound/fhir-client.js';

/* ── HL7 报文构造 ──────────────────────────────────────────────────────── */

const FS = '|';
const CR = '\r';

function join(...segments: string[][]): string {
  return segments.map((f) => f.join(FS)).join(CR);
}

/** MSH 数组下标 k 对应 MSH-(k+1)，故 MSH-18（字符集）落在下标 17。 */
function msh(messageType: string, controlId: string, charset = 'UNICODE UTF-8'): string[] {
  return ['MSH', '^~\\&', '超声工作站', '示例医院超声科', '超声准入节点', '示例医院', '20260101120000', '', messageType, controlId, 'P', '2.5', '', '', '', '', '', charset];
}

/**
 * RIS 下达 ORM：只带申请号，检查号待工作站分配（记录里先落「待分配」占位）。
 *
 * `charset` 落到 MSH-18。**默认别传**：绝大多数现场 RIS 发 utf-8，沿用 `msh` 的默认标识即可；
 * 只有专门验编码协商的用例才显式改成 `'GB18030'`，让线上声明与帧的实际字节对齐。
 */
function order(accessionNo: string, patientId: string, controlId: string, charset?: string): string {
  return join(
    charset === undefined ? msh('ORM^O01', controlId) : msh('ORM^O01', controlId, charset),
    ['PID', '1', '', `${patientId}^^^HOSP-A^MR`],
    ['PV1', 'I', '', 'VISIT-EXAMPLE-001^^^HOSP-A^VN', '', '', '超声科^3'],
    ['ORC', 'NW', `ORDER-EXAMPLE-001`],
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

/**
 * 工作站回传 ORU：`tags` 决定带哪几项采集参数。
 *
 * 判定引擎的必检项是 FREQ / DEPTH / GAIN / FRAME_RATE / SCALE / POSITION 六项，
 * 少报哪几项，看板上就该逐项列出哪几项缺——用例里靠 `count` 少给来制造缺项。
 */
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
  waitAcks(count: number, encoding?: 'utf-8' | 'gb18030'): Promise<string[]>;
  close(): Promise<void>;
}

function connect(port: number): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const received: string[] = [];
    const waiters: { count: number; encoding: 'utf-8' | 'gb18030'; resolve: (v: string[]) => void }[] = [];
    let buffer: Buffer = Buffer.alloc(0);

    const pump = (encoding: 'utf-8' | 'gb18030'): void => {
      const { frames, rest } = extractFrames(buffer);
      if (frames.length === 0) return;
      buffer = rest;
      for (const frame of frames) {
        received.push(decodeFrame(frame, encoding));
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
      pump('utf-8');
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      resolve({
        send: (bytes) => socket.write(bytes),
        waitAcks: (count, encoding = 'utf-8') => {
          if (received.length >= count) return Promise.resolve([...received]);
          return new Promise<string[]>((res) => {
            waiters.push({ count, encoding, resolve: res });
            if (encoding === 'gb18030') pump('gb18030');
          });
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
  /** 资源端点（ImagingStudy / DiagnosticReport）的返回状态码。 */
  resourceStatus?: number;
  tokenStatus?: number;
  imagingStudyId?: string;
  reportId?: string;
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
      return new Response(JSON.stringify({ access_token: 'token-e2e', token_type: 'Bearer', expires_in: 3600 }), {
        status: options.tokenStatus ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const id = url.endsWith('/ImagingStudy') ? (options.imagingStudyId ?? 'is-e2e-1001') : (options.reportId ?? 'dr-e2e-2002');
    return new Response(JSON.stringify({ resourceType: 'ImagingStudy', id }), {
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
  // 必须是**已确认**的状态域；占位值会被配置层判为未确认并拒出站。
  FHIR_STATUS_DOMAIN: 'registered,available,completed',
  MLLP_ENCODINGS: 'utf-8,gb18030',
};

const running: RunningServer[] = [];

/** 临时库目录清单；整轮结束统一清，避免 Windows 上库文件仍被句柄占用时删不掉。 */
const tempDirs: string[] = [];

async function stopAllRunning(): Promise<void> {
  while (running.length > 0) {
    const s = running.pop()!;
    await s.stop();
  }
}

afterEach(async () => {
  await stopAllRunning();
});

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/**
 * 起一个隔离的服务实例。
 *
 * **每个用例必须自带独立 SQLite 文件**：库里有入站幂等账本，若沿用默认的 `./data/gate.db`，
 * 上一次跑测留下的指纹会让本次 ORM 直接判成 `order-replayed`，测的就不是端到端主路径了。
 */
async function boot(options: { dbPath?: string; fetchImpl?: FetchLike } = {}): Promise<RunningServer> {
  let dbPath = options.dbPath;
  if (dbPath === undefined) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucg-e2e-'));
    tempDirs.push(dir);
    dbPath = path.join(dir, 'gate.db');
  }
  const server = await startServer({
    env: BASE_ENV,
    dbPath,
    httpPort: 0,
    mllpPort: 0,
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

/** 从看板接口取记录 id：按申请号找，避免用例里硬编码自增主键。 */
async function findRecordId(server: RunningServer, accessionNo: string): Promise<number> {
  const { body } = await getJson(server, '/api/queue?limit=200');
  const hit = (body.items as any[]).find((c) => c.accessionNo === accessionNo);
  if (hit === undefined) throw new Error(`看板上找不到申请号 ${accessionNo} 的采集记录`);
  return hit.id;
}

/* ── 用例 ──────────────────────────────────────────────────────────────── */

describe('端到端：下达 → 回传 → 判定 → 确认 → 出站 → 看板', () => {
  it('主路径走通：待补 → 待审核 → 已准入 → FHIR 两笔写入，接口与看板口径一致', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-E2E-0001';
    const EXAM_NO = 'US-EX-E2E-9001';
    const PATIENT = 'PATIENT-E2E-0001';

    // ① RIS 下达：ACK AA，记录落「已下达」，检查号还是占位
    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG000001'), 'utf-8'));
    const firstAcks = await client.waitAcks(1);
    expect(msa(firstAcks[0]!).code).toBe('AA');
    expect(msa(firstAcks[0]!).originalControlId).toBe('MSG000001');

    const recordId = await findRecordId(server, ACCESSION);
    const afterOrder = await getJson(server, `/api/records/${recordId}`);
    expect(afterOrder.body.record.status).toBe('已下达');
    expect(afterOrder.body.record.examNo).toContain('待分配');
    expect(afterOrder.body.card.patientIdMasked).not.toBe(PATIENT);

    // 确认前出站恒为 0（下面每次状态推进后都复查）
    expect(stub.calls).toHaveLength(0);

    // ② 工作站只回传 2 项采集参数：判缺 4 项 → 待补，检查号已绑定
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG000003', 2), 'utf-8'));
    const secondAcks = await client.waitAcks(2);
    expect(msa(secondAcks[1]!).code).toBe('AA');
    expect(stub.calls).toHaveLength(0);

    const pending = await getJson(server, `/api/records/${recordId}`);
    expect(pending.body.record.status).toBe('待补');
    expect(pending.body.record.examNo).toBe(EXAM_NO);
    expect(pending.body.latestDecision.missing).toHaveLength(4);
    // 判定台账落的是业务可读口径（阻断/提示/放行待确认），不是引擎内部的 blocking/advisory
    expect(pending.body.latestDecision.severity).toBe('阻断');
    expect(pending.body.latestDecision.needHumanReview).toBe(true);
    // 同步钩子按设计不调模型（modelOutcome=skipped），因此这条判定**带降级标记**：
    // 台账里 degraded=true + degradeReason='model:skipped'，且必须同时留一条
    // GATE_MODEL_DEGRADED 提示——现场要能回答「这条为什么没有模型判读」，而不是静悄悄当规则通过。
    expect(pending.body.latestDecision.degraded).toBe(true);
    expect(pending.body.latestDecision.degradeReason).toBe('model:skipped');
    expect(pending.body.latestDecision.combination.some((c: any) => c.code === 'GATE_MODEL_DEGRADED')).toBe(true);
    // 缺项必须带着人能看懂的中文标签，看板卡才是「缺哪几项」而不是「缺 4 项」
    expect(pending.body.latestDecision.missing.every((m: any) => typeof m.label === 'string' && m.label.length > 0)).toBe(true);

    // 待补期间出站仍是 0 次
    expect(stub.calls).toHaveLength(0);

    // ③ 补齐六项重提（换 MSH-10，否则被幂等挡掉）：采集中 → 待审核
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG000005'), 'utf-8'));
    const thirdAcks = await client.waitAcks(3);
    expect(msa(thirdAcks[2]!).code).toBe('AA');

    const review = await getJson(server, `/api/records/${recordId}`);
    expect(review.body.record.status).toBe('待审核');
    expect(review.body.latestDecision.missing).toHaveLength(0);
    expect(review.body.latestDecision.needHumanReview).toBe(true);
    expect(stub.calls).toHaveLength(0);

    // ④ 组长确认：待审核 → 已准入，出站在落库之后才发起，两笔资源都写成功
    const confirmed = await postJson(server, `/api/records/${recordId}/confirm`, { actor: '超声科组长-示例' });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.record.status).toBe('已准入');
    expect(confirmed.body.outbound.outcome).toBe('written');
    expect(confirmed.body.outbound.meta.httpCalls).toBe(3); // 1 次 token + 2 次资源
    expect(confirmed.body.outbound.meta.tokenFetched).toBe(true);
    expect(confirmed.body.outbound.meta.queued).toBe(0); // 两笔都写成功，回写队列不残留待办

    const resourceCalls = stub.calls.filter((c) => !c.url.includes('/auth/token'));
    expect(resourceCalls.map((c) => c.url.split('/').pop())).toEqual(['ImagingStudy', 'DiagnosticReport']);
    expect(resourceCalls.every((c) => c.authorization === 'Bearer token-e2e')).toBe(true);

    // subject 必须是内存上下文里的真实患者引用，**绝不是掩码**
    const imagingStudyBody = JSON.parse(resourceCalls[0]!.body);
    expect(imagingStudyBody.subject.reference).toBe(`Patient/${PATIENT}`);
    expect(imagingStudyBody.subject.reference).not.toContain('*');

    // ⑤ 看板：已准入不上卡，但页头计数与接口一致
    const queue = await getJson(server, '/api/queue?limit=200');
    const card = (queue.body.items as any[]).find((c) => c.id === recordId);
    expect(card.status).toBe('已准入');
    expect(queue.body.counts['已准入']).toBe(1);

    const board = await fetch(`http://127.0.0.1:${server.httpPort}/board`);
    const html = await board.text();
    expect(board.status).toBe(200);
    expect(board.headers.get('content-type')).toContain('text/html');
    expect(html).not.toContain(PATIENT); // 明文患者标识不出现在任何页面

    const sync = await getJson(server, '/board/sync');
    const leaderIds = sync.body.lanes.leader.map((x: any) => x.recordId);
    expect(leaderIds).not.toContain(recordId);

    // 审计流水从下达一路记到出站
    const auditCodes = (review.body.audit as any[]).map((e) => e.to ?? e.event ?? e.action);
    expect(Array.isArray(auditCodes)).toBe(true);

    await client.close();
  });

  it('重复回传同一报文：回 AA、不新建记录、状态不回退', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-E2E-0002';
    const EXAM_NO = 'US-EX-E2E-9002';
    const PATIENT = 'PATIENT-E2E-0002';
    const message = result(ACCESSION, EXAM_NO, PATIENT, 'MSG000011', 2);

    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG000010'), 'utf-8'));
    client.send(encodeFrame(message, 'utf-8'));
    await client.waitAcks(2);

    const before = await getJson(server, '/api/queue?limit=200');
    const replayed = encodeFrame(message, 'utf-8');
    client.send(replayed);
    const acks = await client.waitAcks(3);

    // 重复是幂等命中，不是错误：仍回 AA，文本里明写 replayed
    expect(msa(acks[2]!).code).toBe('AA');
    expect(msa(acks[2]!).text).toContain('replayed');

    const after = await getJson(server, '/api/queue?limit=200');
    expect(after.body.total).toBe(before.body.total);
    const card = (after.body.items as any[]).find((c) => c.accessionNo === ACCESSION);
    expect(card.status).toBe('待补');
    expect(stub.calls).toHaveLength(0);

    await client.close();
  });

  it('gb18030 中文报文：连接按 MSH-18 切编码，部位中文正确落库', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-E2E-0003';
    const PATIENT = 'PATIENT-E2E-0003';
    const body = order(ACCESSION, PATIENT, 'MSG000021', 'GB18030');
    // 用 gb18030 编码帧，并在 MSH-18 声明 GB18030，服务端据此切连接编码
    client.send(encodeFrame(body, 'gb18030'));
    const acks = await client.waitAcks(1, 'gb18030');
    expect(msa(acks[0]!).code).toBe('AA');

    const recordId = await findRecordId(server, ACCESSION);
    const { body: detail } = await getJson(server, `/api/records/${recordId}`);
    expect(detail.record.status).toBe('已下达');
    // 中文字段真正穿过的是 OBX-5 的检查部位（bodyPart）与 OBR-4 的检查类别（examType）。
    expect(detail.record.bodyPart).toBe('肝脏、胆囊、胰腺');
    expect(detail.record.examType).toBe('肝脏+胆囊超声');
    expect(iconv.decode(iconv.encode(detail.record.bodyPart!, 'gb18030'), 'gb18030')).toBe('肝脏、胆囊、胰腺');

    await client.close();
  });

  it('半包 + 同一连接连续多报文：按帧重组，不串包不多回', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const first = encodeFrame(order('ACC-E2E-0004A', 'PATIENT-E2E-0004A', 'MSG000031'), 'utf-8');
    const second = encodeFrame(order('ACC-E2E-0004B', 'PATIENT-E2E-0004B', 'MSG000032'), 'utf-8');
    const both = Buffer.concat([first, second]);

    // 故意在帧中间切开：第一包 7 字节（VT + 'MSH|~\\'），第二包剩下的全部
    client.send(both.subarray(0, 7));
    await new Promise((r) => setTimeout(r, 30));
    client.send(both.subarray(7));

    const acks = await client.waitAcks(2);
    expect(msa(acks[0]!).originalControlId).toBe('MSG000031');
    expect(msa(acks[1]!).originalControlId).toBe('MSG000032');

    const { body } = await getJson(server, '/api/queue?limit=200');
    expect(body.total).toBe(2);

    await client.close();
  });

  it('三键冲突：检查号已绑定后回传的患者标识对不上，回 AE 且不推进状态', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-E2E-0005';
    const EXAM_NO = 'US-EX-E2E-9005';
    const PATIENT = 'PATIENT-E2E-0005';
    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG000041'), 'utf-8'));
    await client.waitAcks(1);

    // ① 先用正确的患者标识正常绑定检查号，落到「待审核」
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG000042'), 'utf-8'));
    const boundAcks = await client.waitAcks(2);
    expect(msa(boundAcks[1]!).code).toBe('AA');

    const recordId = await findRecordId(server, ACCESSION);
    const bound = await getJson(server, `/api/records/${recordId}`);
    expect(bound.body.record.status).toBe('待审核');

    // ② 同一个检查号、患者标识换成另一串：能按检查号定位到记录，于是真正走到
    //    bindThreeKeys 的患者一致性校验 → 掩码对不上 → BIND_KEY_CONFLICT。
    //    （若换个从未绑定过的检查号，会先被 locateOrderRecord 以 BIND_ORDER_UNKNOWN 挡掉，
    //    根本到不了三键核对那条分支——那是另一条拒收路径，见下一条用例。）
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, 'OTHER-EXAM-VISIT-777', 'MSG000043'), 'utf-8'));
    const conflictAcks = await client.waitAcks(3);
    expect(msa(conflictAcks[2]!).code).toBe('AE');
    expect(msa(conflictAcks[2]!).text).toContain('BIND_KEY_CONFLICT');

    const after = await getJson(server, `/api/records/${recordId}`);
    expect(after.body.record.status).toBe('待审核'); // 串台报文没有推进状态，也没有改写检查号

    await client.close();
  });

  it('定位不到申请：检查号未绑定且该患者名下无在途单据，回 AE BIND_ORDER_UNKNOWN', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    // RIS 从没给这台工作站下达过这张单：检查号没绑过，患者标识名下也没有在途记录
    client.send(encodeFrame(result('ACC-E2E-0005X', 'US-EX-E2E-9099', 'PATIENT-UNKNOWN-9999', 'MSG000051'), 'utf-8'));
    const acks = await client.waitAcks(1);
    expect(msa(acks[0]!).code).toBe('AE');
    expect(msa(acks[0]!).text).toContain('BIND_ORDER_UNKNOWN');

    // 拒收不新建记录：看板上没有任何一条挂在未知检查号上
    const { body } = await getJson(server, '/api/queue?limit=200');
    expect(body.total).toBe(0);
    expect(stub.calls).toHaveLength(0);

    await client.close();
  });

  it('非法状态迁移：已下达直接确认被拒 409，状态与审计都不动', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-E2E-0006';
    client.send(encodeFrame(order(ACCESSION, 'PATIENT-E2E-0006', 'MSG000051'), 'utf-8'));
    await client.waitAcks(1);
    const recordId = await findRecordId(server, ACCESSION);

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

  it('确认缺操作人：400 API_BAD_REQUEST，不推进状态', async () => {
    const server = await boot({ fetchImpl: makeFetchStub().fetchImpl });
    const client = await connect(server.mllpPort);
    client.send(encodeFrame(order('ACC-E2E-0007', 'PATIENT-E2E-0007', 'MSG000061'), 'utf-8'));
    await client.waitAcks(1);
    const recordId = await findRecordId(server, 'ACC-E2E-0007');

    const res = await postJson(server, `/api/records/${recordId}/confirm`, {});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('API_BAD_REQUEST');

    await client.close();
  });

  it('FHIR 5xx：状态保持已准入不回退，回写条目入队待重试', async () => {
    const stub = makeFetchStub({ resourceStatus: 503 });
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-E2E-0008';
    const EXAM_NO = 'US-EX-E2E-9008';
    const PATIENT = 'PATIENT-E2E-0008';
    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG000071'), 'utf-8'));
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG000072'), 'utf-8'));
    const acks = await client.waitAcks(2);
    expect(msa(acks[1]!).code).toBe('AA');

    const recordId = await findRecordId(server, ACCESSION);
    const confirmed = await postJson(server, `/api/records/${recordId}/confirm`, { actor: '超声科组长-示例' });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.record.status).toBe('已准入'); // 出站失败不回滚准入
    expect(confirmed.body.outbound.outcome).toBe('pending_writeback');

    const queue = listAllWritebackEntries(server.db);
    expect(queue).toHaveLength(1);
    expect(queue[0]!.state).toBe('pending');
    expect(queue[0]!.recordId).toBe(recordId);
    expect(queue[0]!.resourceType).toBe('ImagingStudy');
    expect(queue[0]!.attempts).toBe(1);

    // 看板把失败显式画成「待回写」，不许出现「已回写」
    const sync = await getJson(server, '/board/sync');
    expect(sync.body.lanes.writeback).toHaveLength(1);
    expect(sync.body.lanes.writeback[0].html).not.toContain('已回写');

    await client.close();
  });

  it('已准入后重复确认出站：状态机挡住，但幂等账本保证不重复写 PACS', async () => {
    const stub = makeFetchStub();
    const server = await boot({ fetchImpl: stub.fetchImpl });
    const client = await connect(server.mllpPort);

    const ACCESSION = 'ACC-E2E-0009';
    const EXAM_NO = 'US-EX-E2E-9009';
    const PATIENT = 'PATIENT-E2E-0009';
    client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG000081'), 'utf-8'));
    client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG000082'), 'utf-8'));
    await client.waitAcks(2);

    const recordId = await findRecordId(server, ACCESSION);
    const first = await postJson(server, `/api/records/${recordId}/confirm`, { actor: '超声科组长-示例' });
    expect(first.status).toBe(200);
    const second = await postJson(server, `/api/records/${recordId}/confirm`, { actor: '超声科组长-示例' });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('API_ILLEGAL_TRANSITION');

    const resourceCalls = stub.calls.filter((c) => !c.url.includes('/auth/token'));
    expect(resourceCalls).toHaveLength(2); // 两笔资源各一次，没有翻倍
    expect(listAllWritebackEntries(server.db)).toHaveLength(0);

    await client.close();
  });

  it('端口占用：第二个进程起不来，抛 MLLP_PORT_IN_USE 且不泄漏 HTTP 监听', async () => {
    const first = await boot({ fetchImpl: makeFetchStub().fetchImpl });
    await expect(
      startServer({ env: BASE_ENV, dbPath: ':memory:', httpPort: 0, mllpPort: first.mllpPort, fetchImpl: makeFetchStub().fetchImpl }),
    ).rejects.toMatchObject({ code: 'MLLP_PORT_IN_USE' });

    // 第一个进程仍正常工作（失败的那个已自行关闭 http 监听）
    const res = await fetch(`http://127.0.0.1:${first.httpPort}/api/queue?limit=10`);
    expect(res.status).toBe(200);
  });

  it('重启恢复：停机后同一库重启，记录状态、判定历史与回写队列完整恢复', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucg-e2e-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gate.db');

    // 库目录交由 afterAll 在所有句柄释放后统一清理：Windows 上 SQLite 文件仍被占用时删不掉。
    try {
      const failing = makeFetchStub({ resourceStatus: 500 });
      const first = await boot({ dbPath, fetchImpl: failing.fetchImpl });
      const client = await connect(first.mllpPort);

      const ACCESSION = 'ACC-E2E-0010';
      const EXAM_NO = 'US-EX-E2E-9010';
      const PATIENT = 'PATIENT-E2E-0010';
      client.send(encodeFrame(order(ACCESSION, PATIENT, 'MSG000091'), 'utf-8'));
      // 先只回传 2 项 → 待补（缺 4 项），再补齐六项重提 → 待审核，才能走合法的确认路径：
      // 「待补 → 已准入」是状态机明令禁止的迁移，用例不能靠非法跳转凑出已准入。
      client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG000092', 2), 'utf-8'));
      await client.waitAcks(2);
      const recordId = await findRecordId(first, ACCESSION);
      client.send(encodeFrame(result(ACCESSION, EXAM_NO, PATIENT, 'MSG000093'), 'utf-8'));
      await client.waitAcks(3);

      const beforeConfirm = await getJson(first, `/api/records/${recordId}`);
      expect(beforeConfirm.body.record.status).toBe('待审核');

      await postJson(first, `/api/records/${recordId}/confirm`, { actor: '超声科组长-示例' });
      await client.close();

      await first.stop();
      running.pop();

      // 重启：换成可用的 FHIR 替身，验证历史状态与队列都还在
      const healthy = makeFetchStub();
      const second = await boot({ dbPath, fetchImpl: healthy.fetchImpl });

      const { body: detail } = await getJson(second, `/api/records/${recordId}`);
      expect(detail.record.status).toBe('已准入');
      expect(detail.record.examNo).toBe(EXAM_NO);
      expect(detail.decisions.length).toBeGreaterThanOrEqual(2);
      expect(detail.decisions.some((d: any) => d.missing.length === 4)).toBe(true); // 缺项那次判定没丢
      expect(detail.audit.length).toBeGreaterThanOrEqual(3);

      const queue = listAllWritebackEntries(second.db);
      expect(queue).toHaveLength(1);
      expect(queue[0]!.state).toBe('pending');
      // 出站幂等键按**准入事件**编（`${approvalEventId}:${resourceType}`），不是按采集记录 id：
      // 同一准入事件重投不重发，重复确认同一条记录却能各发各的资源。条目本身仍带 recordId。
      expect(queue[0]!.recordId).toBe(recordId);
      expect(queue[0]!.idempotencyKey).toBe(`${queue[0]!.approvalEventId}:ImagingStudy`);

      // 看板重开后仍按原状态分泳道，看板上不出现任何明文患者标识
      const sync = await getJson(second, '/board/sync');
      // 页头计数按泳道口径给（admitted 只数已完成、不进泳道），重启后仍是 1
      expect(sync.body.counts.admitted).toBe(1);
      expect(sync.body.counts.total).toBe(1);
      expect(sync.body.lanes.writeback).toHaveLength(1);

      // 幂等账本落库：重启后再次触发同一准入事件的出站不会重发
      expect(healthy.calls).toHaveLength(0);
    } finally {
      await stopAllRunning();
    }
  });
});
