import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { openDatabase, type Db } from '../src/db/index.js';
import { CAPTURE_STATES, STATE_TRANSITIONS, type CaptureState } from '../src/db/schema.js';
import { createCaptureRecord, type CaptureRecord } from '../src/domain/capture-record.js';
import {
  IllegalTransitionError,
  RecordNotFoundError,
  RejectionReasonRequiredError,
  UnknownStateError,
  approveAdmission,
  assertTransitionAllowed,
  isTransitionAllowed,
  listAuditEvents,
  markCollecting,
  markMissingItems,
  markPendingReview,
  readState,
  rejectCapture,
  resumeCapture,
  transition,
} from '../src/domain/state-machine.js';

const config = loadConfig({}, { strict: false });

let db: Db;
let seq = 0;

beforeEach(() => {
  db = openDatabase(config, { path: ':memory:' });
  seq = 0;
});

afterEach(() => {
  db.close();
});

function seedRecord(): CaptureRecord {
  seq += 1;
  return createCaptureRecord(db, {
    accessionNo: `ACC-${seq}`,
    patientId: `P00012345${String(seq).padStart(2, '0')}`,
    bodyPart: '甲状腺',
    examType: '超声',
  });
}

/** 测试夹具：直接把记录摆到某个状态（绕过状态机只用于构造起点）。 */
function forceState(recordId: number, state: CaptureState): void {
  db.prepare('UPDATE capture_record SET status = ? WHERE id = ?').run(state, recordId);
}

describe('状态机 · 完整正向链路', () => {
  it('已下达 → 采集中 → 待审核 → 已准入，每一步留审计', () => {
    const record = seedRecord();
    expect(readState(db, record.id)).toBe('已下达');

    markCollecting(db, { recordId: record.id, actor: 'system' });
    expect(readState(db, record.id)).toBe('采集中');

    markPendingReview(db, { recordId: record.id, actor: 'system' });
    expect(readState(db, record.id)).toBe('待审核');

    approveAdmission(db, { recordId: record.id, actor: '超声科-王技师' });
    expect(readState(db, record.id)).toBe('已准入');

    const audits = listAuditEvents(db, record.id);
    expect(audits.map((a) => `${a.fromState}→${a.toState}`)).toEqual(['null→已下达', '已下达→采集中', '采集中→待审核', '待审核→已准入']);
    expect(audits.map((a) => a.action)).toEqual(['下达建单', '三键绑定', '判定通过', '审核准入']);
    expect(audits[3]?.actor).toBe('超声科-王技师');
    expect(audits[3]?.source).toBe('operator');
    for (const audit of audits) {
      expect(audit.detailJson ?? '').not.toMatch(/P\d{6,}/);
    }
  });

  it('缺项分支：采集中 → 待补 → 采集中 → 待审核 → 已准入', () => {
    const record = seedRecord();

    markCollecting(db, { recordId: record.id, actor: 'system' });
    markMissingItems(db, { recordId: record.id, actor: 'system', reason: '缺深度与体位注释', detail: { missingTags: ['DEPTH', 'POSITION'] } });
    expect(readState(db, record.id)).toBe('待补');

    resumeCapture(db, { recordId: record.id, actor: '超声科-李技师' });
    expect(readState(db, record.id)).toBe('采集中');

    markPendingReview(db, { recordId: record.id, actor: 'system' });
    approveAdmission(db, { recordId: record.id, actor: '超声科-李技师' });
    expect(readState(db, record.id)).toBe('已准入');

    const audits = listAuditEvents(db, record.id);
    // 首行是建记录时的「下达建单」（from_state 为 null），判定缺项是第三行
    expect(audits[2]?.reasonCode).toBe('GATE_MISSING_ITEMS');
    expect(audits[2]?.reason).toBe('缺深度与体位注释');
    expect(audits[2]?.detailJson).toContain('DEPTH');
  });

  it('驳回分支：待审核 → 已驳回 → 采集中（补录后重采），驳回必须写原因', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system' });
    markPendingReview(db, { recordId: record.id, actor: 'system' });

    expect(() => rejectCapture(db, { recordId: record.id, actor: '超声科-王技师', reason: '   ' })).toThrow(RejectionReasonRequiredError);
    expect(readState(db, record.id)).toBe('待审核');

    rejectCapture(db, { recordId: record.id, actor: '超声科-王技师', reason: '图像层面不完整，需重采', reasonCode: 'IMAGE_INCOMPLETE' });
    expect(readState(db, record.id)).toBe('已驳回');

    resumeCapture(db, { recordId: record.id, actor: '超声科-王技师' });
    expect(readState(db, record.id)).toBe('采集中');

    const audits = listAuditEvents(db, record.id);
    expect(audits.some((a) => a.toState === '已驳回' && a.reasonCode === 'IMAGE_INCOMPLETE')).toBe(true);
    expect(audits.filter((a) => a.toState === '已驳回')).toHaveLength(1);
  });

  it('recordId 不存在 → SM_RECORD_NOT_FOUND', () => {
    expect(() => markCollecting(db, { recordId: 4242, actor: 'system' })).toThrow(RecordNotFoundError);
    try {
      markCollecting(db, { recordId: 4242, actor: 'system' });
    } catch (err) {
      expect((err as RecordNotFoundError).code).toBe('SM_RECORD_NOT_FOUND');
    }
  });

  it('目标状态不在枚举内 → SM_UNKNOWN_STATE', () => {
    const record = seedRecord();
    expect(() => transition(db, { recordId: record.id, to: '已归档' as CaptureState, actor: 'system' })).toThrow(UnknownStateError);
    expect(readState(db, record.id)).toBe('已下达');
  });
});

describe('状态机 · 每条非法迁移被拒且不落审计', () => {
  it('转移表里没有的 from→to 全部抛错，状态与审计条数都不变', () => {
    const illegalPairs: { from: CaptureState; to: CaptureState }[] = [];
    for (const from of CAPTURE_STATES) {
      for (const to of CAPTURE_STATES) {
        if (isTransitionAllowed(from, to)) continue;
        illegalPairs.push({ from, to });
      }
    }
    // 6 个状态共 36 对；转移表登记 11 条合法边（2+3+2+3+0+1），其余 25 条一律拒
    expect(illegalPairs).toHaveLength(25);
    expect(STATE_TRANSITIONS.已准入).toHaveLength(0);

    for (const pair of illegalPairs) {
      const record = seedRecord();
      forceState(record.id, pair.from);
      const before = listAuditEvents(db, record.id).length;

      expect(() => assertTransitionAllowed(pair.from, pair.to)).toThrow(IllegalTransitionError);
      expect(() =>
        transition(db, {
          recordId: record.id,
          to: pair.to,
          actor: 'system',
          ...(pair.to === '已驳回' ? { reason: '试图非法驳回' } : {}),
        }),
      ).toThrow(IllegalTransitionError);

      expect(readState(db, record.id)).toBe(pair.from);
      expect(listAuditEvents(db, record.id)).toHaveLength(before);
    }
  });

  it('已准入是终态：任何再迁移都被拒', () => {
    const record = seedRecord();
    forceState(record.id, '已准入');
    for (const to of CAPTURE_STATES) {
      expect(() =>
        transition(db, { recordId: record.id, to, actor: 'system', ...(to === '已驳回' ? { reason: '试图回退' } : {}) }),
      ).toThrow(IllegalTransitionError);
    }
    expect(readState(db, record.id)).toBe('已准入');
  });

  it('同态自转不算迁移（避免审计刷噪声）', () => {
    expect(isTransitionAllowed('采集中', '采集中')).toBe(false);
    const record = seedRecord();
    forceState(record.id, '采集中');
    const before = listAuditEvents(db, record.id).length;
    expect(() => transition(db, { recordId: record.id, to: '采集中', actor: 'system' })).toThrow(IllegalTransitionError);
    expect(listAuditEvents(db, record.id)).toHaveLength(before);
  });

  it('合法迁移每次只多一行审计，from 一律以库里的真实状态为准', () => {
    const record = seedRecord();
    // 夹具把记录摆到「待补」，但调用方以为它还在「已下达」并请求去「采集中」——
    // 结果按真实状态判定为 采集中→采集中 而被拒，不按调用方自称的状态放行。
    forceState(record.id, '待补');
    expect(() => transition(db, { recordId: record.id, to: '采集中', actor: 'system', action: '以为还在已下达' })).not.toThrow();

    markPendingReview(db, { recordId: record.id, actor: 'system' });
    expect(listAuditEvents(db, record.id).map((a) => `${a.fromState}→${a.toState}`)).toEqual(['null→已下达', '待补→采集中', '采集中→待审核']);
  });
});

describe('状态机 · 重启后状态一致', () => {
  it('进程重启（重新打开同一文件库）后状态与审计链完全一致', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ucg-sm-'));
    const file = join(dir, 'state.db');
    let recordId = 0;
    let auditBefore: number = 0;

    const first = openDatabase(config, { path: file });
    try {
      seq = 0;
      const record = createCaptureRecord(first, { accessionNo: 'ACC-RESTART-1', patientId: 'P0001234501' });
      recordId = record.id;
      markCollecting(first, { recordId, actor: 'system' });
      markMissingItems(first, { recordId, actor: 'system', reason: '缺频率' });
      resumeCapture(first, { recordId, actor: '超声科-李技师' });
      markPendingReview(first, { recordId, actor: 'system' });
      approveAdmission(first, { recordId, actor: '超声科-王技师' });
      auditBefore = listAuditEvents(first, recordId).length;
      expect(auditBefore).toBe(6);
    } finally {
      first.close();
    }

    const second = openDatabase(config, { path: file });
    try {
      expect(readState(second, recordId)).toBe('已准入');
      expect(listAuditEvents(second, recordId)).toHaveLength(auditBefore);
      expect(listAuditEvents(second, recordId).map((a) => a.toState)).toEqual(['已下达', '采集中', '待补', '采集中', '待审核', '已准入']);
      // 终态在重启后依旧不可迁移
      expect(() => markPendingReview(second, { recordId, actor: 'system' })).toThrow(IllegalTransitionError);
    } finally {
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});