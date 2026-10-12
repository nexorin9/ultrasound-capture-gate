/**
 * 判定后处理（Task 28）的验收用例。
 *
 * 四组行为，逐组对着 Task 28 的 steps：
 * 1. **重复条目合并**——模型复述规则已报的缺项，看板上只留一行，且取更严的那条；
 * 2. **无依据条目剔除**——与规则层矛盾 / 无对象可比的条目剔除，且**在 cleanup 账里留痕**；
 * 3. **长度截断与条数上限**——超限的可核对地变短或被压掉，不静默消失；
 * 4. **严重度排序正确**——blocking 在前、同级保持入列顺序，且结果确定（同一输入两次跑出同一份结论）。
 *
 * 另附两条不可动的红线用例：`nextState` 永不为「已准入」，`needHumanReview` 恒为 true。
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POST_PROCESS_LIMITS,
  GATE_DROP_REASON_LABELS,
  TRUNCATION_MARKER,
  classifyModelReason,
  dedupeFindings,
  dropUnsupportedFindings,
  postProcess,
  sortFindingsBySeverity,
  truncateText,
  type GateEngineContext,
  type GateFinding,
  type PostProcessInput,
} from '../src/gate/postprocess.js';
import { evaluateRuleGate, type RuleGateInput, type RuleGateResult } from '../src/gate/rules.js';
import type { AcquisitionParam, AcquisitionTag } from '../src/inbound/parsers/types.js';
import type { JudgeCaptureResult } from '../src/gate/schema.js';

/* ── 夹具 ─────────────────────────────────────────────────────────────── */

/** 按 OBX 语义拼一条采集参数（identifier/numeric/setId/occurrence 都要齐）。 */
function p(
  tag: AcquisitionTag,
  value: string | null,
  unit: string | null,
): AcquisitionParam {
  const numeric = value !== null && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
  return { tag, identifier: tag, value, numeric, unit, setId: 1, occurrence: 1 };
}

function params(withText: boolean): Partial<Record<AcquisitionTag, AcquisitionParam>> {
  return {
    FREQ: p('FREQ', '7.5', 'MHz'),
    DEPTH: p('DEPTH', '4', 'cm'),
    GAIN: p('GAIN', '55', 'dB'),
    FRAME_RATE: p('FRAME_RATE', '25', 'fps'),
    SCALE: p('SCALE', withText ? 'A 段 5cm 间隔' : '', null),
    POSITION: p('POSITION', withText ? '右叶低回声' : '   ', null),
  };
}

const RULE_INPUT: RuleGateInput = {
  recordKey: 'EX-2026-0001',
  bodyPart: '甲状腺',
  examType: '常规',
  urgency: 'ROUTINE',
  orderTime: '2026-03-04T09:00:00',
  capturedAt: '2026-03-04T10:00:00',
  params: params(true),
};

const CONTEXT: GateEngineContext = {
  recordKey: RULE_INPUT.recordKey,
  bodyPart: RULE_INPUT.bodyPart ?? null,
  examType: RULE_INPUT.examType ?? null,
  urgency: RULE_INPUT.urgency ?? null,
  orderTime: RULE_INPUT.orderTime ?? null,
  params: RULE_INPUT.params,
};

function fullInput(): { ruleResult: RuleGateResult; context: GateEngineContext } {
  return { ruleResult: evaluateRuleGate(RULE_INPUT), context: CONTEXT };
}

/** 缺体位注释与标尺（两条必填文本项）的样例：规则层必然报 2 项缺。 */
const MISSING_TEXT_INPUT: RuleGateInput = {
  ...RULE_INPUT,
  params: params(false),
};

/**
 * 「根本没上报这条 OBX」的样例：规则层报 `RULE_MISSING_TAG`。
 *
 * 与 `MISSING_TEXT_INPUT` 分开是必要的：那条是「上报了但值是空」，走的是
 * `RULE_TAG_EMPTY_VALUE`；要试 `RULE_MISSING_TAG` 必须用这条。两者 reason code 不同，
 * 混用会写出一个看起来在测、实际根本没走到目标分支的用例。
 */
const MISSING_TAGS_INPUT: RuleGateInput = {
  ...RULE_INPUT,
  params: (({ GAIN: _omitted, ...rest }) => rest)(params(true)),
  missingTags: ['GAIN'],
};

function judge(verdict: JudgeCaptureResult['verdict'], reasons: readonly { code: string; message: string }[]): JudgeCaptureResult {
  return { verdict, confidence: 0.8, reasons: [...reasons], focus: '甲状腺浅表' };
}

function post(overrides: Partial<PostProcessInput> = {}, options?: Parameters<typeof postProcess>[1]) {
  const base = fullInput();
  return postProcess({
    ruleResult: base.ruleResult,
    context: base.context,
    judge: judge('fail', [{ code: 'COMBO_DEPTH_SCALE_MISMATCH', message: '深度与标尺口径不一致' }]),
    modelOutcome: 'ok',
    remediation: null,
    remediationOutcome: 'skipped',
    ...overrides,
  }, options);
}

function finding(code: string, severity: GateFinding['severity'], lane: GateFinding['lane'] = 'combination'): GateFinding {
  return { lane, source: 'model', code, label: '组合判读', message: `${code} 的说明`, severity };
}

/* ── 1. 重复条目合并 ───────────────────────────────────────────────────── */

describe('postProcess · 重复条目合并', () => {
  it('模型复述规则已报的缺项时不再另起一行，且缺项按 tag 逐条留痕', () => {
    const base = { ruleResult: evaluateRuleGate(MISSING_TAGS_INPUT), context: { ...CONTEXT, params: MISSING_TAGS_INPUT.params } };
    const result = postProcess({
      ruleResult: base.ruleResult,
      context: base.context,
      judge: judge('fail', [
        { code: 'RULE_MISSING_TAG', message: '模型复述：本次缺少必填采集项' },
        { code: 'COMBO_DEPTH_FRAME_MISMATCH', message: '深度与帧率组合不匹配' },
      ]),
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    // 规则层报的那条留下，且带 tag——技师看的是「缺哪一项」，不是「缺一项」
    expect(result.missing.map((f) => [f.code, f.source, f.tag])).toEqual([['RULE_MISSING_TAG', 'rule', 'GAIN']]);
    // 模型复述的那条不另起一行，但必须留痕：理由是「重复」而不是「矛盾」
    expect(result.cleanup.dropped).toEqual([
      { lane: 'missing', code: 'RULE_MISSING_TAG', reason: 'already_reported_by_rule' },
    ]);
    // 同一 lane 的另一条组合判读不受影响
    expect(result.combinationFindings.map((f) => f.code)).toEqual(['COMBO_DEPTH_FRAME_MISMATCH']);
  });

  it('规则层同时报多个必填项时，逐项成行而不是被并成一条', () => {
    const input: RuleGateInput = { ...RULE_INPUT, params: params(true), missingTags: ['GAIN', 'FREQ', 'DEPTH'] };
    const result = postProcess({
      ruleResult: evaluateRuleGate(input),
      context: { ...CONTEXT, params: input.params },
      judge: judge('fail', []),
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });
    // 三项必填缺失都叫 RULE_MISSING_TAG；若归并键不带 tag，这里会被并成 1 行。
    // 出列顺序 = `REQUIRED_ACQUISITION_TAGS` 的声明顺序（rules.ts），不是 missingTags 的书写顺序。
    expect(result.missing.map((f) => f.tag)).toEqual(['FREQ', 'DEPTH', 'GAIN']);
    expect(result.missing.every((f) => f.code === 'RULE_MISSING_TAG')).toBe(true);
    expect(result.nextState).toBe('待补');
  });

  it('dedupeFindings 对同泳道同码保留更严重的一条，并按首次出现的位置出列', () => {
    const out = dedupeFindings([
      finding('A', 'advisory'),
      finding('B', 'advisory'),
      finding('A', 'blocking'),
    ]);
    expect(out.map((f) => f.code)).toEqual(['A', 'B']);
    expect(out[0]!.severity).toBe('blocking');
  });

  it('dedupeFindings 归一化大小写与空格，rule_missing_tag 与 RULE_MISSING_TAG 视为同一条', () => {
    const out = dedupeFindings([finding('RULE_MISSING_TAG', 'advisory'), finding(' rule_missing_tag ', 'blocking')]);
    expect(out).toHaveLength(1);
    expect(out[0]!.severity).toBe('blocking');
  });
});

/* ── 2. 无依据条目剔除 ─────────────────────────────────────────────────── */

describe('postProcess · 矛盾与无依据条目剔除', () => {
  it('引用规则层从未报出的 RULE_* 码 → 剔除，并在 cleanup 账里记 contradict_rule_layer', () => {
    const base = fullInput();
    const result = postProcess({
      ruleResult: base.ruleResult,
      context: base.context,
      judge: judge('fail', [
        { code: 'RULE_PARAM_OUT_OF_RANGE', message: '模型称频率越界' },
        { code: 'COMBO_GAIN_FRAME_MISMATCH', message: '增益与帧率组合不匹配' },
      ]),
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    const codes = result.combinationFindings.map((f) => f.code);
    expect(codes).not.toContain('RULE_PARAM_OUT_OF_RANGE');
    expect(codes).toContain('COMBO_GAIN_FRAME_MISMATCH');
    expect(result.cleanup.dropped).toEqual([
      { lane: 'missing', code: 'RULE_PARAM_OUT_OF_RANGE', reason: 'contradicts_rule_layer' },
    ]);
    expect(GATE_DROP_REASON_LABELS.contradicts_rule_layer).toContain('规则层');
  });

  it('规则层确实报过的 RULE_* 码：模型复述按「重复」剔除，规则那条逐 tag 留下', () => {
    const base = { ruleResult: evaluateRuleGate(MISSING_TAGS_INPUT), context: { ...CONTEXT, params: MISSING_TAGS_INPUT.params } };
    const result = postProcess({
      ruleResult: base.ruleResult,
      context: base.context,
      judge: judge('hold', [{ code: 'RULE_MISSING_TAG', message: '与规则层一致：缺必填采集项' }]),
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });
    expect(result.missing.map((f) => [f.source, f.tag])).toEqual([['rule', 'GAIN']]);
    expect(result.cleanup.dropped).toEqual([
      { lane: 'missing', code: 'RULE_MISSING_TAG', reason: 'already_reported_by_rule' },
    ]);
    // 有缺项 → 落「待补」；模型 verdict=hold 不会把整条结论压成 clear
    expect(result.nextState).toBe('待补');
    expect(result.severity).toBe('blocking');
  });

  it('dropUnsupportedFindings 直调：规则来源的条目不进规则目录判据（事实源头不得被自己剔掉）', () => {
    const base = fullInput();
    const out = dropUnsupportedFindings({
      findings: [{ lane: 'missing', source: 'rule', code: 'RULE_MISSING_TAG', label: '缺项', tag: 'GAIN', message: '增益没有上报', severity: 'blocking' }],
      ruleResult: base.ruleResult,
      context: base.context,
    });
    expect(out.kept).toHaveLength(1);
    expect(out.dropped).toHaveLength(0);
  });

  it('本次采集没有体位/标尺文本时，注释语义冲突条目无依据 → 剔除', () => {
    const result = postProcess({
      ruleResult: evaluateRuleGate(MISSING_TEXT_INPUT),
      context: { ...CONTEXT, params: MISSING_TEXT_INPUT.params },
      judge: judge('fail', [{ code: 'ANNOTATION_BODY_PART_CONFLICT', message: '注释与部位语义冲突' }]),
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });
    expect(result.annotationFindings).toHaveLength(0);
    expect(result.cleanup.dropped).toEqual([
      { lane: 'annotation', code: 'ANNOTATION_BODY_PART_CONFLICT', reason: 'no_free_text_to_compare' },
    ]);
  });

  it('有体位/标尺文本时，注释语义条目照常出列（不得误删）', () => {
    const result = post({ judge: judge('fail', [{ code: 'ANNOTATION_BODY_PART_CONFLICT', message: '注释与部位语义冲突' }]) });
    expect(result.annotationFindings.map((f) => f.code)).toEqual(['ANNOTATION_BODY_PART_CONFLICT']);
    expect(result.cleanup.dropped).toHaveLength(0);
  });

  it('空 code 与空 message 一律剔除并记明理由', () => {
    const base = fullInput();
    const result = postProcess({
      ruleResult: base.ruleResult,
      context: base.context,
      judge: judge('fail', [
        { code: '   ', message: '没有原因码的一条' },
        { code: 'COMBO_NO_TEXT', message: '   ' },
        { code: 'COMBO_OK', message: '站得住的一条' },
      ]),
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });
    expect(result.combinationFindings.map((f) => f.code)).toEqual(['COMBO_OK']);
    expect(result.cleanup.dropped.map((d) => d.reason).sort()).toEqual(['empty_code', 'empty_message']);
  });

  it('dropUnsupportedFindings 不改动入参数组（纯函数）', () => {
    const base = fullInput();
    const source = [finding('RULE_PARAM_OUT_OF_RANGE', 'advisory')];
    dropUnsupportedFindings({ findings: source, ruleResult: base.ruleResult, context: base.context });
    expect(source).toHaveLength(1);
  });
});

/* ── 3. 长度截断与条数上限 ─────────────────────────────────────────────── */

describe('postProcess · 条数上限与长度截断', () => {
  it('超长 message 被截断并带省略号，长度恰好落在上限内', () => {
    const long = '深'.repeat(400);
    const result = post({ judge: judge('fail', [{ code: 'COMBO_LONG', message: long }]) });
    const [only] = result.combinationFindings;
    expect(only!.message.length).toBe(DEFAULT_POST_PROCESS_LIMITS.maxMessageLength);
    expect(only!.message.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(result.cleanup.shortenedCount).toBe(1);
  });

  it('未超长的 message 原样保留，不带省略号', () => {
    const result = post({ judge: judge('fail', [{ code: 'COMBO_SHORT', message: '深度与标尺口径不一致' }]) });
    expect(result.combinationFindings[0]!.message).toBe('深度与标尺口径不一致');
    expect(result.cleanup.shortenedCount).toBe(0);
  });

  it('truncateText 在 limit=1 时只留省略号，不返回空串', () => {
    expect(truncateText('abcdef', 1)).toEqual({ value: TRUNCATION_MARKER, truncated: true });
    expect(truncateText('abc', 0)).toEqual({ value: '', truncated: true });
  });

  it('同泳道超过条数上限时按严重度排序后截断，并把丢弃条数记进 cleanup.truncated', () => {
    // 同一次 judge 的所有条目共享一个 verdict，也就共享一个严重度——条数上限与
    // 「先排blocking」两条只能分开验（排序见下方 sortFindingsBySeverity 与去重晋升用例）。
    const reasons = Array.from({ length: 8 }, (_, i) => ({ code: `COMBO_${i}`, message: `说明 ${i}` }));
    const result = post({ judge: judge('fail', reasons) });
    const limit = DEFAULT_POST_PROCESS_LIMITS.maxFindingsPerLane;
    expect(result.combinationFindings).toHaveLength(limit);
    // 同级保持入列顺序，留下的必须是叙述的前 6 条
    expect(result.combinationFindings.map((f) => f.code)).toEqual(
      ['COMBO_0', 'COMBO_1', 'COMBO_2', 'COMBO_3', 'COMBO_4', 'COMBO_5'],
    );
    expect(result.cleanup.truncated).toEqual([{ lane: 'combination', droppedCount: 2 }]);
  });

  it('条数上限在混合严重度下先保 blocking 再保 advisory', () => {
    // 绕过 verdict（所有条目同严重度），直接对「排序后再截断」这条不变式做单测：
    // advisory 先到 4 条、blocking 后到 4 条，上限 6 时必须留下 4 blocking + 2 advisory。
    const all = [
      ...Array.from({ length: 4 }, (_, i) => finding(`ADV_${i}`, 'advisory')),
      ...Array.from({ length: 4 }, (_, i) => finding(`BLK_${i}`, 'blocking')),
    ];
    const capped = sortFindingsBySeverity(dedupeFindings(all)).slice(0, DEFAULT_POST_PROCESS_LIMITS.maxFindingsPerLane);
    expect(capped.map((f) => f.code)).toEqual(['BLK_0', 'BLK_1', 'BLK_2', 'BLK_3', 'ADV_0', 'ADV_1']);
  });

  it('自定义上限生效（测试与基准回归可收紧或放宽）', () => {
    const reasons = Array.from({ length: 5 }, (_, i) => ({ code: `COMBO_${i}`, message: `说明 ${i}：深度与标尺口径不一致，需重采` }));
    const result = post({ judge: judge('fail', reasons) }, { limits: { maxFindingsPerLane: 2, maxMessageLength: 8 } });
    expect(result.combinationFindings).toHaveLength(2);
    expect(result.combinationFindings[0]!.message).toHaveLength(8);
    expect(result.combinationFindings[0]!.message.endsWith(TRUNCATION_MARKER)).toBe(true);
    // 5 条全都在入列前被截到 8 字；`shortenedCount` 记的是截断笔数，不是留下几条
    expect(result.cleanup.shortenedCount).toBe(5);
    expect(result.cleanup.truncated).toEqual([{ lane: 'combination', droppedCount: 3 }]);
  });

  it('整改建议的步骤数、注意事项数与文字长度都受上限约束', () => {
    const result = post({
      judge: judge('fail', [{ code: 'COMBO_X', message: '需要重采' }]),
      remediation: {
        summary: '整'.repeat(500),
        steps: Array.from({ length: 9 }, (_, i) => ({ order: i + 1, action: `动作${i}`.padEnd(300, 'x'), expect: '确认' })),
        cautions: Array.from({ length: 7 }, (_, i) => `注意${i}`),
      },
      remediationOutcome: 'ok',
    });
    expect(result.remediation!.steps).toHaveLength(DEFAULT_POST_PROCESS_LIMITS.maxRemediationSteps);
    expect(result.remediation!.cautions).toHaveLength(DEFAULT_POST_PROCESS_LIMITS.maxCautions);
    expect(result.remediation!.summary).toHaveLength(DEFAULT_POST_PROCESS_LIMITS.maxRemediationTextLength);
    expect(result.remediation!.steps[0]!.action.length).toBe(DEFAULT_POST_PROCESS_LIMITS.maxRemediationTextLength);
  });

  it('无整改需求时 remediation 为 null（不硬造一条空建议）', () => {
    expect(post().remediation).toBeNull();
  });
});

/* ── 4. 严重度排序 ─────────────────────────────────────────────────────── */

describe('postProcess · 严重度排序', () => {
  it('blocking 在 advisory 之前，同级保持入列顺序', () => {
    const sorted = sortFindingsBySeverity([
      finding('A', 'advisory'),
      finding('B', 'blocking'),
      finding('C', 'advisory'),
      finding('D', 'blocking'),
    ]);
    expect(sorted.map((f) => f.code)).toEqual(['B', 'D', 'A', 'C']);
  });

  it('模型 verdict=hold → 结论 advisory 且落「待审核」', () => {
    const result = post({ judge: judge('hold', [{ code: 'COMBO_UNVERIFIABLE', message: '无法核实' }]) });
    expect(result.severity).toBe('advisory');
    expect(result.combinationFindings[0]!.severity).toBe('advisory');
    expect(result.nextState).toBe('待审核');
  });

  it('模型 verdict=fail → blocking 且落「待补」', () => {
    const result = post();
    expect(result.severity).toBe('blocking');
    expect(result.nextState).toBe('待补');
    expect(result.summary).toContain('补齐后重提');
  });

  it('缺项齐备且无任何提示 → severity=clear，仍落「待审核」等组长确认', () => {
    const result = post({ judge: judge('pass', []) });
    expect(result.ruleResult.missing).toHaveLength(0);
    expect(result.severity).toBe('clear');
    expect(result.nextState).toBe('待审核');
    expect(result.summary).toBe('缺项齐备且无判读提示，转组长审核');
  });

  it('降级（timeout）→ 模型 verdict 一律压平为 advisory，绝不因模型失灵而阻断或放行', () => {
    const result = post({
      judge: judge('fail', [{ code: 'COMBO_DEPTH_FRAME_MISMATCH', message: '深度与帧率组合不匹配' }]),
      modelOutcome: 'timeout',
    });
    expect(result.degraded).toBe(true);
    expect(result.severity).not.toBe('blocking');
    expect(result.nextState).toBe('待审核');
    expect(result.combinationFindings.some((f) => f.code === 'GATE_MODEL_DEGRADED' && f.source === 'degraded')).toBe(true);
  });

  it('同一输入两次后处理逐字一致（确定性与基准回归的前提）', () => {
    const a = post({ judge: judge('fail', [
      { code: 'COMBO_A', message: 'A 说明' },
      { code: 'ANNOTATION_C', message: 'C 说明' },
      { code: 'COMBO_B', message: 'B 说明' },
    ]) });
    const b = post({ judge: judge('fail', [
      { code: 'COMBO_A', message: 'A 说明' },
      { code: 'ANNOTATION_C', message: 'C 说明' },
      { code: 'COMBO_B', message: 'B 说明' },
    ]) });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('classifyModelReason 按 code 前缀归泳道，不看 message 措辞', () => {
    expect(classifyModelReason('ANNOTATION_SCALE_UNCLEAR')).toBe('annotation');
    expect(classifyModelReason('comment_free_text')).toBe('annotation');
    expect(classifyModelReason('RULE_MISSING_TAG')).toBe('missing');
    expect(classifyModelReason('rule_time_before_order')).toBe('missing');
    expect(classifyModelReason('COMBO_DEPTH_SCALE_MISMATCH')).toBe('combination');
  });
});

/* ── 红线：永不自动放行 ────────────────────────────────────────────────── */

describe('postProcess · 不可动的红线', () => {
  it('任何输入组合下 nextState 都只能是待补/待审核，needHumanReview 恒为 true', () => {
    const cases = [
      post(),
      post({ judge: judge('pass', []), modelOutcome: 'not_configured' }),
      post({ judge: null, modelOutcome: 'skipped' }),
      post({ judge: judge('fail', [{ code: 'RULE_PARAM_OUT_OF_RANGE', message: '与规则层矛盾' }]) }),
    ];
    for (const decision of cases) {
      expect(['待补', '待审核']).toContain(decision.nextState);
      expect(decision.needHumanReview).toBe(true);
    }
  });
});
