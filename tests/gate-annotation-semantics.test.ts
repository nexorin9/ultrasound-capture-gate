/**
 * 自由文本注释双轨语义一致 / 冲突判定（Task 32）。
 *
 * 这一组测试钉住四件事，每一件都是「错了会让人漏片子」的那种：
 * 1. **一致例**：同一部位的不同说法（申请「胆囊」/ 注释「胆囊内可见」）判一致；
 * 2. **冲突例**：命中冲突词表（如「非本次部位」「已改侧」）**不依赖模型**直接判冲突，
 *    以及部位跨组（申请「胆囊」/ 注释「肾积水」）判冲突；
 * 3. **模糊例**：只写「常规」时结论是 `vague` 而**不是** `consistent`——
 *    即使模型说一致也不能升格；
 * 4. **两轨不一致例**：模型与关键词轨打架时按 `conflict` 升级并强制「待审核」，
 *    且任何分支都不产出「已准入」。
 */

import { describe, expect, it } from 'vitest';

import {
  ANNOTATION_CONSISTENCIES,
  ANNOTATION_CONFLICT_WORDS,
  ANNOTATION_VAGUE_WORDS,
  decideAnnotation,
  evaluateModelAnnotation,
  evaluateRuleAnnotation,
  judgeAnnotationSemantics,
  normalizeAnnotationText,
  resolveAnatomyGroup,
  type AnnotationConsistency,
  type AnnotationReasonCode,
  type AnnotationTrackResult,
} from '../src/gate/annotation-semantics.js';
import { classifyModelReason } from '../src/gate/postprocess.js';
import type { JudgeCaptureResult } from '../src/gate/schema.js';

const TRACK_CODES: Readonly<Record<'rule' | 'model', Readonly<Record<AnnotationConsistency, AnnotationReasonCode>>>> = {
  rule: {
    consistent: 'ANNOTATION_RULE_CONSISTENT',
    conflict: 'ANNOTATION_RULE_CONFLICT',
    vague: 'ANNOTATION_RULE_VAGUE',
    no_evidence: 'ANNOTATION_POSITION_NOTE_MISSING',
  },
  model: {
    consistent: 'ANNOTATION_MODEL_CONSISTENT',
    conflict: 'ANNOTATION_MODEL_CONFLICT',
    vague: 'ANNOTATION_MODEL_VAGUE',
    no_evidence: 'ANNOTATION_MODEL_CONSISTENT',
  },
};

function track(consistency: AnnotationConsistency, trackName: 'rule' | 'model'): AnnotationTrackResult {
  return {
    track: trackName,
    consistency,
    code: TRACK_CODES[trackName][consistency],
    matched: [],
    message: `${trackName} 轨：${consistency}`,
  };
}

function judge(reasons: JudgeCaptureResult['reasons'], verdict: JudgeCaptureResult['verdict'] = 'hold'): JudgeCaptureResult {
  return { verdict, confidence: 0.8, reasons, focus: '注释语义' };
}

describe('规则关键词轨 · 归一与部位词典', () => {
  it('全角、空白、大小写在归一后不影响部位识别', () => {
    expect(normalizeAnnotationText(' 胆　囊 ')).toBe('胆囊');
    expect(normalizeAnnotationText('ＣＢ')).toBe('cb');
    expect(normalizeAnnotationText(null)).toBe('');
    expect(resolveAnatomyGroup('胆 囊')?.key).toBe('liver_gallbladder');
    expect(resolveAnatomyGroup('甲状腺')?.key).toBe('thyroid');
  });

  it('认不出的部位返回 null 而不是随便归组', () => {
    expect(resolveAnatomyGroup('全身骨密度')).toBeNull();
    expect(resolveAnatomyGroup(null)).toBeNull();
  });
});

describe('规则关键词轨 · 一致例', () => {
  it('申请胆囊、注释写同组部位 → 一致', () => {
    const r = evaluateRuleAnnotation({ bodyPart: '胆囊', positionNote: '胆囊内可见' });
    expect(r.consistency).toBe('consistent');
    expect(r.code).toBe('ANNOTATION_RULE_CONSISTENT');
    expect(r.message).toContain('胆囊');
  });

  it('申请「肝胆胰脾上腹」、注释写「肝下缘」→ 同组仍判一致', () => {
    const r = evaluateRuleAnnotation({ bodyPart: '肝胆胰脾上腹', positionNote: '肝下缘可见' });
    expect(r.consistency).toBe('consistent');
  });
});

describe('规则关键词轨 · 冲突例（不依赖模型）', () => {
  it('命中冲突词表直接判冲突', () => {
    for (const word of ANNOTATION_CONFLICT_WORDS) {
      const r = evaluateRuleAnnotation({ bodyPart: '胆囊', positionNote: `本次图像${word}，已改侧` });
      expect(r.consistency).toBe('conflict');
      expect(r.code).toBe('ANNOTATION_RULE_CONFLICT');
    }
  });

  it('冲突词优先于同组部位词：注释里同时出现也不能放行', () => {
    const r = evaluateRuleAnnotation({ bodyPart: '胆囊', positionNote: '胆囊清晰，本次非申请部位' });
    expect(r.consistency).toBe('conflict');
  });

  it('部位跨组判冲突：申请胆囊、注释写肾', () => {
    const r = evaluateRuleAnnotation({ bodyPart: '胆囊', positionNote: '肾积水' });
    expect(r.consistency).toBe('conflict');
    expect(r.message).toContain('泌尿');
  });
});

describe('规则关键词轨 · 模糊例（不得当作一致）', () => {
  it('只写「常规」→ vague，不是 consistent', () => {
    const r = evaluateRuleAnnotation({ bodyPart: '胆囊', positionNote: '常规' });
    expect(r.consistency).toBe('vague');
    expect(r.code).toBe('ANNOTATION_RULE_VAGUE');
    expect(ANNOTATION_VAGUE_WORDS).toContain('常规');
  });

  it('「按常规」「无特殊要求」同样是 vague', () => {
    for (const phrase of ['按常规', '无特殊要求', '常规检查']) {
      expect(evaluateRuleAnnotation({ bodyPart: '甲状腺', positionNote: phrase }).consistency).toBe('vague');
    }
  });

  it('没写注释 → no_evidence，不冒充一致', () => {
    expect(evaluateRuleAnnotation({ bodyPart: '胆囊', positionNote: null }).consistency).toBe('no_evidence');
    expect(evaluateRuleAnnotation({ bodyPart: '胆囊', positionNote: '   ' }).consistency).toBe('no_evidence');
  });

  it('申请部位不在词典里 → vague（关键词轨不猜）', () => {
    const r = evaluateRuleAnnotation({ bodyPart: '全身骨密度', positionNote: '常规' });
    expect(r.consistency).toBe('vague');
    expect(r.code).toBe('ANNOTATION_RULE_BODYPART_UNMAPPED');
  });
});

describe('模型语义轨', () => {
  it('只认 ANNOTATION_/COMMENT_ 前缀的原因条目', () => {
    const model = evaluateModelAnnotation({
      judge: judge([
        { code: 'RULE_MISSING_TAG', message: '缺标尺' },
        { code: 'ANNOTATION_CONFLICT', message: '注释部位与申请部位不一致' },
      ]),
    });
    expect(model.consistency).toBe('conflict');
  });

  it('模型只字未提注释 → no_evidence，不当作一致', () => {
    const model = evaluateModelAnnotation({ judge: judge([{ code: 'RULE_MISSING_TAG', message: '缺标尺' }]) });
    expect(model.consistency).toBe('no_evidence');
  });

  it('模型没返回（not_configured / 超时）→ no_evidence', () => {
    const model = evaluateModelAnnotation({ judge: null, outcome: 'not_configured' });
    expect(model.consistency).toBe('no_evidence');
    expect(model.message).toContain('not_configured');
  });

  it('VAGUE 标记 → vague；超长 message 被截断到 200 字', () => {
    const model = evaluateModelAnnotation({
      judge: judge([{ code: 'ANNOTATION_VAGUE', message: '长'.repeat(500) }]),
    });
    expect(model.consistency).toBe('vague');
    expect(model.message.length).toBe(200);
  });
});

describe('双轨结论合并', () => {
  it('两轨一致 → consistent，不强制状态', () => {
    const d = decideAnnotation({ rule: track('consistent', 'rule'), model: track('consistent', 'model') });
    expect(d.consistency).toBe('consistent');
    expect(d.disagreement).toBe(false);
    expect(d.requiresHumanReview).toBe(false);
    expect(d.forcedNextState).toBeNull();
    expect(d.findings).toHaveLength(0);
  });

  it('模型说一致、规则轨说 vague → 两轨打架，按冲突升级（模糊绝不被当作一致）', () => {
    const d = decideAnnotation({ rule: track('vague', 'rule'), model: track('consistent', 'model') });
    // 模型声称注释与申请对得上，关键词轨却连部位都没读出来 —— 这正是要人工看一眼的情形。
    expect(d.disagreement).toBe(true);
    expect(d.consistency).toBe('conflict');
    expect(d.consistency).not.toBe('consistent');
    expect(d.requiresHumanReview).toBe(true);
    expect(d.forcedNextState).toBe('待审核');
    expect(d.findings.map((f) => f.code)).toContain('ANNOTATION_TRACK_DISAGREE');
  });

  it('模型没说话（no_evidence）+ 规则轨含糊 → 停在 vague，不冒充一致', () => {
    const d = decideAnnotation({ rule: track('vague', 'rule'), model: track('no_evidence', 'model') });
    expect(d.disagreement).toBe(false);
    expect(d.consistency).toBe('vague');
    expect(d.consistency).not.toBe('consistent');
    expect(d.forcedNextState).toBe('待审核');
    expect(d.findings.some((f) => f.code === 'ANNOTATION_RULE_VAGUE')).toBe(true);
  });

  it('模型说一致、规则轨硬冲突 → 升级为 conflict 并要求人工复核', () => {
    const d = decideAnnotation({ rule: track('conflict', 'rule'), model: track('consistent', 'model') });
    expect(d.disagreement).toBe(true);
    expect(d.consistency).toBe('conflict');
    expect(d.forcedNextState).toBe('待审核');
    expect(d.findings.map((f) => f.code)).toContain('ANNOTATION_TRACK_DISAGREE');
    expect(d.findings.find((f) => f.code === 'ANNOTATION_TRACK_DISAGREE')?.source).toBe('degraded');
  });

  it('规则轨说一致、模型说冲突 → 同样升级为 conflict', () => {
    const d = decideAnnotation({ rule: track('consistent', 'rule'), model: track('conflict', 'model') });
    expect(d.consistency).toBe('conflict');
    expect(d.disagreement).toBe(true);
  });

  it('模型不可达时退回关键词轨结论：一致放行、冲突仍拦', () => {
    const miss = evaluateModelAnnotation({ judge: null, outcome: 'timeout' });
    expect(decideAnnotation({ rule: track('consistent', 'rule'), model: miss }).consistency).toBe('consistent');
    expect(decideAnnotation({ rule: track('conflict', 'rule'), model: miss }).consistency).toBe('conflict');
    expect(decideAnnotation({ rule: track('conflict', 'rule'), model: miss }).forcedNextState).toBe('待审核');
  });

  it('两轨都无材料 → no_evidence，也要人看一眼', () => {
    const d = decideAnnotation({ rule: track('no_evidence', 'rule'), model: track('no_evidence', 'model') });
    expect(d.consistency).toBe('no_evidence');
    expect(d.forcedNextState).toBe('待审核');
  });

  it('任何分支都不产出「已准入」', () => {
    for (const rule of ANNOTATION_CONSISTENCIES) {
      for (const model of ANNOTATION_CONSISTENCIES) {
        const d = decideAnnotation({ rule: track(rule, 'rule'), model: track(model, 'model') });
        expect(d.forcedNextState === null || d.forcedNextState === '待审核').toBe(true);
      }
    }
  });
});

describe('端到端 judgeAnnotationSemantics', () => {
  it('冲突词表命中：模型完全不可用也照报冲突', () => {
    const d = judgeAnnotationSemantics({
      bodyPart: '胆囊',
      positionNote: '本次非申请部位，已改侧',
      judge: null,
      outcome: 'unreachable',
    });
    expect(d.consistency).toBe('conflict');
    expect(d.forcedNextState).toBe('待审核');
    expect(d.findings.some((f) => f.code === 'ANNOTATION_RULE_CONFLICT')).toBe(true);
  });

  it('「常规」+ 模型说一致 → 两轨打架升级为冲突，绝不放行', () => {
    const d = judgeAnnotationSemantics({
      bodyPart: '胆囊',
      positionNote: '常规',
      judge: judge([{ code: 'ANNOTATION_CONSISTENT', message: '未见矛盾' }]),
    });
    expect(d.consistency).toBe('conflict');
    expect(d.requiresHumanReview).toBe(true);
    expect(d.forcedNextState).toBe('待审核');
  });

  it('「常规」+ 模型不可用 → vague，强制人工复核', () => {
    const d = judgeAnnotationSemantics({
      bodyPart: '胆囊',
      positionNote: '常规',
      judge: null,
      outcome: 'timeout',
    });
    expect(d.consistency).toBe('vague');
    expect(d.consistency).not.toBe('consistent');
    expect(d.forcedNextState).toBe('待审核');
  });

  it('同部位且模型也判一致 → 一致，不强制状态', () => {
    const d = judgeAnnotationSemantics({
      bodyPart: '甲状腺',
      positionNote: '甲状腺峡部横切',
      judge: judge([{ code: 'ANNOTATION_CONSISTENT', message: '与申请部位一致' }]),
    });
    expect(d.consistency).toBe('consistent');
    expect(d.forcedNextState).toBeNull();
  });

  it('两轨打架 → 冲突升级，理由里写清两轨各说了什么', () => {
    const d = judgeAnnotationSemantics({
      bodyPart: '胆囊',
      positionNote: '肝下缘可见',
      judge: judge([{ code: 'ANNOTATION_CONFLICT', message: '注释写的是肝区，与胆囊申请不符' }]),
    });
    expect(d.consistency).toBe('conflict');
    expect(d.disagreement).toBe(true);
    const disagree = d.findings.find((f) => f.code === 'ANNOTATION_TRACK_DISAGREE');
    expect(disagree?.message).toContain('关键词轨判');
    expect(disagree?.message).toContain('模型轨判');
  });

  it('本模块产出的原因码都进「注释一致性」泳道', () => {
    const codes = [
      'ANNOTATION_RULE_CONFLICT',
      'ANNOTATION_RULE_VAGUE',
      'ANNOTATION_MODEL_CONFLICT',
      'ANNOTATION_MODEL_VAGUE',
      'ANNOTATION_TRACK_DISAGREE',
    ];
    for (const code of codes) {
      expect(classifyModelReason(code)).toBe('annotation');
    }
  });

  it('全部产出条目都带 annotation 泳道标签且消息非空', () => {
    const d = judgeAnnotationSemantics({
      bodyPart: '胆囊',
      positionNote: '常规',
      judge: judge([{ code: 'ANNOTATION_VAGUE', message: '没写部位' }]),
    });
    expect(d.findings.length).toBeGreaterThan(0);
    for (const f of d.findings) {
      expect(f.lane).toBe('annotation');
      expect(f.message.trim()).not.toBe('');
      expect(f.code.startsWith('ANNOTATION_')).toBe(true);
    }
  });
});