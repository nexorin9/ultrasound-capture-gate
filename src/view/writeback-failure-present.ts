/**
 * 看板「回写卡」的呈现模型：把一条待回写队列条目画成信息科看得懂、也看不出误会的卡片。
 *
 * 与 `degrade-present.ts` 同层同规矩——**纯函数出模型，不依赖任何前端框架**，
 * 看板页面（任务 12/43/44）与交接班导出（任务 41）共用同一份渲染，避免两边说法不一致。
 *
 * 卡片要说清三件事，缺一件就会误导：
 * 1. 这次回写**没成功**，卡上不许出现「已回写」字样；
 * 2. 但**业务状态没有回退**——记录仍是「已准入」，出站失败不篡改它；
 * 3. 下一步找谁、做什么。
 */

import {
  classifyOutboundFailure,
  httpStatusFromReason,
  type FailureCategory,
  type FailureClassification,
} from '../outbound/failure-catalog.js';
import { WRITEBACK_STATE_LABELS, type WritebackQueueEntry } from '../outbound/writeback-queue.js';

/** 卡片徽标配色：红=要人处理，橙=可自动重试，灰=本地拦下的配置问题。 */
export interface WritebackFailureTint {
  readonly bg: string;
  readonly fg: string;
  readonly border: string;
}

/** 回写卡渲染模型。字段全是标量或字符串数组，页面直接取用即可。 */
export interface WritebackFailureCard {
  /** 卡头标题：检查号 + 资源类型（不含患者可识别字段） */
  readonly title: string;
  readonly examNo: string;
  readonly resourceType: WritebackQueueEntry['resourceType'];
  readonly idempotencyKey: string;
  /** 队列状态中文（「待重试」/「需人工处理」），不是业务状态 */
  readonly queueStateLabel: string;
  /** 失败类别徽标文案，如「凭据无效或权限不足」 */
  readonly categoryLabel: string;
  readonly category: FailureCategory;
  readonly owner: string;
  readonly tint: WritebackFailureTint;
  /** 一句话结论：发生了什么 + 是否需要人工 */
  readonly summary: string;
  /** 逐条可执行指引 */
  readonly guidance: readonly string[];
  /** 退避与重试说明（可自动重试时才有） */
  readonly retryAdvice: string | null;
  /** 必须出现的状态说明：出站失败不改业务状态 */
  readonly stateNote: string;
  /** 归类依据（错误码 / HTTP 状态），供信息科排查 */
  readonly basis: string;
  readonly retriable: boolean;
}

/**
 * 业务状态说明固定文案。出站失败**从不**把已准入改回去，也**从不**把未成功的条目报成写入成功。
 *
 * 措辞上刻意避开「已回写」三字：本文件开头的纪律是失败卡上任何路径都不得出现该词，
 * 而写成「也不会伪造成已回写」等于把这三个字又端上卡面——读者扫一眼队列标签就可能误读，
 * 守自己的规矩比把免责声明写全更重要。前半句「记录状态保持「已准入」不变」才是给组长看的重点。
 */
export const WRITEBACK_STATE_NOTE =
  '记录状态保持「已准入」不变：出站失败不回退业务状态，未成功的条目也不会被报成写入成功。';

const TINTS: Readonly<Record<FailureCategory, WritebackFailureTint>> = {
  credential_invalid: { bg: '#fdecea', fg: '#a4262c', border: '#f3b7b5' },
  resource_not_found: { bg: '#fdecea', fg: '#a4262c', border: '#f3b7b5' },
  conflict: { bg: '#fdecea', fg: '#a4262c', border: '#f3b7b5' },
  server_error: { bg: '#fff4e5', fg: '#8a5300', border: '#f5d5a8' },
  network_unreachable: { bg: '#fff4e5', fg: '#8a5300', border: '#f5d5a8' },
  local_validation: { bg: '#f2f2f2', fg: '#4a4a4a', border: '#d9d9d9' },
};

function retryAdviceFor(entry: WritebackQueueEntry, cls: FailureClassification): string | null {
  if (!cls.retriable) return null;
  const attemptText = `已尝试 ${entry.attempts} 次（上限 ${entry.maxAttempts}）`;
  if (entry.state === 'manual_required') {
    return `${attemptText}，已达上限，转「需人工处理」；请按指引处理后由信息科人工重放，不会丢数据。`;
  }
  return `${attemptText}，队列将于 ${entry.nextAttemptAt} 按退避策略自动再试，一线无需手工干预。`;
}

/** 把一条队列条目渲染成回写卡。 */
export function presentWritebackFailure(
  entry: WritebackQueueEntry,
): WritebackFailureCard {
  const cls = classifyOutboundFailure({
    code: entry.lastErrorCode,
    httpStatus: httpStatusFromReason(entry.reason),
    detail: entry.reason,
  });
  const summary = cls.retriable
    ? `${entry.resourceType} 回写未成功（${cls.label}），可自动重试。`
    : `${entry.resourceType} 回写未成功（${cls.label}），须人工处理。`;

  return {
    title: `回写未成功 · ${entry.examNo} · ${entry.resourceType}`,
    examNo: entry.examNo,
    resourceType: entry.resourceType,
    idempotencyKey: entry.idempotencyKey,
    queueStateLabel: WRITEBACK_STATE_LABELS[entry.state],
    categoryLabel: cls.label,
    category: cls.category,
    owner: cls.owner,
    tint: TINTS[cls.category],
    summary,
    guidance: cls.guidance,
    retryAdvice: retryAdviceFor(entry, cls),
    stateNote: WRITEBACK_STATE_NOTE,
    basis: cls.basis,
    retriable: cls.retriable,
  };
}

/** 批量渲染：按「要人处理的排前面、可重试的排后面」，同组内保持入队顺序。 */
export function presentWritebackFailures(
  entries: readonly WritebackQueueEntry[],
): WritebackFailureCard[] {
  return entries
    .map(presentWritebackFailure)
    // retriable=false（要人处理）= 0，排前面；同组内保持入队顺序（sort 稳定）。
    .sort((a, b) => Number(a.retriable) - Number(b.retriable));
}

/** 单行摘要，供看板列表行与交接班导出引用（一行说清类别 + 谁处理）。 */
export function summarizeWritebackFailure(entry: WritebackQueueEntry): string {
  const card = presentWritebackFailure(entry);
  return `${WRITEBACK_STATE_LABELS[entry.state]}｜${card.categoryLabel}｜找${card.owner}｜${card.stateNote}`;
}
