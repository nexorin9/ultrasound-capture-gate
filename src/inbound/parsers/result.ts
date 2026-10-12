/**
 * ORU^R01 解析：超声工作站回传采集元数据与图像序列说明。
 *
 * 必填段位：MSH-10（见 msh.ts）、OBR-3 检查号（与 ORM^O01 的申请号构成三键绑定的一环）。
 *
 * **采集参数 OBX 一律降级不拒收**：频率/深度/增益/帧率/标尺/体位注释/序列数任一缺失，
 * 解析仍然成功，缺项写进 `missingTags` 并逐项记诊断，由准入判定引擎决定是否转「待补」。
 * 这正是本产品的主场景——技师漏填参数时看板要给「本次采集：缺 2 项」，
 * 而不是让整条回传报文被解析器丢掉、技师在界面上看不到任何反馈。
 */

import {
  diagnostic,
  fail,
  parseError,
  succeed,
  type Hl7Diagnostic,
  type ParseResult,
} from './errors';
import { codeText, component, field, firstSegment, allSegments, type SplitMessage } from './segments';
import { parseMshCommon } from './msh';
import {
  ACQUISITION_TAGS,
  ACQUISITION_TAG_LABELS,
  ACQUISITION_VALUE_KINDS,
  type AcquisitionParam,
  type AcquisitionTag,
  type ResultMessage,
} from './types';

/**
 * OBX-3.1 标识码 → 采集参数标签。
 * 前四项是国际标准里现成的 OBX 标识；后三项（标尺、体位注释、序列数）在标准中没有统一标识，
 * 各工作站拼法不一，故按院内常见写法收敛出候选别名，取不到就落到 unknownObx 供排查。
 */
export const ACQUISITION_IDENTIFIERS: Readonly<Record<string, AcquisitionTag>> = {
  FREQ: 'FREQ',
  FREQUENCY: 'FREQ',
  TXFREQ: 'FREQ',
  频率: 'FREQ',
  DEPTH: 'DEPTH',
  DPTH: 'DEPTH',
  深度: 'DEPTH',
  GAIN: 'GAIN',
  TOTGAIN: 'GAIN',
  TOTALGAIN: 'GAIN',
  增益: 'GAIN',
  FRAME_RATE: 'FRAME_RATE',
  FRAMERATE: 'FRAME_RATE',
  FR: 'FRAME_RATE',
  帧率: 'FRAME_RATE',
  SCALE: 'SCALE',
  IMGDISP: 'SCALE',
  标尺: 'SCALE',
  POSITION: 'POSITION',
  POS: 'POSITION',
  POSITION_ANNOTATION: 'POSITION',
  体位注释: 'POSITION',
  体位: 'POSITION',
  SERIES_NO: 'SERIES_NO',
  SERIESNUMBER: 'SERIES_NO',
  SERIES: 'SERIES_NO',
  IMG_SERIES_NO: 'SERIES_NO',
  序列数: 'SERIES_NO',
};

export function resolveAcquisitionTag(identifier: string | null): AcquisitionTag | null {
  if (identifier === null) return null;
  const key = identifier.trim().toUpperCase();
  return ACQUISITION_IDENTIFIERS[key] ?? null;
}

function parseNumeric(raw: string): number | null {
  // 工作站可能回「12.0」「12,5」（逗号小数点）或带单位尾巴，这里只做保守清洗后判有限数。
  const cleaned = raw.replace(/,/g, '.').replace(/[^\d.\-+eE]/g, '');
  if (cleaned === '') return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/** 解析 ORU^R01。 */
export function parseResultMessage(split: SplitMessage): ParseResult<ResultMessage> {
  const msh = parseMshCommon(split);
  if (!msh.ok) return msh;

  const diagnostics: Hl7Diagnostic[] = [];

  const obr = firstSegment(split.segments, 'OBR');
  if (obr === null) {
    return fail(
      parseError('HL7_MISSING_SEGMENT', 'OBR', null, '缺 OBR 观察结果段，取不到检查号（OBR-3）', null),
      diagnostics,
    );
  }

  const accessionNumber = component(field(obr, 3), split.componentSeparator, 1);
  if (accessionNumber === null) {
    return fail(
      parseError(
        'HL7_MISSING_FIELD',
        'OBR',
        'OBR-3',
        'OBR-3 检查号为空，无法与已下达的采集记录对上',
        obr.fields.join('|'),
      ),
      diagnostics,
    );
  }

  const params: Partial<Record<AcquisitionTag, AcquisitionParam>> = {};
  const unknownObx: { identifier: string; value: string | null }[] = [];

  for (const obx of allSegments(split.segments, 'OBX')) {
    const identifierText = codeText(field(obx, 3), split.componentSeparator);
    if (identifierText === null) {
      diagnostics.push(
        diagnostic('HL7_EMPTY_VALUE', 'OBX', 'OBX-3', `第 ${obx.index} 条 OBX 没有标识（OBX-3），该条已跳过`),
      );
      continue;
    }

    const tag = resolveAcquisitionTag(identifierText.code);
    if (tag === null) {
      unknownObx.push({ identifier: identifierText.code, value: field(obx, 5) });
      diagnostics.push(
        diagnostic(
          'HL7_UNKNOWN_OBX',
          'OBX',
          'OBX-3',
          `第 ${obx.index} 条 OBX 标识 "${identifierText.code}" 不在本轮认定的采集参数内，已按未知项留档`,
        ),
      );
      continue;
    }

    const rawValue = field(obx, 5);
    const unit = field(obx, 6);
    const setIdRaw = field(obx, 1);
    const setId = setIdRaw === null ? null : Number(setIdRaw);
    const valueKind = ACQUISITION_VALUE_KINDS[tag];

    let numeric: number | null = null;
    if (rawValue === null) {
      diagnostics.push(
        diagnostic('HL7_EMPTY_VALUE', 'OBX', 'OBX-5', `${ACQUISITION_TAG_LABELS[tag]}（OBX-5）为空，计为缺项`),
      );
    } else if (valueKind === 'number') {
      numeric = parseNumeric(rawValue);
      if (numeric === null) {
        diagnostics.push(
          diagnostic(
            'HL7_INVALID_NUMBER',
            'OBX',
            'OBX-5',
            `${ACQUISITION_TAG_LABELS[tag]} 的值 "${rawValue}" 不是数值，参数区间门禁将跳过该项`,
          ),
        );
      } else if (unit === null) {
        diagnostics.push(
          diagnostic(
            'HL7_MISSING_UNIT',
            'OBX',
            'OBX-6',
            `${ACQUISITION_TAG_LABELS[tag]} 缺单位（OBX-6），需按参数基线确认量纲后才可比对`,
          ),
        );
      }
    }

    const existing = params[tag];
    if (existing !== undefined) {
      diagnostics.push(
        diagnostic(
          'HL7_DUPLICATE_OBX',
          'OBX',
          `OBX-3(${tag})`,
          existing.value === rawValue
            ? `${ACQUISITION_TAG_LABELS[tag]} 出现重复 OBX 且取值一致，保留首条`
            : `${ACQUISITION_TAG_LABELS[tag]} 出现取值冲突的重复 OBX（先 "${existing.value ?? '空'}" 后 "${rawValue ?? '空'}"），保留首条并转「待补」待技师确认`,
        ),
      );
      continue;
    }

    params[tag] = {
      tag,
      identifier: identifierText.code.toUpperCase(),
      value: rawValue,
      numeric,
      unit,
      setId: setId !== null && Number.isFinite(setId) ? setId : null,
      occurrence: 1,
    };
  }

  const missingTags = ACQUISITION_TAGS.filter((tag) => params[tag] === undefined);
  for (const tag of missingTags) {
    diagnostics.push(
      diagnostic('HL7_MISSING_OBX', 'OBX', `OBX-3(${tag})`, `采集参数缺 ${ACQUISITION_TAG_LABELS[tag]}`),
    );
  }

  return succeed<ResultMessage>(
    {
      ...msh.value,
      kind: 'ORU^R01',
      accessionNumber,
      service: codeText(field(obr, 4), split.componentSeparator),
      observationDateTime: field(obr, 7),
      performingStaffId: component(field(obr, 32), split.componentSeparator, 1),
      params,
      missingTags,
      unknownObx,
    },
    diagnostics,
  );
}