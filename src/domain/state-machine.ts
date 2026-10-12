/**
 * 采集记录状态机（声明式转移表 + 唯一推进 API）。
 *
 * 允许的迁移来自 `src/db/schema.ts → STATE_TRANSITIONS`（只读真源）：
 *   已下达 → 采集中 / 已驳回
 *   采集中 → 待补 / 待审核 / 已驳回
 *   待补   → 采集中 / 已驳回
 *   待审核 → 已准入 / 待补 / 已驳回
 *   已准入 →（终态，无出边）
 *   已驳回 → 采集中（补录后重采）
 *
 * 三条硬纪律：
 * 1. **状态只能经 `transition()` 改**——业务代码直接 UPDATE `capture_record.status`
 *    会让审计断链；转移表本身是只读的，代码里没有第二份硬编码。
 * 2. **非法迁移抛错且不落数据**（如 已准入 → 待补）：抛错抛给调用方，
 *    看板与人工确认路径据此返回负应答。
 * 3. **每次迁移写一行审计**（含 from/to、原因码、操作人、来源），
 *    与状态更新在同一事务里，进程重启后仍可完整回放。
 */

import { insertAuditEvent, withTx, type Db } from '../db/index.js';
import { CAPTURE_STATES, STATE_TRANSITIONS, isTransitionAllowed, type CaptureState } from '../db/schema.js';

export { CAPTURE_STATES, STATE_TRANSITIONS, isTransitionAllowed };
export type { CaptureState };

/**
 * 每条转移对应的动作名（审计 `action` 列，看板按它分类）。
 * 只登记出边上的动作；某个状态下没有去某状态的动作时调用方取不到，
 * 由 `transition()` 回落到 `from→to` 的字面写法。
 */
export const TRANSITION_ACTIONS: Readonly<Record<CaptureState, Readonly<Partial<Record<CaptureState, string>>>>> = {
  已下达: { 采集中: '三键绑定', 已驳回: '下达即拒收' },
  采集中: { 待补: '判定缺项', 待审核: '判定通过', 已驳回: '退回补录' },
  待补: { 采集中: '补录后重采', 已驳回: '补录超期退回' },
  待审核: { 已准入: '审核准入', 待补: '审核退回补录', 已驳回: '审核驳回' },
  已准入: {},
  已驳回: { 采集中: '驳回后重新采集' },
};

/** 终态：无出边，任何再迁移都是非法。 */
export const TERMINAL_STATES: readonly CaptureState[] = ['已准入'];

export class RecordNotFoundError extends Error {
  readonly code = 'SM_RECORD_NOT_FOUND';
  constructor(readonly recordId: number) {
    super(`[SM_RECORD_NOT_FOUND] 采集记录不存在：id=${recordId}`);
    this.name = 'RecordNotFoundError';
  }
}

export class IllegalTransitionError extends Error {
  readonly code = 'DB_ILLEGAL_TRANSITION';

  constructor(
    readonly from: CaptureState,
    readonly to: CaptureState,
  ) {
    const allowed = STATE_TRANSITIONS[from];
    super(`[DB_ILLEGAL_TRANSITION] 不允许的状态迁移 ${from} → ${to}；${from} 只能去 ${allowed.length === 0 ? '（终态，无出边）' : allowed.join(' / ')}`);
    this.name = 'IllegalTransitionError';
  }
}

export class ConcurrentModificationError extends Error {
  readonly code = 'SM_CONCURRENT_MODIFICATION';

  constructor(readonly recordId: number, readonly expected: CaptureState) {
    super(`[SM_CONCURRENT_MODIFICATION] 记录 ${recordId} 的状态已被其他会话改动（期望仍为 ${expected}），本次迁移未落库`);
    this.name = 'ConcurrentModificationError';
  }
}

export class RejectionReasonRequiredError extends Error {
  readonly code = 'SM_REJECTION_REASON_REQUIRED';

  constructor() {
    super('[SM_REJECTION_REASON_REQUIRED] 驳回必须写明原因，审核台与审计都要用');
    this.name = 'RejectionReasonRequiredError';
  }
}

export class UnknownStateError extends Error {
  readonly code = 'SM_UNKNOWN_STATE';

  constructor(readonly value: string) {
    super(`[SM_UNKNOWN_STATE] 不在采集状态枚举内：${value}；合法值 ${CAPTURE_STATES.join(' / ')}`);
    this.name = 'UnknownStateError';
  }
}

export interface TransitionArgs {
  readonly recordId: number;
  /** 目标状态；**不要**传 from——from 一律以库里的真实状态为准，调用方说了不算 */
  readonly to: CaptureState;
  readonly actor: string;
  /** 动作名；省略时用转移表里的默认动作 */
  readonly action?: string;
  readonly reason?: string | null;
  readonly reasonCode?: string | null;
  /** 来源：`system`（服务内自动）/ `operator`（人工）/ `integration`（外部回写） */
  readonly source?: string;
  /** 审计明细；**不得**放入患者可识别字段 */
  readonly detail?: unknown;
}

export interface TransitionResult {
  readonly recordId: number;
  readonly from: CaptureState;
  readonly to: CaptureState;
  readonly auditId: number;
}

const KNOWN_STATES: ReadonlySet<string> = new Set<string>(CAPTURE_STATES);

function readStatus(db: Db, recordId: number): CaptureState | null {
  const row = db.prepare('SELECT status FROM capture_record WHERE id = ?').get(recordId) as { status: string } | undefined;
  if (row === undefined) return null;
  if (!KNOWN_STATES.has(row.status)) throw new UnknownStateError(row.status);
  return row.status as CaptureState;
}

export function readState(db: Db, recordId: number): CaptureState | null {
  return readStatus(db, recordId);
}

/** 纯判断：这条迁移合不合法（不落库）。 */
export function assertTransitionAllowed(from: CaptureState, to: CaptureState): void {
  if (!KNOWN_STATES.has(to)) throw new UnknownStateError(to);
  if (!isTransitionAllowed(from, to)) throw new IllegalTransitionError(from, to);
}

/**
 * 推进状态的唯一入口：读真实状态 → 校验转移表 → CAS 更新 → 写审计，全在一个事务里。
 * 任一步失败即整体回滚，不会出现「状态改了但没审计」或「审计写了但状态没改」。
 */
export function transition(db: Db, args: TransitionArgs): TransitionResult {
  if (!KNOWN_STATES.has(args.to)) throw new UnknownStateError(args.to);
  if (args.to === '已驳回' && (args.reason === undefined || args.reason === null || args.reason.trim() === '')) {
    throw new RejectionReasonRequiredError();
  }

  return withTx(db, () => {
    const from = readStatus(db, args.recordId);
    if (from === null) throw new RecordNotFoundError(args.recordId);
    if (!isTransitionAllowed(from, args.to)) throw new IllegalTransitionError(from, args.to);

    const info = db
      .prepare('UPDATE capture_record SET status = ?, updated_at = datetime(\'now\',\'localtime\') WHERE id = ? AND status = ?')
      .run(args.to, args.recordId, from);
    if (info.changes !== 1) throw new ConcurrentModificationError(args.recordId, from);

    const auditId = insertAuditEvent(db, {
      recordId: args.recordId,
      actor: args.actor,
      action: args.action ?? TRANSITION_ACTIONS[from][args.to] ?? `${from}→${args.to}`,
      fromState: from,
      toState: args.to,
      reason: args.reason ?? null,
      reasonCode: args.reasonCode ?? null,
      source: args.source ?? 'system',
      detail: args.detail,
    });

    return { recordId: args.recordId, from, to: args.to, auditId };
  });
}

/* ── 业务语义包装：把转移表里的动作名固定下来，调用处读得懂 ────────────── */

/** 三键绑定成功：已下达 → 采集中 */
export function markCollecting(db: Db, args: { recordId: number; actor: string; detail?: unknown }): TransitionResult {
  return transition(db, { recordId: args.recordId, to: '采集中', actor: args.actor, source: 'system', detail: args.detail });
}

/** 判定缺项：采集中 → 待补 */
export function markMissingItems(db: Db, args: { recordId: number; actor: string; reason: string; detail?: unknown }): TransitionResult {
  return transition(db, {
    recordId: args.recordId,
    to: '待补',
    actor: args.actor,
    reason: args.reason,
    reasonCode: 'GATE_MISSING_ITEMS',
    source: 'system',
    detail: args.detail,
  });
}

/** 判定通过：采集中 → 待审核 */
export function markPendingReview(db: Db, args: { recordId: number; actor: string; detail?: unknown }): TransitionResult {
  return transition(db, { recordId: args.recordId, to: '待审核', actor: args.actor, source: 'system', detail: args.detail });
}

/** 人工准入：待审核 → 已准入 */
export function approveAdmission(db: Db, args: { recordId: number; actor: string; detail?: unknown }): TransitionResult {
  return transition(db, {
    recordId: args.recordId,
    to: '已准入',
    actor: args.actor,
    source: 'operator',
    detail: args.detail,
  });
}

/** 人工驳回：任意在途态 → 已驳回（原因必填） */
export function rejectCapture(
  db: Db,
  args: { recordId: number; actor: string; reason: string; reasonCode?: string; detail?: unknown },
): TransitionResult {
  return transition(db, {
    recordId: args.recordId,
    to: '已驳回',
    actor: args.actor,
    reason: args.reason,
    reasonCode: args.reasonCode ?? 'OPERATOR_REJECTED',
    source: 'operator',
    detail: args.detail,
  });
}

/** 补录后重采：待补 / 已驳回 → 采集中 */
export function resumeCapture(db: Db, args: { recordId: number; actor: string; detail?: unknown }): TransitionResult {
  return transition(db, { recordId: args.recordId, to: '采集中', actor: args.actor, source: args.actor === 'system' ? 'system' : 'operator', detail: args.detail });
}

/* ── 审计查询（重启后回放与看板详情用） ───────────────────────────────── */

export interface AuditEntry {
  readonly id: number;
  readonly recordId: number | null;
  readonly actor: string;
  readonly action: string;
  readonly fromState: string | null;
  readonly toState: string | null;
  readonly reason: string | null;
  readonly reasonCode: string | null;
  readonly source: string;
  readonly detailJson: string | null;
  readonly createdAt: string;
}

export function listAuditEvents(db: Db, recordId: number): AuditEntry[] {
  const rows = db
    .prepare(
      `SELECT id, record_id, actor, action, from_state, to_state, reason, reason_code, source, detail_json, created_at
         FROM audit_event WHERE record_id = ? ORDER BY id`,
    )
    .all(recordId) as {
    id: number;
    record_id: number | null;
    actor: string;
    action: string;
    from_state: string | null;
    to_state: string | null;
    reason: string | null;
    reason_code: string | null;
    source: string;
    detail_json: string | null;
    created_at: string;
  }[];
  return rows.map((row) => ({
    id: row.id,
    recordId: row.record_id,
    actor: row.actor,
    action: row.action,
    fromState: row.from_state,
    toState: row.to_state,
    reason: row.reason,
    reasonCode: row.reason_code,
    source: row.source,
    detailJson: row.detail_json,
    createdAt: row.created_at,
  }));
}