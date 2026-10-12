/**
 * 入站 HL7 v2 → 内部结构。
 *
 * 命名按院内口语：申请号 = RIS 下发的检查申请标识（OBR-3），
 * 检查号 = 超声工作站回传本次检查的标识（OBR-3），两者与患者标识共同构成三键实体绑定
 * （见 round 根 `plan.md → src/domain/binding.ts`）。本模块只负责**取值**，
 * 不做绑定与判定——绑定歧义必须拒收，不在此处模糊匹配。
 */

import type { CodeText } from './segments';

/** MSH 公共段：三条入站消息共用。 */
export interface MshCommon {
  /** MSH-10 消息控制号，与检查号共同构成幂等键的一部分 */
  readonly controlId: string;
  /** MSH-9 消息类型原文，如 `ORM^O01` */
  readonly messageTypeRaw: string;
  /** MSH-9 消息类型结构化：动作码 ^ 触发事件 ^ 结构 */
  readonly messageType: MessageType;
  /** MSH-7 报文时间（原文保留，不在此处做时区换算） */
  readonly sentAt: string | null;
  /** MSH-3 发送应用 */
  readonly sendingApplication: string | null;
  /** MSH-4 发送机构 */
  readonly sendingFacility: string | null;
  /** MSH-12 版本号 */
  readonly versionId: string | null;
  /** MSH-11 报文处理 ID：P=生产、D=调试 */
  readonly processingId: string | null;
}

export interface MessageType {
  /** 动作码，`ORM` / `OMG` / `ORU` */
  readonly code: string;
  readonly triggerEvent: string | null;
  readonly structure: string | null;
}

/** 采集参数标签：与准入判定的必填项一一对应。 */
export const ACQUISITION_TAGS = [
  'FREQ',
  'DEPTH',
  'GAIN',
  'FRAME_RATE',
  'SCALE',
  'POSITION',
  'SERIES_NO',
] as const;

export type AcquisitionTag = (typeof ACQUISITION_TAGS)[number];

export const ACQUISITION_TAG_LABELS: Record<AcquisitionTag, string> = {
  FREQ: '频率',
  DEPTH: '深度',
  GAIN: '增益',
  FRAME_RATE: '帧率',
  SCALE: '标尺',
  POSITION: '体位注释',
  SERIES_NO: '序列数',
};

/** 采集参数的取值域：数值型用于区间门禁，文本型用于必填与体位注释。 */
export type AcquisitionValueKind = 'number' | 'text';

export const ACQUISITION_VALUE_KINDS: Record<AcquisitionTag, AcquisitionValueKind> = {
  FREQ: 'number',
  DEPTH: 'number',
  GAIN: 'number',
  FRAME_RATE: 'number',
  SCALE: 'text',
  POSITION: 'text',
  SERIES_NO: 'number',
};

/** 一条采集参数 OBX。 */
export interface AcquisitionParam {
  readonly tag: AcquisitionTag;
  /** OBX-3.1 标识码原文（归一为大写） */
  readonly identifier: string;
  /** OBX-5 值原文；空值时为 null 并记 HL7_EMPTY_VALUE */
  readonly value: string | null;
  /** 值域为数值时的解析结果；非数值或文本型时为 null */
  readonly numeric: number | null;
  /** OBX-6 单位；数值型缺单位时记 HL7_MISSING_UNIT，交由参数区间基线决定是否可判读 */
  readonly unit: string | null;
  /** OBX-1 集合序号，用于重复 OBX 的先后判定 */
  readonly setId: number | null;
  /** 同名标签出现多次时，保留的是第几条 */
  readonly occurrence: number;
}

/** ORM^O01：RIS 下达检查医嘱，建立采集记录（已下达）。 */
export interface OrderMessage extends MshCommon {
  readonly kind: 'ORM^O01';
  /** PV1-3.1 就诊号（住院号 / 门诊就诊号） */
  readonly visitNumber: string;
  /** PV1-1 患者类别原始值 */
  readonly patientClass: string | null;
  /** PV1-7 负责的病区/诊室（工作列表按科室归集用），CE 型：码 + 显示名 */
  readonly location: CodeText | null;
  /** PID-3.1 患者标识；缺省为 null，交由三键绑定阶段按缺键拒收 */
  readonly patientIdentifier: string | null;
  /** ORC-2.1 医嘱控制号 */
  readonly orderControlId: string;
  /** OBR-3 申请号（RIS 主键，三键之一） */
  readonly accessionNumber: string;
  /** OBR-4 检查项目 */
  readonly service: CodeText;
  /** OBR-5 优先级（如 STAT） */
  readonly priority: string | null;
  /** 部位 OBX（如「肝脏+胆囊」）；缺省为 null 且记 HL7_MISSING_OBX 诊断 */
  readonly bodyPart: CodeText | null;
}

/** OMG^O01：RIS 下达检查预约 / 排队信息。 */
export interface SchedulingMessage extends MshCommon {
  readonly kind: 'OMG^O01';
  /** SCH-1.1 预约号 */
  readonly appointmentId: string;
  /** SCH-1.2 预约项显示名 */
  readonly appointmentText: string | null;
  /** SCH-1.3 预约来源系统 */
  readonly appointmentSystem: string | null;
}

/** ORU^R01：超声工作站回传采集元数据与图像序列说明。 */
export interface ResultMessage extends MshCommon {
  readonly kind: 'ORU^R01';
  /** OBR-3 检查号（三键之一） */
  readonly accessionNumber: string;
  /** OBR-4 检查项目；部分工作站不回传，退化为 null */
  readonly service: CodeText | null;
  /** OBR-7 采集时间原文 */
  readonly observationDateTime: string | null;
  /** OBR-32 主阅片技师标识（可选） */
  readonly performingStaffId: string | null;
  /** 采集参数键值表，键为 AcquisitionTag */
  readonly params: Readonly<Partial<Record<AcquisitionTag, AcquisitionParam>>>;
  /** 缺失的必填采集参数标签；非空即由判定引擎转「待补」 */
  readonly missingTags: readonly AcquisitionTag[];
  /** 非本轮认定的 OBX（如设备私有项），保留原文供排查 */
  readonly unknownObx: readonly { readonly identifier: string; readonly value: string | null }[];
}

export type ParsedInboundMessage = OrderMessage | SchedulingMessage | ResultMessage;

/** 本轮支持的入站消息类型。 */
export const SUPPORTED_MESSAGE_KINDS = ['ORM^O01', 'OMG^O01', 'ORU^R01'] as const;
export type SupportedMessageKind = (typeof SUPPORTED_MESSAGE_KINDS)[number];