/**
 * 入站编排（dispatch）验收：主路径正向链路、顺序颠倒拒收、重复投递幂等、判定钩子异常。
 *
 * 样例报文为**脱敏构造**（占位申请号/检查号/就诊号），不代表任何真实医院的接口报文，
 * 也不作为对接 RIS/工作站的数据格式承诺。
 *
 * 三键定位的真实形状：RIS 下达时常常**还没有检查号**，记录落的是 `待分配:` 占位值；
 * 真实的检查号随工作站回传的 ORU 第一次出现。因此正向链路必须是
 * 「ORM 建记录（占位检查号）→ ORU 带真实检查号 → 按患者标识掩码定位 → 绑定替换」。
 */

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { openDatabase, type Db } from '../src/db/index.js';
import { countCaptureRecords, getCaptureRecord, isProvisionalExamNo, maskPatientId } from '../src/domain/capture-record.js';
import { countReplays, findIdempotencyRow } from '../src/domain/idempotency.js';
import { readState } from '../src/domain/state-machine.js';
import { dispatchInboundMessage, placeholderJudgmentEntry, type JudgmentEntryInput } from '../src/inbound/dispatch.js';

const config = loadConfig({}, { strict: false });
const FS = '|';

const ACCESSION = 'ACC-EXAMPLE-001';
const PATIENT = 'PATIENT-EXAMPLE-001';
const EXAM_NO = 'US-EX-EXAMPLE-9001';

function join(...segments: string[][]): string {
  return segments.map((fields) => fields.join(FS)).join('\r');
}

function msh(messageType: string, controlId: string): string[] {
  return ['MSH', '^~\\&', 'RIS', '超声科', 'RIS', 'HOSP-A', '20260101120000', '', messageType, controlId, 'P', '2.5'];
}

/** RIS 下达：只带申请号，检查号待工作站分配。 */
function order(controlId = 'MSG000001', patientId: string | null = PATIENT): string {
  const pid = patientId === null ? ['PID', '1', '', '', '', '', '', '', ''] : ['PID', '1', '', `${patientId}^^^HOSP-A^MR`];
  return join(
    msh('ORM^O01', controlId),
    pid,
    ['PV1', 'I', '', 'VISIT-EXAMPLE-001^^^HOSP-A^VN', '', '', '超声科^3'],
    ['ORC', 'NW', 'ORDER-EXAMPLE-001'],
    ['OBR', '1', '', `${ACCESSION}^^^RIS^ACC`, 'US-ABD^肝脏+胆囊超声', 'R'],
    ['OBX', '1', 'TX', 'BODYPART', '', '肝脏、胆囊、胰腺', '', '2', '20260101120000', 'SONO-1'],
  );
}

/** 工作站回传：OBR-3 是本次检查号，PID-3 是工作站自己认的患者标识。 */
function result(controlId = 'MSG000003', patientId: string | null = PATIENT): string {
  const pid = patientId === null ? ['PID', '1', '', '', '', '', '', '', ''] : ['PID', '1', '', `${patientId}^^^HOSP-A^MR`];
  return join(
    msh('ORU^R01', controlId),
    pid,
    ['OBR', '1', '', `${EXAM_NO}^^^PACS^ACC`, 'US-ABD^肝脏+胆囊超声', 'R', '', '20260101121500'],
    ['OBX', '1', 'NM', 'FREQ', '', '5.5', 'MHz', '', '2', '20260101121500', 'SONO-1'],
    ['OBX', '2', 'NM', 'DEPTH', '', '120', 'mm', '', '2', '20260101121500', 'SONO-1'],
    ['OBX', '3', 'NM', 'GAIN', '', '62', 'dB', '', '2', '20260101121500', 'SONO-1'],
    ['OBX', '4', 'NM', 'FRAME_RATE', '', '30', 'fps', '', '2', '20260101121500', 'SONO-1'],
    ['OBX', '5', 'TX', 'SCALE', '', '5cm 刻度/深度标尺', '', '2', '20260101121500', 'SONO-1'],
    ['OBX', '6', 'TX', 'POSITION', '', '右侧卧位，剑突下', '', '2', '20260101121500', 'SONO-1'],
    ['OBX', '7', 'NM', 'SERIES_NO', '', '3', '', '', '2', '20260101121500', 'SONO-1'],
  );
}

const SCHEDULING = join(msh('OMG^O01', 'MSG000002'), ['SCH', 'APPT-EXAMPLE-001^超声腹部（加急）^RIS']);

interface AuditRow {
  action: string;
  reasonCode: string | null;
  detailJson: string | null;
}

function auditRows(db: Db): AuditRow[] {
  return db.prepare('SELECT action, reason_code AS reasonCode, detail_json AS detailJson FROM audit_event ORDER BY id').all() as AuditRow[];
}

function withDb<T>(fn: (db: Db) => T): T {
  const db = openDatabase(config, { path: ':memory:' });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe('主路径：ORM 下达 → ORU 回传', () => {
  it('ORM 建记录落「已下达」，随后 ORU 绑定并落「采集中」，判定入口被调一次', () => {
    withDb((db) => {
      const judged: JudgmentEntryInput[] = [];
      const judgment = (input: JudgmentEntryInput) => {
        judged.push(input);
        return { verdict: 'pending' };
      };

      const created = dispatchInboundMessage(db, order(), { judgment });
      expect(created).toMatchObject({ ok: true, outcome: 'order-created', messageKind: 'ORM^O01', state: '已下达' });
      if (!created.ok) return;
      expect(created.recordId).not.toBeNull();
      expect(created.idempotencyKey).toBe(`${ACCESSION}|MSG000001|ORM^O01`);
      // RIS 未给检查号 → 占位值，判定引擎与出站都必须能识别出来
      expect(isProvisionalExamNo(getCaptureRecord(db, created.recordId!)?.examNo)).toBe(true);
      expect(judged).toHaveLength(0);

      const accepted = dispatchInboundMessage(db, result(), { judgment });
      expect(accepted).toMatchObject({ ok: true, outcome: 'result-collecting', messageKind: 'ORU^R01', state: '采集中', examNo: EXAM_NO });
      if (!accepted.ok) return;

      // 占位检查号被真实检查号替换，采集时间落库
      const stored = getCaptureRecord(db, accepted.recordId!);
      expect(stored?.examNo).toBe(EXAM_NO);
      expect(stored?.capturedAt).toBe('20260101121500');
      expect(readState(db, accepted.recordId!)).toBe('采集中');
      expect(countCaptureRecords(db)).toBe(1);

      // 判定入口拿到的就是这条记录与这条报文
      expect(judged).toHaveLength(1);
      expect(judged[0]).toMatchObject({ recordId: accepted.recordId, examNo: EXAM_NO, accessionNo: ACCESSION });

      // 审计留痕：建记录 + 绑定落采集
      const actions = auditRows(db).map((r) => r.action);
      expect(actions).toContain('下达建记录');
      expect(actions).toContain('三键绑定落采集');
    });
  });

  it('判定入口未注入时用占位实现，不静默空转也不改状态', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const accepted = dispatchInboundMessage(db, result());
      expect(accepted).toMatchObject({ ok: true, outcome: 'result-collecting', state: '采集中' });
      expect(placeholderJudgmentEntry).toBeTypeOf('function');
      expect(readState(db, accepted.ok ? accepted.recordId! : 0)).toBe('采集中');
    });
  });

  it('RIS 侧已预分配检查号时，ORU 直接按检查号命中，无需靠患者标识兜底', () => {
    withDb((db) => {
      // 预分配检查号的场景：先用 ORM 建记录（占位），再人工把检查号绑上
      const created = dispatchInboundMessage(db, order());
      if (!created.ok) return;
      const bindResult = db
        .prepare('UPDATE capture_record SET exam_no = ? WHERE id = ?')
        .run(EXAM_NO, created.recordId!);

      expect(bindResult.changes).toBe(1);
      const accepted = dispatchInboundMessage(db, result());
      expect(accepted).toMatchObject({ ok: true, outcome: 'result-collecting', state: '采集中', recordId: created.recordId });
    });
  });
});

describe('顺序颠倒与无归属：ORU 先于 ORM 一律拒收', () => {
  it('RIS 尚未下达 → BIND_ORDER_UNKNOWN，不建记录、不占幂等行', () => {
    withDb((db) => {
      const rejected = dispatchInboundMessage(db, result());

      expect(rejected).toMatchObject({ ok: false, outcome: 'rejected', reasonCode: 'BIND_ORDER_UNKNOWN', messageKind: 'ORU^R01' });
      if (rejected.ok) return;
      expect(rejected.field).toBe('OBR-3');
      expect(rejected.recordId).toBeNull();
      expect(countCaptureRecords(db)).toBe(0);
      // 未认领幂等键：RIS 补发医嘱后同一条 ORU 重投仍能走通，不被当重复投递吞掉
      expect(findIdempotencyRow(db, { examNo: EXAM_NO, controlId: 'MSG000003', segmentType: 'ORU^R01' })).toBeNull();
      // 拒收必须留痕
      expect(auditRows(db).map((r) => r.action)).toContain('入站拒收');
    });
  });

  it('RIS 补发医嘱后重投同一条 ORU，能正常绑定落「采集中」（未烧掉幂等键）', () => {
    withDb((db) => {
      dispatchInboundMessage(db, result());
      expect(dispatchInboundMessage(db, order()).ok).toBe(true);

      const accepted = dispatchInboundMessage(db, result());
      expect(accepted).toMatchObject({ ok: true, outcome: 'result-collecting', state: '采集中' });
      expect(countCaptureRecords(db)).toBe(1);
    });
  });

  it('ORU 未带 PID-3 → BIND_KEY_MISSING，字段定位到 PID-3', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const rejected = dispatchInboundMessage(db, result('MSG000003', null));
      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_KEY_MISSING' });
      if (rejected.ok) return;
      expect(rejected.field).toBe('PID-3');
      expect(rejected.segment).toBe('PID');
    });
  });

  it('ORM 未带 PID-3 → BIND_KEY_MISSING，不建采集记录', () => {
    withDb((db) => {
      const rejected = dispatchInboundMessage(db, order('MSG000001', null));
      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_KEY_MISSING' });
      expect(countCaptureRecords(db)).toBe(0);
    });
  });

  it('RIS 把同一患者的两张单子都下达了 → BIND_AMBIGUOUS，列出候选 id 不替人做主', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order('MSG000001'));
      dispatchInboundMessage(db, order('MSG000009', PATIENT).replace('ACC-EXAMPLE-001', 'ACC-EXAMPLE-002').replace('ORDER-EXAMPLE-001', 'ORDER-EXAMPLE-002'));

      const rejected = dispatchInboundMessage(db, result());
      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_AMBIGUOUS' });
      if (rejected.ok) return;
      expect(rejected.message).toContain(String(1));
      expect(rejected.message).toContain(String(2));
      expect(getCaptureRecord(db, 1)?.status).toBe('已下达');
      expect(getCaptureRecord(db, 2)?.status).toBe('已下达');
    });
  });

  it('工作站回传的患者与 RIS 不一致 → 定位阶段就查无此单，BIND_ORDER_UNKNOWN，不硬挂', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const rejected = dispatchInboundMessage(db, result('MSG000003', 'PATIENT-EXAMPLE-999'));

      // 患者标识掩码对不上 → 该患者名下没有待绑定的在途记录
      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_ORDER_UNKNOWN', field: 'OBR-3' });
      expect(getCaptureRecord(db, 1)?.examNo.startsWith('待分配:')).toBe(true);
      expect(getCaptureRecord(db, 1)?.status).toBe('已下达');
    });
  });

  it('检查号已挂在别的患者名下 → 按检查号命中后三键对不上，BIND_KEY_CONFLICT 定位 PID-3', () => {
    withDb((db) => {
      // 患者 P 的一张在途单（占位检查号）
      dispatchInboundMessage(db, order());
      // 另一条记录上已经占了这个检查号，且属于患者 Q
      const other = dispatchInboundMessage(db, order('MSG000009', 'PATIENT-OTHER-777').replace('ACC-EXAMPLE-001', 'ACC-EXAMPLE-002').replace('ORDER-EXAMPLE-001', 'ORDER-EXAMPLE-002'));
      if (!other.ok) return;
      db.prepare('UPDATE capture_record SET exam_no = ? WHERE id = ?').run(EXAM_NO, other.recordId!);

      const rejected = dispatchInboundMessage(db, result('MSG000003'));
      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_KEY_CONFLICT' });
      if (rejected.ok) return;
      expect(rejected.field).toBe('PID-3');
      // 患者 P 的那张单不受影响，仍停在「已下达」且检查号还是占位值
      expect(getCaptureRecord(db, 1)?.status).toBe('已下达');
      expect(getCaptureRecord(db, 1)?.examNo.startsWith('待分配:')).toBe(true);
    });
  });
});

describe('幂等：重复回传不新增记录、不重复推进状态', () => {
  it('同一条 ORU 重投两次 → 第二次 result-replayed，记录仍只有 1 条', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const first = dispatchInboundMessage(db, result());
      const second = dispatchInboundMessage(db, result());

      expect(first).toMatchObject({ ok: true, outcome: 'result-collecting' });
      expect(second).toMatchObject({ ok: true, outcome: 'result-replayed' });
      if (!second.ok) return;
      expect(second.recordId).toBe(first.ok ? first.recordId : null);
      expect(second.state).toBe('采集中');
      expect(countCaptureRecords(db)).toBe(1);
      expect(countReplays(db, EXAM_NO)).toBe(1);
      expect(findIdempotencyRow(db, { examNo: EXAM_NO, controlId: 'MSG000003', segmentType: 'ORU^R01' })?.replayCount).toBe(1);
      expect(auditRows(db).map((r) => r.action)).toContain('回传报文重复投递');
    });
  });

  it('判定入口在重投时不再被调一次', () => {
    withDb((db) => {
      let calls = 0;
      const judgment = () => {
        calls += 1;
        return { verdict: 'ok' };
      };
      dispatchInboundMessage(db, order(), { judgment });
      dispatchInboundMessage(db, result(), { judgment });
      dispatchInboundMessage(db, result(), { judgment });
      expect(calls).toBe(1);
    });
  });

  it('同一条 ORM 重投 → order-replayed，不新建第二条采集记录', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const again = dispatchInboundMessage(db, order());

      expect(again).toMatchObject({ ok: true, outcome: 'order-replayed' });
      expect(countCaptureRecords(db)).toBe(1);
    });
  });

  it('不同 MSH-10 的同检查号回传是新报文：记录已在采集中，不重复迁移', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      dispatchInboundMessage(db, result('MSG000003'));
      const second = dispatchInboundMessage(db, result('MSG000004'));

      expect(second).toMatchObject({ ok: true, outcome: 'result-state-unchanged', state: '采集中' });
      expect(countCaptureRecords(db)).toBe(1);
    });
  });
});

describe('失败即结构化：不静默丢报文', () => {
  it('报文解析失败 → 返回 HL7_* 原因码并写审计，不抛异常', () => {
    withDb((db) => {
      const rejected = dispatchInboundMessage(db, 'MSH|^~\\&|RIS|超声科|RIS|HOSP-A|20260101120000||BOGUS^X99|MSG009999|P|2.5');

      expect(rejected).toMatchObject({ ok: false, outcome: 'rejected' });
      if (rejected.ok) return;
      expect(rejected.reasonCode.startsWith('HL7_')).toBe(true);
      expect(auditRows(db).some((r) => r.action === '入站拒收' && r.reasonCode?.startsWith('HL7_'))).toBe(true);
    });
  });

  it('判定入口抛错 → JUDGMENT_HOOK_FAILED，但已绑定的记录不丢、状态不回滚', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const judgment = () => {
        throw new Error('判定引擎不可用');
      };

      const outcome = dispatchInboundMessage(db, result(), { judgment });
      expect(outcome).toMatchObject({ ok: false, reasonCode: 'JUDGMENT_HOOK_FAILED' });
      if (outcome.ok) return;

      const stored = getCaptureRecord(db, outcome.recordId!);
      expect(stored?.examNo).toBe(EXAM_NO);
      expect(stored?.status).toBe('采集中');
      expect(auditRows(db).map((r) => r.action)).toContain('判定入口异常');
    });
  });

  it('预约消息只留痕不改状态，也不占幂等行', () => {
    withDb((db) => {
      const accepted = dispatchInboundMessage(db, SCHEDULING);

      expect(accepted).toMatchObject({ ok: true, outcome: 'scheduling-accepted', messageKind: 'OMG^O01' });
      if (!accepted.ok) return;
      expect(accepted.state).toBeNull();
      expect(countCaptureRecords(db)).toBe(0);
      expect(auditRows(db).map((r) => r.action)).toContain('接收预约消息');
    });
  });

  it('拒收回执与审计里不出现患者标识明文', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const rejected = dispatchInboundMessage(db, result('MSG000003', 'PATIENT-EXAMPLE-999'));

      const dump = JSON.stringify(rejected) + JSON.stringify(auditRows(db));
      expect(dump).not.toContain('PATIENT-EXAMPLE-999');
      // 库里存的也只是掩码
      expect(getCaptureRecord(db, 1)?.patientIdMasked).toBe(maskPatientId(PATIENT));
    });
  });
});
