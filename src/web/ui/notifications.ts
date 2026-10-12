/**
 * 通知区（Notifications）：右下角浮层，**不依赖任何前端框架**。
 *
 * 源应用引导把 `<Notifications position="bottom-right" />` 放在 Provider 栈里、
 * 路由之外，理由很实在：通知要跨路由活着，切页面不能把它冲掉。这里照搬同一位置与
 * 同一生命周期（新增 → 自动消失 → 手动关），只是存储换成数组 + 订阅。
 *
 * 看板场景的三条纪律：
 * 1. **确认/驳回的成败必须出声**：点完没反应组长会以为系统卡了；
 * 2. **出站失败用警示级而不是错误级**——业务状态没变，卡片里已说明，这里只提示；
 * 3. 通知正文**只出掩码**，不出患者可识别字段（同 API 出参纪律）。
 */

export type NotificationTone = 'info' | 'success' | 'warning' | 'danger';

export interface AppNotification {
  readonly id: string;
  readonly tone: NotificationTone;
  readonly title: string;
  readonly message: string;
  readonly createdAt: string;
  /** 到期毫秒数；null 表示不自动消失（严重失败留给人工关闭） */
  readonly ttlMs: number | null;
}

/** 浮层位置与源应用一致：右下，不压住三泳道的正文列。 */
export const NOTIFICATIONS_POSITION = 'bottom-right' as const;

export const NOTIFICATION_TONES: Readonly<Record<NotificationTone, { readonly fg: string; readonly bg: string; readonly border: string }>> = {
  info: { fg: '#175CD3', bg: '#EFF8FF', border: '#B2DDFF' },
  success: { fg: '#027A48', bg: '#ECFDF3', border: '#ABEFC6' },
  warning: { fg: '#B54708', bg: '#FFFAEB', border: '#FEC84B' },
  danger: { fg: '#A4262C', bg: '#FDE7EA', border: '#F3B7B5' },
};

/** 默认自动消失时长；danger 不自动消失，避免关键失败被刷走。 */
const DEFAULT_TTL_MS = 5000;

export class NotificationCenter {
  private items: AppNotification[] = [];
  private seq = 0;
  private readonly listeners = new Set<() => void>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** 订阅变化；返回退订函数。渲染层用它重画右下角浮层。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): AppNotification[] {
    return [...this.items];
  }

  show(input: { readonly tone: NotificationTone; readonly title: string; readonly message: string; readonly ttlMs?: number | null }): AppNotification {
    this.seq += 1;
    const id = `n${this.seq}`;
    const ttlMs = input.ttlMs === undefined ? (input.tone === 'danger' ? null : DEFAULT_TTL_MS) : input.ttlMs;
    const note: AppNotification = {
      id,
      tone: input.tone,
      title: input.title,
      message: input.message,
      createdAt: new Date().toISOString(),
      ttlMs,
    };
    this.items = [note, ...this.items].slice(0, 5);
    if (ttlMs !== null) {
      this.timers.set(
        id,
        setTimeout(() => {
          this.dismiss(id);
        }, ttlMs),
      );
    }
    this.emit();
    return note;
  }

  dismiss(id: string): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    this.items = this.items.filter((item) => item.id !== id);
    this.emit();
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.items = [];
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/** 审批动作 → 通知文案的唯一出处，避免各处各写一句。 */
export function approvalNotice(input: {
  readonly ok: boolean;
  readonly examNo: string;
  readonly action: 'confirm' | 'reject';
  readonly detail?: string | null;
}): { readonly tone: NotificationTone; readonly title: string; readonly message: string } {
  if (input.ok) {
    return input.action === 'confirm'
      ? { tone: 'success', title: '已准入', message: `${input.examNo} 已准入，正在回写 PACS。${input.detail ?? ''}` }
      : { tone: 'info', title: '已驳回', message: `${input.examNo} 已退回技师补录。${input.detail ?? ''}` };
  }
  return input.action === 'confirm'
    ? { tone: 'danger', title: '准入未成功', message: `${input.examNo} 准入未成功：${input.detail ?? '未知错误'}。状态未变，可重试。` }
    : { tone: 'danger', title: '驳回未成功', message: `${input.examNo} 驳回未成功：${input.detail ?? '未知错误'}。状态未变。` };
}