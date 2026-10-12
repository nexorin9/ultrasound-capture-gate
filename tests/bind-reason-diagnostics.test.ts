/**
 * 绑定拒绝原因码字典与可读诊断验收。
 *
 * 覆盖 Task 19 的四条要求：
 * 1. 五类 `BIND_*` 原因码各有一**正例**（真能触发）与一**反例**（不该被判成这个码）；
 * 2. 每次拒收的审计行都带**原因码 + 报文 MSH-10 + 缺失键名**；
 * 3. 按原因码聚合的查询计数正确（含 0 计数也出行的口径）；
 * 4. 诊断文案不含患者标识明文，且未知原因码不抛错。
 *
 * 样例报文为脱敏构造（占位申请号/检查号/患者标识），不代表任何真实医院的接口报文。
 */

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { openDatabase, type Db } from '../src/db/index.js';
import { bindThreeKeys, validateBindKeys } from '../src/domain/binding.js';
import { BIND_REASON_CODES } from '../src/domain/errors.js';
import {
  assertDictionaryComplete,
  diagnoseBindReason,
  formatDiagnosisLine,
  getBindReasonEntry,
  isBindReasonCode,
  listBindReasonEntries,
  summarizeBindRejections,
} from '../src/domain/reason-catalog.js';
import { dispatchInboundMessage } from '../src/inbound/dispatch.js';

const config = loadConfig({}, { strict: false });
const FS = '|';

const ACCESSION = 'ACC-EXAMPLE-001';
const PATIENT = 'PATIENT-EXAMPLE-001';
const OTHER_PATIENT = 'PATIENT-OTHER-777';
const EXAM_NO = 'US-EX-EXAMPLE-9001';

function join(...segments: string[][]): string {
  return segments.map((fields) => fields.join(FS)).join('\r');
}

function msh(messageType: string, controlId: string): string[] {
  return ['MSH', '^~\\&', 'RIS', '超声科', 'RIS', 'HOSP-A', '20260101120000', '', messageType, controlId, 'P', '2.5'];
}

function order(controlId = 'MSG000001', patientId: string | null = PATIENT, accessionNo = ACCESSION): string {
  const pid = patientId === null ? ['PID', '1', '', '', '', '', '', '', ''] : ['PID', '1', '', `${patientId}^^^HOSP-A^MR`];
  return join(
    msh('ORM^O01', controlId),
    pid,
    ['PV1', 'I', '', 'VISIT-EXAMPLE-001^^^HOSP-A^VN', '', '', '超声科^3'],
    ['ORC', 'NW', `ORDER-${accessionNo}`],
    ['OBR', '1', '', `${accessionNo}^^^RIS^ACC`, 'US-ABD^肝脏+胆囊超声', 'R'],
    ['OBX', '1', 'TX', 'BODYPART', '', '肝脏、胆囊、胰腺', '', '2', '20260101120000', 'SONO-1'],
  );
}

function result(controlId = 'MSG000003', patientId: string | null = PATIENT): string {
  const pid = patientId === null ? ['PID', '1', '', '', '', '', '', '', ''] : ['PID', '1', '', `${patientId}^^^HOSP-A^MR`];
  return join(
    msh('ORU^R01', controlId),
    pid,
    ['OBR', '1', '', `${EXAM_NO}^^^PACS^ACC`, 'US-ABD^肝脏+胆囊超声', 'R', '', '20260101121500'],
    ['OBX', '1', 'NM', 'FREQ', '', '5.5', 'MHz', '', '2', '20260101121500', 'SONO-1'],
    ['OBX', '2', 'NM', 'DEPTH', '', '120', 'mm', '', '2', '20260101121500', 'SONO-1'],
  );
}

interface AuditRow {
  action: string;
  reasonCode: string | null;
  detailJson: string | null;
}

function rejectRows(db: Db): AuditRow[] {
  return db
    .prepare("SELECT action, reason_code AS reasonCode, detail_json AS detailJson FROM audit_event WHERE action = '入站拒收' ORDER BY id")
    .all() as AuditRow[];
}

function detailOf(row: AuditRow): Record<string, unknown> {
  return JSON.parse(row.detailJson ?? '{}') as Record<string, unknown>;
}

function withDb<T>(fn: (db: Db) => T): T {
  const db = openDatabase(config, { path: ':memory:' });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe('原因码字典本身', () => {
  it('五个原因码都有中文说明，且字典完整性自检不抛错', () => {
    expect(() => assertDictionaryComplete()).not.toThrow();
    expect(BIND_REASON_CODES).toHaveLength(5);
    expect(listBindReasonEntries().map((e) => e.code)).toEqual([...BIND_REASON_CODES]);

    for (const entry of listBindReasonEntries()) {
      expect(entry.title.length).toBeGreaterThan(4);
      expect(entry.explain).not.toBe('');
      expect(entry.hint).not.toContain('请联系管理员');
      expect(entry.owner.length).toBeGreaterThan(0);
      // 说明文案里不得混入患者标识字段名以外的隐私表达
      expect(entry.explain).not.toContain('身份证');
    }
  });

  it('isBindReasonCode 精确匹配，不做前缀猜测', () => {
    expect(isBindReasonCode('BIND_KEY_MISSING')).toBe(true);
    expect(isBindReasonCode('BIND_KEY')).toBe(false);
    expect(isBindReasonCode('bind_key_missing')).toBe(false);
    expect(isBindReasonCode('HL7_SEGMENT_UNKNOWN')).toBe(false);
    expect(getBindReasonEntry('BIND_ORDER_UNKNOWN').owner).toBe('RIS');
  });

  it('未知原因码退化为兜底诊断，不抛错、也不谎称已知', () => {
    const diagnosis = diagnoseBindReason({ reasonCode: 'BIND_FUTURE_CODE', message: '将来新增的原因码' });

    expect(diagnosis.known).toBe(false);
    expect(diagnosis.title).toContain('BIND_FUTURE_CODE');
    expect(diagnosis.explain).not.toBe('');
    expect(diagnosis.owner).toBe('系统');
    expect(diagnosis.rawMessage).toBe('将来新增的原因码');
    // 兜底不得崩看板：字段齐备
    expect(diagnosis.missingKeys).toEqual([]);
    expect(diagnosis.candidateRecordIds).toEqual([]);
  });

  it('已知原因码输出带缺键名与段位的一行式摘要', () => {
    const line = formatDiagnosisLine(
      diagnoseBindReason({ reasonCode: 'BIND_KEY_MISSING', message: '缺键', missingKeys: ['患者标识'], field: 'PID-3' }),
    );

    expect(line).toContain('BIND_KEY_MISSING');
    expect(line).toContain('缺患者标识');
  });
});

describe('BIND_KEY_MISSING：缺键', () => {
  it('正例：ORU 未带 PID-3 → 该码 + 审计行含 MSH-10 与缺键名', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const rejected = dispatchInboundMessage(db, result('MSG000003', null));

      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_KEY_MISSING', field: 'PID-3' });
      if (rejected.ok) return;
      expect(rejected.mshControlId).toBe('MSG000003');
      expect(rejected.diagnosis.missingKeys).toEqual(['患者标识']);
      expect(rejected.diagnosis.known).toBe(true);

      const rows = rejectRows(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.reasonCode).toBe('BIND_KEY_MISSING');
      const detail = detailOf(rows[0]!);
      expect(detail.mshControlId).toBe('MSG000003');
      expect(detail.missingKeys).toEqual(['患者标识']);
      expect(detail.field).toBe('PID-3');
    });
  });

  it('反例：三键齐全的 ORU 不被判成缺键，也不产生拒收审计', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const accepted = dispatchInboundMessage(db, result());

      expect(accepted).toMatchObject({ ok: true, outcome: 'result-collecting' });
      expect(rejectRows(db).filter((r) => r.reasonCode === 'BIND_KEY_MISSING')).toHaveLength(0);
    });
  });
});

describe('BIND_ORDER_UNKNOWN：申请未下达', () => {
  it('正例：ORU 先于 ORM 到达 → 该码，审计行带 MSH-10', () => {
    withDb((db) => {
      const rejected = dispatchInboundMessage(db, result('MSG000007'));

      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_ORDER_UNKNOWN' });
      if (rejected.ok) return;
      expect(rejected.diagnosis.title).toContain('找不到对应的检查申请');

      const rows = rejectRows(db);
      expect(rows).toHaveLength(1);
      expect(detailOf(rows[0]!).mshControlId).toBe('MSG000007');
    });
  });

  it('反例：申请已在途时同一报文不再判成未知申请', () => {
    withDb((db) => {
      dispatchInboundMessage(db, result('MSG000007'));
      dispatchInboundMessage(db, order());
      const accepted = dispatchInboundMessage(db, result('MSG000007'));

      expect(accepted).toMatchObject({ ok: true, outcome: 'result-collecting' });
      expect(rejectRows(db).filter((r) => r.reasonCode === 'BIND_ORDER_UNKNOWN')).toHaveLength(1);
    });
  });
});

describe('BIND_AMBIGUOUS：一对多归属', () => {
  it('正例：同一患者两张在途单 → 该码 + 候选记录 id 落审计', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order('MSG000001', PATIENT, 'ACC-EXAMPLE-001'));
      dispatchInboundMessage(db, order('MSG000009', PATIENT, 'ACC-EXAMPLE-002'));

      const rejected = dispatchInboundMessage(db, result('MSG000008'));
      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_AMBIGUOUS' });
      if (rejected.ok) return;
      expect(rejected.diagnosis.candidateRecordIds).toEqual([1, 2]);

      const rows = rejectRows(db);
      expect(rows).toHaveLength(1);
      const detail = detailOf(rows[0]!);
      expect(detail.candidateRecordIds).toEqual([1, 2]);
      expect(detail.mshControlId).toBe('MSG000008');
    });
  });

  it('反例：只剩一条在途单时绑定成功，不判歧义', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const accepted = dispatchInboundMessage(db, result());

      expect(accepted).toMatchObject({ ok: true, outcome: 'result-collecting' });
      expect(rejectRows(db).filter((r) => r.reasonCode === 'BIND_AMBIGUOUS')).toHaveLength(0);
    });
  });
});

describe('BIND_KEY_CONFLICT：键值冲突', () => {
  it('正例：检查号已挂在别的患者名下 → 该码 + 冲突键落审计', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const other = dispatchInboundMessage(db, order('MSG000009', OTHER_PATIENT, 'ACC-EXAMPLE-002'));
      if (!other.ok) return;
      db.prepare('UPDATE capture_record SET exam_no = ? WHERE id = ?').run(EXAM_NO, other.recordId!);

      const rejected = dispatchInboundMessage(db, result('MSG000006'));
      expect(rejected).toMatchObject({ ok: false, reasonCode: 'BIND_KEY_CONFLICT' });
      if (rejected.ok) return;
      // 回显的是**已被占用那条**记录的申请号（只回显申请号，不回显患者标识）
      expect(rejected.diagnosis.conflictingKey).toBe('ACC-EXAMPLE-002');

      const rows = rejectRows(db);
      expect(rows).toHaveLength(1);
      const detail = detailOf(rows[0]!);
      expect(detail.conflictingKey).toBe('ACC-EXAMPLE-002');
      expect(detail.mshControlId).toBe('MSG000006');
    });
  });

  it('反例：检查号空闲时绑定成功，不判冲突', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const outcome = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM_NO });

      expect(outcome.ok).toBe(true);
      expect(rejectRows(db).filter((r) => r.reasonCode === 'BIND_KEY_CONFLICT')).toHaveLength(0);
    });
  });
});

describe('BIND_TYPE_MISMATCH：占位检查号', () => {
  it('正例：拿未分配的占位检查号去绑定 → 校验与写入两处都给该码', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const created = db.prepare('SELECT exam_no AS examNo FROM capture_record WHERE id = 1').get() as { examNo: string };
      expect(created.examNo.startsWith('待分配:')).toBe(true);

      const provisional = validateBindKeys({ accessionNo: ACCESSION, patientId: PATIENT, examNo: created.examNo });
      expect(provisional.ok).toBe(false);
      if (provisional.ok) return;
      expect(provisional.reasonCode).toBe('BIND_TYPE_MISMATCH');
      expect(diagnoseBindReason(provisional).owner).toBe('信息科');

      const bound = bindThreeKeys(db, { accessionNo: ACCESSION, patientId: PATIENT, examNo: created.examNo });
      expect(bound.ok).toBe(false);
      if (bound.ok) return;
      expect(bound.reasonCode).toBe('BIND_TYPE_MISMATCH');
    });
  });

  it('反例：真实检查号通过形态校验', () => {
    expect(validateBindKeys({ accessionNo: ACCESSION, patientId: PATIENT, examNo: EXAM_NO })).toEqual({ ok: true });
  });
});

describe('按原因码聚合：看板与导出清单的数据源', () => {
  it('计数、占比、排序正确，未出现的码也出行（计数 0）', () => {
    withDb((db) => {
      // 1 次 BIND_ORDER_UNKNOWN：ORU 先于 ORM
      dispatchInboundMessage(db, result('MSG000007'));
      // 2 次 BIND_KEY_MISSING：申请已在途，但回传不带 PID-3
      dispatchInboundMessage(db, order());
      dispatchInboundMessage(db, result('MSG000003', null));
      dispatchInboundMessage(db, result('MSG000004', null));
      // 1 次 BIND_AMBIGUOUS：同一患者两张在途单
      dispatchInboundMessage(db, order('MSG000009', PATIENT, 'ACC-EXAMPLE-002'));
      dispatchInboundMessage(db, result('MSG000008'));
      // 1 次 BIND_KEY_CONFLICT：检查号已挂在别的患者名下
      const other = dispatchInboundMessage(db, order('MSG000010', OTHER_PATIENT, 'ACC-EXAMPLE-003'));
      if (!other.ok) throw new Error('前置订单建立失败');
      db.prepare('UPDATE capture_record SET exam_no = ? WHERE id = ?').run(EXAM_NO, other.recordId!);
      dispatchInboundMessage(db, result('MSG000006'));

      const summary = summarizeBindRejections(db);

      expect(summary).toHaveLength(5);
      expect(summary[0]).toMatchObject({ code: 'BIND_KEY_MISSING', count: 2, ratio: 0.4 });
      // 同为 1 次的三个码按码名升序排，顺序稳定可被看板直接依赖
      expect(summary[1]).toMatchObject({ code: 'BIND_AMBIGUOUS', count: 1, ratio: 0.2 });
      expect(summary[2]).toMatchObject({ code: 'BIND_KEY_CONFLICT', count: 1, ratio: 0.2 });
      expect(summary[3]).toMatchObject({ code: 'BIND_ORDER_UNKNOWN', count: 1, ratio: 0.2 });
      // 没触发过的码也要出行，信息科才不必猜「这个码今天到底有没有」
      expect(summary[4]).toMatchObject({ code: 'BIND_TYPE_MISMATCH', count: 0, ratio: 0, lastAt: null });

      const total = summary.reduce((sum, row) => sum + row.count, 0);
      expect(total).toBe(5);
      expect(Number(summary.reduce((sum, row) => sum + row.ratio, 0).toFixed(4))).toBe(1);
      // 每一行都带得动的中文说明与处理指引
      for (const row of summary) {
        expect(row.title).not.toBe('');
        expect(row.hint).not.toBe('');
        expect(row.owner).not.toBe('');
      }
      // 聚合只看拒收行：正常绑定 / 建记录行不得被算成拒收
      expect(total).toBe(rejectRows(db).length);
    });
  });

  it('空库时五行全 0，占比全 0，不抛错', () => {
    withDb((db) => {
      const summary = summarizeBindRejections(db);

      expect(summary).toHaveLength(5);
      expect(summary.every((row) => row.count === 0 && row.ratio === 0 && row.lastAt === null)).toBe(true);
    });
  });

  it('since 参数只统计该时间点之后的拒收（SQLite datetime 串与 ISO 串都能用）', () => {
    withDb((db) => {
      dispatchInboundMessage(db, result('MSG000007'));

      // 审计 created_at 落的是本地时间串，这里用一个明显在将来的时间点做上界
      const future = '2999-01-01 00:00:00';
      expect(summarizeBindRejections(db, { since: future })).toHaveLength(5);
      expect(summarizeBindRejections(db, { since: future }).every((row) => row.count === 0)).toBe(true);

      // ISO 串（含 T 与 Z）经 datetime() 归一后同样不把历史行算进来
      expect(summarizeBindRejections(db, { since: '2999-01-01T00:00:00Z' }).every((row) => row.count === 0)).toBe(true);
      // 不传 since 时照旧全量统计
      expect(summarizeBindRejections(db).find((r) => r.code === 'BIND_ORDER_UNKNOWN')?.count).toBe(1);
    });
  });

  it('非绑定类拒收（HL7_*）不混进绑定聚合', () => {
    withDb((db) => {
      dispatchInboundMessage(db, 'MSH|^~\\&|RIS|超声科|RIS|HOSP-A|20260101120000||BOGUS^X99|MSG009999|P|2.5');

      expect(rejectRows(db).some((r) => r.reasonCode?.startsWith('HL7_'))).toBe(true);
      expect(summarizeBindRejections(db).every((row) => row.count === 0)).toBe(true);
    });
  });
});

describe('隐私与不变量', () => {
  it('诊断与审计里不出现患者标识明文', () => {
    withDb((db) => {
      dispatchInboundMessage(db, order());
      const rejected = dispatchInboundMessage(db, result('MSG000003', 'PATIENT-EXAMPLE-999'));

      expect(JSON.stringify(rejected)).not.toContain('PATIENT-EXAMPLE-999');
      expect(JSON.stringify(rejectRows(db))).not.toContain('PATIENT-EXAMPLE-999');
      // 对端已占用只回显申请号，不回显患者标识
      const bound = bindThreeKeys(db, { accessionNo: 'ACC-NOT-EXIST', patientId: 'PATIENT-EXAMPLE-999', examNo: EXAM_NO });
      expect(bound.ok).toBe(false);
      if (bound.ok) return;
      expect(JSON.stringify(bound)).not.toContain('PATIENT-EXAMPLE-999');
    });
  });
});