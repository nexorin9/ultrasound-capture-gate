/**
 * 看板浏览器端实时通道：**断线指数退避重连 + 重连后全量补拉快照 + 按修订号去重**。
 *
 * 为什么浏览器侧要再写一份而不是直接用服务端 `ReconnectingBoardClient`：那份跑在 Node 里
 * （`node:events` + `ws` 包），而超声科的工位机只装浏览器、没有打包器。**但重连的形状必须一致**，
 * 否则服务重启后两端口径对不上、故障时更难查。所以这里把两样东西共用：
 *
 * - **退避公式** `computeReconnectDelay` 就是从 `ReconnectingBoardClient` 的
 *   `min * grow^(retry-1)` 封顶搬过来的，页内脚本由 `board-view.ts` 用 `.toString()` 注入，
 *   浏览器与服务端跑的是**同一个函数体**，改一处两处同时变；
 * - **每次（重）连都补一份全量快照**、**声明 `lastRevision` 让服务端判定这是恢复**，
 *   与 `BoardEventHub.sendSnapshot()` 的语义严格对齐（见 `src/web/ws-hub.ts`）。
 *
 * 本模块**不碰 DOM**（`board-incremental.ts` 负责算增量，`board-view.ts` 的页内脚本负责画），
 * 因此可以在 Node 测试里用替身 socket 逐帧驱动：断开 → 退避 → 重连 → 收到最新快照。
 */

/** 浏览器 WebSocket 的最小形状；测试替身只需实现这几个成员。 */
export interface BoardSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen?: ((ev: unknown) => void) | null;
  onmessage?: ((ev: { data?: unknown }) => void) | null;
  onclose?: ((ev: unknown) => void) | null;
  onerror?: ((ev: unknown) => void) | null;
}

export type BoardSocketFactory = (url: string) => BoardSocketLike;

export interface ReconnectPolicy {
  /** 首次重连等待（毫秒） */
  readonly minDelayMs: number;
  /** 退避封顶（毫秒） */
  readonly maxDelayMs: number;
  /** 每次重连的间隔增长系数 */
  readonly growFactor: number;
}

/** 与服务端 `ReconnectingBoardClient` 的默认形状一致（1s → 10s，增长 1.3）。 */
export const BOARD_RECONNECT_DEFAULT: ReconnectPolicy = { minDelayMs: 1_000, maxDelayMs: 10_000, growFactor: 1.3 };

/**
 * 下次重连的等待时长：`min * grow^(retry-1)`，并封顶到 `max`。
 *
 * 封顶必须有：内网交换机抖一下会让所有工位机同时断线，不封顶的话第 20 次重连要等十几分钟，
 * 看板在早班开始后很久都停在旧数据上。**写成纯函数并被页内脚本复用**，就是为了让两边不会算出两个间隔。
 */
export function computeReconnectDelay(policy: ReconnectPolicy, retry: number): number {
  const attempt = Math.max(1, Math.floor(retry));
  const delay = policy.minDelayMs * Math.pow(policy.growFactor, attempt - 1);
  return Math.round(Math.min(delay, policy.maxDelayMs));
}

export type BoardSocketStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** 服务端推送的事件（与 `ws-hub.ts` 的 `BoardEvent` 同形，只取客户端要用的字段）。 */
export interface BoardLiveEvent {
  readonly type: 'event';
  readonly kind: string;
  readonly at: string;
  readonly revision: number;
  readonly payload: unknown;
}

export interface BoardLiveSnapshotMessage {
  readonly type: 'snapshot';
  readonly reason: 'initial' | 'reconnect';
  readonly at: string;
  readonly snapshot: { readonly revision: number; readonly generatedAt: string; readonly data: unknown };
}

/** 需要客户端补拉全量快照的原因。 */
export type StaleReason = 'revision-gap' | 'batch-dropped';

export interface BoardRealtimeOptions {
  readonly url: string;
  readonly createSocket: BoardSocketFactory;
  readonly policy?: Partial<ReconnectPolicy>;
  readonly onStatus?: (status: BoardSocketStatus) => void;
  readonly onSnapshot?: (message: BoardLiveSnapshotMessage) => void;
  readonly onEvent?: (event: BoardLiveEvent) => void;
  /** 事件有缺口或被服务端丢弃：客户端必须补拉一次全量快照，不能靠事件重放。 */
  readonly onStale?: (reason: StaleReason, detail: { readonly have: number; readonly expected: number }) => void;
  readonly onLog?: (message: string, extra?: unknown) => void;
}

export class BoardRealtimeClient {
  private readonly opts: BoardRealtimeOptions;
  private readonly policy: ReconnectPolicy;
  private socket: BoardSocketLike | null = null;
  private retryCount = 0;
  private lastRevision: number | undefined;
  private status: BoardSocketStatus = 'closed';
  private shouldRun = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotCount = 0;
  private eventCount = 0;

  constructor(options: BoardRealtimeOptions) {
    this.opts = options;
    this.policy = { ...BOARD_RECONNECT_DEFAULT, ...(options.policy ?? {}) };
  }

  snapshotsReceived(): number {
    return this.snapshotCount;
  }

  eventsReceived(): number {
    return this.eventCount;
  }

  retries(): number {
    return this.retryCount;
  }

  lastSeenRevision(): number | undefined {
    return this.lastRevision;
  }

  currentStatus(): BoardSocketStatus {
    return this.status;
  }

  /** 下次重连的等待时长；不在重连中返回 null（页内状态灯与测试都用它）。 */
  nextDelayMs(): number | null {
    return this.retryTimer === null ? null : computeReconnectDelay(this.policy, this.retryCount);
  }

  start(): void {
    this.shouldRun = true;
    this.connect(true);
  }

  /** 主动停掉（页面卸载时调用）；停掉后不再排重连。 */
  stop(code = 1000, reason = 'page-unload'): void {
    this.shouldRun = false;
    this.clearRetry();
    this.teardown(code, reason);
    this.setStatus('closed');
  }

  /**
   * 处理一条服务端报文。
   *
   * 单独暴露出来是为了让测试不依赖真实 socket 时序：浏览器里挂 `onmessage`，测试里直接 `ingest()`。
   */
  ingest(raw: unknown): void {
    const text = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String((raw as { data?: unknown }).data ?? raw);
    if (text === '') return;
    let parsed: { type?: string; reason?: string; at?: string; snapshot?: BoardLiveSnapshotMessage['snapshot']; events?: BoardLiveEvent[]; dropped?: number; kind?: string; revision?: number; payload?: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      // 收到非 JSON 不打断看板：工位机上代理常往这条连接塞心跳文本
      this.opts.onLog?.('看板收到非 JSON 报文，已忽略');
      return;
    }
    if (parsed.type === 'snapshot' && parsed.snapshot !== undefined) {
      const message: BoardLiveSnapshotMessage = {
        type: 'snapshot',
        reason: parsed.reason === 'reconnect' ? 'reconnect' : 'initial',
        at: parsed.at ?? new Date().toISOString(),
        snapshot: parsed.snapshot,
      };
      this.snapshotCount += 1;
      this.lastRevision = message.snapshot.revision;
      // 连上就重置退避：这次连接是好的，继续用旧间隔没有意义
      this.retryCount = 0;
      this.opts.onSnapshot?.(message);
      return;
    }
    if (parsed.type === 'batch') {
      const events = Array.isArray(parsed.events) ? parsed.events : [];
      for (const event of events) this.deliver(event);
      if (typeof parsed.dropped === 'number' && parsed.dropped > 0) {
        // 服务端明确告诉我们丢过事件：只能靠补拉全量快照追平，不能假装没发生
        this.opts.onStale?.('batch-dropped', { have: this.lastRevision ?? 0, expected: (this.lastRevision ?? 0) + parsed.dropped });
      }
      return;
    }
    if (parsed.type === 'event' && parsed.kind !== undefined) {
      this.deliver({
        type: 'event',
        kind: parsed.kind,
        at: parsed.at ?? new Date().toISOString(),
        revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
        payload: parsed.payload,
      });
    }
  }

  private deliver(event: BoardLiveEvent): void {
    if (event.revision > 0) {
      const have = this.lastRevision;
      if (have !== undefined) {
        if (event.revision <= have) return; // 重复投递（重连后旧批次被重放），丢弃
        if (event.revision > have + 1) {
          // 中间有缺口：这条事件之前的变化我们没见过，直接按缺口处理
          this.opts.onStale?.('revision-gap', { have, expected: event.revision - 1 });
        }
      }
      this.lastRevision = event.revision;
    }
    this.eventCount += 1;
    this.opts.onEvent?.(event);
  }

  private connect(first: boolean): void {
    if (!this.shouldRun) return;
    this.clearRetry();
    this.setStatus(first ? 'connecting' : 'reconnecting');
    let socket: BoardSocketLike;
    try {
      socket = this.opts.createSocket(this.opts.url);
    } catch (err) {
      this.opts.onLog?.('看板建连失败，转入退避重连', err);
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    socket.onopen = (): void => this.handleOpen();
    socket.onmessage = (ev: { data?: unknown }): void => this.ingest(ev?.data);
    socket.onerror = (): void => this.handleDrop();
    socket.onclose = (): void => this.handleDrop();
  }

  private handleOpen(): void {
    this.setStatus('open');
    // 声明上次见到的修订号：服务端据此判定 reason='reconnect' 并带上恢复后的全量快照
    const resume: { type: 'resume'; lastRevision?: number } =
      this.lastRevision === undefined ? { type: 'resume' } : { type: 'resume', lastRevision: this.lastRevision };
    try {
      this.socket?.send(JSON.stringify(resume));
    } catch (err) {
      this.opts.onLog?.('看板发送 resume 失败，等下一轮重连', err);
    }
  }

  private handleDrop(): void {
    if (this.socket === null) return; // 已结算过：error 与 close 只算一次
    this.teardown(4000, 'reconnect');
    this.scheduleRetry();
  }

  private teardown(code: number, reason: string): void {
    const socket = this.socket;
    this.socket = null;
    if (socket === null) return;
    // 断开后的迟到 error 在浏览器里不会冒泡，但测试替身会；先摘掉监听再关，避免二次排重连
    socket.onerror = null;
    socket.onclose = null;
    socket.onmessage = null;
    try {
      socket.close(code, reason);
    } catch {
      /* 已关闭 */
    }
  }

  private scheduleRetry(): void {
    if (!this.shouldRun) {
      this.setStatus('closed');
      return;
    }
    this.retryCount += 1;
    // 立刻置为重连中：再等一个间隔的这段时间里状态灯必须是「重连中」，
    // 否则组长看到还停在「已连接」，只会以为看板没坏只是没数据。
    this.setStatus('reconnecting');
    const delay = computeReconnectDelay(this.policy, this.retryCount);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect(false);
    }, delay);
    this.opts.onLog?.(`看板重连已排期，间隔 ${delay}ms（第 ${this.retryCount} 次）`);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private setStatus(status: BoardSocketStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.opts.onStatus?.(status);
  }
}

/**
 * 页内脚本用的退避公式源码。
 *
 * 把 `computeReconnectDelay` 原样序列化注入页面：浏览器与 Node 服务端算出来的间隔一定相同，
 * 不会出现「服务端说 1s、浏览器等 3s」这种排障时最难复现的偏差。
 */
export function reconnectDelayHelperSource(policy: ReconnectPolicy = BOARD_RECONNECT_DEFAULT): string {
  return [
    `var BOARD_RECONNECT_POLICY=${JSON.stringify(policy)};`,
    `var computeReconnectDelay=${computeReconnectDelay.toString()};`,
  ].join('\n');
}