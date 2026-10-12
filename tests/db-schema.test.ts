import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import {
  SCHEMA_VERSION,
  StateTransitionError,
  claimIdempotencyKey,
  currentUserVersion,
  migrate,
  openDatabase,
  transitionCaptureState,
  withTx,
  type Db,
} from '../src/db/index.js';

const config = loadConfig({}, { strict: false });

function tableNames(db: Db): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
    .map((r) => r.name)
    .filter((n) => !n.startsWith('sqlite_'));
}

function indexNames(db: Db): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[])
    .map((r) => r.name);
}

let db: Db;

beforeEach(() => {
  db = openDatabase(config, { path: ':memory:' });
});

afterEach(() => {
  db.close();
});

describe('openDatabase 连接工厂', () => {
  it('自动建目录并落文件（WAL + 外键开启）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ucg-db-'));
    try {
      const file = join(dir, 'nested', 'gate.db');
      const fileDb = openDatabase(config, { path: file });
      expect(fileDb.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(fileDb.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(fileDb.prepare('SELECT COUNT(*) AS c FROM capture_record').get()).toEqual({ c: 0 });
      fileDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('schema 建表与索引', () => {
  it('四张表齐备', () => {
    const names = tableNames(db);
    expect(names).toEqual(
      expect.arrayContaining(['capture_record', 'gate_decision', 'idempotency', 'audit_event']),
    );
  });

  it('幂等唯一索引 ux_idempotency_key 与审计/队列索引存在', () => {
    const names = indexNames(db);
    expect(names).toEqual(
      expect.arrayContaining([
        'ux_idempotency_key',
        'ix_audit_record',
        'ix_capture_record_status',
      ]),
    );
  });

  it('采集记录含掩码患者标识列（无明文患者标识列）', () => {
    const cols = (db.pragma('table_info(capture_record)') as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('patient_id_masked');
    expect(cols).not.toContain('patient_id');
    expect(cols).toContain('exam_no');
    expect(cols).toContain('accession_no');
  });

  it('状态列有 CHECK 白名单，非法状态写不进去', () => {
    expect(() =>
      db
        .prepare(
          `INSERT INTO capture_record (accession_no, patient_id_masked, exam_no, status)
           VALUES ('A1', '张*', 'EX-1', '已放行')`,
        )
        .run(),
    ).toThrow();
  });
});

describe('幂等迁移', () => {
  it('首次打开把 user_version 推进到 SCHEMA_VERSION', () => {
    expect(currentUserVersion(db)).toBe(SCHEMA_VERSION);
  });

  it('重复执行 migrate 为无操作（幂等）', () => {
    expect(migrate(db)).toEqual([]);
    expect(currentUserVersion(db)).toBe(SCHEMA_VERSION);
    db.close();

    // 重开同一个库（走文件路径模拟重启），schema 不应被重复创建
    const dir = mkdtempSync(join(tmpdir(), 'ucg-mig-'));
    try {
      const file = join(dir, 'gate.db');
      const first = openDatabase(config, { path: file });
      expect(first.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
      first.close();
      const second = openDatabase(config, { path: file });
      expect(second.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
      expect(tableNames(second)).toEqual(expect.arrayContaining(['capture_record', 'audit_event']));
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skipMigrate 打开时保持 user_version=0 供手工控制', () => {
    const raw = openDatabase(config, { path: ':memory:', skipMigrate: true });
    expect(currentUserVersion(raw)).toBe(0);
    expect(tableNames(raw)).not.toContain('capture_record');
    raw.close();
  });
});

describe('withTx 事务封装', () => {
  it('回调抛错时整体回滚，不留半截数据', () => {
    expect(() =>
      withTx(db, () => {
        db.prepare(
          `INSERT INTO capture_record (accession_no, patient_id_masked, exam_no, status)
           VALUES ('A1', '张*', 'EX-RB', '已下达')`,
        ).run();
        throw new Error('boom');
      }),
    ).toThrowError('boom');
    const row = db
      .prepare('SELECT COUNT(*) AS c FROM capture_record WHERE exam_no = ?')
      .get('EX-RB') as { c: number };
    expect(row.c).toBe(0);
  });
});

describe('幂等键去重', () => {
  it('同 检查号+MSH-10+段类型 第二次认领返回 claimed=false', () => {
    const first = claimIdempotencyKey(db, {
      examNo: 'EX-9',
      mshControlId: 'MSG0001',
      segmentType: 'ORU',
    });
    expect(first.claimed).toBe(true);

    const second = claimIdempotencyKey(db, {
      examNo: 'EX-9',
      mshControlId: 'MSG0001',
      segmentType: 'ORU',
    });
    expect(second.claimed).toBe(false);
    expect(second.id).toBe(first.id);

    const count = db.prepare('SELECT COUNT(*) AS c FROM idempotency').get() as { c: number };
    expect(count.c).toBe(1);
  });

  it('MSH-10 不同则各自认领（重发报文不会被误判为重复）', () => {
    const a = claimIdempotencyKey(db, { examNo: 'EX-9', mshControlId: 'MSG0001', segmentType: 'ORU' });
    const b = claimIdempotencyKey(db, { examNo: 'EX-9', mshControlId: 'MSG0002', segmentType: 'ORU' });
    expect(a.claimed).toBe(true);
    expect(b.claimed).toBe(true);
  });

  it('唯一索引直写也拒绝重复键', () => {
    claimIdempotencyKey(db, { examNo: 'EX-8', mshControlId: 'M1', segmentType: 'ORU' });
    expect(() =>
      db
        .prepare('INSERT INTO idempotency (exam_no, msh_control_id, segment_type) VALUES (?, ?, ?)')
        .run('EX-8', 'M1', 'ORU'),
    ).toThrow(/UNIQUE/);
  });
});

describe('状态迁移与审计', () => {
  const insert = (examNo: string): number => {
    const info = db
      .prepare(
        `INSERT INTO capture_record (accession_no, patient_id_masked, exam_no, status)
         VALUES ('ACC-1', '李**', ?, '已下达')`,
      )
      .run(examNo);
    return Number(info.lastInsertRowid);
  };

  it('合法迁移写记录与审计各一行', () => {
    const id = insert('EX-1');
    transitionCaptureState(db, {
      recordId: id,
      from: '已下达',
      to: '采集中',
      actor: 'mllp-listener',
      action: 'receive_oru',
      source: 'hl7',
      detail: { segments: 3 },
    });
    const rec = db.prepare('SELECT status FROM capture_record WHERE id = ?').get(id) as {
      status: string;
    };
    expect(rec.status).toBe('采集中');

    const audit = db.prepare('SELECT * FROM audit_event WHERE record_id = ?').get(id) as {
      actor: string;
      from_state: string;
      to_state: string;
      source: string;
      detail_json: string;
    };
    expect(audit.actor).toBe('mllp-listener');
    expect(audit.from_state).toBe('已下达');
    expect(audit.to_state).toBe('采集中');
    expect(JSON.parse(audit.detail_json)).toEqual({ segments: 3 });
  });

  it('非法迁移抛 DB_ILLEGAL_TRANSITION 且不落任何数据', () => {
    const id = insert('EX-2');
    expect(() =>
      transitionCaptureState(db, {
        recordId: id,
        from: '已下达',
        to: '已准入',
        actor: 'test',
        action: 'skip',
      }),
    ).toThrowError(StateTransitionError);

    const rec = db.prepare('SELECT status FROM capture_record WHERE id = ?').get(id) as {
      status: string;
    };
    expect(rec.status).toBe('已下达');
    const audit = db
      .prepare('SELECT COUNT(*) AS c FROM audit_event WHERE record_id = ?')
      .get(id) as { c: number };
    expect(audit.c).toBe(0);
  });

  it('状态不变不算合法迁移（防重复写入）', () => {
    const id = insert('EX-3');
    expect(() =>
      transitionCaptureState(db, {
        recordId: id,
        from: '已下达',
        to: '已下达',
        actor: 'test',
        action: 'noop',
      }),
    ).toThrowError(StateTransitionError);
  });
});
