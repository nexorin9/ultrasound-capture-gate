/**
 * 准入判定引擎（Task 8 · 核心差异化模块）。
 *
 * 一句话：**规则层只守门，模型层才判读，本模块把两者合成一张可核对的准入结论，
 * 并驱动状态机落到「待补」或「待审核」——永远不落「已准入」。**
 *
 * 为什么要有这一层（规则已经能报缺项了，为什么还要它）：
 * 规则逐 tag 看，每个字段单独落在档位区间内就算通过。但真实缺陷往往长在**组合**上：
 * 「浅表 深度 6cm + 帧率 24 + 无体位注释」每一项单看都合格，合起来却是取景错误；
 * 又如自由文本体位注释写「肝下缘可见」而申请单部位是「甲状腺」——这是语义冲突，
 * 字符串匹配判不了。这类判断只能交给模型，且必须交给模型。
 *
 * 分工（不要越界）：
 * - `rules.ts`：逐 tag 必填、区间、时窗。**只守门，不给结论**；参数越界在这里是
 *   advisory 而非阻断，因为它可能是正常取景，判它是模型的活。
 * - `prompts.ts` / `model-gateway.ts`：把规则层算好的事实喂给模型，拿回结构化草稿。
 * - 本模块（`engine.ts`）：**后处理**——把模型草稿与规则结果合成 `GateDecision`，
 *   去重、定级、决定下一步状态，并调状态机落库。
 *
 * 四条硬纪律：
 * 1. **模型输出永远只是草稿**。`GateDecision.nextState` 的类型是
 *    `Exclude<CaptureState, '已准入'>`，编译器就不允许把「已准入」写进这条路径；
 *    `applyGateDecision` 另有一道运行时闸。放行只能由组长点确认（`approveAdmission`）。
 * 2. **模型不可达 / 超时 / 结构不合规 → 降级为逐项缺项提示，且一律进「待审核」**，
 *    绝不因模型失灵而自动放行，也绝不静默改数据（降级会在结论里留一条可核对的 finding）。
 * 3. **不产出诊断与治疗建议**，只说「这次采集够不够格、下一步该做什么」。
 * 4. **患者可识别字段不进 prompt、不进审计 detail**：这里只传检查号与采集参数。
 */

import { createModelCallSink } from '../audit/model-call-log';
import type { GateConfig } from '../config';
import type { Db } from '../db/index';
import { GateDao, type DecisionSeverity } from '../db/dao';
import { getCaptureRecord } from '../domain/capture-record';
import { readState, markMissingItems, markPendingReview, type CaptureState, type TransitionResult } from '../domain/state-machine';
import type { AcquisitionParam, AcquisitionTag } from '../inbound/parsers/types';
import { defaultCalibrationTable, type CalibrationTable } from './calibration';
import {
  MODEL_OUTCOME_LABELS,
  ModelGateway as ModelGatewayImpl,
  type ModelCallMeta,
  type ModelCallSink,
  type ModelGateway,
} from './model-gateway';
import {
  evaluateRuleGate,
  type RuleGateInput,
  type RuleGateResult,
} from './rules';
import type {
  JudgeCaptureResult,
  SuggestRemediationResult,
} from './schema';

/* ── 结论结构（已迁至 postprocess.ts，此处转出以保持既有 import 路径可用） ── */

export {
  GATE_SEVERITIES,
  GATE_SEVERITY_LABELS,
  GATE_FINDING_LANES,
  GATE_LANE_LABELS,
  GATE_DROP_REASONS,
  GATE_DROP_REASON_LABELS,
  DEFAULT_POST_PROCESS_LIMITS,
  TRUNCATION_MARKER,
  postProcess,
  classifyModelReason,
  dedupeFindings,
  sortFindingsBySeverity,
  dropUnsupportedFindings,
  truncateText,
} from './postprocess';
import type { GateSeverity } from './postprocess';

export type {
  GateFindingLane,
  GateFindingSource,
  GateFinding,
  GateRemediation,
  GateEngineContext,
  EngineModelOutcome,
  GateDecision,
  GateDropReason,
  GateCleanupReport,
  DroppedFinding,
  LaneTruncation,
  PostProcessInput,
  PostProcessOptions,
  PostProcessLimits,
} from './postprocess';

/* ── 冲突消解与严重度分级（Task 29 · 从 conflict.ts 转出） ───────────────── */

export {
  GATE_CONFLICT_CLASSES,
  GATE_CONFLICT_LABELS,
  GATE_CONFLICT_POLICIES,
  GATE_AUTHORITY_LABELS,
  GATE_SEVERITY_ACTION_LABELS,
  GATE_SEVERITY_VISUALS,
  classifyConflict,
  resolveConflicts,
  severityVisualFor,
  stricterState,
  buildRuleEvidence,
  attributeModelEvidence,
  withEvidence,
} from './conflict';

export type {
  GateConflictClass,
  GateConflictPolicy,
  GateConflictAuthority,
  GateSeverityAction,
  GateForcedNextState,
  GateConflict,
  GateConflictResolution,
  GateEvidence,
  GateSeverityLane,
  GateSeverityVisual,
} from './conflict';

import { postProcess } from './postprocess';
import { templateRemediation } from './remediation-templates';
import type {
  EngineModelOutcome,
  GateDecision,
  GateEngineContext,
  GateRemediation,
  PostProcessInput,
} from './postprocess';
import {
  describeJudgeStability,
  isReleaseReferencePath,
  JUDGE_STABILITY_LABELS,
  verifyJudgeStability,
  type JudgeStabilityConfig,
  type JudgeStabilityReport,
} from './consistency';

// 判定链路上「判读稳不稳」这件事对调用方是可见的：看板要显示、审计要能复述。
export {
  describeJudgeStability,
  isReleaseReferencePath,
  JUDGE_STABILITY_LABELS,
  verifyJudgeStability,
};
export type { JudgeStabilityConfig, JudgeStabilityReport } from './consistency';

export interface DecideCaptureArgs {
  /** 规则层入参；检查号、部位、申请信息、参数矩阵都在这里 */
  readonly input: RuleGateInput;
  /** 不传则只走确定性路径（等价于模型未配置） */
  readonly gateway?: ModelGateway | null;
  readonly table?: CalibrationTable;
  /**
   * 给了就由引擎自建网关并把调用元数据挂到本条采集记录。
   * 传了 `gateway` 时本字段忽略——审计归属已在那个网关的构造里定好了。
   */
  readonly config?: GateConfig | null;
  /**
   * 落审计的库与记录归属；给了就把每次模型调用的元数据挂到这条采集记录上。
   * 审计只是可观测性，落库失败不阻断判定（由 sink 内部兜住并写 stderr）。
   */
  readonly audit?: {
    readonly db: Db;
    readonly recordId: number | null;
    /** 落审计失败的出口；默认写 stderr */
    readonly onError?: (err: unknown) => void;
  };
  /**
   * 判读一致性校验阈值（Task 31）：校验几次、补采几次、档位不一致算不算不稳定。
   * 不传即用 `DEFAULT_JUDGE_STABILITY_CONFIG`。配置不合法直接抛错，不静默取缺省。
   */
  readonly stability?: Partial<JudgeStabilityConfig> | null;
}

/**
 * 按判定记录装配模型网关：调用元数据挂到本条采集记录（飞检要看的那条时间线）。
 *
 * 为什么必须走这个工厂而不是让调用方自己 `new ModelGateway`：审计归属
 * （request_id ↔ 采集记录）是判定链路的**必备**部分，不是可选增强。各处自己 new
 * 就一定会有一处忘了挂，飞检时那条调用就查无实据。凭据仍从环境变量读的 `GateConfig`
 * 来，这里不碰也不落任何密钥。
 *
 * `captureId` 传空（尚未绑定检查号的预判场景）也能用，元数据先落库不带归属，
 * 绑定完成后由 `attachModelCallToRecord` 回填。
 */
export function createEngineGateway(options: {
  readonly config: ConstructorParameters<typeof ModelGatewayImpl>[0]['config'];
  readonly db: Db;
  readonly recordId: number | null;
  readonly onError?: (err: unknown) => void;
  readonly fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
}): ModelGateway {
  const onCall: ModelCallSink = createModelCallSink({
    db: options.db,
    recordId: options.recordId,
    ...(options.onError ? { onError: options.onError } : {}),
  });
  return new ModelGatewayImpl({
    config: options.config,
    onCall,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}

/** 判定链路里把一次模型调用的元数据摊平给审计看（只留口径，不留 prompt 原文）。 */
export function engineCallSummary(meta: ModelCallMeta): string {
  return [
    `template=${meta.templateId}`,
    `outcome=${MODEL_OUTCOME_LABELS[meta.outcome]}`,
    `request=${meta.requestId}`,
    `attempts=${meta.attempts}`,
  ].join(' ');
}

/* ── 上下文装配 ───────────────────────────────────────────────────────── */

/**
 * 把规则层入参整理成引擎上下文，并把规则门禁跑一遍。
 *
 * 注意这里**不做任何取值判断**：档位择取、区间比对、时窗核对都在 `rules.ts` 里，
 * 引擎只负责把事实按泳道归拢后交给模型。
 */
export function buildEngineContext(input: RuleGateInput): GateEngineContext {
  return {
    recordKey: input.recordKey,
    bodyPart: input.bodyPart ?? null,
    examType: input.examType ?? null,
    urgency: input.urgency ?? null,
    orderTime: input.orderTime ?? null,
    params: { ...input.params },
  };
}

/* ── 后处理：见 postprocess.ts ─────────────────────────────────────────── */

/**
 * 后处理本体已独立到 `postprocess.ts`（Task 28）：模型草稿在上看板之前要过
 * 去重、矛盾剔除、严重度排序、条数与长度上限四道收敛，且每一步都在
 * `GateDecision.cleanup` 里留账。`postProcess` 从 `./postprocess` 转出，
 * 既有 `engine.js` 的 import 路径保持可用。
 */

/* ── 引擎主入口 ───────────────────────────────────────────────────────── */

/**
 * 跑一次完整判定：规则门禁 → 模型跨字段组合判读 → 后处理成 GateDecision。
 *
 * 什么时候调整改建议：有缺项、有判读提示或走降级时才需要（技师要照着做）；
 * 干干净净的一次采集不再多花一次模型往返。
 */
export async function decideCapture(args: DecideCaptureArgs): Promise<GateDecision> {
  const context = buildEngineContext(args.input);
  const ruleResult = evaluateRuleGate(args.input, args.table ?? defaultCalibrationTable());
  // 网关来源有两条：调用方自建（测试替身、复用已建连接），或引擎按 config 自建并
  // 顺手挂上审计。两条都拿不到就是「模型未配置」，走确定性降级，不发任何请求。
  const gateway = args.gateway
    ?? (args.config !== null && args.config !== undefined && args.audit
      ? createEngineGateway({
        config: args.config,
        db: args.audit.db,
        recordId: args.audit.recordId,
        ...(args.audit.onError ? { onError: args.audit.onError } : {}),
      })
      : null);

  let judge: JudgeCaptureResult | null = null;
  let modelOutcome: EngineModelOutcome = 'skipped';
  if (gateway !== null) {
    const judged = await gateway.judgeCapture(ruleResult);
    modelOutcome = judged.ok ? 'ok' : judged.outcome;
    judge = judged.ok ? judged.value : null;
  }

  // 判读一致性校验（Task 31）：只在**放行参考路径**上做——规则层无缺项、模型确实
  // 判了。缺项已经阻断的批次重复调一次纯属烧钱，那张卡压根不会进放行队列。
  //
  // 放在 preliminary 之后：这条校验只为把「稳不稳」这条提示带进结论，不改变
  // 需不需要整改的判断，所以不参与 needsRemediation 的推导。
  let stability: JudgeStabilityReport | null = null;
  if (gateway !== null && isReleaseReferencePath({ ruleResult, modelOutcome })) {
    stability = await verifyJudgeStability({
      gateway,
      ruleResult,
      config: args.stability ?? null,
      baseline: judge,
    });
  }

  const preliminary = postProcess({
    ruleResult,
    context,
    judge,
    modelOutcome,
    remediation: null,
    remediationOutcome: 'skipped',
    stability,
  });

  // 「判读不稳定」这条提示**不**触发整改建议调用：它说的是结论不可靠，要组长去复核 /
  // 让技师重采，不是「缺了哪几项要补」。把它算进去会为一次不确定性检查多烧一次模型调用。
  const isStabilityFinding = (code: string): boolean =>
    code === 'GATE_STABILITY_UNSTABLE' || code === 'GATE_STABILITY_UNVERIFIED';
  const needsRemediation =
    preliminary.nextState === '待补'
    || preliminary.combinationFindings.some((f) => !isStabilityFinding(f.code))
    || preliminary.annotationFindings.length > 0;

  if (!needsRemediation) {
    return preliminary;
  }

  // 模板兜底（Task 33）：整改建议这一步**失败不等于没有下一步**。
  // 模型没配、超时、不可达、结构不合规——这四种情况下原本会把 remediation 留空，
  // 技师在看板看到的就是「没过，但不知道补什么」。夜班急诊模型最容易失灵，
  // 恰恰是最不能给空白的时候，所以一律落到 `templateRemediation` 的固定文案上。
  //
  // `remediationOutcome` 如实记模型侧真实结局（不是 'ok'），审计上仍看得见这次
  // 整改草稿是降级产物；`degraded` 另由 `modelOutcome` 决定，两条口径不混。
  if (gateway === null) {
    return withRemediation({
      ruleResult, context, judge, modelOutcome, stability,
      remediation: templateRemediation(ruleResult),
      remediationOutcome: 'not_configured',
    });
  }

  const suggested = await gateway.suggestRemediation(ruleResult);
  const remediationOutcome: EngineModelOutcome = suggested.ok ? 'ok' : suggested.outcome;
  const remediation: GateRemediation | null = suggested.ok
    ? {
      summary: suggested.value.summary,
      steps: suggested.value.steps,
      cautions: suggested.value.cautions,
    }
    : templateRemediation(ruleResult);

  return withRemediation({
    ruleResult, context, judge, modelOutcome, stability, remediation, remediationOutcome,
  });
}

/** 把整改草稿装回后处理走一遍——降级与正常两条出口共用同一套收敛与截断。 */
function withRemediation(args: {
  readonly ruleResult: RuleGateResult;
  readonly context: GateEngineContext;
  readonly judge: JudgeCaptureResult | null;
  readonly modelOutcome: EngineModelOutcome;
  readonly stability: JudgeStabilityReport | null;
  readonly remediation: GateRemediation | null;
  readonly remediationOutcome: EngineModelOutcome;
}): GateDecision {
  return postProcess({
    ruleResult: args.ruleResult,
    context: args.context,
    judge: args.judge,
    modelOutcome: args.modelOutcome,
    remediation: args.remediation,
    remediationOutcome: args.remediationOutcome,
    stability: args.stability,
  });
}

/* ── 落状态 ───────────────────────────────────────────────────────────── */

export interface ApplyArgs {
  readonly recordId: number;
  readonly actor: string;
}

/**
 * 引擎严重度 → 台账严重度。
 *
 * 这是**两套枚举的边界**：引擎层说 `blocking/advisory/clear`（规则门禁用语），
 * `gate_decision` 台账存 `阻断/提示/放行待确认`（业务可读中文，看板与飞检材料按这层显示）。
 * 转换只在这一处发生，别在页面或 API 层各翻一次。
 */
export function toDecisionSeverity(severity: GateSeverity): DecisionSeverity {
  switch (severity) {
    case 'blocking':
      return '阻断';
    case 'advisory':
      return '提示';
    default:
      return '放行待确认';
  }
}

export type ApplyOutcome =
  | { readonly applied: true; readonly decision: GateDecision; readonly transition: TransitionResult }
  | {
    readonly applied: false;
    readonly decision: GateDecision;
    readonly state: CaptureState;
    /** 已在目标状态（如重复判读），不算迁移，也不写审计 */
    readonly skippedBecause: 'already-in-state';
  };

/**
 * 把结论交给状态机落库：缺项 → 「待补」，无缺项 → 「待审核」。
 *
 * 这里**只经状态机**改状态（`markMissingItems` / `markPendingReview`），与人工确认那条
 * 路径共用同一套转移表与审计，不存在「引擎直接 UPDATE」的第二条路。
 * 「已准入」在本模块里没有出边：类型上 `nextState` 排除它，运行期再挡一道。
 */
export function applyGateDecision(db: Db, decision: GateDecision, args: ApplyArgs): ApplyOutcome {
  if ((decision.nextState as string) === '已准入') {
    throw new Error('[GATE_AUTO_APPROVE_BLOCKED] 判定引擎不得推进到「已准入」；放行只能由组长确认');
  }
  const current = readState(db, args.recordId);
  if (current === decision.nextState) {
    return { applied: false, decision, state: current, skippedBecause: 'already-in-state' };
  }

  const detail = {
    missing: decision.missing.map((f) => ({ code: f.code, label: f.label })),
    combination: decision.combinationFindings.map((f) => ({ code: f.code, severity: f.severity })),
    // 注释泳道额外留 message：判读当时看过的自由文本原文不落库（`positionNote` 只活在
    // 上下文里），message 里带的是**规则/模型在判定当时摘出来的命中片段与部位**，
    // 是事后能拿到的、最接近原文的一条可核对线索。没有它，看板详情只剩一个机器码，
    // 组长无从判断「到底哪儿对不上」。
    annotation: decision.annotationFindings.map((f) => ({ code: f.code, severity: f.severity, message: f.message })),
    severity: decision.severity,
    modelOutcome: decision.modelOutcome,
    degraded: decision.degraded,
    // 只记模型调用元数据的 request_id，不记 prompt 原文，也不记患者字段
    needHumanReview: true,
  };

  const transition = decision.nextState === '待补'
    ? markMissingItems(db, {
      recordId: args.recordId,
      actor: args.actor,
      reason: decision.summary,
      detail,
    })
    : markPendingReview(db, {
      recordId: args.recordId,
      actor: args.actor,
      detail,
    });

  // 判定历史单独落 `gate_decision`：状态机迁移表只存「转到哪、为什么」，缺项清单本身在
  // `detail_json` 里组长看不见；没有这一行，看板卡只能显示一个「待补」，技师要回传的
  // 到底是哪几项得回来翻审计原文。判定台账是组长复核与飞检取证的直接依据，故与迁移同事务落。
  GateDao.open(db).decisions.insert({
    recordId: args.recordId,
    missing: decision.missing.map((f) => ({ code: f.code, label: f.label })),
    combination: [
      ...decision.combinationFindings.map((f) => ({ code: f.code, severity: f.severity })),
      ...decision.annotationFindings.map((f) => ({ code: f.code, severity: f.severity, message: f.message })),
    ],
    remediation: decision.remediation,
    severity: toDecisionSeverity(decision.severity),
    needHumanReview: true,
    degraded: decision.degraded,
    degradeReason: decision.degraded ? `model:${decision.modelOutcome}` : null,
  });

  return { applied: true, decision, transition };
}

/* ── 判定入口（入站分派用） ───────────────────────────────────────────── */

export interface SyncJudgmentInput {
  readonly db: Db;
  readonly recordId: number;
  readonly examNo: string;
  readonly params?: Partial<Record<AcquisitionTag, AcquisitionParam>>;
}

/**
 * 同步判定入口：给 `dispatchInboundMessage` 的 `judgment` 钩子用。
 *
 * 钩子签名是**同步**的，不能在里面 await 模型，所以这一步只跑确定性规则门禁，
 * 立刻按「缺项 → 待补 / 无缺项 → 待审核」落状态——技师马上看到结论，不必等模型。
 * 模型判读由调用方另起异步流程走 `decideCapture`（见文件头「硬纪律 2」）。
 *
 * 注意这一步只落「待补 / 待审核」，**永远不含「已准入」**：判定通过也只是进审核队列。
 */
export function judgeCaptureSync(input: SyncJudgmentInput, table?: CalibrationTable): GateDecision {
  // 申请侧事实必须回读记录，不能留空：三键绑定刚把检查号与 OBR-7 采集时刻写回本行，
  // 部位/检查类型/危急级别/开单时间也在建记录时就落库了。留空会把每一条都算成
  // 「缺危急级别 + 缺开单时间 + 缺采集时间」，等于把判定引擎变成永远退回的橡皮章。
  const record = getCaptureRecord(input.db, input.recordId);
  const ruleInput: RuleGateInput = {
    recordKey: input.examNo,
    bodyPart: record?.bodyPart ?? null,
    examType: record?.examType ?? null,
    urgency: record?.urgency ?? null,
    orderTime: record?.orderTime ?? null,
    capturedAt: record?.capturedAt ?? null,
    params: input.params ?? {},
  };
  const decision = postProcess({
    ruleResult: evaluateRuleGate(ruleInput, table ?? defaultCalibrationTable()),
    context: buildEngineContext(ruleInput),
    judge: null,
    modelOutcome: 'skipped',
    remediation: null,
    remediationOutcome: 'skipped',
  });
  applyGateDecision(input.db, decision, { recordId: input.recordId, actor: 'gate-engine' });
  return decision;
}

/**
 * 把引擎接成入站分派的 `JudgmentHook`，替掉 `dispatch.ts` 里的占位实现。
 *
 * 为什么另包一层而不是让调用方直接调 `judgeCaptureSync`：入站钩子是**同步**的，
 * 且分派层约定「钩子返回什么都不改状态」（状态只由状态机推进）。这里把结论整理成
 * 一份可 JSON 序列化的回执交给分派层写审计 note，状态迁移仍由 `applyGateDecision`
 * 走状态机完成——两条路径共用同一套转移表与审计，不存在第二条改状态的路。
 *
 * 钩子抛错不会回滚已落的状态与绑定（见 `dispatch.ts`），因此这里只让**引擎自身**的
 * 逻辑错误冒出去；模型不可达不在这条路径上（同步钩子不调模型），不会冒错。
 */
export function createEngineJudgmentHook(
  options: { readonly table?: CalibrationTable; readonly actor?: string } = {},
): (input: { db: Db; recordId: number; examNo: string; params?: Partial<Record<AcquisitionTag, AcquisitionParam>> }) => unknown {
  const actor = options.actor ?? 'gate-engine';
  return (input) => {
    const decision = judgeCaptureSync(
      { db: input.db, recordId: input.recordId, examNo: input.examNo, params: input.params },
      options.table,
    );
    return {
      nextState: decision.nextState,
      severity: decision.severity,
      missingCount: decision.missing.length,
      summary: decision.summary,
      needHumanReview: decision.needHumanReview,
    };
  };
}