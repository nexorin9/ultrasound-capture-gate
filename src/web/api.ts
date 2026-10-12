/**
 * 审核台 HTTP 路由。
 *
 * 五组端点，对应超声科室交接班与审核的五个动作：
 *   队列分页查询 → 详情（记录 + 最新判定 + 审计） → 组长确认 → 驳回 → 交接班导出。
 *
 * 三条纪律：
 *   1. **驳回必填理由**：`RejectionReasonRequiredError` 由状态机抛，这里翻译成
 *      HTTP 400 并带错误码；不允许在路由里"贴个默认理由"绕过。
 *   2. **确认后才出站**：只有 待审核 → 已准入 成功落库后，才调出站写 PACS；
 *      出站失败不回落状态，改由回写队列兜底（看板显示待回写条数）。
 *   3. **出参只有掩码**：`patient_id_masked` 是唯一出现的患者字段，明文不出口。
 */

import { Router, type Request, type Response } from 'express';

import type { RuntimeLog, WritebackDepthSnapshot } from '../audit/runtime-log.js';
import type { MetricsWindow } from '../audit/metrics-window.js';
import { MAX_PAGE_LIMIT, type GateDao, type GateDecisionRow, type Page } from '../db/dao.js';
import { CAPTURE_STATES, type CaptureState } from '../db/schema.js';
import type { CaptureRecord } from '../domain/capture-record.js';
import {
  ConcurrentModificationError,
  IllegalTransitionError,
  RecordNotFoundError,
  RejectionReasonRequiredError,
  UnknownStateError,
} from '../domain/state-machine.js';
import type { BoardEventHub } from './ws-hub.js';
import type { WritebackQueueEntry, WritebackSource } from '../outbound/writeback-queue.js';
import { resolveWriteback } from '../outbound/writeback-queue.js';
import {
  assertDeidentified,
  buildHandoverExport,
  isHandoverCategory,
  renderHandover,
} from './hand-over-export.js';

export interface ApiDeps {
  readonly dao: GateDao;
  readonly log?: RuntimeLog;
  /** 审核通过后的出站写入口；缺省表示未配置 PACS 出站（只落库，不发外部请求）。 */
  readonly publish?: (args: { record: CaptureRecord; approvalEventId: string }) => Promise<unknown>;
  readonly hub?: BoardEventHub;
  /**
   * 回写条目来源（**含已回写**），供交接班导出区分「已准入」与「待回写」。
   * 给函数则每个请求现取，队列新入队的条目当次就看得见。
   * 缺省表示本进程未接出站：已准入会显示为「未回写」，而不是假装已兑现。
   */
  readonly writeback?: WritebackSource;
  /** 默认审核人；请求体未带 `actor` 时用它。 */
  readonly defaultActor?: string;
  /** 运行指标窗口（任务 42）；缺省时 `/metrics` 返回 `configured: false`，不假装有数据。 */
  readonly metrics?: MetricsWindow;
}

/** 队列卡片：记录本体 + 最新判定的严重度与降级标记，看板一屏够用。 */
export interface QueueCard {
  readonly id: number;
  readonly accessionNo: string;
  readonly patientIdMasked: string;
  readonly examNo: string;
  readonly bodyPart: string | null;
  readonly examType: string | null;
  readonly urgency: string | null;
  readonly status: CaptureState;
  readonly capturedAt: string | null;
  readonly updatedAt: string;
  readonly severity: GateDecisionRow['severity'] | null;
  readonly degraded: boolean;
  readonly needHumanReview: boolean;
}

export const API_ERROR_CODES = [
  'API_BAD_REQUEST',
  'API_REASON_REQUIRED',
  'API_RECORD_NOT_FOUND',
  'API_ILLEGAL_TRANSITION',
  'API_CONCURRENT_MODIFICATION',
  'API_UNKNOWN_STATE',
  'API_OUTBOUND_FAILED',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export function createApiRouter(deps: ApiDeps): Router {
  const router = Router();
  const { dao, log, publish, hub, writeback } = deps;

  /** 队列分页查询：按状态过滤，按更新时间倒序。 */
  router.get('/queue', (req: Request, res: Response) => {
    const status = readStatus(req.query.status);
    if (status === undefined && req.query.status !== undefined) {
      respondError(res, 400, 'API_BAD_REQUEST', `status 不在采集状态枚举内：${String(req.query.status)}`);
      return;
    }
    const limit = readInt(req.query.limit, 50, 1, MAX_PAGE_LIMIT);
    const offset = readInt(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const page: Page<CaptureRecord> = dao.records.page({ limit, offset, ...(status === undefined ? {} : { status }) });
    const cards = page.items.map((record) => toQueueCard(record, dao.decisions.latest(record.id)));
    res.json({
      items: cards,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      counts: dao.records.countByStatus(),
    });
  });

  /** 详情：记录本体 + 最新结论 + 全部判定历史 + 审计流水。 */
  router.get('/records/:id', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      respondError(res, 400, 'API_BAD_REQUEST', `id 不是正整数：${String(req.params.id)}`);
      return;
    }
    const record = dao.records.get(id);
    if (record === null) {
      respondError(res, 404, 'API_RECORD_NOT_FOUND', `采集记录不存在：id=${id}`);
      return;
    }
    const decisions = dao.decisions.list(id, { limit: 20 });
    res.json({
      record,
      card: toQueueCard(record, dao.decisions.latest(id)),
      latestDecision: dao.decisions.latest(id),
      decisions,
      audit: dao.audit.forRecord(id),
    });
  });

  /** 组长确认：待审核 → 已准入，落库成功后触发出站回写。 */
  router.post('/records/:id/confirm', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      respondError(res, 400, 'API_BAD_REQUEST', `id 不是正整数：${String(req.params.id)}`);
      return;
    }
    const actor = readActor(req, deps.defaultActor);
    if (actor === null) {
      respondError(res, 400, 'API_BAD_REQUEST', '必须写明操作人（actor），审计要据此追责');
      return;
    }
    const record = dao.records.get(id);
    if (record === null) {
      respondError(res, 404, 'API_RECORD_NOT_FOUND', `采集记录不存在：id=${id}`);
      return;
    }
    const transition = runAction(res, () => dao.lifecycle.approved(id, actor, { via: 'web-confirm' }));
    if (transition === null) return;
    const approved = dao.records.get(id) as CaptureRecord;

    // 出站在状态落库之后才发起：出站失败不回滚准入，由回写队列兜底
    const outboundPromise = triggerOutbound(publish, approved, String(transition.auditId));

    hub?.publish({ kind: 'review.confirmed', payload: { recordId: id, status: approved.status, actor, revisionNote: transition.from } });

    outboundPromise
      .then((outbound) => {
        res.json({ record: approved, transition, outbound });
      })
      .catch((err: unknown) => {
        // 出站失败不吞：返回 202 + 失败码，状态仍是已准入，队列会重试
        log?.warn('WEB_CONFIRM_TRIGGERED_OUTBOUND', '准入成功但出站未完成，转回写队列', {
          recordId: id,
          code: 'API_OUTBOUND_FAILED',
          reason: err instanceof Error ? err.message : String(err),
        });
        res.status(202).json({ record: approved, transition, outbound: { outcome: 'queued', error: String(err) } });
      });
  });

  /** 驳回：理由必填，空理由直接 400，不落任何数据。 */
  router.post('/records/:id/reject', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      respondError(res, 400, 'API_BAD_REQUEST', `id 不是正整数：${String(req.params.id)}`);
      return;
    }
    const body = (req.body ?? {}) as { actor?: unknown; reason?: unknown; reasonCode?: unknown };
    const actor = readActor(req, deps.defaultActor);
    if (actor === null) {
      respondError(res, 400, 'API_BAD_REQUEST', '必须写明操作人（actor），审计要据此追责');
      return;
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason === '') {
      log?.warn('WEB_REJECT_WITHOUT_REASON', '驳回缺理由，已拒绝且未落数据', { recordId: id, actor });
      respondError(res, 400, 'API_REASON_REQUIRED', '驳回必须写明理由，审核台与审计都要用');
      return;
    }
    const reasonCode = typeof body.reasonCode === 'string' && body.reasonCode.trim() !== '' ? body.reasonCode.trim() : undefined;
    const transition = runAction(res, () =>
      reasonCode === undefined
        ? dao.lifecycle.rejected(id, actor, reason)
        : dao.lifecycle.rejected(id, actor, reason, reasonCode),
    );
    if (transition === null) return;
    const record = dao.records.get(id) as CaptureRecord;
    hub?.publish({ kind: 'review.rejected', payload: { recordId: id, status: record.status, actor, reasonCode: reasonCode ?? 'OPERATOR_REJECTED' } });
    res.json({ record, transition });
  });

  /** 交接班导出：CSV（带 BOM，Excel 直接打开不乱码）。导出内容与看板同源，只含掩码。 */
  router.get('/export', (req: Request, res: Response) => {
    const status = readStatus(req.query.status);
    if (status === undefined && req.query.status !== undefined) {
      respondError(res, 400, 'API_BAD_REQUEST', `status 不在采集状态枚举内：${String(req.query.status)}`);
      return;
    }
    const limit = readInt(req.query.limit, MAX_PAGE_LIMIT, 1, MAX_PAGE_LIMIT);
    const records = dao.records.page({ limit, offset: 0, ...(status === undefined ? {} : { status }) }).items;
    const csv = buildHandoverCsv(records);
    log?.info('WEB_EXPORT_SENT', '交接班导出已生成', { rows: records.length, status: status ?? 'ALL' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    // 状态是中文，HTTP 头只收 latin1：直接塞进 filename 会让整条请求 500。
    // 按 RFC 5987 给一个纯 ASCII 兜底名 + 一份百分号编码的真名。
    const filename = `handover-${status ?? 'all'}.csv`;
    res.setHeader('Content-Disposition', `attachment; filename="handover.csv"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(csv);
  });

  /**
   * 交接班导出（任务 41）：五类状态分组 + 回写状态 + 审计引用，CSV / JSON 两格式。
   *
   * 与上面的 `/export` 是两件事：`/export` 是看板那一屏的简版流水（含掩码患者标识），
   * `/handover` 是交班与迎检用的清单——分组、缺项摘要、降级标记、回写兑现状态、
   * 审计引用，且**不含任何患者标识字段**。
   */
  router.get('/handover', (req: Request, res: Response) => {
    // status 这里接受两种值：采集状态（待补 / 已准入…）与交班分组名（待回写…）。
    // 分组名不是采集状态，按状态查库会查出空表，所以单独放行；其余一律 400，
    // 免得拼错的过滤条件被当成「全量导出」悄悄放过去。
    const status = readHandoverStatus(req.query.status);
    if (status === null) {
      respondError(res, 400, 'API_BAD_REQUEST', `status 既不是采集状态也不是交班分组：${String(req.query.status)}`);
      return;
    }
    const format = readFormat(req.query.format);
    if (format === null) {
      respondError(res, 400, 'API_BAD_REQUEST', `format 只支持 csv 或 json，收到：${String(req.query.format)}`);
      return;
    }
    const snapshot = resolveWriteback(writeback);
    const payload = buildHandoverExport(
      { dao, ...(snapshot === undefined ? {} : { writeback: snapshot }) },
      status === undefined ? {} : { status },
    );
    const body = renderHandover(payload, format);
    assertDeidentified(body);
    log?.info('WEB_HANDOVER_EXPORT_SENT', '交接班清单已生成', {
      rows: payload.rows.length,
      format,
      status: status ?? 'ALL',
      待回写: payload.counts.待回写,
    });
    const extension = format === 'json' ? 'json' : 'csv';
    res.setHeader('Content-Type', format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8');
    const filename = `handover-${status ?? 'all'}.${extension}`;
    res.setHeader('Content-Disposition', `attachment; filename="handover.${extension}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(body);
  });

  /**
   * 运行指标（任务 42）：给信息科排查接口异常时一次性取数用的 JSON 端点。
   *
   * 三条口径在同一份响应里分开摆，别让看的人自己猜：
   *   - `inbound`：**累计**口径（连接数与峰值、报文与 ACK 总数、孤儿 ACK），跨重启接续；
   *   - `window`：**窗口**口径（ACK P95、判定 P95、降级率），只算最近一个窗口；
   *   - `events`：最近若干条结构化事件，按 `code` 聚合，能对上 `errorsByCode` 里的计数。
   *
   * 响应里没有任何患者字段——接口挂在同一台机器上，也不给排查的人开业务数据的口子。
   */
  router.get('/metrics', (_req: Request, res: Response) => {
    if (deps.metrics === undefined) {
      res.json({ configured: false, message: '本进程未接指标采集器（/metrics 无数据来源）' });
      return;
    }
    const depth = readWritebackDepth(writeback);
    const snapshot = deps.metrics.snapshot({
      boardClients: hub?.clientCount() ?? 0,
      writebackDepth: depth,
    });
    log?.debug('WEB_SNAPSHOT_SENT', '指标已查询', {
      windowIndex: snapshot.windowIndex,
      ackP95Ms: snapshot.window.ackP95Ms,
      connectionsActive: snapshot.inbound.connectionsActive,
    });
    res.json({ configured: true, ...snapshot, events: log?.entries(20) ?? [] });
  });

  return router;
}

/** 回写队列深度：待重试 + 需人工，两项相加就是「出站还卡着多少条」。 */
function readWritebackDepth(writeback: ApiDeps['writeback']): WritebackDepthSnapshot {
  const entries = resolveWriteback(writeback);
  if (entries === undefined) return { pending: 0, manualRequired: 0, total: 0 };
  let pending = 0;
  let manualRequired = 0;
  for (const entry of entries) {
    if (entry.state === 'pending') pending += 1;
    else if (entry.state === 'manual_required') manualRequired += 1;
  }
  return { pending, manualRequired, total: pending + manualRequired };
}

/** format 参数：只认 csv / json，缺省 csv。认不出来就返回 null 让路由报 400，不静默兜底。 */
function readFormat(raw: unknown): 'csv' | 'json' | null {
  if (raw === undefined) return 'csv';
  const value = String(raw).toLowerCase();
  if (value === 'csv' || value === 'json') return value;
  return null;
}

/**
 * 交接班导出的 status：采集状态或交班分组名。
 *
 * 返回 `undefined` 表示不过滤，返回 `null` 表示给的值两边都不认（路由报 400）。
 */
function readHandoverStatus(raw: unknown): string | undefined | null {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const value = raw.trim();
  if ((CAPTURE_STATES as readonly string[]).includes(value)) return value;
  if (isHandoverCategory(value)) return value;
  return null;
}

/* ── 出站触发 ───────────────────────────────────────────────────────────── */

/** 出站调用包成 Promise，但不吞异常：上层决定是 200 还是 202。 */
function triggerOutbound(
  publish: ApiDeps['publish'],
  record: CaptureRecord,
  approvalEventId: string,
): Promise<unknown> {
  if (publish === undefined) return Promise.resolve({ outcome: 'skipped', reason: '未配置出站写入口' });
  return Promise.resolve().then(() => publish({ record, approvalEventId }));
}

/* ── 卡片投影 ───────────────────────────────────────────────────────────── */

/**
 * 把采集记录投影成队列卡片。
 *
 * **不**在这里算判定：严重度与降级标记读库里已落库的最近一条结论，
 * 保证看板与详情看到的是同一份已存档的判定，而不是一次临时重算。
 */
export function toQueueCard(record: CaptureRecord, decision: GateDecisionRow | null = null): QueueCard {
  return {
    id: record.id,
    accessionNo: record.accessionNo,
    patientIdMasked: record.patientIdMasked,
    examNo: record.examNo,
    bodyPart: record.bodyPart,
    examType: record.examType,
    urgency: record.urgency,
    status: record.status,
    capturedAt: record.capturedAt,
    updatedAt: record.updatedAt,
    severity: decision === null ? null : decision.severity,
    degraded: decision === null ? false : decision.degraded,
    // 还没判定过的新单按状态兜底：落在待审核/待补两态就是等人看，不等于"已通过"
    needHumanReview: decision === null ? record.status === '待审核' || record.status === '待补' : decision.needHumanReview,
  };
}

export const HANDOVER_CSV_COLUMNS = [
  '申请号',
  '患者标识(掩码)',
  '检查号',
  '检查部位',
  '检查类型',
  '加急',
  '当前状态',
  '采集时间',
  '最后更新',
] as const;

/** 导出用逗号分隔；值内含逗号/引号/换行时加引号并转义。 */
export function buildHandoverCsv(records: readonly CaptureRecord[]): string {
  const lines = [HANDOVER_CSV_COLUMNS.join(',')];
  for (const record of records) {
    lines.push(
      [
        record.accessionNo,
        record.patientIdMasked,
        record.examNo,
        record.bodyPart ?? '',
        record.examType ?? '',
        record.urgency ?? '',
        record.status,
        record.capturedAt ?? '',
        record.updatedAt,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/* ── 入参与错误翻译 ─────────────────────────────────────────────────────── */

function readStatus(raw: unknown): CaptureState | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  return (CAPTURE_STATES as readonly string[]).includes(raw) ? (raw as CaptureState) : undefined;
}

function readInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function readActor(req: Request, fallback: string | undefined): string | null {
  const body = (req.body ?? {}) as { actor?: unknown };
  const raw = typeof body.actor === 'string' && body.actor.trim() !== '' ? body.actor.trim() : fallback;
  return raw === undefined || raw === null || raw === '' ? null : raw;
}

function respondError(res: Response, status: number, code: ApiErrorCode, message: string): void {
  res.status(status).json({ error: { code, message } });
}

/**
 * 把状态机的四个错误码翻译成 HTTP 语义，并保持原始 code 不变——
 * 看板据此区分「业务上不能这么做」（409）与「请求写错了」（400）。
 */
function runAction<T>(res: Response, fn: () => T): T | null {
  try {
    return fn();
  } catch (err) {
    if (err instanceof RejectionReasonRequiredError) {
      respondError(res, 400, 'API_REASON_REQUIRED', err.message);
      return null;
    }
    if (err instanceof RecordNotFoundError) {
      respondError(res, 404, 'API_RECORD_NOT_FOUND', err.message);
      return null;
    }
    if (err instanceof IllegalTransitionError) {
      respondError(res, 409, 'API_ILLEGAL_TRANSITION', err.message);
      return null;
    }
    if (err instanceof ConcurrentModificationError) {
      respondError(res, 409, 'API_CONCURRENT_MODIFICATION', err.message);
      return null;
    }
    if (err instanceof UnknownStateError) {
      respondError(res, 400, 'API_UNKNOWN_STATE', err.message);
      return null;
    }
    throw err;
  }
}
