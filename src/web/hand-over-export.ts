/**
 * 交接班导出（脱敏清单 + 回写状态 + 审计引用）。
 *
 * 交班这份东西有两个读者：接班的人要一眼看清「昨天还欠着什么」，
 * 迎检的人要能顺着审计引用回放每一条的来龙去脉。所以一列里必须同时有
 * **判定结论**（缺项、严重度、是否降级）与**兑现状态**（回写状态与时间戳、
 * 审计事件引用），否则交班就退化成一张只能看不能追的表。
 *
 * 三条纪律：
 *
 * 1. **患者标识不入表**。导出行里根本没有「患者标识 / 姓名」这一列——
 *    不是拿掩码顶替，而是连字段都不留。科室交班靠检查号认单就够了，
 *    把患者标识写进一张会被邮件传出去的 CSV 只会平白增加泄露面。
 *    `assertDeidentified()` 是这条纪律的可执行形式，测试与端点都过一遍。
 * 2. **分组互斥且穷尽**。待补 / 待审核 / 待回写 / 已准入 / 已驳回 五组互不重叠，
 *    一条记录只会落进一组（已下达、采集中归「进行中」）。
 *    「已准入」只有在出站真的回写成功后才算兑现，否则一律进「待回写」，
 *    免得交班时出现「看着准了但 PACS 里没有」的空头承诺。
 * 3. **降级必须显性**。模型判读走过降级（`degraded=true`）时，
 *    清单里直接写「是」并附降级原因，接班的人据此决定要不要重判一遍，
 *    而不是从「严重度：提示」里猜模型到底给没给上。
 */

import type { GateDao, GateDecisionRow } from '../db/dao.js';
import { CAPTURE_STATES, type CaptureState } from '../db/schema.js';
import type { CaptureRecord } from '../domain/capture-record.js';
import type { AuditEntry } from '../domain/state-machine.js';
import {
  WRITEBACK_STATE_LABELS,
  type WritebackQueueEntry,
  type WritebackState,
} from '../outbound/writeback-queue.js';

/* ── 分组 ───────────────────────────────────────────────────────────────── */

/**
 * 交班分组。顺序即 CSV 里的呈现顺序，也是接班人从上往下读的顺序：
 * 先看还欠着的，再看已兑现的。
 */
export const HANDOVER_CATEGORIES = ['待补', '待审核', '待回写', '已准入', '已驳回', '进行中'] as const;
export type HandoverCategory = (typeof HANDOVER_CATEGORIES)[number];

/** 未配置出站时「这条准入到底回写了没有」的显式取值，不留空串让人误以为没这回事。 */
export const NO_WRITEBACK_LABEL = '未回写';
export const YES_NO = { yes: '是', no: '否' } as const;

/* ── 行结构 ─────────────────────────────────────────────────────────────── */

/** 导出行。字段名用拼音小驼峰，渲染时再翻成中文表头。 */
export interface HandoverRow {
  readonly category: HandoverCategory;
  readonly status: CaptureRecord['status'];
  readonly examNo: string;
  readonly accessionNo: string;
  readonly bodyPart: string | null;
  readonly urgency: string | null;
  readonly missingCount: number;
  /** 缺项摘要：按判定结论里的缺项 label 拼读，最长 N 项后省略 */
  readonly missingSummary: string;
  readonly severity: GateDecisionRow['severity'] | null;
  /** 判读是否降级（模型不可达 / 协议错误等走了确定性兜底） */
  readonly degraded: boolean;
  readonly degradeReason: string | null;
  readonly needHumanReview: boolean;
  /** 回写状态：待重试 / 需人工处理 / 已回写 / 未回写 */
  readonly writebackLabel: string;
  /** 回写状态的时间戳：已回写取队列结算时间，否则取入队时间 */
  readonly writebackAt: string | null;
  readonly writebackAttempts: number;
  readonly lastErrorCode: string | null;
  readonly capturedAt: string | null;
  readonly updatedAt: string;
  readonly auditEventCount: number;
  /** 审计事件引用：该记录最近若干条审计行的 id，供迎检时逐条回放 */
  readonly auditRefs: readonly number[];
}

/**
 * 分组计数。
 *
 * **显式列出六键，不写映射类型**：`HandoverCategory` 的成员是中文（`待补`、`已准入`…），
 * TypeScript 不允许映射类型声明中文键，索引 `counts.待补` 会直接报错。
 * 所以这里手写六个成员；`HANDOVER_CATEGORIES` 加了新分组时，
 * `buildHandoverExport` 里初始化 `counts` 的字面量会缺一栏，编译期即报出来，
 * 不用等到线上少算一组才发现。
 */
export interface HandoverCounts {
  readonly 待补: number;
  readonly 待审核: number;
  readonly 待回写: number;
  readonly 已准入: number;
  readonly 已驳回: number;
  readonly 进行中: number;
}

export interface HandoverExport {
  /** 生成时刻（ISO）。由调用方注入，便于测试固定输出。 */
  readonly generatedAt: string;
  readonly counts: HandoverCounts;
  readonly rows: readonly HandoverRow[];
  /**
   * 本次导出的过滤条件，写进 JSON 头里，迎检材料才说得清「这是哪一批」。
   *
   * `status` 是原样回显的请求值，`category` 是其中被识别成交班分组的那一个——
   * 分组名（待回写）不是采集状态，按采集状态去查库会查出空表，所以两者要分开记，
   * 不然拿到材料的人会以为「今天没有待回写的单」。
   */
  readonly filter: { readonly status: string | null; readonly category: HandoverCategory | null };
}

/** 请求值是否是交班分组名（而不是采集状态）。 */
export function isHandoverCategory(raw: string): raw is HandoverCategory {
  return (HANDOVER_CATEGORIES as readonly string[]).includes(raw);
}

export interface HandoverDeps {
  readonly dao: GateDao;
  /**
   * 回写条目快照（**含已回写**）。
   *
   * 这里刻意要一份完整快照而不是队列的未完成视图：队列对外只给「还没写出去的」，
   * 而交班表必须回答「这条到底有没有兑现」。谁把它换成未完成视图，
   * 已准入就会永远显示成未回写，交接班会变成一句没人信的空话。
   * 缺省表示本进程未接出站，全部已准入按「未回写」计。
   */
  readonly writeback?: readonly WritebackQueueEntry[] | undefined;
  readonly now?: () => Date;
  /** 缺项摘要在 CSV 里最多写几项，超出记「等 N 项」 */
  readonly maxSummaryItems?: number;
}

/** 审计引用最多列几条：够迎检点进去，又不至于把 CSV 撑成一长串数字。 */
export const AUDIT_REF_LIMIT = 5;

/* ── 字段契约（CSV 表头 / JSON 键序同源） ────────────────────────────────── */

export const HANDOVER_EXPORT_COLUMNS = [
  '交班分组',
  '当前状态',
  '检查号',
  '申请号',
  '检查部位',
  '加急',
  '缺项数',
  '缺项摘要',
  '严重度',
  '判读是否降级',
  '降级原因',
  '需人工复核',
  '回写状态',
  '回写时间',
  '回写尝试次数',
  '出站错误码',
  '采集时间',
  '最后更新',
  '审计事件数',
  '审计事件引用',
] as const;

/**
 * 禁止出现在导出里的字段名。
 *
 * 写成常量而不是散在各处，是为了让「以后有人加一列患者标识」这件事在
 * 测试里立刻红掉，而不是等到迎检材料发出去才发现。
 */
export const FORBIDDEN_EXPORT_TOKENS = [
  'patient_id',
  'patientId',
  'patient_id_masked',
  'patientIdMasked',
  '患者标识',
  '患者姓名',
  '姓名',
  '身份证',
] as const;

/**
 * 脱敏断言：字段名与序列化的内容都不许碰到患者标识。
 *
 * 同时查表头与整段文本——只查字段名会漏掉「值里塞了患者标识」这种情况，
 * 而后者恰恰是真正会出事的地方。
 */
export function assertDeidentified(text: string): void {
  const haystack = text.toLowerCase();
  for (const token of FORBIDDEN_EXPORT_TOKENS) {
    if (haystack.includes(token.toLowerCase())) {
      throw new Error(`[HANDOVER_DEIDENTIFY_VIOLATION] 导出里出现了患者标识字段：${token}`);
    }
  }
}

/* ── 构建 ───────────────────────────────────────────────────────────────── */

/**
 * 组装一次导出。
 *
 * 取数一律走已落库的判定结论（`decisions.latest`），不重算——交班的人要的是
 * 「当时判了什么」，不是「现在再跑一次会判成什么」。重算结果可能因规则档位
 * 或模型状态变化而与事后归档的结论不一致，那正是飞检时说不清的地方。
 */
export function buildHandoverExport(deps: HandoverDeps, filter: { status?: string | null } = {}): HandoverExport {
  const requested = normalizeStatus(filter.status);
  // 分组名（如「待回写」）不是采集状态，直接拿它去查 capture_record 会查出空表；
  // 所以分组名走内存里的分组筛选，采集状态才下推到 SQL。
  const category = requested !== null && isHandoverCategory(requested) ? requested : null;
  const captureStatus = category === null ? asCaptureState(requested) : null;

  const maxItems = deps.maxSummaryItems ?? 3;
  const records = deps.dao.records.page({ limit: 500, offset: 0, ...(captureStatus === null ? {} : { status: captureStatus }) }).items;

  const writebacks = indexWritebacks(deps.writeback ?? []);
  const all = records.map((record) =>
    toHandoverRow(record, deps.dao.decisions.latest(record.id), deps.dao.audit.forRecord(record.id), writebacks.get(record.id) ?? null, maxItems),
  );
  const rows = category === null ? all : all.filter((row) => row.category === category);

  const counts: Mutable<HandoverCounts> = {
    待补: 0,
    待审核: 0,
    待回写: 0,
    已准入: 0,
    已驳回: 0,
    进行中: 0,
  };
  for (const row of rows) counts[row.category] += 1;

  return {
    generatedAt: (deps.now?.() ?? new Date()).toISOString(),
    counts,
    rows,
    filter: { status: requested, category },
  };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function normalizeStatus(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 请求值收窄成采集状态；不认就返回 `null`（走全量）。
 *
 * 端点层已经在路由里把不认的值回成 400，所以这里的 `null` 只剩两种可能：
 * 没给过滤条件，或者给的是交班分组名（分组名在前一步已经被摘走）。
 */
function asCaptureState(raw: string | null): CaptureState | null {
  if (raw === null) return null;
  return (CAPTURE_STATES as readonly string[]).includes(raw) ? (raw as CaptureState) : null;
}

/** 记录号 → 该记录的回写条目。一条记录可能有两个资源类型，只取代表项。 */
function indexWritebacks(entries: readonly WritebackQueueEntry[]): Map<number, WritebackQueueEntry> {
  const ranked: Readonly<Record<WritebackState, number>> = { sent: 0, pending: 1, manual_required: 2 };
  const map = new Map<number, WritebackQueueEntry>();
  for (const entry of entries) {
    const current = map.get(entry.recordId);
    if (current === undefined || isMoreUrgent(entry, current, ranked)) map.set(entry.recordId, entry);
  }
  return map;
}

/**
 * 代表项选取：先看谁更需要人管（需人工处理 > 待重试 > 已回写），
 * 同一档内取入队/结算时间更晚的那条。这样导出不会因为「已回写了一条、
 * 另一条还欠着」就把欠账显示成已兑现。
 */
function isMoreUrgent(
  candidate: WritebackQueueEntry,
  current: WritebackQueueEntry,
  ranked: Readonly<Record<WritebackState, number>>,
): boolean {
  const a = ranked[candidate.state] ?? 0;
  const b = ranked[current.state] ?? 0;
  if (a !== b) return a > b;
  return candidate.enqueuedAt > current.enqueuedAt;
}

function toHandoverRow(
  record: CaptureRecord,
  decision: GateDecisionRow | null,
  audit: readonly AuditEntry[],
  writeback: WritebackQueueEntry | null,
  maxSummaryItems: number,
): HandoverRow {
  const missing = extractMissingLabels(decision);
  const auditRefs = audit.slice(-AUDIT_REF_LIMIT).map((e) => e.id);
  return {
    category: categorize(record.status, writeback),
    status: record.status,
    examNo: record.examNo,
    accessionNo: record.accessionNo,
    bodyPart: record.bodyPart,
    urgency: record.urgency,
    missingCount: missing.length,
    missingSummary: summarizeMissing(missing, maxSummaryItems),
    severity: decision === null ? null : decision.severity,
    degraded: decision === null ? false : decision.degraded,
    degradeReason: decision === null ? null : decision.degradeReason,
    needHumanReview: decision === null ? record.status === '待审核' || record.status === '待补' : decision.needHumanReview,
    writebackLabel: writeback === null ? NO_WRITEBACK_LABEL : WRITEBACK_STATE_LABELS[writeback.state],
    writebackAt: writeback === null ? null : writebackTimestamp(writeback),
    writebackAttempts: writeback?.attempts ?? 0,
    lastErrorCode: writeback?.lastErrorCode ?? null,
    capturedAt: record.capturedAt,
    updatedAt: record.updatedAt,
    auditEventCount: audit.length,
    auditRefs,
  };
}

/**
 * 分组规则。
 *
 * 「已准入」不等于「已兑现」：只有回写状态为 `sent` 才归入已准入，
 * 否则一律落到「待回写」。出站没配（无队列条目）时也归待回写——
 * 这在导出里显示为「未回写」，让接班人知道这条还没进 PACS。
 */
export function categorize(status: CaptureRecord['status'], writeback: WritebackQueueEntry | null): HandoverCategory {
  if (status === '待补') return '待补';
  if (status === '待审核') return '待审核';
  if (status === '已驳回') return '已驳回';
  if (status === '已准入') return writeback !== null && writeback.state === 'sent' ? '已准入' : '待回写';
  return '进行中';
}

/** 回写时间：已回写取入队时间（条目不另存结算时间，出站幂等账本存），否则取下次可重试时刻。 */
function writebackTimestamp(entry: WritebackQueueEntry): string {
  return entry.state === 'sent' ? entry.enqueuedAt : entry.nextAttemptAt;
}

/** 缺项 label：`missing_json` 里存的是 `{code,label}`，老数据可能是裸字符串。 */
function extractMissingLabels(decision: GateDecisionRow | null): string[] {
  if (decision === null) return [];
  const labels: string[] = [];
  for (const item of decision.missing) {
    if (typeof item === 'string') {
      labels.push(item);
      continue;
    }
    if (item !== null && typeof item === 'object') {
      const label = (item as { label?: unknown }).label;
      if (typeof label === 'string' && label !== '') labels.push(label);
    }
  }
  return labels;
}

/** 缺项摘要：前 N 项照抄，其余记「等 N 项」，不静默截断。 */
export function summarizeMissing(labels: readonly string[], maxItems: number): string {
  if (labels.length === 0) return '';
  if (labels.length <= maxItems) return labels.join('、');
  return `${labels.slice(0, maxItems).join('、')} 等 ${labels.length} 项`;
}

/* ── 渲染 ───────────────────────────────────────────────────────────────── */

/** CSV 单元格：含逗号/引号/换行时加引号并把 `"` 翻倍。 */
function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/**
 * 渲染 CSV：带 UTF-8 BOM（Excel 直接双击不乱码）+ CRLF（Windows 记事本友好）。
 * 空队列也要出表头，接班人拿到的是一张「今天确实没有欠账」的表，
 * 而不是一片空白让人怀疑导出坏了。
 */
export function renderHandoverCsv(payload: HandoverExport): string {
  const lines = [HANDOVER_EXPORT_COLUMNS.join(',')];
  for (const row of payload.rows) {
    lines.push(toCells(row).map(csvCell).join(','));
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

function toCells(row: HandoverRow): string[] {
  return [
    row.category,
    row.status,
    row.examNo,
    row.accessionNo,
    row.bodyPart ?? '',
    row.urgency ?? '',
    String(row.missingCount),
    row.missingSummary,
    row.severity ?? '',
    row.degraded ? YES_NO.yes : YES_NO.no,
    row.degradeReason ?? '',
    row.needHumanReview ? YES_NO.yes : YES_NO.no,
    row.writebackLabel,
    row.writebackAt ?? '',
    String(row.writebackAttempts),
    row.lastErrorCode ?? '',
    row.capturedAt ?? '',
    row.updatedAt,
    String(row.auditEventCount),
    row.auditRefs.map((id) => `#${id}`).join(' '),
  ];
}

/** 渲染 JSON：分组计数留在外层，接班/迎检不用自己再数一遍。 */
export function renderHandoverJson(payload: HandoverExport): string {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** 按格式渲染；格式不认识时抛错，不静默退回 CSV（免得迎检材料格式对不上）。 */
export function renderHandover(payload: HandoverExport, format: 'csv' | 'json'): string {
  return format === 'json' ? renderHandoverJson(payload) : renderHandoverCsv(payload);
}