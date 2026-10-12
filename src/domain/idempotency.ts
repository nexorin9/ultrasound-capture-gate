/**
 * 幂等去重（`idempotency` 表）。
 *
 * 唯一键 = **检查号 + MSH-10 消息控制号 + 段类型**，对应 `ux_idempotency_key`。
 * 超声工作站在网络抖动时会把同一条 ORU 重发多次，MLLP 重连也可能把缓冲区里
 * 压着的旧包再吐一遍；没有幂等就会在看板上冒出两条一样的检查记录，
 * 后面 FHIR 出站还会把同一份 ImagingStudy 推两遍。
 *
 * 语义：`claimMessage()` 先占坑——
 * - `claimed: true`  = 首次收到，调用方继续走绑定与判定；
 * - `claimed: false` = 重复投递，**丢弃该报文**，返回既有幂等行；
 *   若上次已关联采集记录，连同记录 id 一起返回，让对端拿到同一份应答。
 *
 * 底层 `claimIdempotencyKey()`（`src/db/index.ts`）已在事务里做「查 → 插」，
 * 本模块只负责领域语义、结果回存与可观测计数。
 */

import { claimIdempotencyKey, withTx, type Db } from '../db/index.js';

export interface MessageFingerprint {
  /** 检查号（OBR-3）；占位检查号不入幂等表——它还没有真实归属 */
  readonly examNo: string;
  /** MSH-10 消息控制号 */
  readonly controlId: string;
  /** 段类型：`ORM^O01` / `OMG^O01` / `ORU^R01` */
  readonly segmentType: string;
}

export interface ClaimInput extends MessageFingerprint {
  /** 已知采集记录时带上（ORM 建记录后回填） */
  readonly recordId?: number | null;
  /** 处理结论，存进 `result_json`，重复投递时原样回放给对端 */
  readonly result?: unknown;
}

export interface ClaimedResult {
  readonly outcome: 'claimed';
  readonly idempotencyKey: string;
  readonly id: number;
  readonly recordId: number | null;
}

export interface ReplayResult {
  readonly outcome: 'replay';
  readonly idempotencyKey: string;
  readonly id: number;
  readonly recordId: number | null;
  /** 首次处理时存下的结论；解析失败为 null 时按「无结论」处理 */
  readonly result: unknown;
  /** 首次收到这条报文的时间（看板上「重复投递」提示用） */
  readonly receivedAt: string;
}

export type IdempotencyOutcome = ClaimedResult | ReplayResult;

/** 幂等键的可读形式（审计与排障时肉眼比对用）。 */
export function buildIdempotencyKey(fingerprint: MessageFingerprint): string {
  return `${fingerprint.examNo}|${fingerprint.controlId}|${fingerprint.segmentType}`;
}

/**
 * 认领一条入站报文。
 * 命中即返回既有行（`outcome: 'replay'`），调用方必须**丢弃重复报文**，
 * 不得再走绑定 / 判定 / 回写。
 */
export function claimMessage(db: Db, input: ClaimInput): IdempotencyOutcome {
  const claim = claimIdempotencyKey(db, {
    examNo: input.examNo,
    mshControlId: input.controlId,
    segmentType: input.segmentType,
    recordId: input.recordId ?? null,
  });
  const key = buildIdempotencyKey(input);

  if (!claim.claimed) {
    // 命中唯一键说明对端把同一条报文又发了一遍。不新增行（新增会破坏去重），
    // 改为在原行上累加重投计数，让看板能区分「首收一次」和「同一条重发五次」。
    db.prepare('UPDATE idempotency SET replay_count = replay_count + 1 WHERE id = ?').run(claim.id);
    const stored = db
      .prepare('SELECT result_json, received_at FROM idempotency WHERE id = ?')
      .get(claim.id) as { result_json: string | null; received_at: string } | undefined;
    return {
      outcome: 'replay',
      idempotencyKey: key,
      id: claim.id,
      recordId: claim.recordId,
      result: parseStoredResult(stored?.result_json ?? null),
      receivedAt: stored?.received_at ?? '',
    };
  }

  if (input.result !== undefined) storeResult(db, claim.id, input.result);
  return { outcome: 'claimed', idempotencyKey: key, id: claim.id, recordId: claim.recordId };
}

/** 补关联：ORM 建完记录后把 record_id 写回幂等行（此时才知道归属）。 */
export function attachRecordId(db: Db, idempotencyId: number, recordId: number): void {
  withTx(db, () => {
    db.prepare('UPDATE idempotency SET record_id = ? WHERE id = ? AND record_id IS NULL').run(recordId, idempotencyId);
  });
}

/** 回存处理结论：审计判定引擎的输出，重复投递时不再重算。 */
export function storeResult(db: Db, idempotencyId: number, result: unknown): void {
  withTx(db, () => {
    db.prepare('UPDATE idempotency SET result_json = ? WHERE id = ?').run(JSON.stringify(result ?? null), idempotencyId);
  });
}

export interface IdempotencyRow extends MessageFingerprint {
  readonly id: number;
  readonly recordId: number | null;
  readonly resultJson: string | null;
  readonly receivedAt: string;
  /** 这条报文被重复投递过几次（首次为 0） */
  readonly replayCount: number;
}

export function findIdempotencyRow(db: Db, fingerprint: MessageFingerprint): IdempotencyRow | null {
  const row = db
    .prepare('SELECT id, exam_no, msh_control_id, segment_type, record_id, result_json, received_at, replay_count FROM idempotency WHERE exam_no = ? AND msh_control_id = ? AND segment_type = ?')
    .get(fingerprint.examNo, fingerprint.controlId, fingerprint.segmentType) as
    | {
        id: number;
        exam_no: string;
        msh_control_id: string;
        segment_type: string;
        record_id: number | null;
        result_json: string | null;
        received_at: string;
        replay_count: number;
      }
    | undefined;
  if (row === undefined) return null;
  return {
    id: row.id,
    examNo: row.exam_no,
    controlId: row.msh_control_id,
    segmentType: row.segment_type,
    recordId: row.record_id,
    resultJson: row.result_json,
    receivedAt: row.received_at,
    replayCount: row.replay_count,
  };
}

/**
 * 某条采集记录收到的全部报文（详情抽屉的「入站报文」区）。
 *
 * 按 `id ASC` 排：这是接缝回放的时间线，重投在后、原文在前，排反了看不出
 * 「先到哪条、后来重发了几次」。
 */
export function listIdempotencyRowsByRecordId(db: Db, recordId: number): IdempotencyRow[] {
  const rows = db
    .prepare(
      'SELECT id, exam_no, msh_control_id, segment_type, record_id, result_json, received_at, replay_count FROM idempotency WHERE record_id = ? ORDER BY id ASC',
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
}

/**
 * 可观测性：某个检查号累计被重复投递过多少次（看板「重复报文」计数）。
 *
 * 取的是各幂等行 `replay_count` 之和，不是行数——同一条报文重投**不会**新增行，
 * 按行数统计会把「重发 5 次」误报成 0 次，那正是排障时最需要看出来的信号。
 */
export function countReplays(db: Db, examNo: string): number {
  const row = db.prepare('SELECT COALESCE(SUM(replay_count), 0) AS n FROM idempotency WHERE exam_no = ?').get(examNo) as { n: number };
  return row.n;
}

function parseStoredResult(json: string | null): unknown {
  if (json === null || json === '') return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    // 结论解析失败不该把入站链路带崩；按「无结论」处理，让调用方重算或走拒绝应答。
    return null;
  }
}