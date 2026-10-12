/**
 * 跨字段组合缺陷规则集（表驱动规则 DSL）。
 *
 * 现场说法：逐项校验只能回答「深度有没有超界」，答不出「深度、频率、增益、
 * 部位凑在一起是不是根本不是这台检查该有的样子」。后者才是返工的主要来源——
 * 每一项单独看都在容差里，合起来却是一次照抄了别的检查预设的采集。
 * 这类缺陷**跨字段**，所以规则必须能同时看部位档、数值区间、自由文本与时窗。
 *
 * 三条纪律：
 * 1. **规则是数据，不是代码**。一条规则由部位档谓词、数值/算术谓词、自由文本
 *    条件与输出严重度组成，增删规则不改编排逻辑；加载期把非法规则挡在启动之前，
 *    报**明确错误码**，不带着半截规则集运行。
 * 2. **只守门，不出结论**。本模块产出的仍然只是「这一条组合看着不对劲」，
 *    没有任何字段表示「建议准入 / 建议驳回」；组合缺陷由判定引擎与模型判读合议，
 *    且**必须在人工确认后才推进状态**。
 * 3. **取不到值不等于命中**。数值型谓词所需字段缺失、单位不认识或时间解析失败时，
 *    该规则**判为不命中**并在依据里标 `evidenceResolved=false`，
 *    绝不拿缺值去凑一条命中（缺值是缺项那一侧的职责，见 rules.ts）。
 *
 * 谓词一律走**声明式 AST**：需要表达复杂条件时用 `all` / `any` / `not` 组合，
 * 不在规则里塞函数——否则「规则可增删」就只剩句漂亮话了。
 */

import type { AcquisitionParam, AcquisitionTag } from '../inbound/parsers/types.js';
import {
  ACQUISITION_TAG_LABELS,
  ACQUISITION_VALUE_KINDS,
} from '../inbound/parsers/types.js';
import {
  CALIBRATION_TIERS,
  EXAM_TYPES,
  isEmergency,
  normalizeToBaselineUnit,
  type CalibrationTier,
  type ExamType,
  type NumericTag,
} from './calibration.js';
import type { CalibrationTable } from './calibration.js';

/* ------------------------------------------------------------------ *
 * 原因码与严重度
 * ------------------------------------------------------------------ */

/**
 * 组合缺陷原因码。
 *
 * **刻意不用 `RULE_` 前缀**：postprocess 按前缀把模型 reason 归泳道，
 * `RULE_*` 一律归「缺项」泳道。组合缺陷不是缺项，混进去会把看板上
 * 「缺什么」和「哪里凑不像」两件事搅在一起。
 */
export const COMBO_REASON_CODES = ['COMBO_RULE_BLOCKING', 'COMBO_RULE_ADVISORY'] as const;
export type ComboReasonCode = (typeof COMBO_REASON_CODES)[number];

/** 组合缺陷严重度。两级即可：阻断（这种组合在本院基本不可能是有意为之）与提示（要人看一眼）。 */
export const COMBO_SEVERITIES = ['blocking', 'advisory'] as const;
export type ComboSeverity = (typeof COMBO_SEVERITIES)[number];

/* ------------------------------------------------------------------ *
 * 谓词 DSL
 * ------------------------------------------------------------------ */

/** 操作数：参与数值比较/算术的一侧。 */
export type ComboOperand =
  /** 数值型采集参数（已折算到基线单位） */
  | { readonly kind: 'numeric'; readonly tag: NumericTag }
  /** 文本型采集参数按数值解析（SCALE 常写成「8.0cm」，取其中的数） */
  | { readonly kind: 'asNumber'; readonly tag: AcquisitionTag }
  /** 字面常数 */
  | { readonly kind: 'const'; readonly value: number };

export type ComboComparison = 'gt' | 'gte' | 'lt' | 'lte' | 'eq';

export type ComboPredicate =
  /** 部位档（择档结果，择档回落时是默认档）落在给定集合内 */
  | { readonly op: 'tier'; readonly tiers: readonly CalibrationTier[] }
  /** 检查类型命中给定集合 */
  | { readonly op: 'examType'; readonly examTypes: readonly ExamType[] }
  /** 申请部位包含任一关键词（大小写无关） */
  | { readonly op: 'bodyPart'; readonly any: readonly string[] }
  /** 危急级别是否按急诊识别（中文「急」与 HL7 STAT 都算） */
  | { readonly op: 'emergency'; readonly is: boolean }
  /** 开单→采集间隔（分钟）落在给定闭/开区间；任一时间不可解析时判不命中 */
  | {
      readonly op: 'elapsedMinutes';
      readonly min?: number;
      readonly max?: number;
      readonly minExclusive?: boolean;
      readonly maxExclusive?: boolean;
    }
  /** 数值型采集参数落在给定区间（折算到基线单位后比较） */
  | {
      readonly op: 'param';
      readonly tag: NumericTag;
      readonly min?: number;
      readonly max?: number;
      readonly minExclusive?: boolean;
      readonly maxExclusive?: boolean;
    }
  /** 自由文本采集参数条件（SCALE / POSITION 这类文本项） */
  | {
      readonly op: 'textParam';
      readonly tag: AcquisitionTag;
      readonly match: 'empty' | 'notEmpty' | 'contains' | 'notContains' | 'equals';
      readonly value?: string;
    }
  /** 数值比较：两侧操作数比大小 */
  | {
      readonly op: 'compare';
      readonly left: ComboOperand;
      readonly cmp: ComboComparison;
      readonly right: ComboOperand;
    }
  /** 比值比较（左侧 ÷ 右侧），用于「增益与深度显著不匹配」这类比例语义 */
  | {
      readonly op: 'ratio';
      readonly left: ComboOperand;
      readonly right: ComboOperand;
      readonly min?: number;
      readonly max?: number;
      readonly minExclusive?: boolean;
      readonly maxExclusive?: boolean;
    }
  | { readonly op: 'all'; readonly of: readonly ComboPredicate[] }
  | { readonly op: 'any'; readonly of: readonly ComboPredicate[] }
  | { readonly op: 'not'; readonly of: ComboPredicate };

/** 单条组合规则。增删规则只改这个表，不动求值逻辑。 */
export interface ComboRule {
  /** 稳定规则号，形如 `COMBO_SHALLOW_ABDOMINAL_DEPTH`；看板与基准对照按它聚合 */
  readonly id: string;
  /** 中文名，一眼能说清是什么组合 */
  readonly name: string;
  readonly severity: ComboSeverity;
  /** 命中条件（顶层谓词整体成立即命中） */
  readonly when: ComboPredicate;
  /** 中文说明；可含 `{TAG}` / `{tier}` 占位，取值来自本次采集事实 */
  readonly explain: string;
  /** 命中时点名作为依据的字段 */
  readonly evidence: readonly AcquisitionTag[];
}

/* ------------------------------------------------------------------ *
 * 加载校验
 * ------------------------------------------------------------------ */

/** 规则集加载错误码。启动时逐条收集后一次性抛出，报出的是**具体哪条规则哪一处**。 */
export const COMBO_RULE_ERROR_CODES = [
  'COMBO_RULE_DUPLICATE_ID',
  'COMBO_RULE_UNKNOWN_OP',
  'COMBO_RULE_UNKNOWN_TAG',
  'COMBO_RULE_INVALID_NUMERIC_TAG',
  'COMBO_RULE_UNKNOWN_TIER',
  'COMBO_RULE_UNKNOWN_EXAM_TYPE',
  'COMBO_RULE_INVALID_RANGE',
  'COMBO_RULE_BAD_RATIO',
  'COMBO_RULE_EMPTY_WHEN',
  'COMBO_RULE_PREDICATE_TOO_DEEP',
  'COMBO_RULE_MISSING_EXPLANATION',
  'COMBO_RULE_EMPTY_EVIDENCE',
] as const;
export type ComboRuleErrorCode = (typeof COMBO_RULE_ERROR_CODES)[number];

/** 单条加载期问题：定位到规则与谓词路径。 */
export interface ComboRuleProblem {
  readonly code: ComboRuleErrorCode;
  /** 出问题的规则号；表级问题（id 冲突）为 null */
  readonly ruleId: string | null;
  /** 谓词在 AST 里的路径，如 `when.all[1].param` */
  readonly path: string;
  readonly message: string;
}

/** 加载失败异常：一次带出全部问题，不让人修一条跑一次。 */
export class ComboRuleConfigError extends Error {
  readonly code: 'COMBO_RULE_CONFIG_INVALID';
  readonly problems: readonly ComboRuleProblem[];

  constructor(problems: readonly ComboRuleProblem[]) {
    const detail = problems.map((p) => `  [${p.code}] ${p.ruleId ?? '<规则集>'} ${p.path}：${p.message}`).join('\n');
    super(`组合缺陷规则集加载失败（${problems.length} 项）：\n${detail}`);
    this.name = 'ComboRuleConfigError';
    this.code = 'COMBO_RULE_CONFIG_INVALID';
    this.problems = problems;
  }
}

/** 谓词嵌套深度上限：再深就谈不上「声明式」了。 */
export const MAX_PREDICATE_DEPTH = 4;

const NUMERIC_TAG_SET: ReadonlySet<string> = new Set<string>(['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE']);
const COMPARISONS: ReadonlySet<string> = new Set<string>(['gt', 'gte', 'lt', 'lte', 'eq']);
const TEXT_MATCHES: ReadonlySet<string> = new Set<string>([
  'empty',
  'notEmpty',
  'contains',
  'notContains',
  'equals',
]);

/**
 * 校验一份规则集。
 *
 * 拦的是**会让规则悄悄失效或误判**的几类问题：id 撞车（后写的盖掉先写的，
 * 看板上的规则号对不上现场）、谓词 op 写错（拼错就静默不命中）、
 * 引用了不存在的部位档/检查类型/tag（规则永远不命中）、区间写反（恒不命中）、
 * 比值两侧用了非数值项（除零或 NaN）、以及规则没写依据字段（命中了也说不清是谁的问题）。
 *
 * @param table 本轮加载的基线表；部位档是否「缺失」以此为准（缺失档 = 规则写了但基线没这一档）
 */
/**
 * 谓词里用到的采集字段（深度/增益/…）。用于校验「用了字段就必须点名依据」。
 *
 * 对 `null` / 未知 op / 结构不对一律返回空集合并交给 `validatePredicate` 去报错，
 * 这里不重复抛错，避免同一条规则报出两遍看不懂的问题。
 */
export function predicateTags(pred: ComboPredicate | null | undefined): ReadonlySet<string> {
  const tags = new Set<string>();
  const walk = (node: ComboPredicate | null | undefined): void => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    switch (node.op) {
      case 'param':
      case 'textParam':
        tags.add(node.tag);
        return;
      case 'compare':
      case 'ratio':
        if (node.left.kind !== 'const') tags.add(node.left.tag);
        if (node.right.kind !== 'const') tags.add(node.right.tag);
        return;
      case 'all':
      case 'any':
        for (const child of node.of) walk(child);
        return;
      case 'not':
        walk(node.of);
        return;
      default:
        return;
    }
  };
  walk(pred);
  return tags;
}

export function validateComboRules(rules: readonly ComboRule[], table: CalibrationTable): readonly ComboRuleProblem[] {
  const problems: ComboRuleProblem[] = [];
  const seen = new Map<string, number>();

  rules.forEach((rule, index) => {
    const at = (code: ComboRuleErrorCode, path: string, message: string): void => {
      problems.push({ code, ruleId: rule.id ?? null, path, message });
    };

    if (typeof rule.id !== 'string' || !/^COMBO_[A-Z0-9_]+$/.test(rule.id)) {
      at('COMBO_RULE_DUPLICATE_ID', `[${index}].id`, `规则号不合规：${String(rule.id)}（须形如 COMBO_XXX）`);
    } else {
      const first = seen.get(rule.id);
      if (first !== undefined) {
        at('COMBO_RULE_DUPLICATE_ID', `[${index}].id`, `规则号与第 ${first + 1} 条重复：${rule.id}`);
      } else {
        seen.set(rule.id, index);
      }
    }

    if (!COMBO_SEVERITIES.includes(rule.severity)) {
      at('COMBO_RULE_UNKNOWN_OP', `[${index}].severity`, `未知严重度：${String(rule.severity)}`);
    }
    if (typeof rule.explain !== 'string' || rule.explain.trim() === '') {
      at('COMBO_RULE_MISSING_EXPLANATION', `[${index}].explain`, '组合规则必须写中文说明');
    }
    if (!Array.isArray(rule.evidence) || rule.evidence.length === 0) {
      // 依据字段是给技师看的「这条结论是从哪几个字段凑出来的」。
      // 谓词压根不碰采集字段的规则（如急诊时窗看的是开单/采集时刻）没有可点名的字段，
      // 此时留空是如实反映，不算漏写；碰了字段还不点名的才要拦。
      if (predicateTags(rule.when).size > 0) {
        at('COMBO_RULE_EMPTY_EVIDENCE', `[${index}].evidence`, '组合规则的依据里用到了采集字段，必须点名至少一个');
      }
    }
    if (rule.when === undefined || rule.when === null) {
      at('COMBO_RULE_EMPTY_WHEN', `[${index}].when`, '组合规则必须有命中条件');
      return;
    }
    validatePredicate(rule.when, `[${index}].when`, 1, rule, table, at);
  });

  return problems;
}

type ProblemSink = (code: ComboRuleErrorCode, path: string, message: string) => void;

function validatePredicate(
  pred: ComboPredicate,
  path: string,
  depth: number,
  rule: ComboRule,
  table: CalibrationTable,
  at: ProblemSink,
): void {
  if (depth > MAX_PREDICATE_DEPTH) {
    at('COMBO_RULE_PREDICATE_TOO_DEEP', path, `谓词嵌套超过 ${MAX_PREDICATE_DEPTH} 层`);
    return;
  }
  if (pred === undefined || pred === null || typeof pred.op !== 'string') {
    at('COMBO_RULE_UNKNOWN_OP', path, `谓词缺少 op：${JSON.stringify(pred)}`);
    return;
  }

  switch (pred.op) {
    case 'tier': {
      if (!Array.isArray(pred.tiers) || pred.tiers.length === 0) {
        at('COMBO_RULE_EMPTY_WHEN', `${path}.tiers`, '部位档集合为空，规则永不命中');
        return;
      }
      for (const tier of pred.tiers) {
        if (!CALIBRATION_TIERS.includes(tier)) {
          at('COMBO_RULE_UNKNOWN_TIER', `${path}.tiers`, `未知部位档：${String(tier)}`);
        } else if (!table.tiers.has(tier)) {
          // 本轮基线资产里没有这一档：规则写了但跑不到，属于「缺失部位档」
          at('COMBO_RULE_UNKNOWN_TIER', `${path}.tiers`, `部位档「${tier}」在基线 ${table.source} 中不存在`);
        }
      }
      return;
    }
    case 'examType': {
      if (!Array.isArray(pred.examTypes) || pred.examTypes.length === 0) {
        at('COMBO_RULE_EMPTY_WHEN', `${path}.examTypes`, '检查类型集合为空，规则永不命中');
        return;
      }
      for (const et of pred.examTypes) {
        if (!EXAM_TYPES.includes(et)) {
          at('COMBO_RULE_UNKNOWN_EXAM_TYPE', `${path}.examTypes`, `未知检查类型：${String(et)}`);
        }
      }
      return;
    }
    case 'bodyPart': {
      if (!Array.isArray(pred.any) || pred.any.length === 0) {
        at('COMBO_RULE_EMPTY_WHEN', `${path}.any`, '部位关键词集合为空，规则永不命中');
      }
      return;
    }
    case 'emergency':
      return;
    case 'elapsedMinutes': {
      validateBounds(at, `${path}`, pred.min, pred.max);
      return;
    }
    case 'param': {
      if (!NUMERIC_TAG_SET.has(pred.tag)) {
        at('COMBO_RULE_INVALID_NUMERIC_TAG', `${path}.tag`, `${String(pred.tag)} 不是数值型采集参数`);
      }
      validateBounds(at, path, pred.min, pred.max);
      return;
    }
    case 'textParam': {
      if (typeof pred.tag !== 'string' || pred.tag.trim() === '') {
        at('COMBO_RULE_UNKNOWN_TAG', `${path}.tag`, '自由文本条件缺 tag');
        return;
      }
      if (NUMERIC_TAG_SET.has(pred.tag)) {
        at('COMBO_RULE_UNKNOWN_TAG', `${path}.tag`, `${pred.tag} 是数值型参数，请用 param 谓词`);
      }
      if (!TEXT_MATCHES.has(pred.match)) {
        at('COMBO_RULE_UNKNOWN_OP', `${path}.match`, `未知文本匹配方式：${String(pred.match)}`);
      }
      if (pred.match !== 'empty' && pred.match !== 'notEmpty' && (pred.value ?? '') === '') {
        at('COMBO_RULE_UNKNOWN_OP', `${path}.value`, `匹配方式 ${pred.match} 必须给 value`);
      }
      return;
    }
    case 'compare': {
      if (!COMPARISONS.has(pred.cmp)) {
        at('COMBO_RULE_UNKNOWN_OP', `${path}.cmp`, `未知比较方式：${String(pred.cmp)}`);
      }
      validateOperand(at, `${path}.left`, pred.left);
      validateOperand(at, `${path}.right`, pred.right);
      return;
    }
    case 'ratio': {
      validateOperand(at, `${path}.left`, pred.left);
      validateOperand(at, `${path}.right`, pred.right);
      for (const [side, operand] of [
        ['left', pred.left],
        ['right', pred.right],
      ] as const) {
        if (operand.kind === 'asNumber') {
          at(
            'COMBO_RULE_BAD_RATIO',
            `${path}.${side}`,
            `比值两侧都必须是数值型参数或常数，${operand.tag} 是文本型`,
          );
        }
      }
      validateBounds(at, path, pred.min, pred.max);
      return;
    }
    case 'all':
    case 'any': {
      if (!Array.isArray(pred.of) || pred.of.length === 0) {
        at('COMBO_RULE_EMPTY_WHEN', `${path}.of`, `${pred.op} 的子谓词集合为空`);
        return;
      }
      pred.of.forEach((child, i) => validatePredicate(child, `${path}.of[${i}]`, depth + 1, rule, table, at));
      return;
    }
    case 'not': {
      validatePredicate(pred.of, `${path}.of`, depth + 1, rule, table, at);
      return;
    }
    default:
      at('COMBO_RULE_UNKNOWN_OP', `${path}.op`, `未知谓词：${String((pred as { op: string }).op)}`);
  }
}

function validateBounds(
  at: ProblemSink,
  path: string,
  min: number | undefined,
  max: number | undefined,
): void {
  if (min !== undefined && max !== undefined && !(max >= min)) {
    at('COMBO_RULE_INVALID_RANGE', path, `区间写反：min=${min} max=${max}`);
  }
  if (min === undefined && max === undefined) {
    at('COMBO_RULE_INVALID_RANGE', path, '区间两端都没给，恒真条件会让规则永中');
  }
}

function validateOperand(at: ProblemSink, path: string, operand: ComboOperand): void {
  if (operand === undefined || operand === null || typeof operand.kind !== 'string') {
    at('COMBO_RULE_BAD_RATIO', path, `操作数缺 kind：${JSON.stringify(operand)}`);
    return;
  }
  if (operand.kind === 'const') {
    if (!Number.isFinite(operand.value)) {
      at('COMBO_RULE_INVALID_RANGE', `${path}.value`, `常数不是有限数：${String(operand.value)}`);
    }
    return;
  }
  if (operand.kind === 'numeric') {
    if (!NUMERIC_TAG_SET.has(operand.tag)) {
      at('COMBO_RULE_INVALID_NUMERIC_TAG', `${path}.tag`, `${String(operand.tag)} 不是数值型采集参数`);
    }
    return;
  }
  if (operand.kind === 'asNumber') {
    if (NUMERIC_TAG_SET.has(operand.tag)) {
      at(
        'COMBO_RULE_BAD_RATIO',
        `${path}.tag`,
        `${operand.tag} 已是数值型，应直接用 numeric 操作数`,
      );
    }
    if (typeof operand.tag !== 'string' || operand.tag.trim() === '') {
      at('COMBO_RULE_UNKNOWN_TAG', `${path}.tag`, '文本转数值操作数缺 tag');
    }
  }
}

/* ------------------------------------------------------------------ *
 * 求值上下文
 * ------------------------------------------------------------------ */

/** 求值上下文：由 rules.ts 已算出的事实拼装，不重复解析时间、不重复择档。 */
export interface ComboContext {
  readonly recordKey: string;
  readonly bodyPart: string | null;
  readonly examType: string | null;
  readonly tier: CalibrationTier;
  readonly tierFallback: boolean;
  readonly urgency: string | null;
  readonly elapsedMinutes: number | null;
  /** 设备上报原值（判断空值、自由文本用） */
  readonly params: Readonly<Partial<Record<AcquisitionTag, AcquisitionParam>>>;
  /** 已折算到基线单位的数值；单位不认识时该键缺失 */
  readonly numeric: Readonly<Partial<Record<NumericTag, number>>>;
}

/** 命中的依据：一条组合结论到底是由哪几个字段凑出来的。 */
export interface ComboEvidenceItem {
  readonly tag: AcquisitionTag;
  readonly label: string;
  readonly value: string;
}

export interface ComboRuleHit {
  readonly ruleId: string;
  readonly name: string;
  readonly severity: ComboSeverity;
  readonly reasonCode: ComboReasonCode;
  readonly message: string;
  readonly evidence: readonly ComboEvidenceItem[];
  /** 依据字段是否都取到了可判读的值；false 时结论只能当提示看 */
  readonly evidenceResolved: boolean;
}

/** 校验通过、可直接求值的规则集。 */
export interface CompiledComboRuleSet {
  readonly rules: readonly ComboRule[];
  readonly source: string;
  /** 启用的规则号，按声明顺序 */
  readonly ruleIds: readonly string[];
}

/**
 * 加载并校验规则集。**有问题就抛错**，不返回半截规则集——
 * 静默丢弃一条规则等于现场少一道门，却没人知道。
 */
export function loadComboRules(rules: readonly ComboRule[], table: CalibrationTable): CompiledComboRuleSet {
  const problems = validateComboRules(rules, table);
  if (problems.length > 0) throw new ComboRuleConfigError(problems);
  return {
    rules: [...rules],
    source: `combo-rules:${table.source}`,
    ruleIds: rules.map((r) => r.id),
  };
}

/** 便于单测与离线：空规则集。 */
export function emptyComboRuleSet(): CompiledComboRuleSet {
  return { rules: [], source: 'combo-rules:empty', ruleIds: [] };
}

/* ------------------------------------------------------------------ *
 * 求值
 * ------------------------------------------------------------------ */

/**
 * 跑组合规则。
 *
 * **取不到值即判不命中**：数值谓词所需的字段缺失、单位不认识、时间不可解析时，
 * 该条规则在本记录上不出结论（宁可漏报也不误报——误报会把正常采集推去返工）。
 * 这类字段的缺失由 rules.ts 的缺项集合单独报，两边不重复也不互相顶替。
 */
export function evaluateComboRules(
  context: ComboContext,
  set: CompiledComboRuleSet,
): readonly ComboRuleHit[] {
  const hits: ComboRuleHit[] = [];
  for (const rule of set.rules) {
    if (!evaluatePredicate(rule.when, context)) continue;
    const evidence = collectEvidence(rule, context);
    hits.push({
      ruleId: rule.id,
      name: rule.name,
      severity: rule.severity,
      reasonCode: rule.severity === 'blocking' ? 'COMBO_RULE_BLOCKING' : 'COMBO_RULE_ADVISORY',
      message: renderExplain(rule, context),
      evidence: evidence.items,
      evidenceResolved: evidence.resolved,
    });
  }
  return hits;
}

function evaluatePredicate(pred: ComboPredicate, ctx: ComboContext): boolean {
  switch (pred.op) {
    case 'tier':
      return pred.tiers.includes(ctx.tier);
    case 'examType':
      return ctx.examType !== null && pred.examTypes.includes(ctx.examType.trim() as ExamType);
    case 'bodyPart': {
      const part = (ctx.bodyPart ?? '').trim().toLowerCase();
      if (part === '') return false;
      return pred.any.some((kw) => part.includes(kw.toLowerCase()));
    }
    case 'emergency':
      return isEmergency(ctx.urgency) === pred.is;
    case 'elapsedMinutes': {
      const value = ctx.elapsedMinutes;
      if (value === null) return false;
      return withinBounds(value, pred.min, pred.max, pred.minExclusive === true, pred.maxExclusive === true);
    }
    case 'param': {
      const value = ctx.numeric[pred.tag];
      if (value === undefined || !Number.isFinite(value)) return false;
      return withinBounds(value, pred.min, pred.max, pred.minExclusive === true, pred.maxExclusive === true);
    }
    case 'textParam': {
      const raw = ctx.params[pred.tag];
      const text = (raw?.value ?? '').trim();
      switch (pred.match) {
        case 'empty':
          return raw === undefined || text === '';
        case 'notEmpty':
          return raw !== undefined && text !== '';
        case 'contains':
          return text !== '' && text.includes(pred.value ?? '');
        case 'notContains':
          return text === '' || !text.includes(pred.value ?? '');
        case 'equals':
          return text === (pred.value ?? '').trim();
        default:
          return false;
      }
    }
    case 'compare': {
      const left = operandValue(pred.left, ctx);
      const right = operandValue(pred.right, ctx);
      if (left === null || right === null) return false;
      switch (pred.cmp) {
        case 'gt':
          return left > right;
        case 'gte':
          return left >= right;
        case 'lt':
          return left < right;
        case 'lte':
          return left <= right;
        case 'eq':
          return left === right;
        default:
          return false;
      }
    }
    case 'ratio': {
      const left = operandValue(pred.left, ctx);
      const right = operandValue(pred.right, ctx);
      if (left === null || right === null || right === 0) return false;
      return withinBounds(left / right, pred.min, pred.max, pred.minExclusive === true, pred.maxExclusive === true);
    }
    case 'all':
      return pred.of.every((child) => evaluatePredicate(child, ctx));
    case 'any':
      return pred.of.some((child) => evaluatePredicate(child, ctx));
    case 'not':
      return !evaluatePredicate(pred.of, ctx);
    default:
      return false;
  }
}

function withinBounds(
  value: number,
  min: number | undefined,
  max: number | undefined,
  minExclusive: boolean,
  maxExclusive: boolean,
): boolean {
  if (min !== undefined) {
    if (minExclusive ? value <= min : value < min) return false;
  }
  if (max !== undefined) {
    if (maxExclusive ? value >= max : value > max) return false;
  }
  return true;
}

function operandValue(operand: ComboOperand, ctx: ComboContext): number | null {
  switch (operand.kind) {
    case 'const':
      return operand.value;
    case 'numeric': {
      const v = ctx.numeric[operand.tag];
      return v === undefined || !Number.isFinite(v) ? null : v;
    }
    case 'asNumber':
      return parseLeadingNumber(ctx.params[operand.tag]?.value ?? null);
  }
}

/**
 * 从上报原串里取数值：`"8.0cm"` → 8、`"12.5 "` → 12.5、`"约10"` → 10。
 * 取不到（空值、全是文字、带单位前缀且开头不是数字）返回 null，由调用方判不命中。
 */
export function parseLeadingNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const match = /^\s*(-?\d+(?:\.\d+)?)/.exec(raw);
  if (match === null) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

/** 依据字段取值。字段缺失或数值取不到时 `resolved=false`，结论只能当提示看。 */
function collectEvidence(
  rule: ComboRule,
  ctx: ComboContext,
): { items: ComboEvidenceItem[]; resolved: boolean } {
  const items: ComboEvidenceItem[] = [];
  let resolved = true;
  for (const tag of rule.evidence) {
    const label = ACQUISITION_TAG_LABELS[tag];
    const raw = ctx.params[tag];
    const text = (raw?.value ?? '').trim();
    if (raw === undefined || text === '') {
      items.push({ tag, label, value: '（本条 OBX 未回传）' });
      resolved = false;
      continue;
    }
    if (ACQUISITION_VALUE_KINDS[tag] === 'number') {
      const normalized = ctx.numeric[tag as NumericTag];
      if (normalized === undefined) {
        items.push({ tag, label, value: `${text}（单位「${raw?.unit ?? '（空）'}」不认识，未折算）` });
        resolved = false;
        continue;
      }
      items.push({ tag, label, value: `${normalized}${unitSuffix(tag as NumericTag, raw?.unit ?? null)}` });
      continue;
    }
    items.push({ tag, label, value: text });
  }
  return { items, resolved };
}

function unitSuffix(tag: NumericTag, rawUnit: string | null): string {
  if (rawUnit === null || rawUnit.trim() === '') return '';
  return ` ${rawUnit.trim()}`;
}

/** 说明模板占位：`{DEPTH}` 取本次采集值，`{tier}` / `{bodyPart}` / `{examType}` / `{urgency}` 取上下文事实。 */
function renderExplain(rule: ComboRule, ctx: ComboContext): string {
  return rule.explain.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, key: string) => {
    if (key === 'tier') return ctx.tier;
    if (key === 'bodyPart') return ctx.bodyPart ?? '（未回传）';
    if (key === 'examType') return ctx.examType ?? '（未回传）';
    if (key === 'urgency') return ctx.urgency ?? '（未回传）';
    if (key === 'elapsed') return ctx.elapsedMinutes === null ? '（不可解析）' : `${ctx.elapsedMinutes} 分钟`;
    const numeric = ctx.numeric[key as NumericTag];
    if (numeric !== undefined) return `${numeric}${unitSuffix(key as NumericTag, ctx.params[key as AcquisitionTag]?.unit ?? null)}`;
    return whole;
  });
}

/* ------------------------------------------------------------------ *
 * 规则表（增删规则只改这一段）
 * ------------------------------------------------------------------ */

/**
 * 内置组合缺陷规则。
 *
 * 排序即看板展示顺序：先阻断、后提示，同严重度内按规则号稳定排序。
 * 每条规则都对应一类**现场真的发生过**的返工原因，不是为了凑条数造的组合。
 */
export const BUILTIN_COMBO_RULES: readonly ComboRule[] = [
  {
    id: 'COMBO_SHALLOW_ABDOMINAL_DEPTH',
    name: '浅表部位用了腹部级深度',
    severity: 'blocking',
    when: {
      op: 'all',
      of: [
        { op: 'tier', tiers: ['浅表'] },
        { op: 'param', tag: 'DEPTH', min: 8 },
      ],
    },
    explain: '浅表检查（{bodyPart}）深度报了 {DEPTH}，是腹部档的取景深度，怀疑照抄了上一次腹部检查的预设',
    evidence: ['DEPTH', 'FREQ'],
  },
  {
    id: 'COMBO_SCALE_EXCEEDS_DEPTH',
    name: '标尺刻度超过成像深度',
    severity: 'blocking',
    when: {
      op: 'compare',
      left: { kind: 'asNumber', tag: 'SCALE' },
      cmp: 'gt',
      right: { kind: 'numeric', tag: 'DEPTH' },
    },
    explain: '标尺刻度 {SCALE} 大于成像深度 {DEPTH}，量程与成像对不上，这段的距离读数不可信',
    evidence: ['SCALE', 'DEPTH'],
  },
  {
    id: 'COMBO_DEEP_LOW_FRAME_RATE',
    name: '深部成像配极低帧率',
    severity: 'blocking',
    when: {
      op: 'all',
      of: [
        { op: 'param', tag: 'DEPTH', min: 12 },
        { op: 'param', tag: 'FRAME_RATE', max: 12, maxExclusive: true },
      ],
    },
    explain: '深度 {DEPTH} 配帧率 {FRAME_RATE}，深部成像配这么低的帧率会漏掉运动与微小结构，需确认是否预设没切回来',
    evidence: ['DEPTH', 'FRAME_RATE'],
  },
  {
    id: 'COMBO_DEEP_HIGH_GAIN',
    name: '深部成像配近场过增益',
    severity: 'advisory',
    when: {
      op: 'all',
      of: [
        { op: 'param', tag: 'DEPTH', min: 15 },
        { op: 'param', tag: 'GAIN', min: 85 },
      ],
    },
    explain: '深度 {DEPTH} 仍把增益开到 {GAIN}，近场过增益会让远场回声衰减、组织界面糊掉，请技师确认远场是否看得清',
    evidence: ['DEPTH', 'GAIN'],
  },
  {
    id: 'COMBO_GAIN_DEPTH_MISMATCH',
    name: '增益与深度显著不匹配',
    severity: 'advisory',
    when: {
      op: 'ratio',
      left: { kind: 'numeric', tag: 'GAIN' },
      right: { kind: 'numeric', tag: 'DEPTH' },
      max: 4,
      maxExclusive: true,
    },
    explain: '增益 {GAIN} 相对深度 {DEPTH} 明显偏低（每厘米不足 4 dB），多半是没重新调 TGC，图像偏暗',
    evidence: ['GAIN', 'DEPTH'],
  },
  {
    id: 'COMBO_SHALLOW_NO_POSITION_NOTE',
    name: '浅表检查缺体位注释',
    severity: 'advisory',
    when: {
      op: 'all',
      of: [
        { op: 'tier', tiers: ['浅表'] },
        // 只判「空栏」。体位栏是自由文本，「颈前横切」「右颈横切」这类写法
        // 并不含「位」字却是合规描述，按字面抠「位」会把正常样例误报成缺注释；
        // 栏里填的到底算不算体位描述，交给模型判读，不在规则层猜。
        { op: 'textParam', tag: 'POSITION', match: 'empty' },
      ],
    },
    explain: '{bodyPart} 属于浅表检查，但体位栏空着，复查时说不清切的是哪个部位、哪个切面',
    evidence: ['POSITION'],
  },
  {
    id: 'COMBO_EMERGENCY_WINDOW_MISMATCH',
    name: '急诊标记与开单时窗不匹配',
    severity: 'blocking',
    when: {
      op: 'all',
      of: [
        { op: 'emergency', is: true },
        // 恰好 60 分钟仍算压线界内：与 timeWindow 的闭区间口径一致，
        // 不能同一刻既「界内」又「阻断」，否则两种说法同时成立，报到人手里无法自洽。
        { op: 'elapsedMinutes', min: 60, minExclusive: true },
      ],
    },
    explain: '这条按急诊受理（{urgency}），但开单到采集隔了 {elapsed}，已过急诊允许的 1 小时时窗，不是急诊流程走的',
    // 依据是开单与采集两个时刻，不落在任何 OBX 采集字段上，故 evidence 留空；
    // 开单/采集时刻在 timeWindow 里可查，这里不硬凑一个字段名上去。
    evidence: [],
  },
  {
    id: 'COMBO_CARDIAC_LOW_FRAME_RATE',
    name: '心脏检查帧率不足二维标准',
    severity: 'advisory',
    when: {
      op: 'all',
      of: [
        { op: 'tier', tiers: ['心脏'] },
        { op: 'param', tag: 'FRAME_RATE', max: 15, maxExclusive: true },
      ],
    },
    explain: '{bodyPart} 走心脏档，帧率只有 {FRAME_RATE}，低于二维常用的 15 fps，舒缩期运动可能被漏帧',
    evidence: ['FRAME_RATE', 'DEPTH'],
  },
  {
    id: 'COMBO_LOW_FREQ_FOR_SHALLOW',
    name: '浅表检查用了低频探头',
    severity: 'advisory',
    when: {
      op: 'all',
      of: [
        { op: 'tier', tiers: ['浅表'] },
        { op: 'param', tag: 'FREQ', max: 3 },
      ],
    },
    explain: '{bodyPart} 是浅表检查，探头频率只有 {FREQ}，浅表结构分辨率不足，通常是没换高频探头',
    evidence: ['FREQ', 'DEPTH'],
  },
  {
    id: 'COMBO_ABDOMINAL_HIGH_FREQ',
    name: '腹部深度配高频探头',
    severity: 'advisory',
    when: {
      op: 'all',
      of: [
        { op: 'tier', tiers: ['腹部'] },
        { op: 'param', tag: 'DEPTH', min: 12 },
        { op: 'param', tag: 'FREQ', min: 10 },
      ],
    },
    explain: '深度 {DEPTH} 的腹深部成像用了 {FREQ} 高频探头，穿透不足，深部回声多半取不到',
    evidence: ['DEPTH', 'FREQ'],
  },
];

/** 取值域收敛检查用：文本型 tag 集合。 */
export const TEXT_ACQUISITION_TAGS = Object.entries(ACQUISITION_VALUE_KINDS)
  .filter(([, kind]) => kind !== 'number')
  .map(([tag]) => tag as AcquisitionTag);

/**
 * 内置规则集，按基线表来源缓存。
 *
 * 缓存键取 `table.source`：同一份基线文件只校验一次；换基线即重校验，
 * 不会出现「换了档位却还拿旧规则集跑」的陈旧命中。
 * 校验不通过照样抛错——内置规则引用了基线里没有的部位档，说明基线被改残了，
 * 这属于启动期该拦下的配置事故，不是运行期该静默降级的事。
 */
const BUILTIN_SET_CACHE = new Map<string, CompiledComboRuleSet>();

/** 取内置规则集（对给定基线表校验并缓存）。 */
export function defaultComboRuleSet(table: CalibrationTable): CompiledComboRuleSet {
  const cached = BUILTIN_SET_CACHE.get(table.source);
  if (cached !== undefined) return cached;
  const compiled = loadComboRules(BUILTIN_COMBO_RULES, table);
  BUILTIN_SET_CACHE.set(table.source, compiled);
  return compiled;
}

/** 供上游把设备原值折算到基线单位后填入 ComboContext。 */
export function buildNumericMap(
  params: Readonly<Partial<Record<AcquisitionTag, AcquisitionParam>>>,
  table: CalibrationTable,
  tier: CalibrationTier,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const tag of ['FREQ', 'DEPTH', 'GAIN', 'FRAME_RATE'] as const) {
    const param = params[tag];
    if (param === undefined || param.numeric === null) continue;
    const baseline = table.tiers.get(tier);
    if (baseline === undefined) continue;
    const norm = normalizeToBaselineUnit(param.numeric, param.unit, baseline.ranges[tag].unit);
    if (!norm.unitKnown) continue;
    out[tag] = norm.value;
  }
  return out;
}