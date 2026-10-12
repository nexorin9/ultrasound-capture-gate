/**
 * 超声图像采集准入系统 —— 组合根（composition root）。
 *
 * `npm start` 拉起的**唯一进程**，把各模块按主路径接成一条线：
 *
 *   RIS 下达(MLLP/HL7 v2)  ──►  dispatch  ──►  绑定+幂等  ──►  状态机  ──►  判定引擎
 *                                                                              │
 *   组长确认(网页/看板)  ◄── 三泳道看板 ◄── 实时事件 ◄────────────────────────────┘
 *        │
 *        └──► FHIR 出站(ImagingStudy/DiagnosticReport，OAuth2 client-credentials)
 *                   │失败
 *                   ▼
 *             回写重试队列（SQLite，重启不丢）
 *
 * 三条硬纪律在**这个文件**里落地：
 * 1. **明文患者标识不落库**：只有 PID-3 还在内存的那一瞬经 `onPatientContext` 交给
 *    `subject-context`，出站时按双键回查；进程重启后查不到就拒出站，**绝不用掩码顶替**；
 * 2. **凭据只从环境变量读**：本文件不硬编码任何 clientSecret / apiKey；未配置时
 *    出站返回 `not_configured` 而不是造一个假端点；
 * 3. **模型不可达不推进业务状态**：判定钩子降级时落「待审核」，由组长人工确认。
 */

import { createServer, type Server as HttpServer } from 'node:http';

import express, { type Express } from 'express';

import { loadConfig, type GateConfig } from './config.js';
import { RuntimeLog } from './audit/runtime-log.js';
import { MetricsWindow } from './audit/metrics-window.js';
import { openDatabase, type Db } from './db/index.js';
import { GateDao } from './db/dao.js';
import { judgeCaptureSync } from './gate/engine.js';
import { dispatchInboundMessage, type DispatchResult } from './inbound/dispatch.js';
import { MllpInboundServer, type MllpServerError } from './inbound/mllp-server.js';
import type { AckDecision } from './inbound/mllp-connection.js';
import { FhirOutboundClient, type FetchLike } from './outbound/fhir-client.js';
import { OutboundIdempotencyLedger, SqliteWritebackQueue, listAllWritebackEntries } from './outbound/writeback-queue.js';
import { createSubjectContextRegistry, toPatientReference, type SubjectContextRegistry } from './outbound/subject-context.js';
import { createApiRouter } from './web/api.js';
import { BoardEventHub } from './web/ws-hub.js';
import { createBoardRouter, BoardApp } from './web/ui/board-app.js';

/** 已启动的运行时句柄；`start()` 返回它，测试与优雅停机都靠它。 */
export interface RunningServer {
  readonly config: GateConfig;
  readonly db: Db;
  readonly dao: GateDao;
  readonly http: HttpServer;
  readonly mllp: MllpInboundServer;
  readonly hub: BoardEventHub;
  readonly subjectContext: SubjectContextRegistry;
  readonly httpPort: number;
  readonly mllpPort: number;
  stop(): Promise<void>;
}

export interface StartServerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly dbPath?: string;
  readonly httpPort?: number;
  readonly mllpPort?: number;
  /** 注入 fetch 实现（测试替身）；生产不传，用 Node 内置。 */
  readonly fetchImpl?: FetchLike;
}

/** 停机时留给 MLLP 长连接收尾的窗口，与入站服务端默认强收口径一致。 */
const SHUTDOWN_GRACE_MS = 10_000;

/**
 * 把 dispatch 结论翻成 MLLP 应答码。
 *
 * 约定（与 `ACK_CODES` 对齐）：**已处理即 AA，含重复投递**——重复是幂等命中，不是错误；
 * 只有拒收才回 AE，让上游知道该人工介入而不是重投。
 */
function toAckDecision(result: DispatchResult): AckDecision {
  if (result.ok) {
    return { code: 'AA', text: `${result.outcome} 状态=${result.state ?? '-'}` };
  }
  return { code: 'AE', text: `${result.reasonCode} ${result.message}` };
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const config = loadConfig(options.env ?? process.env, { strict: false });
  const log = new RuntimeLog({ minLevel: 'debug' });

  const dbPath = options.dbPath ?? config.db.path;
  const db = openDatabase(config, { path: dbPath });
  const dao = GateDao.open(db);
  const metrics = new MetricsWindow({ log });
  const subjectContext = createSubjectContextRegistry();

  const writeback = new SqliteWritebackQueue(db, undefined, () => new Date(), (event) => {
    log.info('OUTBOUND_WRITEBACK_STATE_CHANGED', '出站回写队列状态变化', { event: event as unknown });
  });
  const outbound = new FhirOutboundClient(config, {
    queue: writeback,
    idempotency: new OutboundIdempotencyLedger(db),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  /* ── 看板与实时事件 ─────────────────────────────────────────────────── */

  const boardWriteback = (): ReturnType<typeof listAllWritebackEntries> => listAllWritebackEntries(db);

  let revision = 0;
  const hub = new BoardEventHub({
    snapshotProvider: () => ({
      // 快照本身不推进修订号：修订号只由 publish() 递增，重连补拉才不会倒退。
      revision,
      generatedAt: new Date().toISOString(),
      data: board.syncPayload(),
    }),
    log,
  });

  /* ── HTTP 面：/api + 三泳道看板 + /ws/board ─────────────────────────── */

  const app: Express = express();
  app.use(express.json({ limit: '256kb' }));
  app.use(
    '/api',
    createApiRouter({
      dao,
      log,
      hub,
      metrics,
      writeback: boardWriteback,
      publish: async ({ record, approvalEventId }) => {
        const subject = subjectContext.resolve({ accessionNo: record.accessionNo, examNo: record.examNo });
        if (!subject) {
          // 上下文缺失（如进程重启后从未再收到该患者的报文）：**拒绝出站**，
          // 状态仍是「已准入」，等集成层补齐 Patient 引用后由回写流程重投。
          log.warn('OUTBOUND_SUBJECT_MISSING', '出站缺患者主体引用，已拒绝出站', { recordId: record.id, examNo: record.examNo });
          return { outcome: 'invalid', errorCode: 'FHIR_MISSING_SUBJECT' };
        }
        return outbound.publishApprovedCapture({
          record,
          subjectReference: subject.subjectReference,
          approvalEventId,
        });
      },
    }),
  );
  // 同一个 BoardApp 实例既挂路由也供快照取数：看板页与 WebSocket 快照**共用一份口径**。
  const board = new BoardApp({ dao, writeback: boardWriteback });
  app.use('/', createBoardRouter({ dao, writeback: boardWriteback }, board));

  const http: HttpServer = createServer(app);
  hub.attachToHttp(http, '/ws/board');

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.httpPort ?? config.http.port, () => {
      http.removeListener('error', reject);
      resolve();
    });
  });
  const httpAddress = http.address();
  const httpPort = typeof httpAddress === 'object' && httpAddress !== null ? httpAddress.port : (options.httpPort ?? config.http.port);

  /* ── 入站面：MLLP 长连接 ────────────────────────────────────────────── */

  const mllp = new MllpInboundServer({
    port: options.mllpPort ?? config.inbound.port,
    host: '0.0.0.0',
    enhancedMode: 'aaMode',
    encodings: config.inbound.encodings,
    handler: (content) => {
      const result = dispatchInboundMessage(db, content, {
        // 判定钩子用 `judgeCaptureSync`：它内部走 `applyGateDecision` + 状态机落迁移，
        // 再把结论摘要回给分派层写审计 note。钩子返回什么**不直接改状态**，
        // 全程只有状态机这一条改状态的路。
        judgment: (input) => {
          // `params` 必须从本次 ORU 的 OBX 带进去：判定引擎判的是「这次采集报齐了没有」，
          // 不给采集参数就会把每一条都算成缺 7 项，看板上永远是待补。
          const decision = judgeCaptureSync({ db, recordId: input.recordId, examNo: input.examNo, params: input.message.params });
          return {
            nextState: decision.nextState,
            severity: decision.severity,
            missingCount: decision.missing.length,
            needHumanReview: decision.needHumanReview,
            summary: decision.summary,
          };
        },
        actor: 'mllp-inbound',
        onPatientContext: (info) => {
          // 明文只在内存里过一道：拼成 Patient 引用后立刻丢弃，绝不入库/入日志。
          const reference = toPatientReference(info.patientId);
          if (reference) {
            subjectContext.remember({
              accessionNo: info.accessionNo,
              examNo: info.examNo,
              subjectReference: reference,
              phase: info.phase,
            });
          }
        },
      });
      if (result.ok) {
        log.info('INBOUND_ACCEPTED', '入站报文已处理', {
          outcome: result.outcome,
          recordId: result.recordId,
          examNo: result.examNo,
          state: result.state,
        });
        if (result.recordId !== null) {
          const record = dao.records.get(result.recordId);
          if (record) {
            hub.publish({ kind: 'capture.updated', payload: { recordId: record.id, status: record.status, examNo: record.examNo } });
          }
        }
      } else {
        log.warn('INBOUND_REJECTED', '入站报文被拒收', { reasonCode: result.reasonCode, mshControlId: result.mshControlId, recordId: result.recordId });
      }
      revision = hub.currentRevision();
      return toAckDecision(result);
    },
  });

  let mllpPort: number;
  try {
    mllpPort = await mllp.start();
  } catch (error) {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    db.close();
    throw error;
  }

  log.info('SERVER_STARTED', '采集准入网关已启动', {
    httpPort,
    mllpPort,
    dbPath,
    encodings: config.inbound.encodings,
    fhirConfigured: config.outbound.fhir.baseUrl !== null,
    modelConfigured: config.model.baseUrl !== null,
    warnings: config.warnings,
  });
  process.stdout.write(
    [
      `超声采集准入网关已启动：http=http://127.0.0.1:${httpPort} mllp=0.0.0.0:${mllpPort} db=${dbPath}`,
      `看板： http://127.0.0.1:${httpPort}/board    接口： http://127.0.0.1:${httpPort}/api/queue    实时： ws://127.0.0.1:${httpPort}/ws/board`,
      ...config.warnings.map((w) => `配置提示：${w}`),
    ].join('\n') + '\n',
  );

  let stopping: Promise<void> | null = null;
  const stop = async (): Promise<void> => {
    if (stopping) return stopping;
    stopping = (async () => {
      // 顺序：先停收新消息 → 再断看板长连接 → 最后关库，保证在途报文不丢状态。
      try {
        await mllp.stop({ forceDrainTimeoutMs: SHUTDOWN_GRACE_MS });
      } catch (error) {
        log.warn('SERVER_MLLP_STOP_FAILED', '入站停机未完全收尾', { error: error instanceof Error ? error.message : String(error) });
      }
      await new Promise<void>((resolve) => http.close(() => resolve()));
      db.close();
      subjectContext.clear();
      log.info('SERVER_STOPPED', '采集准入网关已停机', {});
    })();
    return stopping;
  };

  return { config, db, dao, http, mllp, hub, subjectContext, httpPort, mllpPort, stop };
}

/* 仅在直接 `tsx src/server.ts` 启动时注册信号处理；被测试 import 时不接管进程。 */
const invokedDirectly =
  process.argv[1] !== undefined && /(?:^|[\\/])server\.(?:ts|js|mjs)$/.test(process.argv[1]);

if (invokedDirectly) {
  const booting = startServer();
  booting.catch((error: unknown) => {
    const code = (error as Partial<MllpServerError> | undefined)?.code;
    process.stderr.write(`启动失败${code ? `（${code}）` : ''}：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });

  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      process.stdout.write(`\n收到 ${signal}，正在停机（等待在途报文收尾，最长 ${SHUTDOWN_GRACE_MS / 1000}s）…\n`);
      void booting.then((server) => server.stop());
    });
  }
}
