/**
 * 判定后处理（Task 28）：模型草稿 → 可核对的 `GateDecision`。
 *
 * 一句话：**模型原话不许上看板**。这一层是模型输出与业务状态之间的闸门，
 * 把「模型说了什么」收敛成「技师和组长要处理哪几件事、按什么顺序」。
 *
 * 为什么要单独一层（规则已经报过缺项了，为什么还要再洗一遍）：现场见过三种脏输出，
 * 每一种都会让看板上同一件事出现两行、或出现一条**根本站不住**的结论：
 * 1. **重复**：模型爱把规则已报的缺项用自己的话再叙述一遍（`RULE_MISSING_TAG`），
 *    同一 code 在看板上出现两行，技师会怀疑是不是真缺两次。
 * 2. **矛盾**：模型说「深度越界」，而规则层逐 tag 核过深度在区间内——此时该信谁？
 *    答案是信规则层。模型判读的定位是**跨字段组合**，逐 tag 事实的权威在 `rules.ts`。
 *    与规则层矛盾、或引用了一个规则层从未报出的 rule code，一律剔除并留痕。
 * 3. **无依据**：注释语义冲突的前提是**真有注释**；没有体位/标尺文本时，
 *    这条「语义冲突」是模型凭空造的，必须剔除。
 *
 * 再加两条硬约束：
 * - **上限**：模型可能一次吐 20 条。逐条写进审计 detail 会把看板撑破，长文本也会
 *   把卡片挤成一段墙。所以每条泳道有条数上限、单条 message 与整改建议各有长度上限，
 *   超限的**记进 `cleanup` 报告**而不是静默丢弃——丢掉也要让人知道丢了多少。
 * - **确定性**：同样的模型输出，后处理结果必须逐字一致（排序稳定、不含时间戳、
 *   不含随机数），否则基准回归与飞检复算都对不上。
 *
 * 边界：本模块**只做收敛，不做判断**。它不新增事实、不改规则层结论、
 * 也不产出诊断与治疗建议；`nextState` 在类型上就排除「已准入」，
 * 放行只能由组长确认（见 `engine.ts` 的 `applyGateDecision`）。
 */

import type { CaptureState } from '../domain/state-machine';
import type { AcquisitionParam, AcquisitionTag } from '../inbound/parsers/types';
import { resolveConflicts, ruleBlocks, stricterState, withEvidence, type GateConflict, type GateEvidence } from './conflict';
import { MODEL_OUTCOME_LABELS, type ModelOutcome } from './model-gateway';
import { RULE_REASON_CODES, type RuleGateResult } from './rules';
import type { JudgeCaptureResult, RemediationStep } from './schema';
import type { JudgeStabilityReport } from './consistency';

/* ── 结论结构 ─────────────────────────────────────────────────────────── */

/** 结论的严重度：阻断 / 不阻断但需人知道 / 齐备。 */
export const GATE_SEVERITIES = ['clear', 'advisory', 'blocking'] as const;
export type GateSeverity = (typeof GATE_SEVERITIES)[number];

export const GATE_SEVERITY_LABELS: Readonly<Record<GateSeverity, string>> = {
  clear: '齐备',
  advisory: '需人工看一眼',
  blocking: '有阻断项',
};

/**
 * 三条泳道。分泳道不是为了好看，而是因为它们在状态机前待遇不同：
 * - `missing`（缺项）：技师自己能补齐 → 直接落「待补」；
 * - `combination`（跨字段组合判读）：单看都合格、合起来是缺陷 → 需要人判断是否重采；
 * - `annotation`（自由文本注释语义一致/冲突）：机器给不出结论，只能给人看。
 */
export const GATE_FINDING_LANES = ['missing', 'combination', 'annotation'] as const;
export type GateFindingLane = (typeof GATE_FINDING_LANES)[number];

export const GATE_LANE_LABELS: Readonly<Record<GateFindingLane, string>> = {
  missing: '缺项',
  combination: '组合判读',
  annotation: '注释一致性',
};

export type GateFindingSource = 'rule' | 'model' | 'degraded';

export interface GateFinding {
  readonly lane: GateFindingLane;
  readonly source: GateFindingSource;
  /** 规则原因码（与 `RULE_REASON_CODES` 对齐）或模型自定义码，如 `COMBO_*` / `ANNOTATION_*` */
  readonly code: string;
  /** 面向技师的短标签：采集项名（标尺）或泳道名（组合判读） */
  readonly label: string;
  /**
   * 缺的是哪个采集 tag；模型条目与「缺危急级别」这类非 tag 缺项为 null（省略）。
   *
   * 存在的唯一理由：规则层对 6 个必填项报的是**同一个** `RULE_MISSING_TAG`，
   * 真正把它们区分开的是 tag。归并键要带 tag，「缺 3 项」才不会被并成「缺 1 项」。
   */
  readonly tag?: AcquisitionTag | null;
  readonly message: string;
  readonly severity: 'blocking' | 'advisory';
  /**
   * 触发这条结论的字段与取值（Task 29）。组长在卡片上直接核对，不用回头翻报文。
   * 模型条目认不出具体字段时为空数组且 `evidenceResolved: false`——
   * **宁可承认说不出依据，也不替模型编一个字段名**（见 `conflict.ts`）。
   */
  readonly evidence?: readonly GateEvidence[];
  readonly evidenceResolved?: boolean;
}

export interface GateRemediation {
  readonly summary: string;
  readonly steps: readonly RemediationStep[];
  readonly cautions: readonly string[];
}

/**
 * 送进模型前的输入上下文（部位 + 申请信息 + 参数矩阵）。
 *
 * 现在只装规则层已经算好的事实；`src/gate/context.ts` 后续会往这里补更丰富的申请侧
 * 上下文（申请单历史、科室档位说明），但**不允许**在这里塞患者可识别字段。
 */
export interface GateEngineContext {
  readonly recordKey: string;
  readonly bodyPart: string | null;
  readonly examType: string | null;
  readonly urgency: string | null;
  readonly orderTime: string | null;
  /** 参数矩阵：键为采集标签，值为工作站回传的原始 OBX 参数 */
  readonly params: Readonly<Partial<Record<AcquisitionTag, AcquisitionParam>>>;
}

/** 模型链路的整体结果：`skipped` = 没配网关，其余四个与网关 outcome 同名。 */
export type EngineModelOutcome = ModelOutcome | 'skipped';

/** 一张可核对的准入结论。`nextState` 不含「已准入」——这是类型层面的硬闸。 */
export interface GateDecision {
  readonly recordKey: string;
  readonly context: GateEngineContext;
  readonly ruleResult: RuleGateResult;
  readonly missing: readonly GateFinding[];
  readonly combinationFindings: readonly GateFinding[];
  readonly annotationFindings: readonly GateFinding[];
  /** 逐条给技师看的整改草稿；无整改需求或模型不可用时为 null */
  readonly remediation: GateRemediation | null;
  readonly modelOutcome: EngineModelOutcome;
  readonly remediationOutcome: EngineModelOutcome;
  /** 模型是否走了降级（未配置 / 超时 / 不可达 / 结构不合规） */
  readonly degraded: boolean;
  readonly severity: GateSeverity;
  /** 恒为 true：模型判读与判定通过**都要**组长确认，类型上写成字面量以免被误关掉 */
  readonly needHumanReview: true;
  /** 判定后要落的业务状态；类型上排除「已准入」 */
  readonly nextState: Exclude<CaptureState, '已准入'>;
  /** 一句话结论，直接给看板卡片用 */
  readonly summary: string;
  /**
   * 后处理账：去重 / 剔除 / 截断各丢了几条、丢的是什么理由。
   *
   * 为什么必须留在结论里：后处理**只做收敛、不改事实**，一旦收敛出错，
   * 现场要能回答「模型那句话为什么没在看板上」。没有这张账，收敛就成了黑箱。
   */
  readonly cleanup: GateCleanupReport;
  /**
   * 规则 ∪ 模型打架时的消解账（Task 29）：谁说了算、严重度怎么调、依据是哪些字段。
   * 没有冲突时为空数组——**降级（模型没判）不算冲突**，那属于 `degraded`。
   */
  readonly conflicts: readonly GateConflict[];
  /**
   * 判读一致性校验账（Task 31）：重复调用结论是否一致。
   *
   * 为 null 表示本次没做校验（未走放行参考路径，或显式关闭）——**null 不等于一致**，
   * 要看结论是否带 `GATE_STABILITY_UNSTABLE` / `GATE_STABILITY_UNVERIFIED` 提示。
   */
  readonly stability: JudgeStabilityReport | null;
}

/** 一条被后处理剔除的条目及其理由。code 原始大小写保留，便于回溯模型原话。 */
export interface DroppedFinding {
  readonly lane: GateFindingLane;
  readonly code: string;
  readonly reason: GateDropReason;
}

/** 剔除理由（不是「不好看」，是「站不住」）：每一种都能对着规则层核一遍。 */
export const GATE_DROP_REASONS = [
  /** code 为空：模型没给可归并的标识 */
  'empty_code',
  /** message 为空：只有码没有一句人话，看板上无从显示 */
  'empty_message',
  /** 复述了规则层**已经报过**的原因码：规则那条（含 tag）已在泳道里，不必再说一遍 */
  'already_reported_by_rule',
  /** 引用了规则层从未报出的 rule code：与规则层矛盾，逐 tag 事实以 rules.ts 为准 */
  'contradicts_rule_layer',
  /** 注释语义冲突，但本次采集根本没有体位/标尺文本：无依据 */
  'no_free_text_to_compare',
] as const;
export type GateDropReason = (typeof GATE_DROP_REASONS)[number];

export const GATE_DROP_REASON_LABELS: Readonly<Record<GateDropReason, string>> = {
  empty_code: '缺少可归并的原因码',
  empty_message: '只有原因码、没有一句能给人看的说明',
  already_reported_by_rule: '规则层已按逐项报过同一条原因码，模型复述不再另起一行',
  contradicts_rule_layer: '与规则层逐 tag 核验结果矛盾',
  no_free_text_to_compare: '本次采集没有可比较的体位/标尺文本',
};

/** 某条泳道因超上限被压掉的条数（只记数，不记内容——内容已按上限裁掉）。 */
export interface LaneTruncation {
  readonly lane: GateFindingLane;
  readonly droppedCount: number;
}

export interface GateCleanupReport {
  readonly dropped: readonly DroppedFinding[];
  readonly truncated: readonly LaneTruncation[];
  /** message / 整改建议被截断的总条数（与 `truncated` 不同：条目留着，只是文字变短） */
  readonly shortenedCount: number;
}

/* ── 上限与截断 ───────────────────────────────────────────────────────── */

/** 省略号标记；截断后一定带它，避免「静默变短」被误读成原文就这么长。 */
export const TRUNCATION_MARKER = '…';

export interface PostProcessLimits {
  /** 每条泳道最多保留多少条 finding */
  readonly maxFindingsPerLane: number;
  /** 单条 message 的最大字符数（超出即截断并带省略号） */
  readonly maxMessageLength: number;
  /** 整改建议最多保留多少条步骤 */
  readonly maxRemediationSteps: number;
  /** 整改建议最多保留多少条注意事项 */
  readonly maxCautions: number;
  /** 整改建议 summary 与单条步骤的最大字符数 */
  readonly maxRemediationTextLength: number;
}

/**
 * 默认上限的由来（都按看板一屏放得下 + 审计 detail 写得完来定，不是随手取的整数）：
 * - 每泳道 6 条：超过 6 条技师不会一条条看，等于没有分级；
 * - message 160 字：一屏两行半，看板上再长就没人看了；
 * - 整改 6 步 / 4 条注意：超过 6 步的重采建议说明本次采集要重做一遍，
 *   那就不该走「补齐重提」，该在结论里说清楚。
 */
export const DEFAULT_POST_PROCESS_LIMITS: PostProcessLimits = {
  maxFindingsPerLane: 6,
  maxMessageLength: 160,
  maxRemediationSteps: 6,
  maxCautions: 4,
  maxRemediationTextLength: 200,
};

function resolveLimits(options?: { readonly limits?: Partial<PostProcessLimits> }): PostProcessLimits {
  return { ...DEFAULT_POST_PROCESS_LIMITS, ...(options?.limits ?? {}) };
}

/** 按上限截断一串文字：超长则裁到 `limit - 1` 字并补省略号。 */
export function truncateText(text: string, limit: number): { readonly value: string; readonly truncated: boolean } {
  const flat = text.trim();
  if (limit <= 0) return { value: '', truncated: flat !== '' };
  if (flat.length <= limit) return { value: flat, truncated: false };
  if (limit === 1) return { value: TRUNCATION_MARKER, truncated: true };
  return { value: `${flat.slice(0, limit - 1)}${TRUNCATION_MARKER}`, truncated: true };
}

/* ── 去重 ─────────────────────────────────────────────────────────────── */

const RULE_CODE_SET: ReadonlySet<string> = new Set<string>(RULE_REASON_CODES);

/**
 * 归并键：同一泳道 + 同一原因码 + 同一个 tag 算同一件事。
 *
 * code 归一为大写去空格，避免大小写绕过去重。tag 进键是必需的：规则层对 6 个必填项
 * 报的是**同一个** `RULE_MISSING_TAG`，不把 tag 带进键，「缺 5 项」会被并成「缺 1 项」，
 * 技师照着补时根本不知道缺哪几项——这正是 `spec.md` §1 承诺的那一屏。
 */
function dedupeKey(finding: GateFinding): string {
  return `${finding.lane}:${finding.code.trim().toUpperCase()}:${finding.tag ?? ''}`;
}

/**
 * 同一泳道内按原因码去重；重复出现时**保留更严重的那条**（blocking 优先于 advisory），
 * 出列顺序取第一次出现的位置。
 *
 * 为什么保留更严重的：模型同一件事先说「提示」后说「不合格」时，结论应当跟着更严的
 * 走——宁可多让人看一眼，也不要把一条说成「要重采」的问题压成提示。
 */
export function dedupeFindings(findings: readonly GateFinding[]): GateFinding[] {
  const index = new Map<string, number>();
  const out: GateFinding[] = [];
  for (const finding of findings) {
    const key = dedupeKey(finding);
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, out.length);
      out.push(finding);
      continue;
    }
    // rank 越小越严重（blocking=0），所以「更严重」是 `<`，不是 `>`
    if (severityRank(finding.severity) < severityRank(out[at]!.severity)) {
      out[at] = finding;
    }
  }
  return out;
}

/* ── 排序 ─────────────────────────────────────────────────────────────── */

function severityRank(severity: GateFinding['severity']): number {
  return severity === 'blocking' ? 0 : 1;
}

/**
 * 按严重度排序：blocking 在前、advisory 在后；同级**保持入列顺序**。
 *
 * 刻意不做 code 字典序兜底——同级顺序本身就是信息（规则层缺项按 tag 出现顺序、
 * 模型条目按它的叙述顺序），重排会把「先说哪件」的信息抹掉。`Array.prototype.sort`
 * 在 V8 上是稳定排序，同输入必得同输出。
 */
export function sortFindingsBySeverity(findings: readonly GateFinding[]): GateFinding[] {
  return [...findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
}

/* ── 矛盾与无依据剔除 ─────────────────────────────────────────────────── */

/** 本次采集里是否有可供语义比较的自由文本（体位注释 / 标尺说明）。 */
function hasFreeText(context: GateEngineContext): boolean {
  const tags: readonly AcquisitionTag[] = ['POSITION', 'SCALE'];
  return tags.some((tag) => {
    const value = context.params[tag]?.value;
    return typeof value === 'string' && value.trim() !== '';
  });
}

/**
 * 剔除与规则层矛盾、或根本没有依据的模型条目。
 *
 * 三条判据，都是「可对着 `rules.ts` 与参数矩阵当场复核」的硬判据，不是启发式打分：
 * 1. code 为空 → 无法归并，也没有可追溯的标识；
 * 2. message 为空 → 看板上无从显示，也无法让人核对这条在说什么；
 * 3. code 属于规则目录（`RULE_*` 或 `RULE_REASON_CODES` 中的项）但**规则层这次没报**
 *    → 模型在复述一个规则层逐 tag 核过、判定为不存在的问题。逐 tag 事实以 `rules.ts`
 *    为准，这条与它矛盾，剔除；
 * 3'. code 属于规则目录且规则层**确实报过** → 模型只是在复述规则层已有的那条。
 *    规则那条带 tag（缺哪一项一目了然），模型这条不带，两条并排出现只会让看板上
 *    「缺 5 项」变成「缺 6 项」。所以也剔除，但理由要分开记：这条不是矛盾，是**重复**。
 *    两种理由分开，是为了现场能分清「模型说错了」和「模型说了一遍」；
 * 4. 注释语义类条目（`ANNOTATION_*` / `COMMENT_*`）但本次采集没有任何体位/标尺文本
 *    → 没有可比较的对象，「语义冲突」是凭空来的，剔除。
 *
 * 返回 `{ kept, dropped }`：**被剔的条目连同理由一起留在结论的 `cleanup` 账里**，
 * 现场要能回答「模型那句话去哪了」。
 */
export function dropUnsupportedFindings(args: {
  readonly findings: readonly GateFinding[];
  readonly ruleResult: RuleGateResult;
  readonly context: GateEngineContext;
}): { readonly kept: GateFinding[]; readonly dropped: DroppedFinding[] } {
  const { ruleResult, context } = args;
  const ruleCodes = new Set(ruleResult.reasonCodes);
  const freeText = hasFreeText(context);
  const kept: GateFinding[] = [];
  const dropped: DroppedFinding[] = [];

  for (const finding of args.findings) {
    const code = finding.code.trim();
    const message = finding.message.trim();
    // 规则层自己的条目不参与 3/3' 两条判据——它们是事实的源头，不是「复述」。
    const ruleCatalogCode = finding.source !== 'rule'
      && (code.toUpperCase().startsWith('RULE_') || RULE_CODE_SET.has(code.toUpperCase()));
    let reason: GateDropReason | null = null;
    if (code === '') reason = 'empty_code';
    else if (message === '') reason = 'empty_message';
    else if (ruleCatalogCode && !ruleCodes.has(code as never)) reason = 'contradicts_rule_layer';
    else if (ruleCatalogCode) reason = 'already_reported_by_rule';
    else if (!freeText && isAnnotationCode(code)) reason = 'no_free_text_to_compare';

    if (reason === null) kept.push(finding);
    else dropped.push({ lane: finding.lane, code, reason });
  }

  return { kept, dropped };
}

function isAnnotationCode(code: string): boolean {
  const upper = code.trim().toUpperCase();
  return upper.startsWith('ANNOTATION_') || upper.startsWith('COMMENT_');
}

/* ── 条数上限 ─────────────────────────────────────────────────────────── */

/** 逐泳道压到上限；溢出部分按同泳道内已保留的顺序截断，并记下丢了多少条。 */
function capLane(
  lane: GateFindingLane,
  findings: readonly GateFinding[],
  limit: number,
): { readonly kept: GateFinding[]; readonly truncation: LaneTruncation | null } {
  if (findings.length <= limit) return { kept: [...findings], truncation: null };
  return {
    kept: findings.slice(0, limit),
    truncation: { lane, droppedCount: findings.length - limit },
  };
}

/* ── 泳道归类 ─────────────────────────────────────────────────────────── */

/**
 * 把一条模型 reason 归到泳道。
 *
 * 归类靠 code 前缀，不靠 message 措辞——措辞是模型自由文本，前缀是我们给它的契约：
 * `RULE_*` 对齐规则目录（说明模型复述的是规则已知项，去重后按缺项记），
 * `ANNOTATION_*` / `COMMENT_*` 归注释语义泳道，其余归跨字段组合泳道。
 */
export function classifyModelReason(code: string): GateFindingLane {
  const upper = code.trim().toUpperCase();
  if (isAnnotationCode(upper)) return 'annotation';
  if (upper.startsWith('RULE_') || RULE_CODE_SET.has(upper)) return 'missing';
  return 'combination';
}

/* ── 主流程 ───────────────────────────────────────────────────────────── */

export interface PostProcessInput {
  readonly ruleResult: RuleGateResult;
  readonly context: GateEngineContext;
  /** 判读草稿；null 表示模型这轮没给出可用结论 */
  readonly judge: JudgeCaptureResult | null;
  readonly modelOutcome: EngineModelOutcome;
  readonly remediation: GateRemediation | null;
  readonly remediationOutcome: EngineModelOutcome;
  /**
   * 判读一致性校验报告（Task 31）。
   *
   * 刻意做成**可选**：没走放行参考路径的调用方压根没有第二份判读，也就没有可比的
   * 结论；`undefined` 与 `null` 同义，都按「本次未校验」处理。
   */
  readonly stability?: JudgeStabilityReport | null;
}

export interface PostProcessOptions {
  /** 覆盖上限（测试与基准回归用）；不传用 `DEFAULT_POST_PROCESS_LIMITS` */
  readonly limits?: Partial<PostProcessLimits>;
}

/** 模型 verdict → 该批次 finding 的严重度。 */
function severityForVerdict(verdict: JudgeCaptureResult['verdict']): 'blocking' | 'advisory' {
  // hold 是「有疑点，请人看」，pass 也允许带提醒——两者都不阻断。
  return verdict === 'fail' ? 'blocking' : 'advisory';
}

function ruleFindings(result: RuleGateResult): GateFinding[] {
  const missing = result.missing.map((item) => ({
    lane: 'missing' as const,
    source: 'rule' as const,
    code: item.code,
    label: item.tag === null ? item.label : `${item.label}（${item.tag}）`,
    tag: item.tag,
    message: item.message,
    severity: 'blocking' as const,
  }));
  // 组合缺陷归「组合」泳道，不混进缺项泳道：看板上「缺什么」与「哪里凑不像」
  // 是两件要分别去补的事，混在一起技师会照着「缺项」去找参数而不是去问机器预设。
  //
  // code 用 ruleId 而不是聚合的 COMBO_RULE_*：dedupeKey 是 lane:code:tag，
  // 十条规则共用一个码会被去重成一行，看板上就只剩「有一条组合有问题」。
  // 聚合口径由 hit.reasonCode 承担。
  const combo = result.comboFindings.map((hit) => ({
    lane: 'combination' as const,
    source: 'rule' as const,
    code: hit.ruleId,
    label: `采集组合：${hit.name}`,
    tag: null,
    message: hit.message,
    severity: hit.severity,
  }));
  return [...missing, ...combo];
}

/**
 * 组合判读的后处理：去噪、去重、定级、限长、冲突消解、决定下一步状态。
 *
 * 顺序是刻意的，**不能颠倒**：
 * 1. 先把规则缺项与模型条目汇成一条流；
 * 2. **去重**——模型常把规则已报的缺项再叙述一遍（`RULE_MISSING_TAG` 之类），
 *    同一 code 只留一条（更严的那条），避免看板上同一件事出现两行；
 * 3. **剔除矛盾与无依据条目**——与规则层逐 tag 事实冲突、或无对象可比的条目剔除留痕；
 * 4. **按严重度排序**（稳定排序，同输入必得同输出）；
 * 5. **限条数、限长度**——超限的记进 `cleanup` 账，不静默丢弃；
 * 6. **冲突消解（Task 29）**——规则与模型说法不一致时按 `conflict.ts` 的口径表定夺，
 *    含严重度上调与状态合成；必须在定级**之后**做：它调的就是严重度本身。
 * 7. 定严重度与下一步状态：`nextState` 只有「待补」「待审核」两个取值，**永不自动放行**。
 *
 * 每条 finding 的依据（触发字段与取值）在限条数**之后**才补：先裁条再附依据，
 * 免得给一条马上要被压掉的条目白算一遍。
 */
export function postProcess(input: PostProcessInput, options?: PostProcessOptions): GateDecision {
  const limits = resolveLimits(options);
  const { ruleResult, judge, modelOutcome } = input;

  const missing = ruleFindings(ruleResult);
  const combination: GateFinding[] = [];
  const annotation: GateFinding[] = [];
  let shortenedCount = 0;

  if (judge !== null) {
    const degraded = modelOutcome !== 'ok';
    // 降级时把模型 verdict 压平成 advisory：模型说的话不能当结论用。
    const severity = degraded ? 'advisory' : severityForVerdict(judge.verdict);
    for (const reason of judge.reasons) {
      const code = reason.code.trim();
      // 空 code 不在这里 continue：让它流到 dropUnsupportedFindings，记下 empty_code。
      // 这里悄悄 continue 就等于「丢掉但没人知道」，与本模块「不静默丢弃」的约定相反。
      const cut = truncateText(reason.message, limits.maxMessageLength);
      // 空 message 必被剔除，截断账不该给它记一笔——不然 cleanup 两处数字互相打架。
      if (cut.truncated && reason.message.trim() !== '') shortenedCount += 1;
      const lane = classifyModelReason(code);
      const finding: GateFinding = {
        lane,
        source: 'model',
        code,
        label: GATE_LANE_LABELS[lane],
        message: cut.value,
        severity,
      };
      if (lane === 'annotation') annotation.push(finding);
      else if (lane === 'missing') missing.push(finding);
      else combination.push(finding);
    }
  }

  const degraded = modelOutcome !== 'ok';
  if (degraded) {
    // 降级必须在结论里留痕：看板与审计都要能回答「这条为什么没有模型判读」。
    combination.push({
      lane: 'combination',
      source: 'degraded',
      code: 'GATE_MODEL_DEGRADED',
      label: GATE_LANE_LABELS.combination,
      message: `模型判读未参与（${MODEL_OUTCOME_LABELS[modelOutcome as ModelOutcome] ?? '未调用'}），本次按逐项缺项提示处理`,
      severity: 'advisory',
    });
  }

  // 判读一致性（Task 31）：不稳定 / 校验未做成，一律只升级、不放行。
  //
  // 两条稳定码刻意**不进** RULE_REASON_CODES：那会让 consistency 反向依赖本模块的
  // 运行时值，形成 import 环。校验路径的判定放在 consistency 里用 ruleBlocks 做。
  const stabilityReport: JudgeStabilityReport | null = input.stability ?? null;
  const stabilityForced =
    stabilityReport !== null
    && (stabilityReport.status === 'unstable' || stabilityReport.status === 'degraded');
  if (stabilityForced && stabilityReport !== null) {
    combination.push({
      lane: 'combination',
      source: stabilityReport.status === 'unstable' ? 'model' : 'degraded',
      code: stabilityReport.status === 'unstable' ? 'GATE_STABILITY_UNSTABLE' : 'GATE_STABILITY_UNVERIFIED',
      label: GATE_LANE_LABELS.combination,
      message: truncateText(stabilityReport.message, limits.maxMessageLength).value,
      severity: 'advisory',
    });
  }

  const modelBlocking = judge !== null
    && modelOutcome === 'ok'
    && judge.verdict === 'fail'
    && (combination.length > 0 || annotation.length > 0 || missing.length > 0);
  const blocks = ruleBlocks(ruleResult) || modelBlocking;

  // 去重 → 剔除矛盾/无依据 → 排序 → 限条数，逐泳道各做一遍。
  const dropped: DroppedFinding[] = [];
  const truncated: LaneTruncation[] = [];
  const lane = (name: GateFindingLane, source: readonly GateFinding[]): readonly GateFinding[] => {
    const { kept, dropped: gone } = dropUnsupportedFindings({
      findings: dedupeFindings(source),
      ruleResult,
      context: input.context,
    });
    dropped.push(...gone);
    const sorted = sortFindingsBySeverity(kept);
    const capped = capLane(name, sorted, limits.maxFindingsPerLane);
    if (capped.truncation !== null) truncated.push(capped.truncation);
    return capped.kept;
  };
  /** 给留下的每条结论补上触发字段与取值（Task 29 的可解释性）。 */
  const explain = (kept: readonly GateFinding[]): readonly GateFinding[] =>
    kept.map((finding) => withEvidence(finding, input.context));

  const missingLanes = explain(lane('missing', missing));
  const combinationLanes = explain(lane('combination', combination));
  const annotationLanes = explain(lane('annotation', annotation));

  const ruleNextState: Exclude<CaptureState, '已准入'> = blocks ? '待补' : '待审核';
  const advisoryCount = combinationLanes.filter((f) => f.severity === 'advisory').length
    + annotationLanes.filter((f) => f.severity === 'advisory').length
    + ruleResult.advisories.length;

  /** 冲突消解**之前**的严重度；消解可能把它从 clear 上调成 advisory。 */
  const severityBefore: GateSeverity = blocks ? 'blocking' : advisoryCount > 0 ? 'advisory' : 'clear';
  const resolution = resolveConflicts({
    ruleResult,
    judge,
    modelOutcome,
    severityBefore,
    ruleNextState,
    context: input.context,
  });
  const severityRaw: GateSeverity = resolution.severity;
  // 不稳定不许停在「齐备」：即使这条提示后面被去重/限条数裁掉，严重度也仍然抬起来。
  const severity: GateSeverity =
    stabilityForced && severityRaw === 'clear' ? 'advisory' : severityRaw;
  // 不稳定只升级、不放松：取更严的一侧（待补 早于 待审核），绝不让「待补」被放松成待审核。
  const nextState: Exclude<CaptureState, '已准入'> = stabilityForced
    ? stricterState(resolution.nextState, '待审核')
    : resolution.nextState;

  const remediation = input.remediation === null ? null : capRemediation(input.remediation, limits);

  return {
    recordKey: ruleResult.recordKey,
    context: input.context,
    ruleResult,
    missing: missingLanes,
    combinationFindings: combinationLanes,
    annotationFindings: annotationLanes,
    remediation,
    modelOutcome,
    remediationOutcome: input.remediationOutcome,
    degraded,
    severity,
    needHumanReview: true,
    nextState,
    summary: summarize(missingLanes, combinationLanes, annotationLanes, nextState, advisoryCount, limits),
    cleanup: { dropped, truncated, shortenedCount },
    conflicts: resolution.conflicts,
    stability: stabilityReport,
  };
}

/** 整改建议限长：步骤与注意事项按上限裁，单条文字超限则截断。 */
function capRemediation(
  remediation: GateRemediation,
  limits: PostProcessLimits,
): GateRemediation {
  const steps: RemediationStep[] = [];
  for (const step of remediation.steps.slice(0, limits.maxRemediationSteps)) {
    // action 是技师照做的动作、expect 是「做完怎么确认」，两者都要看，都可能超长。
    steps.push({
      ...step,
      action: truncateText(step.action, limits.maxRemediationTextLength).value,
      expect: truncateText(step.expect, limits.maxRemediationTextLength).value,
    });
  }
  return {
    summary: truncateText(remediation.summary, limits.maxRemediationTextLength).value,
    steps,
    cautions: remediation.cautions
      .slice(0, limits.maxCautions)
      .map((caution) => truncateText(caution, limits.maxMessageLength).value),
  };
}

function summarize(
  missing: readonly GateFinding[],
  combination: readonly GateFinding[],
  annotation: readonly GateFinding[],
  nextState: Exclude<CaptureState, '已准入'>,
  advisoryCount: number,
  limits: PostProcessLimits,
): string {
  const labels = missing.map((f) => f.label).join('、');
  const text = nextState === '待补'
    ? (() => {
      const head = missing.length > 0 ? `缺 ${missing.length} 项（${labels}）` : '采集项齐全但组合判读不通过';
      const tail = combination.length + annotation.length > 0
        ? `，另有 ${combination.length + annotation.length} 条判读提示`
        : '';
      return `${head}${tail}；补齐后重提，无需重开申请`;
    })()
    : advisoryCount > 0
      ? '缺项齐备，有需人工确认的判读提示，转组长审核'
      : '缺项齐备且无判读提示，转组长审核';
  // summary 会直接印在看板卡片上，同样限长（缺项多时那句「缺 N 项（…）」最长）
  return truncateText(text, Math.max(limits.maxMessageLength, 60)).value;
}
