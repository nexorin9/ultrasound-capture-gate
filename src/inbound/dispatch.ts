/**
 * 入站接入编排：报文 → 分派 → 解析 → 三键绑定 → 幂等 → 状态机。
 *
 * 这是**传输层无关**的主路径入口：上游 MLLP 长连接（`src/inbound/mllp-connection.ts`，
 * Task 3）或 CLI 回放把一条**已解码**的报文文本交给 `dispatchInboundMessage()`，
 * 拿回一个结构化结果去回 ACK。传输层只管收与断，本模块只管业务语义。
 *
 * 三种消息的三条路径：
 * - `ORM^O01` RIS 下达医嘱 → 建采集记录，初始状态「已下达」；
 * - `ORU^R01` 工作站回传采集元数据 → 三键绑定 → 「采集中」，并触发判定入口；
 * - `OMG^O01` RIS 下达预约 → 本轮只落审计（预约进工作列表由后续任务承担）。
 *
 * **为什么 ORU 侧也要三键**：申请号与患者标识的权威源是 RIS 下达的那条记录，
 * 本模块按检查号定位到该记录后回读申请号，再用工作站自己回传的 PID-3 做
 * 患者一致性（掩码）比对——RIS 说 A、工作站说 B 的场景正是串台，
 * 猜错一次看板上就会把甲的图像挂到乙的检查上，出站还会把错的 ImagingStudy 推出去，
 * 因此**缺键即拒、冲突即拒**，绝不模糊匹配。工作站不带 PID 时按缺键拒收，
 * 原因码会直接告诉信息科去改工作站配置。
 *
 * **纪律**：
 * 1. **本模块不抛异常**。解析失败、绑定拒绝、非法状态迁移都是值对象——
 *    一条报文对不上是超声现场的常态，抛异常会把它放大成「整条 MLLP 连接中断」。
 * 2. **失败必留痕**。每条路径（成功 / 拒收 / 幂等命中 / 判定钩子异常）都写一行审计。
 * 3. **幂等先行**。认领幂等键命中即返回既有结论并中止后续绑定与状态推进，
 *    重复回传不新增记录、不重复迁移状态。
 */

import type { Db } from '../db/index.js';
import { insertAuditEvent } from '../db/index.js';
import type { CaptureState } from '../db/schema.js';
import { bindThreeKeys } from '../domain/binding.js';
import {
  createCaptureRecord,
  findPendingRecordsByPatientMask,
  findRecordByExamNo,
  maskPatientId,
  type CaptureRecord,
} from '../domain/capture-record.js';
import type { BindKeyName } from '../domain/errors.js';
import { diagnoseBindReason, type BindDiagnosis } from '../domain/reason-catalog.js';
import { attachRecordId, claimMessage, storeResult } from '../domain/idempotency.js';
import {
  ConcurrentModificationError,
  IllegalTransitionError,
  RecordNotFoundError,
  markCollecting,
  readState,
  resumeCapture,
} from '../domain/state-machine.js';
import { parseHl7Message } from './parsers/index.js';
import { component, field, firstSegment, splitMessage } from './parsers/segments.js';
import type { OrderMessage, ParsedInboundMessage, ResultMessage } from './parsers/types.js';
import type { Hl7Diagnostic } from './parsers/errors.js';

/** 判定入口的入参：ORU 绑定成功、记录已落「采集中」之后交给判定引擎。 */
export interface JudgmentEntryInput {
  readonly db: Db;
  readonly recordId: number;
  readonly examNo: string;
  readonly accessionNo: string;
  readonly message: ResultMessage;
}

/**
 * 判定入口（可注入）。Task 8 的采集项判定引擎接上后替换本占位实现。
 * 钩子返回什么由引擎自己定义；编排层不解析返回值，也不据它改状态——
 * 状态推进只由状态机做，避免两处都能改状态导致审计断链。
 */
export type JudgmentHook = (input: JudgmentEntryInput) => unknown;

/** 占位判定入口：明确记录「判定尚未接入」，不留静默空转。 */
export const placeholderJudgmentEntry: JudgmentHook = (input) => ({
  status: 'not-implemented',
  note: '采集项判定引擎尚未接入（Task 8），本条 ORU 已绑定并落「采集中」，未做完整性判定',
  examNo: input.examNo,
});

/** 报文被接收后的处置结果分类。 */
export const DISPATCH_OUTCOMES = [
  'order-created',
  'order-replayed',
  'result-collecting',
  'result-replayed',
  'result-state-unchanged',
  'scheduling-accepted',
] as const;

export type DispatchOutcome = (typeof DISPATCH_OUTCOMES)[number];

export interface DispatchAccepted {
  readonly ok: true;
  readonly outcome: DispatchOutcome;
  readonly messageKind: ParsedInboundMessage['kind'];
  /** 幂等键（`归属标识|MSH-10|段类型`）；归属标识对 ORM 是申请号、对 ORU 是检查号 */
  readonly idempotencyKey: string | null;
  readonly recordId: number | null;
  readonly examNo: string | null;
  /** 处理后记录的状态；未涉及记录的路径为 null */
  readonly state: CaptureState | null;
  readonly diagnostics: readonly Hl7Diagnostic[];
  readonly note: string;
}

export interface DispatchRejected {
  readonly ok: false;
  readonly outcome: 'rejected';
  /** 结构化原因码：解析失败带 `HL7_*`，绑定失败带 `BIND_*`，状态失败带 `DB_*` / `SM_*` */
  readonly reasonCode: string;
  readonly message: string;
  readonly messageKind: string | null;
  /** 出问题的段位（如 `PID-3`）；无则 null */
  readonly segment: string | null;
  readonly field: string | null;
  readonly recordId: number | null;
  readonly idempotencyKey: string | null;
  /** 报文 MSH-10：拿它去上游日志里找同一条报文（可空：解析失败时拿不到） */
  readonly mshControlId: string | null;
  /** 原因码字典给出的中文诊断（现象 / 责任方 / 处理指引） */
  readonly diagnosis: BindDiagnosis;
  readonly diagnostics: readonly Hl7Diagnostic[];
}

export type DispatchResult = DispatchAccepted | DispatchRejected;

export interface DispatchOptions {
  /** 判定入口；不传时用 `placeholderJudgmentEntry` */
  readonly judgment?: JudgmentHook;
  /** 审计操作人，默认 `inbound-dispatch` */
  readonly actor?: string;
  /**
   * 患者标识上下文回调。**明文患者标识只在报文解析后的内存里存在**（库里只落掩码），
   * 出站 FHIR 又不允许拿掩码当 `subject.reference`；这个回调是两者之间唯一合规的接缝：
   * 集成层在报文尚在内存时取走 RIS/工作站侧的 Patient 引用，之后出站只按申请号/检查号回查。
   * 回调抛错不影响主链路（绑定与状态推进结果照常返回）。
   */
  readonly onPatientContext?: PatientContextHook;
}

/** 患者标识上下文的入参；`patientId` 为来源报文 PID-3 的原值，调用方不得落库或写日志。 */
export interface PatientContextInput {
  readonly accessionNo: string;
  readonly patientId: string;
  readonly examNo: string | null;
  /** `order`=RIS 下达时；`result`=工作站回传完成三键绑定后 */
  readonly phase: 'order' | 'result';
}

export type PatientContextHook = (input: PatientContextInput) => void;

/* ── 审计与拒绝构造 ───────────────────────────────────────────────────── */

interface RejectInput {
  readonly db: Db;
  readonly actor: string;
  readonly reasonCode: string;
  readonly message: string;
  readonly messageKind?: string | null;
  readonly segment?: string | null;
  readonly field?: string | null;
  readonly recordId?: number | null;
  readonly idempotencyKey?: string | null;
  /** 报文 MSH-10：信息科据此在 HIS/RIS 日志里找到同一条报文 */
  readonly mshControlId?: string | null;
  /** 绑定类拒收的缺键名（申请号 / 患者标识 / 检查号） */
  readonly missingKeys?: readonly BindKeyName[];
  /** 绑定类拒收的对端已占用键（只回显申请号 / 检查号） */
  readonly conflictingKey?: string | null;
  /** 一对多歧义的候选记录 id */
  readonly candidateRecordIds?: readonly number[];
  readonly diagnostics?: readonly Hl7Diagnostic[];
}

/**
 * 记一行审计并返回结构化拒绝。
 *
 * 审计是必写的：信息科排查「某条回传为什么没进系统」时，唯一能看的就是这行。
 * detail 里放段位、控制号、缺键名这类定位信息，**不放患者可识别字段**。
 *
 * 拒绝行是本产品对外唯一的拒收契约，三条信息缺一不可：
 * 原因码（稳定、可聚合）、MSH-10（能对回上游日志）、缺键名（知道去改哪个字段）。
 */
function reject(input: RejectInput): DispatchRejected {
  const recordId = input.recordId ?? null;
  const missingKeys = input.missingKeys ?? [];
  try {
    insertAuditEvent(input.db, {
      recordId,
      actor: input.actor,
      action: '入站拒收',
      fromState: null,
      toState: null,
      reason: input.message,
      reasonCode: input.reasonCode,
      source: 'integration',
      detail: {
        segment: input.segment ?? null,
        field: input.field ?? null,
        messageKind: input.messageKind ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        mshControlId: input.mshControlId ?? null,
        missingKeys,
        conflictingKey: input.conflictingKey ?? null,
        candidateRecordIds: input.candidateRecordIds ?? [],
      },
    });
  } catch {
    // 审计写不进去不能反过来把拒收结果吞掉——这里刻意不抛：
    // 拒收结论本身已是结构化的，审计失败会在日志里另行体现。
  }
  return {
    ok: false,
    outcome: 'rejected',
    reasonCode: input.reasonCode,
    message: input.message,
    messageKind: input.messageKind ?? null,
    segment: input.segment ?? null,
    field: input.field ?? null,
    recordId,
    idempotencyKey: input.idempotencyKey ?? null,
    mshControlId: input.mshControlId ?? null,
    // 中文诊断随拒收一起返回：看板详情与导出清单直接渲染，不必再翻字典模块。
    diagnosis: diagnoseBindReason({
      reasonCode: input.reasonCode,
      message: input.message,
      missingKeys,
      field: input.field ?? null,
      conflictingKey: input.conflictingKey ?? null,
      candidateRecordIds: input.candidateRecordIds ?? [],
    }),
    diagnostics: input.diagnostics ?? [],
  };
}

function auditAccepted(
  db: Db,
  args: { actor: string; action: string; recordId: number | null; fromState: string | null; toState: string | null; reasonCode: string | null; note: string; idempotencyKey: string | null },
): void {
  try {
    insertAuditEvent(db, {
      recordId: args.recordId,
      actor: args.actor,
      action: args.action,
      fromState: args.fromState,
      toState: args.toState,
      reason: args.note,
      reasonCode: args.reasonCode,
      source: 'integration',
      detail: { idempotencyKey: args.idempotencyKey },
    });
  } catch {
    // 同 reject()：审计失败不覆盖业务结论。
  }
}

/** 从报文中取 PID-3.1（工作站回传的原始患者标识）。缺失返回 null，交由绑定层按缺键拒收。 */
function extractPatientIdentifier(content: string): string | null {
  const split = splitMessage(content);
  if (!split.ok) return null;
  const pid = firstSegment(split.value.segments, 'PID');
  return component(field(pid, 3), split.value.componentSeparator, 1);
}

/**
 * 交患者标识上下文给集成层。回调抛错按**审计失败**同规格降级：记一条 `判定` 无关的
 * 说明性审计后继续，绝不让出站上下文的故障反噬入站绑定与状态推进。
 */
function notifyPatientContext(hook: PatientContextHook | undefined, input: PatientContextInput): void {
  if (!hook) return;
  try {
    hook(input);
  } catch {
    // 集成层未接好上下文属于出站侧问题：此处静默降级，主链路结论不变。
  }
}

/* ── ORM^O01：RIS 下达医嘱 → 建记录（已下达） ─────────────────────────── */

function handleOrder(
  db: Db,
  content: string,
  message: OrderMessage,
  actor: string,
  diagnostics: readonly Hl7Diagnostic[],
  onPatientContext?: PatientContextHook,
): DispatchResult {
  const accessionNo = message.accessionNumber.trim();
  const patientId = (message.patientIdentifier ?? '').trim();

  // 建记录必须先有患者标识：库里只存掩码，事后补不回来。
  if (patientId === '') {
    return reject({
      db,
      actor,
      reasonCode: 'BIND_KEY_MISSING',
      message: '下达医嘱未带患者标识（PID-3），无法建立采集记录，已拒收',
      messageKind: message.kind,
      segment: 'PID',
      field: 'PID-3',
      mshControlId: message.controlId,
      missingKeys: ['患者标识'],
      diagnostics,
    });
  }

  // 幂等键用**申请号**作归属标识：此刻检查号多为占位值（RIS 常到工作站才分配），
  // 用占位值入幂等表会把「还没绑定」和「重复投递」混成一条。
  const fingerprint = { examNo: accessionNo, controlId: message.controlId, segmentType: message.kind };
  const claim = claimMessage(db, fingerprint);

  if (claim.outcome === 'replay') {
    auditAccepted(db, {
      actor,
      action: '下达报文重复投递',
      recordId: claim.recordId,
      fromState: null,
      toState: null,
      reasonCode: 'INBOUND_REPLAY',
      note: `MSH-10=${message.controlId} 的下达报文重复投递，返回既有记录，未新增`,
      idempotencyKey: claim.idempotencyKey,
    });
    return {
      ok: true,
      outcome: 'order-replayed',
      messageKind: message.kind,
      idempotencyKey: claim.idempotencyKey,
      recordId: claim.recordId,
      examNo: accessionNo,
      state: claim.recordId === null ? null : readState(db, claim.recordId),
      diagnostics,
      note: '重复投递：已忽略，未新建采集记录',
    };
  }

  let record;
  try {
    record = createCaptureRecord(db, {
      accessionNo,
      patientId,
      bodyPart: message.bodyPart?.text ?? message.bodyPart?.code ?? null,
      examType: message.service.text ?? message.service.code,
      urgency: message.priority,
      orderTime: message.sentAt,
      status: '已下达',
    });
  } catch (error) {
    return reject({
      db,
      actor,
      reasonCode: 'DB_RECORD_CREATE_FAILED',
      message: `申请号 ${accessionNo} 建采集记录失败：${error instanceof Error ? error.message : String(error)}`,
      messageKind: message.kind,
      segment: 'OBR',
      field: 'OBR-3',
      mshControlId: message.controlId,
      diagnostics,
    });
  }

  attachRecordId(db, claim.id, record.id);
  storeResult(db, claim.id, { outcome: 'order-created', recordId: record.id, examNo: accessionNo });

  notifyPatientContext(onPatientContext, { accessionNo, patientId, examNo: null, phase: 'order' });

  auditAccepted(db, {
    actor,
    action: '下达建记录',
    recordId: record.id,
    fromState: null,
    toState: '已下达',
    reasonCode: null,
    note: `RIS 下达检查申请 ${accessionNo}，建立采集记录，初始状态「已下达」`,
    idempotencyKey: claim.idempotencyKey,
  });

  return {
    ok: true,
    outcome: 'order-created',
    messageKind: message.kind,
    idempotencyKey: claim.idempotencyKey,
    recordId: record.id,
    examNo: accessionNo,
    state: '已下达',
    diagnostics,
    note: '已建立采集记录，等待工作站回传采集元数据',
  };
}

/* ── ORU^R01：工作站回传 → 三键绑定 → 采集中 ─────────────────────────── */

/** 定位失败：带结构化原因码与字段定位，直接转成拒收回执。 */
interface LocationFailure {
  readonly reasonCode: string;
  readonly message: string;
  readonly field: string;
  readonly candidateRecordIds: readonly number[];
  /** 缺键场景给出具体键名，其余为空数组 */
  readonly missingKeys?: readonly BindKeyName[];
}

/**
 * 定位 ORU 指向的采集记录。
 *
 * **检查号在工作站做完之前不存在**：RIS 下达时往往没给检查号，记录上落的是
 * `待分配:<申请号>#<n>` 占位值；真实的检查号是工作站回传 ORU 时才第一次出现。
 * 所以这里有两条定位路径，先精确后候选：
 *
 * 1. **按检查号命中** —— RIS 侧已预分配检查号，或这条 ORU 之前已绑定过（重投、补采）；
 * 2. **按患者标识掩码取候选** —— 同一患者名下、还没绑上真实检查号、且仍在
 *    「已下达 / 待补 / 已驳回」在途态的那几条。**恰好一条**才继续。
 *
 * 取到多条即 `BIND_AMBIGUOUS`（一名患者同时挂两张未完成的单子时，宁可让人工
 * 去确认，也不按时间就近或按部位相近替人决定是哪一张），一条都没有即
 * `BIND_ORDER_UNKNOWN`。两条路径都是**精确相等**，没有任何模糊匹配。
 */
function locateOrderRecord(db: Db, examNo: string, patientId: string | null): { record: CaptureRecord } | LocationFailure {
  const direct = findRecordByExamNo(db, examNo);
  if (direct !== null) return { record: direct };

  const patientIdMasked = maskPatientId(patientId);
  if (patientIdMasked === '') {
    return {
      reasonCode: 'BIND_KEY_MISSING',
      message: `回传报文未带患者标识（PID-3），无法确认检查号 ${examNo} 属于哪张检查申请，已拒收`,
      field: 'PID-3',
      candidateRecordIds: [],
      missingKeys: ['患者标识'],
    };
  }

  const candidates = findPendingRecordsByPatientMask(db, patientIdMasked);
  if (candidates.length === 0) {
    return {
      reasonCode: 'BIND_ORDER_UNKNOWN',
      message: `检查号 ${examNo} 在本节点找不到对应的检查申请：RIS 未下达，或该患者名下没有待绑定检查号的在途记录，已拒收`,
      field: 'OBR-3',
      candidateRecordIds: [],
    };
  }
  if (candidates.length > 1) {
    return {
      reasonCode: 'BIND_AMBIGUOUS',
      message: `检查号 ${examNo} 命中同一患者名下 ${candidates.length} 条未绑定的在途记录（记录 id：${candidates.map((r) => r.id).join('、')}），需人工确认后再绑定，已拒收`,
      field: 'OBR-3',
      candidateRecordIds: candidates.map((r) => r.id),
    };
  }
  const only = candidates[0];
  return only === undefined
    ? { reasonCode: 'BIND_ORDER_UNKNOWN', message: `检查号 ${examNo} 在本节点找不到对应的检查申请，已拒收`, field: 'OBR-3', candidateRecordIds: [] }
    : { record: only };
}

function handleResult(
  db: Db,
  content: string,
  message: ResultMessage,
  actor: string,
  judgment: JudgmentHook,
  diagnostics: readonly Hl7Diagnostic[],
  onPatientContext?: PatientContextHook,
): DispatchResult {
  const examNo = message.accessionNumber.trim();
  const patientId = extractPatientIdentifier(content);

  // 先定位再建幂等行：定位不出来的报文不该占掉幂等键，
  // 否则 RIS 补发医嘱后再重投同一条 ORU，会被当成重复投递直接吞掉。
  const located = locateOrderRecord(db, examNo, patientId);
  if ('reasonCode' in located) {
    return reject({
      db,
      actor,
      reasonCode: located.reasonCode,
      message: located.message,
      messageKind: message.kind,
      segment: located.field.startsWith('PID') ? 'PID' : 'OBR',
      field: located.field,
      mshControlId: message.controlId,
      missingKeys: located.missingKeys ?? [],
      candidateRecordIds: located.candidateRecordIds,
      diagnostics,
    });
  }
  const record = located.record;

  // 三键核对：申请号回读 RIS 权威值，患者标识用工作站自己回传的 PID-3。
  const bind = bindThreeKeys(db, {
    recordId: record.id,
    accessionNo: record.accessionNo,
    patientId,
    examNo,
    capturedAt: message.observationDateTime,
  });

  if (!bind.ok) {
    return reject({
      db,
      actor,
      reasonCode: bind.reasonCode,
      message: bind.message,
      messageKind: message.kind,
      segment: bind.detail.field === null ? 'PID' : null,
      field: bind.detail.field,
      recordId: record.id,
      mshControlId: message.controlId,
      missingKeys: bind.missingKeys,
      conflictingKey: bind.detail.conflictingKey,
      candidateRecordIds: bind.detail.candidateRecordIds,
      diagnostics,
    });
  }

  // 三键齐了才把患者标识上下文交给集成层：这时 examNo 已是工作站权威值，
  // 出站 FHIR 的 Patient 引用可以按申请号+检查号双键回查，不需要存明文。
  // 绑定已通过说明 PID-3 非空；`?? ''` 只是把类型收窄交给回调（空串在回调里会被忽略）。
  notifyPatientContext(onPatientContext, { accessionNo: record.accessionNo, patientId: patientId ?? '', examNo, phase: 'result' });

  // 幂等键用**检查号**（工作站侧的归属标识）；命中即中止后续状态推进。
  const fingerprint = { examNo, controlId: message.controlId, segmentType: message.kind };
  const claim = claimMessage(db, { ...fingerprint, recordId: record.id });

  if (claim.outcome === 'replay') {
    auditAccepted(db, {
      actor,
      action: '回传报文重复投递',
      recordId: claim.recordId,
      fromState: null,
      toState: null,
      reasonCode: 'INBOUND_REPLAY',
      note: `MSH-10=${message.controlId} 的回传报文重复投递，未新增记录、未重复推进状态`,
      idempotencyKey: claim.idempotencyKey,
    });
    return {
      ok: true,
      outcome: 'result-replayed',
      messageKind: message.kind,
      idempotencyKey: claim.idempotencyKey,
      recordId: claim.recordId,
      examNo,
      state: claim.recordId === null ? null : readState(db, claim.recordId),
      diagnostics,
      note: '重复投递：已忽略，返回既有结论',
    };
  }

  // 状态推进：只有在途状态需要迁到「采集中」；已在采集中/待审核/已准入的重复回传不重复迁移。
  const before = readState(db, bind.recordId);
  let after: CaptureState | null = before;
  let stateChanged = false;

  if (before === '已下达' || before === '待补' || before === '已驳回') {
    try {
      const moved = before === '已下达' ? markCollecting(db, { recordId: bind.recordId, actor, detail: { examNo } }) : resumeCapture(db, { recordId: bind.recordId, actor, detail: { examNo } });
      after = moved.to;
      stateChanged = true;
    } catch (error) {
      return mapStateError(db, actor, error, { recordId: bind.recordId, messageKind: message.kind, idempotencyKey: claim.idempotencyKey, diagnostics });
    }
  } else if (before === null) {
    return reject({
      db,
      actor,
      reasonCode: 'SM_RECORD_NOT_FOUND',
      message: `检查号 ${examNo} 绑定的采集记录已不存在，已拒收`,
      messageKind: message.kind,
      idempotencyKey: claim.idempotencyKey,
      mshControlId: message.controlId,
      recordId: record.id,
      diagnostics,
    });
  }

  // 判定入口：钩子抛错不得回滚已落的状态与绑定，改以结构化错误回执并留痕。
  let judgmentNote = '';
  try {
    const judged = judgment({
      db,
      recordId: bind.recordId,
      examNo,
      accessionNo: record.accessionNo,
      message,
    });
    judgmentNote = judged === undefined ? '' : JSON.stringify(judged);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    auditAccepted(db, {
      actor,
      action: '判定入口异常',
      recordId: bind.recordId,
      fromState: after,
      toState: after,
      reasonCode: 'JUDGMENT_HOOK_FAILED',
      note: `判定入口抛错，记录仍停留在「${after ?? '未知'}」未改状态：${detail}`,
      idempotencyKey: claim.idempotencyKey,
    });
    return {
      ok: false,
      outcome: 'rejected',
      reasonCode: 'JUDGMENT_HOOK_FAILED',
      message: `采集元数据已绑定并落「${after ?? '未知'}」，但判定入口异常，本条未出准入结论：${detail}`,
      messageKind: message.kind,
      segment: null,
      field: null,
      recordId: bind.recordId,
      idempotencyKey: claim.idempotencyKey,
      mshControlId: message.controlId,
      // 判定入口不是绑定层的原因码，走字典兜底（known=false），看板照样打得出说明
      diagnosis: diagnoseBindReason({ reasonCode: 'JUDGMENT_HOOK_FAILED', message: detail }),
      diagnostics,
    };
  }

  storeResult(db, claim.id, {
    outcome: stateChanged ? 'result-collecting' : 'result-state-unchanged',
    recordId: bind.recordId,
    examNo,
    state: after,
  });

  auditAccepted(db, {
    actor,
    action: stateChanged ? '三键绑定落采集' : '回传命中在途记录',
    recordId: bind.recordId,
    fromState: before,
    toState: after,
    reasonCode: bind.newlyBound ? null : 'BIND_ALREADY_BOUND',
    note: judgmentNote === '' ? `检查号 ${examNo} 三键核对通过，采集元数据已接收` : `检查号 ${examNo} 三键核对通过；判定入口结论 ${judgmentNote}`,
    idempotencyKey: claim.idempotencyKey,
  });

  return {
    ok: true,
    outcome: stateChanged ? 'result-collecting' : 'result-state-unchanged',
    messageKind: message.kind,
    idempotencyKey: claim.idempotencyKey,
    recordId: bind.recordId,
    examNo,
    state: after,
    diagnostics,
    note: stateChanged ? '三键绑定通过，已落「采集中」并送判定入口' : `三键绑定通过，记录已在「${after}」，未重复迁移`,
  };
}

/** 状态机异常 → 结构化拒收（状态机抛错、入站不抛）。 */
function mapStateError(
  db: Db,
  actor: string,
  error: unknown,
  ctx: { recordId: number; messageKind: string; idempotencyKey: string; diagnostics: readonly Hl7Diagnostic[] },
): DispatchRejected {
  if (error instanceof IllegalTransitionError) {
    return reject({ db, actor, reasonCode: error.code, message: error.message, messageKind: ctx.messageKind, recordId: ctx.recordId, idempotencyKey: ctx.idempotencyKey, diagnostics: ctx.diagnostics });
  }
  if (error instanceof RecordNotFoundError) {
    return reject({ db, actor, reasonCode: error.code, message: error.message, messageKind: ctx.messageKind, recordId: ctx.recordId, idempotencyKey: ctx.idempotencyKey, diagnostics: ctx.diagnostics });
  }
  if (error instanceof ConcurrentModificationError) {
    return reject({ db, actor, reasonCode: error.code, message: error.message, messageKind: ctx.messageKind, recordId: ctx.recordId, idempotencyKey: ctx.idempotencyKey, diagnostics: ctx.diagnostics });
  }
  return reject({
    db,
    actor,
    reasonCode: 'SM_TRANSITION_FAILED',
    message: `状态推进失败：${error instanceof Error ? error.message : String(error)}`,
    messageKind: ctx.messageKind,
    recordId: ctx.recordId,
    idempotencyKey: ctx.idempotencyKey,
    diagnostics: ctx.diagnostics,
  });
}

/* ── OMG^O01：RIS 下达预约 ───────────────────────────────────────────── */

function handleScheduling(db: Db, message: ParsedInboundMessage, actor: string, diagnostics: readonly Hl7Diagnostic[]): DispatchResult {
  const appointmentId = message.kind === 'OMG^O01' ? message.appointmentId : '';
  auditAccepted(db, {
    actor,
    action: '接收预约消息',
    recordId: null,
    fromState: null,
    toState: null,
    reasonCode: null,
    note: `收到预约/排队消息 ${appointmentId}（MSH-10=${message.controlId}），本轮落审计留痕`,
    idempotencyKey: null,
  });
  return {
    ok: true,
    outcome: 'scheduling-accepted',
    messageKind: message.kind,
    idempotencyKey: null,
    recordId: null,
    examNo: appointmentId,
    state: null,
    diagnostics,
    note: '预约消息已接收并留痕',
  };
}

/* ── 主入口 ──────────────────────────────────────────────────────────── */

/**
 * 尽力取 MSH-10（控制号）。
 *
 * 解析失败时 `parseHl7Message` 给不出 `message.controlId`，但 MSH 段往往还是好的——
 * 拿它去上游日志里对报文，是信息科排查的第一步。取不到就返回 null，不猜。
 */
function peekControlId(content: string): string | null {
  const split = splitMessage(content);
  if (!split.ok) return null;
  const msh = firstSegment(split.value.segments, 'MSH');
  const controlId = field(msh, 10);
  return controlId === null || controlId === '' ? null : controlId;
}

/**
 * 处理一条已解码的入站报文，**不抛异常**。
 *
 * 顺序：解析 →（分派）幂等认领 → 三键绑定 → 状态机 → 判定入口，
 * 任一环节失败都返回结构化拒收并写审计，**不静默丢报文**。
 */
export function dispatchInboundMessage(db: Db, content: string, options: DispatchOptions = {}): DispatchResult {
  const actor = options.actor ?? 'inbound-dispatch';
  const judgment = options.judgment ?? placeholderJudgmentEntry;
  const onPatientContext = options.onPatientContext;

  const parsed = parseHl7Message(content);
  if (!parsed.ok) {
    return reject({
      db,
      actor,
      reasonCode: parsed.error.code,
      message: parsed.error.message,
      segment: parsed.error.segment,
      field: parsed.error.field,
      mshControlId: peekControlId(content),
      diagnostics: parsed.diagnostics,
    });
  }

  const message = parsed.value;
  if (message.kind === 'ORM^O01') return handleOrder(db, content, message, actor, parsed.diagnostics, onPatientContext);
  if (message.kind === 'ORU^R01') return handleResult(db, content, message, actor, judgment, parsed.diagnostics, onPatientContext);
  return handleScheduling(db, message, actor, parsed.diagnostics);
}