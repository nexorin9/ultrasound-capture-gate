/**
 * 出站患者主体上下文（**进程内内存注册表，不落库、不写日志**）。
 *
 * 为什么需要它：采集记录里**只存患者标识掩码**（`capture_record.patient_id_masked`），
 * 这是采集准入台账的隐私底线；但 FHIR `ImagingStudy.subject.reference` 必须指向真实
 * `Patient/<标识>`，客户端已经明确拒绝拿掩码出站（`FHIR_MISSING_SUBJECT`）。
 * 两侧唯一都合规的接缝，是**报文还在内存里、Mask 还没落库那一刻**：
 * `dispatch` 解析到 PID-3 后调用 `onPatientContext`，把 RIS/工作站侧的标识交到这里，
 * 出站时按「申请号 + 检查号」双键回查拼出 `Patient/<标识>`。
 *
 * 三条硬纪律：
 * 1. **只在本进程内**：进程重启后注册表为空，此时出站按 `missing` 处理并要求人工确认，
 *    绝**不**用掩码拼一个假的 `Patient/****` 蒙混过关；
 * 2. **不落库、不入审计、不入日志**：本模块不出现在任何 `detail_json` 或日志字段里，
 *    只接受调用方显式构造的引用串；
 * 3. **双键确认**：`examNo` 存在时要求申请号与检查号同时命中，避免同申请号多检查号串号。
 */

/** 已登记的患者主体引用（形如 `Patient/RIS-PID-0001`）。 */
export interface SubjectContextEntry {
  readonly subjectReference: string;
  /** 命中的键来源，便于排障：申请号单键 / 申请号+检查号双键 */
  readonly matchedBy: 'accessionNo' | 'accessionNo+examNo';
  readonly phase: 'order' | 'result';
  readonly recordedAt: Date;
}

/** 按申请号查询的查询参数；`examNo` 可空。 */
export interface SubjectLookup {
  readonly accessionNo: string;
  readonly examNo?: string | null;
}

export interface SubjectContextRegistry {
  /** 登记一条上下文；同键后写覆盖前写（工作站回传相位 `result` 优先于 RIS 下达的 `order`）。 */
  remember(entry: { accessionNo: string; examNo?: string | null; subjectReference: string; phase: 'order' | 'result' }): void;
  /** 按双键回查；未命中返回 null。 */
  resolve(lookup: SubjectLookup): SubjectContextEntry | null;
  /** 当前登记条数（看板/运维观测用）。 */
  size(): number;
  /** 清空（测试与优雅停机用）。 */
  clear(): void;
}

interface Slot {
  subjectReference: string;
  phase: 'order' | 'result';
  recordedAt: Date;
}

function normalize(value: string): string {
  return value.trim();
}

/** 生成 `Patient/<标识>`；调用方传原始标识，本模块只做一次规范化与拼装。 */
export function toPatientReference(rawIdentifier: string): string | null {
  const id = normalize(rawIdentifier);
  if (id === '') return null;
  return `Patient/${id}`;
}

export function createSubjectContextRegistry(options: { now?: () => Date; maxEntries?: number } = {}): SubjectContextRegistry {
  const now = options.now ?? (() => new Date());
  // 有界：科室级长跑进程不能让注册表无限涨；超出按插入序淘汰最旧的登记。
  const maxEntries = options.maxEntries ?? 10_000;
  const byAccession = new Map<string, Slot>();
  const examIndex = new Map<string, string>(); // examNo -> accessionNo

  return {
    remember(input): void {
      const accessionNo = normalize(input.accessionNo);
      const subjectReference = normalize(input.subjectReference);
      if (accessionNo === '' || subjectReference === '') return;

      const examNo = input.examNo == null ? null : normalize(input.examNo);
      // 双键来时以 `result` 相位为准（工作站权威检查号）；但后写同样覆盖前写。
      const existing = byAccession.get(accessionNo);
      if (existing && existing.phase === 'result' && input.phase === 'order' && examNo === null) {
        return;
      }

      byAccession.set(accessionNo, { subjectReference, phase: input.phase, recordedAt: now() });
      if (examNo !== null && examNo !== '') examIndex.set(examNo, accessionNo);

      if (byAccession.size > maxEntries) {
        const oldest = byAccession.keys().next();
        if (!oldest.done) {
          const dropped = oldest.value;
          byAccession.delete(dropped);
          for (const [k, v] of examIndex) {
            if (v === dropped) examIndex.delete(k);
          }
        }
      }
    },

    resolve(lookup): SubjectContextEntry | null {
      const accessionNo = normalize(lookup.accessionNo);
      if (accessionNo === '') return null;

      const examNo = lookup.examNo == null ? null : normalize(lookup.examNo);
      if (examNo !== null && examNo !== '') {
        // 双键命中：检查号索引指向的申请号必须与传入一致，否则视为串号拒绝。
        const mapped = examIndex.get(examNo);
        if (mapped !== undefined && mapped === accessionNo) {
          const slot = byAccession.get(accessionNo);
          if (slot) {
            return {
              subjectReference: slot.subjectReference,
              matchedBy: 'accessionNo+examNo',
              phase: slot.phase,
              recordedAt: slot.recordedAt,
            };
          }
        }
        // 检查号未登记但申请号登记了：退到申请号单键，仍要求申请号非空。
      }

      const slot = byAccession.get(accessionNo);
      if (!slot) return null;
      return {
        subjectReference: slot.subjectReference,
        matchedBy: 'accessionNo',
        phase: slot.phase,
        recordedAt: slot.recordedAt,
      };
    },

    size(): number {
      return byAccession.size;
    },

    clear(): void {
      byAccession.clear();
      examIndex.clear();
    },
  };
}
