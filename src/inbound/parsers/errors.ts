/**
 * HL7 v2 解析的结构化失败与诊断类型。
 *
 * 纪律：
 * 1. 解析器**不抛裸异常**——报文不合规是入站现场的常态（RIS/工作站各家拼法不同），
 *    抛异常会把「一条脏报文」放大成「连接处理中断」。因此解析结果是值对象：
 *    硬失败（收不进去）用 `Hl7ParseError`，软降级（收得进但缺项）用 `Hl7Diagnostic`。
 * 2. 失败信息必须**说明缺哪一段/哪一段位**，便于信息科按错误码回溯到具体工作站的报文。
 */

/** 硬失败错误码：报文无法映射为内部结构，上层拒收并记审计。 */
export const HL7_PARSE_ERROR_CODES = [
  'HL7_EMPTY_MESSAGE',
  'HL7_MISSING_MSH',
  'HL7_INVALID_FIELD_SEPARATOR',
  'HL7_MISSING_MESSAGE_TYPE',
  'HL7_UNSUPPORTED_MESSAGE_TYPE',
  'HL7_MISSING_FIELD',
  'HL7_MISSING_SEGMENT',
  'HL7_AMBIGUOUS_FIELD',
] as const;

export type Hl7ParseErrorCode = (typeof HL7_PARSE_ERROR_CODES)[number];

/** 软诊断码：报文可用，但缺项/脏值已记录，交由准入判定引擎决定是否转「待补」。 */
export const HL7_DIAGNOSTIC_CODES = [
  'HL7_MISSING_OBX',
  'HL7_EMPTY_VALUE',
  'HL7_MISSING_UNIT',
  'HL7_INVALID_NUMBER',
  'HL7_DUPLICATE_OBX',
  'HL7_UNKNOWN_OBX',
] as const;

export type Hl7DiagnosticCode = (typeof HL7_DIAGNOSTIC_CODES)[number];

/** 硬失败。`segment`/`field` 指向出问题的位置，形如 `segment: 'PV1', field: 'PV1-3'`。 */
export interface Hl7ParseError {
  readonly ok: false;
  readonly code: Hl7ParseErrorCode;
  /** 缺失/非法的段名，如 `OBR`；与报文无关的（如空报文）为 null */
  readonly segment: string | null;
  /** 缺失/非法的段位，如 `OBR-3`；为 null 表示段级问题 */
  readonly field: string | null;
  readonly message: string;
  /** 便于人工排查：出问题的原始片段（截断到 200 字符） */
  readonly excerpt: string | null;
}

/** 软诊断：不影响收文，但会进入审计与看板缺项提示。 */
export interface Hl7Diagnostic {
  readonly code: Hl7DiagnosticCode;
  readonly segment: string | null;
  readonly field: string | null;
  readonly message: string;
}

/** 解析结果：成功带值与软诊断，失败带错误码。永不使用异常表达。 */
export type ParseResult<T> =
  | { readonly ok: true; readonly value: T; readonly diagnostics: Hl7Diagnostic[] }
  | { readonly ok: false; readonly error: Hl7ParseError; readonly diagnostics: Hl7Diagnostic[] };

const EXCERPT_LIMIT = 200;

export function truncateExcerpt(text: string | undefined | null): string | null {
  if (text === undefined || text === null) return null;
  const flat = Array.from(text).map((ch) => (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f ? ' ' : ch)).join('').trim();
  if (flat === '') return null;
  return flat.length > EXCERPT_LIMIT ? `${flat.slice(0, EXCERPT_LIMIT)}…` : flat;
}

export function parseError(
  code: Hl7ParseErrorCode,
  segment: string | null,
  field: string | null,
  message: string,
  excerpt?: string | null,
): Hl7ParseError {
  return { ok: false, code, segment, field, message, excerpt: truncateExcerpt(excerpt) };
}

export function diagnostic(
  code: Hl7DiagnosticCode,
  segment: string | null,
  field: string | null,
  message: string,
): Hl7Diagnostic {
  return { code, segment, field, message };
}

export function fail<T>(
  error: Hl7ParseError,
  diagnostics: Hl7Diagnostic[] = [],
): ParseResult<T> {
  return { ok: false, error, diagnostics };
}

export function succeed<T>(value: T, diagnostics: Hl7Diagnostic[] = []): ParseResult<T> {
  return { ok: true, value, diagnostics };
}