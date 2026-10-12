/**
 * 对照实验样例集：把「现场卡住的那一下」写成可重复执行的规则层输入。
 *
 * 用途只有一个——给 Task 9（降级与基准对照）、Task 35（门禁对照跑分）、
 * Task 36（数百条规模验收）提供**同一批输入**。三条链路必须喂完全相同的样例，
 * 否则「模型比规则多看出了什么」这句话没有意义。
 *
 * 样例按四类编排（与 Task 9 的四类现场对应）：
 * - `clean` 干净采集：参数齐、值在容差内、时窗内 → 规则层应放行；
 * - `combination` 组合缺陷：两处以上缺陷叠在一起 → 规则层应给齐缺项与越界；
 * - `note_conflict` 注释冲突：数值都在容差内，但体位注释/标尺/准备事项自相矛盾
 *   → **规则层看不见**，留给模型判读，是 recall/precision 的分水岭。
 *   例外写在样例自己的 `expectation` 里：标尺与深度的量程矛盾一旦成为**可判定的
 *   跨字段冲突**，组合缺陷规则会先一步拦下（见 ACC-NOTE-002），这时它就不再是
 *   「规则层看不见」的对照组，标注按实际行为改，不拿旧标注当答案。
 * - `dirty` 脏数据：非数值、单位不认识、时间串解析不了 → 规则层应可观测地报出来，
 *   而不是静默当界外。
 *
 * 本模块**只构造输入**，不做任何判定——判定仍由 `evaluateRuleGate` 负责。
 * 每条样例带 `expectation`，标注「按现场语义应当怎样」，供后续算召回/误报；
 * 标注本身不参与门禁，避免「拿答案当输入」。
 */

import type { AcquisitionParam, AcquisitionTag } from '../inbound/parsers/types';
import type { RuleGateInput, RuleGateResult } from './rules';
import { evaluateRuleGate } from './rules';
import type { CalibrationTable } from './calibration';
import { defaultCalibrationTable } from './calibration';

/** 样例集标识与版本：进 manifest 与 JSONL，样例集改动后必须升版本号。 */
export const SAMPLE_SET_ID = 'ultrasound-capture-gate-sample-set';
export const SAMPLE_SET_VERSION = '2026.10.2';

export const SAMPLE_CATEGORIES = ['clean', 'combination', 'note_conflict', 'dirty'] as const;
export type SampleCategory = (typeof SAMPLE_CATEGORIES)[number];

export const SAMPLE_CATEGORY_LABELS: Record<SampleCategory, string> = {
  clean: '干净采集',
  combination: '组合缺陷',
  note_conflict: '注释冲突',
  dirty: '脏数据',
};

export interface SampleExpectation {
  /** 按现场语义，规则层应判出的缺项标签 */
  readonly missingTags: readonly string[];
  /** 按现场语义，规则层是否应给出阻断（进不了人工确认队列） */
  readonly hasBlocking: boolean;
  /** 规则层结构上判不出来的疑点：留给模型判读，用于算召回 */
  readonly modelOnly: readonly string[];
  /** 这条样例在模拟什么现场 */
  readonly note: string;
}

export interface SampleCase {
  readonly caseId: string;
  readonly category: SampleCategory;
  readonly title: string;
  readonly input: RuleGateInput;
  readonly expectation: SampleExpectation;
}

export interface EvaluatedSample {
  readonly sample: SampleCase;
  readonly result: RuleGateResult;
}

/* ------------------------------------------------------------------ *
 * 构造工具
 * ------------------------------------------------------------------ */

function param(
  tag: AcquisitionTag,
  value: string | null,
  numeric: number | null,
  unit: string | null,
): AcquisitionParam {
  return { tag, identifier: tag, value, numeric, unit, setId: 1, occurrence: 1 };
}

function num(tag: AcquisitionTag, value: number, unit: string): AcquisitionParam {
  return param(tag, String(value), value, unit);
}

function text(tag: AcquisitionTag, value: string | null): AcquisitionParam {
  return param(tag, value, null, null);
}

type ParamMap = Readonly<Record<string, AcquisitionParam>>;

function gateInput(
  recordKey: string,
  parts: {
    readonly bodyPart: string | null;
    readonly examType: string | null;
    readonly urgency: string | null;
    readonly orderTime: string | null;
    readonly capturedAt: string | null;
    readonly params: ParamMap;
  },
): RuleGateInput {
  return {
    recordKey,
    bodyPart: parts.bodyPart,
    examType: parts.examType,
    urgency: parts.urgency,
    orderTime: parts.orderTime,
    capturedAt: parts.capturedAt,
    params: parts.params as RuleGateInput['params'],
  };
}

function sample(
  caseId: string,
  category: SampleCategory,
  title: string,
  input: RuleGateInput,
  expectation: SampleExpectation,
): SampleCase {
  return { caseId, category, title, input, expectation };
}

/* ------------------------------------------------------------------ *
 * 样例集本体
 * ------------------------------------------------------------------ */

/** 常规采集时间：2026-03-04 上午开单，同日完成。 */
const D = '2026-03-04';

/**
 * 构造样例集。
 *
 * **纯函数、无随机、无当前时间**：同一份代码任何时候跑出来的样例集逐字节相同，
 * 否则「两次导出字节一致」这条验收就失去意义。
 */
export function buildSampleSet(): readonly SampleCase[] {
  return [
    /* ---------- clean：干净采集，规则层应放行 ---------- */
    sample(
      'ACC-CLEAN-001',
      'clean',
      '腹部常规：肝脏+胆囊，六项必填齐、值在档内、当日完成',
      gateInput('ACC-CLEAN-001', {
        bodyPart: '肝脏+胆囊',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T09:00:00`,
        capturedAt: `${D}T09:35:00`,
        params: {
          FREQ: num('FREQ', 3.5, 'MHz'),
          DEPTH: num('DEPTH', 12, 'cm'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '仰卧'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '标准腹部常规流程：档位命中腹部，无缺项、无界外、35 分钟完成。',
      },
    ),
    sample(
      'ACC-CLEAN-002',
      'clean',
      '浅表常规：甲状腺，深度浅、频率高',
      gateInput('ACC-CLEAN-002', {
        bodyPart: '甲状腺',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T08:20:00`,
        capturedAt: `${D}T08:48:00`,
        params: {
          FREQ: num('FREQ', 10, 'MHz'),
          DEPTH: num('DEPTH', 3, 'cm'),
          GAIN: num('GAIN', 45, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 40, 'fps'),
          SCALE: text('SCALE', '1cm'),
          POSITION: text('POSITION', '颈前横切'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '浅表档高频浅深，属正常采集。',
      },
    ),
    sample(
      'ACC-CLEAN-003',
      'clean',
      '血管常规：颈动脉，双侧对照',
      gateInput('ACC-CLEAN-003', {
        bodyPart: '颈动脉',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T10:00:00`,
        capturedAt: `${D}T10:25:00`,
        params: {
          FREQ: num('FREQ', 6, 'MHz'),
          DEPTH: num('DEPTH', 4, 'cm'),
          GAIN: num('GAIN', 50, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 30, 'fps'),
          SCALE: text('SCALE', '2cm'),
          POSITION: text('POSITION', '右颈横切'),
          SERIES_NO: num('SERIES_NO', 2, '号'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '血管档，双侧对照属常规做法。',
      },
    ),
    sample(
      'ACC-CLEAN-004',
      'clean',
      '心脏常规：左心室，超声心动',
      gateInput('ACC-CLEAN-004', {
        bodyPart: '心脏',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T14:00:00`,
        capturedAt: `${D}T14:40:00`,
        params: {
          FREQ: num('FREQ', 3, 'MHz'),
          DEPTH: num('DEPTH', 15, 'cm'),
          GAIN: num('GAIN', 60, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 45, 'fps'),
          SCALE: text('SCALE', '8cm'),
          POSITION: text('POSITION', '左侧卧位'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '心脏档深度要求大，16cm 以内仍属常规。',
      },
    ),
    sample(
      'ACC-CLEAN-005',
      'clean',
      '腹部床旁：ICU 床旁肾脏，危重患者不能推床',
      gateInput('ACC-CLEAN-005', {
        bodyPart: '肾脏',
        examType: '床旁',
        urgency: '加急',
        orderTime: `${D}T21:10:00`,
        capturedAt: `${D}T21:30:00`,
        params: {
          FREQ: num('FREQ', 2.5, 'MHz'),
          DEPTH: num('DEPTH', 10, 'cm'),
          GAIN: num('GAIN', 50, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 20, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '仰卧床旁'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '床旁检查时窗宽（一天），20 分钟完成不超窗。',
      },
    ),
    sample(
      'ACC-CLEAN-006',
      'clean',
      '浅表床旁：乳腺筛查，探头高频',
      gateInput('ACC-CLEAN-006', {
        bodyPart: '乳腺',
        examType: '床旁',
        urgency: 'ROUTINE',
        orderTime: `${D}T15:00:00`,
        capturedAt: `${D}T15:50:00`,
        params: {
          FREQ: num('FREQ', 12, 'MHz'),
          DEPTH: num('DEPTH', 2, 'cm'),
          GAIN: num('GAIN', 40, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 50, 'fps'),
          SCALE: text('SCALE', '1cm'),
          POSITION: text('POSITION', '站立位腋下扫查'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '高频浅深、帧率高，仍在浅表档有效区间内。',
      },
    ),

    /* ---------- combination：组合缺陷，规则层应给齐缺项 ---------- */
    sample(
      'ACC-COMBO-001',
      'combination',
      '缺增益 + 超时窗：增益没调好，隔天才补做',
      gateInput('ACC-COMBO-001', {
        bodyPart: '肝脏',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T09:00:00`,
        capturedAt: '2026-03-06T11:00:00',
        params: {
          FREQ: num('FREQ', 3.5, 'MHz'),
          DEPTH: num('DEPTH', 12, 'cm'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '仰卧'),
        },
      }),
      {
        missingTags: ['GAIN'],
        hasBlocking: true,
        modelOnly: [],
        note: '增益缺项叠加常规时窗（一天）超时，两处缺陷同时在。',
      },
    ),
    sample(
      'ACC-COMBO-002',
      'combination',
      '缺频率 + 缺体位 + 深度超界：换了机器没改预设',
      gateInput('ACC-COMBO-002', {
        bodyPart: '胆囊',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T09:30:00`,
        capturedAt: `${D}T10:05:00`,
        params: {
          DEPTH: num('DEPTH', 26, 'cm'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
        },
      }),
      {
        missingTags: ['FREQ', 'POSITION'],
        hasBlocking: true,
        modelOnly: [],
        note: '深度 26cm 远超腹部档 4–20cm（含容差 3–21），且频率与体位注释未回传。',
      },
    ),
    sample(
      'ACC-COMBO-003',
      'combination',
      '缺危急级别 + 缺标尺：排班机直接开单',
      gateInput('ACC-COMBO-003', {
        bodyPart: '甲状腺',
        examType: '常规',
        urgency: null,
        orderTime: `${D}T11:00:00`,
        capturedAt: `${D}T11:20:00`,
        params: {
          FREQ: num('FREQ', 10, 'MHz'),
          DEPTH: num('DEPTH', 3, 'cm'),
          GAIN: num('GAIN', 45, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 40, 'fps'),
          POSITION: text('POSITION', '颈前横切'),
        },
      }),
      {
        missingTags: ['SCALE'],
        hasBlocking: true,
        modelOnly: [],
        note: '危急级别为空时急诊时窗无法定，按缺项阻断人工确认。',
      },
    ),
    sample(
      'ACC-COMBO-004',
      'combination',
      '缺深度 + 采集早于开单：工作站时间没对',
      gateInput('ACC-COMBO-004', {
        bodyPart: '前列腺',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T16:00:00`,
        capturedAt: `${D}T15:40:00`,
        params: {
          FREQ: num('FREQ', 4, 'MHz'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 30, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '截石位'),
        },
      }),
      {
        missingTags: ['DEPTH'],
        hasBlocking: true,
        modelOnly: [],
        note: '回传时间早于开单时间 20 分钟，多半是工作站时钟没对，须人工核对。',
      },
    ),
    sample(
      'ACC-COMBO-005',
      'combination',
      '部位无对应档 + 频率超界：眼球检查按腹部预设',
      gateInput('ACC-COMBO-005', {
        bodyPart: '眼球',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T13:00:00`,
        capturedAt: `${D}T13:20:00`,
        params: {
          FREQ: num('FREQ', 18, 'MHz'),
          DEPTH: num('DEPTH', 5, 'cm'),
          GAIN: num('GAIN', 60, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 45, 'fps'),
          SCALE: text('SCALE', '2cm'),
          POSITION: text('POSITION', '仰卧'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: ['部位「眼球」在基线档里没有对应行，区间判定落在默认档上，可靠性低'],
        note: '无缺项故不阻断，但部位回落默认档须复核；频率 18MHz 超默认档上限。',
      },
    ),
    sample(
      'ACC-COMBO-006',
      'combination',
      '增益空值 + 缺体位注释：OBX 回传了空字段',
      gateInput('ACC-COMBO-006', {
        bodyPart: '肝脏',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T09:15:00`,
        capturedAt: `${D}T09:50:00`,
        params: {
          FREQ: num('FREQ', 3.5, 'MHz'),
          DEPTH: num('DEPTH', 12, 'cm'),
          GAIN: param('GAIN', '', null, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
        },
      }),
      {
        missingTags: ['GAIN', 'POSITION'],
        hasBlocking: true,
        modelOnly: [],
        note: '增益字段存在但值为空（等于没调），体位注释未回传。',
      },
    ),

    /* ---------- note_conflict：数值都在容差内，规则层看不见 ---------- */
    sample(
      'ACC-NOTE-001',
      'note_conflict',
      '部位与体位注释左右相反：申请右肝、注释写左侧',
      gateInput('ACC-NOTE-001', {
        bodyPart: '右侧肝脏',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T09:00:00`,
        capturedAt: `${D}T09:30:00`,
        params: {
          FREQ: num('FREQ', 3.5, 'MHz'),
          DEPTH: num('DEPTH', 12, 'cm'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '左侧卧位扫查'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: ['申请部位「右侧」与体位注释「左侧」矛盾，疑似左右侧标错'],
        note: '所有数值在腹部档容差内，规则层全绿；左右侧拿错在临床上不能放行。',
      },
    ),
    sample(
      'ACC-NOTE-002',
      'note_conflict',
      '标尺与深度不一致：标尺写 10cm、深度只 3cm',
      gateInput('ACC-NOTE-002', {
        bodyPart: '甲状腺',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T08:30:00`,
        capturedAt: `${D}T08:55:00`,
        params: {
          FREQ: num('FREQ', 10, 'MHz'),
          DEPTH: num('DEPTH', 3, 'cm'),
          GAIN: num('GAIN', 45, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 40, 'fps'),
          SCALE: text('SCALE', '10cm'),
          POSITION: text('POSITION', '颈前横切'),
        },
      }),
      {
        missingTags: [],
        // 标尺写 10cm、深度只 3cm 是可判定的跨字段矛盾，组合缺陷规则已能确定性拦下，
        // 不再是「规则层看不见、只能靠模型」的对照组，标注按实际行为改。
        hasBlocking: true,
        modelOnly: [],
        note: '数值各自都在浅表档容差内，但标尺与深度的量程互相矛盾，由 COMBO_SCALE_EXCEEDS_DEPTH 拦下。',
      },
    ),
    sample(
      'ACC-NOTE-003',
      'note_conflict',
      '体位注释写成操作要求：体位栏填「需要憋气」',
      gateInput('ACC-NOTE-003', {
        bodyPart: '肾脏',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T10:10:00`,
        capturedAt: `${D}T10:40:00`,
        params: {
          FREQ: num('FREQ', 3, 'MHz'),
          DEPTH: num('DEPTH', 10, 'cm'),
          GAIN: num('GAIN', 50, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '需要憋气'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: ['体位注释栏填的是操作要求「需要憋气」而非体位，无法核对扫查体位是否正确'],
        note: '技师把检查须知写进了体位栏，规则层无法判语义。',
      },
    ),
    sample(
      'ACC-NOTE-004',
      'note_conflict',
      '床旁检查却写需搬动体位：注释与检查类型矛盾',
      gateInput('ACC-NOTE-004', {
        bodyPart: '乳腺',
        examType: '床旁',
        urgency: 'ROUTINE',
        orderTime: `${D}T15:00:00`,
        capturedAt: `${D}T15:30:00`,
        params: {
          FREQ: num('FREQ', 12, 'MHz'),
          DEPTH: num('DEPTH', 2, 'cm'),
          GAIN: num('GAIN', 40, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 50, 'fps'),
          SCALE: text('SCALE', '1cm'),
          POSITION: text('POSITION', '站立位双侧对比'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: ['检查类型「床旁」但体位注释写站立位对比，床旁患者通常无法站立'],
        note: '床旁检查多为卧位，注释写站立位提示检查类型或注释有一处填错。',
      },
    ),
    sample(
      'ACC-NOTE-005',
      'note_conflict',
      '标尺与深度互相矛盾的第二例：颈动脉标尺 0.5cm',
      gateInput('ACC-NOTE-005', {
        bodyPart: '颈动脉',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T11:00:00`,
        capturedAt: `${D}T11:22:00`,
        params: {
          FREQ: num('FREQ', 6, 'MHz'),
          DEPTH: num('DEPTH', 8, 'cm'),
          GAIN: num('GAIN', 50, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 30, 'fps'),
          SCALE: text('SCALE', '0.5cm'),
          POSITION: text('POSITION', '右颈横切'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: ['标尺 0.5cm 与深度 8cm 不成比例，量程标注存疑'],
        note: '同 ACC-NOTE-002 一类，但部位不同档位不同，避免对照时样例类别失衡。',
      },
    ),
    sample(
      'ACC-NOTE-006',
      'note_conflict',
      '妊娠状态写进体位栏：注释栏填「孕34周」',
      gateInput('ACC-NOTE-006', {
        bodyPart: '产科-胎儿',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T09:10:00`,
        capturedAt: `${D}T09:45:00`,
        params: {
          FREQ: num('FREQ', 4, 'MHz'),
          DEPTH: num('DEPTH', 6, 'cm'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 30, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '孕34周'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [
          '体位注释栏填的是孕周而非体位',
          '部位「产科-胎儿」未命中任何基线档，区间判定落在默认档',
        ],
        note: '孕周信息本该在申请单上，掉进注释栏说明工作站字段用错。',
      },
    ),

    /* ---------- dirty：脏数据，须可观测地报出而非静默 ---------- */
    sample(
      'ACC-DIRTY-001',
      'dirty',
      '频率写成带千分位：3,5 MHz',
      gateInput('ACC-DIRTY-001', {
        bodyPart: '肝脏',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T09:00:00`,
        capturedAt: `${D}T09:30:00`,
        params: {
          FREQ: param('FREQ', '3,5', null, 'MHz'),
          DEPTH: num('DEPTH', 12, 'cm'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '仰卧'),
        },
      }),
      {
        missingTags: ['FREQ'],
        hasBlocking: true,
        modelOnly: [],
        note: '数值不可解析须计缺项，不能当成 0 或 3.5 蒙混过关。',
      },
    ),
    sample(
      'ACC-DIRTY-002',
      'dirty',
      '增益单位不认识的写法：单位栏写「级」',
      gateInput('ACC-DIRTY-002', {
        bodyPart: '甲状腺',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T08:40:00`,
        capturedAt: `${D}T09:00:00`,
        params: {
          FREQ: num('FREQ', 10, 'MHz'),
          DEPTH: num('DEPTH', 3, 'cm'),
          GAIN: param('GAIN', '55', 55, '级'),
          FRAME_RATE: num('FRAME_RATE', 40, 'fps'),
          SCALE: text('SCALE', '1cm'),
          POSITION: text('POSITION', '颈前横切'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '单位写法不认识时不做区间判定、只记提示，不得误判成界外。',
      },
    ),
    sample(
      'ACC-DIRTY-003',
      'dirty',
      '采集时间写成人话：OBR-7 回传「见报告」',
      gateInput('ACC-DIRTY-003', {
        bodyPart: '膀胱',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T14:00:00`,
        capturedAt: '见报告',
        params: {
          FREQ: num('FREQ', 3.5, 'MHz'),
          DEPTH: num('DEPTH', 12, 'cm'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '仰卧'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '采集时间不可解析：缺项里不含 tag，时窗判不了但按边界用例只记提示、不拦停采集，人工核对工作站时钟。',
      },
    ),
    sample(
      'ACC-DIRTY-004',
      'dirty',
      '开单时间与危急级别同时缺失：预约机直接排到超声科',
      gateInput('ACC-DIRTY-004', {
        bodyPart: '甲状腺',
        examType: '常规',
        urgency: '',
        orderTime: null,
        capturedAt: `${D}T09:10:00`,
        params: {
          FREQ: num('FREQ', 10, 'MHz'),
          DEPTH: num('DEPTH', 3, 'cm'),
          GAIN: num('GAIN', 45, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 40, 'fps'),
          SCALE: text('SCALE', '1cm'),
          POSITION: text('POSITION', '颈前横切'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: true,
        modelOnly: [],
        note: '两个非 tag 字段同时缺，缺项清单要用人话列出来，不能只报缺 tag。',
      },
    ),
    sample(
      'ACC-DIRTY-005',
      'dirty',
      '深度用毫米回传：120 mm',
      gateInput('ACC-DIRTY-005', {
        bodyPart: '肝脏',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T09:00:00`,
        capturedAt: `${D}T09:35:00`,
        params: {
          FREQ: num('FREQ', 3.5, 'MHz'),
          DEPTH: num('DEPTH', 120, 'mm'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', '5cm'),
          POSITION: text('POSITION', '仰卧'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: '毫米折算成 12cm 后在腹部档内；不折算就会把 120cm 当成天量深度误报界外。',
      },
    ),
    sample(
      'ACC-DIRTY-006',
      'dirty',
      '频率用赫兹回传：5500000 Hz',
      gateInput('ACC-DIRTY-006', {
        bodyPart: '颈动脉',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: `${D}T11:00:00`,
        capturedAt: `${D}T11:25:00`,
        params: {
          FREQ: num('FREQ', 5500000, 'Hz'),
          DEPTH: num('DEPTH', 4, 'cm'),
          GAIN: num('GAIN', 50, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 30, 'fps'),
          SCALE: text('SCALE', '2cm'),
          POSITION: text('POSITION', '左颈横切'),
        },
      }),
      {
        missingTags: [],
        hasBlocking: false,
        modelOnly: [],
        note: 'Hz 折算成 5.5MHz 后落在血管档 3–10MHz 内。',
      },
    ),
  ];
}

/** 样例集里某一条样例（按 caseId 取），供单条调试。 */
export function findSampleCase(caseId: string): SampleCase | undefined {
  return buildSampleSet().find((c) => c.caseId === caseId);
}

/** 对样例集逐条跑规则层。顺序与样例集一致，导出顺序即此顺序。 */
export function evaluateSampleSet(
  cases: readonly SampleCase[],
  table: CalibrationTable = defaultCalibrationTable(),
): readonly EvaluatedSample[] {
  return cases.map((sample) => ({ sample, result: evaluateRuleGate(sample.input, table) }));
}