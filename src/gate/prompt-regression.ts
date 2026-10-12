/**
 * 提示词回归：拿固定样例集给两套模板打指纹，比改动前后是否一致。
 *
 * 要防的是这么一件事：有人把判读系统提示里「不要重复罗列规则原文」改成
 * 「必要时可补充规则说明」，代码编译通过、测试全绿、放行口径却悄悄变了——
 * 因为模型侧从来没人比对过渲染结果。提示词本身就是门禁口径的一部分，
 * 它必须像区间值一样被回归。
 *
 * 做法：
 * - 样例集来自 `sample-set.ts`（干净采集 / 组合缺陷 / 注释冲突 / 脏数据 四类，
 *   纯函数、无随机、无当前时间，因此输出逐字节可重现）；
 * - 每条样例 × 每条模板渲染一次，对 system 段与 user 段各取 sha256 指纹；
 * - 指纹基线落盘为 `tests/prompts-regression/baseline/prompt-signatures.json`，
 *   改动前后各跑一次，`compareSignatures()` 输出逐条差异与一致率变化。
 *
 * 指纹只覆盖提示词文本与版本号，**不含任何患者可识别字段**
 * （样例本身就是脱敏构造，且模板层就不允许患者标识进入）。
 */

import { createHash } from 'node:crypto';

import {
  PROMPT_TEMPLATES,
  PROMPT_VERSION,
  type PromptTemplateId,
} from './prompt-templates.js';
import { judgeCaptureTemplate, suggestRemediationTemplate } from './prompts.js';
import { SCHEMA_VERSIONS, type SchemaKind } from './schema.js';
import {
  SAMPLE_CATEGORIES,
  SAMPLE_CATEGORY_LABELS,
  buildSampleSet,
  evaluateSampleSet,
  type SampleCategory,
} from './sample-set.js';
import type { RuleGateResult } from './rules.js';

/** 每类样例取前几条：够覆盖四类形态，又不至于让每次回归刷屏。 */
export const PROMPT_REGRESSION_PER_CATEGORY = 2;

export const PROMPT_REGRESSION_SET_ID = 'ultrasound-capture-gate-prompt-regression';
export const PROMPT_REGRESSION_SET_VERSION = 'r1';

export interface PromptRegressionCase {
  readonly caseId: string;
  readonly category: SampleCategory;
  readonly categoryLabel: string;
  readonly title: string;
  readonly result: RuleGateResult;
}

/**
 * 固定样例集：四类各取前 N 条。
 *
 * 用 `evaluateSampleSet(buildSampleSet())` 而不是手工拼 `RuleGateResult`，
 * 是为了让样例和规则层真实跑出来的结论同源——规则层改判了，回归基线自然要重刷，
 * 不存在「基线里的样例是一套假数据、与实际渲染对不上」的问题。
 */
export function buildPromptRegressionCases(
  perCategory: number = PROMPT_REGRESSION_PER_CATEGORY,
): readonly PromptRegressionCase[] {
  const evaluated = evaluateSampleSet(buildSampleSet());
  const out: PromptRegressionCase[] = [];
  for (const category of SAMPLE_CATEGORIES) {
    const picked = evaluated
      .filter((e) => e.sample.category === category)
      .slice(0, Math.max(1, perCategory));
    for (const e of picked) {
      out.push({
        caseId: e.sample.caseId,
        category,
        categoryLabel: SAMPLE_CATEGORY_LABELS[category],
        title: e.sample.title,
        result: e.result,
      });
    }
  }
  if (out.length !== SAMPLE_CATEGORIES.length * Math.max(1, perCategory)) {
    throw new Error(
      `[PROMPT_REGRESSION_SET_INCOMPLETE] 样例集凑不齐：期望 ` +
        `${SAMPLE_CATEGORIES.length * Math.max(1, perCategory)} 条，实际 ${out.length} 条`,
    );
  }
  return out;
}

export function digest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/** 一条样例在一条模板下的渲染指纹。 */
export interface PromptSignature {
  readonly caseId: string;
  readonly category: SampleCategory;
  readonly templateId: PromptTemplateId;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  /** system 段指纹 */
  readonly systemDigest: string;
  /** user 段指纹（已含事实块与输出契约） */
  readonly userDigest: string;
  /** 规则层结论摘要：有无阻断项、缺项数，用于区分「话术变了」与「判定变了」 */
  readonly blocking: boolean;
  readonly missingCount: number;
}

function signatureFor(
  testCase: PromptRegressionCase,
  templateId: PromptTemplateId,
): PromptSignature {
  const template =
    templateId === 'judge_capture'
      ? judgeCaptureTemplate(testCase.result)
      : suggestRemediationTemplate(testCase.result);
  const system = template.messages.find((m) => m.role === 'system');
  const user = template.messages.find((m) => m.role === 'user');
  return {
    caseId: testCase.caseId,
    category: testCase.category,
    templateId,
    promptVersion: template.promptVersion,
    schemaVersion: template.schemaVersion,
    systemDigest: digest(system?.content ?? ''),
    userDigest: digest(user?.content ?? ''),
    blocking: testCase.result.hasBlocking,
    missingCount: testCase.result.missing.length,
  };
}

export function buildPromptSignatures(
  cases: readonly PromptRegressionCase[] = buildPromptRegressionCases(),
): readonly PromptSignature[] {
  const out: PromptSignature[] = [];
  for (const testCase of cases) {
    for (const id of Object.keys(PROMPT_TEMPLATES) as PromptTemplateId[]) {
      out.push(signatureFor(testCase, id));
    }
  }
  return out;
}

export interface PromptSignatureDiff {
  readonly caseId: string;
  readonly templateId: PromptTemplateId;
  /** 变化描述；一致时为 null */
  readonly changed: string | null;
}

export interface PromptRegressionReport {
  readonly setId: string;
  readonly setVersion: string;
  readonly promptFamilyVersion: string;
  readonly schemaVersions: Readonly<Record<SchemaKind, string>>;
  readonly total: number;
  readonly changedCount: number;
  /** 判定一致率：1 表示与基线逐条一致 */
  readonly consistencyRate: number;
  readonly diffs: readonly PromptSignatureDiff[];
  /** 每类样例的改动条数，便于一眼看出改动集中在哪一类形态上 */
  readonly changedByCategory: Readonly<Record<string, number>>;
}

function describeChange(base: PromptSignature, current: PromptSignature): string | null {
  const parts: string[] = [];
  if (base.promptVersion !== current.promptVersion) {
    parts.push(`模板版本 ${base.promptVersion} → ${current.promptVersion}`);
  }
  if (base.schemaVersion !== current.schemaVersion) {
    parts.push(`schema 版本 ${base.schemaVersion} → ${current.schemaVersion}`);
  }
  if (base.systemDigest !== current.systemDigest) parts.push('system 段话术变了');
  if (base.userDigest !== current.userDigest) parts.push('user 段渲染结果变了');
  if (base.blocking !== current.blocking) {
    parts.push(`阻断项 ${base.blocking ? '有' : '无'} → ${current.blocking ? '有' : '无'}`);
  }
  if (base.missingCount !== current.missingCount) {
    parts.push(`缺项数 ${base.missingCount} → ${current.missingCount}`);
  }
  return parts.length === 0 ? null : parts.join('；');
}

/** 比对基线与当前；基线里没有的条目按「新增样例」报出来，而不是当成一致。 */
export function compareSignatures(
  base: readonly PromptSignature[],
  current: readonly PromptSignature[],
): PromptRegressionReport {
  const baseByKey = new Map(base.map((s) => [`${s.caseId}|${s.templateId}`, s]));
  const diffs: PromptSignatureDiff[] = [];
  const changedByCategory: Record<string, number> = {};
  let changedCount = 0;

  for (const cur of current) {
    const key = `${cur.caseId}|${cur.templateId}`;
    const prev = baseByKey.get(key);
    if (prev === undefined) {
      changedCount += 1;
      changedByCategory[cur.category] = (changedByCategory[cur.category] ?? 0) + 1;
      diffs.push({ caseId: cur.caseId, templateId: cur.templateId, changed: '基线中无此条目（新增样例或改了模板 id）' });
      continue;
    }
    const changed = describeChange(prev, cur);
    if (changed !== null) {
      changedCount += 1;
      changedByCategory[cur.category] = (changedByCategory[cur.category] ?? 0) + 1;
      diffs.push({ caseId: cur.caseId, templateId: cur.templateId, changed });
    }
  }

  // 基线里有、当前没有的条目：样例被删或被改名，同样算不一致。
  const currentKeys = new Set(current.map((s) => `${s.caseId}|${s.templateId}`));
  for (const prev of base) {
    const key = `${prev.caseId}|${prev.templateId}`;
    if (currentKeys.has(key)) continue;
    changedCount += 1;
    changedByCategory[prev.category] = (changedByCategory[prev.category] ?? 0) + 1;
    diffs.push({ caseId: prev.caseId, templateId: prev.templateId, changed: '基线中有此条目，当前缺失' });
  }

  return {
    setId: PROMPT_REGRESSION_SET_ID,
    setVersion: PROMPT_REGRESSION_SET_VERSION,
    promptFamilyVersion: PROMPT_VERSION,
    schemaVersions: SCHEMA_VERSIONS,
    total: current.length,
    changedCount,
    consistencyRate: current.length === 0 ? 1 : (current.length - changedCount) / current.length,
    diffs,
    changedByCategory,
  };
}

/** 基线文件与报告的序列化形状；字段顺序固定，便于人工 diff 基线文件。 */
export interface PromptBaselineFile {
  readonly setId: string;
  readonly setVersion: string;
  readonly promptFamilyVersion: string;
  readonly schemaVersions: Readonly<Record<SchemaKind, string>>;
  readonly cases: Readonly<Record<SampleCategory, string[]>>;
  readonly signatures: readonly PromptSignature[];
}

export function toBaselineFile(
  signatures: readonly PromptSignature[] = buildPromptSignatures(),
): PromptBaselineFile {
  const cases: Record<SampleCategory, string[]> = {
    clean: [],
    combination: [],
    note_conflict: [],
    dirty: [],
  };
  for (const s of signatures) {
    if (s.templateId !== 'judge_capture') continue;
    cases[s.category].push(s.caseId);
  }
  return {
    setId: PROMPT_REGRESSION_SET_ID,
    setVersion: PROMPT_REGRESSION_SET_VERSION,
    promptFamilyVersion: PROMPT_VERSION,
    schemaVersions: SCHEMA_VERSIONS,
    cases,
    signatures,
  };
}

export function fromBaselineFile(raw: unknown): readonly PromptSignature[] {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('[PROMPT_BASELINE_INVALID] 基线文件根节点必须是对象');
  }
  const list = (raw as { signatures?: unknown }).signatures;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('[PROMPT_BASELINE_INVALID] 基线文件 signatures 必须是非空数组');
  }
  return list as readonly PromptSignature[];
}

/** 报告的一行行文本：给 CI 日志与人工核对用。 */
export function formatReport(report: PromptRegressionReport): string {
  const lines: string[] = [];
  lines.push(
    `提示词回归 ${report.setId}@${report.setVersion}：共 ${report.total} 条，` +
      `一致 ${report.total - report.changedCount} 条，变动 ${report.changedCount} 条，` +
      `判定一致率 ${(report.consistencyRate * 100).toFixed(1)}%`,
  );
  lines.push(`模板族版本：${report.promptFamilyVersion}`);
  for (const [kind, version] of Object.entries(report.schemaVersions)) {
    lines.push(`schema ${kind}：${version}`);
  }
  if (report.diffs.length > 0) {
    lines.push('变动明细：');
    for (const d of report.diffs) {
      lines.push(`  - ${d.caseId} / ${d.templateId}：${d.changed ?? ''}`);
    }
  }
  return lines.join('\n');
}