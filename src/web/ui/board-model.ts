/**
 * 看板数据层：把 HTTP 接口拿到的队列卡片、判定结论、回写失败条目**归并成三条泳道**。
 *
 * 与 `src/view/*-present.ts` 同规矩：**纯函数出模型，渲染层只负责把模型画成字符串**，
 * 不在这里碰 DOM、也不发请求。好处是三泳道的归并规则能被单测直接断言——
 * 「待补进技师泳道、待审核进组长泳道」这种事，测页面字符串会又慢又脆。
 *
 * 三条泳道的划分对应三个岗位的一次交接，不是三个技术分组：
 * - **技师待补**：状态「待补」「已驳回」，卡上给缺项 + 整改草稿（草稿只给动作，不给诊断建议）；
 * - **组长待审核**：状态「待审核」，卡上给原始参数矩阵 + 判读理由 + 确认/驳回入口；
 * - **出站回写**：已准入但 PACS 未写入的条目，卡上必须写清「业务状态没回退」。
 *
 * 未落泳道的状态（「已下达」「采集中」「已准入且已写入」）不进卡片列表，只进页头计数，
 * 免得组长在一堆在途记录里找自己要点的两条。
 */

import { severityVisualFor, type GateSeverityVisual } from '../../gate/conflict.js';
import type { GateSeverity } from '../../gate/postprocess.js';
import type { DecisionSeverity, GateDecisionRow } from '../../db/dao.js';
import type { QueueCard } from '../api.js';
import { DEGRADE_CONFIRM_HINT } from '../../view/degrade-present.js';
import type { WritebackFailureCard } from '../../view/writeback-failure-present.js';

/** 判定条目（落库后是 JSON 文本，这里还原成看板用的行）。 */
export interface BoardFindingRow {
  readonly code: string;
  readonly label: string;
  readonly message: string;
  readonly severity: 'blocking' | 'advisory';
}

export interface BoardRemediationStep {
  readonly order: number;
  readonly action: string;
  readonly expect: string;
}

export interface BoardRemediation {
  readonly summary: string;
  readonly steps: readonly BoardRemediationStep[];
  readonly cautions: readonly string[];
}

export interface BoardDecisionView {
  readonly severity: GateSeverityVisual;
  readonly degraded: boolean;
  /** 落库后的降级原因码；空串表示无降级原因明细 */
  readonly degradeReason: string;
  readonly needHumanReview: boolean;
  /** 缺项行：技师泳道直接显示 */
  readonly missing: readonly BoardFindingRow[];
  /** 判读理由（组合/标注类）：组长泳道显示「为什么这么判」 */
  readonly reasons: readonly BoardFindingRow[];
  /** 整改草稿：技师泳道显示「照着做哪几步」 */
  readonly remediation: BoardRemediation | null;
}

export interface BoardBaseCard {
  readonly card: QueueCard;
  readonly examNo: string;
  /** 患者标识掩码——**看板唯一的患者字段**，出参纪律不允许出现明文 */
  readonly patientIdMasked: string;
  readonly bodyPart: string | null;
  readonly examType: string | null;
  readonly urgency: string | null;
  readonly status: QueueCard['status'];
  readonly capturedAt: string | null;
  readonly updatedAt: string;
}

export interface TechnicianCardModel extends BoardBaseCard {
  readonly decision: BoardDecisionView | null;
}

export interface LeaderCardModel extends BoardBaseCard {
  readonly decision: BoardDecisionView | null;
  /** 确认入口是否可用：待审核且未降级到不可判读 */
  readonly canConfirm: boolean;
  /** 驳回必须填理由——接口对空理由返 `API_REASON_REQUIRED`，页面必须先拦一道 */
  readonly rejectRequiresReason: true;
  readonly confirmHint: string;
}

export interface WritebackCardModel {
  readonly card: WritebackFailureCard;
  /** 是否能在队列列表里定位到对应采集记录（用于点开详情） */
  readonly recordId: number | null;
}

export type BoardLaneKey = 'technician' | 'leader' | 'writeback';

export interface BoardLane<T> {
  readonly key: BoardLaneKey;
  readonly title: string;
  readonly subtitle: string;
  /** 空态提示：泳道无卡时画在栏内，页头与空态不各写一句 */
  readonly empty: string;
  readonly items: readonly T[];
}

export interface BoardCounts {
  readonly technician: number;
  readonly leader: number;
  readonly writeback: number;
  /** 在途/已完成，不进泳道，只做页头计数 */
  readonly inflight: number;
  readonly admitted: number;
  readonly total: number;
}

export interface BoardModel {
  readonly generatedAt: string;
  readonly lanes: {
    readonly technician: BoardLane<TechnicianCardModel>;
    readonly leader: BoardLane<LeaderCardModel>;
    readonly writeback: BoardLane<WritebackCardModel>;
  };
  readonly counts: BoardCounts;
  /** 三条泳道都空时的首屏空态提示 */
  readonly isEmpty: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function findingRows(raw: unknown): BoardFindingRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: BoardFindingRow[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const label = str(rec.label);
    const message = str(rec.message);
    if (label === '' && message === '') continue;
    rows.push({
      code: str(rec.code) || 'RULE_UNKNOWN',
      label: label === '' ? '未标注项' : label,
      message,
      severity: rec.severity === 'advisory' ? 'advisory' : 'blocking',
    });
  }
  return rows;
}

function remediationOf(raw: unknown): BoardRemediation | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const steps: BoardRemediationStep[] = Array.isArray(rec.steps)
    ? rec.steps.flatMap((item): BoardRemediationStep[] => {
        const s = asRecord(item);
        if (s === null) return [];
        const action = str(s.action);
        if (action === '') return [];
        return [{ order: typeof s.order === 'number' ? s.order : 0, action, expect: str(s.expect) }];
      }).sort((a, b) => a.order - b.order)
    : [];
  const summary = str(rec.summary);
  const cautions = Array.isArray(rec.cautions) ? rec.cautions.map(str).filter((c: string) => c !== '') : [];
  if (summary === '' && steps.length === 0) return null;
  return { summary, steps, cautions };
}

/**
 * 落库口径 → gate 层色值口径。
 *
 * 两套档位**不是重名而是不同维度**：`DECISION_SEVERITIES` 是数据库里的中文判定档
 * （阻断／提示／放行待确认），`GateSeverity` 是视觉层的英文档（blocking/advisory/clear）。
 * 颜色必须取自 gate 层的 `GATE_SEVERITY_VISUALS`（导出台账、飞检材料与看板共用一份），
 * 所以这里只做一次显式对应，不让看板自己挑颜色。
 */
export const DECISION_SEVERITY_GATE: Readonly<Record<DecisionSeverity, GateSeverity>> = {
  阻断: 'blocking',
  提示: 'advisory',
  放行待确认: 'clear',
};

/** 把接口回的 `latestDecision` 摊平成看板模型；未判定时给 null（不编造成有结论）。 */
export function toBoardDecision(decision: GateDecisionRow | null | undefined): BoardDecisionView | null {
  if (decision === null || decision === undefined) return null;
  return {
    severity: severityVisualFor(DECISION_SEVERITY_GATE[decision.severity]),
    degraded: decision.degraded,
    degradeReason: decision.degradeReason ?? '',
    needHumanReview: decision.needHumanReview,
    missing: findingRows(decision.missing),
    reasons: findingRows(decision.combination),
    remediation: remediationOf(decision.remediation),
  };
}

function baseCard(card: QueueCard): BoardBaseCard {
  return {
    card,
    examNo: card.examNo,
    patientIdMasked: card.patientIdMasked,
    bodyPart: card.bodyPart,
    examType: card.examType,
    urgency: card.urgency,
    status: card.status,
    capturedAt: card.capturedAt,
    updatedAt: card.updatedAt,
  };
}

/** 泳道标题与副标题写死在模型里，页头与空态用同一份文案，不各写一句。 */
export const BOARD_LANE_COPY: Readonly<Record<BoardLaneKey, { readonly title: string; readonly subtitle: string; readonly empty: string }>> = {
  technician: {
    title: '技师待补',
    subtitle: '缺项与判读提示都在卡上，照整改草稿补录后重提',
    empty: '当前没有待补记录：技师侧补录队列已清空。',
  },
  leader: {
    title: '组长待审核',
    subtitle: '逐条看参数矩阵与判读理由后再确认；驳回必须写理由',
    empty: '当前没有待审核记录：等待技师重提采集结果。',
  },
  writeback: {
    title: '出站回写',
    subtitle: '已准入但 PACS 尚未写入；业务状态不回退，由队列重试或人工重放',
    empty: '当前没有待处理回写：已准入记录均已写入 PACS。',
  },
};

export interface BuildBoardInput {
  readonly cards: readonly QueueCard[];
  /** recordId → 最新判定；没有判定的记录给 null */
  readonly decisions: ReadonlyMap<number, GateDecisionRow | null>;
  readonly writebacks: readonly WritebackCardModel[];
  readonly generatedAt: string;
}

/** 三泳道归并。排序规则：阻断在前、同档按更新时间倒序——最该处理的浮到最上面。 */
export function buildBoardModel(input: BuildBoardInput): BoardModel {
  const technician: TechnicianCardModel[] = [];
  const leader: LeaderCardModel[] = [];
  let inflight = 0;
  let admitted = 0;

  for (const card of input.cards) {
    const decision = input.decisions.get(card.id) ?? null;
    const base = baseCard(card);
    if (card.status === '待补' || card.status === '已驳回') {
      technician.push({ ...base, decision: toBoardDecision(decision) });
      continue;
    }
    if (card.status === '待审核') {
      const view = toBoardDecision(decision);
      leader.push({
        ...base,
        decision: view,
        // 模型不可达而判定已降级时仍允许确认：确认的是**人的判断**，不是模型结论。
        canConfirm: view === null ? false : true,
        rejectRequiresReason: true,
        confirmHint:
          view !== null && view.degraded
            ? DEGRADE_CONFIRM_HINT
            : '确认即准入并触发 PACS 回写；驳回请写明理由，技师会按理由补录。',
      });
      continue;
    }
    if (card.status === '已准入') admitted += 1;
    else inflight += 1;
  }

  const byBlockingFirst = <T extends BoardBaseCard & { readonly decision: BoardDecisionView | null }>(a: T, b: T): number => {
    const rank = (d: BoardDecisionView | null): number => (d === null ? 1 : d.severity.severity === 'blocking' ? 0 : d.severity.severity === 'advisory' ? 1 : 2);
    const diff = rank(a.decision) - rank(b.decision);
    return diff !== 0 ? diff : b.updatedAt.localeCompare(a.updatedAt);
  };

  technician.sort(byBlockingFirst);
  leader.sort(byBlockingFirst);

  const lanes: BoardModel['lanes'] = {
    technician: { key: 'technician', ...BOARD_LANE_COPY.technician, items: technician },
    leader: { key: 'leader', ...BOARD_LANE_COPY.leader, items: leader },
    writeback: { key: 'writeback', ...BOARD_LANE_COPY.writeback, items: [...input.writebacks] },
  };

  const counts: BoardCounts = {
    technician: technician.length,
    leader: leader.length,
    writeback: input.writebacks.length,
    inflight,
    admitted,
    total: input.cards.length,
  };

  return {
    generatedAt: input.generatedAt,
    lanes,
    counts,
    isEmpty: technician.length === 0 && leader.length === 0 && input.writebacks.length === 0,
  };
}