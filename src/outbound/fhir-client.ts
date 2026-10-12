/**
 * 出站 FHIR R4 客户端（ImagingStudy / DiagnosticReport 写方向）。
 *
 * 纪律（与 `src/gate/model-gateway.ts` 同一套口径）：
 *
 * 1. **凭据只从环境变量读**：`FHIR_BASE_URL` / `FHIR_CLIENT_ID` / `FHIR_CLIENT_SECRET`
 *    由 `loadConfig` 装载后传入；本文件不硬编码、不打印、不写审计、不进 `detail`。
 *    token 只存在于内存缓存与请求头中，任何返回值/日志都不含 token 明文。
 * 2. **状态取值域由 `FHIR_STATUS_DOMAIN` 注入**，**禁止**凭记忆硬写 FHIR 枚举
 *    （`registered` / `available` / `final` / `completed` …各院 PACS 映射不同）。
 *    未配置 / 仍为占位 / 取值不在域内，一律**明确报错**，不出站。
 * 3. **确认硬门禁**：出站写入只由 `已准入` 触发。门禁在**发请求之前**判定，
 *    未准入时 fetch 调用次数必须为 0（连 token 都不取），代码层不接受其他调用方。
 * 4. **不可达不伪装成功**：5xx / 超时 / 端点不可达 → 记为 `待回写` 入重试队列，
 *    记录状态**不回退**、不写「已同步」，由看板显示待回写条数。
 *
 * 重试队列在本轮是**可注入的内存实现**（进程重启后由 Task 39 落 SQLite 持久化
 * 与出站幂等键），业务侧只依赖 `WritebackQueue` 接口，不依赖具体存储。
 */

import type { GateConfig } from '../config.js';
import type { CaptureRecord } from '../domain/capture-record.js';
import {
  DEFAULT_WRITEBACK_POLICY,
  InMemoryWritebackQueue,
  type OutboundIdempotencyLedger,
  type WritebackDepth,
  type WritebackQueue,
  type WritebackQueueEntry,
} from './writeback-queue.js';

/* ── 类型 ──────────────────────────────────────────────────────────────── */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type FhirResource = Readonly<Record<string, unknown>>;

/** 出站结果分类；看板「出站」卡按此渲染，成功与待回写严格分开。 */
export const OUTBOUND_OUTCOMES = [
  'written',
  'already_written',
  'pending_writeback',
  'not_confirmed',
  'not_configured',
  'invalid',
] as const;

export type OutboundOutcome = (typeof OUTBOUND_OUTCOMES)[number];

export const OUTBOUND_OUTCOME_LABELS: Readonly<Record<OutboundOutcome, string>> = {
  written: '已回写',
  already_written: '此前已回写（本次未重写）',
  pending_writeback: '待回写',
  not_confirmed: '未准入未出站',
  not_configured: '出站未配置',
  invalid: '出站前置校验未通过',
};

export const OUTBOUND_ERROR_CODES = [
  'FHIR_NOT_CONFIGURED',
  'FHIR_STATUS_NOT_CONFIGURED',
  'FHIR_STATUS_OUT_OF_DOMAIN',
  'FHIR_NOT_CONFIRMED',
  'FHIR_MISSING_SUBJECT',
  'FHIR_TOKEN_FAILED',
  'FHIR_REQUEST_FAILED',
  'FHIR_RESPONSE_INVALID',
] as const;

export type FhirErrorCode = (typeof OUTBOUND_ERROR_CODES)[number];

export class FhirOutboundError extends Error {
  readonly code: FhirErrorCode;
  readonly variable: string | null;

  constructor(code: FhirErrorCode, message: string, variable: string | null = null) {
    super(`[${code}] ${message}`);
    this.name = 'FhirOutboundError';
    this.code = code;
    this.variable = variable;
  }
}

/** 需要映射到取值域的两个槽位。FHIR 状态取值本身**不**在本文件出现。 */
export const STATUS_SLOTS = ['ImagingStudy', 'DiagnosticReport'] as const;
export type StatusSlot = (typeof STATUS_SLOTS)[number];

/**
 * 待回写队列与出站幂等台账定义在 `./writeback-queue.js`（Task 39 起落 SQLite）。
 * 这里原样转出，保持历史导入路径不变：调用方 `import { InMemoryWritebackQueue }
 * from './outbound/fhir-client.js'` 仍然成立。
 */
export type {
  WritebackQueue,
  WritebackQueueEntry,
  WritebackDepth,
  WritebackState,
  WritebackPolicy,
} from './writeback-queue.js';
export { InMemoryWritebackQueue, DEFAULT_WRITEBACK_POLICY, computeBackoffDelayMs } from './writeback-queue.js';

/** 出站前的业务入参。患者主体引用由集成层从 RIS 上下文带入，客户端不臆造。 */
export interface PublishArgs {
  readonly record: CaptureRecord;
  /** 患者主体引用，如 `Patient/<RIS 侧标识>`；缺失即拒绝出站，绝不用掩码顶替 */
  readonly subjectReference: string;
  /** 就诊引用，如 `Encounter/<就诊号>`，可选 */
  readonly encounterReference?: string | null;
  /** 执行者引用，如 `Practitioner/<工号>`，可选 */
  readonly performerReference?: string | null;
  /** 设备/工作站引用，如 `Device/<资产号>`，可选 */
  readonly deviceReference?: string | null;
  /**
   * 准入事件 ID（Task 39）：出站幂等键的来源。
   *
   * 同一次「组长点了确认」无论被重试几次、重投几遍、进程重启后重放几次，
   * 拿到的都是同一个 ID——因此只写一次 PACS。缺失时退化为按检查号建键
   * （旧调用方兼容路径，去重能力随之下降，调用方应尽快补上）。
   */
  readonly approvalEventId?: string | null;
}

export interface OutboundMeta {
  /** 本次 outbound 实际发出的 HTTP 请求数（含取 token）；未准入时必须为 0 */
  readonly httpCalls: number;
  readonly tokenFetched: boolean;
  readonly imagingStudyId: string | null;
  readonly diagnosticReportId: string | null;
  readonly queued: number;
}

export type PublishResult =
  | {
      readonly ok: true;
      readonly outcome: 'written' | 'already_written';
      readonly meta: OutboundMeta;
      readonly detail: string;
    }
  | {
      readonly ok: false;
      readonly outcome: Exclude<OutboundOutcome, 'written' | 'already_written'>;
      readonly meta: OutboundMeta;
      readonly detail: string;
      readonly code: FhirErrorCode | null;
    };

export interface FhirClientOptions {
  readonly fetchImpl?: FetchLike;
  readonly queue?: WritebackQueue;
  /**
   * 出站幂等台账（Task 39）。注入后，同一准入事件再触发时直接短路，
   * `httpCalls` 为 0；不注入则退化为「每次触发都发」的旧行为。
   */
  readonly idempotency?: OutboundIdempotencyLedger | null;
  /** OAuth2 token 端点；缺省由基址推导为 `<origin>/auth/token` */
  readonly tokenUrl?: string | null;
  readonly tokenScope?: string | null;
  readonly timeoutMs?: number;
  /** 状态取值域槽位映射，如 `{ ImagingStudy: 'available' }`，值必须在取值域内 */
  readonly statusMap?: Readonly<Partial<Record<StatusSlot, string>>>;
  /** 资源 identifier.system；缺省则只发 value（identifier.system 在 R4 是 0..1） */
  readonly identifierSystem?: string | null;
  /** 注入时钟，便于测试续期与队列时间戳 */
  readonly now?: () => Date;
}

export interface FhirHealth {
  readonly configured: boolean;
  readonly baseUrl: string | null;
  readonly statusDomainConfigured: boolean;
  readonly statusDomainSize: number;
  readonly hasToken: boolean;
  readonly tokenExpiresAt: string | null;
  readonly pendingWriteback: number;
  /** 队列分桶深度；队列实现不提供 depth() 时按全 pending 计 */
  readonly writebackDepth: WritebackDepth;
  /** 幂等台账是否已挂载；未挂载时看板要提示「去重能力未启用」 */
  readonly outboundIdempotency: boolean;
}

interface ResolvedConfig {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tokenUrl: string;
  readonly tokenScope: string | null;
  readonly statusDomain: readonly string[];
  readonly statusMap: Readonly<Partial<Record<StatusSlot, string>>>;
  readonly identifierSystem: string | null;
  readonly timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** 提前 30s 判定过期，避免请求打到一半 token 已过期被对端 401 */
const TOKEN_EXPIRY_SKEW_MS = 30_000;
/** 服务端未给 expires_in 时的保守默认有效期 */
const DEFAULT_TOKEN_TTL_MS = 300_000;

const FHIR_CONTENT_TYPE = 'application/fhir+json';

/* ── 工具 ──────────────────────────────────────────────────────────────── */

/** 只取 err.name / err.code：端点地址或错误体可能带内网凭据形态，不进 detail。 */
function errorTag(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const rec = err as { name?: unknown; code?: unknown };
    if (typeof rec.name === 'string' && rec.name !== '') return rec.name;
    if (typeof rec.code === 'string' && rec.code !== '') return rec.code;
  }
  return 'Error';
}

function noMeta(): OutboundMeta {
  return {
    httpCalls: 0,
    tokenFetched: false,
    imagingStudyId: null,
    diagnosticReportId: null,
    queued: 0,
  };
}

function trimOrNull(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** 由 `${base}/fhir/R4` 反推 token 端点；推导不出时交给调用方显式配置。 */
function deriveTokenUrl(baseUrl: string): string {
  const suffix = '/fhir/R4';
  const origin = baseUrl.endsWith(suffix) ? baseUrl.slice(0, -suffix.length) : baseUrl;
  return `${origin}/auth/token`;
}

function parseStatusMap(raw: string | undefined): Partial<Record<StatusSlot, string>> {
  const rawText = trimOrNull(raw);
  if (rawText === null) return {};
  const map: Partial<Record<StatusSlot, string>> = {};
  for (const part of rawText.split(',')) {
    const piece = part.trim();
    if (piece === '') continue;
    const eq = piece.indexOf('=');
    if (eq <= 0) continue;
    const slot = piece.slice(0, eq).trim();
    const value = piece.slice(eq + 1).trim();
    if ((STATUS_SLOTS as readonly string[]).includes(slot) && value !== '') {
      map[slot as StatusSlot] = value;
    }
  }
  return map;
}

/* ── 资源构造（纯函数，便于测试直接断言字段） ────────────────────────── */

export interface ImagingStudyArgs {
  readonly examNo: string;
  readonly subjectReference: string;
  readonly status: string;
  readonly identifierSystem?: string | null;
  readonly modality?: string | null;
  readonly bodyPart?: string | null;
  readonly startedAt?: string | null;
  readonly encounterReference?: string | null;
  readonly performerReference?: string | null;
  readonly deviceReference?: string | null;
}

/**
 * ImagingStudy（status 由取值域注入，**不在此写死**任何枚举）。
 * identifier 只发 `value=检查号`，system 由部署方配置后补。
 */
export function buildImagingStudy(args: ImagingStudyArgs): FhirResource {
  const resource: Record<string, unknown> = {
    resourceType: 'ImagingStudy',
    identifier: [
      args.identifierSystem === null || args.identifierSystem === undefined
        ? { value: args.examNo }
        : { system: args.identifierSystem, value: args.examNo },
    ],
    status: args.status,
    subject: { reference: args.subjectReference },
    subjectType: ['Patient'],
  };
  if (args.modality !== null && args.modality !== undefined && args.modality !== '') {
    resource['modality'] = [args.modality];
  }
  if (args.bodyPart !== null && args.bodyPart !== undefined && args.bodyPart !== '') {
    resource['bodySite'] = [{ display: args.bodyPart }];
  }
  if (args.startedAt !== null && args.startedAt !== undefined && args.startedAt !== '') {
    resource['started'] = args.startedAt;
  }
  if (args.encounterReference !== null && args.encounterReference !== undefined && args.encounterReference !== '') {
    resource['encounter'] = { reference: args.encounterReference };
  }
  if (args.performerReference !== null && args.performerReference !== undefined && args.performerReference !== '') {
    resource['performer'] = [{ actor: { reference: args.performerReference } }];
  }
  if (args.deviceReference !== null && args.deviceReference !== undefined && args.deviceReference !== '') {
    resource['device'] = { reference: args.deviceReference };
  }
  return resource;
}

export interface DiagnosticReportArgs {
  readonly examNo: string;
  readonly subjectReference: string;
  readonly status: string;
  readonly imagingStudyId: string;
  readonly identifierSystem?: string | null;
  readonly issuedAt?: string | null;
  readonly performerReference?: string | null;
  readonly encounterReference?: string | null;
}

/** DiagnosticReport；`result` 引用刚落地的 ImagingStudy。 */
export function buildDiagnosticReport(args: DiagnosticReportArgs): FhirResource {
  const resource: Record<string, unknown> = {
    resourceType: 'DiagnosticReport',
    identifier: [
      args.identifierSystem === null || args.identifierSystem === undefined
        ? { value: args.examNo }
        : { system: args.identifierSystem, value: args.examNo },
    ],
    status: args.status,
    subject: { reference: args.subjectReference },
    subjectType: ['Patient'],
    result: [{ reference: `ImagingStudy/${args.imagingStudyId}` }],
    code: { text: args.examNo },
  };
  if (args.issuedAt !== null && args.issuedAt !== undefined && args.issuedAt !== '') {
    resource['issued'] = args.issuedAt;
  }
  if (args.performerReference !== null && args.performerReference !== undefined && args.performerReference !== '') {
    resource['performer'] = [{ actor: { reference: args.performerReference } }];
  }
  if (args.encounterReference !== null && args.encounterReference !== undefined && args.encounterReference !== '') {
    resource['encounter'] = { reference: args.encounterReference };
  }
  return resource;
}

/* ── 客户端 ────────────────────────────────────────────────────────────── */

interface TokenState {
  readonly token: string;
  readonly expiresAtMs: number;
}

/**
 * 一次 `accessToken` 的结果。`networkCalls` 只统计**本次调用自己**真正发出的
 * token HTTP 请求数：缓存命中与并发等待（共享在途请求）都是 0，
 * 出站次数不被并发放大，看板上的重试压力才是真的。
 */
interface TokenGrant {
  readonly token: string;
  readonly networkCalls: number;
  /** 本次是否触发了取 token（缓存命中为 false） */
  readonly fetched: boolean;
}

/** 出站请求计数器：在一次 publish 内跨 ImagingStudy / DiagnosticReport 累加。 */
interface OutboundCallCounter {
  httpCalls: number;
}

/**
 * 出站 FHIR 写入客户端。
 *
 * 唯一对外写入口是 `publishApprovedCapture`；它先判确认状态，再做前置校验，
 * 最后才取 token 发请求——**未准入时 fetch 调用次数恒为 0**。
 */
export class FhirOutboundClient {
  private readonly resolved: ResolvedConfig | null;
  private readonly configProblem: string | null;
  private readonly fetchImpl: FetchLike;
  private readonly queue: WritebackQueue;
  private readonly idempotency: OutboundIdempotencyLedger | null;
  private readonly now: () => Date;
  private token: TokenState | null = null;
  /** 在途 token 请求；非 null 时所有并发调用共享它，只发一次出站请求 */
  private tokenInFlight: Promise<TokenState> | null = null;

  constructor(config: GateConfig, options: FhirClientOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init) as Promise<Response>);
    this.queue = options.queue ?? new InMemoryWritebackQueue();
    this.idempotency = options.idempotency ?? null;
    this.now = options.now ?? (() => new Date());

    const fhir = config.outbound.fhir;
    if (fhir.baseUrl === null || fhir.clientId === null || fhir.clientSecret === null) {
      this.resolved = null;
      this.configProblem =
        'FHIR_BASE_URL / FHIR_CLIENT_ID / FHIR_CLIENT_SECRET 未配置完整，出站写入不启用';
      return;
    }

    const statusDomain = fhir.statusDomain ?? [];
    this.resolved = {
      baseUrl: fhir.baseUrl,
      clientId: fhir.clientId,
      clientSecret: fhir.clientSecret,
      tokenUrl: options.tokenUrl !== null && options.tokenUrl !== undefined && options.tokenUrl !== ''
        ? options.tokenUrl
        : deriveTokenUrl(fhir.baseUrl),
      tokenScope: options.tokenScope ?? null,
      statusDomain,
      statusMap: options.statusMap ?? {},
      identifierSystem: options.identifierSystem ?? null,
      timeoutMs: options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS,
    };
    this.configProblem =
      statusDomain.length === 0
        ? 'FHIR_STATUS_DOMAIN 未注入或仍为占位值，出站写入前必须由信息科按本院 PACS 实测取值域后覆盖'
        : null;
  }

  /** 从环境变量补齐可选出站参数（不动 `loadConfig`，避免把只属于出站的键塞进全局配置面）。 */
  static optionsFromEnv(env: NodeJS.ProcessEnv = process.env): FhirClientOptions {
    const timeoutRaw = trimOrNull(env['FHIR_TIMEOUT_MS']);
    const timeoutMs = timeoutRaw === null ? undefined : Number(timeoutRaw);
    return {
      tokenUrl: trimOrNull(env['FHIR_TOKEN_URL']),
      tokenScope: trimOrNull(env['FHIR_TOKEN_SCOPE']),
      identifierSystem: trimOrNull(env['FHIR_IDENTIFIER_SYSTEM']),
      statusMap: parseStatusMap(env['FHIR_STATUS_DOMAIN_MAP']),
      timeoutMs: timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
    };
  }

  /** 出站就绪状态；看板「出站」卡据此显示「未配置」而不是伪装成功。 */
  health(): FhirHealth {
    const r = this.resolved;
    const depth = this.queue.depth?.() ?? {
      pending: this.queue.size(),
      manualRequired: 0,
      total: this.queue.size(),
    };
    return {
      configured: r !== null && this.configProblem === null,
      baseUrl: r === null ? null : r.baseUrl,
      statusDomainConfigured: r !== null && r.statusDomain.length > 0,
      statusDomainSize: r === null ? 0 : r.statusDomain.length,
      hasToken: this.token !== null,
      tokenExpiresAt: this.token === null ? null : new Date(this.token.expiresAtMs).toISOString(),
      pendingWriteback: this.queue.size(),
      writebackDepth: depth,
      outboundIdempotency: this.idempotency !== null,
    };
  }

  /** 待回写队列快照（不含 token）。 */
  pendingWriteback(): WritebackQueueEntry[] {
    return this.queue.list();
  }

  /**
   * 唯一出站写入口。
   *
   * @param args.record 采集记录；状态不是 `已准入` 直接拒绝，**不发任何请求**
   */
  async publishApprovedCapture(args: PublishArgs): Promise<PublishResult> {
    // ① 确认硬门禁：状态推进由组长确认驱动，这里只认 `已准入`。
    if (args.record.status !== '已准入') {
      return {
        ok: false,
        outcome: 'not_confirmed',
        meta: noMeta(),
        detail: `记录 ${args.record.examNo} 当前为「${args.record.status}」，出站写入只由「已准入」触发，本次未发出任何请求`,
        code: 'FHIR_NOT_CONFIRMED',
      };
    }

    // ② 出站幂等短路（Task 39）：同一准入事件此前已写成功过的资源**不再发第二次请求**。
    //    放在配置校验与取 token 之前，是为了让「重复触发」的成本真的是 0 次出站——
    //    连 token 都不取，遥测里留不下「又发了一次」的痕迹。
    const approvalEventId = args.approvalEventId ?? null;
    const keyFor = (resourceType: 'ImagingStudy' | 'DiagnosticReport'): string =>
      approvalEventId === null
        ? `${args.record.examNo}:${resourceType}`
        : `${approvalEventId}:${resourceType}`;

    const replay = this.idempotency === null ? null : this.replayState(approvalEventId, args.record);
    if (replay !== null && replay.allSent) {
      return {
        ok: true,
        outcome: 'already_written',
        meta: this.buildMeta({ httpCalls: 0 }, false, replay.imagingStudyId, replay.reportId),
        detail:
          `准入事件 ${approvalEventId ?? args.record.examNo} 的 ImagingStudy/${replay.imagingStudyId} ` +
          `与 DiagnosticReport/${replay.reportId} 此前已回写，本次未发出任何请求（幂等键去重）`,
      };
    }

    // ③ 出站配置与取值域前置校验（未配置不发出请求，宁可不写也不发错状态）。
    let prepared: PreparedPublish;
    try {
      prepared = this.prepare(args);
    } catch (err) {
      const code = err instanceof FhirOutboundError ? err.code : 'FHIR_NOT_CONFIGURED';
      return {
        ok: false,
        outcome: 'not_configured',
        meta: noMeta(),
        detail: err instanceof Error ? err.message : '出站前置校验未通过',
        code,
      };
    }

    // ④ 取 token（缓存 / 并发去重后可能不发请求；失败同样记待回写，不伪装成功）。
    const counter: OutboundCallCounter = { httpCalls: 0 };
    let token: string;
    let tokenFetched = false;
    try {
      const grant = await this.accessToken();
      token = grant.token;
      tokenFetched = grant.fetched;
      counter.httpCalls += grant.networkCalls;
    } catch (err) {
      return this.markPendingWriteback(
        keyFor('ImagingStudy'),
        args,
        prepared.imagingStudy,
        err,
        this.buildMeta(counter, tokenFetched, null, null),
        '取 token 失败',
      );
    }

    // httpCalls 是「已发出的出站请求数」，逐次自增：失败路径也要算上已发出的那一次，
    // 否则看板上的出站次数会低报，运维无法据此判断重试压力。
    const snapshot = (imagingStudyId: string | null): OutboundMeta =>
      this.buildMeta(counter, tokenFetched, imagingStudyId, null);

    // ⑤ POST ImagingStudy（若中途 401 重取过 token，effectToken 跟着换成新的）。
    //    上一轮已落地时直接复用其 id：不重写，也不让 DiagnosticReport 指向一个不存在的检查。
    let imagingStudyId: string;
    let effectToken = token;
    if (replay?.imagingStudyId != null) {
      imagingStudyId = replay.imagingStudyId;
    } else {
      const claim = this.claimWrite(keyFor('ImagingStudy'), args, 'ImagingStudy');
      if (claim.alreadySent) {
        imagingStudyId = claim.row.imagingStudyId ?? '';
      } else {
        try {
          const posted = await this.postResource('ImagingStudy', prepared.imagingStudy, effectToken, counter);
          imagingStudyId = posted.id;
          effectToken = posted.token;
          this.settleWrite(keyFor('ImagingStudy'), imagingStudyId);
        } catch (err) {
          this.failWrite(keyFor('ImagingStudy'), err);
          return this.markPendingWriteback(
            keyFor('ImagingStudy'),
            args,
            prepared.imagingStudy,
            err,
            snapshot(null),
            'ImagingStudy 回写失败',
          );
        }
      }
    }

    // ⑥ POST DiagnosticReport（引用刚落地的 ImagingStudy）
    if (replay?.reportId != null) {
      return {
        ok: true,
        outcome: 'already_written',
        meta: this.buildMeta(counter, tokenFetched, imagingStudyId, replay.reportId),
        detail:
          `准入事件 ${approvalEventId ?? args.record.examNo} 的 DiagnosticReport/${replay.reportId} ` +
          `此前已回写，本次未重复写入`,
      };
    }

    const report: FhirResource = buildDiagnosticReport({
      examNo: args.record.examNo,
      subjectReference: args.subjectReference,
      status: prepared.statusMap.DiagnosticReport,
      imagingStudyId,
      identifierSystem: this.resolved?.identifierSystem ?? null,
      issuedAt: args.record.capturedAt,
      performerReference: args.performerReference ?? null,
      encounterReference: args.encounterReference ?? null,
    });

    let diagnosticReportId: string;
    const reportClaim = this.claimWrite(keyFor('DiagnosticReport'), args, 'DiagnosticReport');
    if (reportClaim.alreadySent) {
      // 台账里这份报告此前已写入：复用其 id，不发第二次请求
      diagnosticReportId = reportClaim.row.reportId ?? '';
    } else {
      try {
        const posted = await this.postResource('DiagnosticReport', report, effectToken, counter);
        diagnosticReportId = posted.id;
        this.settleWrite(keyFor('DiagnosticReport'), diagnosticReportId);
      } catch (err) {
        this.failWrite(keyFor('DiagnosticReport'), err);
        return this.markPendingWriteback(
          keyFor('DiagnosticReport'),
          args,
          report,
          err,
          snapshot(imagingStudyId),
          'DiagnosticReport 回写失败',
        );
      }
    }

    if (imagingStudyId === '' || diagnosticReportId === '') {
      return {
        ok: true,
        outcome: 'already_written',
        meta: this.buildMeta(counter, tokenFetched, imagingStudyId || null, diagnosticReportId || null),
        detail: `准入事件 ${approvalEventId ?? args.record.examNo} 的资源此前已全部回写，本次未产生新的 PACS 写入`,
      };
    }

    // 一条都没发出去（两份都在台账里、只是复用了 id）时，如实报「此前已回写」，
    // 免得看板把它记成一次新的 PACS 写入。
    if (counter.httpCalls === 0) {
      return {
        ok: true,
        outcome: 'already_written',
        meta: this.buildMeta(counter, tokenFetched, imagingStudyId, diagnosticReportId),
        detail:
          `准入事件 ${approvalEventId ?? args.record.examNo} 的 ImagingStudy/${imagingStudyId} 与 ` +
          `DiagnosticReport/${diagnosticReportId} 此前已回写，本次未重复写入（幂等键去重）`,
      };
    }

    return {
      ok: true,
      outcome: 'written',
      meta: this.buildMeta(counter, tokenFetched, imagingStudyId, diagnosticReportId),
      detail: `ImagingStudy/${imagingStudyId} 与 DiagnosticReport/${diagnosticReportId} 已回写`,
    };
  }

  /**
   * 查幂等台账：这个准入事件此前兑现到了哪一步。
   *
   * 只读，不加锁——它回答的是「重放前对方已经写成什么样了」，判定权在 {@link claimWrite}。
   * 未挂载台账或未带准入事件 ID 时返回 null，调用方按「首次写入」处理。
   */
  private replayState(
    approvalEventId: string | null,
    record: CaptureRecord,
  ): { allSent: boolean; imagingStudyId: string | null; reportId: string | null } | null {
    if (this.idempotency === null || approvalEventId === null) return null;
    const rows = this.idempotency.findByApprovalEvent(approvalEventId);
    if (rows.length === 0) return null;
    const imaging = rows.find((r) => r.resourceType === 'ImagingStudy');
    const report = rows.find((r) => r.resourceType === 'DiagnosticReport');
    const imagingStudyId = imaging?.state === 'sent' ? imaging.imagingStudyId : null;
    const reportId = report?.state === 'sent' ? report.reportId : null;
    void record;
    return {
      allSent: imagingStudyId !== null && reportId !== null,
      imagingStudyId,
      reportId,
    };
  }

  /** 申请一次出站写入权；未挂台账时一律放行（保持旧调用方行为）。 */
  private claimWrite(
    idempotencyKey: string,
    args: PublishArgs,
    resourceType: 'ImagingStudy' | 'DiagnosticReport',
  ): { alreadySent: boolean; row: { imagingStudyId: string | null; reportId: string | null } } {
    if (this.idempotency === null) {
      return { alreadySent: false, row: { imagingStudyId: null, reportId: null } };
    }
    const claim = this.idempotency.claim({
      idempotencyKey,
      approvalEventId: args.approvalEventId ?? args.record.examNo,
      recordId: args.record.id,
      examNo: args.record.examNo,
      resourceType,
    });
    return { alreadySent: claim.alreadySent, row: claim.row };
  }

  /** 出站成功：台账落 `sent` + 队列里同键的待回写条目一并结清。 */
  private settleWrite(idempotencyKey: string, resourceId: string): void {
    this.idempotency?.markSent(idempotencyKey, resourceId);
    const marked = this.queue as { markSent?: (key: string, id: string | null) => boolean };
    marked.markSent?.(idempotencyKey, resourceId);
  }

  /** 出站失败：台账记错误码；键保持 `claimed`，下次重试仍放行。 */
  private failWrite(idempotencyKey: string, err: unknown): void {
    this.idempotency?.markFailed(
      idempotencyKey,
      err instanceof FhirOutboundError ? err.code : 'FHIR_REQUEST_FAILED',
    );
  }

  /** 出站元数据快照；`httpCalls` 来自本次 publish 的累计计数器。 */
  private buildMeta(
    counter: OutboundCallCounter,
    tokenFetched: boolean,
    imagingStudyId: string | null,
    diagnosticReportId: string | null,
  ): OutboundMeta {
    return {
      httpCalls: counter.httpCalls,
      tokenFetched,
      imagingStudyId,
      diagnosticReportId,
      queued: this.queue.size(),
    };
  }

  /* ── 内部实现 ────────────────────────────────────────────────────────── */

  /** 前置校验 + 资源构造。不发请求，失败抛 FhirOutboundError。 */
  private prepare(args: PublishArgs): PreparedPublish {
    const r = this.resolved;
    if (r === null) throw new FhirOutboundError('FHIR_NOT_CONFIGURED', this.configProblem ?? '出站 FHIR 未配置');
    if (this.configProblem !== null) {
      throw new FhirOutboundError(
        r.statusDomain.length === 0 ? 'FHIR_STATUS_NOT_CONFIGURED' : 'FHIR_NOT_CONFIGURED',
        this.configProblem,
        r.statusDomain.length === 0 ? 'FHIR_STATUS_DOMAIN' : null,
      );
    }
    const subjectReference = args.subjectReference.trim();
    if (subjectReference === '') {
      throw new FhirOutboundError(
        'FHIR_MISSING_SUBJECT',
        '缺少患者主体引用；掩码不可用于出站，需由集成层从 RIS 上下文带入 Patient/ 引用',
      );
    }

    const statusMap = {
      ImagingStudy: this.resolveStatus(r, 'ImagingStudy'),
      DiagnosticReport: this.resolveStatus(r, 'DiagnosticReport'),
    };

    const imagingStudy = buildImagingStudy({
      examNo: args.record.examNo,
      subjectReference,
      status: statusMap.ImagingStudy,
      identifierSystem: r.identifierSystem,
      modality: args.record.examType,
      bodyPart: args.record.bodyPart,
      startedAt: args.record.capturedAt,
      encounterReference: args.encounterReference ?? null,
      performerReference: args.performerReference ?? null,
      deviceReference: args.deviceReference ?? null,
    });

    return { imagingStudy, statusMap };
  }

  /** 状态取值域解析：槽位显式映射优先，否则取域内第一项；取值必须落在域内。 */
  private resolveStatus(r: ResolvedConfig, slot: StatusSlot): string {
    const domain = r.statusDomain;
    if (domain.length === 0) {
      throw new FhirOutboundError(
        'FHIR_STATUS_NOT_CONFIGURED',
        'FHIR_STATUS_DOMAIN 未注入或仍为占位值，出站状态取值不得凭记忆硬写',
        'FHIR_STATUS_DOMAIN',
      );
    }
    const mapped = r.statusMap[slot];
    const value = mapped !== undefined && mapped !== '' ? mapped : (domain[0] ?? '');
    if (!domain.includes(value)) {
      throw new FhirOutboundError(
        'FHIR_STATUS_OUT_OF_DOMAIN',
        `槽位 ${slot} 的状态取值 "${value}" 不在 FHIR_STATUS_DOMAIN 取值域（${domain.join(', ')}）内`,
        'FHIR_STATUS_DOMAIN_MAP',
      );
    }
    return value;
  }

  /**
   * OAuth2 client-credentials 令牌获取：**缓存 → 提前续期 → 并发去重 → 401 强制重取**。
   *
   * - `force=false`：命中未到期缓存直接复用；否则走并发去重锁，
   *   同一时刻 N 个并发调用只发出 **1 次** token 请求，其余等同一把锁。
   * - `force=true`：丢弃缓存并保证取到**新** token（401 后重放用）。
   *   先等在途请求落地再发新的，避免把已被对端拒绝的 token 再用一次。
   *
   * token 明文只存在于返回值与请求头中，不进日志、不进审计、不进 `detail`。
   */
  private async accessToken(opts: { force?: boolean } = {}): Promise<TokenGrant> {
    const r = this.resolved;
    if (r === null) throw new FhirOutboundError('FHIR_NOT_CONFIGURED', this.configProblem ?? '出站 FHIR 未配置');

    if (opts.force === true) {
      if (this.tokenInFlight !== null) {
        // 在途请求的 token 仍可能就是被 401 拒掉的那一个，等它落地也不能直接复用。
        await this.tokenInFlight.catch(() => undefined);
      }
      this.token = null;
      const fresh = await this.startTokenFetch();
      return { token: fresh.token, networkCalls: 1, fetched: true };
    }

    const nowMs = this.now().getTime();
    if (this.token !== null && nowMs < this.token.expiresAtMs - TOKEN_EXPIRY_SKEW_MS) {
      return { token: this.token.token, networkCalls: 0, fetched: false };
    }

    // 并发去重：命中在途锁就等它，不重复发 token 请求。
    if (this.tokenInFlight !== null) {
      const shared = await this.tokenInFlight;
      return { token: shared.token, networkCalls: 0, fetched: false };
    }

    const acquired = await this.startTokenFetch();
    return { token: acquired.token, networkCalls: 1, fetched: true };
  }

  /**
   * 并发去重锁：同一时刻只真正发起一次取 token，其余调用拿到同一个 Promise。
   * 无论成功失败都在 finally 里释放，失败不会把锁留下（否则后续请求永远复用 reject）。
   */
  private startTokenFetch(): Promise<TokenState> {
    const existing = this.tokenInFlight;
    if (existing !== null) return existing;

    const inflight: Promise<TokenState> = this.fetchToken().finally(() => {
      if (this.tokenInFlight === inflight) this.tokenInFlight = null;
    });
    this.tokenInFlight = inflight;
    return inflight;
  }

  /** 真正打一次 token 端点。凭据只在 Basic 请求头里，不进 URL / 日志 / 审计。 */
  private async fetchToken(): Promise<TokenState> {
    const r = this.resolved;
    if (r === null) throw new FhirOutboundError('FHIR_NOT_CONFIGURED', this.configProblem ?? '出站 FHIR 未配置');

    const body = new URLSearchParams({ grant_type: 'client_credentials' });
    if (r.tokenScope !== null) body.set('scope', r.tokenScope);
    // client-credentials 允许 Basic 认证；密钥只在请求头里，不进 URL / 日志 / 审计。
    const basic = Buffer.from(`${r.clientId}:${r.clientSecret}`, 'utf8').toString('base64');

    let response: Response;
    try {
      response = await this.request(`${r.tokenUrl}`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: body.toString(),
      });
    } catch (err) {
      // `request()` 把传输层失败统一标成 FHIR_REQUEST_FAILED；在 token 端点语境下
      // 那是取令牌失败，对外只报 FHIR_TOKEN_FAILED，避免看板把两件事混为一类。
      if (err instanceof FhirOutboundError && err.code === 'FHIR_REQUEST_FAILED') {
        throw new FhirOutboundError('FHIR_TOKEN_FAILED', `token 端点不可达（${err.message}）`);
      }
      throw err;
    }

    if (response.status >= 400) {
      throw new FhirOutboundError(
        'FHIR_TOKEN_FAILED',
        `token 端点返回 HTTP ${response.status}（请求被拒，不重试）`,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new FhirOutboundError('FHIR_TOKEN_FAILED', 'token 响应体不是合法 JSON');
    }
    const rec = (payload ?? {}) as { access_token?: unknown; expires_in?: unknown };
    if (typeof rec.access_token !== 'string' || rec.access_token === '') {
      throw new FhirOutboundError('FHIR_TOKEN_FAILED', 'token 响应缺少 access_token');
    }
    const expiresInMs =
      typeof rec.expires_in === 'number' && Number.isFinite(rec.expires_in) && rec.expires_in > 0
        ? rec.expires_in * 1000
        : DEFAULT_TOKEN_TTL_MS;

    const state: TokenState = { token: rec.access_token, expiresAtMs: this.now().getTime() + expiresInMs };
    this.token = state;
    return state;
  }

  /**
   * POST 一个 FHIR R4 资源，返回对端分配的资源 id 与**实际生效的 token**。
   *
   * 401 处理：token 被对端拒绝（提前续期窗口没覆盖住、对端提前吊销）时，
   * **强制重取一次并重放原请求**；重放仍失败或重取本身失败则按出站失败抛出，
   * 由上层记待回写——**不重放第二次**，也不把 401 当成写成功。
   *
   * 返回生效 token 是必须的：重取过之后，后续资源请求必须跟着换新 token，
   * 否则 DiagnosticReport 会拿着刚被 401 拒掉的旧 token 再吃一次 401。
   */
  private async postResource(
    resourceType: 'ImagingStudy' | 'DiagnosticReport',
    body: FhirResource,
    token: string,
    counter: OutboundCallCounter,
    allowRefreshReplay = true,
  ): Promise<{ id: string; token: string }> {
    const r = this.resolved;
    if (r === null) throw new FhirOutboundError('FHIR_NOT_CONFIGURED', this.configProblem ?? '出站 FHIR 未配置');

    const response = await this.request(`${r.baseUrl}/${resourceType}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': FHIR_CONTENT_TYPE,
        accept: FHIR_CONTENT_TYPE,
      },
      body: JSON.stringify(body),
    });
    counter.httpCalls += 1;

    if (response.status === 401 && allowRefreshReplay) {
      let refreshed: string;
      try {
        refreshed = (await this.accessToken({ force: true })).token;
      } catch (err) {
        throw new FhirOutboundError(
          'FHIR_TOKEN_FAILED',
          `${resourceType} 收到 401 后重取 token 失败：${err instanceof Error ? err.message : errorTag(err)}`,
        );
      }
      counter.httpCalls += 1;
      return this.postResource(resourceType, body, refreshed, counter, false);
    }

    if (response.status >= 400) {
      throw new FhirOutboundError(
        'FHIR_REQUEST_FAILED',
        `${resourceType} 回写返回 HTTP ${response.status}（5xx 与网络不可达记待回写）`,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new FhirOutboundError(
        'FHIR_RESPONSE_INVALID',
        `${resourceType} 响应体不是合法 JSON，无法取得资源 id`,
      );
    }
    const id = (payload as { id?: unknown }).id;
    if (typeof id !== 'string' || id === '') {
      throw new FhirOutboundError(
        'FHIR_RESPONSE_INVALID',
        `${resourceType} 响应体缺少 id，无法建立 DiagnosticReport.result 引用`,
      );
    }
    return { id, token };
  }

  /** 带超时的 fetch；调用方自行判定 abort。 */
  private async request(url: string, init: RequestInit): Promise<Response> {
    const r = this.resolved;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), r === null ? DEFAULT_TIMEOUT_MS : r.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      const aborted = controller.signal.aborted;
      throw new FhirOutboundError(
        'FHIR_REQUEST_FAILED',
        aborted ? `超过 ${r?.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms 未响应` : `请求未送达端点（${errorTag(err)}）`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 记为 `待回写` 并入重试队列。**不回退记录状态、不写「已同步」**——
   * 状态推进由 `已准入` 这一业务事实决定，出站失败不篡改它。
   */
  private markPendingWriteback(
    idempotencyKey: string,
    args: PublishArgs,
    body: FhirResource,
    err: unknown,
    meta: OutboundMeta,
    prefix: string,
  ): PublishResult {
    const record = args.record;
    const resourceType = (body['resourceType'] === 'DiagnosticReport'
      ? 'DiagnosticReport'
      : 'ImagingStudy') as 'ImagingStudy' | 'DiagnosticReport';
    const detail = err instanceof Error ? err.message : `${errorTag(err)}`;
    const code = err instanceof FhirOutboundError ? err.code : 'FHIR_REQUEST_FAILED';
    const nowIso = this.now().toISOString();
    // 队列条目带齐 attempts / maxAttempts / next_attempt_at：入队那一刻就已经按
    // 「第一次失败」计过一次，退避时钟从入队时刻起算，不等到重试时才补。
    const entry = this.queue.enqueue({
      idempotencyKey,
      approvalEventId: args.approvalEventId ?? record.examNo,
      recordId: record.id,
      examNo: record.examNo,
      resourceType,
      body,
      reason: `${prefix}：${detail}`,
      attempts: 1,
      maxAttempts: DEFAULT_WRITEBACK_POLICY.maxAttempts,
      state: 'pending',
      nextAttemptAt: nowIso,
      lastErrorCode: code,
      manualReason: null,
      enqueuedAt: nowIso,
    });
    return {
      ok: false,
      outcome: 'pending_writeback',
      meta: { ...meta, queued: this.queue.size() },
      detail:
        `${entry.reason}；已记为待回写（队列 ${this.queue.size()} 条，` +
        `第 ${entry.nextAttemptAt.slice(11, 19)} 再试，最多 ${entry.maxAttempts} 次），` +
        `记录状态保持「${record.status}」不变`,
      code,
    };
  }
}

interface PreparedPublish {
  readonly imagingStudy: FhirResource;
  readonly statusMap: Readonly<Record<StatusSlot, string>>;
}