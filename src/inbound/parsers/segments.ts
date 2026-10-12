/**
 * HL7 v2 报文的基础切分：段 / 字段 / 组件。
 *
 * 源产品对照（见 round 根 `spec.md → ## 7. 开源对照` 与 `## 8. 参考地基`）：
 * 参考实现在 `github_ref/medplum/packages/hl7/src/connection.ts:232-283` 的 `parseMessages()`
 * 里只做**分帧**（按 VT 起始、FS+CR 结束）与**按连接编码解码**（`iconv.decode(contentBuffer, this.encoding)`），
 * 随后交给 `Hl7Message.parse(contentString)` 做段级解析。
 * 本产品沿用同一运行主路径：连接层负责「字节 → 已解码字符串」，本模块负责「字符串 → 段/字段/组件」，
 * 二者边界与源产品一致，解析失败只产出结构化错误码，不打断连接处理循环。
 */

/** MSH 段名固定占 3 字符，其后第 1 个字符即字段分隔符（MSH-1）。 */
export const MSH_SEGMENT_NAME = 'MSH';
const FIELD_SEPARATOR_OFFSET = 3;

/** 原始段：`fields[0]` 是段名，`fields[n]` 是第 n 个段位（MSH 的 fields[1] 即 MSH-2 编码字符）。 */
export interface RawSegment {
  readonly name: string;
  readonly fields: readonly string[];
  /** 在报文中的出现序号，用于「第几条 OBR / 哪个 OBX」这类定位 */
  readonly index: number;
}

/** 报文头切分结果：分隔符 + 编码字符 + 全部段（含 MSH 自身）。 */
export interface SplitMessage {
  readonly fieldSeparator: string;
  readonly componentSeparator: string;
  readonly repetitionSeparator: string;
  readonly escapeCharacter: string;
  readonly subcomponentSeparator: string;
  readonly segments: readonly RawSegment[];
}

export type SplitOutcome =
  | { readonly ok: true; readonly value: SplitMessage }
  | { readonly ok: false; readonly code: 'HL7_EMPTY_MESSAGE' | 'HL7_MISSING_MSH' | 'HL7_INVALID_FIELD_SEPARATOR'; readonly message: string; readonly excerpt: string | null };

/**
 * 判定一个字符是否可以作为字段分隔符。
 * HL7 规定分隔符应是可打印 ASCII，且不得为 CR/LF——现场若有站点把换行当分隔符，
 * 整条报文只能当一整段处理，产出错位字段，因此这里直接判为非法。
 */
function isValidFieldSeparator(ch: string | undefined): ch is string {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return false;
  return true;
}

function isBlank(ch: string | undefined): boolean {
  return ch === undefined || ch.trim() === '';
}

/**
 * 按 MLLP 分帧层交付的**已解码字符串**切分报文。
 *
 * 兼容点：RIS 与超声工作站发来的报文段结束符可能是 CR、LF 或 CRLF；
 * 段内出现空行直接跳过（不改变段序号）。
 */
export function splitMessage(content: string): SplitOutcome {
  const text = content.replace(/^\uFEFF/, '').trim();
  if (text === '') {
    return { ok: false, code: 'HL7_EMPTY_MESSAGE', message: '报文为空（仅含 MLLP 帧或无有效内容）', excerpt: null };
  }
  if (!text.slice(0, 3).toUpperCase().startsWith(MSH_SEGMENT_NAME)) {
    return { ok: false, code: 'HL7_MISSING_MSH', message: '报文未以 MSH 段开头，无法定位消息类型与控制号', excerpt: text.slice(0, 120) };
  }

  const fieldSeparator = text.charAt(FIELD_SEPARATOR_OFFSET);
  if (!isValidFieldSeparator(fieldSeparator)) {
    return {
      ok: false,
      code: 'HL7_INVALID_FIELD_SEPARATOR',
      message: 'MSH-1 字段分隔符缺失或为不可打印字符，无法按段位切分',
      excerpt: text.slice(0, 120),
    };
  }

  const sepIdx = text.indexOf(fieldSeparator, FIELD_SEPARATOR_OFFSET + 1);
  const encodingChars = sepIdx === -1 ? '' : text.slice(FIELD_SEPARATOR_OFFSET + 1, sepIdx);

  const rawLines = text.split(/\r\n|\r|\n/);
  const segments: RawSegment[] = [];
  for (const line of rawLines) {
    if (line.trim() === '') continue;
    const nameEnd = line.indexOf(fieldSeparator);
    if (nameEnd <= 0) continue;
    const name = line.slice(0, nameEnd).trim().toUpperCase();
    if (!/^[A-Z0-9]{2,3}$/.test(name)) continue;
    if (segments.length === 0) {
      // MSH 段：fields[1] 固定落编码字符，与后续段的 fields[1] 语义对齐（MSH-2）
      segments.push({ name, fields: [name, encodingChars, ...line.slice(nameEnd + 1).split(fieldSeparator)], index: 0 });
    } else {
      segments.push({ name, fields: [name, ...line.slice(nameEnd + 1).split(fieldSeparator)], index: segments.length });
    }
  }

  if (segments.length === 0) {
    return { ok: false, code: 'HL7_MISSING_MSH', message: '切分后没有得到任何有效段', excerpt: text.slice(0, 120) };
  }

  return {
    ok: true,
    value: {
      fieldSeparator,
      componentSeparator: encodingChars.charAt(0) || '^',
      repetitionSeparator: encodingChars.charAt(1) || '~',
      escapeCharacter: encodingChars.charAt(2) || '\\',
      subcomponentSeparator: encodingChars.charAt(3) || '&',
      segments,
    },
  };
}

/** 取指定段的第一条出现（HL7 允许重复段，取第一条为主，其余由调用方按 index 处理）。 */
export function firstSegment(segments: readonly RawSegment[], name: string): RawSegment | null {
  const upper = name.toUpperCase();
  return segments.find((s) => s.name === upper) ?? null;
}

/** 取指定段的所有出现（如多条 OBX、多条 OBR）。 */
export function allSegments(segments: readonly RawSegment[], name: string): RawSegment[] {
  const upper = name.toUpperCase();
  return segments.filter((s) => s.name === upper);
}

/**
 * 取段位。`position` 为 1 基的段位序号（如 PV1-3 传 3），MSH-2 亦即 MSH 的 fields[1]。
 * 空串与纯空白一律归一为 null——现场空值常见，交给调用方决定是缺项还是硬失败。
 */
export function field(segment: RawSegment | null, position: number): string | null {
  if (segment === null) return null;
  const raw = segment.fields[position];
  if (isBlank(raw)) return null;
  return (raw as string).trim();
}

/** 按组件分隔符切分段位（如 `P000123^^^RIS^MR` → ['P000123','','','RIS','MR']）。 */
export function components(value: string | null, componentSeparator: string): string[] {
  if (value === null) return [];
  return value.split(componentSeparator);
}

/** 取组件分隔后的第 n 个非空组件（1 基）。缺失时返回 null。 */
export function component(value: string | null, componentSeparator: string, index: number): string | null {
  const parts = components(value, componentSeparator);
  const raw = parts[index - 1];
  return isBlank(raw) ? null : (raw as string).trim();
}

/**
 * 取「标识类」段位的主标识 + 显示名 + 命名空间，如 OBR-4 = `US^超声检查^L`。
 * 命名空间落在第 3 组件，是本院 RIS 与 PACS 对齐申请号的关键。
 */
export interface CodeText {
  readonly code: string;
  readonly text: string | null;
  readonly system: string | null;
}

export function codeText(value: string | null, componentSeparator: string): CodeText | null {
  const code = component(value, componentSeparator, 1);
  if (code === null) return null;
  return {
    code,
    text: component(value, componentSeparator, 2),
    system: component(value, componentSeparator, 3),
  };
}