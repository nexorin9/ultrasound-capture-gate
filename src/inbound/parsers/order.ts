/**
 * ORM^O01 解析：RIS 下达检查医嘱，建立采集记录（已下达）。
 *
 * 必填段位（缺一即拒收，说明缺哪一段位）：MSH-10（见 msh.ts）、PV1-3 就诊号、ORC-2 医嘱控制号、
 * OBR-3 申请号、OBR-4 检查项目、OBR-5 优先级。
 *
 * **部位 OBX 走降级而非拒收**：部位是技师实际扫查部位的对照基准，工作站漏填时记录仍要建起来
 * （状态进「已下达」，缺项由判定引擎在采集提交时点提示），否则一条脏报文就会让整张检查单
 * 在超声科室凭空消失——那是解析器不该替业务做的决定。
 */

import { diagnostic, fail, parseError, succeed, type Hl7Diagnostic, type ParseResult } from './errors';
import { codeText, component, field, firstSegment, allSegments, type CodeText, type SplitMessage } from './segments';
import { parseMshCommon } from './msh';
import type { OrderMessage } from './types';

const BODYPART_IDENTIFIERS = new Set(['BODYPART', 'BODY_PART', 'EXAMPART', '检查部位', '部位']);

/** 从 ORU/ORM 的 OBX 集合里认部位项；返回首个命中的标识文本与命名空间。 */
export function findBodyPartObx(split: SplitMessage): { readonly identifier: string; readonly value: string | null } | null {
  for (const obx of allSegments(split.segments, 'OBX')) {
    const identifier = codeText(field(obx, 3), split.componentSeparator);
    if (identifier === null) continue;
    if (!BODYPART_IDENTIFIERS.has(identifier.code.toUpperCase())) continue;
    return { identifier: identifier.code, value: field(obx, 5) };
  }
  return null;
}

/** OBX 值类型为 TX/FT/ID 的原文，用于部位这类自由文本。 */
function bodyPartCodeText(split: SplitMessage): CodeText | null {
  const hit = findBodyPartObx(split);
  if (hit === null || hit.value === null) return null;
  return { code: hit.identifier, text: hit.value, system: null };
}

export function parseOrderMessage(split: SplitMessage): ParseResult<OrderMessage> {
  const msh = parseMshCommon(split);
  if (!msh.ok) return msh;

  const diagnostics: Hl7Diagnostic[] = [];

  const pv1 = firstSegment(split.segments, 'PV1');
  const visitNumber = component(field(pv1, 3), split.componentSeparator, 1);
  if (visitNumber === null) {
    return fail(
      parseError(
        'HL7_MISSING_FIELD',
        'PV1',
        'PV1-3',
        pv1 === null ? '缺 PV1 就诊段，取不到就诊号（PV1-3）' : 'PV1 在但 PV1-3 为空，取不到就诊号',
        pv1?.fields.join('|') ?? null,
      ),
      diagnostics,
    );
  }

  const orc = firstSegment(split.segments, 'ORC');
  const orderControlId = component(field(orc, 2), split.componentSeparator, 1);
  if (orderControlId === null) {
    return fail(
      parseError(
        'HL7_MISSING_FIELD',
        'ORC',
        'ORC-2',
        orc === null ? '缺 ORC 医嘱段，取不到医嘱控制号（ORC-2）' : 'ORC 在但 ORC-2 为空，取不到医嘱控制号',
        orc?.fields.join('|') ?? null,
      ),
      diagnostics,
    );
  }

  const obr = firstSegment(split.segments, 'OBR');
  if (obr === null) {
    return fail(
      parseError('HL7_MISSING_SEGMENT', 'OBR', null, '缺 OBR 观察结果段，取不到申请号与检查项目', null),
      diagnostics,
    );
  }

  const accessionNumber = component(field(obr, 3), split.componentSeparator, 1);
  if (accessionNumber === null) {
    return fail(
      parseError('HL7_MISSING_FIELD', 'OBR', 'OBR-3', 'OBR-3 申请号为空，三键绑定缺申请号即拒收', obr.fields.join('|')),
      diagnostics,
    );
  }

  const service = codeText(field(obr, 4), split.componentSeparator);
  if (service === null) {
    return fail(
      parseError('HL7_MISSING_FIELD', 'OBR', 'OBR-4', 'OBR-4 检查项目为空，无法归集到检查类别', obr.fields.join('|')),
      diagnostics,
    );
  }

  const priority = component(field(obr, 5), split.componentSeparator, 1);
  if (priority === null) {
    return fail(
      parseError('HL7_MISSING_FIELD', 'OBR', 'OBR-5', 'OBR-5 优先级为空，加急与常规无法分流', obr.fields.join('|')),
      diagnostics,
    );
  }

  const bodyPart = bodyPartCodeText(split);
  if (bodyPart === null) {
    diagnostics.push(
      diagnostic(
        'HL7_MISSING_OBX',
        'OBX',
        'OBX-3(BODYPART)',
        '医嘱未带部位 OBX：记录仍按「已下达」建立，采集提交时若无体位注释则整体转「待补」',
      ),
    );
  }

  const pid = firstSegment(split.segments, 'PID');
  const patientIdentifier = component(field(pid, 3), split.componentSeparator, 1);

  return succeed<OrderMessage>(
    {
      ...msh.value,
      kind: 'ORM^O01',
      visitNumber,
      patientClass: field(pv1, 1),
      location: codeText(field(pv1, 7), split.componentSeparator),
      patientIdentifier,
      orderControlId,
      accessionNumber,
      service,
      priority,
      bodyPart,
    },
    diagnostics,
  );
}