/**
 * 降级的呈现模型：看板卡片徽标 + 导出列，**不依赖任何前端框架**。
 *
 * 为什么先落这一层而不是直接写页面：看板（任务 12/43）和交接班导出（任务 41）将来会各写一套
 * 渲染，但「降级长什么样」只有一处定义才对——两边各写一次，迟早出现看板标黄、导出没标，
 * 或者导出的免责句少半句。纯函数出模型，页面只负责把模型画出来。
 *
 * 本文件允许依赖 `../gate/**`，**不允许**反向依赖看板路由或 DOM 类型。
 */

import {
  DEGRADE_DISCLAIMER,
  JUDGEMENT_TINT,
  degradeHintCount,
  judgementSourceOf,
  reasonCodesOf,
  type DegradeReasonEntry,
} from '../gate/degrade-catalog.js';
import { degradeReasonEntry } from '../gate/degrade-catalog.js';
import type { GateDecision } from '../gate/postprocess.js';

/** 卡片徽标：降级黄、正常灰，一眼能分开。 */
export interface DegradeBadge {
  readonly degraded: boolean;
  /** 徽标文字（降级卡片含原因，非降级为「模型判读 + 规则层」） */
  readonly text: string;
  /** 悬停/副标题说明；降级时必含免责句 */
  readonly title: string;
  readonly tint: { readonly bg: string; readonly fg: string; readonly border: string };
  /** 界面上必须出现的免责句；非降级记录为 null（不误导，也不必重复刷屏） */
  readonly disclaimer: string | null;
  readonly reasonCodes: readonly string[];
  /** 责任方清单（降级才有） */
  readonly owners: readonly string[];
  /** 逐项缺项提示条数 */
  readonly hintCount: number;
}

/** 卡片上的逐项提示行，供看板卡片正文与导出附注共用。 */
export interface DegradeHintLine {
  readonly code: string;
  readonly label: string;
  readonly message: string;
  readonly severity: string;
}

/**
 * 降级判定在**确认入口**旁的一句话提示。
 *
 * 原来这句只写在看板卡片上（`board-model.ts` 的 `confirmHint`），详情抽屉里没有，
 * 于是组长点开详情看到的却是另一套说法。降级是「确认的是人的判断、不是模型结论」，
 * 这件事必须在**将要按确认键的那个界面**上写着，所以把它提到这一层，
 * 卡片与详情抽屉各引用同一句，杜绝两处措辞不一致。
 */
export const DEGRADE_CONFIRM_HINT = '本次判定未获模型交叉印证，请以参数矩阵为准人工判断；确认后仍会留审计。';

/** 导出列定义：任务 41 的交接班导出直接复用这份列头，不会各写各的。 */
export interface ExportColumn {
  readonly key: string;
  readonly header: string;
  readonly width: number;
}

/**
 * 导出的五类降级列，插在「判定摘要」之后、「复核人」之前。
 *
 * 顺序是刻意的：**降级标记紧挨判定摘要**，组长扫一眼就知道这条结论的来源；
 * 放在表格末尾等于没有。
 */
export const DEGRADE_EXPORT_COLUMNS: readonly ExportColumn[] = [
  { key: 'degradedFlag', header: '降级标记', width: 18 },
  { key: 'degradeReason', header: '降级原因', width: 28 },
  { key: 'degradeDisclaimer', header: '判定来源说明', width: 30 },
  { key: 'degradeOwner', header: '责任方', width: 32 },
  { key: 'degradeHintCount', header: '逐项提示', width: 10 },
];

/** 单条导出行里与降级有关的五格；非降级记录给出明确的「否」而不是留空。 */
export interface DegradeExportCells {
  readonly degradedFlag: string;
  readonly degradeReason: string;
  readonly degradeDisclaimer: string;
  readonly degradeOwner: string;
  readonly degradeHintCount: number;
}

function entriesOf(decision: GateDecision): DegradeReasonEntry[] {
  return reasonCodesOf(decision)
    .map((code) => degradeReasonEntry(code))
    .filter((entry): entry is DegradeReasonEntry => entry !== null);
}

/**
 * 只拿到「是否降级 + 原因码」时的徽标（看板队列快照只有落库后的 `degradeReason`，没有整个
 * `GateDecision`）。**必须走同一份构造逻辑**，否则会出现「详情抽屉标了降级原因、队列卡片
 * 只写个『降级』」的两种说法——组长时间对比就会怀疑系统判得不一样。
 */
export function degradeBadgeFromCodes(degraded: boolean, reasonCodes: readonly string[], hintCount: number): DegradeBadge {
  if (!degraded) {
    return {
      degraded: false,
      text: '模型判读 + 规则层',
      title: '本次判定有模型交叉印证，不属于降级',
      tint: JUDGEMENT_TINT,
      disclaimer: null,
      reasonCodes: [],
      owners: [],
      hintCount: 0,
    };
  }
  const entries = reasonCodes
    .map((code) => degradeReasonEntry(code))
    .filter((entry): entry is DegradeReasonEntry => entry !== null);
  const primary = entries[0];
  return {
    degraded: true,
    text: primary?.badgeText ?? '降级',
    title: `${entries.map((entry) => entry.label).join('、')}｜${DEGRADE_DISCLAIMER}`,
    tint: primary?.tint ?? { bg: '#FFF4CC', fg: '#7A4B00', border: '#E0A800' },
    disclaimer: DEGRADE_DISCLAIMER,
    reasonCodes: entries.map((entry) => entry.code),
    owners: entries.map((entry) => entry.owner),
    hintCount,
  };
}

/** 卡片徽标模型。 */
export function degradeBadge(decision: GateDecision): DegradeBadge {
  return degradeBadgeFromCodes(decision.degraded, reasonCodesOf(decision), degradeHintCount(decision));
}

/** 卡片正文里的逐项提示行（降级记录才有内容）。 */
export function degradeHintLines(decision: GateDecision): DegradeHintLine[] {
  return decision.combinationFindings
    .filter((finding) => finding.source === 'degraded' && finding.code.startsWith('DEGRADE_ITEM_'))
    .map((finding) => ({
      code: finding.code,
      label: finding.label,
      message: finding.message,
      severity: finding.severity,
    }));
}

/** 导出行里与降级有关的五格。 */
export function degradeExportCells(decision: GateDecision): DegradeExportCells {
  if (!decision.degraded) {
    return {
      degradedFlag: '否',
      degradeReason: '—',
      degradeDisclaimer: judgementSourceOf(decision),
      degradeOwner: '—',
      degradeHintCount: 0,
    };
  }
  const entries = entriesOf(decision);
  return {
    degradedFlag: `是（${DEGRADE_DISCLAIMER}）`,
    degradeReason: entries.map((entry) => entry.label).join('、') || '降级',
    degradeDisclaimer: DEGRADE_DISCLAIMER,
    degradeOwner: entries.map((entry) => entry.owner).join('；') || '—',
    degradeHintCount: degradeHintCount(decision),
  };
}

/**
 * 把五列摊平成一条对象，供 CSV / 表格渲染直接消费。
 *
 * 顺序与 `DEGRADE_EXPORT_COLUMNS` 一致——导出时按下标取，避免两处列序不一致。
 */
export function degradeExportRow(decision: GateDecision): Record<string, string | number> {
  const cells = degradeExportCells(decision);
  return {
    degradedFlag: cells.degradedFlag,
    degradeReason: cells.degradeReason,
    degradeDisclaimer: cells.degradeDisclaimer,
    degradeOwner: cells.degradeOwner,
    degradeHintCount: cells.degradeHintCount,
  };
}