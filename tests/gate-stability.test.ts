/**
 * 判读稳定性测试（Task 31）。
 *
 * ══════════════════════════════════════════════════════════════════════
 *  【标注】模型协议已实现 / 真实推理端点未实连
 *   本文件用**注入的网关替身**验证判定链路的稳定性口径（取几次、怎么比、
 *   比不过怎么办），不联网。真实端点的重复调用是否稳定属于部署方联调事项。
 * ══════════════════════════════════════════════════════════════════════
 *
 * 三条口径各自都有对应断言，且都是「不许放行」方向：
 * 1. 只在放行参考路径上校验：规则层已有缺项时不多花一次模型调用；
 * 2. 一致 → stable，不产生任何稳定性提示；
 * 3. 不一致 → unstable，强制转人工复核（nextState 恒为「待审核」，永不「已准入」）；
 * 4. 校验不出来 ≠ 校验通过：重试耗尽落 degraded，同样强制复核。
 */

import { describe, expect, it } from 'vitest';

import { decideCapture } from '../src/gate/engine.js';
import type { ModelGateway } from '../src/gate/model-gateway.js';
import type { RuleGateInput } from '../src/gate/rules.js';
import {
  compareJudgments,
  isReleaseReferencePath,
  JUDGE_STABILITY_LABELS,
  judgeFingerprint,
  JudgeStabilityConfigError,
  loadJudgeStabilityConfig,
  normalizeJudgeStabilityConfig,
  reasonCodeSet,
  verifyJudgeStability,
  type JudgeStabilityDiff,
} from '../src/gate/consistency.js';
import type { JudgeCaptureResult } from '../src/gate/schema.js';

/* ── 夹具 ─────────────────────────────────────────────────────────────── */

function num(tag: string, value: string, numeric: number, unit: string) {
  return { tag, identifier: tag, value, numeric, unit, setId: 1, occurrence: 1 } as never;
}

function text(tag: string, value: string) {
  return { tag, identifier: tag, value, numeric: null, unit: null, setId: 1, occurrence: 1 } as never;
}

/** 各项单看都合规的腹部常规采集：规则层无缺项 → 走放行参考路径。 */
function completeInput(overrides: Partial<RuleGateInput> = {}): RuleGateInput {
  return {
    recordKey: 'EX-2026-0001',
    bodyPart: '肝脏+胆囊',
    examType: '常规',
    urgency: 'ROUTINE',
    orderTime: '2026-03-04T09:00:00',
    capturedAt: '2026-03-04T10:00:00',
    params: {
      FREQ: num('FREQ', '3.5', 3.5, 'MHz'),
      DEPTH: num('DEPTH', '12', 12, 'cm'),
      GAIN: num('GAIN', '55', 55, 'dB'),
      FRAME_RATE: num('FRAME_RATE', '25', 25, 'fps'),
      SCALE: text('SCALE', 'A 段 5cm 间隔'),
      POSITION: text('POSITION', '右肝斜位'),
    },
    ...overrides,
  };
}

/** 缺一项增益：规则层直接判缺 → 不该做一致性校验。 */
function missingInput(): RuleGateInput {
  return completeInput({ params: { ...completeInput().params, GAIN: undefined } });
}

function judgeOf(over: Partial<JudgeCaptureResult> = {}): JudgeCaptureResult {
  return {
    verdict: 'pass',
    confidence: 0.82,
    reasons: [],
    focus: '各必填项齐全',
    ...over,
  };
}

type JudgeCall = { ok: true; value: JudgeCaptureResult } | { ok: false; outcome: string };

/** 恒定的整改建议替身：够用即可，本组用例断言的是**该不该调**它。 */
const REMEDIATION_STUB = {
  ok: true,
  value: { summary: '按现场提示重采该部位', steps: [], cautions: [] },
  meta: {},
} as const;

/**
 * 按顺序吐出判读结果的网关替身；用完最后一项就重复最后一项。
 *
 * `suggestRemediation` 一并给出：有缺项或模型提示时引擎会调它，替身缺这个方法
 * 会让用例挂在无关的 `TypeError` 上，看不出真正要验的东西。
 */
function gatewayOf(calls: readonly JudgeCall[]): {
  gateway: ModelGateway;
  calls: () => number;
} {
  let index = 0;
  const seen = { n: 0 };
  const gateway = {
    async judgeCapture() {
      const item = calls[Math.min(index, calls.length - 1)];
      index += 1;
      seen.n += 1;
      if (item === undefined) throw new Error('替身没有可吐出的判读');
      if (item.ok) return { ok: true, value: item.value, meta: {} };
      return { ok: false, outcome: item.outcome, detail: '替身', meta: {} };
    },
    async suggestRemediation() {
      return REMEDIATION_STUB;
    },
  } as unknown as ModelGateway;
  return { gateway, calls: () => seen.n };
}

/** 恒定失败的网关替身：模拟端点不可达 / 超时。 */
function failingGateway(outcome: string): { gateway: ModelGateway; calls: () => number } {
  const seen = { n: 0 };
  const gateway = {
    async judgeCapture() {
      seen.n += 1;
      return { ok: false, outcome, detail: '替身', meta: {} };
    },
    async suggestRemediation() {
      return REMEDIATION_STUB;
    },
  } as unknown as ModelGateway;
  return { gateway, calls: () => seen.n };
}

const codesOf = (findings: readonly { code: string }[]): string[] => findings.map((f) => f.code);
const hasStabilityFinding = (codes: readonly string[]): boolean =>
  codes.includes('GATE_STABILITY_UNSTABLE') || codes.includes('GATE_STABILITY_UNVERIFIED');

/* ── 阈值配置 ─────────────────────────────────────────────────────────── */

describe('判读一致性阈值配置', () => {
  it('缺省是 2 次校验 / 2 次补采 / 档位也参与比较', () => {
    expect(normalizeJudgeStabilityConfig()).toEqual({
      enabled: true,
      rounds: 2,
      maxAttempts: 2,
      strictSeverity: true,
    });
  });

  it('校验次数小于 2 直接报配置错，不静默取缺省', () => {
    expect(() => normalizeJudgeStabilityConfig({ rounds: 1 })).toThrow(JudgeStabilityConfigError);
    try {
      normalizeJudgeStabilityConfig({ rounds: 1 });
    } catch (err) {
      expect((err as JudgeStabilityConfigError).code).toBe('STABILITY_INVALID_ROUNDS');
      expect((err as JudgeStabilityConfigError).variable).toBe('JUDGE_STABILITY_ROUNDS');
    }
  });

  it('补采预算必须是正整数', () => {
    try {
      normalizeJudgeStabilityConfig({ maxAttempts: 0 });
      throw new Error('应当抛出');
    } catch (err) {
      expect((err as JudgeStabilityConfigError).code).toBe('STABILITY_INVALID_MAX_ATTEMPTS');
    }
  });

  it('环境变量装载：未配置走缺省，写错的值按配置错抛出', () => {
    expect(loadJudgeStabilityConfig({}).rounds).toBe(2);
    const loaded = loadJudgeStabilityConfig({
      JUDGE_STABILITY_ROUNDS: '3',
      JUDGE_STABILITY_MAX_ATTEMPTS: '4',
      JUDGE_STABILITY_STRICT_SEVERITY: 'false',
      JUDGE_STABILITY_ENABLED: '0',
    });
    expect(loaded).toEqual({ enabled: false, rounds: 3, maxAttempts: 4, strictSeverity: false });
    expect(() => loadJudgeStabilityConfig({ JUDGE_STABILITY_ROUNDS: 'abc' })).toThrow(
      JudgeStabilityConfigError,
    );
  });
});

/* ── 集合比较与档位比较 ───────────────────────────────────────────────── */

describe('判读比较', () => {
  const a = judgeOf({
    verdict: 'hold',
    reasons: [
      { code: 'depth_shallow', message: '取景偏浅' },
      { code: 'gain_high', message: '增益偏高' },
    ],
  });
  const b = judgeOf({
    verdict: 'hold',
    reasons: [
      { code: 'depth_shallow', message: '取景偏浅' },
      { code: 'probe_freq_low', message: '探头频率偏低' },
    ],
  });

  it('reason code 集合一致（仅措辞不同）判为一致', () => {
    const same = judgeOf({ reasons: [{ code: ' depth_shallow ', message: '换个说法' }] });
    const diffs: JudgeStabilityDiff[] = compareJudgments(
      judgeOf({ reasons: [{ code: 'DEPTH_SHALLOW', message: '原话' }] }),
      [same],
    );
    expect(diffs).toEqual([]);
  });

  it('reason code 集合不同 → reason_set 差异，并标出各自独有的 code', () => {
    const diffs = compareJudgments(a, [b]);
    expect(diffs).toHaveLength(1);
    const [only] = diffs;
    expect(only?.kind).toBe('reason_set');
    expect(only?.onlyInFirst).toEqual(['GAIN_HIGH']);
    expect(only?.onlyInOthers).toEqual(['PROBE_FREQ_LOW']);
  });

  it('档位不同且 strictSeverity 开启 → verdict_severity 差异', () => {
    const diffs = compareJudgments(judgeOf({ verdict: 'pass' }), [judgeOf({ verdict: 'fail' })]);
    expect(diffs.map((d) => d.kind)).toEqual(['verdict_severity']);
  });

  it('strictSeverity 关闭时只看条目集合，档位差异不算不稳定', () => {
    const diffs = compareJudgments(judgeOf({ verdict: 'pass' }), [judgeOf({ verdict: 'fail' })], {
      strictSeverity: false,
    });
    expect(diffs).toEqual([]);
  });

  it('指纹只由档位与 code 组成，不含措辞与 confidence', () => {
    const base = judgeOf({ reasons: [{ code: 'x', message: '一' }] });
    const twin = judgeOf({
      confidence: 0.11,
      focus: '完全不同的关注点',
      reasons: [{ code: 'X', message: '二' }],
    });
    expect(judgeFingerprint(twin)).toBe(judgeFingerprint(base));
    expect(reasonCodeSet(twin)).toEqual(['X']);
  });
});

/* ── 取样与判定 ───────────────────────────────────────────────────────── */

describe('重复调用一致性校验', () => {
  it('结论一致 → stable，两次调用的 samples/attempts 如实记账', async () => {
    const { gateway, calls } = gatewayOf([
      { ok: true, value: judgeOf({ reasons: [{ code: 'ok_flag', message: '提示' }] }) },
      { ok: true, value: judgeOf({ reasons: [{ code: 'OK_FLAG', message: '提示（措辞不同）' }] }) },
    ]);
    const report = await verifyJudgeStability({
      gateway,
      ruleResult: { recordKey: 'EX-1', missing: [], advisories: [] } as never,
    });
    expect(report.status).toBe('stable');
    expect(report.label).toBe(JUDGE_STABILITY_LABELS.stable);
    expect(report.samples).toBe(2);
    expect(report.attempts).toBe(2);
    expect(calls()).toBe(2);
  });

  it('给了首次结论（baseline）就只补采 rounds-1 次', async () => {
    const { gateway, calls } = gatewayOf([
      { ok: true, value: judgeOf({ reasons: [{ code: 'ok_flag', message: '提示' }] }) },
    ]);
    const report = await verifyJudgeStability({
      gateway,
      ruleResult: { recordKey: 'EX-1', missing: [], advisories: [] } as never,
      baseline: judgeOf({ reasons: [{ code: 'OK_FLAG', message: '首次' }] }),
    });
    expect(report.status).toBe('stable');
    expect(calls()).toBe(1);
    expect(report.attempts).toBe(1);
  });

  it('重试耗尽取不满份数 → degraded，绝不记成「一致」', async () => {
    const { gateway, calls } = failingGateway('unreachable');
    const report = await verifyJudgeStability({
      gateway,
      ruleResult: { recordKey: 'EX-1', missing: [], advisories: [] } as never,
      config: { rounds: 3, maxAttempts: 2 },
    });
    expect(report.status).toBe('degraded');
    expect(report.samples).toBe(0);
    expect(report.attempts).toBe(2);
    expect(calls()).toBe(2);
    expect(report.outcome).toBe('unreachable');
    expect(report.message).toContain('按未校验处理，转人工复核');
  });

  it('显式关闭 → skipped，一次模型调用都不发', async () => {
    const { gateway, calls } = failingGateway('timeout');
    const report = await verifyJudgeStability({
      gateway,
      ruleResult: { recordKey: 'EX-1', missing: [], advisories: [] } as never,
      config: { enabled: false },
    });
    expect(report.status).toBe('skipped');
    expect(calls()).toBe(0);
  });

  it('放行参考路径 = 模型确实判了 ∧ 规则层无缺项', () => {
    const clean = { recordKey: 'EX-1', missing: [], advisories: [] } as never;
    const blocked = { recordKey: 'EX-1', missing: [{ tag: 'GAIN' }], advisories: [] } as never;
    expect(isReleaseReferencePath({ ruleResult: clean, modelOutcome: 'ok' })).toBe(true);
    expect(isReleaseReferencePath({ ruleResult: clean, modelOutcome: 'timeout' })).toBe(false);
    expect(isReleaseReferencePath({ ruleResult: blocked, modelOutcome: 'ok' })).toBe(false);
  });
});

/* ── 引擎接入 ─────────────────────────────────────────────────────────── */

describe('引擎在放行参考路径上接入一致性校验', () => {
  it('两次判读一致 → stable，不产生任何稳定性提示', async () => {
    const { gateway } = gatewayOf([
      { ok: true, value: judgeOf() },
      { ok: true, value: judgeOf({ confidence: 0.3, focus: '措辞不同但结论相同' }) },
    ]);
    const decision = await decideCapture({ input: completeInput(), gateway });
    expect(decision.stability?.status).toBe('stable');
    expect(hasStabilityFinding(codesOf(decision.combinationFindings))).toBe(false);
    expect(decision.severity).toBe('clear');
    expect(decision.nextState).toBe('待审核');
  });

  it('两次判读不一致 → unstable + 强制待审核 + 严重度不得停在齐备', async () => {
    const { gateway } = gatewayOf([
      { ok: true, value: judgeOf({ reasons: [{ code: 'depth_shallow', message: '取景偏浅' }] }) },
      { ok: true, value: judgeOf({ reasons: [{ code: 'depth_deep', message: '取景偏深' }] }) },
    ]);
    const decision = await decideCapture({ input: completeInput(), gateway });
    expect(decision.stability?.status).toBe('unstable');
    expect(decision.stability?.diffs.map((d) => d.kind)).toContain('reason_set');
    expect(codesOf(decision.combinationFindings)).toContain('GATE_STABILITY_UNSTABLE');
    // 提示里要能看到具体差在哪个 code，组长才判得下去
    expect(decision.stability?.message).toContain('判读不稳定');
    // 不稳定 ≠ 齐备
    expect(decision.severity).not.toBe('clear');
    // 强制人工复核，且永不自动放行
    expect(decision.needHumanReview).toBe(true);
    expect(decision.nextState).toBe('待审核');
  });

  it('仅档位不一致时不顺手多调一次整改建议（那条提示说的是结论不可靠，不是缺项）', async () => {
    let remediationCalls = 0;
    const base = gatewayOf([
      { ok: true, value: judgeOf({ verdict: 'pass' }) },
      { ok: true, value: judgeOf({ verdict: 'hold' }) },
    ]);
    const gateway = {
      judgeCapture: base.gateway.judgeCapture.bind(base.gateway),
      async suggestRemediation() {
        remediationCalls += 1;
        return REMEDIATION_STUB;
      },
    } as unknown as ModelGateway;

    const decision = await decideCapture({ input: completeInput(), gateway });
    // 两次判读的 reason 集合相同，只有档位不同 → 唯一提示就是稳定性那条
    expect(decision.stability?.status).toBe('unstable');
    expect(codesOf(decision.combinationFindings)).toEqual(['GATE_STABILITY_UNSTABLE']);
    expect(remediationCalls).toBe(0);
  });

  it('补采重试耗尽 → degraded + 同样强制复核', async () => {
    let calls = 0;
    const gateway = {
      async judgeCapture() {
        calls += 1;
        // 首次给结论，之后端点不可达：拿不满 rounds
        if (calls === 1) return { ok: true, value: judgeOf(), meta: {} };
        return { ok: false, outcome: 'unreachable', detail: '替身', meta: {} };
      },
    } as unknown as ModelGateway;

    const decision = await decideCapture({ input: completeInput(), gateway });
    expect(decision.stability?.status).toBe('degraded');
    expect(decision.stability?.samples).toBe(1);
    expect(codesOf(decision.combinationFindings)).toContain('GATE_STABILITY_UNVERIFIED');
    expect(decision.severity).not.toBe('clear');
    expect(decision.nextState).toBe('待审核');
  });

  it('规则层已判缺项时不做一致性校验（不多花一次模型调用）', async () => {
    const { gateway, calls } = gatewayOf([{ ok: true, value: judgeOf() }]);
    const decision = await decideCapture({ input: missingInput(), gateway });
    expect(decision.stability).toBeNull();
    expect(calls()).toBe(1);
    expect(decision.nextState).toBe('待补');
  });

  it('显式关闭校验 → 结论上如实记 skipped，不是「一致」也不强制复核', async () => {
    const { gateway, calls } = gatewayOf([{ ok: true, value: judgeOf() }]);
    const decision = await decideCapture({
      input: completeInput(),
      gateway,
      stability: { enabled: false },
    });
    expect(decision.stability?.status).toBe('skipped');
    expect(hasStabilityFinding(codesOf(decision.combinationFindings))).toBe(false);
    expect(calls()).toBe(1);
  });

  it('阈值非法时引擎直接抛配置错，不带着半截阈值继续判', async () => {
    const { gateway } = gatewayOf([{ ok: true, value: judgeOf() }]);
    await expect(
      decideCapture({ input: completeInput(), gateway, stability: { rounds: 1 } }),
    ).rejects.toThrow(JudgeStabilityConfigError);
  });

  it('全程不产生「已准入」：稳定与不稳定都停在待审核', async () => {
    const stable = gatewayOf([{ ok: true, value: judgeOf() }]);
    const unstable = gatewayOf([
      { ok: true, value: judgeOf({ reasons: [{ code: 'a', message: '甲' }] }) },
      { ok: true, value: judgeOf({ reasons: [{ code: 'b', message: '乙' }] }) },
    ]);
    const okDecision = await decideCapture({ input: completeInput(), gateway: stable.gateway });
    const badDecision = await decideCapture({ input: completeInput(), gateway: unstable.gateway });
    expect(okDecision.nextState).toBe('待审核');
    expect(badDecision.nextState).toBe('待审核');
  });
});