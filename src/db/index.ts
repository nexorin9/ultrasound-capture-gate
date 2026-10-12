/**
 * 连接工厂与事务封装。
 *
 * 连接：按 DB_PATH 建目录 → better-sqlite3 打开 → PRAGMA（journal_mode=WAL、
 * foreign_keys=ON、busy_timeout）→ 执行幂等迁移。路径来自环境变量装载的配置，
 * 代码内不写死任何生产库地址。
 *
 * 事务：withTx 统一封装，异常时回滚，杜绝「失败静默改数据」。
 */

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import Database from 'better-sqlite3';
import type { Database as SqliteDatabase } from 'better-sqlite3';

import type { GateConfig } from '../config.js';
import {
  SCHEMA_VERSION,
  currentUserVersion,
  isTransitionAllowed,
  migrate,
  type CaptureState,
} from './schema.js';

export type { CaptureState };
export {
  CAPTURE_STATES,
  SCHEMA_VERSION,
  currentUserVersion,
  isSchemaCurrent,
  isTransitionAllowed,
  migrate,
  STATE_TRANSITIONS,
} from './schema.js';

export type Db = SqliteDatabase;

export interface OpenDatabaseOptions {
  /** 覆盖配置里的 DB_PATH（测试用临时文件） */
  path?: string;
  /** 只打开不跑迁移（迁移单测里手工控制） */
  skipMigrate?: boolean;
}

export function resolveDatabasePath(config: GateConfig, override?: string): string {
  return resolve(process.cwd(), override ?? config.db.path);
}

/**
 * 打开（必要时创建）SQLite 连接并执行幂等迁移。
 * `:memory:` 走内存库，不建目录。
 */
export function openDatabase(config: GateConfig, options: OpenDatabaseOptions = {}): Db {
  const target = options.path ?? config.db.path;
  if (target !== ':memory:') {
    mkdirSync(dirname(resolve(process.cwd(), target)), { recursive: true });
  }

  const db = new Database(target);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  if (!options.skipMigrate) migrate(db);
  return db;
}

/** 事务封装：回调抛错即回滚并向上抛出。 */
export function withTx<T>(db: Db, fn: () => T): T {
  const runner = db.transaction(fn);
  return runner();
}

/** 当前 schema 版本是否已追平（升级后未重启时可观测）。 */
export function schemaReady(db: Db): boolean {
  return currentUserVersion(db) === SCHEMA_VERSION;
}

export class StateTransitionError extends Error {
  readonly code = 'DB_ILLEGAL_TRANSITION';

  constructor(
    readonly from: CaptureState,
    readonly to: CaptureState,
  ) {
    super(`[DB_ILLEGAL_TRANSITION] 非法状态迁移 ${from} → ${to}`);
    this.name = 'StateTransitionError';
  }
}

/** 审计事件写入（供状态机与领域层复用，保证审计 SQL 只有一处）。 */
export function insertAuditEvent(
  db: Db,
  args: {
    recordId: number | null;
    actor: string;
    action: string;
    fromState: string | null;
    toState: string | null;
    reason?: string | null;
    reasonCode?: string | null;
    source?: string;
    detail?: unknown;
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO audit_event (record_id, actor, action, from_state, to_state, reason, reason_code, source, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      args.recordId,
      args.actor,
      args.action,
      args.fromState,
      args.toState,
      args.reason ?? null,
      args.reasonCode ?? null,
      args.source ?? 'system',
      args.detail === undefined ? null : JSON.stringify(args.detail),
    );
  return Number(info.lastInsertRowid);
}

/**
 * 状态推进的唯一入口：校验白名单 + 同一事务内写记录与审计。
 * 非法迁移直接抛错，不落任何一行。
 */
export function transitionCaptureState(
  db: Db,
  args: {
    recordId: number;
    from: CaptureState;
    to: CaptureState;
    actor: string;
    action: string;
    reason?: string;
    reasonCode?: string;
    source?: string;
    detail?: unknown;
  },
): void {
  if (!isTransitionAllowed(args.from, args.to)) {
    throw new StateTransitionError(args.from, args.to);
  }
  withTx(db, () => {
    db.prepare('UPDATE capture_record SET status = ?, updated_at = datetime(\'now\',\'localtime\') WHERE id = ? AND status = ?')
      .run(args.to, args.recordId, args.from);
    insertAuditEvent(db, {
      recordId: args.recordId,
      actor: args.actor,
      action: args.action,
      fromState: args.from,
      toState: args.to,
      reason: args.reason,
      reasonCode: args.reasonCode,
      source: args.source,
      detail: args.detail,
    });
  });
}

/**
 * 幂等判重：唯一键命中即返回已有行（重复投递不重复写记录），
 * 未命中才插入并返回新行。
 */
export function claimIdempotencyKey(
  db: Db,
  args: { examNo: string; mshControlId: string; segmentType: string; recordId?: number | null },
): { claimed: boolean; id: number; recordId: number | null } {
  return withTx(db, () => {
    const existing = db
      .prepare(
        'SELECT id, record_id FROM idempotency WHERE exam_no = ? AND msh_control_id = ? AND segment_type = ?',
      )
      .get(args.examNo, args.mshControlId, args.segmentType) as
      | { id: number; record_id: number | null }
      | undefined;

    if (existing) {
      return { claimed: false, id: existing.id, recordId: existing.record_id };
    }

    const info = db
      .prepare(
        'INSERT INTO idempotency (exam_no, msh_control_id, segment_type, record_id) VALUES (?, ?, ?, ?)',
      )
      .run(args.examNo, args.mshControlId, args.segmentType, args.recordId ?? null);
    return { claimed: true, id: Number(info.lastInsertRowid), recordId: args.recordId ?? null };
  });
}
