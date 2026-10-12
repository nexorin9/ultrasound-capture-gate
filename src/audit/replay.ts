/**
 * 审计事件模型与状态回放（飞检 / 内审语境下的「谁在何时放行」凭据）。
 *
 * ## 审计事件模型
 *
 * 一行 `audit_event` 就是一条不可变事实，字段口径（与 `db/schema.ts` 对齐）：
 *
 * | 字段 | 含义 | 谁在写 |
 * |------|------|--------|
 * | `from_state` | 迁移前状态；建记录时为 `null` | 状态机 `transition()` |
 * | `to_state` | 迁移后状态 | 同上 |
 * | `source` | 触发来源：`system` / `operator` / `integration` | 同上 |
 * | `actor` | 操作者（岗位账号或 `system`） | 同上 |
 * | `reason` | 人读理由（驳回必填） | 同上 |
 * | `reason_code` | 稳定原因码，可聚合 | 同上 |
 *
 * **事件分三类**（回放时靠它区分「状态动了」与「只是留了个说明」）：
 *
 * - `created`：建记录，`from_state = null` 且 `to_state` 非空（入站下达路径写）。
 * - `transition`：真实状态迁移，`from_state ≠ to_state`。
 * - `annotation`：**不推进状态**的留痕行，`from_state = to_state`（含两侧都 null），
 *   例如重复投递、拒收、判定入口异常、「回传命中在途记录」。
 *   这类行在回放时间线里保留（排查时它们才是关键），但不参与状态重建。
 *
 * ## 回放契约
 *
 * `replayTimeline()` 只按审计行重算状态，不读 `capture_record.status`；
 * `verifyReplay()` 再把重算结果与记录表当前态对账，两者不一致即抛
 * `AUDIT_REPLAY_MISMATCH`——审计链断了就当没断，是飞检里最不能接受的事。
 *
 * 连续性检查：每个 `created` / `transition` 事件的 `from_state` 必须等于
 * 上一个状态迁移留下的状态（首个 `created` 除外），否则报 `AUDIT_CHAIN_BROKEN`
 * 并指名断点，便于信息科定位到具体那一步。
 *
 * 隐私纪律：本模块不新增任何落库字段，回放输出只含检查号与状态，不含患者标识。
 */

import { listAuditEvents, readState, type AuditEntry } from '../domain/state-machine.js';
import { CAPTURE_STATES, isTransitionAllowed, type CaptureState } from '../db/schema.js';
import type { Db } from '../db/index.js';

/** 审计来源取值域（与 `state-machine.ts` 的 `source` 参数同一口径）。 */
export const AUDIT_SOURCES = ['system', 'operator', 'integration'] as const;
export type AuditSource = (typeof AUDIT_SOURCES)[number];

export const AUDIT_SOURCE_LABELS: Readonly<Record<AuditSource, string>> = {
  system: '系统自动',
  operator: '人工操作',
  integration: '接口入站',
};

const KNOWN_STATES: ReadonlySet<string> = new Set<string>(CAPTURE_STATES);

export type TimelineEventKind = 'created' | 'transition' | 'annotation';

/** 回放时间线上的一条事件（审计行 + 归类 + 已解析的 detail）。 */
export interface TimelineEvent {
  readonly seq: number;
  readonly auditId: number;
  readonly kind: TimelineEventKind;
  readonly action: string;
  readonly actor: string;
  readonly source: string;
  /** 来源中文说明（未知来源回落到字面值，不静默吞掉新来源） */
  readonly sourceLabel: string;
  readonly fromState: CaptureState | null;
  readonly toState: CaptureState | null;
  readonly reason: string | null;
  readonly reasonCode: string | null;
  readonly occurredAt: string;
  /** detail_json 解析结果；解析失败时为 null，不因此中断整条回放 */
  readonly detail: unknown;
  /** 相对整条时间线的耗时秒数（首行为 0），交接班看节奏用 */
  readonly elapsedSeconds: number;
}

export interface Timeline {
  readonly recordId: number;
  readonly events: readonly TimelineEvent[];
  /** 参与状态重建的事件（created + transition） */
  readonly transitions: readonly TimelineEvent[];
  readonly annotations: readonly TimelineEvent[];
  /** 按审计行重算出的当前态 */
  readonly replayedState: CaptureState | null;
}

export class AuditChainBrokenError extends Error {
  readonly code = 'AUDIT_CHAIN_BROKEN';

  constructor(
    readonly recordId: number,
    readonly expected: CaptureState | null,
    readonly found: string | null,
    readonly auditId: number,
  ) {
    super(
      `[AUDIT_CHAIN_BROKEN] 记录 ${recordId} 的审计链在事件 ${auditId} 处断开：期望前态「${expected ?? '（无）'}」，实际写的是「${found ?? '（无）'}」`,
    );
    this.name = 'AuditChainBrokenError';
  }
}

export class AuditReplayMismatchError extends Error {
  readonly code = 'AUDIT_REPLAY_MISMATCH';

  constructor(
    readonly recordId: number,
    readonly replayed: CaptureState | null,
    readonly persisted: CaptureState | null,
  ) {
    super(
      `[AUDIT_REPLAY_MISMATCH] 记录 ${recordId} 的审计回放结果「${replayed ?? '（无）'}」与记录表当前态「${persisted ?? '（无）'}」不一致`,
    );
    this.name = 'AuditReplayMismatchError';
  }
}

export class UnknownAuditStateError extends Error {
  readonly code = 'AUDIT_UNKNOWN_STATE';

  constructor(readonly value: string) {
    super(`[AUDIT_UNKNOWN_STATE] 审计行里的状态不在枚举内：${value}；合法值 ${CAPTURE_STATES.join(' / ')}`);
    this.name = 'UnknownAuditStateError';
  }
}

function normalizeState(value: string | null): CaptureState | null {
  if (value === null) return null;
  if (!KNOWN_STATES.has(value)) throw new UnknownAuditStateError(value);
  return value as CaptureState;
}

function sourceLabelOf(source: string): string {
  return AUDIT_SOURCE_LABELS[source as AuditSource] ?? source;
}

/** 归类：建记录 / 状态迁移 / 仅留痕。判据见文件头注释。 */
export function classifyAuditEvent(entry: AuditEntry): TimelineEventKind {
  if (entry.toState === null) return 'annotation';
  if (entry.fromState === null) return 'created';
  return entry.fromState === entry.toState ? 'annotation' : 'transition';
}

function parseDetail(detailJson: string | null): unknown {
  if (detailJson === null) return null;
  try {
    return JSON.parse(detailJson);
  } catch {
    // detail 是附加信息，坏掉不该让整条审计回放失败——保留原文标记出来即可。
    return { __unparsable: detailJson };
  }
}

/** 秒级时间差；时间戳格式异常时按 0 计，不让格式问题打断回放。 */
function secondsBetween(from: string, to: string): number {
  const a = Date.parse(from.replace(' ', 'T'));
  const b = Date.parse(to.replace(' ', 'T'));
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  const delta = Math.round((b - a) / 1000);
  return delta < 0 ? 0 : delta;
}

function toTimelineEvent(entry: AuditEntry, seq: number, firstAt: string): TimelineEvent {
  return {
    seq,
    auditId: entry.id,
    kind: classifyAuditEvent(entry),
    action: entry.action,
    actor: entry.actor,
    source: entry.source,
    sourceLabel: sourceLabelOf(entry.source),
    fromState: normalizeState(entry.fromState),
    toState: normalizeState(entry.toState),
    reason: entry.reason,
    reasonCode: entry.reasonCode,
    occurredAt: entry.createdAt,
    detail: parseDetail(entry.detailJson),
    elapsedSeconds: secondsBetween(firstAt, entry.createdAt),
  };
}

/**
 * 按采集记录回放完整时间线。
 *
 * 顺序以审计主键 `id` 为准（同库单写，id 严格单调），不使用 `created_at`——
 * 秒级时间戳在同秒内并发写入时不足以定序。
 */
export function replayTimeline(db: Db, recordId: number): Timeline {
  const entries = listAuditEvents(db, recordId);
  const firstAt = entries[0]?.createdAt ?? '';
  const events = entries.map((entry, index) => toTimelineEvent(entry, index + 1, firstAt));

  const transitions: TimelineEvent[] = [];
  const annotations: TimelineEvent[] = [];
  for (const event of events) {
    if (event.kind === 'annotation') annotations.push(event);
    else transitions.push(event);
  }

  const replayedState = reconstruct(transitions, recordId).state;
  return { recordId, events, transitions, annotations, replayedState };
}

/**
 * 按状态迁移事件重建当前态，并校验链的连续性与合法性。
 *
 * 连续性：每步的 `from_state` 必须是上一步留下的状态；首个事件必须是 `created`。
 * 合法性：重建过程每一步都过一遍 `isTransitionAllowed`，非法边直接报断链。
 */
export function reconstruct(
  transitions: readonly TimelineEvent[],
  recordId: number,
): { state: CaptureState | null; seen: boolean } {
  let state: CaptureState | null = null;
  let seen = false;

  for (const event of transitions) {
    if (event.kind === 'created') {
      if (seen) {
        throw new AuditChainBrokenError(recordId, state, event.fromState, event.auditId);
      }
      if (event.toState === null) {
        throw new AuditChainBrokenError(recordId, state, null, event.auditId);
      }
      state = event.toState;
      seen = true;
      continue;
    }

    if (!seen || event.fromState === null) {
      throw new AuditChainBrokenError(recordId, state, event.fromState, event.auditId);
    }
    if (event.fromState !== state) {
      throw new AuditChainBrokenError(recordId, state, event.fromState, event.auditId);
    }
    if (event.toState === null || !isTransitionAllowed(event.fromState, event.toState)) {
      throw new AuditChainBrokenError(recordId, state, event.toState, event.auditId);
    }
    state = event.toState;
  }

  return { state, seen };
}

export interface ReplayVerification {
  readonly recordId: number;
  readonly timeline: Timeline;
  /** 审计回放得到的当前态 */
  readonly replayedState: CaptureState | null;
  /** 记录表里的当前态 */
  readonly persistedState: CaptureState | null;
  /** 一致为 true；不一致时抛错，此处恒为 true */
  readonly consistent: true;
}

/**
 * 回放与记录表对账：审计重建的当前态必须等于 `capture_record.status`。
 * 不一致说明有绕过状态机的写入或审计被删，按飞检口径直接抛错而非降级。
 */
export function verifyReplay(db: Db, recordId: number): ReplayVerification {
  const timeline = replayTimeline(db, recordId);
  const persistedState = readState(db, recordId);
  if (timeline.replayedState !== persistedState) {
    throw new AuditReplayMismatchError(recordId, timeline.replayedState, persistedState);
  }
  return { recordId, timeline, replayedState: timeline.replayedState, persistedState, consistent: true };
}

/**
 * 人读时间线（交接班 / 迎检打印）。
 * 例：`1. 09:12:03 系统自动 · 接口入站 · 下达建单 — → 已下达`
 */
export function renderTimeline(timeline: Timeline): string {
  const lines: string[] = [];
  for (const event of timeline.events) {
    const clock = event.occurredAt.split(' ')[1] ?? event.occurredAt;
    const arrow =
      event.kind === 'annotation'
        ? '（仅留痕）'
        : `${event.fromState ?? '（无）'} → ${event.toState ?? '（无）'}`;
    const code = event.reasonCode === null ? '' : `［${event.reasonCode}］`;
    const reason = event.reason === null || event.reason === '' ? '' : `：${event.reason}`;
    lines.push(`${event.seq}. ${clock} ${event.actor} · ${event.sourceLabel} · ${event.action}${code} ${arrow}${reason}`);
  }
  return lines.join('\n');
}
