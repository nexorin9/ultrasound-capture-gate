/**
 * 真实规模语料：批量生成成对的 ORM^O01 / ORU^R01 **报文字节**，供规模验收按线缆口径跑判定。
 *
 * 为什么单独造这一层（而不是复用 `scale-acceptance.ts`）：
 * 那份规模集是在 `RuleGateInput` 上注入缺陷的，测的是「规则层一次判多久、对不对」；
 * 而 RIS/超声工作站现场真正送过来的是 **HL7 报文**——缺 tag 是「OBX 压根没这一行」、
 * 单位异常是「OBX-6 写了个不认识的串」、重复 OBX 是「同一条 OBX 送了两遍」、
 * 超长注释是「体位栏被工作站粘了一大段」、gb18030 是 **字节**层面的编码。
 * 这五类只有落到报文上才造得出来，注入到结构体上就变成了自娱自乐。
 *
 * 两条纪律：
 * 1. **完全确定性**。不取 `Math.random()`、不取 `Date.now()`——同一份语料跑两次
 *    判定结果与耗时统计口径必须一致，否则规模报告没法被 `git diff` 复核。
 * 2. **语料只负责"脏"**。判定阈值、是否阻断的期望由用例显式写死，不从判定结果反推；
 *    期望写错要在测试里红掉，而不是悄悄改口径。
 *
 * 语料里的申请号/检查号/就诊号均为 `*-SCALE-*` 占位串，不含任何真实标识。
 */

import iconv from 'iconv-lite';

import { REQUIRED_ACQUISITION_TAGS } from './rules';
import type { AcquisitionTag } from '../inbound/parsers/types';

export const WIRE_CORPUS_ID = 'ultrasound-capture-gate-wire-corpus';
export const WIRE_CORPUS_VERSION = '2026.10.1';

/** 报文编码。入站连接层按 MSH-8 / 连接配置二选一，这里两种都要覆盖。 */
export const WIRE_ENCODINGS = ['utf-8', 'gb18030'] as const;
export type WireEncoding = (typeof WIRE_ENCODINGS)[number];

/**
 * 缺陷类别：都是**报文内容**层面的「脏值」。
 *
 * 编码不进这一栏：gb18030 是**字节**层面的脏，与上面每一类都可以叠加，
 * 单列成一类会让人误以为「编码正常/异常」互斥。所以脏字节由 `WIRE_ENCODINGS`
 * 单独铺（每 5 条一条 gb18030），在报告里另有一张「编码分布 / 编码不变性」。
 */
export const WIRE_DEFECT_CLASSES = [
  'clean',
  'missing_tag',
  'unit_anomaly',
  'duplicate_obx',
  'overlong_note',
] as const;
export type WireDefectClass = (typeof WIRE_DEFECT_CLASSES)[number];

export const WIRE_DEFECT_LABELS: Readonly<Record<WireDefectClass, string>> = {
  clean: '完整合规',
  missing_tag: '必填 OBX 整行缺失',
  unit_anomaly: '单位异常（越界 / 不认识 / 空单位）',
  duplicate_obx: '重复 OBX（取值冲突）',
  overlong_note: '超长体位注释',
};

/**
 * 一个科室档位：开单侧的部位、检查类型、优先级，以及一条落在档内区间的干净参数表。
 * 取值来自 `calibration.ts` 的内置档（腹部 / 浅表），保证 clean 类确实不触发越界告警。
 */
export interface WireProfile {
  readonly key: string;
  /** OBR-4.1 检查项目码；`-ER` / `-BED` 后缀表示急诊 / 床旁 */
  readonly serviceCode: string;
  readonly serviceText: string;
  /** ORM 里的部位 OBX 值，用于门禁择档 */
  readonly bodyPart: string;
  readonly examType: '常规' | '急诊' | '床旁';
  /** OBR-5.1 优先级；S=加急，其余按常规 */
  readonly priority: string;
  /** 部位 OBX 之外的常规采集参数（含全部 6 个必填项） */
  readonly params: readonly WireParamSpec[];
  /** 非必填但真实存在的采集项（序列数）：缺它不阻断 */
  readonly optionalParams: readonly WireParamSpec[];
}

export interface WireParamSpec {
  readonly tag: AcquisitionTag;
  readonly valueType: 'NM' | 'TX';
  readonly value: string;
  readonly unit: string;
}

function p(tag: AcquisitionTag, value: string, unit = ''): WireParamSpec {
  const numeric = tag === 'FREQ' || tag === 'DEPTH' || tag === 'GAIN' || tag === 'FRAME_RATE' || tag === 'SERIES_NO';
  return { tag, valueType: numeric ? 'NM' : 'TX', value, unit };
}

const ABDOMEN_PARAMS: readonly WireParamSpec[] = [
  p('FREQ', '3.5', 'MHz'),
  p('DEPTH', '12', 'cm'),
  p('GAIN', '55', 'dB'),
  p('FRAME_RATE', '25', 'fps'),
  p('SCALE', '5cm 刻度/深度标尺'),
  p('POSITION', '仰卧位，剑突下'),
];

const SUPERFICIAL_PARAMS: readonly WireParamSpec[] = [
  p('FREQ', '10', 'MHz'),
  p('DEPTH', '3', 'cm'),
  p('GAIN', '45', 'dB'),
  p('FRAME_RATE', '40', 'fps'),
  p('SCALE', '1cm 刻度'),
  p('POSITION', '颈前横切'),
];

export const WIRE_PROFILES: readonly WireProfile[] = [
  {
    key: 'abdomen-routine',
    serviceCode: 'US-ABD',
    serviceText: '肝脏+胆囊超声',
    bodyPart: '肝脏+胆囊',
    examType: '常规',
    priority: 'R',
    params: ABDOMEN_PARAMS,
    optionalParams: [p('SERIES_NO', '3')],
  },
  {
    key: 'superficial-routine',
    serviceCode: 'US-SUP',
    serviceText: '甲状腺+颈部超声',
    bodyPart: '甲状腺',
    examType: '常规',
    priority: 'R',
    params: SUPERFICIAL_PARAMS,
    optionalParams: [p('SERIES_NO', '2')],
  },
  {
    key: 'abdomen-emergency',
    serviceCode: 'US-ABD-ER',
    serviceText: '肝脏+胆囊急诊超声',
    bodyPart: '肝脏+胆囊',
    examType: '急诊',
    priority: 'S',
    params: ABDOMEN_PARAMS,
    optionalParams: [p('SERIES_NO', '4')],
  },
];

/**
 * 20 条一循环的缺陷排布。脏数据占比 8/20 = 40%，与真实超声工作站上「四成报文带点毛病」
 * 的量级一致；比例写死在代码里而不是随机，是为了让报告里的占比每次都能对得上。
 */
const DEFECT_CYCLE: readonly WireDefectClass[] = [
  'clean',
  'clean',
  'clean',
  'missing_tag',
  'clean',
  'clean',
  'unit_anomaly',
  'clean',
  'clean',
  'missing_tag',
  'clean',
  'clean',
  'clean',
  'duplicate_obx',
  'clean',
  'missing_tag',
  'clean',
  'overlong_note',
  'clean',
  'missing_tag',
];

/** 每 5 条里挑 1 条走 gb18030，让编码维度与缺陷维度交叉覆盖（脏报文也有编码脏的时候）。 */
const GB18030_MODULUS = 5;

/** 体位注释超长到这个量级：工作站把上一次检查的备注粘了进来。 */
const OVERLONG_NOTE_REPEAT = 120;
const OVERLONG_NOTE_SEGMENT = '右侧卧位，剑突下可见肝实质回声，嘱患者屏气配合，';
export const OVERLONG_NOTE_MIN_LENGTH = 2000;

export function overlongNoteText(): string {
  return OVERLONG_NOTE_SEGMENT.repeat(OVERLONG_NOTE_REPEAT);
}

/** 界外取值：按 tag 给一个明显超出任何档位区间的数，用来触发 RULE_PARAM_OUT_OF_RANGE。 */
const OUT_OF_RANGE: Readonly<Record<'FREQ' | 'DEPTH' | 'GAIN' | 'FRAME_RATE', string>> = {
  FREQ: '99',
  DEPTH: '48',
  GAIN: '180',
  FRAME_RATE: '90',
};
const NUMERIC_TAGS = ['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE'] as const;
/** 工作站把单位写成中文（不是"不认识"，但同样没法折算到基线单位）。 */
const UNKNOWN_UNIT = '兆赫兹';
/** 重复 OBX 的冲突取值：比正常值大得多，保留首条后仍然在区间内。 */
const CONFLICT_VALUES: Readonly<Record<(typeof NUMERIC_TAGS)[number], string>> = {
  FREQ: '18',
  DEPTH: '35',
  GAIN: '160',
  FRAME_RATE: '75',
};

const FS = '|';
const DEVICE = 'SONO-SCALE';

function join(...segments: readonly string[][]): string {
  return segments.map((fields) => fields.join(FS)).join('\r');
}

/**
 * MSH 段。字段顺序与 `tests/hl7-parsers.test.ts` 的样例一致：
 * 第 2 个元素是编码字符（MSH-2 由分隔符位置隐含），解析层 `segments.ts` 会把它对齐到
 * 标准 MSH-n 序号上——这里若手抄错位，后面每个字段位都会跟着偏一格。
 */
function msh(messageType: string, controlId: string, sentAt: string): string[] {
  return ['MSH', '^~\\&', 'RIS', '超声科', 'RIS', 'HOSP-A', sentAt, '', messageType, controlId, 'P', '2.5'];
}

/** 2026-03-04 当天第 n 分钟 → HL7 TS（YYYYMMDDHHMMSS）。 */
function hl7Ts(minutesOfDay: number): string {
  const hour = String(Math.floor(minutesOfDay / 60)).padStart(2, '0');
  const minute = String(minutesOfDay % 60).padStart(2, '0');
  return `20260304${hour}${minute}00`;
}

/** ORU 采集时间固定落在开单后 20 分钟：既避开时间窗规则，又不用赌各档的时间窗口径。 */
const CAPTURE_DELAY_MINUTES = 20;

function obxSegment(setId: number, spec: WireParamSpec, observedAt: string): string[] {
  return ['OBX', String(setId), spec.valueType, spec.tag, '', spec.value, spec.unit, '', '2', observedAt, DEVICE];
}

export interface WireCorpusCase {
  readonly caseId: string;
  readonly sequence: number;
  readonly profileKey: string;
  readonly defectClass: WireDefectClass;
  readonly encoding: WireEncoding;
  /** ORM^O01 报文字节（未分帧，与连接层解码后的内容等价） */
  readonly orderBytes: Buffer;
  /** ORU^R01 报文字节 */
  readonly resultBytes: Buffer;
  readonly orderTimeRaw: string;
  readonly capturedAtRaw: string;
  /** 注入缺陷**之后**真正写进报文的 OBX（与线缆上的字节一一对应，供规则基线旁路对照） */
  readonly params: readonly WireParamSpec[];
  readonly optionalParams: readonly WireParamSpec[];
  /** 缺 tag 类注入了哪个必填项 */
  readonly injectedMissingTag: AcquisitionTag | null;
  /** 期望是否落到「待补」 */
  readonly expectBlocking: boolean;
  /** 期望报出的缺项 tag（按构造写死，不从判定结果反推） */
  readonly expectMissingTags: readonly AcquisitionTag[];
  /** 是否期望解析层留下 HL7_DUPLICATE_OBX 诊断 */
  readonly expectDuplicateDiagnostic: boolean;
  /** 是否期望参数检查里出现越界或单位未解析（不阻断，但必须看得见） */
  readonly expectUnitAnomaly: boolean;
  readonly note: string;
}

/**
 * 生成一批语料。`target` 默认 320 条（20 的整数倍，保证缺陷排布与编码配比都完整）。
 */
export function buildWireCorpus(target = 320): WireCorpusCase[] {
  const cases: WireCorpusCase[] = [];
  for (let i = 0; i < target; i += 1) {
    const defectClass = DEFECT_CYCLE[i % DEFECT_CYCLE.length] ?? 'clean';
    const encoding: WireEncoding = i % GB18030_MODULUS === GB18030_MODULUS - 1 ? 'gb18030' : 'utf-8';
    const profile = WIRE_PROFILES[i % WIRE_PROFILES.length] ?? WIRE_PROFILES[0]!;
    cases.push(buildCase(i, defectClass, encoding, profile));
  }
  return cases;
}

function buildCase(
  sequence: number,
  defectClass: WireDefectClass,
  encoding: WireEncoding,
  profile: WireProfile,
): WireCorpusCase {
  const seq = String(sequence).padStart(4, '0');
  const accession = `ACC-SCALE-${seq}`;
  const orderMinutes = 8 * 60 + (sequence % 120);
  const orderTimeRaw = hl7Ts(orderMinutes);
  const capturedAtRaw = hl7Ts(orderMinutes + CAPTURE_DELAY_MINUTES);

  const params = profile.params.map((spec) => ({ ...spec }));
  const optionalParams = profile.optionalParams.map((spec) => ({ ...spec }));
  let injectedMissingTag: AcquisitionTag | null = null;
  let duplicate: { tag: AcquisitionTag; value: string; unit: string } | null = null;
  let note = '';

  if (defectClass === 'missing_tag') {
    // 只从 6 个**必填**项里挑：SERIES_NO 缺了不阻断，混进来会把期望写错。
    injectedMissingTag = REQUIRED_ACQUISITION_TAGS[sequence % REQUIRED_ACQUISITION_TAGS.length] ?? 'FREQ';
    const at = params.findIndex((spec) => spec.tag === injectedMissingTag);
    if (at >= 0) params.splice(at, 1);
    note = `必填项 ${String(injectedMissingTag)} 的 OBX 整行未回传`;
  } else if (defectClass === 'unit_anomaly') {
    const tag = NUMERIC_TAGS[sequence % NUMERIC_TAGS.length] ?? 'FREQ';
    const at = params.findIndex((spec) => spec.tag === tag);
    const target = params[at];
    if (target !== undefined) {
      const variant = sequence % 3;
      if (variant === 0) {
        target.unit = UNKNOWN_UNIT;
        note = `${tag} 单位写成「${UNKNOWN_UNIT}」，无法折算到基线单位`;
      } else if (variant === 1) {
        target.value = OUT_OF_RANGE[tag];
        note = `${tag} 取值 ${OUT_OF_RANGE[tag]}，超出档位区间`;
      } else {
        target.unit = '';
        note = `${tag} OBX-6 单位为空`;
      }
    }
  } else if (defectClass === 'duplicate_obx') {
    const tag = NUMERIC_TAGS[sequence % NUMERIC_TAGS.length] ?? 'GAIN';
    duplicate = { tag, value: CONFLICT_VALUES[tag], unit: params.find((s) => s.tag === tag)?.unit ?? '' };
    note = `${tag} 送了两条 OBX 且取值冲突，按解析口径保留首条`;
  } else if (defectClass === 'overlong_note') {
    const at = params.findIndex((spec) => spec.tag === 'POSITION');
    const target = params[at];
    if (target !== undefined) {
      target.value = overlongNoteText();
      note = '体位注释被粘成超长文本';
    }
  } else {
    note = '完整合规的腹部/浅表常规采集';
  }

  const obx = [...params, ...optionalParams].map((spec, index) =>
    obxSegment(index + 1, spec, capturedAtRaw),
  );
  if (duplicate !== null) {
    obx.push(obxSegment(obx.length + 1, { tag: duplicate.tag, valueType: 'NM', value: duplicate.value, unit: duplicate.unit }, capturedAtRaw));
  }

  const orderText = join(
    msh('ORM^O01', `ORD-SCALE-${seq}`, orderTimeRaw),
    ['PID', '1', '', `PID-SCALE-${seq}`],
    ['PV1', '1', 'O', `VISIT-SCALE-${seq}`, '', '', 'US-BED-3'],
    ['ORC', 'RE', `ORC-SCALE-${seq}`],
    ['OBR', '1', '', `${accession}^^^RIS^ACC`, `${profile.serviceCode}^${profile.serviceText}`, profile.priority, '', orderTimeRaw],
    ['OBX', '1', 'TX', 'BODYPART', '', profile.bodyPart, '', '1', orderTimeRaw, DEVICE],
  );
  const resultText = join(
    msh('ORU^R01', `RES-SCALE-${seq}`, capturedAtRaw),
    ['OBR', '1', '', `EXAM-SCALE-${seq}^^^RIS^ACC`, `${profile.serviceCode}^${profile.serviceText}`, profile.priority, '', capturedAtRaw],
    ...obx,
  );

  return {
    caseId: `WIRE-SCALE-${seq}`,
    sequence,
    profileKey: profile.key,
    defectClass,
    encoding,
    orderBytes: iconv.encode(orderText, encoding),
    resultBytes: iconv.encode(resultText, encoding),
    orderTimeRaw,
    capturedAtRaw,
    params,
    optionalParams,
    injectedMissingTag,
    expectBlocking: defectClass === 'missing_tag',
    expectMissingTags: injectedMissingTag === null ? [] : [injectedMissingTag],
    expectDuplicateDiagnostic: defectClass === 'duplicate_obx',
    expectUnitAnomaly: defectClass === 'unit_anomaly',
    note,
  };
}

/**
 * 同一序号、同一缺陷类，换一种编码重造一份。
 *
 * 编码不变性验收要的就是「同样的字节内容、不同的字节编码，判出来必须一样」。
 * 不是把已有 bytes 转码（那等于换个读法），而是回到构造入口重新生成，
 * 保证两条链路各自完整地走了一遍编码器 + 解码器。
 */
export function buildWireCaseWithEncoding(
  source: WireCorpusCase,
  encoding: WireEncoding,
): WireCorpusCase {
  const profile = WIRE_PROFILES[source.sequence % WIRE_PROFILES.length] ?? WIRE_PROFILES[0]!;
  return buildCase(source.sequence, source.defectClass, encoding, profile);
}
