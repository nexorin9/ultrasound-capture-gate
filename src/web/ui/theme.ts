/**
 * 看板主题 Provider：**不依赖任何前端框架**，把「配色 + 字号层级」收在一处。
 *
 * 为什么要有这一层：源应用把主题 Provider 放在应用引导的第一步（先 theme、再数据、
 * 再 router、最后挂通知），好处是所有页面共用同一套字号层级，谁都不会自己挑一个
 * 「差不多大」的字号。这里照搬同样的次序与同样刻意的**紧凑字号**：超声科判读屏
 * 一屏要放得下三泳道，字号一大就滚屏，组长就得靠滚动看证据。
 *
 * 三处与源实现有意不同，都是为了院内场景：
 * 1. 源主题是 UI 组件库的通用尺度，这里直接给出 CSS 变量，页面渲染 HTML 字符串即可用；
 * 2. 严重度配色不自己另挑，一律取 `GATE_SEVERITY_VISUALS`——页面自己挑颜色就会出现
 *    「看板标红、导出标橙」；
 * 3. 通知区固定在右下角（源应用同位），不遮挡泳道。
 */

import { GATE_SEVERITY_VISUALS, severityVisualFor } from '../../gate/conflict.js';
import type { GateSeverity } from '../../gate/postprocess.js';
import { JUDGEMENT_TINT } from '../../gate/degrade-catalog.js';

/** 字号档位：与源应用 `createTheme({fontSizes})` 同一组刻度。 */
export type FontSizeKey = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

export interface HeadingSize {
  readonly fontSize: string;
  readonly fontWeight: string;
  readonly lineHeight: string;
}

export interface AppTheme {
  readonly name: string;
  readonly fontSizes: Readonly<Record<FontSizeKey, string>>;
  readonly headings: Readonly<Record<'h1' | 'h2', HeadingSize>>;
  readonly fontFamily: string;
  readonly radius: string;
  readonly gap: string;
  readonly colors: {
    readonly pageBg: string;
    readonly panelBg: string;
    readonly textPrimary: string;
    readonly textSecondary: string;
    readonly divider: string;
    readonly laneHeaderBg: string;
    readonly laneHeaderText: string;
    readonly focusRing: string;
    readonly danger: string;
    readonly ok: string;
    /** 判定来源（正常）徽标底色，与降级黄一眼分开 */
    readonly judgement: { readonly bg: string; readonly fg: string; readonly border: string };
    /** 三档严重度的色值，直接引用 gate 层的真源 */
    readonly severity: Readonly<Record<GateSeverity, { readonly color: string; readonly background: string; readonly border: string }>>;
  };
}

/**
 * 主题常量。
 *
 * 字号刻度（xs 0.6875rem → xl 1.125rem、h1 1.125rem/500/2.0）与源应用引导里的
 * `createTheme` 一致：这是**从上游应用引导直接领养**的那部分，不另起一套。
 */
export const BOARD_THEME: AppTheme = {
  name: 'ultrasound-gate-board',
  fontSizes: {
    xs: '0.6875rem',
    sm: '0.875rem',
    md: '0.875rem',
    lg: '1.0rem',
    xl: '1.125rem',
  },
  headings: {
    h1: { fontSize: '1.125rem', fontWeight: '500', lineHeight: '2.0' },
    h2: { fontSize: '0.875rem', fontWeight: '600', lineHeight: '1.6' },
  },
  fontFamily: "'PingFang SC','Microsoft YaHei','Noto Sans SC',system-ui,sans-serif",
  radius: '6px',
  gap: '12px',
  colors: {
    pageBg: '#F7F8FA',
    panelBg: '#FFFFFF',
    textPrimary: '#1F2933',
    textSecondary: '#5B6670',
    divider: '#E4E7EB',
    laneHeaderBg: '#EDF0F3',
    laneHeaderText: '#1F2933',
    focusRing: '#175CD3',
    danger: '#B42318',
    ok: '#175CD3',
    judgement: { bg: JUDGEMENT_TINT.bg, fg: JUDGEMENT_TINT.fg, border: JUDGEMENT_TINT.border },
    severity: {
      blocking: {
        color: GATE_SEVERITY_VISUALS.blocking.color,
        background: GATE_SEVERITY_VISUALS.blocking.background,
        border: GATE_SEVERITY_VISUALS.blocking.border,
      },
      advisory: {
        color: GATE_SEVERITY_VISUALS.advisory.color,
        background: GATE_SEVERITY_VISUALS.advisory.background,
        border: GATE_SEVERITY_VISUALS.advisory.border,
      },
      clear: {
        color: GATE_SEVERITY_VISUALS.clear.color,
        background: GATE_SEVERITY_VISUALS.clear.background,
        border: GATE_SEVERITY_VISUALS.clear.border,
      },
    },
  },
};

/** 取严重度色值组；无严重度（还没判定）时按「阻断」取——没结论不等于没事。 */
export function severityColors(theme: AppTheme, severity: GateSeverity | null | undefined) {
  return theme.colors.severity[severity ?? 'blocking'];
}

/** 与 gate 层语义保持一致的一行式取值，避免页面手写 lane 名。 */
export function severityVisual(severity: GateSeverity | null | undefined) {
  return severityVisualFor(severity ?? 'blocking');
}

/** 主题 → CSS 变量块，页面直接内联一次即可。 */
export function themeCssVars(theme: AppTheme = BOARD_THEME): string {
  const lines: string[] = [
    `--font-xs:${theme.fontSizes.xs}`,
    `--font-sm:${theme.fontSizes.sm}`,
    `--font-md:${theme.fontSizes.md}`,
    `--font-lg:${theme.fontSizes.lg}`,
    `--font-xl:${theme.fontSizes.xl}`,
    `--h1-size:${theme.headings.h1.fontSize}`,
    `--h1-weight:${theme.headings.h1.fontWeight}`,
    `--h1-line:${theme.headings.h1.lineHeight}`,
    `--h2-size:${theme.headings.h2.fontSize}`,
    `--h2-weight:${theme.headings.h2.fontWeight}`,
    `--h2-line:${theme.headings.h2.lineHeight}`,
    `--radius:${theme.radius}`,
    `--gap:${theme.gap}`,
    `--page-bg:${theme.colors.pageBg}`,
    `--panel-bg:${theme.colors.panelBg}`,
    `--text-primary:${theme.colors.textPrimary}`,
    `--text-secondary:${theme.colors.textSecondary}`,
    `--divider:${theme.colors.divider}`,
    `--lane-head-bg:${theme.colors.laneHeaderBg}`,
    `--lane-head-text:${theme.colors.laneHeaderText}`,
    `--focus-ring:${theme.colors.focusRing}`,
    `--danger:${theme.colors.danger}`,
    `--judge-bg:${theme.colors.judgement.bg}`,
    `--judge-fg:${theme.colors.judgement.fg}`,
    `--judge-border:${theme.colors.judgement.border}`,
    `--sev-blocking-fg:${theme.colors.severity.blocking.color}`,
    `--sev-blocking-bg:${theme.colors.severity.blocking.background}`,
    `--sev-blocking-border:${theme.colors.severity.blocking.border}`,
    `--sev-advisory-fg:${theme.colors.severity.advisory.color}`,
    `--sev-advisory-bg:${theme.colors.severity.advisory.background}`,
    `--sev-advisory-border:${theme.colors.severity.advisory.border}`,
    `--sev-clear-fg:${theme.colors.severity.clear.color}`,
    `--sev-clear-bg:${theme.colors.severity.clear.background}`,
    `--sev-clear-border:${theme.colors.severity.clear.border}`,
  ];
  return `:root{${lines.join(';')}}`;
}