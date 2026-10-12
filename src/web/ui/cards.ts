/**
 * 三种卡片的渲染：**纯函数出 HTML 字符串**，不依赖任何前端框架。
 *
 * 为什么用字符串而不是 DOM API：超声科工位机常年只有内网，装不上 jsdom/react 时页面
 * 仍然要能出图；而且字符串能被单测逐字断言——「驳回按钮旁必须写着必须填理由」
 * 这类要求，用快照断言比用 DOM 查询更好维护。
 *
 * 三张卡各有硬约束，页面组装时不能省：
 * - **技师卡**：只给缺项与整改草稿，**不给任何诊断或治疗建议**；草稿是「照着做哪几步」。
 * - **组长卡**：必须能一眼看到原始参数矩阵与判读理由；驳回**必须**填理由（接口对空理由
 *   返回 `API_REASON_REQUIRED` 且不落库），确认入口在无判定时禁用。
 * - **回写卡**：复用 `presentWritebackFailures` 的模型，卡上必须带「业务状态未回退」说明，
 *   且**任何路径都不得出现「已回写」字样**。
 *
 * 页面唯一允许出现的患者字段是 `patientIdMasked`（掩码）；这里对所有插入文本做转义。
 */

import { degradeBadgeFromCodes } from '../../view/degrade-present.js';
import { BOARD_THEME } from './theme.js';
import type { BoardFindingRow, BoardRemediation, LeaderCardModel, TechnicianCardModel, WritebackCardModel } from './board-model.js';

/** HTML 文本转义。卡上文案可能含 `&`、`<`、引号（设备型号、部位自由文本），不转义会破版。 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function e(input: string | null | undefined): string {
  return escapeHtml(input ?? '');
}

/** 时间只显示到分：判读屏上秒级精度没有意义，反而挤掉证据行。 */
export function formatClock(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function chip(text: string, tint: { fg: string; bg: string; border: string }): string {
  return `<span class="chip" style="color:${tint.fg};background:${tint.bg};border-color:${tint.border}">${e(text)}</span>`;
}

/** 卡头：检查号 + 掩码患者标识 + 部位/类型 + 严重度徽标。三个岗位看同一份基础信息。 */
function cardHeader(input: { examNo: string; patientIdMasked: string; bodyPart: string | null; examType: string | null; urgency: string | null; status: string }): string {
  const parts = [
    input.bodyPart !== null && input.bodyPart !== '' ? e(input.bodyPart) : '部位未填',
    input.examType !== null && input.examType !== '' ? e(input.examType) : '类型未填',
    input.urgency !== null && input.urgency !== '' ? `加急：${e(input.urgency)}` : null,
  ].filter((x): x is string => x !== null);
  return [
    '<header class="card-head">',
    `<span class="exam-no">${e(input.examNo)}</span>`,
    `<span class="patient" title="仅掩码，明文不出接口">${e(input.patientIdMasked)}</span>`,
    `<span class="meta">${parts.join(' · ')}</span>`,
    chip(input.status, { fg: BOARD_THEME.colors.textSecondary, bg: BOARD_THEME.colors.laneHeaderBg, border: BOARD_THEME.colors.divider }),
    '</header>',
  ].join('');
}

function severityBadge(model: TechnicianCardModel | LeaderCardModel): string {
  const decision = model.decision;
  if (decision === null) {
    return chip('未判定', { fg: BOARD_THEME.colors.textSecondary, bg: BOARD_THEME.colors.laneHeaderBg, border: BOARD_THEME.colors.divider });
  }
  return chip(decision.severity.badge, {
    fg: decision.severity.color,
    bg: decision.severity.background,
    border: decision.severity.border,
  });
}

/** 降级徽标复用 `degrade-present` 的模型，措辞与导出、与详情抽屉完全一致。 */
function degradeMark(decision: TechnicianCardModel['decision']): string {
  if (decision === null) return '';
  const badge = degradeBadgeFromCodes(
    decision.degraded,
    decision.degradeReason === '' ? [] : [decision.degradeReason],
    decision.reasons.length,
  );
  return `<span class="degrade" style="color:${badge.tint.fg};background:${badge.tint.bg};border-color:${badge.tint.border}" title="${e(badge.disclaimer ?? badge.text)}">${e(badge.text)}</span>`;
}

function findingList(rows: readonly BoardFindingRow[], emptyText: string): string {
  if (rows.length === 0) return `<p class="empty-inline">${e(emptyText)}</p>`;
  const items = rows.map((row) => {
    const tint =
      row.severity === 'advisory'
        ? BOARD_THEME.colors.severity.advisory
        : BOARD_THEME.colors.severity.blocking;
    return `<li class="finding" style="border-left-color:${tint.color}"><span class="code">${e(row.code)}</span><span class="label">${e(row.label)}</span><span class="msg">${e(row.message)}</span></li>`;
  });
  return `<ul class="findings">${items.join('')}</ul>`;
}

function remediationBlock(remediation: BoardRemediation | null): string {
  if (remediation === null) {
    return '<p class="empty-inline">本次未生成整改草稿：请对照上方缺项自行补录，或请组长确认后重提。</p>';
  }
  const steps = remediation.steps
    .map((s) => `<li><span class="act">${e(s.action)}</span>${s.expect !== '' ? `<span class="expect">做完确认：${e(s.expect)}</span>` : ''}</li>`)
    .join('');
  const cautions =
    remediation.cautions.length === 0
      ? ''
      : `<p class="cautions">注意：${remediation.cautions.map((c) => e(c)).join('；')}</p>`;
  return [
    '<div class="remediation">',
    `<p class="rem-summary">${e(remediation.summary)}</p>`,
    steps === '' ? '' : `<ol class="rem-steps">${steps}</ol>`,
    cautions,
    '<p class="disclaimer">整改草稿仅供补录操作参考，不含诊断或治疗建议；补录后须由医务人员复核。</p>',
    '</div>',
  ].join('');
}

/** 技师卡：缺项 + 整改草稿 + 「补录后重提」的落点。没有确认/驳回按钮——这不是技师的动作。 */
export function renderTechnicianCard(model: TechnicianCardModel): string {
  const decision = model.decision;
  return [
    `<article class="card card-technician" data-record-id="${model.card.id}" data-exam-no="${e(model.examNo)}">`,
    cardHeader({ ...model, status: model.status }),
    `<div class="badges">${severityBadge(model)}${degradeMark(decision)}</div>`,
    '<h3 class="card-title">缺项（补齐后再送组长审核）</h3>',
    findingList(decision?.missing ?? [], '无缺项记录：若仍在本泳道，请检查是否被驳回，补齐后重提。'),
    '<h3 class="card-title">整改建议（照着做）</h3>',
    remediationBlock(decision?.remediation ?? null),
    `<footer class="card-foot">采集于 ${e(formatClock(model.capturedAt))} · 最近更新 ${e(formatClock(model.updatedAt))} · 补录后重新提交即进入组长审核</footer>`,
    '</article>',
  ].join('');
}

/**
 * 组长卡：原始参数矩阵 + 判读理由 + 确认/驳回。
 *
 * 参数矩阵随判定上下文在详情里（任务 43 的抽屉给完整矩阵与越界高亮），**队列快照不下发**
 * 原始采集参数——一屏塞几十条参数会挤掉判读理由。所以这里只给矩阵的入口与状态说明：
 * 有判定就给「打开详情看逐项参数」，无判定就明说「未收到参数矩阵」，不假装有。
 */
export function renderLeaderCard(model: LeaderCardModel): string {
  const decision = model.decision;
  const disabled = model.canConfirm ? '' : ' disabled';
  return [
    `<article class="card card-leader" data-record-id="${model.card.id}" data-exam-no="${e(model.examNo)}">`,
    cardHeader({ ...model, status: model.status }),
    `<div class="badges">${severityBadge(model)}${degradeMark(decision)}</div>`,
    '<h3 class="card-title">原始参数矩阵</h3>',
    '<p class="param-note">采集参数逐项矩阵不在队列快照内下发（避免一屏挤掉判读理由），请打开详情核对。</p>',
    `<p class="param-note"><a class="detail-link" href="/records/${model.card.id}" data-action="open-detail" data-record-id="${model.card.id}">查看详情（逐项参数 · 判读理由 · 调用链）</a></p>`,
    '<h3 class="card-title">判读理由</h3>',
    findingList(decision?.reasons ?? [], '本次判定无组合提示：缺项齐备，可按参数矩阵直接判断。'),
    '<p class="confirm-hint">' + e(model.confirmHint) + '</p>',
    '<div class="actions">',
    `<button type="button" class="btn btn-confirm" data-action="confirm" data-record-id="${model.card.id}"${disabled}>确认准入</button>`,
    `<input type="text" class="reason-input" data-reason-for="${model.card.id}" placeholder="驳回理由（必填，会随记录留档）" aria-label="驳回理由" />`,
    `<button type="button" class="btn btn-reject" data-action="reject" data-record-id="${model.card.id}"${disabled}>驳回补录</button>`,
    '</div>',
    `<footer class="card-foot">采集于 ${e(formatClock(model.capturedAt))} · 最近更新 ${e(formatClock(model.updatedAt))} · 确认后由系统回写 PACS，失败不回退状态</footer>`,
    '</article>',
  ].join('');
}

/** 回写卡：复用 writeback-failure-present 的模型；标题、类别、找谁、状态说明一个不少。 */
export function renderWritebackCard(model: WritebackCardModel): string {
  const c = model.card;
  return [
    `<article class="card card-writeback" data-exam-no="${e(c.examNo)}" data-category="${e(c.category)}">`,
    `<header class="card-head">`,
    `<span class="exam-no">${e(c.examNo)}</span>`,
    `<span class="meta">${e(c.resourceType)} · 幂等键 ${e(c.idempotencyKey)}</span>`,
    chip(c.queueStateLabel, { fg: c.tint.fg, bg: c.tint.bg, border: c.tint.border }),
    '</header>',
    `<div class="badges">${chip(c.categoryLabel, { fg: c.tint.fg, bg: c.tint.bg, border: c.tint.border })}</div>`,
    `<p class="wb-summary">${e(c.summary)}</p>`,
    '<h3 class="card-title">下一步</h3>',
    `<ul class="findings">${c.guidance.map((g) => `<li class="finding"><span class="msg">${e(g)}</span></li>`).join('')}</ul>`,
    c.retryAdvice === null ? '' : `<p class="retry">${e(c.retryAdvice)}</p>`,
    `<p class="state-note">${e(c.stateNote)}</p>`,
    `<p class="owner">处理人：${e(c.owner)} · 归类依据：${e(c.basis)}</p>`,
    '</article>',
  ].join('');
}