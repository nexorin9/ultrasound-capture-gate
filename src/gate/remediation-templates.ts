/**
 * 模板化整改草稿（Task 33）：模型不可用时**看板也必须有下一步可照做**。
 *
 * 为什么要这一层：`ModelGateway.suggestRemediation` 失败时（未配置 / 超时 / 不可达 /
 * 结构不合规），返回给调用方的是 `ok:false`，此前引擎把 `remediation` 直接置 `null`。
 * 现场看到的就是一张**空白的整改栏**——技师知道「没过」，但不知道「该补哪几项、怎么补」。
 * 模型不稳定恰恰发生在夜班急诊最忙的时候，那正是最不能给空白的时候。
 *
 * 所以这里只做一件事：把**规则层已经算好的事实**（缺项集合 / 部位档 / 检查类型 /
 * 组合缺陷 / 时窗）拼成固定中文句，不重新判断、不新增事实、不猜阈值。
 * 换句话说：模型给的是「说得像人话的草稿」，模板给的是「错不了的下一步」，两者可核对。
 *
 * 四条纪律：
 * 1. **只覆盖必填项全集**：6 个必填采集 tag + 危急级别 + 开单/采集时间 + 组合缺陷，
 *    逐条都有对应话术，没有「兜底的一句话糊过去」。
 * 2. **不出诊断、不给治疗建议**：文案只说「把哪个参数调到哪个口径后重采」，
 *    涉及临床判断的一律写成「请组长人工确认」。
 * 3. **不推进业务状态**：本模块返回的只是文案；「已准入」仍只能由组长确认。
 * 4. **不泄患者信息**：只出现检查号与采集参数，姓名/住院号/患者标识一律不进。
 */

import { ACQUISITION_TAG_LABELS, type AcquisitionTag } from '../inbound/parsers/types';
import type { GateRemediation } from './postprocess';
import { REQUIRED_ACQUISITION_TAGS, URGENCY_FIELD_LABEL, type RuleGateResult } from './rules';
import type { RemediationStep } from './schema';

/** 与 `schema.ts` 的 `maxItems: 6` / `maxItems: 5` 对齐，模板自己先截一次再给后处理。 */
export const MAX_TEMPLATE_STEPS = 6;
export const MAX_TEMPLATE_CAUTIONS = 5;

/** 模板不进版本管理：话术就写死在本文件里，改了就是改代码，评审时看得见 diff。 */
export const TEMPLATE_MARKER = '本条整改草稿由固定模板生成';

interface TemplateContext {
  readonly tier: string;
}

interface TemplateCopy {
  readonly action: (ctx: TemplateContext) => string;
  readonly expect: (ctx: TemplateContext) => string;
}

/** 不依赖部位档的话术（缺的不是采集参数本身）——写成死句子，不需要 ctx。 */
interface StaticCopy {
  readonly action: string;
  readonly expect: string;
}

/** 带排序权重的草案；排序看权重，不在文案里做字符串嗅探。 */
interface Draft {
  readonly step: RemediationStep;
  readonly rank: number;
}

/**
 * 逐 tag 的话术表。键覆盖 `REQUIRED_ACQUISITION_TAGS` 全集 + 序列号。
 *
 * 这里刻意**不**写死「3.5–5.0 MHz」这类具体数值：档位区间由科室档表给，
 * 写死会在换机器时变成第二份口径，正是当初要做基线对照要消掉的东西。
 * 需要数值的地方一律引 `${tier}` 档。
 */
const TAG_TEMPLATES: Readonly<Record<AcquisitionTag, TemplateCopy>> = {
  FREQ: {
    action: (c) =>
      `重新选择与${c.tier}档匹配的探头，确认频率档位后在工作站重新触发采集，使频率字段随图像上传`,
    expect: (c) => `重新采集后看板「频率」不再显示缺失或越界，部位档仍为${c.tier}`,
  },
  DEPTH: {
    action: (c) =>
      `把成像深度调回${c.tier}档常规区间后重新采集；需要看全器官时另加深部切面，不要把单幅深度直接拉大`,
    expect: (c) => `重新采集后看板「深度」不再显示缺失或越界`,
  },
  GAIN: {
    action: (c) =>
      `按${c.tier}档常规增益重新调节并确认增益已写入采集参数（缺的是参数项，不是图像亮度的主观感觉）`,
    expect: (c) => `重新采集后看板「增益」不再显示缺失`,
  },
  FRAME_RATE: {
    action: (c) =>
      `把帧率调到与${c.tier}档匹配的常规区间：实时动态观察取较高帧率，静态切面取常规帧率`,
    expect: (c) => `重新采集后看板「帧率」不再显示缺失或越界`,
  },
  SCALE: {
    action: () =>
      `在工作站打开标尺并标出病灶长径／前后径，重新采集使标尺随图像一起上传`,
    expect: () => `重新采集后看板「标尺」不再显示缺失，图像上能看到量尺`,
  },
  POSITION: {
    action: () =>
      `按申请单部位补写体位注释（如「仰卧位、经腹横切」），重新采集使注释随图像上传`,
    expect: () => `重新采集后看板「体位注释」不再显示缺失，且与申请部位一致`,
  },
  SERIES_NO: {
    action: () => `确认本次检查的序列编号已分配并随采集报文上传`,
    expect: () => `看板「序列号」不再显示缺失`,
  },
};

/** 非 tag 缺项按原因码给话术——同样逐条写死，不留「其他缺项」的大兜底。 */
const CODE_TEMPLATES: Readonly<Record<string, (item: { label: string; message: string }) => StaticCopy>> = {
  RULE_TAG_EMPTY_VALUE: (item) => ({
    action: `「${item.label}」字段已随报文上传但取值为空：在工作站重新填写该项后重新采集`,
    expect: `重新采集后看板「${item.label}」不再显示为空`,
  }),
  RULE_TAG_NOT_NUMERIC: (item) => ({
    action: `「${item.label}」上报值无法识别为数值：核对工作站单位设置（如 cm／mm、Hz／fps）后重新采集`,
    expect: `重新采集后看板「${item.label}」不再报数值无法识别`,
  }),
  RULE_MISSING_URGENCY: () => ({
    action: `在申请单补齐「${URGENCY_FIELD_LABEL}」（常规／急诊／床旁），并让 RIS 随检查医嘱一并回传`,
    expect: `看板「${URGENCY_FIELD_LABEL}」不再显示缺失，可正常判定急诊时窗`,
  }),
  RULE_MISSING_ORDER_TIME: () => ({
    action: `请 RIS 核对开单时间字段（OBR-7／报文时间）是否回传，核对后重发检查医嘱`,
    expect: `看板不再显示开单时间缺失，时窗可正常比对`,
  }),
  RULE_MISSING_CAPTURE_TIME: () => ({
    action: `核对超声工作站系统时钟与采集时间上报设置，重新采集使采集时间随报文上传`,
    expect: `看板不再显示采集时间缺失，时窗可正常比对`,
  }),
};

/** 缺的是 tag 但不在必填表内时的兜底（理论上不会发生，留着是为了不让模板抛错）。 */
function unknownTagCopy(tag: AcquisitionTag | null, label: string): TemplateCopy {
  const name = tag !== null ? ACQUISITION_TAG_LABELS[tag] ?? tag : label;
  return {
    action: () => `补齐「${name}」后重新采集，使该项随图像报文上传`,
    expect: () => `看板「${name}」不再显示缺失`,
  };
}

function copyForMissing(item: RuleGateResult['missing'][number]): TemplateCopy {
  // 原因码优先于 tag：同一项的「没传」与「传了但是空的」要说的是两件事。
  // 标尺为空时让技师去「打开标尺重采」是白跑一趟——真正要做的是把空字段填上。
  const byCode = CODE_TEMPLATES[item.code];
  if (byCode !== undefined) {
    const static_ = byCode({ label: item.label, message: item.message });
    return { action: () => static_.action, expect: () => static_.expect };
  }
  if (item.tag !== null && item.tag in TAG_TEMPLATES) {
    return TAG_TEMPLATES[item.tag];
  }
  return unknownTagCopy(item.tag, item.label);
}

/** 数值越界单独给一步：区间是从档表算出来的，说清楚「调到哪儿」比只说「越界了」有用。 */
function outOfRangeSteps(result: RuleGateResult): Draft[] {
  return result.paramChecks
    .filter((p) => !p.inRange)
    .map((p) => ({
      step: {
        order: 0,
        action: `${p.label}上报 ${p.raw}${p.unit ?? ''}，超出${result.tier}档区间 ${p.min}~${p.max}${p.unit ?? ''}：调整后重新采集`,
        expect: `重新采集后看板「${p.label}」不再报越界`,
      },
      rank: REQUIRED_ACQUISITION_TAGS.length + 2,
    }));
}

function comboSteps(result: RuleGateResult): Draft[] {
  return result.comboFindings
    .filter((f) => f.severity === 'blocking')
    .map((f) => ({
      step: {
        order: 0,
        action: `按「${f.name}」重采：${f.message}`,
        expect: '重新采集后看板不再出现该组合提示',
      },
      rank: REQUIRED_ACQUISITION_TAGS.length + 1,
    }));
}

function cautionList(result: RuleGateResult): string[] {
  const cautions: string[] = [
    `${TEMPLATE_MARKER}，未经模型判读；是否需要重采请组长人工确认。`,
  ];
  for (const a of result.advisories) {
    cautions.push(`不阻断但需注意：${a}`);
  }
  if (result.tierFallback) {
    cautions.push(`部位未命中本科目档，已按默认档对照，档位口径请组长复核。`);
  }
  const unresolved = result.comboFindings.filter((f) => !f.evidenceResolved);
  for (const f of unresolved.slice(0, 2)) {
    cautions.push(`「${f.name}」的依据字段未取全，结论仅作提示，需人工核对。`);
  }
  return cautions.slice(0, MAX_TEMPLATE_CAUTIONS);
}

/**
 * 由规则层事实拼一份可执行整改草稿。
 *
 * 返回 `null` 表示**确实没有要整改的东西**（缺项与阻断级组合缺陷都没有）——
 * 这时留空白是诚实的，硬凑一段文案才是噪声。
 */
export function templateRemediation(result: RuleGateResult): GateRemediation | null {
  const ctx: TemplateContext = { tier: result.tier };
  const missingSteps: Draft[] = result.missing.map((item, i) => {
    const copy = copyForMissing(item);
    return {
      step: { order: 0, action: copy.action(ctx), expect: copy.expect(ctx) },
      rank: rankForMissing(item),
    };
  });
  const blockingCombos = comboSteps(result);
  const drafts = [...missingSteps, ...blockingCombos, ...outOfRangeSteps(result)];
  if (drafts.length === 0) return null;

  // 必填项优先于越界项：先把「没传的」补齐，再调「传了但不对的」。
  const ordered = drafts
    .map((d, i) => ({ d, i }))
    .sort((a, b) => a.d.rank - b.d.rank || a.i - b.i)
    .map((x) => x.d.step);
  const steps: RemediationStep[] = ordered.slice(0, MAX_TEMPLATE_STEPS).map((s, i) => ({
    order: i + 1,
    action: s.action,
    expect: s.expect,
  }));

  const omitted = ordered.length - steps.length;
  const summaryParts: string[] = [];
  if (result.missing.length > 0) {
    summaryParts.push(`缺 ${result.missing.length} 项采集内容（${result.missing.map((i) => i.label).join('、')}）`);
  }
  if (blockingCombos.length > 0) {
    summaryParts.push(`另有 ${blockingCombos.length} 项组合判读需重采`);
  }
  const summary =
    `检查号 ${result.recordKey}：${summaryParts.join('，')}，按${result.tier}档对照补齐后重新提交组长确认。` +
    (omitted > 0 ? `（整改条目较多，此处先列前 ${MAX_TEMPLATE_STEPS} 条，其余见缺项清单）` : '');

  return {
    summary,
    steps,
    cautions: cautionList(result),
  };
}

/**
 * 排序权重：必填采集项按 `REQUIRED_ACQUISITION_TAGS` 的固定次序（与看板泳道一致），
 * 其后是危急级别与时间类缺项、阻断级组合缺陷，数值越界垫底。
 * 固定次序的价值是**同一份缺项每次都给出同一份顺序**，技师与组长不必每次重读。
 */
function rankForMissing(item: RuleGateResult['missing'][number]): number {
  if (item.tag !== null) {
    // 放宽成宽类型再查：缺项 tag 的取值域比必填表大（序列号等不在必填表内）。
    const required: readonly AcquisitionTag[] = REQUIRED_ACQUISITION_TAGS;
    const idx = required.indexOf(item.tag);
    if (idx >= 0) return idx;
  }
  return REQUIRED_ACQUISITION_TAGS.length;
}