/**
 * 绑定拒绝原因码字典与可读诊断。
 *
 * 三键绑定每次拒收都会落一行审计（`action='入站拒收'`、`reason_code='BIND_*'`），
 * 但只有原因码的话，信息科还得翻源码才知道「BIND_AMBIGUOUS 到底该找谁」。
 * 本模块把**每一个原因码固化成一条可外发的说明**：现象 → 可能原因 → 处理指引 →
 * 责任方，看板详情、导出清单、`/metrics` 旁边的排障页共用同一份文案，
 * 避免同一件事在三个地方说得不一样。
 *
 * 三条纪律：
 * 1. **原因码是稳定契约**。看板按码过滤、按码聚合，历史审计行不随文案改动而失效。
 * 2. **文案不含患者可识别字段**。诊断只回显申请号 / 检查号 / 段位。
 * 3. **字典不认识的原因码不抛错**：新入站的 `BIND_*` 码在字典补齐前，
 *    `diagnoseReasonCode()` 退化为 `known=false` 的兜底条目，保证看板不白屏。
 */

import type { Db } from '../db/index.js';
import { BIND_REASON_CODES, type BindKeyName, type BindReasonCode } from './errors.js';

/** 责任方：看板详情用它决定把这条提示推给谁。 */
export type ReasonOwner = '超声工作站' | 'RIS' | '信息科' | '超声科' | '医保办' | '系统';

export interface BindReasonEntry {
  readonly code: BindReasonCode;
  /** 一行标题（看板列表、导出清单的「拒绝原因」列） */
  readonly title: string;
  /** 责任方：这条拒绝通常要谁去改 */
  readonly owner: ReasonOwner;
  /** 可能出问题的段位（给信息科定位报文用；无则 null） */
  readonly segment: string | null;
  /** 现象：这条报文在现场长什么样 */
  readonly symptom: string;
  /** 为什么会拒：把拒收口径讲成人话 */
  readonly explain: string;
  /** 处理指引：一两句可执行动作，不要写「请联系管理员」 */
  readonly hint: string;
}

/**
 * 原因码字典。**新增原因码时先加在这里**，再加进 `BIND_REASON_CODES`；
 * `assertDictionaryComplete()` 会在测试里把两边卡住，防止只加码不写说明。
 */
export const BIND_REASON_ENTRIES: Readonly<Record<BindReasonCode, BindReasonEntry>> = {
  BIND_KEY_MISSING: {
    code: 'BIND_KEY_MISSING',
    title: '三键不全，缺申请号 / 患者标识 / 检查号',
    owner: '超声工作站',
    segment: 'PID-3 / OBR-3',
    symptom: '回传报文缺患者标识或缺申请号，看板上看不到这条采集记录',
    explain: '绑定靠「申请号 ↔ 患者标识 ↔ 检查号」三把钥匙同时对上。缺一把就可能把甲的采集挂到乙的申请上，因此直接拒收，不做任何「两把也能认」的降级。',
    hint: '让工作站把缺的那一段补齐后重发：缺患者标识查 PID-3，缺申请号查 OBR-3 填写是否被清空。',
  },
  BIND_KEY_CONFLICT: {
    code: 'BIND_KEY_CONFLICT',
    title: '键值冲突：申请号、患者标识或检查号对不上',
    owner: '信息科',
    segment: 'PID-3 / OBR-3',
    symptom: '报文带的三把钥匙里有一把与本节点已有的记录不一致，看板拒收',
    explain: '常见三种：工作站回错了患者的患者标识（串台）、上一台机器的检查号被带过来、两条申请抢同一个检查号。任一情况都可能把图像挂错申请，所以按冲突拒收。',
    hint: '先看本条记录的申请号与检查号是否成对，再比对工作站在同一时段回传的其他报文；确认串台后由超声科重采，切勿在系统里改键值绕过去。',
  },
  BIND_AMBIGUOUS: {
    code: 'BIND_AMBIGUOUS',
    title: '一条申请对应多条采集记录，无法判定归属',
    owner: 'RIS',
    segment: 'OBR-3',
    symptom: '同一申请号（或同一患者名下）挂着多条未完成的记录，回传不知该挂哪一条',
    explain: 'RIS 重发医嘱未覆盖旧单、或一个患者同时挂两张未完成的单子时，回传报文会有多个合法去处。系统不按时间就近或部位相近替人决定，判为歧义并拒收。',
    hint: '让 RIS 确认是否重复下达；确需合并的，由 RIS 撤掉多余医嘱后重发一次，系统会自动只留一条在途记录。',
  },
  BIND_TYPE_MISMATCH: {
    code: 'BIND_TYPE_MISMATCH',
    title: '键值形态不对：拿未分配的占位检查号来绑定',
    owner: '信息科',
    segment: 'OBR-3(ORU)',
    symptom: '回传报文带回来的「检查号」仍是「待分配:…」这类占位值',
    explain: 'RIS 下达时检查号常常还没分配，库里的记录带占位值。把占位值当真实检查号回传，等于把「还没编号」推给下游 PACS，必须挡住。',
    hint: '查 RIS 是否真的分配了检查号、以及工作站的检查号取值来源是否配置正确；未分配时应由 RIS 先补分配号再触发采集。',
  },
  BIND_ORDER_UNKNOWN: {
    code: 'BIND_ORDER_UNKNOWN',
    title: '找不到对应的检查申请（消息顺序颠倒或申请未下达）',
    owner: 'RIS',
    segment: 'OBR-3',
    symptom: '回传报文先到、或 RIS 还没下达这条申请，本节点找不到对应记录',
    explain: '回传早于下达到达是接口时序问题，不是数据错误。系统不会先建一条孤儿记录等它对上——那会让看板出现无主采集。',
    hint: '确认 RIS 是否已下达该申请；已下达则让工作站原样重发这条回传（系统按 MSH-10 幂等，重发不会产生重复记录）。',
  },
};

/** 字典完整性：任一原因码缺说明即抛错，供测试与启动自检使用。 */
export function assertDictionaryComplete(): void {
  const missing = BIND_REASON_CODES.filter((code) => {
    const entry = BIND_REASON_ENTRIES[code];
    return entry === undefined || entry.title === '' || entry.explain === '' || entry.hint === '';
  });
  if (missing.length > 0) {
    throw new Error(`BIND 原因码字典不完整，缺少说明：${missing.join('、')}`);
  }
}

export function isBindReasonCode(code: string): code is BindReasonCode {
  return (BIND_REASON_CODES as readonly string[]).includes(code);
}

export function getBindReasonEntry(code: BindReasonCode): BindReasonEntry {
  return BIND_REASON_ENTRIES[code];
}

/** 字典全量清单：看板「拒绝原因」筛选项、导出清单表头、docs 成文都用它。 */
export function listBindReasonEntries(): BindReasonEntry[] {
  return BIND_REASON_CODES.map((code) => BIND_REASON_ENTRIES[code]);
}

/** 单次拒收的可读诊断：字典条目 + 本次的具体缺键 / 冲突键 / 候选记录。 */
export interface BindDiagnosis {
  readonly code: string;
  /** 字典是否认识这个码；false 表示字典待补（新入站码） */
  readonly known: boolean;
  readonly title: string;
  readonly owner: ReasonOwner;
  readonly segment: string | null;
  readonly symptom: string;
  readonly explain: string;
  readonly hint: string;
  /** 缺键场景的具体键名；其余为空数组 */
  readonly missingKeys: readonly BindKeyName[];
  /** 出问题的段位（本次实际定位优先于字典默认） */
  readonly field: string | null;
  /** 冲突时对端已占用的键（只回显申请号 / 检查号） */
  readonly conflictingKey: string | null;
  /** 一对多歧义的候选记录 id */
  readonly candidateRecordIds: readonly number[];
  /** 现场原话（绑定层给出的一句话），保留便于核对字典是否讲偏了 */
  readonly rawMessage: string;
}

export interface DiagnoseBindInput {
  readonly reasonCode: string;
  readonly message: string;
  readonly missingKeys?: readonly BindKeyName[];
  readonly field?: string | null;
  readonly conflictingKey?: string | null;
  readonly candidateRecordIds?: readonly number[];
}

/**
 * 把一次拒收翻译成可直接贴给信息科的诊断。
 *
 * 未知原因码**不抛错**：`known=false` + 「原因码待补充」说明，
 * 保证新入站的码在字典补齐前不会让看板详情打不开。
 */
export function diagnoseBindReason(input: DiagnoseBindInput): BindDiagnosis {
  const entry = isBindReasonCode(input.reasonCode) ? BIND_REASON_ENTRIES[input.reasonCode] : null;
  const missingKeys = input.missingKeys ?? [];
  const field = input.field ?? entry?.segment ?? null;

  const parts: string[] = [];
  if (missingKeys.length > 0) parts.push(`本次缺失：${missingKeys.join('、')}`);
  if (field !== null) parts.push(`定位段位：${field}`);
  if (input.conflictingKey !== null && input.conflictingKey !== undefined && input.conflictingKey !== '') {
    parts.push(`对端已占用：${input.conflictingKey}`);
  }
  if (input.candidateRecordIds !== undefined && input.candidateRecordIds.length > 0) {
    parts.push(`候选记录：${input.candidateRecordIds.join('、')}`);
  }

  return {
    code: input.reasonCode,
    known: entry !== null,
    title: entry?.title ?? `${input.reasonCode}（原因码待补充说明）`,
    owner: entry?.owner ?? '系统',
    segment: entry?.segment ?? null,
    symptom: entry?.symptom ?? '未登记的原因码，请把报文与该码报给信息科补字典',
    explain: entry?.explain ?? '该原因码尚未登记中文说明；原文见下方现场描述。',
    hint: entry?.hint ?? '请信息科按 MSH-10 与段位在 audit_event 中定位该条报文后人工判定。',
    missingKeys,
    field,
    conflictingKey: input.conflictingKey ?? null,
    candidateRecordIds: input.candidateRecordIds ?? [],
    rawMessage: input.message,
  };
}

/** 诊断的一行式摘要（看板卡片 / 导出清单「拒绝原因」列用）。 */
export function formatDiagnosisLine(diagnosis: BindDiagnosis): string {
  const head = `${diagnosis.title}（${diagnosis.code}）`;
  const detail = describeDiagnosisDetail(diagnosis);
  return detail === '' ? head : `${head}：${detail}`;
}

function describeDiagnosisDetail(diagnosis: BindDiagnosis): string {
  const parts: string[] = [];
  if (diagnosis.missingKeys.length > 0) parts.push(`缺${diagnosis.missingKeys.join('、')}`);
  if (diagnosis.conflictingKey !== null) parts.push(`对端已占用 ${diagnosis.conflictingKey}`);
  if (diagnosis.candidateRecordIds.length > 0) parts.push(`候选记录 ${diagnosis.candidateRecordIds.join('、')}`);
  return parts.join('，');
}

/** 按原因码聚合的诊断汇总（看板 / 排障页的「今天拒了什么」）。 */
export interface BindRejectionSummaryRow {
  readonly code: BindReasonCode;
  readonly title: string;
  readonly owner: ReasonOwner;
  readonly hint: string;
  readonly count: number;
  /** 占全部绑定拒收的比例（0–1）；无拒收时为 0 */
  readonly ratio: number;
  readonly lastAt: string | null;
}

export interface SummarizeOptions {
  /**
   * 只统计该时间点之后的拒收。接受 SQLite datetime 串或 ISO 串，
   * 内部用 SQLite `datetime()` 归一后比较（两种分隔符不会因字符串比较而错判）。
   *
   * 注意：`audit_event.created_at` 落的是**本地时间**（`datetime('now','localtime')`），
   * 调用方传入的 `since` 须与之同一时钟口径。
   */
  readonly since?: string;
}

/**
 * 从审计表按 `BIND_*` 原因码聚合。
 *
 * 只看 `action='入站拒收'` 的行——绑定成功写的是别的 action，
 * 混进来会把「正常绑定」算成「拒收」。
 */
export function summarizeBindRejections(db: Db, options: SummarizeOptions = {}): BindRejectionSummaryRow[] {
  const params: unknown[] = [...BIND_REASON_CODES];
  const where = ["action = '入站拒收'", `reason_code IN (${BIND_REASON_CODES.map(() => '?').join(', ')})`];
  if (options.since !== undefined && options.since !== '') {
    where.push('datetime(created_at) >= datetime(?)');
    params.push(options.since);
  }

  const rows = db
    .prepare(
      `SELECT reason_code, COUNT(*) AS n, MAX(created_at) AS last_at
         FROM audit_event WHERE ${where.join(' AND ')}
        GROUP BY reason_code`,
    )
    .all(...params) as { reason_code: string; n: number; last_at: string | null }[];

  const total = rows.reduce((sum, r) => sum + r.n, 0);
  const byCode = new Map(rows.map((r) => [r.reason_code, r]));

  // 字典里每个码都出一行：计数为 0 也要让信息科看见「这类拒收今天一条没有」，
  // 排查时不必再去猜某个码是不是压根没出现过。
  return listBindReasonEntries()
    .map((entry) => {
      const row = byCode.get(entry.code);
      const count = row?.n ?? 0;
      return {
        code: entry.code,
        title: entry.title,
        owner: entry.owner,
        hint: entry.hint,
        count,
        ratio: total === 0 ? 0 : Number((count / total).toFixed(4)),
        lastAt: row?.last_at ?? null,
      };
    })
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}
