/**
 * 审计链回放（task 20）。
 *
 * 关注四件事：
 * 1. 正向链路的事件序列（动作 / 来源 / 原因码）可原样回放；
 * 2. 只留痕、不推进状态的事件（重复投递、拒收）留在时间线上但不改状态；
 * 3. 审计重建的当前态 == 记录表当前态（含一次驳回后再确认的链路）；
 * 4. 审计被删或被改写时，回放必须**报错**而不是给出一个看起来正常的态。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { insertAuditEvent, openDatabase, type Db } from '../src/db/index.js';
import { createCaptureRecord, type CaptureRecord } from '../src/domain/capture-record.js';
import {
  approveAdmission,
  markCollecting,
  markMissingItems,
  markPendingReview,
  rejectCapture,
  resumeCapture,
} from '../src/domain/state-machine.js';
import {
  AuditChainBrokenError,
  AuditReplayMismatchError,
  UnknownAuditStateError,
  classifyAuditEvent,
  renderTimeline,
  replayTimeline,
  verifyReplay,
} from '../src/audit/replay.js';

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

/** 摘要成一行，便于断言事件序列（顺序 + 动作 + 原因码）。 */
function summary(timeline: { events: readonly { kind: string; action: string; fromState: string | null; toState: string | null; reasonCode: string | null }[] }): string[] {
  return timeline.events.map(
    (e) => `${e.kind}|${e.action}|${e.fromState ?? '-'}→${e.toState ?? '-'}|${e.reasonCode ?? '-'}`,
  );
}

describe('审计回放 · 正向链路', () => {
  it('入站 → 绑定 → 判定 → 确认的事件序列与原因码可原样回放', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system', detail: { keys: ['申请号', '患者标识', '检查号'] } });
    markPendingReview(db, { recordId: record.id, actor: 'gate-engine' });
    approveAdmission(db, { recordId: record.id, actor: '组长·超声' });

    const timeline = replayTimeline(db, record.id);
    expect(summary(timeline)).toEqual([
      'created|下达建单|-→已下达|-',
      'transition|三键绑定|已下达→采集中|-',
      'transition|判定通过|采集中→待审核|-',
      'transition|审核准入|待审核→已准入|-',
    ]);
    expect(timeline.replayedState).toBe('已准入');
    expect(timeline.annotations).toHaveLength(0);

    // 每一步都要能说清「谁、什么时候、从哪来」
    const approve = timeline.events[timeline.events.length - 1]!;
    expect(approve.actor).toBe('组长·超声');
    expect(approve.source).toBe('operator');
    expect(approve.sourceLabel).toBe('人工操作');
    expect(approve.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(approve.elapsedSeconds).toBeGreaterThanOrEqual(0);

    // 建记录时写入的 detail 不带患者标识明文
    const created = timeline.events[0]!;
    expect(created.detail).toMatchObject({ provisional: true });
    expect(JSON.stringify(created.detail)).not.toContain('P00012345');
  });

  it('入站 → 绑定 → 判定缺项 → 整改重提 → 判定通过 → 确认：缺项事件带 GATE_MISSING_ITEMS', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system' });
    markMissingItems(db, { recordId: record.id, actor: 'gate-engine', reason: '缺甲状腺横切面' });
    resumeCapture(db, { recordId: record.id, actor: '操作技师·王' });
    markPendingReview(db, { recordId: record.id, actor: 'gate-engine' });
    approveAdmission(db, { recordId: record.id, actor: '组长·超声' });

    const timeline = replayTimeline(db, record.id);
    expect(summary(timeline)).toEqual([
      'created|下达建单|-→已下达|-',
      'transition|三键绑定|已下达→采集中|-',
      'transition|判定缺项|采集中→待补|GATE_MISSING_ITEMS',
      'transition|补录后重采|待补→采集中|-',
      'transition|判定通过|采集中→待审核|-',
      'transition|审核准入|待审核→已准入|-',
    ]);
    const missing = timeline.events[2]!;
    expect(missing.reason).toBe('缺甲状腺横切面');
    expect(timeline.replayedState).toBe('已准入');
    expect(readCurrent(db, record.id)).toBe('已准入');
  });

  it('回放重建的当前态 == 记录表当前态（一次驳回后再确认）', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system' });
    markPendingReview(db, { recordId: record.id, actor: 'gate-engine' });
    rejectCapture(db, { recordId: record.id, actor: '组长·超声', reason: '图像未标注体位' });
    resumeCapture(db, { recordId: record.id, actor: '操作技师·王' });
    markPendingReview(db, { recordId: record.id, actor: 'gate-engine' });
    approveAdmission(db, { recordId: record.id, actor: '组长·超声' });

    const verification = verifyReplay(db, record.id);
    expect(verification.consistent).toBe(true);
    expect(verification.replayedState).toBe('已准入');
    expect(verification.persistedState).toBe('已准入');

    const timeline = verification.timeline;
    expect(summary(timeline)).toEqual([
      'created|下达建单|-→已下达|-',
      'transition|三键绑定|已下达→采集中|-',
      'transition|判定通过|采集中→待审核|-',
      'transition|审核驳回|待审核→已驳回|OPERATOR_REJECTED',
      'transition|驳回后重新采集|已驳回→采集中|-',
      'transition|判定通过|采集中→待审核|-',
      'transition|审核准入|待审核→已准入|-',
    ]);
    const rejected = timeline.events[3]!;
    expect(rejected.reason).toBe('图像未标注体位');
    expect(rejected.source).toBe('operator');
    expect(rejected.actor).toBe('组长·超声');
  });
});

describe('审计回放 · 只留痕事件', () => {
  it('重复投递 / 拒收类留痕行留在时间线上，但不推进状态', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system' });

    insertAuditEvent(db, {
      recordId: record.id,
      actor: 'system',
      action: '回传报文重复投递',
      fromState: null,
      toState: null,
      reasonCode: 'INBOUND_REPLAY',
      source: 'integration',
      detail: { idempotencyKey: 'EX-1|MSH-1|ORU' },
    });
    insertAuditEvent(db, {
      recordId: record.id,
      actor: 'system',
      action: '判定入口异常',
      fromState: '采集中',
      toState: '采集中',
      reasonCode: 'JUDGMENT_HOOK_FAILED',
      source: 'system',
    });

    const timeline = replayTimeline(db, record.id);
    expect(timeline.events).toHaveLength(4);
    expect(timeline.annotations).toHaveLength(2);
    expect(timeline.annotations.map((e) => e.reasonCode)).toEqual(['INBOUND_REPLAY', 'JUDGMENT_HOOK_FAILED']);
    // 两条留痕都没有推进状态
    expect(timeline.replayedState).toBe('采集中');
    expect(readCurrent(db, record.id)).toBe('采集中');
    expect(verifyReplay(db, record.id).consistent).toBe(true);

    // detail 可解析；坏掉的 detail 也不该让整条回放失败
    db.prepare(`INSERT INTO audit_event (record_id, actor, action, detail_json) VALUES (?, 'system', '坏 detail', ?)`)
      .run(record.id, '{不是合法 JSON');
    const after = replayTimeline(db, record.id);
    expect(after.events).toHaveLength(5);
    expect(after.replayedState).toBe('采集中');
  });

  it('审计事件分类判据：两侧都空=留痕，from=null=建记录，from≠to=迁移', () => {
    const base = { id: 1, recordId: 1, actor: 'system', reason: null, reasonCode: null, source: 'system', detailJson: null, createdAt: '2026-01-01 00:00:00' };
    expect(classifyAuditEvent({ ...base, action: '拒收', fromState: null, toState: null })).toBe('annotation');
    expect(classifyAuditEvent({ ...base, action: '下达建单', fromState: null, toState: '已下达' })).toBe('created');
    expect(classifyAuditEvent({ ...base, action: '三键绑定', fromState: '已下达', toState: '采集中' })).toBe('transition');
    expect(classifyAuditEvent({ ...base, action: '判定入口异常', fromState: '采集中', toState: '采集中' })).toBe('annotation');
  });
});

describe('审计回放 · 断链必须报错', () => {
  /** 跑一次并把抛出的错抓回来；没抛就返回 null（断言处会失败）。 */
  function catchError(run: () => unknown): unknown {
    try {
      run();
      return null;
    } catch (error) {
      return error;
    }
  }

  it('末端迁移事件被删：回放态落在记录表之前，报 AUDIT_REPLAY_MISMATCH', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system' });
    markPendingReview(db, { recordId: record.id, actor: 'gate-engine' });
    approveAdmission(db, { recordId: record.id, actor: '组长·超声' });

    // 删掉「审核准入」这一跃：链本身连续（待审核 仍是合法的末态），
    // 但回放重建的当前态与记录表对不上——正是这条要抓的「审计没跟上记录表」。
    db.prepare(`DELETE FROM audit_event WHERE record_id = ? AND action = '审核准入'`).run(record.id);

    const error = catchError(() => verifyReplay(db, record.id)) as AuditReplayMismatchError | null;
    expect(error).toBeInstanceOf(AuditReplayMismatchError);
    expect(error?.code).toBe('AUDIT_REPLAY_MISMATCH');
    expect(error?.replayed).toBe('待审核');
    expect(error?.persisted).toBe('已准入');
  });

  it('迁移事件的 from_state 被改写：直接报 AUDIT_CHAIN_BROKEN 并指名断点', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system' });
    markPendingReview(db, { recordId: record.id, actor: 'gate-engine' });
    approveAdmission(db, { recordId: record.id, actor: '组长·超声' });

    db.prepare(`UPDATE audit_event SET from_state = '待审核' WHERE record_id = ? AND action = '三键绑定'`).run(record.id);

    const error = catchError(() => replayTimeline(db, record.id)) as AuditChainBrokenError | null;
    expect(error).toBeInstanceOf(AuditChainBrokenError);
    expect(error?.code).toBe('AUDIT_CHAIN_BROKEN');
    expect(error?.expected).toBe('已下达');
    expect(error?.found).toBe('待审核');
    expect(error?.auditId).toBeGreaterThan(0);
  });

  it('绕过状态机改状态：回放重建态仍是旧态并报错', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system' });

    db.prepare(`UPDATE capture_record SET status = '已准入' WHERE id = ?`).run(record.id);

    const error = catchError(() => verifyReplay(db, record.id)) as AuditReplayMismatchError | null;
    expect(error?.code).toBe('AUDIT_REPLAY_MISMATCH');
    expect(error?.replayed).toBe('采集中');
    expect(error?.persisted).toBe('已准入');
  });

  it('审计行里的状态不在枚举内：报 AUDIT_UNKNOWN_STATE', () => {
    const record = seedRecord();
    db.prepare(`INSERT INTO audit_event (record_id, actor, action, from_state, to_state) VALUES (?, 'system', '手工改库', '已下达', '已作废')`).run(
      record.id,
    );
    expect(() => replayTimeline(db, record.id)).toThrow(UnknownAuditStateError);
  });

  it('没有任何审计行的记录：回放为空态，与记录表不一致时报错而非静默通过', () => {
    const record = seedRecord();
    db.prepare(`DELETE FROM audit_event WHERE record_id = ?`).run(record.id);
    const timeline = replayTimeline(db, record.id);
    expect(timeline.events).toHaveLength(0);
    expect(timeline.replayedState).toBeNull();
    expect(() => verifyReplay(db, record.id)).toThrow(AuditReplayMismatchError);
  });
});

describe('审计回放 · 人读时间线', () => {
  it('renderTimeline 逐行给出时间、操作者、来源、动作与状态迁移', () => {
    const record = seedRecord();
    markCollecting(db, { recordId: record.id, actor: 'system' });
    markMissingItems(db, { recordId: record.id, actor: 'gate-engine', reason: '缺甲状腺横切面' });
    resumeCapture(db, { recordId: record.id, actor: '操作技师·王' });
    markPendingReview(db, { recordId: record.id, actor: 'gate-engine' });
    approveAdmission(db, { recordId: record.id, actor: '组长·超声' });

    const text = renderTimeline(replayTimeline(db, record.id));
    const lines = text.split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(/^1\. \d{2}:\d{2}:\d{2} system · 接口入站 · 下达建单 （无） → 已下达$/);
    expect(lines[2]).toContain('［GATE_MISSING_ITEMS］');
    expect(lines[2]).toContain('采集中 → 待补');
    expect(lines[2]).toContain('：缺甲状腺横切面');
    expect(lines[5]).toContain('人工操作');
    expect(lines[5]).toContain('待审核 → 已准入');
  });

  it('只留痕事件在渲染结果里标注为（仅留痕），避免误读成状态迁移', () => {
    const record = seedRecord();
    insertAuditEvent(db, {
      recordId: record.id,
      actor: 'system',
      action: '回传报文重复投递',
      fromState: null,
      toState: null,
      reasonCode: 'INBOUND_REPLAY',
      source: 'integration',
    });
    const text = renderTimeline(replayTimeline(db, record.id));
    expect(text).toContain('（仅留痕）');
    expect(text).toContain('［INBOUND_REPLAY］');
  });
});

/** 直接读记录表当前态（刻意不走 readState，避免与被测断言共用同一实现）。 */
function readCurrent(db: Db, recordId: number): string | null {
  const row = db.prepare('SELECT status FROM capture_record WHERE id = ?').get(recordId) as { status: string } | undefined;
  return row?.status ?? null;
}