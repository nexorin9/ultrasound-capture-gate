/**
 * 判读与整改提示的**装配层**：把规则层算好的事实，填进 `prompt-templates.ts` 里
 * 那两条带版本的模板，产出网关可用的消息与 schema 版本戳。
 *
 * 分工：
 * - `prompt-templates.ts` 管「话术长什么样、版本号是多少、缺哪个变量」；
 * - 本文件管「事实怎么组织成 `fact_block`、优先级怎么排序」。
 * 话术改动因此可以在回归脚本里单独看见，不必和取数逻辑搅在一起。
 *
 * 三条硬纪律（模板与装配层都必须守住）：
 * 1. 只喂**规则层已经算好的事实**，不让模型自己猜设备参数、不自己定阈值。
 * 2. 姓名、住院号、患者标识一律不进 prompt——传进去的只有检查号与采集参数。
 * 3. 模型输出永远只是给技师看的草稿：不生成诊断、不给治疗建议，
 *    更不会因为 verdict=pass 就把记录推进到「已准入」。
 */

import {
  PROMPT_TEMPLATES,
  renderUserPrompt,
  type PromptTemplateId,
  type PromptTemplateSpec,
} from './prompt-templates.js';
import {
  JUDGE_CAPTURE_JSON_SCHEMA,
  SCHEMA_VERSION,
  SCHEMA_VERSIONS,
  SUGGEST_REMEDIATION_JSON_SCHEMA,
  type SchemaKind,
} from './schema.js';
import type { RuleGateResult } from './rules.js';

/** 模板族版本号；与 schema 版本一起进审计元数据，便于回溯「当时按哪版话术判的」。 */
export { PROMPT_VERSION } from './prompt-templates.js';

export const JUDGMENT_SYSTEM_PROMPT = PROMPT_TEMPLATES.judge_capture.systemPrompt;
export const REMEDIATION_SYSTEM_PROMPT = PROMPT_TEMPLATES.suggest_remediation.systemPrompt;

export interface PromptMessage {
  role: 'system' | 'user';
  content: string;
}

function fmt(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/**
 * 时间窗的人话描述。规则层只把结论写进 advisories，这里按原始字段复述一遍，
 * 让模型看到「开单时刻 / 采集时刻 / 间隔 / 允许时窗」四个数，而不是一句结论。
 */
function describeTimeWindow(tw: RuleGateResult['timeWindow']): string {
  if (!tw.orderTimeParsed || !tw.capturedAtParsed || tw.elapsedMinutes === null) {
    return `开单或采集时间无法解析（开单 ${tw.orderTime ?? '缺失'}／采集 ${tw.capturedAt ?? '缺失'}），需人工核对工作站时钟`;
  }
  const state = tw.beforeOrder
    ? '采集早于开单'
    : tw.withinWindow
      ? '在允许时窗内'
      : '超出允许时窗';
  return `开单 ${tw.orderTime}，采集 ${tw.capturedAt}，间隔 ${tw.elapsedMinutes} 分钟，允许 ${tw.windowMinutes} 分钟 —— ${state}`;
}

/**
 * 事实块：模板里唯一的可变部分。
 *
 * 注意这里**不再**追加「请只输出 JSON…」这类输出指令——输出契约已经归到模板，
 * 事实块只负责把规则层的结论如实摆出来。
 */
function factBlock(result: RuleGateResult): string {
  const lines: string[] = [];
  lines.push(`检查号：${result.recordKey}`);
  lines.push(`命中的部位档：${result.tier}${result.tierFallback ? '（未命中本科目档，已按默认档对照）' : ''}`);
  lines.push(`基准来源：${result.baselineSource}`);
  lines.push('');

  lines.push('缺项：');
  if (result.missing.length === 0) {
    lines.push('- 无');
  } else {
    for (const item of result.missing) {
      lines.push(`- ${item.label}（${item.tag ?? item.code}）：${item.message}`);
    }
  }
  lines.push('');

  lines.push('采集参数与档位区间对照：');
  if (result.paramChecks.length === 0) {
    lines.push('- 无可比对的数值参数');
  } else {
    for (const p of result.paramChecks) {
      const range = `${fmt(p.min)} ~ ${fmt(p.max)}${p.unit ? ` ${p.unit}` : ''}`;
      const state = p.inRange
        ? '在区间内'
        : `越界（上报 ${fmt(p.raw)}${p.unit ? ` ${p.unit}` : ''}）`;
      const unitNote = p.unitResolved ? '' : '，上报单位无法识别、未折算';
      lines.push(`- ${p.label}：${state}；档位区间 ${range}${unitNote}`);
    }
  }
  lines.push('');

  lines.push(`时间窗：${describeTimeWindow(result.timeWindow)}`);
  lines.push('');

  if (result.advisories.length > 0) {
    lines.push('不阻断但需人知道：');
    for (const a of result.advisories) lines.push(`- ${a}`);
    lines.push('');
  }

  lines.push(`是否存在阻断项：${result.hasBlocking ? '是' : '否'}`);
  return lines.join('\n');
}

/**
 * 整改优先级的一句话摘要。
 *
 * 顺序有讲究：先说**要重采还是先请组长看**（决定技师下一步动作的性质），
 * 再说几个具体缺项（决定去补什么）。这条线一旦改动就会改变模型给 steps 的排序，
 * 因此它本身也是回归样例集盯住的一部分。
 */
function priorityLine(result: RuleGateResult): string {
  const head = result.hasBlocking ? '存在阻断项，须先处理后才能提交' : '无阻断项，属不阻断但需人知道';
  if (result.missing.length === 0) {
    return `${head}；本次无采集项缺失`;
  }
  const labels = result.missing.map((item) => item.label);
  return `${head}；缺失采集项 ${labels.length} 项：${labels.join('、')}`;
}

export interface GatewayTemplate {
  messages: PromptMessage[];
  jsonSchema: unknown;
  /** 该模板自身的版本号，形如 `p1.judge-capture`，逐条进审计元数据 */
  schemaVersion: string;
  promptVersion: string;
  templateId: PromptTemplateId;
}

function assemble(
  templateId: PromptTemplateId,
  result: RuleGateResult,
  extraVars: Readonly<Record<string, string>> = {},
): GatewayTemplate {
  const spec: PromptTemplateSpec = PROMPT_TEMPLATES[templateId];
  const user = renderUserPrompt(spec, { fact_block: factBlock(result), ...extraVars });
  return {
    messages: [
      { role: 'system', content: spec.systemPrompt },
      { role: 'user', content: user },
    ],
    jsonSchema:
      templateId === 'judge_capture' ? JUDGE_CAPTURE_JSON_SCHEMA : SUGGEST_REMEDIATION_JSON_SCHEMA,
    schemaVersion: SCHEMA_VERSIONS[templateId as SchemaKind],
    promptVersion: spec.version,
    templateId,
  };
}

export function judgeCaptureTemplate(result: RuleGateResult): GatewayTemplate {
  return assemble('judge_capture', result);
}

export function suggestRemediationTemplate(result: RuleGateResult): GatewayTemplate {
  return assemble('suggest_remediation', result, { priority_line: priorityLine(result) });
}

/** 兼容旧调用方的构建函数；返回的仍是两条消息，网关路径走上面的 assemble。 */
export function buildJudgeCapturePrompt(result: RuleGateResult): PromptMessage[] {
  return assemble('judge_capture', result).messages;
}

export function buildSuggestRemediationPrompt(result: RuleGateResult): PromptMessage[] {
  return assemble('suggest_remediation', result).messages;
}

/** schema 族版本仍按判读链路对外可见（审计与看板都读这个常量）。 */
export const GATE_SCHEMA_VERSION = SCHEMA_VERSION;