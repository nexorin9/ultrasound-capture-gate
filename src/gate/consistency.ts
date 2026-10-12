/**
 * 模型判读稳定性：重复调用一致性校验（Task 31）。
 *
 * 一句话：**同一份采集元数据，重复判两次；两次说的不是一回事，就不许拿它当放行参考。**
 *
 * 为什么单独立一个模块：规则层只判逐 tag 事实，**判读本身是会抖的**。同一份
 * 甲状腺结节的采集参数，模型第一次给「够格」、第二次给「取景偏浅」，两次都是
 * 合法的结构化输出——没有超时、没有报错、schema 也过得了本地校验。但这样的结论
 * 拿去做「放行参考」是不行的：组长看到卡片上写着齐备，转头再点一次却变成提示，
 * 第一次点确认的人就成了背锅的。所以**一致性本身就是一道门**，和判读结论是两道。
 *
 * 三条口径（本模块的全部行为都从这三行推出来）：
 * 1. **只在需要稳定性的场景校验**：规则层无缺项、结论会被组长当放行参考时才重复
 *    调用。缺项已经阻断的时候再判一次纯属烧钱——那张卡根本不会进放行队列。
 * 2. **不稳定只升级、不放行**：unstable 一律强制人工复核，严重度不得停在「齐备」，
 *    并在卡片上留一条组长看得见的「判读不稳定」提示。**永远不产出「已准入」**
 *    （见 `GateDecision.nextState` 的类型与 `applyGateDecision` 的运行期双闸门）。
 * 3. **校验不出来 ≠ 校验通过**：取样不足（重试耗尽、端点不可达）按 **degraded**
 *    处理，同样强制人工复核；绝不把「没比成」记成「比过了」。
 *
 * 纪律：本模块只比较**模型自己给出的结论**（verdict 与 reasons 的 code 集合），
 * 不做医学判断、不产出诊断与治疗建议；差异明细只写 reason code 与结论档位，
 * 不落任何患者可识别字段。
 */

import type { RuleGateResult } from './rules';
import { ruleBlocks } from './conflict';
import type { JudgeCaptureResult, JudgeReason, JudgeVerdict } from './schema';
import { JUDGE_VERDICT_LABELS } from './schema';
import type { ModelGateway, ModelOutcome } from './model-gateway';

/* ── 1. 校验口径与阈值配置 ─────────────────────────────────────────────── */

/**
 * 一致性校验的状态。
 *
 * 四档而不是两档，是因为「两次不一样」和「压根没比成」在现场是两件事：
 * 前者是模型在抖（要提醒技师复采或换判读口径），后者是链路有问题（要查端点）。
 * 混成一档的结果是链路挂了也被说成「判读不稳定」，运维查错方向。
 */
export const JUDGE_STABILITY_STATUSES = ['stable', 'unstable', 'degraded', 'skipped'] as const;
export type JudgeStabilityStatus = (typeof JUDGE_STABILITY_STATUSES)[number];

export const JUDGE_STABILITY_LABELS: Readonly<Record<JudgeStabilityStatus, string>> = {
  stable: '判读一致',
  unstable: '判读不稳定',
  degraded: '一致性未校验',
  skipped: '未做一致性校验',
};

export const JUDGE_STABILITY_ERROR_CODES = [
  'STABILITY_INVALID_ROUNDS',
  'STABILITY_INVALID_MAX_ATTEMPTS',
  'STABILITY_INVALID_FLAG',
] as const;
export type JudgeStabilityErrorCode = (typeof JUDGE_STABILITY_ERROR_CODES)[number];

/**
 * 阈值配置不合法即报错，与 `src/config.ts` 同一纪律：
 * 带着半截阈值进入常驻运行，比直接起不来更难查。
 */
export class JudgeStabilityConfigError extends Error {
  readonly code: JudgeStabilityErrorCode;
  readonly variable: string;

  constructor(code: JudgeStabilityErrorCode, variable: string, message: string) {
    super(`[${code}] ${variable}: ${message}`);
    this.name = 'JudgeStabilityConfigError';
    this.code = code;
    this.variable = variable;
  }
}

export interface JudgeStabilityConfig {
  /** 关掉后引擎直接跳过校验（留存开关本身也是配置的一部分） */
  enabled: boolean;
  /** 需要取到几份判读才下结论；< 2 无从比较，直接报配置错 */
  rounds: number;
  /** 补采调用的预算（**不含**首次判读那一回）；取不满 rounds 即按 degraded */
  maxAttempts: number;
  /** 结论档位（pass/hold/fail）不一致是否也算不稳定 */
  strictSeverity: boolean;
}

export const DEFAULT_JUDGE_STABILITY_CONFIG: JudgeStabilityConfig = {
  enabled: true,
  rounds: 2,
  maxAttempts: 2,
  strictSeverity: true,
};

/**
 * 补齐缺省并校验。
 *
 * `partial` 允许只给其中几项（配置面板/环境变量只覆盖想改的那一项时用）；
 * 全部非法值一律抛 `JudgeStabilityConfigError`，**不静默取缺省**——
 * 「配了 1 次校验」这种值如果被悄悄改成 2 次，没人知道现场其实没开。
 */
export function normalizeJudgeStabilityConfig(
  partial?: Partial<JudgeStabilityConfig> | null,
): JudgeStabilityConfig {
  const merged: JudgeStabilityConfig = {
    ...DEFAULT_JUDGE_STABILITY_CONFIG,
    ...(partial ?? {}),
  };
  if (!Number.isInteger(merged.rounds) || merged.rounds < 2) {
    throw new JudgeStabilityConfigError(
      'STABILITY_INVALID_ROUNDS',
      'JUDGE_STABILITY_ROUNDS',
      `校验次数必须是 ≥2 的整数（至少两份才谈得上比较），收到 ${String(merged.rounds)}`,
    );
  }
  if (!Number.isInteger(merged.maxAttempts) || merged.maxAttempts < 1) {
    throw new JudgeStabilityConfigError(
      'STABILITY_INVALID_MAX_ATTEMPTS',
      'JUDGE_STABILITY_MAX_ATTEMPTS',
      `补采预算必须是 ≥1 的整数，收到 ${String(merged.maxAttempts)}`,
    );
  }
  if (typeof merged.strictSeverity !== 'boolean') {
    throw new JudgeStabilityConfigError(
      'STABILITY_INVALID_FLAG',
      'JUDGE_STABILITY_STRICT_SEVERITY',
      `只能是 true / false，收到 ${String(merged.strictSeverity)}`,
    );
  }
  return merged;
}

/** 从环境变量读阈值；未配置即用缺省。写错的值按配置错抛出，不静默忽略。 */
export function loadJudgeStabilityConfig(
  env: Record<string, string | undefined>,
): JudgeStabilityConfig {
  const readInt = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value)) return value; // 交给 normalize 统一报错
    return value;
  };
  const readFlag = (name: string, fallback: boolean): boolean => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = raw.trim().toLowerCase();
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    return (raw as unknown) as boolean; // 非布尔值原样送 normalize 报错
  };
  return normalizeJudgeStabilityConfig({
    enabled: readFlag('JUDGE_STABILITY_ENABLED', DEFAULT_JUDGE_STABILITY_CONFIG.enabled),
    rounds: readInt('JUDGE_STABILITY_ROUNDS', DEFAULT_JUDGE_STABILITY_CONFIG.rounds),
    maxAttempts: readInt(
      'JUDGE_STABILITY_MAX_ATTEMPTS',
      DEFAULT_JUDGE_STABILITY_CONFIG.maxAttempts,
    ),
    strictSeverity: readFlag(
      'JUDGE_STABILITY_STRICT_SEVERITY',
      DEFAULT_JUDGE_STABILITY_CONFIG.strictSeverity,
    ),
  });
}

/* ── 2. 集合比较 + 严重度比较 ──────────────────────────────────────────── */

/** 两类差异：判读条目集合不一致 / 结论档位不一致。 */
export const JUDGE_STABILITY_DIFF_KINDS = ['reason_set', 'verdict_severity'] as const;
export type JudgeStabilityDiffKind = (typeof JUDGE_STABILITY_DIFF_KINDS)[number];

export interface JudgeStabilityDiff {
  readonly kind: JudgeStabilityDiffKind;
  /** 直接贴到组长卡片上的一句话 */
  readonly detail: string;
  /** 涉及的 reason code；档位差异时为空 */
  readonly codes: readonly string[];
  /** 只在第 1 份结论里出现 / 只在其余结论里出现（集合差异用） */
  readonly onlyInFirst: readonly string[];
  readonly onlyInOthers: readonly string[];
}

/** reason code 归一：去空白 + 大写。模型大小写不稳是常态，比较前必须压平。 */
export function normalizeReasonCode(code: string): string {
  return code.trim().toUpperCase();
}

/** 一份判读的 reason code 集合（已去重、去空白、大写、按字典序排序，便于比对与打印）。 */
export function reasonCodeSet(judge: JudgeCaptureResult): readonly string[] {
  const codes = new Set<string>();
  for (const reason of judge.reasons as readonly JudgeReason[]) {
    const code = normalizeReasonCode(reason.code);
    if (code !== '') codes.add(code);
  }
  return [...codes].sort();
}

/** 结论档位排序：pass < hold < fail，用于判断「变严了还是变松了」。 */
export const JUDGE_VERDICT_RANK: Readonly<Record<JudgeVerdict, number>> = {
  pass: 0,
  hold: 1,
  fail: 2,
};

/**
 * 判读指纹：`档位|code,code,…`。
 *
 * 用于日志与审计里一眼比对两次判读；**不含 focus 措辞、不含 confidence**——
 * 同一句话换个说法不算判读抖动，confidence 差 0.01 也不算。
 */
export function judgeFingerprint(judge: JudgeCaptureResult): string {
  return `${judge.verdict}|${reasonCodeSet(judge).join(',')}`;
}

/**
 * 比较两份判读结论，返回**空数组即一致**。
 *
 * 只比两件事：reason code 的集合、结论档位。刻意不比 focus 文案与 confidence——
 * 前者是措辞、后者是自评分，把它们算进一致性会让每一次校验都「不稳定」，
 * 提示泛滥到没人看，这条门也就废了。
 */
export function compareJudgments(
  first: JudgeCaptureResult,
  others: readonly JudgeCaptureResult[],
  options: { readonly strictSeverity?: boolean } = {},
): JudgeStabilityDiff[] {
  const strictSeverity = options.strictSeverity ?? DEFAULT_JUDGE_STABILITY_CONFIG.strictSeverity;
  const diffs: JudgeStabilityDiff[] = [];
  const baseCodes = new Set(reasonCodeSet(first));

  for (const other of others) {
    const otherCodes = new Set(reasonCodeSet(other));
    const onlyInFirst = [...baseCodes].filter((c) => !otherCodes.has(c)).sort();
    const onlyInOthers = [...otherCodes].filter((c) => !baseCodes.has(c)).sort();
    if (onlyInFirst.length > 0 || onlyInOthers.length > 0) {
      const parts: string[] = [];
      if (onlyInFirst.length > 0) parts.push(`只在第 1 次出现 ${onlyInFirst.join('、')}`);
      if (onlyInOthers.length > 0) parts.push(`重复判读时出现 ${onlyInOthers.join('、')}`);
      diffs.push({
        kind: 'reason_set',
        detail: `判读条目不一致：${parts.join('；')}`,
        codes: [...onlyInFirst, ...onlyInOthers],
        onlyInFirst,
        onlyInOthers,
      });
    }

    if (strictSeverity && JUDGE_VERDICT_RANK[first.verdict] !== JUDGE_VERDICT_RANK[other.verdict]) {
      diffs.push({
        kind: 'verdict_severity',
        detail: `结论档位不一致：第 1 次「${first.verdict}」/ 重复判读「${other.verdict}」`,
        codes: [],
        onlyInFirst: [],
        onlyInOthers: [],
      });
    }
  }

  return diffs;
}

/* ── 3. 校验报告 ───────────────────────────────────────────────────────── */

export interface JudgeStabilityReport {
  readonly status: JudgeStabilityStatus;
  readonly label: string;
  /** 实际取到的判读份数（含首次判读） */
  readonly samples: number;
  /** 补采调用实际发起的次数 */
  readonly attempts: number;
  /** 取样过程中的模型结论；取满且都成功为 'ok' */
  readonly outcome: ModelOutcome;
  readonly diffs: readonly JudgeStabilityDiff[];
  /** 一句话给组长看，可直接贴卡片 */
  readonly message: string;
  readonly config: JudgeStabilityConfig;
}

/** 供审计打印：状态、份数、调用数、差异条数。 */
export function describeJudgeStability(report: JudgeStabilityReport): string {
  const detail = report.diffs
    .map((d) => d.detail)
    .join('；');
  return (
    `[判读一致性] status=${report.status} samples=${report.samples} ` +
    `attempts=${report.attempts} outcome=${report.outcome} diffs=${report.diffs.length}` +
    (detail === '' ? '' : ` ${detail}`)
  );
}

/**
 * 这条采集是否需要稳定性校验：**规则层无缺项 ∧ 模型确实判读了**。
 *
 * 两个条件缺一不可：
 * - 规则层已判缺 → 结论只用来告诉技师补什么，卡不会进放行队列，重复调用纯烧钱；
 * - 模型没判（未配置 / 超时 / 结构不合规）→ 没有第二份结论可谈一致性，
 *   那条路已经由 `GATE_MODEL_DEGRADED` 接管，不该再叠一层「不一致」。
 */
export function isReleaseReferencePath(args: {
  readonly ruleResult: RuleGateResult;
  readonly modelOutcome: string;
}): boolean {
  return args.modelOutcome === 'ok' && !ruleBlocks(args.ruleResult);
}

/* ── 4. 取样与判定 ─────────────────────────────────────────────────────── */

export interface VerifyJudgeStabilityArgs {
  /** 只需 `judgeCapture` 一个方法，便于测试注入替身 */
  readonly gateway: Pick<ModelGateway, 'judgeCapture'>;
  readonly ruleResult: RuleGateResult;
  readonly config?: Partial<JudgeStabilityConfig> | null;
  /** 首次判读结论；给了它就只补采 `rounds - 1` 次 */
  readonly baseline?: JudgeCaptureResult | null;
}

/**
 * 重复调用一致性校验主入口。
 *
 * 取样顺序：**先补采、后比较**。补采失败不立刻下判——预算内还有次数就继续取，
 * 取满 `rounds` 份才比；取不满就是 degraded，绝不拿一份结论说「一致」。
 */
export async function verifyJudgeStability(
  args: VerifyJudgeStabilityArgs,
): Promise<JudgeStabilityReport> {
  const config = normalizeJudgeStabilityConfig(args.config);

  if (!config.enabled) {
    return {
      status: 'skipped',
      label: JUDGE_STABILITY_LABELS.skipped,
      samples: 0,
      attempts: 0,
      outcome: 'not_configured',
      diffs: [],
      message: '未开启判读一致性校验，本次结论按单次判读处理',
      config,
    };
  }

  const samples: JudgeCaptureResult[] = [];
  const baseline = args.baseline ?? null;
  if (baseline !== null) samples.push(baseline);

  let attempts = 0;
  let lastOutcome: ModelOutcome = 'not_configured';

  while (samples.length < config.rounds && attempts < config.maxAttempts) {
    attempts += 1;
    const call = await args.gateway.judgeCapture(args.ruleResult);
    if (call.ok) {
      samples.push(call.value);
      lastOutcome = 'ok';
      continue;
    }
    // 补采失败不静默：outcome 留到最后，报告里写明「校验没做成」而不是「一致」。
    lastOutcome = call.outcome;
  }

  if (samples.length < config.rounds) {
    return {
      status: 'degraded',
      label: JUDGE_STABILITY_LABELS.degraded,
      samples: samples.length,
      attempts,
      outcome: samples.length > 0 ? 'ok' : lastOutcome,
      diffs: [],
      message:
        `判读一致性未能完成：需 ${config.rounds} 份结论，只取到 ${samples.length} 份` +
        `（补采 ${attempts} 次，模型结论 ${lastOutcome}）；按未校验处理，转人工复核`,
      config,
    };
  }

  const diffs = compareJudgments(samples[0] as JudgeCaptureResult, samples.slice(1), {
    strictSeverity: config.strictSeverity,
  });

  if (diffs.length === 0) {
    return {
      status: 'stable',
      label: JUDGE_STABILITY_LABELS.stable,
      samples: samples.length,
      attempts,
      outcome: 'ok',
      diffs,
      message: `重复判读 ${config.rounds} 次结论一致（${judgeFingerprint(samples[0] as JudgeCaptureResult)}）`,
      config,
    };
  }

  return {
    status: 'unstable',
    label: JUDGE_STABILITY_LABELS.unstable,
    samples: samples.length,
    attempts,
    outcome: 'ok',
    diffs,
    message:
      `判读不稳定：重复 ${config.rounds} 次给出不同结论（${diffs
        .map((d) => d.detail)
        .join('；')}）；已转人工复核，请组长复核后再决定是否重采`,
    config,
  };
}

/** 校验结论里的一句话提示来源：档位标签直接取模型 schema 的院内说法。 */
export function verdictLabel(verdict: JudgeVerdict): string {
  return JUDGE_VERDICT_LABELS[verdict];
}
