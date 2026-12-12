/**
 * Task 34：降级原因码字典、降级率指标与看板/导出呈现。
 *
 * 对应 task.json 的三个 step：
 *   1. 降级原因码字典与聚合指标接口 —— 五个原因码都有卡片字段，指标口径写死在结构里；
 *   2. 看板与导出渲染降级标记 —— 降级卡片显式标黄并带免责句，导出多出五列；
 *   3. 五类降级各一用例 —— 每类都断言：记录标降级、状态仍在待审核/待补、无一落到已准入。
 *
 * 这组用例真正守的是**误读防线**：组长不能在界面上把「模型没说话、只按规则查了缺项」
 * 看成「模型判读过、没问题」。所以每条断言都落在「降级与正常判读长得不一样」上。
 */

import { describe, expect, it } from 'vitest';

import { applyDegradation } from '../src/gate/degrade';
import {
  DEGRADE_DISCLAIMER,
  DEGRADE_REASON_CATALOG,
  degradeHintCount,
  isDegradeReasonCode,
  judgementSourceOf,
  primaryDegradeReason,
  reasonCodesOf,
} from '../src/gate/degrade-catalog';
import { DEGRADE_REASON_CODES, DEGRADE_REASON_LABELS, DEGRADE_REASON_OWNERS, type DegradeReasonCode } from '../src/gate/degrade';
import {
  DEGRADE_RATE_ALERT_THRESHOLD,
  aggregateDegradeMetrics,
  countableFromDecision,
  degradeRateAlert,
  formatRate,
  rateOf,
  renderDegradeRateLine,
  topReasonCodes,
} from '../src/gate/degrade-metrics';
import { buildEngineContext } from '../src/gate/engine';
import { postProcess, type GateDecision } from '../src/gate/postprocess';
import type { JudgeCaptureResult } from '../src/gate/schema';
import { evaluateRuleGate, type RuleGateInput } from '../src/gate/rules';
import { buildSampleSet } from '../src/gate/sample-set';
import { AUDIT_ACTION_DEGRADE, degradeAuditRows, recordDegradeAudit } from '../src/audit/degrade-audit';
import {
  DEGRADE_EXPORT_COLUMNS,
  degradeBadge,
  degradeExportCells,
  degradeExportRow,
  degradeHintLines,
} from '../src/view/degrade-present';

/* ── 样例与构造 ───────────────────────────────────────────────────────── */

function sampleInput(caseId: string): RuleGateInput {
  const sample = buildSampleSet().find((item) => item.caseId === caseId);
  if (sample === undefined) throw new Error(`样例集缺少 ${caseId}`);
  return sample.input;
}

function cleanInput(): RuleGateInput {
  return sampleInput('ACC-CLEAN-001');
}

function defectiveInput(): RuleGateInput {
  return sampleInput('ACC-COMBO-001');
}

/** 规则层自身不一致的输入：档表回退 + 一条测量都给不出。 */
function inconsistentInput(): RuleGateInput {
  const input = cleanInput();
  return { ...input, bodyPart: '不存在的部位', params: {} };
}

function degraded(outcome: Parameters<typeof applyDegradation>[0]['outcome'], input: RuleGateInput): GateDecision {
  return applyDegradation({
    ruleResult: evaluateRuleGate(input),
    context: buildEngineContext(input),
    outcome,
  });
}

/** 模型正常参与的判定，用于对照「降级长得不一样」。 */
function judged(input: RuleGateInput = cleanInput()): GateDecision {
  const judge: JudgeCaptureResult = {
    verdict: 'pass',
    confidence: 0.82,
    reasons: [{ code: 'JUDGE_CAPTURE_SUFFICIENT', message: '采集项完整且组合自洽' }],
    focus: '甲状腺浅表',
  };
  return postProcess({
    ruleResult: evaluateRuleGate(input),
    context: buildEngineContext(input),
    judge,
    modelOutcome: 'ok',
    remediation: null,
    remediationOutcome: 'skipped',
  });
}

/** 五类降级各一例：前四类来自模型 outcome，第五类来自规则层自身不一致。 */
const FIVE_CASES: readonly { code: DegradeReasonCode; decision: GateDecision; input: RuleGateInput }[] = [
  { code: 'DEGRADE_DISABLED', decision: degraded('not_configured', cleanInput()), input: cleanInput() },
  { code: 'DEGRADE_TIMEOUT', decision: degraded('timeout', defectiveInput()), input: defectiveInput() },
  { code: 'DEGRADE_UNREACHABLE', decision: degraded('unreachable', cleanInput()), input: cleanInput() },
  {
    code: 'DEGRADE_SCHEMA_INVALID',
    decision: degraded('schema_invalid', cleanInput()),
    input: cleanInput(),
  },
  {
    code: 'DEGRADE_INCONSISTENT',
    decision: degraded('ok', inconsistentInput()),
    input: inconsistentInput(),
  },
];

/** 按原因码取用例，避免测试里到处写数组下标（noUncheckedIndexedAccess 下会报可能 undefined）。 */
function caseByCode(code: DegradeReasonCode): { code: DegradeReasonCode; decision: GateDecision; input: RuleGateInput } {
  const found = FIVE_CASES.find((item) => item.code === code);
  if (found === undefined) throw new Error(`缺少 ${code} 的用例`);
  return found;
}

function allDecisions(): GateDecision[] {
  return FIVE_CASES.map((item) => item.decision);
}

/* ── step 1：原因码字典 ──────────────────────────────────────────────── */

describe('降级原因码字典', () => {
  it('五个原因码与 degrade.ts 的真源一致，不另起名', () => {
    expect(Object.keys(DEGRADE_REASON_CATALOG).sort()).toEqual([...DEGRADE_REASON_CODES].sort());
    for (const code of DEGRADE_REASON_CODES) {
      expect(isDegradeReasonCode(code)).toBe(true);
      const entry = DEGRADE_REASON_CATALOG[code];
      expect(entry.code, code).toBe(code);
      expect(entry.label, code).toBeTruthy();
      expect(entry.symptom, code).toBeTruthy();
      expect(entry.action, code).toBeTruthy();
      expect(entry.owner, code).toBeTruthy();
      expect(entry.badgeText, code).toContain('降级');
      expect(entry.modelParticipated, code).toBe(false);
      // 免责句由字典统一出口，不允许某个码漏掉。
      expect(entry.modelParticipated, code).toBe(false);
    }
    expect(isDegradeReasonCode('DEGRADE_NOPE')).toBe(false);
  });

  it('字典标签与责任方沿用 degrade.ts 的口径，两处不会打架', () => {
    for (const code of DEGRADE_REASON_CODES) {
      expect(DEGRADE_REASON_CATALOG[code].label, code).toBe(DEGRADE_REASON_LABELS[code]);
      expect(DEGRADE_REASON_CATALOG[code].owner, code).toBe(DEGRADE_REASON_OWNERS[code]);
    }
  });

  it('主原因码：模型 outcome 决定，规则层不一致优先叠加', () => {
    const clean = evaluateRuleGate(cleanInput());
    expect(primaryDegradeReason({ outcome: 'not_configured', ruleResult: clean })).toBe('DEGRADE_DISABLED');
    expect(primaryDegradeReason({ outcome: 'timeout', ruleResult: clean })).toBe('DEGRADE_TIMEOUT');
    const bad = evaluateRuleGate(inconsistentInput());
    expect(primaryDegradeReason({ outcome: 'timeout', ruleResult: bad })).toBe('DEGRADE_INCONSISTENT');
  });
});

/* ── step 3（核心）：五类降级各一例 ──────────────────────────────────── */

describe('五类降级：标降级、不误准入、界面可分辨', () => {
  it.each(FIVE_CASES.map((c) => [c.code, c] as const))(
    '%s：记录标降级、状态仍在待审核/待补、拿不到已准入',
    (code, testCase) => {
      const decision = testCase.decision;

      expect(decision.degraded, code).toBe(true);
      expect(decision.needHumanReview, code).toBe(true);
      expect(['待审核', '待补'], `${code} 落到了 ${decision.nextState}`).toContain(
        decision.nextState as string,
      );
      expect(decision.nextState, code).not.toBe('已准入');

      expect(reasonCodesOf(decision), code).toContain(code);
      expect(judgementSourceOf(decision), code).toBe('规则层（模型未参与）');

      // 界面上必须与正常判读长得不一样：标黄 + 免责句。
      const badge = degradeBadge(decision);
      expect(badge.degraded, code).toBe(true);
      expect(badge.tint, code).not.toEqual({ bg: '#F2F4F7', fg: '#1F2933', border: '#C8CED6' });
      expect(badge.disclaimer, code).toBe(DEGRADE_DISCLAIMER);
      expect(badge.title, code).toContain(DEGRADE_DISCLAIMER);
      expect(badge.owners.length, code).toBeGreaterThan(0);

      const cells = degradeExportCells(decision);
      expect(cells.degradedFlag, code).toContain('是');
      expect(cells.degradedFlag, code).toContain(DEGRADE_DISCLAIMER);
      expect(cells.degradeDisclaimer, code).toBe(DEGRADE_DISCLAIMER);
      expect(cells.degradeOwner, code).not.toBe('—');
    },
  );

  it('五个用例逐项提示条数与导出行一致（同一口径，不允许两处各数一遍）', () => {
    for (const { code, decision } of FIVE_CASES) {
      const lines = degradeHintLines(decision);
      expect(lines.length, code).toBe(degradeHintCount(decision));
      expect(degradeExportRow(decision).degradeHintCount, code).toBe(lines.length);
      for (const line of lines) expect(line.message, code).toBeTruthy();
    }
  });
});

/* ── step 2：看板与导出呈现 ──────────────────────────────────────────── */

describe('看板与导出：降级标记区别于正常判读', () => {
  it('正常判读是中性徽标、无免责句；降级是黄标 + 免责句，两者不可混淆', () => {
    const normal = degradeBadge(judged());
    const fallen = degradeBadge(caseByCode('DEGRADE_TIMEOUT').decision);

    expect(normal.degraded).toBe(false);
    expect(normal.disclaimer).toBeNull();
    expect(fallen.degraded).toBe(true);
    expect(fallen.disclaimer).toBe(DEGRADE_DISCLAIMER);
    expect(normal.text).not.toBe(fallen.text);
    expect(normal.tint.bg).not.toBe(fallen.tint.bg);
    // 降级徽标必须自带「降级」字样，界面上不靠颜色单独承载语义。
    expect(fallen.text).toContain('降级');
  });

  it('导出列头固定五列，且导出行键与列头一一对应', () => {
    expect(DEGRADE_EXPORT_COLUMNS.map((column) => column.header)).toEqual([
      '降级标记',
      '降级原因',
      '判定来源说明',
      '责任方',
      '逐项提示',
    ]);
    const row = degradeExportRow(caseByCode('DEGRADE_DISABLED').decision);
    expect(Object.keys(row).sort()).toEqual(DEGRADE_EXPORT_COLUMNS.map((c) => c.key).sort());
    expect(row.degradedFlag).toContain('是');
    const normalRow = degradeExportRow(judged());
    expect(normalRow.degradedFlag).toBe('否');
    expect(normalRow.degradeReason).toBe('—');
  });

  it('导出与看板对同一条判定给出一致的原因标签（不会各写各的文案）', () => {
    for (const { code, decision } of FIVE_CASES) {
      const label = DEGRADE_REASON_CATALOG[code].label;
      expect(degradeExportCells(decision).degradeReason, code).toContain(label);
      expect(degradeBadge(decision).title, code).toContain(label);
    }
  });
});

/* ── step 1：降级率聚合指标 ──────────────────────────────────────────── */

describe('降级率指标', () => {
  it('分母是判定总数，降级率只数降级条目', () => {
    const decisions = [judged(), judged(), ...FIVE_CASES.map((c) => c.decision)];
    const metrics = aggregateDegradeMetrics(decisions, { windowLabel: '今日白班' });

    expect(metrics.totalDecisions).toBe(7);
    expect(metrics.degradedCount).toBe(5);
    expect(metrics.normalCount).toBe(2);
    expect(metrics.degradeRate).toBeCloseTo(5 / 7, 4);
    expect(metrics.windowLabel).toBe('今日白班');
    expect(metrics.disclaimer).toBe(DEGRADE_DISCLAIMER);
    expect(metrics.denominatorNote).toContain('判定总数');
  });

  it('五个原因码格子恒在（零计数也保留），叠加降级各码各计一次', () => {
    const metrics = aggregateDegradeMetrics(allDecisions());
    expect(Object.keys(metrics.byReasonCode).sort()).toEqual([...DEGRADE_REASON_CODES].sort());
    // DEGRADE_INCONSISTENT 那条是 outcome=ok + 规则层不一致；四个模型码各一条。
    expect(metrics.byReasonCode.DEGRADE_INCONSISTENT).toBe(1);
    expect(metrics.degradedCount).toBe(5);
    // 叠加：模型超时 + 规则层不一致会让两码各计一次，故各码之和可大于降级条数。
    const sum = Object.values(metrics.byReasonCode).reduce((a, b) => a + b, 0);
    expect(sum).toBeGreaterThanOrEqual(metrics.degradedCount);
    expect(metrics.owners.length).toBeGreaterThan(0);
  });

  it('按 outcome 分布可区分「没配端点」与「端点不稳」', () => {
    const metrics = aggregateDegradeMetrics(allDecisions(), {
      outcomes: ['ok', 'not_configured', 'timeout', 'unreachable', 'schema_invalid', 'skipped'],
    });
    expect(metrics.byOutcome.not_configured).toBe(1);
    expect(metrics.byOutcome.timeout).toBe(1);
    expect(metrics.byOutcome.unreachable).toBe(1);
    expect(metrics.byOutcome.schema_invalid).toBe(1);
    expect(metrics.byOutcome.ok).toBe(1);
    expect(metrics.byOutcome.skipped).toBe(0);
  });

  it('空集合不产生 NaN：分母为 0 时降级率取 0', () => {
    const metrics = aggregateDegradeMetrics([]);
    expect(metrics.totalDecisions).toBe(0);
    expect(metrics.degradeRate).toBe(0);
    expect(rateOf(0, 0)).toBe(0);
    expect(formatRate(metrics.degradeRate)).toBe('0.0%');
    expect(renderDegradeRateLine(metrics)).toContain('主要来源：无');
  });

  it('主要来源按次数降序，摘要行固定「窗口｜降级率｜来源｜免责句」', () => {
    const decisions = [
      ...allDecisions(),
      degraded('timeout', defectiveInput()),
      degraded('timeout', cleanInput()),
      degraded('unreachable', cleanInput()),
    ];
    const metrics = aggregateDegradeMetrics(decisions, { windowLabel: '8-11 夜班' });
    const top = topReasonCodes(metrics.byReasonCode);
    expect(top[0]?.code).toBe('DEGRADE_TIMEOUT');
    expect(top[0]?.count).toBe(3);

    const line = renderDegradeRateLine(metrics);
    expect(line).toContain('8-11 夜班');
    expect(line).toContain(formatRate(metrics.degradeRate));
    expect(line).toContain('模型判读超时×3');
    expect(line).toContain(DEGRADE_DISCLAIMER);
  });

  it('越阈值只给「关注」，从不阻断采集；关注文案带上第一条责任方', () => {
    const hot = aggregateDegradeMetrics(FIVE_CASES.map((c) => c.decision), { windowLabel: '今日白班' });
    const alert = degradeRateAlert(hot);
    expect(hot.degradeRate).toBeGreaterThanOrEqual(DEGRADE_RATE_ALERT_THRESHOLD);
    expect(alert.alerting).toBe(true);
    expect(alert.message).toContain('信息科');

    const cool = aggregateDegradeMetrics(
      [judged(), judged(), judged(), judged(), judged(), degraded('timeout', cleanInput())],
      { windowLabel: '今日白班' },
    );
    expect(cool.degradeRate).toBeLessThan(DEGRADE_RATE_ALERT_THRESHOLD);
    expect(degradeRateAlert(cool).alerting).toBe(false);
  });

  it('countableFromDecision 与整表聚合口径一致', () => {
    const decision = caseByCode('DEGRADE_DISABLED').decision;
    const countable = countableFromDecision(decision);
    expect(countable.recordKey).toBe(decision.recordKey);
    const metrics = aggregateDegradeMetrics([countable]);
    expect(metrics.degradedCount).toBe(1);
    expect(metrics.degradeRate).toBe(1);
  });
});

/* ── 审计留痕 ────────────────────────────────────────────────────────── */

describe('降级审计留痕', () => {
  it('每个原因码落一行，detail 带免责句且不含患者字段', () => {
    const decision = degraded('timeout', defectiveInput());
    const rows = degradeAuditRows({ decision, recordId: 7 });

    expect(rows.length).toBe(reasonCodesOf(decision).length);
    for (const row of rows) {
      expect(row.action).toBe(AUDIT_ACTION_DEGRADE);
      expect(row.actor).toBe('system:gate');
      expect(row.source).toBe('system');
      expect(row.recordId).toBe(7);
      expect(row.toState).not.toBe('已准入');
      expect(row.detail.disclaimer).toBe(DEGRADE_DISCLAIMER);
      expect(row.detail.modelParticipated).toBe(false);
      expect(row.detail.judgementSource).toBe('规则层（模型未参与）');
      expect(row.detail.owner).toBeTruthy();
      const serialized = JSON.stringify(row);
      expect(serialized).not.toMatch(/姓名|身份证|住院号|patientName/);
    }
  });

  it('非降级判定不写降级审计（不留「降级」噪音）', () => {
    expect(degradeAuditRows({ decision: judged(), recordId: 1 })).toEqual([]);
  });

  it('recordDegradeAudit 走 DAO append，返回写入行 id；非降级返回空数组', () => {
    const appended: { action: string; reasonCode: string | null; detail: unknown }[] = [];
    const sink = {
      audit: {
        append: (args: { action: string; reasonCode?: string | null; detail?: unknown }): number => {
          appended.push({ action: args.action, reasonCode: args.reasonCode ?? null, detail: args.detail });
          return appended.length;
        },
      },
    };

    const ids = recordDegradeAudit(sink, { decision: degraded('unreachable', cleanInput()), recordId: 3 });
    expect(ids).toHaveLength(appended.length);
    expect(appended[0]?.action).toBe(AUDIT_ACTION_DEGRADE);
    expect(appended.map((row) => row.reasonCode)).toContain('DEGRADE_UNREACHABLE');
    expect(recordDegradeAudit(sink, { decision: judged(), recordId: 4 })).toEqual([]);
  });
});