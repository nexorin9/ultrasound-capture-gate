/**
 * MSH 公共段解析与消息类型分派。
 *
 * 分派依据 MSH-9。本轮只认三条入站消息：ORM^O01（检查医嘱）、OMG^O01（预约/排队）、
 * ORU^R01（采集元数据回传）；其余类型（如 ACK、ADT）属于其他系统的报文，
 * 落在本监听端口上即为对端接错端口或配错路由，记 HL7_UNSUPPORTED_MESSAGE_TYPE 拒收。
 */

import { fail, parseError, succeed, type ParseResult } from './errors';
import { allSegments, codeText, components, field, firstSegment, type SplitMessage } from './segments';
import { SUPPORTED_MESSAGE_KINDS, type MshCommon, type MessageType } from './types';

/** 由 MSH-9 原文拆出动作码 / 触发事件 / 结构。 */
export function parseMessageType(raw: string, componentSeparator = '^'): MessageType {
  const parts = components(raw, componentSeparator);
  const code = (parts[0] ?? '').trim();
  const triggerEvent = (parts[1] ?? '').trim();
  const structure = (parts[2] ?? '').trim();
  return {
    code,
    triggerEvent: triggerEvent === '' ? null : triggerEvent,
    structure: structure === '' ? null : structure,
  };
}

/**
 * 归一为受支持的消息类型字符串（`orm^o01` → `ORM^O01`），不受支持返回 null。
 *
 * 现场 RIS 常见 MSH-9 只给到两段（`ORM^O01`），MSH-9.3 结构段留空；
 * 这类单事件消息的触发事件本身就是结构（O01 / R01），故结构缺失时回落用触发事件比对。
 */
export function normalizeMessageKind(messageType: MessageType): string | null {
  const structure = messageType.structure ?? messageType.triggerEvent;
  if (structure === null) return null;
  const kind = `${messageType.code.toUpperCase()}^${structure.toUpperCase()}`;
  return (SUPPORTED_MESSAGE_KINDS as readonly string[]).includes(kind) ? kind : null;
}

/**
 * 解析 MSH 公共段。
 *
 * 必填：MSH-9（消息类型）、MSH-10（消息控制号）。
 * MSH-10 缺失时后续幂等键与审计定位都无从谈起，故按硬失败处理。
 */
export function parseMshCommon(split: SplitMessage): ParseResult<MshCommon> {
  const msh = firstSegment(split.segments, 'MSH');
  const rawType = field(msh, 9);
  if (rawType === null) {
    return fail(
      parseError(
        'HL7_MISSING_FIELD',
        'MSH',
        'MSH-9',
        '缺 MSH-9 消息类型，无法决定这条报文该由哪个解析器接手',
        msh?.fields.join('|') ?? null,
      ),
    );
  }
  const messageType = parseMessageType(rawType);
  if (normalizeMessageKind(messageType) === null) {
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

  const controlId = field(msh, 10);
  if (controlId === null) {
    return fail(
      parseError(
        'HL7_MISSING_FIELD',
        'MSH',
        'MSH-10',
        '缺 MSH-10 消息控制号，幂等键与审计定位依赖该字段',
        msh?.fields.join('|') ?? null,
      ),
    );
  }

  return succeed({
    controlId,
    messageTypeRaw: rawType,
    messageType,
    sentAt: field(msh, 7),
    sendingApplication: field(msh, 3),
    sendingFacility: field(msh, 4),
    versionId: field(msh, 12),
    processingId: field(msh, 11),
  });
}

/** 取出指定类型的全部段（如 OBR）。 */
export function segmentsOf(split: SplitMessage, name: string) {
  return allSegments(split.segments, name);
}

/** 供各消息解析器复用的取值助手：段位 + 组件。 */
export { codeText };