/**
 * 三键实体绑定：申请号 ↔ 患者标识 ↔ 检查号。
 *
 * 超声科现场的三条接缝：
 * 1. RIS 用 **申请号** 下达医嘱（OBR-3），超声工作站回传时可能**还没给检查号**；
 * 2. 工作站偶尔把上一台机器的检查号带过来，和申请号对不上；
 * 3. RIS 重发医嘱未覆盖旧单，一个申请号下会挂两条采集记录。
 *
 * 三种情况都会让「这条 ORU 属于哪条申请」变得不确定。**一律拒收，绝不模糊匹配**：
 * 猜错一次，看板上就会把甲的图像挂到乙的检查上，出站还会把错的 ImagingStudy 推出去。
 * 所以本模块不抛异常，返回 `BindOutcome` 值对象，由入站层据此回一条负应答（ACK 保持
 * 连接不断），并把 `reasonCode` 写进看板「拒绝原因」一列。
 *
 * 隐私纪律：入参里的患者标识明文只在内存里参与一次掩码比对，**不落库、不进 detail、
 * 不进异常消息**；回显只给申请号 / 检查号这类非患者键。
 *
 * 掩码比对的固有局限（知情取舍）：`maskPatientId` 只留头 2 尾 2，**掩码相同不代表同一人**
 * （同姓同生日的门诊号会撞）。它只作「不是同一个患者」的粗筛：掩码不同必定不是同一人，
 * 可以直接拒；真正的同一性靠 `ux_capture_record_exam_no` 唯一索引兜底。
 */

import type { Db } from '../db/index.js';
import {
  attachExamNo,
  findRecordByExamNo,
  findRecordsByAccessionNo,
  getCaptureRecord,
  maskPatientId,
  type CaptureRecord,
  PROVISIONAL_EXAM_PREFIX,
} from './capture-record.js';
import { bindRejection, bindSuccess, type BindKeyName, type BindOutcome } from './errors.js';

export type { BindOutcome };

/** 三键的来源段位（看板提示「哪个字段对不上」用，不含患者可识别内容）。 */
const KEY_FIELDS: Readonly<Record<BindKeyName, string>> = {
  申请号: 'OBR-3',
  患者标识: 'PID-3',
  检查号: 'OBR-3(ORU)',
};

export interface BindThreeKeysInput {
  /** 申请号（RIS 下达的 OBR-3） */
  readonly accessionNo: string | null | undefined;
  /** 患者标识明文（PID-3）；仅在内存中参与掩码比对 */
  readonly patientId: string | null | undefined;
  /** 检查号（工作站回传的 OBR-3） */
  readonly examNo: string | null | undefined;
  /** ORU 的采集时间，绑定成功时一并落库 */
  readonly capturedAt?: string | null;
  /** 已知记录 id（看板「重新绑定」或 ORM 侧已建记录时给出）；给出则跳过申请号候选检索 */
  readonly recordId?: number | null;
}

function trimmed(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 缺键检查：三条键缺一即拒收，不做「少一条也能认」的降级。 */
function findMissingKeys(input: BindThreeKeysInput): BindKeyName[] {
  const missing: BindKeyName[] = [];
  if (trimmed(input.accessionNo) === '') missing.push('申请号');
  if (trimmed(input.patientId) === '') missing.push('患者标识');
  if (trimmed(input.examNo) === '') missing.push('检查号');
  return missing;
}

/**
 * 按申请号定位唯一候选记录。
 * 0 条 = RIS 从未下达过这条申请；多条 = 重发医嘱造成一对多，两种都拒。
 */
function resolveCandidate(db: Db, input: BindThreeKeysInput, accessionNo: string): { record: CaptureRecord } | BindOutcome {
  if (input.recordId !== undefined && input.recordId !== null) {
    const record = getCaptureRecord(db, input.recordId);
    if (record === null) {
      return bindRejection('BIND_ORDER_UNKNOWN', `申请号 ${accessionNo} 下找不到采集记录（记录 id=${input.recordId} 可能已被清理）`, {
        field: KEY_FIELDS.申请号,
      });
    }
    if (record.accessionNo !== accessionNo) {
      return bindRejection('BIND_KEY_CONFLICT', `申请号冲突：报文的申请号 ${accessionNo} 与记录 ${record.id} 上的 ${record.accessionNo} 不一致`, {
        field: KEY_FIELDS.申请号,
        conflictingKey: accessionNo,
      });
    }
    return { record };
  }

  const candidates = findRecordsByAccessionNo(db, accessionNo);
  if (candidates.length === 0) {
    return bindRejection('BIND_ORDER_UNKNOWN', `申请号 ${accessionNo} 在本节点没有对应的检查申请，请确认 RIS 是否已下达或消息顺序是否颠倒`, {
      field: KEY_FIELDS.申请号,
    });
  }
  if (candidates.length > 1) {
    const ids = candidates.map((c) => c.id);
    return bindRejection('BIND_AMBIGUOUS', `申请号 ${accessionNo} 下有 ${candidates.length} 条采集记录（RIS 重发医嘱未覆盖旧单），无法判定这条回传属于哪一次检查，已拒收`, {
      field: KEY_FIELDS.申请号,
      candidateRecordIds: ids,
    });
  }
  const only = candidates[0];
  if (only === undefined) {
    // candidates.length >= 1 已保证存在；此分支只为满足 noUncheckedIndexedAccess
    return bindRejection('BIND_ORDER_UNKNOWN', `申请号 ${accessionNo} 未定位到采集记录`, { field: KEY_FIELDS.申请号 });
  }
  return { record: only };
}

/**
 * 三键绑定主入口。返回 `BindOutcome`，**不抛异常**。
 *
 * 判定顺序固定为：缺键 → 键形态 → 定位申请 → 患者一致性 → 检查号占用 → 写入。
 * 每一步的拒绝都带 `reasonCode`，看板据此渲染「拒绝原因」，不写天书。
 */
export function bindThreeKeys(db: Db, input: BindThreeKeysInput): BindOutcome {
  const accessionNo = trimmed(input.accessionNo);
  const patientId = trimmed(input.patientId);
  const examNo = trimmed(input.examNo);

  const missingKeys = findMissingKeys(input);
  if (missingKeys.length > 0) {
    return bindRejection('BIND_KEY_MISSING', `三键不全，缺 ${missingKeys.join(' / ')}，已拒收（不做模糊匹配）`, {
      missingKeys,
      field: missingKeys.length === 1 ? KEY_FIELDS[missingKeys[0] as BindKeyName] : null,
    });
  }

  // 占位检查号（`待分配:` 前缀）说明这条记录还没拿到真实检查号，
  // 把它当真实检查号去绑定等于把占位值推给下游，必须挡住。
  if (examNo.startsWith(PROVISIONAL_EXAM_PREFIX)) {
    return bindRejection('BIND_TYPE_MISMATCH', '检查号仍是未分配的占位值，不能作为绑定依据，已拒收', {
      field: KEY_FIELDS.检查号,
      conflictingKey: examNo,
    });
  }

  const resolved = resolveCandidate(db, input, accessionNo);
  if (!('record' in resolved)) return resolved;
  const record = resolved.record;

  // 患者一致性：掩码不同必定不是同一个人（同一性另有唯一索引兜底）。
  const expectedMask = maskPatientId(patientId);
  if (record.patientIdMasked !== expectedMask) {
    return bindRejection('BIND_KEY_CONFLICT', `患者标识与申请号 ${accessionNo} 对不上，回传可能串了台，请人工核对后重采`, {
      field: KEY_FIELDS.患者标识,
      conflictingKey: accessionNo,
    });
  }

  // 检查号占用：已被别的记录拿着 = 两条申请抢同一个检查号。
  const occupied = findRecordByExamNo(db, examNo);
  if (occupied !== null && occupied.id !== record.id) {
    return bindRejection('BIND_KEY_CONFLICT', `检查号 ${examNo} 已挂在记录 ${occupied.id} 上，不能再绑定到 ${accessionNo}`, {
      field: KEY_FIELDS.检查号,
      conflictingKey: examNo,
    });
  }

  // 已经绑在同一条记录上 = 重复回传，不产生新写入（幂等层的第二道保险）。
  if (record.examNo === examNo) {
    return bindSuccess({ recordId: record.id, examNo, accessionNo: record.accessionNo, newlyBound: false });
  }

  const written = attachExamNo(db, { recordId: record.id, examNo, capturedAt: input.capturedAt ?? null });
  if (!written) {
    return bindRejection('BIND_KEY_CONFLICT', `检查号 ${examNo} 写入时被其他记录抢占，本次绑定未落库`, {
      field: KEY_FIELDS.检查号,
      conflictingKey: examNo,
    });
  }
  return bindSuccess({ recordId: record.id, examNo, accessionNo: record.accessionNo, newlyBound: true });
}

/** 只做缺键与形态校验，不落库（入站层在认领幂等键之前先过一道，避免脏报文占坑）。 */
export function validateBindKeys(input: BindThreeKeysInput): { ok: true } | Extract<BindOutcome, { ok: false }> {
  const missingKeys = findMissingKeys(input);
  if (missingKeys.length > 0) {
    return bindRejection('BIND_KEY_MISSING', `三键不全，缺 ${missingKeys.join(' / ')}，已拒收（不做模糊匹配）`, {
      missingKeys,
      field: missingKeys.length === 1 ? KEY_FIELDS[missingKeys[0] as BindKeyName] : null,
    });
  }
  const examNo = trimmed(input.examNo);
  if (examNo.startsWith(PROVISIONAL_EXAM_PREFIX)) {
    return bindRejection('BIND_TYPE_MISMATCH', '检查号仍是未分配的占位值，不能作为绑定依据，已拒收', {
      field: KEY_FIELDS.检查号,
      conflictingKey: examNo,
    });
  }
  return { ok: true };
}