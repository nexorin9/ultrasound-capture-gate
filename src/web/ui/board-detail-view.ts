/**
 * 记录详情抽屉的**渲染层**：把 `RecordDetailModel` 画成一张完整 HTML 文档。
 *
 * 与 `board-view.ts` 同一套规矩——**纯字符串服务端渲染**，无框架、无 DOM 操作，
 * 因此单测可以逐字断言「超界那行到底标没标」「没有判读时是不是明说了」。
 *
 * ## 这个页面对组长承诺三件事
 *
 * 1. **区间从哪来**：档位与基线来源写在矩阵上方，`effectiveRange()` 的复算结果带
 *    `table.source`，不是页面临编的数；部位落到默认档时把回落事实写出来。
 * 2. **实测没回传就写没回传**：矩阵里统一显示 `（未回传）`，并给一列「依据来源」
 *    写 `（无实测依据）`——**不用留白、不用猜值**。判读当时看过的实测值没有随判定落库，
 *    这里如实呈现这个事实，而不是画一张看着齐全的表。
 * 3. **没有依据的结论不替它编字段**：模型没指明触发字段的结论进「模型未指明字段」区，
 *    单列出来而不是混进「已核过」的依据列表里。
 */

import { escapeHtml, formatClock } from './cards.js';
import { BOARD_THEME, themeCssVars } from './theme.js';
import { BOARD_STYLES } from './board-view.js';
import { DEGRADE_CONFIRM_HINT } from '../../view/degrade-present.js';
import { type AppNotification } from './notifications.js';
import { renderNotificationStack } from './board-view.js';
import type { CallChainSummary } from '../../audit/model-call-log.js';
import { ANNOTATION_RAW_NOTE_HINT } from './board-detail-model.js';
import type {
  DetailAnnotationItem,
  DetailMatrixRow,
  DetailReasonItem,
  DetailTierView,
  RecordDetailModel,
} from './board-detail-model.js';

function e(input: string | null | undefined): string {
  return escapeHtml(input ?? '');
}

/** 矩阵行的状态色：超界取 gate 层 blocking 色，其余为中性，不自造第三种颜色语义。 */
const STATE_STYLE: Readonly<Record<DetailMatrixRow['state'], { readonly fg: string; readonly bg: string; readonly border: string }>> = {
  'out-of-range': { fg: 'var(--sev-blocking-fg)', bg: 'var(--sev-blocking-bg)', border: 'var(--sev-blocking-border)' },
  missing: { fg: 'var(--sev-advisory-fg)', bg: 'var(--sev-advisory-bg)', border: 'var(--sev-advisory-border)' },
  'in-range': { fg: 'var(--text-secondary)', bg: 'var(--panel-bg)', border: 'var(--divider)' },
  reported: { fg: 'var(--text-secondary)', bg: 'var(--panel-bg)', border: 'var(--divider)' },
  // 「未回传」与「区间内」一样是中性灰：它不是问题，只是这一格此刻没有依据
  unreported: { fg: 'var(--text-secondary)', bg: 'var(--panel-bg)', border: 'var(--divider)' },
};

const DETAIL_STYLES = `
.detail-wrap{max-width:1120px;margin:0 auto;padding:calc(var(--gap)*1.5)}
.detail-head{display:flex;align-items:baseline;gap:var(--gap);padding:var(--gap) calc(var(--gap)*1.5);
  background:var(--panel-bg);border-bottom:1px solid var(--divider)}
.detail-head h1{font-size:var(--h2-size);margin:0;font-weight:var(--h2-weight);line-height:var(--h2-line)}
.detail-head .stamp{font-size:var(--font-xs);color:var(--text-secondary);margin-left:auto}
.back-link{font-size:var(--font-xs);color:var(--link-fg,var(--text-secondary));text-decoration:none;
  border:1px solid var(--divider);border-radius:var(--radius);padding:4px 10px}
.back-link:hover{border-color:var(--sev-advisory-border)}
.section{background:var(--panel-bg);border:1px solid var(--divider);border-radius:var(--radius);
  padding:calc(var(--gap)*1.1);margin:var(--gap) 0}
.section > h2{font-size:var(--h3-size);margin:0 0 calc(var(--gap)/2) 0;font-weight:var(--h3-weight)}
.kv{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:calc(var(--gap)/2) var(--gap)}
.kv div{display:flex;gap:6px;align-items:baseline}
.kv .k{font-size:var(--font-xs);color:var(--text-secondary);min-width:4.5em}
.kv .v{font-size:var(--font-sm)}
table.matrix{width:100%;border-collapse:collapse;font-size:var(--font-xs)}
table.matrix th,table.matrix td{border-bottom:1px solid var(--divider);padding:6px 8px;text-align:left;
  vertical-align:top}
table.matrix th{color:var(--text-secondary);font-weight:500;white-space:nowrap}
table.matrix tr.row-out{background:var(--sev-blocking-bg)}
table.matrix tr.row-missing td.missing{color:var(--sev-advisory-fg)}
.chip{display:inline-block;border-radius:var(--radius);padding:1px 7px;font-size:var(--font-xs);
  border:1px solid var(--divider);white-space:nowrap}
.reason{border-left:3px solid var(--divider);padding:6px 0 6px 10px;margin:var(--gap)/2 0 0 0}
.reason-title{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.reason-code{font-family:ui-monospace,'Cascadia Code',Consolas,monospace;font-size:var(--font-xs);
  color:var(--text-secondary)}
.reason-msg{font-size:var(--font-sm);margin:4px 0 0 0}
.evidence{margin:6px 0 0 0;padding-left:18px;font-size:var(--font-xs)}
.evidence li{margin-bottom:2px}
.evidence .f{color:var(--text-secondary)}
.unresolved-note{font-size:var(--font-xs);color:var(--sev-advisory-fg);margin:6px 0 0 0}
.degrade{display:flex;gap:8px;align-items:baseline;border-radius:var(--radius);
  padding:8px 10px;font-size:var(--font-xs);border:1px solid var(--divider)}
.callchain{font-family:ui-monospace,'Cascadia Code',Consolas,monospace;font-size:var(--font-xs);
  white-space:pre-wrap;background:var(--lane-head-bg);border-radius:var(--radius);
  padding:calc(var(--gap)/1.5);margin:var(--gap)/2 0 0 0;color:var(--text-primary)}
.disclaimer{font-size:var(--font-xs);color:var(--text-secondary);margin:calc(var(--gap)/2) 0 0 0}
.tier-note{font-size:var(--font-xs);color:var(--text-secondary);margin:0 0 var(--gap) 0}
.timeline{font-size:var(--font-xs);border-collapse:collapse;width:100%}
.timeline td{border-bottom:1px solid var(--divider);padding:4px 8px;vertical-align:top}
.timeline td.clock{font-family:ui-monospace,'Cascadia Code',Consolas,monospace;white-space:nowrap;
  color:var(--text-secondary)}
`;

function renderKv(pairs: readonly (readonly [string, string | null | undefined])[]): string {
  return `<div class="kv">${pairs
    .map(([k, v]) => `<div><span class="k">${e(k)}</span><span class="v">${e(v ?? '—')}</span></div>`)
    .join('')}</div>`;
}

function renderMatrixRow(row: DetailMatrixRow): string {
  const style = STATE_STYLE[row.state];
  const cls = row.state === 'out-of-range' ? ' class="row row-out"' : row.state === 'missing' ? ' class="row row-missing"' : ' class="row"';
  return [
    `<tr${cls} data-tag="${e(row.tag)}" data-state="${e(row.state)}" data-in-range="${String(row.inRange)}">`,
    `<td>${e(row.label)}</td>`,
    `<td class="measured">${e(row.measured)}</td>`,
    `<td>${e(row.rangeText)}</td>`,
    `<td>${e(row.baseRangeText)}</td>`,
    `<td>${e(row.toleranceText)}</td>`,
    `<td><span class="chip" style="color:${style.fg};background:${style.bg};border-color:${style.border}">${e(row.stateLabel)}</span></td>`,
    `<td>${e(row.evidenceSourceLabel)}</td>`,
    '</tr>',
  ].join('');
}

function renderMatrix(model: RecordDetailModel): string {
  const outOfRange = model.matrix.filter((r) => r.state === 'out-of-range').length;
  const missingCount = model.matrix.filter((r) => r.state === 'missing').length;
  return [
    '<table class="matrix"><thead><tr>',
    '<th>采集项</th><th>实测值</th><th>判定区间（基线±容差）</th><th>基线区间</th><th>容差</th><th>状态</th><th>依据来源</th>',
    '</tr></thead><tbody>',
    model.matrix.map(renderMatrixRow).join(''),
    '</tbody></table>',
    `<p class="disclaimer" data-matrix-summary="true">共 ${model.matrix.length} 项必填：超界 ${outOfRange} 项、缺项 ${missingCount} 项。`,
    '实测值只在入站报文真正回传时显示；未回传一律标「（未回传）」，不填占位数值。</p>',
  ].join('');
}

function renderTier(tier: DetailTierView): string {
  return [
    `<p class="tier-note" data-tier="${e(tier.tier)}" data-fallback="${tier.fallback}">`,
    `${e(tier.note)}基线来源：${e(tier.source)}`,
    tier.timeWindowMinutes === null ? '' : ` · 开单至采集时窗 ${tier.timeWindowMinutes} 分钟`,
    '</p>',
  ].join('');
}

function renderEvidenceList(item: DetailReasonItem): string {
  if (item.evidence.length === 0) return '';
  return [
    '<ul class="evidence">',
    item.evidence
      .map(
        (ev) =>
          `<li><span class="f">${e(ev.field)}</span>：${e(ev.value)}${
            ev.expected === '' ? '' : `（期望 ${e(ev.expected)}）`
          } <span class="reason-code">${e(ev.sourceLabel)}</span></li>`,
      )
      .join(''),
    '</ul>',
  ].join('');
}

function renderReason(item: DetailReasonItem): string {
  return [
    `<div class="reason" data-code="${e(item.code)}" data-source="${e(item.source)}" data-evidence-resolved="${item.evidenceResolved}">`,
    '<div class="reason-title">',
    `<span class="chip" style="color:${item.visual.color};background:${item.visual.background};border-color:${item.visual.border}">${e(item.visual.displayLabel)}</span>`,
    `<strong>${e(item.label)}</strong>`,
    `<span class="reason-code">${e(item.code)}</span>`,
    `<span class="reason-code">${e(item.sourceLabel)}</span>`,
    '</div>',
    item.message === '' ? '' : `<p class="reason-msg">${e(item.message)}</p>`,
    renderEvidenceList(item),
    '</div>',
  ].join('');
}

/**
 * 注释一致性区。
 *
 * **没有原文就是没有原文**：自由文本注释只在判定当时的上下文里存在，不落库、不出接口，
 * 页面第一句就把这件事讲清楚，再列判读当时摘出的命中片段与部位——不拿片段冒充原文。
 * 原因码反推不出档位时照实写「不能反推」，不替判定挑一个像样的结论。
 */
function renderAnnotation(items: readonly DetailAnnotationItem[]): string {
  return [
    '<h3 class="card-title">注释一致性</h3>',
    `<p class="disclaimer" data-annotation-note="true">${e(ANNOTATION_RAW_NOTE_HINT)}</p>`,
    items
      .map(
        (item) =>
          [
            `<div class="reason" data-annotation-code="${e(item.code)}" data-consistency="${item.consistency ?? ''}">`,
            '<div class="reason-title">',
            `<span class="chip" style="color:${item.visual.color};background:${item.visual.background};border-color:${item.visual.border}">${e(item.visual.displayLabel)}</span>`,
            `<strong>${e(item.consistencyLabel)}</strong>`,
            `<span class="reason-code">${e(item.code)}</span>`,
            '</div>',
            item.message === '' ? '' : `<p class="reason-msg">${e(item.message)}</p>`,
            '</div>',
          ].join(''),
      )
      .join(''),
  ].join('');
}

function renderCallSummary(summary: CallChainSummary | null): string {
  if (summary === null || summary.total === 0) return '';
  const latest = summary.latest;
  return [
    renderKv([
      ['模型调用', `${summary.total} 次`],
      ['成功', `${summary.okCount} 次`],
      ['降级', `${summary.degradedCount} 次`],
      ['总耗时', `${summary.totalLatencyMs} ms`],
      ['token（入/出）', `${summary.totalTokensIn}/${summary.totalTokensOut}`],
      ['最近一次请求号', latest === null ? '—' : latest.requestId],
      ['提示词版本', latest === null ? '—' : latest.promptVersion],
    ]),
  ].join('');
}

/** 调用链明细：一行一次调用，含请求号与结果，便于飞检时逐条回放。 */
function renderCallChainText(text: string): string {
  return `<pre class="callchain">${e(text)}</pre>`;
}

function renderAudit(model: RecordDetailModel): string {
  if (model.audit.length === 0) {
    return '<p class="disclaimer">本条记录暂无审计事件。</p>';
  }
  return [
    '<table class="timeline"><thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>状态迁移</th><th>理由</th><th>来源</th></tr></thead><tbody>',
    model.audit
      .map(
        (row) =>
          `<tr><td class="clock">${e(formatClock(row.clock))}</td><td>${e(row.actor)}</td><td>${e(row.action)}</td><td>${e(row.transition)}</td><td>${e(row.reason)}</td><td>${e(row.source)}</td></tr>`,
      )
      .join(''),
    '</tbody></table>',
  ].join('');
}

function renderInbound(model: RecordDetailModel): string {
  if (model.inbound.length === 0) {
    return '<p class="disclaimer">本条记录暂无入站报文记录。</p>';
  }
  return [
    '<table class="timeline"><thead><tr><th>报文指纹（检查号/控制号/段）</th><th>重投次数</th><th>接收时间</th></tr></thead><tbody>',
    model.inbound
      .map(
        (row) =>
          `<tr><td>${e(row.fingerprint)}</td><td>${row.replayCount}</td><td class="clock">${e(formatClock(row.receivedAt))}</td></tr>`,
      )
      .join(''),
    '</tbody></table>',
  ].join('');
}

export interface RecordDetailPageOptions {
  readonly banner?: string | null;
  readonly notifications?: readonly AppNotification[];
}

/**
 * 详情文档。一条路径对两种状态：判读存在与**判读不存在（未判定/已降级）**。
 * 无判读时矩阵照样出（区间是真依据、实测诚实缺失），判读理由区写明「还没有判读结论」，
 * 绝不画一条空理由列表让组长以为「判过了、没问题」。
 */
export function renderRecordDetailPage(model: RecordDetailModel | null, opts: RecordDetailPageOptions = {}): string {
  if (model === null) {
    return renderMissingRecordPage(opts);
  }

  const severity = model.severity;
  const banner =
    opts.banner === null || opts.banner === undefined || opts.banner === ''
      ? ''
      : `<p class="hint" role="status">${e(opts.banner)}</p>`;

  const noDecision =
    model.missing.length === 0 && model.combination.length === 0 && model.annotation.length === 0
      ? '<p class="unresolved-note" data-no-decision="true">本条记录还没有判读结论：下方的实测值列与判读理由暂无可核对内容，请等判定落库后再据此核对，或直接联系技师补录。</p>'
      : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>采集记录详情 · ${e(model.examNo)}</title>
<style>${themeCssVars(BOARD_THEME)}${BOARD_STYLES}${DETAIL_STYLES}</style>
</head>
<body data-view="record-detail" data-record-id="${model.recordId}" data-degraded="${model.degrade.degraded}">
<header class="detail-head">
  <a class="back-link" href="/board">← 返回看板</a>
  <h1>采集记录详情</h1>
  <span class="stamp">数据时间 ${e(formatClock(model.generatedAt))}</span>
</header>
<div class="detail-wrap">
${banner}
<section class="section">
  <h2>记录概览</h2>
  ${renderKv([
    ['检查号', model.examNo],
    ['申请号', model.accessionNo],
    ['患者标识', model.patientIdMasked],
    ['当前状态', model.status],
    ['部位', model.bodyPart],
    ['检查类型', model.examType],
    ['急诊级别', model.urgency],
    ['采集时间', formatClock(model.capturedAt)],
  ])}
  <p class="disclaimer">患者标识仅掩码，明文不出接口；本页不含诊断或治疗建议。</p>
</section>

<section class="section">
  <h2>采集参数矩阵</h2>
  ${renderTier(model.tier)}
  ${renderMatrix(model)}
</section>

<section class="section">
  <h2>判读理由</h2>
  ${severity === null ? '' : `<p class="chip" style="color:${severity.color};background:${severity.background};border-color:${severity.border}">${e(severity.displayLabel)}</p>`}
  ${noDecision}
  ${model.missing.length === 0 ? '' : '<h3 class="card-title">规则层缺项</h3>' + model.missing.map(renderReason).join('')}
  ${model.combination.length === 0 ? '' : '<h3 class="card-title">模型组合结论</h3>' + model.combination.map(renderReason).join('')}
  ${model.annotation.length === 0 ? '' : renderAnnotation(model.annotation)}
  ${model.unresolved.length === 0 ? '' : renderUnresolved(model.unresolved)}
  ${
    model.remediationSteps.length === 0
      ? ''
      : [
          '<h3 class="card-title">整改草稿</h3>',
          model.remediationSummary === null ? '' : `<p class="reason-msg">${e(model.remediationSummary)}</p>`,
          '<ul class="evidence">',
          model.remediationSteps.map((s) => `<li>${e(s)}</li>`).join(''),
          '</ul>',
          '<p class="disclaimer">整改草稿仅供补录操作参考，不含诊断或治疗建议；补录后须由医务人员复核。</p>',
        ].join('')
  }
</section>

<section class="section">
  <h2>判定来源与调用链</h2>
  <div class="degrade" data-degrade="${model.degrade.degraded}" style="color:${model.degrade.tint.fg};background:${model.degrade.tint.bg};border-color:${model.degrade.tint.border}">
    <strong>${e(model.degrade.text)}</strong><span>${e(model.degrade.title)}</span>
  </div>
  ${model.degrade.disclaimer === null ? '' : `<p class="disclaimer">${e(model.degrade.disclaimer)}</p>`}
  ${model.degrade.degraded ? `<p class="confirm-hint" data-confirm-hint="true">${e(DEGRADE_CONFIRM_HINT)}</p>` : ''}
  ${renderCallSummary(model.callSummary)}
  ${renderCallChainText(model.callChainText)}
  <p class="disclaimer">调用链只记录模型调用的可审计元数据，不含提示词原文与任何凭据。</p>
</section>

<section class="section">
  <h2>审计时间线</h2>
  ${renderAudit(model)}
</section>

<section class="section">
  <h2>入站报文</h2>
  ${renderInbound(model)}
</section>
</div>
${renderNotificationStack(opts.notifications ?? [])}
</body>
</html>
`;
}

/** 模型没指明触发字段的结论：单列一区，明说「依据缺失」，不并进已核过的依据里。 */
function renderUnresolved(items: readonly DetailReasonItem[]): string {
  return [
    '<h3 class="card-title">模型未指明字段</h3>',
    '<p class="unresolved-note">下列结论没有带出触发字段，不能当作已核过的事实采信，请人工复核。</p>',
    items.map(renderReason).join(''),
  ].join('');
}

function renderMissingRecordPage(opts: RecordDetailPageOptions): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>记录不存在</title>
<style>${themeCssVars(BOARD_THEME)}${BOARD_STYLES}${DETAIL_STYLES}</style>
</head>
<body data-view="record-missing">
<header class="detail-head"><a class="back-link" href="/board">← 返回看板</a><h1>记录不存在</h1></header>
<div class="detail-wrap">
<section class="section">
  <p class="unresolved-note" data-missing-record="true">该记录不存在或已被清理，请回到看板重新选择一条。</p>
</section>
</div>
${renderNotificationStack(opts.notifications ?? [])}
</body>
</html>
`;
}