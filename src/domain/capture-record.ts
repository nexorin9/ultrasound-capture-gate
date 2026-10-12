/**
 * 采集记录模型（`capture_record`）。
 *
 * 一条记录 = 一条超声检查申请，从 RIS 下达到准入的完整过程。
 *
 * 隐私纪律：**患者标识只以掩码落库**（`patient_id_masked`）。
 * 明文 PID-3 只在内存里经过 `maskPatientId()` 转换一次，不写库、不写审计 detail、不导出。
 *
 * 检查号纪律：`exam_no` 有唯一索引。RIS 下达时未必带检查号，
 * 此时落一个占位检查号（`待分配:<申请号>#<序号>`），等 ORU 回传真实检查号时由
 * 三键绑定替换；占位值一律带 `待分配:` 前缀，`isProvisionalExamNo()` 可识别，
 * 看板与 FHIR 出站都必须先过这道判断，避免把占位值当成真实检查号发出去。
 */

import { insertAuditEvent, withTx, type Db } from '../db/index.js';
import type { CaptureState } from '../db/schema.js';

export type { CaptureState };

export const PROVISIONAL_EXAM_PREFIX = '待分配:';

/** 一条采集记录的对外形态（字段名用院内说法，不与库列名混用）。 */
export interface CaptureRecord {
  readonly id: number;
  /** 申请号：RIS 下达的检查申请标识（OBR-3），RIS 侧权威键 */
  readonly accessionNo: string;
  /** 患者标识掩码，如 `00*****67`；明文不落库 */
  readonly patientIdMasked: string;
  /** 检查号：工作站回传的本次检查标识（OBR-3），未绑定时为占位值 */
  readonly examNo: string;
  readonly bodyPart: string | null;
  readonly examType: string | null;
  readonly urgency: string | null;
  readonly orderTime: string | null;
  readonly status: CaptureState;
  readonly capturedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 新建采集记录的入参（ORM^O01 侧）。 */
export interface NewCaptureRecord {
  readonly accessionNo: string;
  /** 患者标识明文；只在内存中用于生成掩码 */
  readonly patientId: string;
  /** RIS 已预分配检查号时直接带入，否则省略走占位值 */
  readonly examNo?: string | null;
  readonly bodyPart?: string | null;
  readonly examType?: string | null;
  readonly urgency?: string | null;
  readonly orderTime?: string | null;
  /** 建记录时的初始状态，默认「已下达」 */
  readonly status?: CaptureState;
}

interface CaptureRow {
  id: number;
  accession_no: string;
  patient_id_masked: string;
  exam_no: string;
  body_part: string | null;
  exam_type: string | null;
  urgency: string | null;
  order_time: string | null;
  status: string;
  captured_at: string | null;
  created_at: string;
  updated_at: string;
}

const SELECT_COLUMNS = `id, accession_no, patient_id_masked, exam_no, body_part, exam_type,
  urgency, order_time, status, captured_at, created_at, updated_at`;

function toRecord(row: CaptureRow): CaptureRecord {
  return {
    id: row.id,
    accessionNo: row.accession_no,
    patientIdMasked: row.patient_id_masked,
    examNo: row.exam_no,
    bodyPart: row.body_part,
    examType: row.exam_type,
    urgency: row.urgency,
    orderTime: row.order_time,
    status: row.status as CaptureState,
    capturedAt: row.captured_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 患者标识掩码：保留头 2 尾 2，中间以 `*` 顶替。
 * 长度不足 4 的标识整体打码——院内门诊号有 3 位的，露头露尾会直接认出患者。
 */
export function maskPatientId(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const chars = Array.from(raw.trim());
  if (chars.length === 0) return '';
  if (chars.length <= 4) return '*'.repeat(chars.length);
  return `${chars.slice(0, 2).join('')}${'*'.repeat(chars.length - 4)}${chars.slice(-2).join('')}`;
}

/** 是否是尚未绑定真实检查号的占位检查号。 */
export function isProvisionalExamNo(examNo: string | null | undefined): boolean {
  return typeof examNo === 'string' && examNo.startsWith(PROVISIONAL_EXAM_PREFIX);
}

/** 同一申请号下的第 n 条记录（RIS 重发医嘱未覆盖时会出现一对多）。 */
export function provisionalExamNo(accessionNo: string, sequence: number): string {
  return `${PROVISIONAL_EXAM_PREFIX}${accessionNo}#${sequence}`;
}

function nextSequence(db: Db, accessionNo: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM capture_record WHERE accession_no = ?')
    .get(accessionNo) as { n: number } | undefined;
  return (row?.n ?? 0) + 1;
}

/**
 * 建一条采集记录（ORM^O01 到达时调用），初始状态「已下达」。
 * exam_no 缺失时落占位检查号——唯一索引不允许空值，而空值在这里是常态
 * （很多 RIS 直到工作站做完才给检查号）。
 *
 * 审计纪律：建记录本身就是生命周期的第一跃（`from_state = null`），与记录行
 * 同一事务写入 `audit_event`，使审计回放有起点（见 `audit/replay.ts`）。
 * detail 只放申请号与检查号，患者标识不进审计（掩码纪律同表头）。
 */
export function createCaptureRecord(db: Db, input: NewCaptureRecord): CaptureRecord {
  const accessionNo = input.accessionNo.trim();
  const provided = input.examNo?.trim();
  const examNo = provided !== undefined && provided !== null && provided !== '' ? provided : provisionalExamNo(accessionNo, nextSequence(db, accessionNo));
  const status = input.status ?? '已下达';

  return withTx(db, () => {
    const info = db
      .prepare(
        `INSERT INTO capture_record
           (accession_no, patient_id_masked, exam_no, body_part, exam_type, urgency, order_time, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        accessionNo,
        maskPatientId(input.patientId),
        examNo,
        input.bodyPart ?? null,
        input.examType ?? null,
        input.urgency ?? null,
        input.orderTime ?? null,
        status,
      );
    const record = getCaptureRecord(db, Number(info.lastInsertRowid));
    if (record === null) throw new Error(`采集记录写入后读回失败：id=${String(info.lastInsertRowid)}`);
    insertAuditEvent(db, {
      recordId: record.id,
      actor: 'system',
      action: '下达建单',
      fromState: null,
      toState: status,
      source: 'integration',
      detail: { accessionNo, examNo, provisional: isProvisionalExamNo(examNo) },
    });
    return record;
  });
}

export function getCaptureRecord(db: Db, id: number): CaptureRecord | null {
  const row = db.prepare(`SELECT ${SELECT_COLUMNS} FROM capture_record WHERE id = ?`).get(id) as CaptureRow | undefined;
  return row === undefined ? null : toRecord(row);
}

export function findRecordByExamNo(db: Db, examNo: string): CaptureRecord | null {
  const row = db.prepare(`SELECT ${SELECT_COLUMNS} FROM capture_record WHERE exam_no = ?`).get(examNo) as CaptureRow | undefined;
  return row === undefined ? null : toRecord(row);
}

/** 按申请号取全部候选（RIS 重发会造成一条申请号对多条记录）。 */
export function findRecordsByAccessionNo(db: Db, accessionNo: string): CaptureRecord[] {
  const rows = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM capture_record WHERE accession_no = ? ORDER BY id`)
    .all(accessionNo) as CaptureRow[];
  return rows.map(toRecord);
}

/**
 * 按患者标识掩码取**尚待绑定检查号**的候选记录。
 *
 * 工作站侧回传的 `ORU^R01` 只带检查号（OBR-3）与患者标识（PID-3），不带申请号；
 * 而 RIS 下达时的记录检查号还多是占位值。两者之间的桥就是「同一个患者名下、
 * 还没绑上真实检查号的那张检查单」——因此这里按**掩码精确相等**取候选，
 * 取不到或取到多条都交给调用方拒收，绝不按时间就近、按部位相近去猜一条。
 */
export function findPendingRecordsByPatientMask(db: Db, patientIdMasked: string): CaptureRecord[] {
  if (patientIdMasked === '') return [];
  const rows = db
    .prepare(
      `SELECT ${SELECT_COLUMNS} FROM capture_record
        WHERE patient_id_masked = ?
          AND exam_no LIKE ?
          AND status IN ('已下达', '待补', '已驳回')
        ORDER BY id`,
    )
    .all(patientIdMasked, `${PROVISIONAL_EXAM_PREFIX}%`) as CaptureRow[];
  return rows.map(toRecord);
}

export interface ListCaptureOptions {
  readonly status?: CaptureState;
  readonly limit?: number;
}

/** 看板工作列表：按状态过滤，默认最近更新的在前。 */
export function listCaptureRecords(db: Db, options: ListCaptureOptions = {}): CaptureRecord[] {
  const limit = options.limit ?? 100;
  const rows =
    options.status === undefined
      ? (db.prepare(`SELECT ${SELECT_COLUMNS} FROM capture_record ORDER BY updated_at DESC, id DESC LIMIT ?`).all(limit) as CaptureRow[])
      : (db
          .prepare(`SELECT ${SELECT_COLUMNS} FROM capture_record WHERE status = ? ORDER BY updated_at DESC, id DESC LIMIT ?`)
          .all(options.status, limit) as CaptureRow[]);
  return rows.map(toRecord);
}

/**
 * 把占位检查号换成工作站回传的真实检查号，并记采集时间。
 *
 * 冲突由调用方（三键绑定）在事务外先判，避免这里抛 SQLITE_CONSTRAINT 让
 * 信息科看到天书；返回 false 表示「检查号已被别的记录占用」，未产生写入。
 */
export function attachExamNo(db: Db, args: { recordId: number; examNo: string; capturedAt?: string | null }): boolean {
  return withTx(db, () => {
    const occupied = db.prepare('SELECT id FROM capture_record WHERE exam_no = ? AND id <> ?').get(args.examNo, args.recordId) as
      | { id: number }
      | undefined;
    if (occupied !== undefined) return false;
    const info = db
      .prepare(
        `UPDATE capture_record
            SET exam_no = ?,
                captured_at = COALESCE(?, captured_at),
                updated_at = datetime('now','localtime')
          WHERE id = ? AND exam_no = ?`,
      )
      .run(args.examNo, args.capturedAt ?? null, args.recordId, findRecordExamNo(db, args.recordId) ?? '');
    return info.changes === 1;
  });
}

function findRecordExamNo(db: Db, recordId: number): string | null {
  const row = db.prepare('SELECT exam_no FROM capture_record WHERE id = ?').get(recordId) as { exam_no: string } | undefined;
  return row?.exam_no ?? null;
}

/** 采集记录计数（看板概览用）。 */
export function countCaptureRecords(db: Db, status?: CaptureState): number {
  const row =
    status === undefined
      ? (db.prepare('SELECT COUNT(*) AS n FROM capture_record').get() as { n: number })
      : (db.prepare('SELECT COUNT(*) AS n FROM capture_record WHERE status = ?').get(status) as { n: number });
  return row.n;
}