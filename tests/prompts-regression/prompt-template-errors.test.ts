/**
 * 模板与 schema 的失败路径：缺变量、版本对不上时**明确报错**，不静默降级。
 *
 * 为什么把这条单列：静默降级是这个系统里最危险的一种失败。模板少一个变量照样能
 * 渲染出一段读起来完全正常的 prompt，模型照样会给出一个像模像样的判读，
 * 技师照样会把它当成依据——而上游根本不知道出了问题。报错必须发生在渲染这一步。
 */

import { describe, expect, it } from 'vitest';

import {
  PROMPT_TEMPLATES,
  PROMPT_VERSION,
  PromptTemplateError,
  assertPromptVersionCompatible,
  assertTemplateWellFormed,
  getPromptTemplate,
  renderUserPrompt,
  type PromptTemplateSpec,
} from '../../src/gate/prompt-templates';
import {
  SCHEMA_KINDS,
  SCHEMA_VERSIONS,
  SchemaVersionError,
  assertSchemaCompatible,
  describeSchemaVersions,
} from '../../src/gate/schema';
import { judgeCaptureTemplate, suggestRemediationTemplate } from '../../src/gate/prompts';
import { buildSampleSet, evaluateSampleSet } from '../../src/gate/sample-set';

const GATE_RESULT = evaluateSampleSet(buildSampleSet())[0]?.result as NonNullable<
  ReturnType<typeof evaluateSampleSet>[number]['result']
>;

function specWith(overrides: Partial<PromptTemplateSpec>): PromptTemplateSpec {
  return { ...PROMPT_TEMPLATES.judge_capture, ...overrides } as PromptTemplateSpec;
}

describe('模板渲染：缺变量即报错', () => {
  it('缺少必填变量抛 PROMPT_VAR_MISSING，并指出是哪个变量', () => {
    try {
      renderUserPrompt(PROMPT_TEMPLATES.judge_capture, {});
      throw new Error('本该抛 PROMPT_VAR_MISSING，却渲染成功了');
    } catch (error) {
      expect(error).toBeInstanceOf(PromptTemplateError);
      const e = error as PromptTemplateError;
      expect(e.code).toBe('PROMPT_VAR_MISSING');
      expect(e.templateId).toBe('judge_capture');
      expect(e.pointer).toBe('fact_block');
      expect(e.message).toContain('[PROMPT_VAR_MISSING]');
    }
  });

  it('变量为空串 / 纯空白抛 PROMPT_VAR_EMPTY，不渲染成「变量处空白」', () => {
    try {
      renderUserPrompt(PROMPT_TEMPLATES.judge_capture, { fact_block: '   ' });
      throw new Error('本该抛 PROMPT_VAR_EMPTY，却渲染成功了');
    } catch (error) {
      expect((error as PromptTemplateError).code).toBe('PROMPT_VAR_EMPTY');
    }
  });

  it('整改建议模板缺 priority_line 同样报错（两套模板各自独立校验）', () => {
    try {
      renderUserPrompt(PROMPT_TEMPLATES.suggest_remediation, { fact_block: '事实' });
      throw new Error('本该抛 PROMPT_VAR_MISSING，却渲染成功了');
    } catch (error) {
      const e = error as PromptTemplateError;
      expect(e.code).toBe('PROMPT_VAR_MISSING');
      expect(e.templateId).toBe('suggest_remediation');
      expect(e.pointer).toBe('priority_line');
    }
  });

  it('未知模板 id 抛 PROMPT_UNKNOWN_TEMPLATE，不返回 undefined 让调用方自己摸', () => {
    try {
      getPromptTemplate('judge_capture_v2');
      throw new Error('本该抛 PROMPT_UNKNOWN_TEMPLATE，却返回了值');
    } catch (error) {
      const e = error as PromptTemplateError;
      expect(e.code).toBe('PROMPT_UNKNOWN_TEMPLATE');
      expect(e.message).toContain('judge_capture');
    }
  });
});

describe('模板自检：占位符与声明必须对齐', () => {
  it('模板写了 {{x}} 却没声明 x → PROMPT_VAR_UNDECLARED', () => {
    const spec = specWith({ userTemplate: '{{fact_block}}\n{{extra_hint}}', requiredVars: ['fact_block'] });
    try {
      assertTemplateWellFormed(spec);
      throw new Error('本该抛 PROMPT_VAR_UNDECLARED，却通过了');
    } catch (error) {
      const e = error as PromptTemplateError;
      expect(e.code).toBe('PROMPT_VAR_UNDECLARED');
      expect(e.pointer).toBe('user');
    }
  });

  it('声明了 x 但模板里没有占位符 → PROMPT_VAR_UNDECLARED（反向也一样报错）', () => {
    const spec = specWith({ userTemplate: '只有事实', requiredVars: ['fact_block', 'priority_line'] });
    try {
      assertTemplateWellFormed(spec);
      throw new Error('本该抛 PROMPT_VAR_UNDECLARED，却通过了');
    } catch (error) {
      const e = error as PromptTemplateError;
      expect(e.code).toBe('PROMPT_VAR_UNDECLARED');
      // 报第一个没落到占位符的声明，两条都在时报 fact_block 那条
      expect(e.pointer).toBe('fact_block');
    }
  });

  it('两套在册模板自检全过（装载期已跑过，这里再钉一次）', () => {
    for (const spec of Object.values(PROMPT_TEMPLATES)) {
      expect(() => assertTemplateWellFormed(spec)).not.toThrow();
    }
  });
});

describe('版本对齐：模板版本与 schema 版本', () => {
  it('模板版本不挂在族版本下 → PROMPT_VERSION_MISMATCH', () => {
    const spec = specWith({ version: 'judge-capture-v3' });
    try {
      assertPromptVersionCompatible(spec);
      throw new Error('本该抛 PROMPT_VERSION_MISMATCH，却通过了');
    } catch (error) {
      const e = error as PromptTemplateError;
      expect(e.code).toBe('PROMPT_VERSION_MISMATCH');
      expect(e.pointer).toBe('version');
      expect(e.message).toContain(PROMPT_VERSION);
    }
  });

  it('在册模板版本与族版本一致', () => {
    for (const spec of Object.values(PROMPT_TEMPLATES)) {
      expect(() => assertPromptVersionCompatible(spec)).not.toThrow();
      expect(spec.version).toBe(`${PROMPT_VERSION}.${spec.id.replace('_', '-')}`);
    }
  });

  it('schema 版本号对不上 → SchemaVersionError / SCHEMA_VERSION_MISMATCH，指明是哪条链路', () => {
    try {
      assertSchemaCompatible('judge_capture', 's0');
      throw new Error('本该抛 SchemaVersionError，却通过了');
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaVersionError);
      const e = error as SchemaVersionError;
      expect(e.code).toBe('SCHEMA_VERSION_MISMATCH');
      expect(e.pointer).toBe('judge_capture.expected');
      expect(e.message).toContain('s0');
      expect(e.message).toContain('s1');
    }
  });

  it('未知 schema 链路 → SCHEMA_VERSION_UNKNOWN_KIND', () => {
    try {
      assertSchemaCompatible('suggest_tone', 's1');
      throw new Error('本该抛 SchemaVersionError，却通过了');
    } catch (error) {
      const e = error as SchemaVersionError;
      expect(e.code).toBe('SCHEMA_VERSION_UNKNOWN_KIND');
      expect(e.pointer).toBe('kind');
    }
  });

  it('在册链路版本对齐可过，版本台账两条都在', () => {
    for (const kind of SCHEMA_KINDS) {
      expect(() => assertSchemaCompatible(kind, SCHEMA_VERSIONS[kind])).not.toThrow();
    }
    expect(describeSchemaVersions()).toContain('judge_capture');
    expect(describeSchemaVersions()).toContain('suggest_remediation');
  });
});

describe('装配层：版本戳与安全边界', () => {
  it('两条模板各自的 prompt_version 与 schema_version 都被带上', () => {
    const judge = judgeCaptureTemplate(GATE_RESULT);
    const remedy = suggestRemediationTemplate(GATE_RESULT);
    expect(judge.templateId).toBe('judge_capture');
    expect(judge.promptVersion).toBe('p1.judge-capture');
    expect(judge.schemaVersion).toBe('s1');
    expect(remedy.templateId).toBe('suggest_remediation');
    expect(remedy.promptVersion).toBe('p1.suggest-remediation');
    expect(remedy.schemaVersion).toBe('s1');
    expect(() => assertSchemaCompatible(judge.templateId, judge.schemaVersion)).not.toThrow();
  });

  it('渲染出的 prompt 只带检查号与采集参数，不含患者可识别字段', () => {
    const messages = judgeCaptureTemplate(GATE_RESULT).messages.map((m) => m.content).join('\n');
    for (const forbidden of ['姓名', '住院号', '患者标识', '身份证', '门诊号']) {
      expect(messages.includes(forbidden), `prompt 里出现了「${forbidden}」`).toBe(false);
    }
    expect(messages).toContain('检查号');
  });

  it('模板里没有任何「自动推进状态」的话，模型输出仍是草稿', () => {
    const all = Object.values(PROMPT_TEMPLATES)
      .map((s) => `${s.systemPrompt}\n${s.userTemplate}`)
      .join('\n');
    for (const forbidden of ['自动推进', '直接标记为已准入', '无需人工确认', '代替技师']) {
      expect(all.includes(forbidden), `模板里出现了「${forbidden}」`).toBe(false);
    }
  });
});
