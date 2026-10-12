/**
 * 入站解析器入口：按 MSH-9 消息类型分派。
 *
 * 输入是连接层已经**按连接编码解码好的整条报文字符串**（分帧与 gb18030/utf-8 切换在
 * `src/inbound/mllp-connection.ts`，边界见 `segments.ts` 头部说明）；本模块只负责
 * 字符串 → 段/字段/组件 → 内部结构，不碰 socket 与字节流。
 *
 * **不抛裸异常**：任何失败都以结构化 `ParseResult` 返回，调用方（ACK 生成与审计）
 * 据此给对端回一条能看懂的负应答，而不是让进程里的 unhandled rejection 把常驻服务带下去。
 */

import { fail, parseError, type ParseResult } from './errors';
import { splitMessage, type SplitMessage } from './segments';
import { normalizeMessageKind, parseMessageType } from './msh';
import { parseOrderMessage } from './order';
import { parseSchedulingMessage } from './scheduling';
import { parseResultMessage } from './result';
import { SUPPORTED_MESSAGE_KINDS, type ParsedInboundMessage } from './types';

export * from './types';
export * from './errors';
export { splitMessage, field, component, components, codeText, firstSegment, allSegments } from './segments';
export { parseMessageType, normalizeMessageKind, parseMshCommon } from './msh';
export { parseOrderMessage, findBodyPartObx } from './order';
export { parseSchedulingMessage } from './scheduling';
export { parseResultMessage, resolveAcquisitionTag, ACQUISITION_IDENTIFIERS } from './result';

/** 消息类型 → 解析器。 */
export function parseSplitMessage(split: SplitMessage): ParseResult<ParsedInboundMessage> {
  const msh = split.segments[0];
  const rawType = msh === undefined ? null : fieldOfMshNine(msh);
  if (rawType === null) {
    // 交给具体解析器统一产出 MSH-9 缺失的结构化错误，避免两处措辞不一致。
    return parseOrderMessage(split);
  }
  const kind = normalizeMessageKind(parseMessageType(rawType));
  switch (kind) {
    case 'ORM^O01':
      return parseOrderMessage(split);
    case 'OMG^O01':
      return parseSchedulingMessage(split);
    case 'ORU^R01':
      return parseResultMessage(split);
    default:
      return fail(
        parseError(
          'HL7_UNSUPPORTED_MESSAGE_TYPE',
          'MSH',
          'MSH-9',
          `不支持的消息类型 "${rawType}"；本端口只接收 ${SUPPORTED_MESSAGE_KINDS.join(' / ')}`,
          rawType,
        ),
      );
  }
}

function fieldOfMshNine(msh: SplitMessage['segments'][number]): string | null {
  const value = msh.fields[9];
  return value === undefined || value === '' ? null : value;
}

/** 解析一条已解码的入站报文字符串。 */
export function parseHl7Message(content: string): ParseResult<ParsedInboundMessage> {
  const split = splitMessage(content);
  if (!split.ok) {
    return fail(
      parseError(
        split.code,
        split.code === 'HL7_MISSING_MSH' ? null : 'MSH',
        split.code === 'HL7_INVALID_FIELD_SEPARATOR' ? 'MSH-1' : null,
        split.message,
        split.excerpt,
      ),
    );
  }
  return parseSplitMessage(split.value);
}