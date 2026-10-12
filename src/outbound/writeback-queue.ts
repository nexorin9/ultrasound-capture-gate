/**
 * 出站待回写重试队列（SQLite 持久化）与出站幂等台账（Task 39）。
 *
 * ## 要解决的问题
 *
 * 「已准入」是业务事实，PACS 写入是它的**下游兑现**。兑现失败（5xx / 超时 / 端点不可达）
 * 不能回退状态，也不能吞掉——那等于「组长点了确认，报告永远没进 PACS」。
 * 所以出站这一段必须自带两样东西：
 *
 * 1. **持久化重试队列**：条目落 SQLite，进程重启 / 崩溃后仍在；
 * 2. **出站幂等键**：以「准入事件 ID + 资源类型」为键，**同一准入事件不产生第二次 PACS 写入**。
 *
 * ## 为什么幂等键必须是「准入事件 ID」而不是检查号
 *
 * 检查号是**业务实体**的键，一条检查只应有一次准入结论；但重试、重投、进程重启后重放
 * 这三种情况都会**再次触发同一个准入事件**。若用检查号当幂等键，就分不清
 * 「这是同一次准入的重试」（必须去重）还是「这是一条新的准入」（必须再写）。
 * 用准入事件 ID 才分得清。检查号仍随条目落库，供人读和看板聚合，不参与去重判定。
 *
 * ## 三条硬纪律
 *
 * 1. **不静默丢弃**：超过最大尝试次数的条目**不删**，转 `manual_required`（看板显示
 *    「需人工处理」）。删掉就等于把丢单藏起来。
 * 2. **出站失败不推进业务状态**：`state` 只描述队列项，不描述采集记录；队列里发生的一切
 *    都不改 `capture_record.status`。
 * 3. **零患者可识别字段**：条目存的是 FHIR 资源体快照与检查号，患者仅以
 *    `Patient/<RIS 侧引用>` 形式出现在资源体里；表结构本身没有任何患者标识列。
 */

import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';

/* ── 队列项 ────────────────────────────────────────────────────────────── */

export type OutboundResourceType = 'ImagingStudy' | 'DiagnosticReport';

export const OUTBOUND_RESOURCE_TYPES: readonly OutboundResourceType[] = [
  'ImagingStudy',
  'DiagnosticReport',
];

export type FhirResource = Readonly<Record<string, unknown>>;

/** 队列项的三种状态。`sent` 只做留痕，出站幂等判定以 `outbound_idempotency` 为准。 */
export const WRITEBACK_STATES = ['pending', 'manual_required', 'sent'] as const;
export type WritebackState = (typeof WRITEBACK_STATES)[number];

export const WRITEBACK_STATE_LABELS: Readonly<Record<WritebackState, string>> = {
  pending: '待重试',
  manual_required: '需人工处理',
  sent: '已回写',
};

/**
 * 回写数据来源：**快照数组**，或一个**每次现取**的取值函数。
 *
 * 为什么允许传函数：队列是随出站结果变化的（确认准入 → 入队 → 重试 → 转人工）。组合根在
 * 进程启动时取一次数组，看板与 `/metrics` 就会在整个进程生命周期里看着一条永不更新的空队列，
 * 出站真堵住了也没人看得见。传取值函数把「什么时候取」交回给每个请求自己决定。
 */
export type WritebackSource =
  | readonly WritebackQueueEntry[]
  | (() => readonly WritebackQueueEntry[] | undefined)
  | undefined;

/** 把来源取成当下的队列快照；函数来源每次现取，数组来源原样返回。 */
export function resolveWriteback(source: WritebackSource): readonly WritebackQueueEntry[] | undefined {
  return typeof source === 'function' ? source() : source;
}

/** 待回写队列条目（入队时由出站客户端构造，落库后原样读回）。 */
export interface WritebackQueueEntry {
  /** 出站幂等键：`${准入事件ID}:${资源类型}` */
  readonly idempotencyKey: string;
  /** 准入事件 ID；未显式传入时由调用方按检查号退化生成 */
  readonly approvalEventId: string;
  readonly recordId: number;
  readonly examNo: string;
  readonly resourceType: OutboundResourceType;
  readonly body: FhirResource;
  readonly reason: string;
  /** 已尝试次数；每次出站失败 +1 */
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly state: WritebackState;
  /** 下次可重试时刻（ISO）；超过上限时仍写入，但 state 为 manual_required */
  readonly nextAttemptAt: string;
  /** 最后一次错误码，如 FHIR_REQUEST_FAILED / FHIR_TOKEN_FAILED */
  readonly lastErrorCode: string | null;
  /** 转人工时写明为什么不能自动继续 */
  readonly manualReason: string | null;
  readonly enqueuedAt: string;
}

/** 队列接口：内存实现供单测用，生产落 SQLite；业务侧只依赖这个接口。 */
export interface WritebackQueue {
  enqueue(entry: WritebackQueueEntry): WritebackQueueEntry;
  /** 未完成条目数（待重试 + 需人工处理） */
  size(): number;
  list(): WritebackQueueEntry[];
  /** 队列深度；内存实现给全 pending，SQLite 实现按 state 分桶 */
  depth?(): WritebackDepth;
}

/**
 * 默认内存队列：单进程、无持久化。
 *
 * 存在的意义有两个：一是给没有数据库的调用方一个可用的默认实现；
 * 二是让「同幂等键重复入队只累加 attempts、不堆重复条目」这条语义**在两种实现里
 * 长得一样**——出站客户端对队列一无所知，只依赖接口。
 */
export class InMemoryWritebackQueue implements WritebackQueue {
  private readonly entries = new Map<string, WritebackQueueEntry>();

  constructor(private readonly policy: WritebackPolicy = DEFAULT_WRITEBACK_POLICY) {}

  enqueue(entry: WritebackQueueEntry): WritebackQueueEntry {
    const existing = this.entries.get(entry.idempotencyKey);
    if (existing === undefined) {
      const created: WritebackQueueEntry = { ...entry, state: 'pending' };
      this.entries.set(entry.idempotencyKey, created);
      return created;
    }
    const attempts = existing.attempts + Math.max(1, entry.attempts);
    const exhausted = attempts >= this.policy.maxAttempts;
    const merged: WritebackQueueEntry = {
      ...existing,
      body: entry.body,
      reason: entry.reason,
      lastErrorCode: entry.lastErrorCode,
      attempts,
      maxAttempts: this.policy.maxAttempts,
      state: exhausted ? 'manual_required' : 'pending',
      manualReason: exhausted ? `已尝试 ${attempts} 次（上限 ${this.policy.maxAttempts}），需人工处理` : null,
      nextAttemptAt: new Date(
        Date.parse(existing.nextAttemptAt) + computeBackoffDelayMs(attempts, this.policy),
      ).toISOString(),
    };
    this.entries.set(entry.idempotencyKey, merged);
    return merged;
  }

  size(): number {
    return this.entries.size;
  }

  list(): WritebackQueueEntry[] {
    return [...this.entries.values()];
  }

  depth(): WritebackDepth {
    const rows = [...this.entries.values()];
    const pending = rows.filter((e) => e.state === 'pending').length;
    return { pending, manualRequired: rows.length - pending, total: rows.length };
  }
}

/* ── 退避策略 ──────────────────────────────────────────────────────────── */

export interface WritebackPolicy {
  /** 超过即转「需人工处理」 */
  readonly maxAttempts: number;
  /** 首次失败后的等待基数 */
  readonly baseDelayMs: number;
  /** 单次等待上限，防止指数把间隔推到运维等不起 */
  readonly maxDelayMs: number;
  /** 每次失败乘的倍数 */
  readonly backoffFactor: number;
}

export const DEFAULT_WRITEBACK_POLICY: WritebackPolicy = {
  maxAttempts: 5,
  baseDelayMs: 30_000,
  maxDelayMs: 30 * 60_000,
  backoffFactor: 2,
};

/**
 * 第 `attempt` 次失败后应等待多久（毫秒）。
 *
 * `attempt` 从 1 起：第 1 次失败等 `base`，第 2 次等 `base*factor`，以此类推，
 * 封顶 `maxDelayMs`。用整数运算，避免浮点累积误差。
 */
export function computeBackoffDelayMs(attempt: number, policy: WritebackPolicy = DEFAULT_WRITEBACK_POLICY): number {
  const n = Math.max(1, Math.floor(attempt));
  const raw = policy.baseDelayMs * Math.pow(policy.backoffFactor, n - 1);
  if (!Number.isFinite(raw)) return policy.maxDelayMs;
  return Math.min(policy.maxDelayMs, Math.round(raw));
}

export interface WritebackQueueEvent {
  readonly event: 'enqueued' | 'exhausted' | 'sent';
  readonly idempotencyKey: string;
  readonly approvalEventId: string;
  readonly resourceType: OutboundResourceType;
  readonly attempts: number;
  readonly state: WritebackState;
  readonly nextAttemptAt: string;
  readonly lastErrorCode: string | null;
}

export interface WritebackDepth {
  readonly pending: number;
  readonly manualRequired: number;
  /** pending + manualRequired：看板「出站」卡显示的就是它 */
  readonly total: number;
}

/** 结构化事件出口；默认落到 stderr 的一行 JSON，不带任何凭据或患者标识。 */
function defaultEventSink(event: WritebackQueueEvent): void {
  // eslint-disable-next-line no-console
  console.error(JSON.stringify({ component: 'writeback_queue', ...event }));
}

/* ── SQLite 队列 ───────────────────────────────────────────────────────── */

const ENTRY_COLUMNS = `id, idempotency_key, approval_event_id, record_id, exam_no, resource_type,
  body_json, reason, last_error_code, manual_reason, attempts, max_attempts, state,
  next_attempt_at, enqueued_at, updated_at, sent_at, resource_id`;

interface EntryDbRow extends Record<string, unknown> {
  readonly body_json: string;
  readonly resource_type: string;
}

function toEntry(row: Record<string, unknown>): WritebackQueueEntry {
  const state = (WRITEBACK_STATES as readonly string[]).includes(String(row.state))
    ? (row.state as WritebackState)
    : 'pending';
  let body: FhirResource = {};
  try {
    body = JSON.parse(String(row.body_json)) as FhirResource;
  } catch {
    // 资源体损坏时仍要把这一条暴露出来（宁可让看板看到一条坏数据，
    // 也不要因为解析失败把它从队列里抹掉）；人工处理时能看到队列深度对得上。
    body = { _parseError: true };
  }
  return {
    idempotencyKey: String(row.idempotency_key),
    approvalEventId: String(row.approval_event_id),
    recordId: Number(row.record_id ?? 0),
    examNo: String(row.exam_no),
    resourceType: String(row.resource_type) as OutboundResourceType,
    body,
    reason: String(row.reason),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    state,
    nextAttemptAt: String(row.next_attempt_at),
    lastErrorCode: row.last_error_code === null || row.last_error_code === undefined ? null : String(row.last_error_code),
    manualReason: row.manual_reason === null || row.manual_reason === undefined ? null : String(row.manual_reason),
    enqueuedAt: String(row.enqueued_at),
  };
}

/**
 * 读出**全部**回写条目（含 `state = 'sent'`），按 id 升序。
 *
 * 队列的 `list()` 只给未完成条目，那是「还有什么没兑现」；
 * 交接班导出要回答的是「某条记录兑现了没有」，两者视角不同，
 * 所以这里单独开一个出口，而不是给 `list()` 加参数把语义搅浑。
 */
export function listAllWritebackEntries(db: Db): WritebackQueueEntry[] {
  const rows = db
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM outbound_writeback ORDER BY id`)
    .all() as Record<string, unknown>[];
  return rows.map(toEntry);
}

/**
 * 落 SQLite 的待回写队列。
 *
 * - `enqueue` 对同一 `idempotencyKey` **只留一条未完成条目**：重复触发只累加 attempts，
 *   不堆重复行——队列深度因此等于「有几件事没兑现」，而不是「被试了几次」。
 * - 超过 `maxAttempts` 不删除，转 `manual_required` 并写明 `manual_reason`。
 */
export class SqliteWritebackQueue implements WritebackQueue {
  constructor(
    readonly db: Db,
    private readonly policy: WritebackPolicy = DEFAULT_WRITEBACK_POLICY,
    private readonly now: () => Date = () => new Date(),
    private readonly onEvent: (event: WritebackQueueEvent) => void = defaultEventSink,
  ) {}

  enqueue(entry: WritebackQueueEntry): WritebackQueueEntry {
    const stored = withTx(this.db, () => {
      const existing = this.db
        .prepare(`SELECT ${ENTRY_COLUMNS} FROM outbound_writeback WHERE idempotency_key = ? AND state <> 'sent'`)
        .get(entry.idempotencyKey) as EntryDbRow | undefined;

      const attempts = existing === undefined
        ? Math.max(1, entry.attempts)
        : Number(existing.attempts) + Math.max(1, entry.attempts);
      const exhausted = attempts >= this.policy.maxAttempts;
      const state: WritebackState = exhausted ? 'manual_required' : 'pending';
      const nextAttemptAt = new Date(this.now().getTime() + computeBackoffDelayMs(attempts, this.policy)).toISOString();
      const manualReason = exhausted
        ? `已尝试 ${attempts} 次（上限 ${this.policy.maxAttempts}），停止自动重试，需人工在 PACS 侧核对后处理`
        : null;
      const iso = this.now().toISOString();

      if (existing === undefined) {
        this.db
          .prepare(
            `INSERT INTO outbound_writeback
               (idempotency_key, approval_event_id, record_id, exam_no, resource_type, body_json,
                reason, last_error_code, manual_reason, attempts, max_attempts, state,
                next_attempt_at, enqueued_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            entry.idempotencyKey,
            entry.approvalEventId,
            entry.recordId,
            entry.examNo,
            entry.resourceType,
            JSON.stringify(entry.body),
            entry.reason,
            entry.lastErrorCode,
            manualReason,
            attempts,
            this.policy.maxAttempts,
            state,
            nextAttemptAt,
            entry.enqueuedAt,
            iso,
          );
      } else {
        this.db
          .prepare(
            `UPDATE outbound_writeback
                SET body_json = ?, reason = ?, last_error_code = ?, manual_reason = ?, attempts = ?,
                    max_attempts = ?, state = ?, next_attempt_at = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(
            JSON.stringify(entry.body),
            entry.reason,
            entry.lastErrorCode,
            manualReason,
            attempts,
            this.policy.maxAttempts,
            state,
            nextAttemptAt,
            iso,
            Number(existing.id),
          );
      }

      const row = this.db
        .prepare(`SELECT ${ENTRY_COLUMNS} FROM outbound_writeback WHERE idempotency_key = ? AND state <> 'sent'`)
        .get(entry.idempotencyKey) as Record<string, unknown>;
      return toEntry(row);
    });

    this.emit({ event: stored.state === 'manual_required' ? 'exhausted' : 'enqueued', entry: stored });
    return stored;
  }

  /** 未完成条目数：待重试 + 需人工处理（已回写留痕不计入深度）。 */
  size(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM outbound_writeback WHERE state <> 'sent'")
      .get() as { n: number };
    return Number(row.n);
  }

  /** 全部未完成条目，按入队先后排列（看板与交班都要按时间线读）。 */
  list(): WritebackQueueEntry[] {
    const rows = this.db
      .prepare(`SELECT ${ENTRY_COLUMNS} FROM outbound_writeback WHERE state <> 'sent' ORDER BY id`)
      .all() as Record<string, unknown>[];
    return rows.map(toEntry);
  }

  /** 队列深度；看板「出站」卡与容量指标读它。 */
  depth(): WritebackDepth {
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN state = 'manual_required' THEN 1 ELSE 0 END) AS manual
         FROM outbound_writeback WHERE state <> 'sent'`,
      )
      .get() as { pending: number | null; manual: number | null };
    const pending = Number(row.pending ?? 0);
    const manual = Number(row.manual ?? 0);
    return { pending, manualRequired: manual, total: pending + manual };
  }

  /** 到期可重试的条目（`pending` 且 `next_attempt_at <= now`）；人工处理项不参与自动重试。 */
  due(nowMs: number = this.now().getTime()): WritebackQueueEntry[] {
    const rows = this.db
      .prepare(
        `SELECT ${ENTRY_COLUMNS} FROM outbound_writeback
          WHERE state = 'pending' AND next_attempt_at <= ?
          ORDER BY next_attempt_at, id`,
      )
      .all(new Date(nowMs).toISOString()) as Record<string, unknown>[];
    return rows.map(toEntry);
  }

  /** 需人工处理的条目；「不静默丢弃」的兜底视图。 */
  manualRequired(): WritebackQueueEntry[] {
    const rows = this.db
      .prepare(`SELECT ${ENTRY_COLUMNS} FROM outbound_writeback WHERE state = 'manual_required' ORDER BY id`)
      .all() as Record<string, unknown>[];
    return rows.map(toEntry);
  }

  /** 出站成功后把条目标记为 `sent` 留痕（不删行，事后可查「谁在什么时候写的」）。 */
  markSent(idempotencyKey: string, resourceId: string | null = null): boolean {
    const changed = this.db
      .prepare(
        `UPDATE outbound_writeback
            SET state = 'sent', sent_at = ?, updated_at = ?, resource_id = ?, manual_reason = NULL
          WHERE idempotency_key = ? AND state <> 'sent'`,
      )
      .run(this.now().toISOString(), this.now().toISOString(), resourceId, idempotencyKey).changes;
    if (changed === 1) {
      this.emit({
        event: 'sent',
        entry: {
          idempotencyKey,
          approvalEventId: '',
          recordId: 0,
          examNo: '',
          resourceType: 'ImagingStudy',
          body: {},
          reason: '',
          attempts: 0,
          maxAttempts: this.policy.maxAttempts,
          state: 'sent',
          nextAttemptAt: this.now().toISOString(),
          lastErrorCode: null,
          manualReason: null,
          enqueuedAt: this.now().toISOString(),
        },
      });
    }
    return changed === 1;
  }

  /** 人工处理后重新排队：把尝试次数归零，让它重新走一遍退避。 */
  requeue(idempotencyKey: string): WritebackQueueEntry | null {
    const iso = this.now().toISOString();
    const nextAttemptAt = new Date(this.now().getTime() + computeBackoffDelayMs(1, this.policy)).toISOString();
    const changed = this.db
      .prepare(
        `UPDATE outbound_writeback
            SET state = 'pending', attempts = 0, manual_reason = NULL, next_attempt_at = ?, updated_at = ?
          WHERE idempotency_key = ? AND state = 'manual_required'`,
      )
      .run(nextAttemptAt, iso, idempotencyKey).changes;
    if (changed !== 1) return null;
    const row = this.db
      .prepare(`SELECT ${ENTRY_COLUMNS} FROM outbound_writeback WHERE idempotency_key = ?`)
      .get(idempotencyKey) as Record<string, unknown>;
    return toEntry(row);
  }

  private emit(input: { event: WritebackQueueEvent['event']; entry: WritebackQueueEntry }): void {
    this.onEvent({
      event: input.event,
      idempotencyKey: input.entry.idempotencyKey,
      approvalEventId: input.entry.approvalEventId,
      resourceType: input.entry.resourceType,
      attempts: input.entry.attempts,
      state: input.entry.state,
      nextAttemptAt: input.entry.nextAttemptAt,
      lastErrorCode: input.entry.lastErrorCode,
    });
  }
}

/* ── 出站幂等台账 ──────────────────────────────────────────────────────── */

export const OUTBOUND_IDEMPOTENCY_STATES = ['claimed', 'sent'] as const;
export type OutboundIdempotencyState = (typeof OUTBOUND_IDEMPOTENCY_STATES)[number];

export interface OutboundIdempotencyRow {
  readonly idempotencyKey: string;
  readonly approvalEventId: string;
  readonly recordId: number | null;
  readonly examNo: string;
  readonly resourceType: OutboundResourceType;
  readonly state: OutboundIdempotencyState;
  readonly attempts: number;
  readonly lastErrorCode: string | null;
  /** 已落地的 ImagingStudy 资源 id；`sent` 后可供 DiagnosticReport.result 复用 */
  readonly imagingStudyId: string | null;
  readonly reportId: string | null;
  readonly claimedAt: string;
  readonly updatedAt: string;
}

const IDEMPOTENCY_COLUMNS = `idempotency_key, approval_event_id, record_id, exam_no, resource_type,
  state, attempts, last_error_code, imaging_study_id, report_id, claimed_at, updated_at`;

function toIdempotencyRow(row: Record<string, unknown>): OutboundIdempotencyRow {
  const state = String(row.state) === 'sent' ? 'sent' : 'claimed';
  return {
    idempotencyKey: String(row.idempotency_key),
    approvalEventId: String(row.approval_event_id),
    recordId: row.record_id === null || row.record_id === undefined ? null : Number(row.record_id),
    examNo: String(row.exam_no),
    resourceType: String(row.resource_type) as OutboundResourceType,
    state,
    attempts: Number(row.attempts),
    lastErrorCode: row.last_error_code === null || row.last_error_code === undefined ? null : String(row.last_error_code),
    imagingStudyId: row.imaging_study_id === null || row.imaging_study_id === undefined ? null : String(row.imaging_study_id),
    reportId: row.report_id === null || row.report_id === undefined ? null : String(row.report_id),
    claimedAt: String(row.claimed_at),
    updatedAt: String(row.updated_at),
  };
}

export interface OutboundClaim {
  /**
   * false = 这个键此前已 `sent`，本次**不得**再发 PACS 写入（`alreadySent` 为 true）。
   * 重复触发（重试、重投、进程重启后重放）走的就是这条。
   */
  readonly claimed: boolean;
  readonly alreadySent: boolean;
  readonly row: OutboundIdempotencyRow;
}

/**
 * 出站幂等台账：唯一权威的「这个准入事件是否已写进 PACS」。
 *
 * 与队列的分工：队列负责**还没兑现**的重试台账；本台账负责**已经兑现过**的判重。
 * 只看队列是不够的——写成功的条目会被标记 `sent`，进程重启后若漏了这条信息，
 * 重放就会写第二次；所以判重必须走这张有唯一键的表。
 */
export class OutboundIdempotencyLedger {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * 申请出站写入权。命中已 `sent` 的键时**不做任何写入**，直接返回 `alreadySent`。
   *
   * 抢锁失败（并发同键）同样按 `alreadySent=false, claimed=false` 处理——调用方必须
   * 去看这一行的最终状态，不能盲目重发。
   */
  claim(args: {
    idempotencyKey: string;
    approvalEventId: string;
    recordId: number | null;
    examNo: string;
    resourceType: OutboundResourceType;
  }): OutboundClaim {
    return withTx(this.db, () => {
      const iso = this.now().toISOString();
      const existing = this.get(args.idempotencyKey);
      if (existing !== null) {
        if (existing.state === 'sent') {
          return { claimed: false, alreadySent: true, row: existing };
        }
        // 未写成功过：attempt+1 后放行重试
        this.db
          .prepare('UPDATE outbound_idempotency SET attempts = attempts + 1, updated_at = ? WHERE idempotency_key = ?')
          .run(iso, args.idempotencyKey);
        return {
          claimed: true,
          alreadySent: false,
          row: this.get(args.idempotencyKey) as OutboundIdempotencyRow,
        };
      }

      this.db
        .prepare(
          `INSERT INTO outbound_idempotency
             (idempotency_key, approval_event_id, record_id, exam_no, resource_type, state,
              attempts, claimed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'claimed', 1, ?, ?)`,
        )
        .run(args.idempotencyKey, args.approvalEventId, args.recordId, args.examNo, args.resourceType, iso, iso);
      return {
        claimed: true,
        alreadySent: false,
        row: this.get(args.idempotencyKey) as OutboundIdempotencyRow,
      };
    });
  }

  /** 出站成功：把键标记为 `sent` 并记下对端分配的资源 id。 */
  markSent(idempotencyKey: string, resourceId: string | null): OutboundIdempotencyRow | null {
    const iso = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE outbound_idempotency
            SET state = 'sent',
                last_error_code = NULL,
                imaging_study_id = CASE WHEN ? = 'ImagingStudy' THEN ? ELSE imaging_study_id END,
                report_id       = CASE WHEN ? = 'DiagnosticReport' THEN ? ELSE report_id END,
                updated_at = ?
          WHERE idempotency_key = ?`,
      )
      .run('ImagingStudy', resourceId, 'DiagnosticReport', resourceId, iso, idempotencyKey);
    return this.get(idempotencyKey);
  }

  /** 出站失败：记错误码，键保持 `claimed`，下次重试仍放行。 */
  markFailed(idempotencyKey: string, errorCode: string | null): void {
    this.db
      .prepare('UPDATE outbound_idempotency SET last_error_code = ?, updated_at = ? WHERE idempotency_key = ?')
      .run(errorCode, this.now().toISOString(), idempotencyKey);
  }

  get(idempotencyKey: string): OutboundIdempotencyRow | null {
    const row = this.db
      .prepare(`SELECT ${IDEMPOTENCY_COLUMNS} FROM outbound_idempotency WHERE idempotency_key = ?`)
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row === undefined ? null : toIdempotencyRow(row);
  }

  /** 按准入事件聚合：一条准入事件共写了几种资源、各自是否已 sent。 */
  findByApprovalEvent(approvalEventId: string): OutboundIdempotencyRow[] {
    const rows = this.db
      .prepare(`SELECT ${IDEMPOTENCY_COLUMNS} FROM outbound_idempotency WHERE approval_event_id = ? ORDER BY id`)
      .all(approvalEventId) as Record<string, unknown>[];
    return rows.map(toIdempotencyRow);
  }

  /** 看板口径：一个准入事件的出站兑现情况。 */
  summarizeApprovalEvent(approvalEventId: string): {
    readonly total: number;
    readonly sent: number;
    readonly claimed: number;
    readonly allSent: boolean;
  } {
    const rows = this.findByApprovalEvent(approvalEventId);
    const sent = rows.filter((r) => r.state === 'sent').length;
    return { total: rows.length, sent, claimed: rows.length - sent, allSent: rows.length > 0 && sent === rows.length };
  }
}