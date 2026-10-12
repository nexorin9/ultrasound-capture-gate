/**
 * SQLite schema 与幂等迁移。
 *
 * 迁移按 PRAGMA user_version 单调推进：每个版本只跑一次，重启重跑不重复执行，
 * 也不需要外部迁移工具常驻。四张表对应 spec 的四个权威对象：
 * 采集记录 / 准入结论 / 幂等去重 / 审计。
 *
 * 隐私纪律：patient_id 仅存掩码（patient_id_masked），明文患者标识不落库、不导出。
 */

import type { Database } from 'better-sqlite3';

export const SCHEMA_VERSION = 4;

/** 采集状态机（spec 五态 + 驳回态）。 */
export const CAPTURE_STATES = [
  '已下达',
  '采集中',
  '待补',
  '待审核',
  '已准入',
  '已驳回',
] as const;

export type CaptureState = (typeof CAPTURE_STATES)[number];

/** 允许的状态迁移；非法迁移由 db/index.ts 的断言拦下（只读白名单）。 */
export const STATE_TRANSITIONS: Readonly<Record<CaptureState, readonly CaptureState[]>> = {
  已下达: ['采集中', '已驳回'],
  采集中: ['待补', '待审核', '已驳回'],
  待补: ['采集中', '已驳回'],
  待审核: ['已准入', '待补', '已驳回'],
  已准入: [],
  已驳回: ['采集中'],
};

interface Migration {
  version: number;
  name: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial',
    statements: [
      `CREATE TABLE IF NOT EXISTS capture_record (
         id                INTEGER PRIMARY KEY AUTOINCREMENT,
         accession_no      TEXT NOT NULL,
         patient_id_masked TEXT NOT NULL,
         exam_no           TEXT NOT NULL,
         body_part         TEXT,
         exam_type         TEXT,
         urgency           TEXT,
         order_time        TEXT,
         status            TEXT NOT NULL,
         captured_at       TEXT,
         created_at        TEXT NOT NULL DEFAULT (datetime('now','localtime')),
         updated_at        TEXT NOT NULL DEFAULT (datetime('now','localtime')),
         CHECK (status IN ('已下达','采集中','待补','待审核','已准入','已驳回'))
       )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_capture_record_exam_no ON capture_record(exam_no)`,
      `CREATE INDEX IF NOT EXISTS ix_capture_record_status ON capture_record(status, updated_at)`,
      `CREATE INDEX IF NOT EXISTS ix_capture_record_accession ON capture_record(accession_no)`,

      `CREATE TABLE IF NOT EXISTS gate_decision (
         id                    INTEGER PRIMARY KEY AUTOINCREMENT,
         record_id             INTEGER NOT NULL,
         missing_json          TEXT NOT NULL DEFAULT '[]',
         combination_json      TEXT NOT NULL DEFAULT '[]',
         remediation_json      TEXT NOT NULL DEFAULT '[]',
         severity              TEXT NOT NULL DEFAULT 'info',
         need_human_review     INTEGER NOT NULL DEFAULT 1,
         degraded              INTEGER NOT NULL DEFAULT 0,
         degrade_reason        TEXT,
         decided_at            TEXT NOT NULL DEFAULT (datetime('now','localtime')),
         FOREIGN KEY (record_id) REFERENCES capture_record(id) ON DELETE CASCADE
       )`,
      `CREATE INDEX IF NOT EXISTS ix_gate_decision_record ON gate_decision(record_id, decided_at DESC)`,

      `CREATE TABLE IF NOT EXISTS idempotency (
         id            INTEGER PRIMARY KEY AUTOINCREMENT,
         exam_no       TEXT NOT NULL,
         msh_control_id TEXT NOT NULL,
         segment_type  TEXT NOT NULL,
         record_id     INTEGER,
         result_json   TEXT,
         received_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
         FOREIGN KEY (record_id) REFERENCES capture_record(id) ON DELETE SET NULL
       )`,
      // 幂等唯一键：检查号 + MSH-10 + 段类型（重复投递 / 重放据此判重）
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_idempotency_key
         ON idempotency(exam_no, msh_control_id, segment_type)`,
      `CREATE INDEX IF NOT EXISTS ix_idempotency_record ON idempotency(record_id)`,

      `CREATE TABLE IF NOT EXISTS audit_event (
         id           INTEGER PRIMARY KEY AUTOINCREMENT,
         record_id    INTEGER,
         actor        TEXT NOT NULL,
         action       TEXT NOT NULL,
         from_state   TEXT,
         to_state     TEXT,
         reason       TEXT,
         reason_code  TEXT,
         source       TEXT NOT NULL DEFAULT 'system',
         detail_json  TEXT,
         created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
         FOREIGN KEY (record_id) REFERENCES capture_record(id) ON DELETE CASCADE
       )`,
      `CREATE INDEX IF NOT EXISTS ix_audit_record ON audit_event(record_id, id)`,
      `CREATE INDEX IF NOT EXISTS ix_audit_created ON audit_event(created_at)`,
    ],
  },
  {
    // 重复投递计数：唯一键命中时不会新增行，光看行数看不出「同一条报文被重发了几次」。
    // 看板「重复报文」列与排障时按它判断是网络抖动还是工作站真的重传。
    version: 2,
    name: 'idempotency_replay_count',
    statements: [`ALTER TABLE idempotency ADD COLUMN replay_count INTEGER NOT NULL DEFAULT 0`],
  },
  {
    // 模型调用元数据：把每一次判读调用（成功的、超时的、端点挂的、返回垃圾的）
    // 通过 request_id ↔ record_id 关联起来。组长在确认前要能回答两句话：
    // 「这个结论是哪次调用给的」与「这次调用是不是走了降级」。
    // 因此这张表**只存调用元数据**：模型名、prompt/schema 版本、耗时、token、
    // outcome、attempts、降级标记与脱敏后的失败原因；患者可识别字段一律不进表。
    version: 3,
    name: 'model_call_audit',
    statements: [
      `CREATE TABLE IF NOT EXISTS model_call (
         id             INTEGER PRIMARY KEY AUTOINCREMENT,
         request_id     TEXT NOT NULL,
         record_id      INTEGER,
         template_id    TEXT NOT NULL DEFAULT 'judge_capture',
         model          TEXT,
         latency_ms     INTEGER NOT NULL DEFAULT 0,
         tokens_in      INTEGER NOT NULL DEFAULT 0,
         tokens_out     INTEGER NOT NULL DEFAULT 0,
         outcome        TEXT NOT NULL,
         attempts       INTEGER NOT NULL DEFAULT 0,
         prompt_version TEXT,
         schema_version TEXT,
         degraded       INTEGER NOT NULL DEFAULT 0,
         detail         TEXT,
         created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime')),
         FOREIGN KEY (record_id) REFERENCES capture_record(id) ON DELETE CASCADE,
         CHECK (outcome IN ('ok','not_configured','timeout','unreachable','schema_invalid'))
       )`,
      // 一次调用只落一行：重试已折进 attempts，不按次拆行，否则「重试过」和
      // 「调用过两次」在飞检里分不清。
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_model_call_request ON model_call(request_id)`,
      `CREATE INDEX IF NOT EXISTS ix_model_call_record ON model_call(record_id, id)`,
    ],
  },
  {
    // 出站待回写队列 + 出站幂等台账（Task 39）。
    //
    // 为什么必须落库：进程重启 / 崩溃后，重试队列若只在内存里，PACS 写失败的那几条
    // 就永远丢了——「已准入」已经成立，业务上却再也补不回去。这不是降级，是丢单。
    //
    // 隐私纪律：队列条目里存的是**资源体快照**与检查号，`body_json` 由客户端构造，
    // 其中不含患者姓名/证件/手机号（患者仅以 `Patient/<RIS 引用>` 出现，
    // 且该引用缺失时客户端拒绝出站）。表内仍**没有**患者可识别字段列。
    version: 4,
    name: 'outbound_writeback_queue',
    statements: [
      `CREATE TABLE IF NOT EXISTS outbound_writeback (
         id                INTEGER PRIMARY KEY AUTOINCREMENT,
         idempotency_key   TEXT NOT NULL,
         approval_event_id TEXT NOT NULL,
         record_id         INTEGER,
         exam_no           TEXT NOT NULL,
         resource_type     TEXT NOT NULL,
         body_json         TEXT NOT NULL,
         reason            TEXT NOT NULL,
         last_error_code   TEXT,
         manual_reason     TEXT,
         attempts          INTEGER NOT NULL DEFAULT 1,
         max_attempts      INTEGER NOT NULL DEFAULT 5,
         state             TEXT NOT NULL DEFAULT 'pending',
         next_attempt_at   TEXT NOT NULL,
         enqueued_at       TEXT NOT NULL,
         updated_at        TEXT NOT NULL,
         sent_at           TEXT,
         resource_id       TEXT,
         FOREIGN KEY (record_id) REFERENCES capture_record(id) ON DELETE SET NULL,
         CHECK (resource_type IN ('ImagingStudy','DiagnosticReport')),
         CHECK (state IN ('pending','manual_required','sent'))
       )`,
      // 同一幂等键只留一条未完成条目：已 `sent` 的条目不参与唯一约束，
      // 这样「写成功后被重投」会新开一条可追踪的记录，而待重试的条目不会堆重复行。
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_outbound_writeback_open
         ON outbound_writeback(idempotency_key) WHERE state <> 'sent'`,
      `CREATE INDEX IF NOT EXISTS ix_outbound_writeback_due ON outbound_writeback(state, next_attempt_at)`,
      `CREATE INDEX IF NOT EXISTS ix_outbound_writeback_record ON outbound_writeback(record_id, id)`,

      // 出站幂等台账：以「准入事件 ID + 资源类型」为键，进程重启后仍能回答
      // 「这个准入事件是不是已经写进 PACS 了」。`state='sent'` 的键再触发直接短路，
      // 不产生第二次 PACS 写入——这是「重复触发只写一次」的唯一权威来源，
      // 不依赖内存态，也不依赖重试队列里还有没有条目。
      `CREATE TABLE IF NOT EXISTS outbound_idempotency (
         id                INTEGER PRIMARY KEY AUTOINCREMENT,
         idempotency_key   TEXT NOT NULL,
         approval_event_id TEXT NOT NULL,
         record_id         INTEGER,
         exam_no           TEXT NOT NULL,
         resource_type     TEXT NOT NULL,
         state             TEXT NOT NULL DEFAULT 'claimed',
         attempts          INTEGER NOT NULL DEFAULT 0,
         last_error_code   TEXT,
         imaging_study_id  TEXT,
         report_id         TEXT,
         claimed_at        TEXT NOT NULL,
         updated_at        TEXT NOT NULL,
         FOREIGN KEY (record_id) REFERENCES capture_record(id) ON DELETE SET NULL,
         CHECK (resource_type IN ('ImagingStudy','DiagnosticReport')),
         CHECK (state IN ('claimed','sent'))
       )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_outbound_idempotency_key ON outbound_idempotency(idempotency_key)`,
      // 看板「同一准入事件写了几次」按它聚合
      `CREATE INDEX IF NOT EXISTS ix_outbound_idempotency_event ON outbound_idempotency(approval_event_id, id)`,
    ],
  },
];

export function currentUserVersion(db: Database): number {
  const row = db.pragma('user_version', { simple: true }) as number;
  return typeof row === 'number' ? row : 0;
}

/**
 * 执行尚未应用的迁移。重复调用为无操作（幂等）。
 * @returns 本次实际执行的版本号列表
 */
export function migrate(db: Database): number[] {
  const from = currentUserVersion(db);
  const applied: number[] = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= from) continue;
    const run = db.transaction(() => {
      for (const sql of migration.statements) db.exec(sql);
      db.pragma(`user_version = ${migration.version}`);
    });
    run();
    applied.push(migration.version);
  }
  return applied;
}

/** 目标 schema 版本与当前版本是否一致（供健康检查与启动日志使用）。 */
export function isSchemaCurrent(db: Database): boolean {
  return currentUserVersion(db) === SCHEMA_VERSION;
}

export function isTransitionAllowed(from: CaptureState, to: CaptureState): boolean {
  if (from === to) return false;
  return STATE_TRANSITIONS[from].includes(to);
}
