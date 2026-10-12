/**
 * 看板实时通道：服务端事件广播 + 断线自动重连客户端。
 *
 * 看板在超声科室的大屏上常年开着，屏幕不会因为服务重启或网络抖动而人工刷新。
 * 因此这条通道必须自带三件事：
 *   1. **每次连上都补一份全量快照**（不靠事件重放——事件可能已经丢了）；
 *   2. **断线按指数退避重连**，抖动大时不给服务雪上加霜；
 *   3. **连上之前的推送排队**，重连成功后一次性补发，不丢事件。
 *
 * 重连策略的形状（指数退避 + 增长系数、连接超时、最短在线时长才重置重试计数、
 * 断开前先挂一个空 `error` 监听吞掉迟到的 socket 错误）沿用参考项目里成熟的
 * 重连型 WebSocket 实现；医院侧的语义（快照、事件、审核动作）为本产品新增。
 */

import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { WebSocketServer, type WebSocket } from 'ws';

import type { RuntimeLog } from '../audit/runtime-log.js';

/* ── 报文封装 ───────────────────────────────────────────────────────────── */

/** 看板关心的事件种类；新增一种就在这里登记，看板按 `kind` 分派。 */
export const BOARD_EVENT_KINDS = [
  'capture.updated',
  'gate.decided',
  'review.confirmed',
  'review.rejected',
  'writeback.updated',
] as const;
export type BoardEventKind = (typeof BOARD_EVENT_KINDS)[number];

export interface BoardEvent {
  readonly type: 'event';
  readonly kind: BoardEventKind;
  /** 事件发生时间（ISO） */
  readonly at: string;
  /** 服务端修订号；客户端据此发现漏收并要求补拉 */
  readonly revision: number;
  readonly payload: unknown;
}

export interface BoardEventInput {
  readonly kind: BoardEventKind;
  readonly payload: unknown;
  readonly at?: string;
}

export interface BoardSnapshot {
  /** 服务端当前修订号；`reconnect` 时必然大于客户端上次见到的 */
  readonly revision: number;
  readonly generatedAt: string;
  readonly data: unknown;
}

export interface BoardSnapshotMessage {
  readonly type: 'snapshot';
  /** `initial` = 首次连上；`reconnect` = 断线后恢复（含服务端重启） */
  readonly reason: 'initial' | 'reconnect';
  readonly at: string;
  readonly snapshot: BoardSnapshot;
}

export interface BoardBatchMessage {
  readonly type: 'batch';
  readonly at: string;
  readonly events: readonly BoardEvent[];
  /** 因超出单批上限而丢弃的事件数；>0 时客户端应主动补拉一次全量快照 */
  readonly dropped?: number;
}

export interface BoardResumeMessage {
  readonly type: 'resume';
  /** 客户端上次收到的修订号；缺省表示这是首次连接 */
  readonly lastRevision?: number;
}

export type BoardServerMessage = BoardEvent | BoardBatchMessage | BoardSnapshotMessage;
export type BoardClientMessage = BoardResumeMessage;

/* ── 服务端 hub ─────────────────────────────────────────────────────────── */

export interface BoardHubOptions {
  /** 取全量快照；看板每次（重）连都调一次，必须是纯读。 */
  readonly snapshotProvider: () => BoardSnapshot;
  readonly log?: RuntimeLog;
  /** 合并推送的窗口（毫秒）；窗口内的事件打成一批。默认 40ms。 */
  readonly batchWindowMs?: number;
  /** 单批最多带多少条事件，超出丢弃最旧的并在下一批带 `dropped`。默认 200。 */
  readonly maxBatchSize?: number;
}

interface HubClient {
  readonly socket: WebSocket;
  alive: boolean;
}

export type UpgradeHandler = (req: IncomingMessage, socket: unknown, head: Buffer) => void;

/**
 * 事件广播 hub。
 *
 * 只管三件事：接入、批量推、连上补快照。数据从哪来、审核怎么推进都不在这里。
 */
export class BoardEventHub extends EventEmitter {
  private readonly snapshotProvider: () => BoardSnapshot;
  private readonly log: RuntimeLog | undefined;
  private readonly batchWindowMs: number;
  private readonly maxBatchSize: number;
  private readonly clients = new Set<HubClient>();
  private pending: BoardEvent[] = [];
  private dropped = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private revision = 0;
  private wss: WebSocketServer | null = null;

  constructor(options: BoardHubOptions) {
    super();
    this.snapshotProvider = options.snapshotProvider;
    this.log = options.log;
    this.batchWindowMs = options.batchWindowMs ?? 40;
    this.maxBatchSize = options.maxBatchSize ?? 200;
  }

  /** 当前修订号；快照与事件共用同一序号，客户端一眼能看出漏没漏。 */
  currentRevision(): number {
    return this.revision;
  }

  clientCount(): number {
    return this.clients.size;
  }

  /** 接到已有 `WebSocketServer` 上（建议建在 `noServer` 模式，避免端口冲突）。 */
  attach(wss: WebSocketServer): void {
    this.wss = wss;
    wss.on('connection', (socket: WebSocket) => this.onConnection(socket));
  }

  /** 直接挂到 HTTP server 的 upgrade 上，路径默认 `/ws/board`。 */
  attachToHttp(server: HttpServer, path = '/ws/board'): void {
    const wss = new WebSocketServer({ noServer: true });
    this.attach(wss);
    const onUpgrade = (req: IncomingMessage, socket: unknown, head: Buffer): void => {
      const url = req.url ?? '';
      if (!url.startsWith(path)) return;
      const done = (req as unknown as { __boardUpgrade?: boolean }).__boardUpgrade;
      if (done === true) return;
      (req as unknown as { __boardUpgrade?: boolean }).__boardUpgrade = true;
      wss.handleUpgrade(req, socket as never, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    };
    server.on('upgrade', onUpgrade);
    this.on('close', () => {
      server.off('upgrade', onUpgrade);
      wss.close();
    });
  }

  /** 发一条事件；窗口内自动合并成批。 */
  publish(input: BoardEventInput): number {
    return this.publishMany([input]);
  }

  /** 发一批事件，返回本次占用的修订号（批内连续）。 */
  publishMany(inputs: readonly BoardEventInput[]): number {
    if (inputs.length === 0) return this.revision;
    const now = new Date().toISOString();
    for (const input of inputs) {
      this.revision += 1;
      this.pending.push({
        type: 'event',
        kind: input.kind,
        at: input.at ?? now,
        revision: this.revision,
        payload: input.payload,
      });
    }
    if (this.pending.length > this.maxBatchSize) {
      const overflow = this.pending.length - this.maxBatchSize;
      this.pending.splice(0, overflow);
      this.dropped += overflow;
    }
    this.scheduleFlush();
    return this.revision;
  }

  /** 立即把待发批次刷出去（测试与关停时用）。 */
  flush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pending.length === 0) return;
    const batch: BoardEvent[] = this.pending;
    this.pending = [];
    const dropped = this.dropped;
    this.dropped = 0;
    const message: BoardBatchMessage = {
      type: 'batch',
      at: new Date().toISOString(),
      events: batch,
      ...(dropped > 0 ? { dropped } : {}),
    };
    this.broadcast(message);
    this.log?.debug('WEB_EVENT_PUSHED', '事件批次已推送', { events: batch.length, dropped, revision: this.revision, clients: this.clients.size });
  }

  close(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const client of this.clients) {
      try {
        client.socket.close(1001, 'server-shutdown');
      } catch {
        /* 已断开，忽略 */
      }
    }
    this.clients.clear();
    this.wss?.close();
    this.emit('close');
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, this.batchWindowMs);
    this.flushTimer.unref?.();
  }

  private broadcast(message: BoardServerMessage): void {
    const raw = JSON.stringify(message);
    for (const client of this.clients) {
      try {
        client.socket.send(raw);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  private onConnection(socket: WebSocket): void {
    const client: HubClient = { socket, alive: true };
    this.clients.add(client);
    this.log?.info('WEB_CLIENT_CONNECTED', '看板接入', { clients: this.clients.size });

    socket.on('message', (raw: unknown) => {
      const parsed = parseClientMessage(raw);
      if (parsed === null) return;
      // 每次（重）连都补一份全量快照：事件可能已丢，状态以快照为准。
      this.sendSnapshot(socket, parsed.lastRevision === undefined ? 'initial' : 'reconnect', parsed.lastRevision);
    });
    socket.on('pong', () => {
      client.alive = true;
    });
    socket.on('close', () => {
      this.clients.delete(client);
      this.log?.info('WEB_CLIENT_DISCONNECTED', '看板断开', { clients: this.clients.size });
    });
    socket.on('error', () => {
      this.clients.delete(client);
    });
  }

  /** 发全量快照。`stale` 为 true 表示客户端上次见到的修订号已经落后。 */
  private sendSnapshot(socket: WebSocket, reason: 'initial' | 'reconnect', lastRevision?: number): void {
    const snapshot = this.snapshotProvider();
    const message: BoardSnapshotMessage = {
      type: 'snapshot',
      reason,
      at: new Date().toISOString(),
      snapshot: { ...snapshot, revision: Math.max(snapshot.revision, this.revision) },
    };
    try {
      socket.send(JSON.stringify(message));
    } catch {
      return;
    }
    this.log?.info('WEB_SNAPSHOT_SENT', '已下发全量快照', { reason, stale: lastRevision !== undefined && lastRevision < snapshot.revision, clients: this.clients.size });
  }
}

function parseClientMessage(raw: unknown): BoardClientMessage | null {
  const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  try {
    const parsed = JSON.parse(text) as { type?: unknown; lastRevision?: unknown };
    if (parsed.type !== 'resume') return null;
    return typeof parsed.lastRevision === 'number' ? { type: 'resume', lastRevision: parsed.lastRevision } : { type: 'resume' };
  } catch {
    return null;
  }
}

/* ── 客户端：断线自动重连 ───────────────────────────────────────────────── */

export interface ReconnectingBoardClientOptions {
  readonly url: string;
  /** 便于测试注入替身；默认用 `ws` 的 WebSocket */
  readonly WebSocketImpl?: unknown;
  readonly minReconnectionDelay?: number;
  readonly maxReconnectionDelay?: number;
  /** 退避增长系数，默认 1.3（与参考实现一致） */
  readonly reconnectionDelayGrowFactor?: number;
  /** 一次连接至少在线这么久才把重试计数清零，默认 5000ms */
  readonly minUptime?: number;
  /** 建连超时，默认 4000ms */
  readonly connectionTimeout?: number;
  readonly maxRetries?: number;
  readonly maxEnqueuedMessages?: number;
  readonly onEvent?: (event: BoardEvent) => void;
  readonly onSnapshot?: (message: BoardSnapshotMessage) => void;
  readonly onStatus?: (status: 'connecting' | 'open' | 'closed') => void;
  readonly logger?: (message: string, extra?: unknown) => void;
}

interface MinimalSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(name: string, fn: (ev: unknown) => void): void;
  on?(name: string, fn: (...args: unknown[]) => void): void;
  removeAllListeners?(): void;
}

const DEFAULT_MIN_DELAY = 1_000;
const DEFAULT_MAX_DELAY = 10_000;

/**
 * 看板侧的常驻客户端：断线自动重连、重连后补拉全量快照、连上前排队不丢事件。
 *
 * 退避形状照搬参考实现里的成熟做法：`min * grow^(retry-1)` 并封顶，
 * 只有在线超过 `minUptime` 才认为这次连接健康、把重试计数清零——
 * 否则「连上就秒断」会让重连间隔永远停在最小值，把服务打满。
 */
export class ReconnectingBoardClient extends EventEmitter {
  private readonly opts: Required<
    Pick<
      ReconnectingBoardClientOptions,
      'url' | 'minReconnectionDelay' | 'maxReconnectionDelay' | 'reconnectionDelayGrowFactor' | 'minUptime' | 'connectionTimeout' | 'maxRetries' | 'maxEnqueuedMessages'
    >
  > &
    ReconnectingBoardClientOptions;

  private socket: MinimalSocket | null = null;
  private retryCount = 0;
  private shouldReconnect = true;
  private connectLock = false;
  /**
   * 本次连接尝试是否已「结算」过。
   *
   * 建连失败时底层会**先 error 再 close**，两个事件都通向 `disconnectSocket()`。
   * 若不去重，一次失败会排两次重连：同一个 retryCount 打出两行相同间隔的日志，
   * 后一条还把前一条的定时器顶掉，退避序列就不再是 40 → 80 → 90 了。
   */
  private settled = false;
  private connectTimer: NodeJS.Timeout | null = null;
  private uptimeTimer: NodeJS.Timeout | null = null;
  private openedAt = 0;
  private messageQueue: string[] = [];
  /** 已收到的最高修订号；重连时带给服务端，服务端据此判定 reconnect */
  private lastRevision: number | undefined;
  private snapshotCount = 0;
  private eventCount = 0;

  constructor(options: ReconnectingBoardClientOptions) {
    super();
    this.opts = {
      minReconnectionDelay: DEFAULT_MIN_DELAY,
      maxReconnectionDelay: DEFAULT_MAX_DELAY,
      reconnectionDelayGrowFactor: 1.3,
      minUptime: 5_000,
      connectionTimeout: 4_000,
      maxRetries: Number.POSITIVE_INFINITY,
      maxEnqueuedMessages: Number.POSITIVE_INFINITY,
      ...options,
    };
  }

  /** 最近一次收到的快照条数：重连测试用它证明「确实补拉了」。 */
  snapshotsReceived(): number {
    return this.snapshotCount;
  }

  eventsReceived(): number {
    return this.eventCount;
  }

  /** 当前重试次数（测试与看板状态灯用）。 */
  retries(): number {
    return this.retryCount;
  }

  /** 下次重连的等待时长（毫秒）；不在重连中返回 null。 */
  nextDelayMs(): number | null {
    if (this.connectTimer === null) return null;
    return this.nextDelay();
  }

  isOpen(): boolean {
    return this.socket !== null && this.uptimeTimer !== null;
  }

  start(): void {
    this.shouldReconnect = true;
    this.connect();
  }

  /** 主动关闭；不再重连。 */
  close(code = 1000, reason = 'client-close'): void {
    this.shouldReconnect = false;
    this.clearTimers();
    const socket = this.socket;
    if (socket === null) return;
    this.socket = null;
    // 先挂一个空 error 监听：断开后迟到的 socket 错误会变成 unhandled，
    // 直接把整个看板进程带走（参考实现里同一个坑）。
    const absorbLateSocketError = (): void => {};
    try {
      socket.addEventListener?.('error', absorbLateSocketError);
      socket.on?.('error', absorbLateSocketError);
    } catch {
      /* 某些实现不支持，忽略 */
    }
    try {
      socket.close(code, reason);
    } catch {
      /* 已关闭 */
    }
    this.emit('status', 'closed');
  }

  /** 发送一条出站消息；未连上时排队，连上后按序补发。 */
  send(data: string): void {
    if (this.socket === null) {
      if (this.messageQueue.length >= this.opts.maxEnqueuedMessages) this.messageQueue.shift();
      this.messageQueue.push(data);
      return;
    }
    try {
      this.socket.send(data);
    } catch {
      this.messageQueue.push(data);
    }
  }

  /** 下次重连的等待时长：指数退避 + 封顶。 */
  private nextDelay(): number {
    const delay = this.opts.minReconnectionDelay * Math.pow(this.opts.reconnectionDelayGrowFactor, this.retryCount - 1);
    return Math.round(Math.min(delay, this.opts.maxReconnectionDelay));
  }

  private clearTimers(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.uptimeTimer !== null) {
      clearTimeout(this.uptimeTimer);
      this.uptimeTimer = null;
    }
  }

  private connect(): void {
    if (this.connectLock) return;
    if (!this.shouldReconnect) return;
    this.connectLock = true;
    this.retryCount += 1;
    this.settled = false;
    this.emit('status', 'connecting');

    const Impl = (this.opts.WebSocketImpl ?? defaultWebSocketImpl()) as new (url: string) => MinimalSocket;
    let socket: MinimalSocket;
    try {
      socket = new Impl(this.opts.url);
    } catch (err) {
      this.connectLock = false;
      this.opts.logger?.('建连失败，转入退避重连', err);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.connectTimer = setTimeout(() => this.handleTimeout(), this.opts.connectionTimeout);
    this.connectTimer.unref?.();

    // 只挂一套监听：`ws` 的 WebSocket 同时有 `.on` 和 `.addEventListener`，
    // 两套都挂会让同一条报文被处理两次（快照计数翻倍、事件重复投递）。
    // error / close 走同一个 once 闸：一次失败只结算一次、只排一次重连。
    const settleOnce = (fn: () => void): (() => void) => () => {
      if (this.settled) return;
      this.settled = true;
      fn();
    };
    const onError = settleOnce(() => this.handleError());
    const onClose = settleOnce(() => this.handleClose());
    if (typeof socket.on === 'function') {
      socket.on('open', () => this.handleOpen());
      socket.on('error', onError);
      socket.on('close', onClose);
      socket.on('message', (raw: unknown) => this.handleMessage(raw));
    } else if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('open', () => this.handleOpen());
      socket.addEventListener('error', onError);
      socket.addEventListener('close', onClose);
      socket.addEventListener('message', (ev: unknown) => this.handleMessage((ev as { data?: unknown } | undefined)?.data));
    }
  }

  private handleOpen(): void {
    this.clearTimers();
    this.connectLock = false;
    this.settled = false; // 建成功了，这次连接还没结束，后面真断线时才结算
    this.openedAt = Date.now();
    this.emit('status', 'open');
    // 主动声明「我上次见到第几版」，让服务端知道这是恢复而非首连。
    const resume: BoardResumeMessage = this.lastRevision === undefined ? { type: 'resume' } : { type: 'resume', lastRevision: this.lastRevision };
    try {
      this.socket?.send(JSON.stringify(resume));
    } catch {
      /* 下一轮重连再发 */
    }
    const queued = this.messageQueue;
    this.messageQueue = [];
    for (const item of queued) this.send(item);
  }

  private handleMessage(raw: unknown): void {
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String((raw as { data?: unknown })?.data ?? raw);
    let parsed: BoardServerMessage;
    try {
      parsed = JSON.parse(text) as BoardServerMessage;
    } catch {
      return;
    }
    if (parsed.type === 'snapshot') {
      this.snapshotCount += 1;
      this.lastRevision = parsed.snapshot.revision;
      // 在线时间够长才算这次连接健康，重试计数才清零。
      if (this.uptimeTimer === null) {
        this.uptimeTimer = setTimeout(() => this.acceptOpen(), this.opts.minUptime);
        this.uptimeTimer.unref?.();
      }
      this.opts.onSnapshot?.(parsed);
      this.emit('snapshot', parsed);
      return;
    }
    if (parsed.type === 'batch') {
      for (const event of parsed.events) this.deliverEvent(event);
      return;
    }
    if (parsed.type === 'event') this.deliverEvent(parsed);
  }

  private deliverEvent(event: BoardEvent): void {
    this.eventCount += 1;
    if (event.revision > 0) {
      if (this.lastRevision !== undefined && event.revision <= this.lastRevision) return; // 重复投递，丢弃
      this.lastRevision = event.revision;
    }
    this.opts.onEvent?.(event);
    this.emit('event', event);
  }

  private acceptOpen(): void {
    this.uptimeTimer = null;
    this.retryCount = 0;
  }

  private handleTimeout(): void {
    this.connectTimer = null;
    this.settled = true; // 超时本身就是这次尝试的结论，迟到的 error/close 不再重复排重连
    this.opts.logger?.('建连超时，准备重连');
    this.handleError();
  }

  private handleError(): void {
    this.disconnectSocket();
  }

  private handleClose(): void {
    this.disconnectSocket();
  }

  private disconnectSocket(): void {
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    this.connectLock = false;
    if (socket !== null) {
      const absorbLateSocketError = (): void => {};
      try {
        socket.addEventListener?.('error', absorbLateSocketError);
        socket.on?.('error', absorbLateSocketError);
      } catch {
        /* 忽略 */
      }
      try {
        socket.close(4000, 'reconnect');
      } catch {
        /* 已关闭 */
      }
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.shouldReconnect) {
      this.emit('status', 'closed');
      return;
    }
    if (this.retryCount > this.opts.maxRetries) {
      this.shouldReconnect = false;
      this.emit('status', 'closed');
      return;
    }
    const delay = this.nextDelay();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      this.connect();
    }, delay);
    this.connectTimer.unref?.();
    this.opts.logger?.(`重连已排期，间隔 ${delay}ms（第 ${this.retryCount} 次）`);
  }
}

function defaultWebSocketImpl(): unknown {
  // 运行时才 require：测试可注入替身，不让 ws 成为模块加载期硬依赖
  return createRequire(import.meta.url)('ws').WebSocket;
}
