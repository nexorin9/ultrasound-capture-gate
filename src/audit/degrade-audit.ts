/**
 * 降级审计：把每次降级按原因码落进 `audit_event`，让「降级率」有据可查。
 *
 * 为什么单独一层：`degrade.ts` 负责产出判定，`audit/replay.ts` 负责回放时间线，两边都不该
 * 顺手多写一行审计——那样「谁在什么时候降级的」就散在多个调用点上，将来飞检一次回放，
 * 出现某条降级没有留痕就说不清了。本文件是**唯一**给降级写审计的地方。
 *
 * 两条硬约束：
 *   1. 一条降级判定可能命中多个原因码（模型超时 + 规则层不一致），**每个原因码各落一行**，
 *      这样按 reason_code 聚合时五个格子都是实的。
 *   2. 审计行**不带患者可识别字段**：只有记录键、原因码、落到的状态、提示条数、责任方和
 *      免责句。这张表是要能直接贴进工单的。
 */

import {
  DEGRADE_DISCLAIMER,
  degradeHintCount,
  judgementSourceOf,
  reasonCodesOf,
} from '../gate/degrade-catalog.js';
import { DEGRADE_REASON_LABELS, DEGRADE_REASON_OWNERS, type DegradeReasonCode } from '../gate/degrade.js';
import type { GateDecision } from '../gate/postprocess.js';

/** 降级审计的动作名，全局唯一；`audit_event.action` 上据此筛出降级行。 */
export const AUDIT_ACTION_DEGRADE = 'gate_degrade';

/** 审计 actor：降级由系统判定产生，不是某个人点的，故为固定系统账号。 */
export const AUDIT_ACTOR_DEGRADE = 'system:gate';

/** 落审计的降级行（已脱敏，可直接贴工单）。 */
export interface DegradeAuditRow {
  readonly recordId: number | null;
  readonly recordKey: string;
  readonly action: typeof AUDIT_ACTION_DEGRADE;
  readonly actor: typeof AUDIT_ACTOR_DEGRADE;
  readonly fromState: string | null;
  readonly toState: string;
  readonly reason: string;
  readonly reasonCode: DegradeReasonCode;
  readonly source: 'system';
  readonly detail: {
    readonly modelOutcome: string;
    readonly hintCount: number;
    readonly modelParticipated: false;
    readonly judgementSource: string;
    readonly owner: string;
    readonly disclaimer: string;
  };
}

/**
 * 判定 → 降级审计行（每个原因码一行）。
 *
 * 非降级判定返回空数组：调用方可以无条件 `for (const row of rows) dao.audit.append(...)`，
 * 不用在业务代码里再写一遍 `if (decision.degraded)`——那正是最容易漏掉留痕的地方。
 */
export function degradeAuditRows(args: {
  readonly decision: GateDecision;
  readonly recordId?: number | null;
}): DegradeAuditRow[] {
  const { decision, recordId = null } = args;
  if (!decision.degraded) return [];

  const codes = reasonCodesOf(decision);
  const hintCount = degradeHintCount(decision);
  const source = judgementSourceOf(decision);

  return codes.map((reasonCode) => ({
    recordId,
    recordKey: decision.recordKey,
    action: AUDIT_ACTION_DEGRADE,
    actor: AUDIT_ACTOR_DEGRADE,
    fromState: null,
    toState: decision.nextState as string,
    reason: DEGRADE_REASON_LABELS[reasonCode],
    reasonCode,
    source: 'system',
    detail: {
      modelOutcome: decision.modelOutcome,
      hintCount,
      modelParticipated: false,
      judgementSource: source,
      owner: DEGRADE_REASON_OWNERS[reasonCode],
      disclaimer: DEGRADE_DISCLAIMER,
    },
  }));
}

/** 审计落库所需的最小 DAO 形状，避免本文件绑死 `GateDao`（测试可用替身）。 */
export interface DegradeAuditSink {
  audit: {
    append: (args: {
      recordId: number | null;
      actor: string;
      action: string;
      fromState?: string | null;
      toState?: string | null;
      reason?: string | null;
      reasonCode?: string | null;
      source?: string;
      detail?: unknown;
    }) => number;
  };
}

/** 批量落库，返回写入的审计行 id；非降级判定返回空数组。 */
export function recordDegradeAudit(
  dao: DegradeAuditSink,
  args: { readonly decision: GateDecision; readonly recordId?: number | null },
): number[] {
  return degradeAuditRows(args).map((row) =>
    dao.audit.append({
      recordId: row.recordId,
      actor: row.actor,
      action: row.action,
      fromState: row.fromState,
      toState: row.toState,
      reason: row.reason,
      reasonCode: row.reasonCode,
      source: row.source,
      detail: row.detail,
    }),
  );
}

/** 审计页里的最小形状，用于从落库结果反算降级率。 */
export interface AuditRowLike {
  readonly reasonCode: string | null;
  readonly action: string;
}

export function isDegradeAuditRow(row: AuditRowLike): boolean {
  return row.action === AUDIT_ACTION_DEGRADE;
}