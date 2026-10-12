/**
 * OMG^O01 解析：RIS 下达检查预约 / 排队信息。
 *
 * 本轮必填段位：MSH-10（见 msh.ts）、SCH-1 预约号。
 * 预约号只用于叫号台与工作列表排序，不参与三键绑定，因此取不到时按硬失败拒收——
 * 没有预约号的排队报文对超声科室没有可执行含义。
 */

import { fail, parseError, succeed, type ParseResult } from './errors';
import { component, field, firstSegment, type SplitMessage } from './segments';
import { parseMshCommon } from './msh';
import type { SchedulingMessage } from './types';

export function parseSchedulingMessage(split: SplitMessage): ParseResult<SchedulingMessage> {
  const msh = parseMshCommon(split);
  if (!msh.ok) return msh;

  const sch = firstSegment(split.segments, 'SCH');
  const appointmentId = component(field(sch, 1), split.componentSeparator, 1);
  if (appointmentId === null) {
    return fail(
      parseError(
        'HL7_MISSING_FIELD',
        'SCH',
        'SCH-1',
        sch === null ? '缺 SCH 排程段，取不到预约号（SCH-1）' : 'SCH 在但 SCH-1 为空，取不到预约号',
        sch?.fields.join('|') ?? null,
      ),
    );
  }

  return succeed<SchedulingMessage>({
    ...msh.value,
    kind: 'OMG^O01',
    appointmentId,
    appointmentText: component(field(sch, 1), split.componentSeparator, 2),
    appointmentSystem: component(field(sch, 1), split.componentSeparator, 3),
  });
}