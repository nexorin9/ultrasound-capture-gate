/**
 * 模型调用元数据落审计（Task 26）。
 *
 * ## 要解决的问题
 *
 * 判读结论有两类来源：**规则引擎**（确定性）与**模型判读**（草稿）。组长在「待审核」
 * 泳道点确认之前，必须能当场回答两句话，否则这一键确认在飞检里是空口无凭：
 *
 * 1. 「这个结论是哪次调用给的？」——靠 `request_id` ↔ `record_id` 关联；
 * 2. 「那次调用是不是走了降级 / 是不是压根没调通？」——靠 `outcome` + `degraded`。
 *
 * 所以本模块把 `ModelGateway` 的 `onCall` 钩子接到 `model_call` 表上：每次调用
 * 落**一行**（重试折进 `attempts`，不按次拆行），组长在确认前查得到调用链。
 *
 * ## 三条硬纪律
 *
 * 1. **凭据零落库**。落库的字段是**封闭白名单**（见 `toRow`），不是把 `ModelCallMeta`
 *    或任何配置对象展开进来。`MODEL_API_KEY` 没有落库路径，写错一行代码也进不去。
 * 2. **患者可识别字段零落库**。写入前 `scrubPatientFields()` 扫一遍全部自由文本
 *    （`detail`、失败原因），命中患者字段名或证件/手机号形态就替换成 `〔已脱敏〕`。
 *    表里唯一能指向患者的是 `record_id`，人读时对应的是**检查号**，不是患者标识。
 * 3. **审计写失败不许拖垮判定**。判定链路只认模型返回值，不认审计；落库异常由
 *    `onError` 报出（默认打 stderr），绝不让一条审计失败把技师的操作卡在门口。
 *    反过来，审计也不允许「写一半」——插入是单条 SQL，失败即无行，不留半截元数据。
 *
 * ## 与既有审计的关系
 *
 * `audit_event` 记的是**业务状态**（谁把记录从哪个态推到哪个态）；`model_call` 记的是
 * **一次外部调用的过程**。两者不互相替代：审计回放（`replayTimeline`）只走 audit_event，
 * 调用链查询只走 model_call，联合展示时用 `record_id` 对齐。
 */

import type { Db } from '../db/index.js';
import {
  MODEL_OUTCOME_LABELS,
  MODEL_OUTCOMES,
  type ModelCallMeta,
  type ModelOutcome,
  type ModelCallSink,
} from '../gate/model-gateway.js';

/** 落库使用的模板口径：判读还是给整改建议。 */
export const MODEL_CALL_PURPOSES = ['judge_capture', 'suggest_remediation'] as const;
export type ModelCallPurpose = (typeof MODEL_CALL_PURPOSES)[number];

export const MODEL_CALL_PURPOSE_LABELS: Readonly<Record<ModelCallPurpose, string>> = {
  judge_capture: '采集判读',
  suggest_remediation: '整改建议',
};

/** 一次调用在库里的样子（查询接口的返回行，人读字段已带中文标签）。 */
export interface ModelCallRow {
  readonly id: number;
  readonly requestId: string;
  readonly recordId: number | null;
  readonly templateId: string;
  readonly model: string | null;
  readonly latencyMs: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly outcome: ModelOutcome;
  readonly outcomeLabel: string;
  readonly attempts: number;
  readonly promptVersion: string | null;
  readonly schemaVersion: string | null;
  readonly degraded: boolean;
  /** 已脱敏的失败原因；成功时为 null */
  readonly detail: string | null;
  readonly createdAt: string;
}

/* ── 脱敏过滤 ──────────────────────────────────────────────────────────── */

/** 自由文本里命中即整段打码的患者字段名（大小写与分隔符不敏感）。 */
const PATIENT_FIELD_NAMES = [
  'PID-3',
  'PID-5',
  'patient_id',
  'patient_name',
  'patientid',
  'patientname',
  '姓名',
  '患者姓名',
  '身份证号',
  '身份证',
  '证件号',
  '出生日期',
  '手机号',
  '手机号码',
  '联系电话',
  'mobile',
  'phone',
  'id_card',
  'birth_date',
] as const;

const PATIENT_FIELD_RE = new RegExp(
  // 前置 (?<![A-Za-z0-9_-]) 是为了避开 `mypatient_id` 这类更长键名里蹭到的片段。
  // 注意这个边界必须落在**键名之前**：写成键后的 lookbehind 会拿键名自己最后一个字符
  // 去比，`patient_name` 的 `e` 本身就是 \w，于是整条规则永远不匹配（已踩过一次）。
  `(?<![A-Za-z0-9_-])(?<key>${PATIENT_FIELD_NAMES.map(escapeRegExp).join('|')})(?<sep>\\s*[:：=]\\s*)(?<value>"[^"]*"|'[^']*'|[^\\s，,；;、)\\]}<>]+)`,
  'gi',
);

/** 18 位身份证 / 15 位老身份证，无字段名时也要拦住。 */
const ID_CARD_RE = /\b\d{17}[\dXx]\b|\b\d{15}\b/g;
/** 11 位手机号。 */
const MOBILE_RE = /\b1[3-9]\d{9}\b/g;

const MASK = '〔已脱敏〕';

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface ScrubResult {
  readonly text: string;
  /** 命中并打码的处数；0 表示原文里没有患者形态字段 */
  readonly redactedCount: number;
  readonly fields: readonly string[];
}

/**
 * 写审计前的脱敏过滤：患者字段名后的取值整段替换，裸证件号 / 手机号一并打码。
 *
 * 为什么「字段名 + 分隔符 + 取值」才算命中：审计文本里会出现 `patient_id`（键名本身）
 * 这种不含患者信息的说法，只按字段名无脑打会把正常句子打得没法读；而
 * `姓名：张三` 不打码就是明文外泄。按分隔符切取值，取不到就说明后面没跟值。
 */
export function scrubPatientFields(text: string | null | undefined): ScrubResult {
  if (text === null || text === undefined || text === '') {
    return { text: '', redactedCount: 0, fields: [] };
  }

  const fields: string[] = [];
  let count = 0;

  let out = text.replace(PATIENT_FIELD_RE, (_match, key: string, sep: string) => {
    count += 1;
    fields.push(key);
    return `${key}${sep}${MASK}`;
  });

  out = out.replace(ID_CARD_RE, () => {
    count += 1;
    fields.push('身份证号');
    return MASK;
  });
  out = out.replace(MOBILE_RE, () => {
    count += 1;
    fields.push('手机号');
    return MASK;
  });

  return { text: out, redactedCount: count, fields };
}

/* ── 写入 ──────────────────────────────────────────────────────────────── */

export interface RecordModelCallArgs {
  readonly meta: ModelCallMeta;
  readonly recordId: number | null;
  readonly templateId?: string;
}

/**
 * 落一行调用元数据，返回该行 id。
 *
 * 字段取自**显式白名单**，逐个赋值而非对象展开：这样后续新增 `ModelCallMeta` 字段时
 * 默认不会自动进审计，得先在这里被显式放行并过审。
 */
export function recordModelCall(db: Db, args: RecordModelCallArgs): number {
  const outcome = normalizeOutcome(args.meta.outcome);
  const detail = scrubPatientFields(args.meta.detail);
  const info = db
    .prepare(
      `INSERT INTO model_call
         (request_id, record_id, template_id, model, latency_ms, tokens_in, tokens_out,
          outcome, attempts, prompt_version, schema_version, degraded, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      args.meta.requestId,
      args.recordId,
      normalizeTemplateId(args.templateId ?? args.meta.templateId),
      args.meta.model,
      Math.max(0, Math.round(args.meta.latencyMs)),
      Math.max(0, Math.round(args.meta.tokensIn)),
      Math.max(0, Math.round(args.meta.tokensOut)),
      outcome,
      Math.max(0, Math.round(args.meta.attempts)),
      args.meta.promptVersion,
      args.meta.schemaVersion,
      // 降级与否由 outcome 决定，不由调用方自述：ok 之外都是判定引擎走了确定性兜底。
      outcome === 'ok' ? 0 : 1,
      detail.redactedCount > 0 || detail.text !== '' ? detail.text : null,
    );
  return Number(info.lastInsertRowid);
}

export interface ModelCallSinkOptions {
  readonly db: Db;
  readonly recordId: number | null;
  readonly templateId?: string;
  /** 落审计失败时的出口；默认打 stderr，保证判定链路不被审计异常打断 */
  readonly onError?: (err: unknown) => void;
}

/**
 * 构造 ModelGateway 的 `onCall` 钩子。
 *
 * 钩子在网关内部被同步调用，这里把异常全部兜住并交给 `onError`：审计是可观测性，
 * 不是判定的准入条件。但异常绝不静默——默认写 stderr，排障时看得到。
 */
export function createModelCallSink(options: ModelCallSinkOptions): ModelCallSink {
  const onError =
    options.onError ??
    ((err: unknown) => {
      console.error('[model-call-log] 调用元数据落审计失败：', err);
    });
  return (meta: ModelCallMeta) => {
    try {
      recordModelCall(options.db, { meta, recordId: options.recordId, templateId: options.templateId });
    } catch (err) {
      onError(err);
    }
  };
}

/**
 * 把已落库的调用挂到记录上（调用发生在建记录之前时用，例如预判或重试补写）。
 * 幂等：已挂在同一条记录上则原样返回；挂到别的记录上按「以最新归属为准」覆盖，
 * 并把旧归属记下来，避免一条调用在两条记录的时间线上都算数。
 */
export function attachModelCallToRecord(
  db: Db,
  requestId: string,
  recordId: number,
): { attached: boolean; previousRecordId: number | null } {
  const row = db
    .prepare('SELECT id, record_id FROM model_call WHERE request_id = ?')
    .get(requestId) as { id: number; record_id: number | null } | undefined;
  if (!row) return { attached: false, previousRecordId: null };
  if (row.record_id === recordId) return { attached: true, previousRecordId: recordId };
  db.prepare('UPDATE model_call SET record_id = ? WHERE id = ?').run(recordId, row.id);
  return { attached: true, previousRecordId: row.record_id };
}

/* ── 查询 ──────────────────────────────────────────────────────────────── */

const SELECT_COLUMNS = `id, request_id, record_id, template_id, model, latency_ms,
  tokens_in, tokens_out, outcome, attempts, prompt_version, schema_version,
  degraded, detail, created_at`;

function toRow(raw: Record<string, unknown>): ModelCallRow {
  const outcome = normalizeOutcome(raw.outcome);
  return {
    id: Number(raw.id),
    requestId: String(raw.request_id),
    recordId: raw.record_id === null || raw.record_id === undefined ? null : Number(raw.record_id),
    templateId: String(raw.template_id),
    model: raw.model === null || raw.model === undefined ? null : String(raw.model),
    latencyMs: Number(raw.latency_ms),
    tokensIn: Number(raw.tokens_in),
    tokensOut: Number(raw.tokens_out),
    outcome,
    outcomeLabel: MODEL_OUTCOME_LABELS[outcome],
    attempts: Number(raw.attempts),
    promptVersion: raw.prompt_version === null ? null : String(raw.prompt_version),
    schemaVersion: raw.schema_version === null ? null : String(raw.schema_version),
    degraded: Number(raw.degraded) !== 0,
    detail: raw.detail === null || raw.detail === undefined ? null : String(raw.detail),
    createdAt: String(raw.created_at),
  };
}

/**
 * 按采集记录取调用链，按写入顺序（自增主键）排列——同秒内并发调用时
 * `created_at` 只有秒级精度，定不了序。
 */
export function listModelCallsForRecord(db: Db, recordId: number): readonly ModelCallRow[] {
  const rows = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM model_call WHERE record_id = ? ORDER BY id`)
    .all(recordId) as Record<string, unknown>[];
  return rows.map(toRow);
}

/** 按 request_id 单查（网关返回值里就带着它，便于排查时直接定位一行）。 */
export function findModelCallByRequestId(db: Db, requestId: string): ModelCallRow | null {
  const row = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM model_call WHERE request_id = ?`)
    .get(requestId) as Record<string, unknown> | undefined;
  return row ? toRow(row) : null;
}

export interface CallChainSummary {
  readonly recordId: number;
  readonly total: number;
  readonly okCount: number;
  readonly degradedCount: number;
  /** 最近一次调用的结论；一条都没有时为 null */
  readonly latest: ModelCallRow | null;
  readonly totalTokensIn: number;
  readonly totalTokensOut: number;
  readonly totalLatencyMs: number;
  /** 按 outcome 分桶计数，便于看板直接渲染 */
  readonly byOutcome: Readonly<Record<ModelOutcome, number>>;
}

/** 调用链摘要：组长确认前一屏要看的就是这几项。 */
export function summarizeCallChain(db: Db, recordId: number): CallChainSummary {
  const rows = listModelCallsForRecord(db, recordId);
  const byOutcome = Object.fromEntries(MODEL_OUTCOMES.map((o) => [o, 0])) as Record<
    ModelOutcome,
    number
  >;
  let tokensIn = 0;
  let tokensOut = 0;
  let latency = 0;
  let degraded = 0;
  for (const row of rows) {
    byOutcome[row.outcome] += 1;
    tokensIn += row.tokensIn;
    tokensOut += row.tokensOut;
    latency += row.latencyMs;
    if (row.degraded) degraded += 1;
  }
  return {
    recordId,
    total: rows.length,
    okCount: rows.filter((r) => r.outcome === 'ok').length,
    degradedCount: degraded,
    latest: rows.at(-1) ?? null,
    totalTokensIn: tokensIn,
    totalTokensOut: tokensOut,
    totalLatencyMs: latency,
    byOutcome,
  };
}

/**
 * 人读调用链（导出给飞检 / 交班）。
 * 例：`1. 09:41:20 采集判读 · 调用成功 · 812ms · 模型 hospital-qwen · 降级 否`
 */
export function renderCallChain(rows: readonly ModelCallRow[]): string {
  if (rows.length === 0) return '（本条记录没有模型调用记录：结论全部来自规则引擎）';
  return rows
    .map((row, index) => {
      const clock = row.createdAt.split(' ')[1] ?? row.createdAt;
      const purpose =
        MODEL_CALL_PURPOSE_LABELS[row.templateId as ModelCallPurpose] ?? row.templateId;
      const model = row.model ?? '（未配置模型）';
      const retry = row.attempts > 1 ? ` · 重试 ${row.attempts - 1} 次` : '';
      const detail = row.detail === null ? '' : ` · ${row.detail}`;
      return `${index + 1}. ${clock} ${purpose} · ${row.outcomeLabel} · ${row.latencyMs}ms · 模型 ${model} · 降级 ${row.degraded ? '是' : '否'}${retry} · request_id ${row.requestId.slice(0, 8)}${detail}`;
    })
    .join('\n');
}

/* ── 归一化 ────────────────────────────────────────────────────────────── */

function normalizeOutcome(value: unknown): ModelOutcome {
  return (MODEL_OUTCOMES as readonly string[]).includes(String(value))
    ? (value as ModelOutcome)
    : 'unreachable';
}

function normalizeTemplateId(value: string | undefined): string {
  return value ?? MODEL_CALL_PURPOSES[0];
}
