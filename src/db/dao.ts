/**
 * 数据访问层（DAO）与事务边界。
 *
 * Task 2 落了 schema，Task 5 落了领域语义（记录模型 / 幂等 / 状态机），
 * 本文件把**四张表的读写收成一套带类型的方法**，让入站编排、判定引擎、
 * 看板与导出都只通过这一个入口碰库：
 *
 *   - `records`      采集记录：插入 / 更新 / 分页查询 / 按检查号与申请号检索
 *   - `decisions`    准入结论：插入 / 更新 / 按记录取最新与历史
 *   - `idempotency`  幂等去重：认领 / 补关联 / 回存结论 / 重投计数
 *   - `audit`        审计：追加 / 按记录取时间线 / 全量分页
 *
 * 四条硬纪律（与 spec 的「闭环维度」一一对应）：
 *
 * 1. **状态迁移 + 审计行同一事务**。`transitionWithAudit()` 是唯一对外的
 *    状态推进入口；审计写失败 → 整体回滚，状态绝不留在「改了但没审计」的
 *    半途。飞检回溯靠的就是这两张表的一致性。
 * 2. **幂等冲突不抛裸异常**。`claimIdempotency()` 用 `ON CONFLICT DO NOTHING`
 *    把「唯一键已存在」翻译成「命中既有记录 + 返回既有 ID」，调用方据此
 *    丢弃重复报文，绝不新增第二条记录，也绝不把 SQLITE_CONSTRAINT 抛给
 *    信息科看天书。
 * 3. **并发双写同键只落一条**。两个连接同时认领同一幂等键时，靠 SQLite 的
 *    写事务串行化 + ON CONFLICT 保证只有一行，另一方拿到同一个 ID。
 * 4. **重启后队列与状态完整恢复**。所有状态都在库里，没有内存单点；
 *    重建 DAO 实例读到的队列、状态、幂等行与重启前一致。
 *
 * 隐私纪律：本层只读写 `patient_id_masked`，患者标识明文永不出现在
 * 查询结果、审计 detail 或导出里。
 */

import type { Db } from './index.js';
import { insertAuditEvent, withTx } from './index.js';
import type { CaptureState } from './schema.js';
import { CAPTURE_STATES } from './schema.js';
import {
  attachExamNo,
  countCaptureRecords,
  createCaptureRecord,
  findRecordByExamNo,
  findRecordsByAccessionNo,
  getCaptureRecord,
  listCaptureRecords,
  maskPatientId,
  type CaptureRecord,
  type NewCaptureRecord,
} from '../domain/capture-record.js';
import {
  attachRecordId,
  findIdempotencyRow,
  storeResult,
  type IdempotencyRow,
  type MessageFingerprint,
} from '../domain/idempotency.js';
import {
  approveAdmission,
  listAuditEvents,
  markCollecting,
  markMissingItems,
  markPendingReview,
  rejectCapture,
  resumeCapture,
  transition,
  type AuditEntry,
  type TransitionArgs,
  type TransitionResult,
} from '../domain/state-machine.js';

export type { AuditEntry, CaptureRecord, CaptureState, IdempotencyRow, MessageFingerprint };
export type { NewCaptureRecord, TransitionArgs, TransitionResult };

/* ── 分页 ──────────────────────────────────────────────────────────────── */

export interface Page<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

export interface PageOptions {
  readonly limit?: number;
  readonly offset?: number;
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 500;

function normalizePage(options: PageOptions): { limit: number; offset: number } {
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? DEFAULT_PAGE_LIMIT)), MAX_PAGE_LIMIT);
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  return { limit, offset };
}

function parseJsonArray(json: string | null | undefined): unknown[] {
  if (json === null || json === undefined || json === '') return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // 库里存的是本服务写入的 JSON；万一损坏，按空集合处理而不是让读路径抛错，
    // 让看板仍能显示「结论缺失」而不是整屏白屏。
    return [];
  }
}

function parseJsonObject(json: string | null | undefined): unknown {
  if (json === null || json === undefined || json === '') return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

/* ── 准入结论 ──────────────────────────────────────────────────────────── */

/** 看板卡片颜色分级：`阻断` 必须整改、`提示` 需人工确认、`放行待确认` 只差组长签字。 */
export const DECISION_SEVERITIES = ['阻断', '提示', '放行待确认'] as const;
export type DecisionSeverity = (typeof DECISION_SEVERITIES)[number];

export interface GateDecisionRow {
  readonly id: number;
  readonly recordId: number;
  readonly missing: unknown[];
  readonly combination: unknown[];
  /**
   * 整改草稿按 **原样** 读回，不走 `parseJsonArray`。
   *
   * gate 层产出的 `GateRemediation`（`src/gate/postprocess.ts`）是 `{summary, steps, cautions}`
   * 对象，不是数组；早期把它按数组读，对象会被悄悄读成 `[]`，技师侧就看不到整改步骤了。
   * 列默认值仍是 `'[]'`，所以空草稿与「无草稿」在读侧都归 null，调用方各自判空。
   */
  readonly remediation: unknown;
  readonly severity: DecisionSeverity;
  readonly needHumanReview: boolean;
  readonly degraded: boolean;
  readonly degradeReason: string | null;
  readonly decidedAt: string;
}

export interface NewGateDecision {
  readonly recordId: number;
  readonly missing?: unknown[];
  readonly combination?: unknown[];
  readonly remediation?: unknown;
  readonly severity?: DecisionSeverity;
  readonly needHumanReview?: boolean;
  readonly degraded?: boolean;
  readonly degradeReason?: string | null;
}

interface DecisionDbRow {
  id: number;
  record_id: number;
  missing_json: string;
  combination_json: string;
  remediation_json: string;
  severity: string;
  need_human_review: number;
  degraded: number;
  degrade_reason: string | null;
  decided_at: string;
}

function toDecision(row: DecisionDbRow): GateDecisionRow {
  return {
    id: row.id,
    recordId: row.record_id,
    missing: parseJsonArray(row.missing_json),
    combination: parseJsonArray(row.combination_json),
    remediation: parseJsonObject(row.remediation_json),
    severity: (DECISION_SEVERITIES as readonly string[]).includes(row.severity)
      ? (row.severity as DecisionSeverity)
      : '提示',
    needHumanReview: row.need_human_review === 1,
    degraded: row.degraded === 1,
    degradeReason: row.degrade_reason,
    decidedAt: row.decided_at,
  };
}

const DECISION_COLUMNS = `id, record_id, missing_json, combination_json, remediation_json,
  severity, need_human_review, degraded, degrade_reason, decided_at`;

/* ── 幂等认领结果 ──────────────────────────────────────────────────────── */

export interface IdempotencyClaim {
  /** true = 首次收到；false = 重复投递，调用方必须丢弃该报文 */
  readonly claimed: boolean;
  readonly id: number;
  readonly recordId: number | null;
  readonly fingerprint: MessageFingerprint;
}

const SQLITE_CONSTRAINT = /SQLITE_CONSTRAINT|UNIQUE constraint failed/i;

/** 按 id 读回一条准入结论；`insert` 写入后要立刻自校验读得回来。 */
function readDecision(db: Db, id: number): GateDecisionRow | null {
  const row = db.prepare(`SELECT ${DECISION_COLUMNS} FROM gate_decision WHERE id = ?`).get(id) as
    | DecisionDbRow
    | undefined;
  return row === undefined ? null : toDecision(row);
}

/** 重投计数 +1；返回是否命中一行（id 不存在时为 false）。 */
function bumpReplayRow(db: Db, id: number): boolean {
  return db.prepare('UPDATE idempotency SET replay_count = replay_count + 1 WHERE id = ?').run(id).changes === 1;
}

/* ── DAO ───────────────────────────────────────────────────────────────── */

export class GateDao {
  constructor(readonly db: Db) {}

  /** 便捷入口：打开连接并返回 DAO（测试与脚本用）。 */
  static open(db: Db): GateDao {
    return new GateDao(db);
  }

  /** 统一事务入口；回调抛错即回滚。 */
  transaction<T>(fn: (dao: GateDao) => T): T {
    return withTx(this.db, () => fn(this));
  }

  /* ── 采集记录 ────────────────────────────────────────────────────────── */

  readonly records = {
    /** 插入：ORM^O01 到达建记录（患者标识入参是明文，落库前掩码）。 */
    insert: (input: NewCaptureRecord): CaptureRecord => createCaptureRecord(this.db, input),

    get: (id: number): CaptureRecord | null => getCaptureRecord(this.db, id),

    findByExamNo: (examNo: string): CaptureRecord | null => findRecordByExamNo(this.db, examNo),

    findByAccessionNo: (accessionNo: string): CaptureRecord[] => findRecordsByAccessionNo(this.db, accessionNo),

    /** 三键绑定时把占位检查号换成真实检查号；冲突返回 false（不产生写入）。 */
    attachExamNo: (args: { recordId: number; examNo: string; capturedAt?: string | null }): boolean =>
      attachExamNo(this.db, args),

    /** 看板工作列表（不分页，取最近 N 条）。 */
    recent: (options: { status?: CaptureState; limit?: number } = {}): CaptureRecord[] =>
      listCaptureRecords(this.db, options),

    /**
     * 分页查询：看板三泳道与交接班导出都走它。
     * 排序固定 `updated_at DESC, id DESC`——同一秒内多条更新时靠 id 兜底，
     * 保证翻页不重不漏。
     */
    page: (options: PageOptions & { status?: CaptureState } = {}): Page<CaptureRecord> => {
      const { limit, offset } = normalizePage(options);
      const total = countCaptureRecords(this.db, options.status);
      const rows =
        options.status === undefined
          ? (this.db
              .prepare(`SELECT id FROM capture_record ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
              .all(limit, offset) as { id: number }[])
          : (this.db
              .prepare(`SELECT id FROM capture_record WHERE status = ? ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
              .all(options.status, limit, offset) as { id: number }[]);
      const items = rows.map((r) => getCaptureRecord(this.db, r.id)).filter((r): r is CaptureRecord => r !== null);
      return { items, total, limit, offset };
    },

    /** 更新可编辑字段（不含 status——状态只能经 `transitionWithAudit`）。 */
    updateFields: (
      id: number,
      patch: Partial<Pick<CaptureRecord, 'bodyPart' | 'examType' | 'urgency' | 'orderTime' | 'capturedAt'>>,
    ): boolean => {
      // 白名单映射：字段名是 TS 侧的驼峰，列名是库里的蛇形。
      // 不把 patch 的键直接拼进 SQL——那等于让调用方能往任意列写值。
      const columns: Record<string, unknown> = {
        body_part: patch.bodyPart,
        exam_type: patch.examType,
        urgency: patch.urgency,
        order_time: patch.orderTime,
        captured_at: patch.capturedAt,
      };
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const [column, value] of Object.entries(columns)) {
        if (value === undefined) continue;
        sets.push(`${column} = ?`);
        params.push(value);
      }
      if (sets.length === 0) return false;
      sets.push("updated_at = datetime('now','localtime')");
      params.push(id);
      const info = this.db.prepare(`UPDATE capture_record SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      return info.changes === 1;
    },

    /** 各状态计数（看板泳道角标与指标聚合用）。 */
    countByStatus: (): Record<CaptureState, number> => {
      const counts = Object.fromEntries(CAPTURE_STATES.map((s) => [s, 0])) as Record<CaptureState, number>;
      const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM capture_record GROUP BY status').all() as {
        status: string;
        n: number;
      }[];
      for (const row of rows) {
        if ((CAPTURE_STATES as readonly string[]).includes(row.status)) {
          counts[row.status as CaptureState] = row.n;
        }
      }
      return counts;
    },

    total: (): number => countCaptureRecords(this.db),

    /** 掩码工具再导出，便于入站层统一处理患者标识。 */
    maskPatientId,
  };

  /* ── 准入结论 ────────────────────────────────────────────────────────── */

  readonly decisions = {
    insert: (input: NewGateDecision): GateDecisionRow => {
      const info = this.db
        .prepare(
          `INSERT INTO gate_decision
             (record_id, missing_json, combination_json, remediation_json, severity, need_human_review, degraded, degrade_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.recordId,
          JSON.stringify(input.missing ?? []),
          JSON.stringify(input.combination ?? []),
          JSON.stringify(input.remediation ?? []),
          input.severity ?? '提示',
          input.needHumanReview === false ? 0 : 1,
          input.degraded === true ? 1 : 0,
          input.degradeReason ?? null,
        );
      const inserted = readDecision(this.db, Number(info.lastInsertRowid));
      if (inserted === null) throw new Error(`准入结论写入后读回失败：id=${String(info.lastInsertRowid)}`);
      return inserted;
    },

    get: (id: number): GateDecisionRow | null => readDecision(this.db, id),

    /** 某条采集记录的最新结论（看板卡与详情抽屉默认读这个）。 */
    latest: (recordId: number): GateDecisionRow | null => {
      const row = this.db
        .prepare(`SELECT ${DECISION_COLUMNS} FROM gate_decision WHERE record_id = ? ORDER BY decided_at DESC, id DESC LIMIT 1`)
        .get(recordId) as DecisionDbRow | undefined;
      return row === undefined ? null : toDecision(row);
    },

    /** 某条记录的历史结论（整改重提会多次判定，看板要能翻历史）。 */
    list: (recordId: number, options: PageOptions = {}): GateDecisionRow[] => {
      const { limit } = normalizePage(options);
      const rows = this.db
        .prepare(`SELECT ${DECISION_COLUMNS} FROM gate_decision WHERE record_id = ? ORDER BY id DESC LIMIT ?`)
        .all(recordId, limit) as DecisionDbRow[];
      return rows.map(toDecision);
    },

    /**
     * 整改重提后把上一条结论标记为「已被新一轮取代」——不改历史内容，
     * 只置 `need_human_review`，让详情能区分「当前有效结论」与「历史结论」。
     */
    supersede: (decisionId: number): boolean => {
      const info = this.db.prepare('UPDATE gate_decision SET need_human_review = 1 WHERE id = ?').run(decisionId);
      return info.changes === 1;
    },

    count: (recordId: number): number => {
      const row = this.db.prepare('SELECT COUNT(*) AS n FROM gate_decision WHERE record_id = ?').get(recordId) as {
        n: number;
      };
      return row.n;
    },
  };

  /* ── 幂等 ────────────────────────────────────────────────────────────── */

  readonly idempotency = {
    /**
     * 认领一条报文。命中唯一键 → `claimed: false` + 既有行 ID（不新增）。
     *
     * 用 `ON CONFLICT DO NOTHING` 而不是「先查后插」：后者在两个连接同时
     * 认领同一键时会出现两边都查空、其中一个 INSERT 撞约束的窗口，
     * 那道窗口由捕获异常兜住，但仍可能漏掉更晚的第三次并发。交给 SQLite
     * 的写事务串行化，一条语句就够。
     */
    claim: (
      fingerprint: MessageFingerprint,
      options: { recordId?: number | null; result?: unknown } = {},
    ): IdempotencyClaim => {
      return withTx(this.db, () => {
        const recordId = options.recordId ?? null;

        let info: { changes: number; lastInsertRowid: number | bigint };
        try {
          info = this.db
            .prepare(
              `INSERT INTO idempotency (exam_no, msh_control_id, segment_type, record_id)
               VALUES (?, ?, ?, ?)
               ON CONFLICT (exam_no, msh_control_id, segment_type) DO NOTHING`,
            )
            .run(fingerprint.examNo, fingerprint.controlId, fingerprint.segmentType, recordId);
        } catch (error) {
          if (!SQLITE_CONSTRAINT.test(String((error as Error)?.message ?? ''))) throw error;
          info = { changes: 0, lastInsertRowid: 0 };
        }

        if (info.changes === 1) {
          const id = Number(info.lastInsertRowid);
          if (options.result !== undefined) storeResult(this.db, id, options.result);
          return { claimed: true, id, recordId, fingerprint };
        }

        // 命中：读回既有行，另一方拿到的就是同一个 ID 与同一个 record_id。
        const existing = findIdempotencyRow(this.db, fingerprint);
        if (existing === null) {
          // 理论不可达：刚判定冲突就查不到行，说明有人删了幂等行。抛错而不是假装成功。
          throw new Error(`幂等行在冲突后丢失：${fingerprint.examNo}|${fingerprint.controlId}|${fingerprint.segmentType}`);
        }
        bumpReplayRow(this.db, existing.id);
        return { claimed: false, id: existing.id, recordId: existing.recordId, fingerprint };
      });
    },

    /** 重投计数 +1（看板「重复报文」列与排障区分网络抖动 / 工作站真重传）。 */
    bumpReplay: (id: number): boolean => bumpReplayRow(this.db, id),

    find: (fingerprint: MessageFingerprint): IdempotencyRow | null => findIdempotencyRow(this.db, fingerprint),

    /** ORM 建完记录后回填归属（此时才知道 record_id）。 */
    attachRecord: (idempotencyId: number, recordId: number): void => attachRecordId(this.db, idempotencyId, recordId),

    /** 回存处理结论，重复投递时原样回放给对端。 */
    storeResult: (idempotencyId: number, result: unknown): void => storeResult(this.db, idempotencyId, result),

    /** 某条采集记录收到的全部报文（详情抽屉的「入站报文」列表）。 */
    listByRecord: (recordId: number): IdempotencyRow[] => {
      const rows = this.db
        .prepare(
          `SELECT id, exam_no, msh_control_id, segment_type, record_id, result_json, received_at, replay_count
             FROM idempotency WHERE record_id = ? ORDER BY id`,
        )
        .all(recordId) as {
        id: number;
        exam_no: string;
        msh_control_id: string;
        segment_type: string;
        record_id: number | null;
        result_json: string | null;
        received_at: string;
        replay_count: number;
      }[];
      return rows.map((row) => ({
        id: row.id,
        examNo: row.exam_no,
        controlId: row.msh_control_id,
        segmentType: row.segment_type,
        recordId: row.record_id,
        resultJson: row.result_json,
        receivedAt: row.received_at,
        replayCount: row.replay_count,
      }));
    },

    /** 全库重投次数之和（接口异常排查指标）。 */
    totalReplays: (): number => {
      const row = this.db.prepare('SELECT COALESCE(SUM(replay_count), 0) AS n FROM idempotency').get() as { n: number };
      return row.n;
    },
  };

  /* ── 审计 ────────────────────────────────────────────────────────────── */

  readonly audit = {
    /**
     * 追加审计行。**不要**在业务代码里直接写这条 INSERT——走这里的原因码与
     * 脱敏过滤口径只此一处，将来加「审计里禁止出现患者明文」的扫描器时只改一个点。
     */
    append: (args: {
      recordId: number | null;
      actor: string;
      action: string;
      fromState?: string | null;
      toState?: string | null;
      reason?: string | null;
      reasonCode?: string | null;
      source?: string;
      detail?: unknown;
    }): number =>
      insertAuditEvent(this.db, {
        recordId: args.recordId,
        actor: args.actor,
        action: args.action,
        fromState: args.fromState ?? null,
        toState: args.toState ?? null,
        reason: args.reason ?? null,
        reasonCode: args.reasonCode ?? null,
        source: args.source ?? 'system',
        detail: args.detail,
      }),

    /** 按记录取完整时间线（飞检 / 交接班回放）。 */
    forRecord: (recordId: number): AuditEntry[] => listAuditEvents(this.db, recordId),

    /** 全量分页（内审按时间窗导出用）。 */
    page: (options: PageOptions & { reasonCode?: string } = {}): Page<AuditEntry> => {
      const { limit, offset } = normalizePage(options);
      const where = options.reasonCode === undefined ? '' : ' WHERE reason_code = ?';
      const params: unknown[] = options.reasonCode === undefined ? [] : [options.reasonCode];
      const total = (
        this.db.prepare(`SELECT COUNT(*) AS n FROM audit_event${where}`).get(...params) as { n: number }
      ).n;
      const rows = this.db
        .prepare(
          `SELECT id, record_id, actor, action, from_state, to_state, reason, reason_code, source, detail_json, created_at
             FROM audit_event${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as {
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
      return {
        items: rows.map((row) => ({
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
        })),
        total,
        limit,
        offset,
      };
    },

    /** 按原因码聚合（绑定拒绝 / 降级 / 驳回的分类统计）。 */
    countByReasonCode: (): Record<string, number> => {
      const rows = this.db
        .prepare('SELECT reason_code, COUNT(*) AS n FROM audit_event WHERE reason_code IS NOT NULL GROUP BY reason_code')
        .all() as { reason_code: string; n: number }[];
      return Object.fromEntries(rows.map((r) => [r.reason_code, r.n]));
    },
  };

  /* ── 状态迁移（唯一对外推进入口） ─────────────────────────────────────── */

  /**
   * 状态迁移 + 审计行 = **同一事务**。审计写失败会连状态一起回滚，
   * 不会留下「状态已推进但查不到谁在何时放行」的记录。
   */
  transitionWithAudit = (args: TransitionArgs): TransitionResult => transition(this.db, args);

  /** 语义包装：直接复用领域层的动作名，读调用处就知道这次迁移是什么。 */
  readonly lifecycle = {
    collecting: (recordId: number, actor: string, detail?: unknown) =>
      markCollecting(this.db, { recordId, actor, detail }),
    missingItems: (recordId: number, actor: string, reason: string, detail?: unknown) =>
      markMissingItems(this.db, { recordId, actor, reason, detail }),
    pendingReview: (recordId: number, actor: string, detail?: unknown) => markPendingReview(this.db, { recordId, actor, detail }),
    approved: (recordId: number, actor: string, detail?: unknown) => approveAdmission(this.db, { recordId, actor, detail }),
    rejected: (recordId: number, actor: string, reason: string, reasonCode?: string, detail?: unknown) =>
      rejectCapture(this.db, { recordId, actor, reason, reasonCode, detail }),
    resumed: (recordId: number, actor: string, detail?: unknown) => resumeCapture(this.db, { recordId, actor, detail }),
  };

  /** 判定结论 JSON 解析（导出层复用）。 */
  static parseDetail = parseJsonObject;
}