import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { openDatabase, type Db } from '../src/db/index.js';
import { SCHEMA_VERSION, currentUserVersion } from '../src/db/schema.js';
import { bindThreeKeys, validateBindKeys } from '../src/domain/binding.js';
import {
  countCaptureRecords,
  createCaptureRecord,
  findRecordByExamNo,
  getCaptureRecord,
  isProvisionalExamNo,
  maskPatientId,
  PROVISIONAL_EXAM_PREFIX,
} from '../src/domain/capture-record.js';
import { claimMessage, countReplays, findIdempotencyRow } from '../src/domain/idempotency.js';

const config = loadConfig({}, { strict: false });

const ACCESSION = 'ACC-2024-0001';
const PATIENT = 'P0001234567';
const EXAM = 'US-EX-9001';

let db: Db;

beforeEach(() => {
  db = openDatabase(config, { path: ':memory:' });
});

afterEach(() => {
  db.close();
});

/** RIS 下达一条医嘱：RIS 未预分配检查号 → 落占位检查号。 */
function seedOrder(accessionNo = ACCESSION, patientId = PATIENT, examNo?: string) {
  return createCaptureRecord(db, {
    accessionNo,
    patientId,
    examNo,
    bodyPart: '肝脏',
    examType: '腹部超声',
    urgency: 'ROUTINE',
  });
}

describe('三键绑定 · 齐全可绑定', () => {
  it('申请号/患者标识/检查号齐全时绑定成功，检查号由占位值换成真实值', () => {
    const seeded = seedOrder();
    expect(isProvisionalExamNo(seeded.examNo)).toBe(true);
    expect(seeded.examNo.startsWith(PROVISIONAL_EXAM_PREFIX)).toBe(true);

    const outcome = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM, capturedAt: '2024-05-06 09:12:00' });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.newlyBound).toBe(true);
    expect(outcome.examNo).toBe(EXAM);
    expect(outcome.recordId).toBe(seeded.id);

    const stored = getCaptureRecord(db, seeded.id);
    expect(stored?.examNo).toBe(EXAM);
    expect(stored?.capturedAt).toBe('2024-05-06 09:12:00');
    expect(findRecordByExamNo(db, EXAM)?.id).toBe(seeded.id);
  });

  it('RIS 侧已预分配检查号时直接绑定，无需替换占位值', () => {
    const seeded = seedOrder(ACCESSION, PATIENT, EXAM);
    expect(seeded.examNo).toBe(EXAM);

    const outcome = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // 早已绑在同一条记录上：不再产生写入
    expect(outcome.newlyBound).toBe(false);
    expect(countCaptureRecords(db)).toBe(1);
  });

  it('患者标识只以掩码落库，拒绝消息与审计里不出现明文', () => {
    const seeded = seedOrder();
    expect(seeded.patientIdMasked).toBe(maskPatientId(PATIENT));

    const mismatch = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: 'P0007654321', examNo: EXAM });
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) return;
    expect(JSON.stringify(mismatch)).not.toContain('P0007654321');
    expect(JSON.stringify(mismatch)).not.toContain(PATIENT);
  });
});

describe('三键绑定 · 缺键拒收', () => {
  const cases = [
    { name: '缺申请号', input: { accessionNo: '', patientId: PATIENT, examNo: EXAM }, key: '申请号', field: 'OBR-3' },
    { name: '缺患者标识', input: { accessionNo: ACCESSION, patientId: null, examNo: EXAM }, key: '患者标识', field: 'PID-3' },
    { name: '缺检查号', input: { accessionNo: ACCESSION, patientId: PATIENT, examNo: '   ' }, key: '检查号', field: 'OBR-3(ORU)' },
  ] as const;

  for (const c of cases) {
    it(`${c.name} → BIND_KEY_MISSING`, () => {
      seedOrder();
      const outcome = bindThreeKeys(db, c.input);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.reasonCode).toBe('BIND_KEY_MISSING');
      expect(outcome.missingKeys).toEqual([c.key]);
      expect(outcome.detail.field).toBe(c.field);
      expect(outcome.message).toContain(c.key);
    });
  }

  it('三键全缺时一次报全，字段定位留空由看板分组展示', () => {
    const outcome = bindThreeKeys(db, { accessionNo: null, patientId: null, examNo: null });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasonCode).toBe('BIND_KEY_MISSING');
    expect(outcome.missingKeys).toEqual(['申请号', '患者标识', '检查号']);
    expect(outcome.detail.field).toBeNull();
  });

  it('缺键时不做任何写入（记录状态与检查号都不变）', () => {
    const seeded = seedOrder();
    bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: '' });
    const stored = getCaptureRecord(db, seeded.id);
    expect(stored?.examNo).toBe(seeded.examNo);
  });

  it('validateBindKeys 在落库前就能拦下缺键与占位检查号', () => {
    expect(validateBindKeys({ accessionNo: ACCESSION, patientId: PATIENT, examNo: '待分配:ACC-2024-0001#1' })).toMatchObject({
      ok: false,
      reasonCode: 'BIND_TYPE_MISMATCH',
    });
    expect(validateBindKeys({ accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM })).toEqual({ ok: true });
  });
});

describe('三键绑定 · 冲突拒收', () => {
  it('患者标识与申请号对不上 → BIND_KEY_CONFLICT，定位 PID-3', () => {
    const seeded = seedOrder();
    const outcome = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: 'P0007654321', examNo: EXAM });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasonCode).toBe('BIND_KEY_CONFLICT');
    expect(outcome.detail.field).toBe('PID-3');
    expect(outcome.detail.conflictingKey).toBe(ACCESSION);
    expect(getCaptureRecord(db, seeded.id)?.examNo).toBe(seeded.examNo);
  });

  it('检查号已被另一条申请占用 → BIND_KEY_CONFLICT，定位 OBR-3(ORU)', () => {
    const other = seedOrder('ACC-2024-0002', 'P0009999999', EXAM);
    const seeded = seedOrder(ACCESSION, PATIENT);

    const outcome = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasonCode).toBe('BIND_KEY_CONFLICT');
    expect(outcome.detail.field).toBe('OBR-3(ORU)');
    expect(outcome.detail.conflictingKey).toBe(EXAM);
    expect(outcome.message).toContain(String(other.id));
    expect(getCaptureRecord(db, seeded.id)?.examNo).toBe(seeded.examNo);
  });

  it('显式指定记录 id 但申请号对不上 → BIND_KEY_CONFLICT，不静默改到别的记录', () => {
    const a = seedOrder(ACCESSION, PATIENT);
    seedOrder('ACC-2024-0003', 'P0008888888');

    const outcome = bindThreeKeys(db, { recordId: a.id, accessionNo: 'ACC-2024-0003', patientId: PATIENT, examNo: EXAM });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasonCode).toBe('BIND_KEY_CONFLICT');
    expect(outcome.detail.conflictingKey).toBe('ACC-2024-0003');
  });

  it('指定记录 id 但记录不存在 → BIND_ORDER_UNKNOWN', () => {
    const outcome = bindThreeKeys(db, { recordId: 9999, accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasonCode).toBe('BIND_ORDER_UNKNOWN');
  });
});

describe('三键绑定 · 一对多歧义与形态异常拒收', () => {
  it('同一申请号下有两条记录（RIS 重发医嘱）→ BIND_AMBIGUOUS 并列出候选', () => {
    const first = seedOrder(ACCESSION, PATIENT);
    const second = seedOrder(ACCESSION, PATIENT);

    const outcome = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasonCode).toBe('BIND_AMBIGUOUS');
    expect(outcome.detail.candidateRecordIds).toEqual([first.id, second.id]);
    expect(outcome.detail.field).toBe('OBR-3');
    expect(findRecordByExamNo(db, EXAM)).toBeNull();
  });

  it('申请号从未下达过 → BIND_ORDER_UNKNOWN（消息顺序颠倒 / 对端配错）', () => {
    const outcome = bindThreeKeys(db, { accessionNo: 'ACC-NOT-EXIST', patientId: PATIENT, examNo: EXAM });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasonCode).toBe('BIND_ORDER_UNKNOWN');
    expect(outcome.message).toContain('ACC-NOT-EXIST');
  });

  it('拿占位检查号当真实检查号来绑定 → BIND_TYPE_MISMATCH', () => {
    seedOrder();
    const outcome = bindThreeKeys(db, {
      accessionNo: ACCESSION,
      patientId: PATIENT,
      examNo: `${PROVISIONAL_EXAM_PREFIX}${ACCESSION}#1`,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reasonCode).toBe('BIND_TYPE_MISMATCH');
    expect(outcome.detail.field).toBe('OBR-3(ORU)');
  });
});

describe('幂等：重复回传不新增记录', () => {
  it('同一检查号 + MSH-10 + 段类型重复投递，只认领一次', () => {
    const fingerprint = { examNo: EXAM, controlId: 'MSG0001', segmentType: 'ORU^R01' };

    const first = claimMessage(db, { ...fingerprint, result: { verdict: 'accepted' } });
    expect(first.outcome).toBe('claimed');

    const second = claimMessage(db, fingerprint);
    expect(second.outcome).toBe('replay');
    if (second.outcome !== 'replay') return;
    // 重放带回首次的结论，让对端拿到同一份应答
    expect(second.result).toEqual({ verdict: 'accepted' });
    expect(second.idempotencyKey).toBe(`${EXAM}|MSG0001|ORU^R01`);
    expect(countReplays(db, EXAM)).toBe(1);

    const rows = db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE exam_no = ?').get(EXAM) as { n: number };
    expect(rows.n).toBe(1);

    // 再重发一次：仍然不新增行，只把原行的重投计数累加（排障要能看出「重发了几次」）
    const third = claimMessage(db, fingerprint);
    expect(third.outcome).toBe('replay');
    expect(countReplays(db, EXAM)).toBe(2);
    expect((db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE exam_no = ?').get(EXAM) as { n: number }).n).toBe(1);
    expect(findIdempotencyRow(db, fingerprint)?.replayCount).toBe(2);
  });

  it('未收到过的检查号重复计数为 0（不是 -1 这类哨兵值）', () => {
    expect(countReplays(db, 'US-EX-NEVER-SEEN')).toBe(0);
  });

  it('v1 旧库升级到 v2 后重投计数可用，旧行从 0 起算而不是报错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ucg-mig-'));
    const file = join(dir, 'migrate.db');
    try {
      // 先造一个「没有 replay_count 列」的 v1 库，并塞一条历史幂等行
      const legacy = openDatabase(config, { path: file });
      legacy.prepare('DROP TABLE idempotency').run();
      legacy.exec(`CREATE TABLE idempotency (
         id             INTEGER PRIMARY KEY AUTOINCREMENT,
         exam_no        TEXT NOT NULL,
         msh_control_id TEXT NOT NULL,
         segment_type   TEXT NOT NULL,
         record_id      INTEGER,
         result_json    TEXT,
         received_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
         FOREIGN KEY (record_id) REFERENCES capture_record(id) ON DELETE SET NULL)`);
      legacy.prepare(`INSERT INTO idempotency (exam_no, msh_control_id, segment_type) VALUES (?, ?, ?)`).run(EXAM, 'MSG-OLD', 'ORU^R01');
      legacy.pragma('user_version = 1');
      legacy.close();

      // 重新打开即自动补迁移；历史行的计数应为 0，重发一次变 1
      const upgraded = openDatabase(config, { path: file });
      try {
        expect(currentUserVersion(upgraded)).toBe(SCHEMA_VERSION);
        expect(countReplays(upgraded, EXAM)).toBe(0);

        const replay = claimMessage(upgraded, { examNo: EXAM, controlId: 'MSG-OLD', segmentType: 'ORU^R01' });
        expect(replay.outcome).toBe('replay');
        expect(countReplays(upgraded, EXAM)).toBe(1);
        expect((upgraded.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE exam_no = ?').get(EXAM) as { n: number }).n).toBe(1);
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('不同 MSH-10 或不同段类型各算新消息', () => {
    claimMessage(db, { examNo: EXAM, controlId: 'MSG0001', segmentType: 'ORU^R01' });
    claimMessage(db, { examNo: EXAM, controlId: 'MSG0002', segmentType: 'ORU^R01' });
    claimMessage(db, { examNo: EXAM, controlId: 'MSG0001', segmentType: 'OMG^O01' });

    expect(findIdempotencyRow(db, { examNo: EXAM, controlId: 'MSG0002', segmentType: 'ORU^R01' })).not.toBeNull();
    expect(findIdempotencyRow(db, { examNo: EXAM, controlId: 'MSG0001', segmentType: 'ORM^O01' })).toBeNull();
  });

  it('ORM 建记录后回填 record_id，重放时带回同一条记录', () => {
    const seeded = seedOrder();
    const claim = claimMessage(db, { examNo: seeded.examNo, controlId: 'MSG0100', segmentType: 'ORM^O01', recordId: seeded.id });
    expect(claim.recordId).toBe(seeded.id);

    const replay = claimMessage(db, { examNo: seeded.examNo, controlId: 'MSG0100', segmentType: 'ORM^O01' });
    expect(replay.outcome).toBe('replay');
    if (replay.outcome !== 'replay') return;
    expect(replay.recordId).toBe(seeded.id);
    expect(countCaptureRecords(db)).toBe(1);
  });

  it('重复绑定不产生第二次写入（绑定层自身幂等）', () => {
    seedOrder();
    const first = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM });
    const second = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM });

    expect(first.ok && first.newlyBound).toBe(true);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.newlyBound).toBe(false);
    expect(countCaptureRecords(db)).toBe(1);
  });
});