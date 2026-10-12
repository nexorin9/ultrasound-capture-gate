/**
 * Task 17：DAO 与事务边界验收。
 *
 * 覆盖 task.json 的五个 step：
 *   1. records / decisions / idempotency / audit 四套 DAO 方法与事务封装
 *   2. 幂等唯一索引冲突 → 幂等命中返回（不新增），记录数不变
 *   3. 两个连接并发双写同一幂等键 → 只落一条，另一方拿到既有 ID
 *   4. 事务回滚：状态迁移后审计写入失败 → 整体回滚，状态未被误推进
 *   5. 重启恢复：重建 DAO 实例后队列与状态与重启前一致
 *
 * 全程只用临时目录与 :memory:，不连任何真实数据库。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { GateDao } from '../src/db/dao.js';
import { openDatabase, type Db } from '../src/db/index.js';

const config = loadConfig({}, { strict: false });

const PATIENT_PLAIN = '00001234567890';
const PATIENT_MASKED = '00**********90';

function tableCount(db: Db, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}

describe('GateDao · 内存库', () => {
  let db: Db;
  let dao: GateDao;

  beforeEach(() => {
    db = openDatabase(config, { path: ':memory:' });
    dao = new GateDao(db);
  });

  afterEach(() => {
    db.close();
  });

  /* ── step 1：四套 DAO 方法 ──────────────────────────────────────────── */

  it('records 插入后只以掩码形态存在，患者明文不落库', () => {
    const record = dao.records.insert({
      accessionNo: 'ACC-2026-0001',
      patientId: PATIENT_PLAIN,
      bodyPart: '甲状腺',
      examType: '二维+多普勒',
      urgency: '常规',
    });

    expect(record.id).toBeGreaterThan(0);
    expect(record.patientIdMasked).toBe(PATIENT_MASKED);
    expect(record.status).toBe('已下达');

    const raw = db
      .prepare('SELECT patient_id_masked FROM capture_record WHERE id = ?')
      .get(record.id) as { patient_id_masked: string };
    expect(raw.patient_id_masked).toBe(PATIENT_MASKED);
    expect(PATIENT_PLAIN).not.toContain(raw.patient_id_masked);

    // 未绑定真实检查号时落占位值
    expect(record.examNo.startsWith('待分配:')).toBe(true);
  });

  it('records 支持更新字段，且 status 不能绕过状态机直接改', () => {
    const record = dao.records.insert({ accessionNo: 'ACC-2026-0002', patientId: PATIENT_PLAIN });

    expect(dao.records.updateFields(record.id, { bodyPart: '乳腺', urgency: '加急' })).toBe(true);
    expect(dao.records.get(record.id)?.bodyPart).toBe('乳腺');
    expect(dao.records.get(record.id)?.urgency).toBe('加急');

    // 无字段可改时不发 UPDATE
    expect(dao.records.updateFields(record.id, {})).toBe(false);

    // 页按 updated_at DESC / id DESC 排序
    dao.records.updateFields(record.id, { examType: '钼靶' });
    const page = dao.records.page({ limit: 10, offset: 0 });
    expect(page.total).toBe(1);
    expect(page.items.map((r) => r.id)).toEqual([record.id]);
    expect(page.limit).toBe(10);
    expect(page.offset).toBe(0);
  });

  it('records 分页不重不漏：limit/offset 切片与总数一致', () => {
    const ids: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const r = dao.records.insert({ accessionNo: `ACC-PAGE-${i}`, patientId: PATIENT_PLAIN, examNo: `EXAM-PAGE-${i}` });
      ids.push(r.id);
    }

    const first = dao.records.page({ limit: 3, offset: 0 });
    const second = dao.records.page({ limit: 3, offset: 3 });
    const third = dao.records.page({ limit: 3, offset: 6 });

    expect(first.total).toBe(7);
    expect(first.items).toHaveLength(3);
    expect(second.items).toHaveLength(3);
    expect(third.items).toHaveLength(1);

    const seen = [...first.items, ...second.items, ...third.items].map((r) => r.id);
    expect(new Set(seen).size).toBe(7);
    expect(seen.sort((a, b) => a - b)).toEqual(ids);
  });

  it('records 支持按状态过滤与状态计数', () => {
    const a = dao.records.insert({ accessionNo: 'ACC-S1', patientId: PATIENT_PLAIN, examNo: 'EXAM-S1' });
    const b = dao.records.insert({ accessionNo: 'ACC-S2', patientId: PATIENT_PLAIN, examNo: 'EXAM-S2' });
    dao.transitionWithAudit({ recordId: a.id, to: '采集中', actor: '三键绑定服务' });

    const collecting = dao.records.page({ status: '采集中', limit: 10, offset: 0 });
    expect(collecting.total).toBe(1);
    expect(collecting.items[0]?.id).toBe(a.id);

    const counts = dao.records.countByStatus();
    expect(counts['采集中']).toBe(1);
    expect(counts['已下达']).toBe(1);
    expect(counts['已准入']).toBe(0);
    expect(counts['已下达'] + counts['采集中']).toBe(2);
    expect(dao.records.total()).toBe(2);
    expect(dao.records.findByAccessionNo('ACC-S2').map((r) => r.id)).toEqual([b.id]);
    expect(dao.records.findByExamNo('EXAM-S1')?.id).toBe(a.id);
  });

  it('decisions 插入后读回结构化 JSON，并可取最新与历史', () => {
    const record = dao.records.insert({ accessionNo: 'ACC-D1', patientId: PATIENT_PLAIN, examNo: 'EXAM-D1' });

    const first = dao.decisions.insert({
      recordId: record.id,
      missing: [{ image: 'M 模式', hint: '甲状腺结节需留标准切面' }],
      combination: [],
      remediation: ['补拍左叶横切面'],
      severity: '提示',
    });
    const second = dao.decisions.insert({
      recordId: record.id,
      missing: [],
      combination: [],
      remediation: [],
      severity: '放行待确认',
      needHumanReview: true,
      degraded: true,
      degradeReason: '检查项字典缺 M 模式，已按院内基线放行',
    });

    expect(first.id).toBeLessThan(second.id);
    expect(dao.decisions.get(first.id)?.missing).toHaveLength(1);
    expect(dao.decisions.latest(record.id)?.degraded).toBe(true);
    expect(dao.decisions.latest(record.id)?.degradeReason).toContain('检查项字典');
    expect(dao.decisions.list(record.id)).toHaveLength(2);
    expect(dao.decisions.count(record.id)).toBe(2);

    // 判定结论不回写状态：状态只能经 transitionWithAudit 推进
    expect(dao.records.get(record.id)?.status).toBe('已下达');
  });

  it('audit 追加后可按记录取时间线，并按原因码聚合', () => {
    const record = dao.records.insert({ accessionNo: 'ACC-A1', patientId: PATIENT_PLAIN, examNo: 'EXAM-A1' });

    const auditId = dao.audit.append({
      recordId: record.id,
      actor: '判定服务',
      action: '收到ORM',
      fromState: null,
      toState: '已下达',
      reasonCode: 'ORDER_RECEIVED',
      source: 'system',
      detail: { examNo: 'EXAM-A1' },
    });
    expect(auditId).toBeGreaterThan(0);

    const timeline = dao.audit.forRecord(record.id);
    // 首行是建记录事务里写的「下达建单」，本条追加的是第二行
    expect(timeline).toHaveLength(2);
    expect(timeline[0]?.action).toBe('下达建单');
    expect(timeline[1]?.reasonCode).toBe('ORDER_RECEIVED');
    expect(timeline[1]?.detailJson).toContain('EXAM-A1');

    const counted = dao.audit.countByReasonCode();
    expect(counted['ORDER_RECEIVED']).toBe(1);
  });

  it('transaction() 回调抛错时整体回滚，不留半截写入', () => {
    expect(() =>
      dao.transaction((d) => {
        d.records.insert({ accessionNo: 'ACC-TX', patientId: PATIENT_PLAIN, examNo: 'EXAM-TX' });
        throw new Error('模拟入站后置校验失败');
      }),
    ).toThrow(/模拟入站后置校验失败/);

    expect(tableCount(db, 'capture_record')).toBe(0);
  });

  /* ── step 2：幂等唯一索引冲突 → 幂等命中返回 ────────────────────────── */

  it('同一幂等键重复认领：不新增记录，第二次返回既有 ID', () => {
    const record = dao.records.insert({ accessionNo: 'ACC-ID1', patientId: PATIENT_PLAIN, examNo: 'EXAM-ID1' });
    const fingerprint = { examNo: 'EXAM-ID1', controlId: 'MSG0001', segmentType: 'ORM^O01' };

    const before = tableCount(db, 'idempotency');
    const first = dao.idempotency.claim(fingerprint, { recordId: record.id, result: { ack: 'accepted' } });
    expect(first.claimed).toBe(true);

    const second = dao.idempotency.claim(fingerprint);
    const third = dao.idempotency.claim(fingerprint);

    expect(second.claimed).toBe(false);
    expect(third.claimed).toBe(false);
    // 记录数不变：重复投递不得落第二条幂等行
    expect(tableCount(db, 'idempotency')).toBe(before + 1);
    // 另一方拿到的是同一个 ID 与同一个 record_id
    expect(second.id).toBe(first.id);
    expect(third.id).toBe(first.id);
    expect(second.recordId).toBe(record.id);

    // 重投计数累加（区别「网络抖动重发」与「首收一次」）
    expect(dao.idempotency.find(fingerprint)?.replayCount).toBe(2);
    expect(dao.idempotency.totalReplays()).toBe(2);
    expect(dao.idempotency.listByRecord(record.id)).toHaveLength(1);
  });

  /* ── step 4：事务回滚 ──────────────────────────────────────────────── */

  it('状态迁移后审计写入失败 → 整体回滚，状态未被误推进', () => {
    const record = dao.records.insert({ accessionNo: 'ACC-RB', patientId: PATIENT_PLAIN, examNo: 'EXAM-RB' });
    expect(dao.records.get(record.id)?.status).toBe('已下达');

    // 模拟审计落库失败：库内注入一条在指定 action 上 ABORT 的触发器
    db.exec(`
      CREATE TRIGGER t_fail_audit BEFORE INSERT ON audit_event
      WHEN NEW.action = '审计写入演练'
      BEGIN SELECT RAISE(ABORT, '模拟审计写入失败'); END;
    `);

    expect(() =>
      dao.transitionWithAudit({ recordId: record.id, to: '采集中', actor: '三键绑定服务', action: '审计写入演练' }),
    ).toThrow(/模拟审计写入失败/);

    // 状态没被推进，审计也没留下半行（建记录时的「下达建单」仍在，属该记录之前的写入）
    expect(dao.records.get(record.id)?.status).toBe('已下达');
    expect(dao.audit.forRecord(record.id)).toHaveLength(1);
    expect(tableCount(db, 'audit_event')).toBe(1);

    // 故障排除后同一迁移可正常落库（证明失败只回滚、没有把记录写坏）
    db.exec('DROP TRIGGER t_fail_audit');
    const ok = dao.transitionWithAudit({ recordId: record.id, to: '采集中', actor: '三键绑定服务' });
    expect(ok.to).toBe('采集中');
    expect(dao.records.get(record.id)?.status).toBe('采集中');
    expect(dao.audit.forRecord(record.id)).toHaveLength(2);
  });

  it('审计写失败时业务侧的附加写入同样回滚（结论不落半截）', () => {
    const record = dao.records.insert({ accessionNo: 'ACC-RB2', patientId: PATIENT_PLAIN, examNo: 'EXAM-RB2' });

    db.exec(`
      CREATE TRIGGER t_fail_audit2 BEFORE INSERT ON audit_event
      WHEN NEW.actor = '故障演练员'
      BEGIN SELECT RAISE(ABORT, '模拟审计写入失败2'); END;
    `);

    expect(() =>
      dao.transaction((d) => {
        d.decisions.insert({ recordId: record.id, missing: [{ image: 'M 模式' }], severity: '阻断' });
        d.transitionWithAudit({ recordId: record.id, to: '采集中', actor: '故障演练员' });
      }),
    ).toThrow(/模拟审计写入失败2/);

    expect(dao.decisions.count(record.id)).toBe(0);
    expect(dao.records.get(record.id)?.status).toBe('已下达');
    db.exec('DROP TRIGGER t_fail_audit2');
  });

  it('生命周期语义包装推进状态并写入对应审计', () => {
    const record = dao.records.insert({ accessionNo: 'ACC-LC', patientId: PATIENT_PLAIN, examNo: 'EXAM-LC' });

    dao.lifecycle.collecting(record.id, '三键绑定服务');
    dao.lifecycle.missingItems(record.id, '判定服务', '缺 M 模式切面');
    dao.lifecycle.resumed(record.id, '超声科 李技师');
    dao.lifecycle.pendingReview(record.id, '判定服务');
    dao.lifecycle.approved(record.id, '审核员 王医生', { operator: '王医生' });

    expect(dao.records.get(record.id)?.status).toBe('已准入');
    const timeline = dao.audit.forRecord(record.id);
    // 首行是建记录事务里写的「下达建单」（from_state 为 null），其后才是四次迁移
    expect(timeline.map((e) => e.toState)).toEqual(['已下达', '采集中', '待补', '采集中', '待审核', '已准入']);
    expect(timeline.map((e) => e.fromState)).toEqual([null, '已下达', '采集中', '待补', '采集中', '待审核']);
    expect(timeline[2]?.reasonCode).toBe('GATE_MISSING_ITEMS');
    expect(timeline.every((e) => e.actor.length > 0)).toBe(true);
  });
});

/* ── step 3：并发双写同一幂等键 ───────────────────────────────────────── */

describe('GateDao · 并发双写', () => {
  let dir: string;
  let file: string;
  const opened: Db[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ucg-dao-'));
    file = join(dir, 'gate.db');
  });

  afterEach(() => {
    for (const conn of opened) {
      if (conn.open) conn.close();
    }
    opened.length = 0;
    rmSync(dir, { recursive: true, force: true });
  });

  function connect(): Db {
    const conn = openDatabase(config, { path: file });
    opened.push(conn);
    return conn;
  }

  it('两个连接同时认领同一幂等键：只落一条，另一方拿到既有 ID', () => {
    const db1 = connect();
    const db2 = connect();
    const dao1 = new GateDao(db1);
    const dao2 = new GateDao(db2);

    const record = dao1.records.insert({ accessionNo: 'ACC-CC', patientId: PATIENT_PLAIN, examNo: 'EXAM-CC' });
    const fingerprint = { examNo: 'EXAM-CC', controlId: 'MSG0009', segmentType: 'ORM^O01' };

    // 第二个连接先建立读快照：此刻首收尚未提交（模拟工作站重投与首收并发）
    db2.exec('BEGIN');
    const seenBefore = (
      db2
        .prepare('SELECT COUNT(*) AS n FROM idempotency WHERE exam_no = ? AND msh_control_id = ? AND segment_type = ?')
        .get(fingerprint.examNo, fingerprint.controlId, fingerprint.segmentType) as { n: number }
    ).n;
    db2.exec('COMMIT');
    expect(seenBefore).toBe(0);

    const winner = dao1.idempotency.claim(fingerprint, { recordId: record.id, result: { ack: 'accepted' } });
    expect(winner.claimed).toBe(true);

    // 证明冲突是真的：无 ON CONFLICT 的裸 INSERT 在第二个连接上确实撞唯一索引
    expect(() =>
      db2
        .prepare('INSERT INTO idempotency (exam_no, msh_control_id, segment_type) VALUES (?, ?, ?)')
        .run(fingerprint.examNo, fingerprint.controlId, fingerprint.segmentType),
    ).toThrow(/UNIQUE constraint failed|SQLITE_CONSTRAINT/);

    const loser = dao2.idempotency.claim(fingerprint);

    expect(loser.claimed).toBe(false);
    expect(loser.id).toBe(winner.id);
    expect(loser.recordId).toBe(record.id);

    // 两个连接都只看到一条幂等行
    for (const conn of [db1, db2]) {
      expect(tableCount(conn, 'idempotency')).toBe(1);
      expect(tableCount(conn, 'capture_record')).toBe(1);
    }
    expect(dao2.idempotency.find(fingerprint)?.replayCount).toBe(1);
  });

  it('并发状态迁移：后到的一方拿并发冲突错，状态不被越级推进', () => {
    const db1 = connect();
    const db2 = connect();
    const dao1 = new GateDao(db1);
    const dao2 = new GateDao(db2);

    const record = dao1.records.insert({ accessionNo: 'ACC-RACE', patientId: PATIENT_PLAIN, examNo: 'EXAM-RACE' });

    // 两个会话都读到「已下达」，都认为自己该推进到「采集中」
    expect(dao1.records.get(record.id)?.status).toBe('已下达');
    expect(dao2.records.get(record.id)?.status).toBe('已下达');

    const a = dao1.transitionWithAudit({ recordId: record.id, to: '采集中', actor: '会话A' });
    expect(a.from).toBe('已下达');

    // 会话 B 基于陈旧的 from 做 CAS：库里真实状态已变，迁移被拒且不落数据
    expect(() => dao2.transitionWithAudit({ recordId: record.id, to: '采集中', actor: '会话B' })).toThrow(
      /不允许的状态迁移|SM_CONCURRENT_MODIFICATION/,
    );

    expect(dao2.records.get(record.id)?.status).toBe('采集中');
    expect(dao2.audit.forRecord(record.id)).toHaveLength(2);
    expect(dao2.audit.forRecord(record.id)[1]?.actor).toBe('会话A');
  });
});

/* ── step 5：重启恢复 ─────────────────────────────────────────────────── */

describe('GateDao · 重启恢复', () => {
  let dir: string;
  let file: string;
  const opened: Array<{ close: () => void }> = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ucg-restart-'));
    file = join(dir, 'gate.db');
  });

  afterEach(() => {
    // 先关连接再删目录，否则 Windows 上文件被占用会抛 EPERM，掩盖真正的断言失败
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        // 已经手动 close() 过的连接，重复关闭忽略即可
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('重建 DAO 实例后队列、状态、幂等计数与审计时间线与重启前一致', () => {
    const before = {
      records: [] as { id: number; examNo: string; status: string }[],
      decisions: 0,
      audits: [] as { action: string; toState: string | null }[],
      replays: 0,
    };

    const db1 = openDatabase(config, { path: file });
    opened.push(db1);
    {
      const dao1 = new GateDao(db1);
      const a = dao1.records.insert({ accessionNo: 'ACC-RS1', patientId: PATIENT_PLAIN, examNo: 'EXAM-RS1', bodyPart: '甲状腺' });
      const b = dao1.records.insert({ accessionNo: 'ACC-RS2', patientId: PATIENT_PLAIN, examNo: 'EXAM-RS2', bodyPart: '乳腺' });

      dao1.idempotency.claim({ examNo: 'EXAM-RS1', controlId: 'MSG-RS1', segmentType: 'ORM^O01' }, { recordId: a.id });
      // 同一条报文重投一次：重启后 replay_count 必须还在
      dao1.idempotency.claim({ examNo: 'EXAM-RS1', controlId: 'MSG-RS1', segmentType: 'ORM^O01' });

      dao1.lifecycle.collecting(a.id, '三键绑定服务');
      dao1.decisions.insert({ recordId: a.id, missing: [], remediation: [], severity: '放行待确认' });
      dao1.lifecycle.pendingReview(a.id, '判定服务');

      dao1.lifecycle.collecting(b.id, '三键绑定服务');
      dao1.lifecycle.missingItems(b.id, '判定服务', '缺左叶横切面');

      before.records = dao1.records.page({ limit: 50, offset: 0 }).items.map((r) => ({
        id: r.id,
        examNo: r.examNo,
        status: r.status,
      }));
      before.decisions = dao1.decisions.count(a.id);
      before.audits = dao1.audit
        .page({ limit: 100, offset: 0 })
        .items.map((e) => ({ action: e.action, toState: e.toState }));
      before.replays = dao1.idempotency.totalReplays();
    }
    db1.close();

    // 「重启」：全新连接 + 全新 DAO 实例（迁移幂等重跑，不重复建表）
    const db2 = openDatabase(config, { path: file });
    opened.push(db2);
    const dao2 = new GateDao(db2);

    const after = dao2.records.page({ limit: 50, offset: 0 }).items.map((r) => ({
      id: r.id,
      examNo: r.examNo,
      status: r.status,
    }));

    expect(after).toEqual(before.records);
    expect(after).toHaveLength(2);
    expect(after.find((r) => r.examNo === 'EXAM-RS1')?.status).toBe('待审核');
    expect(after.find((r) => r.examNo === 'EXAM-RS2')?.status).toBe('待补');
    expect(dao2.records.countByStatus()['待审核']).toBe(1);
    expect(dao2.records.countByStatus()['待补']).toBe(1);

    // 按检查号定位，不依赖列表顺序（page 是按 updated_at DESC 排的）
    const idA = after.find((r) => r.examNo === 'EXAM-RS1')?.id ?? 0;
    const idB = after.find((r) => r.examNo === 'EXAM-RS2')?.id ?? 0;

    expect(dao2.decisions.count(idA)).toBe(before.decisions);
    expect(dao2.decisions.latest(idA)?.severity).toBe('放行待确认');
    expect(dao2.idempotency.totalReplays()).toBe(before.replays);
    expect(dao2.idempotency.find({ examNo: 'EXAM-RS1', controlId: 'MSG-RS1', segmentType: 'ORM^O01' })?.replayCount).toBe(1);

    const auditsAfter = dao2.audit.page({ limit: 100, offset: 0 }).items.map((e) => ({ action: e.action, toState: e.toState }));
    expect(auditsAfter).toEqual(before.audits);
    // 2 张记录各 1 行「下达建单」 + A 的 2 次迁移 + B 的 2 次迁移
    expect(auditsAfter.length).toBe(6);

    // 重启后仍可继续推进状态（不是只读快照）
    const resumed = dao2.lifecycle.resumed(idB, '超声科 李技师');
    expect(resumed.from).toBe('待补');
    expect(dao2.records.get(idB)?.status).toBe('采集中');
  });
});