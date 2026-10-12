/**
 * MLLP 入站服务端：TCP 监听、连接集合生命周期、连接数指标、端口占用退出与连接强制回收。
 *
 * 源参考对照（见 round 根 `spec.md → ## 7. 开源对照` 与 `## 8. 参考地基`）：
 * 参考实现 `github_ref/medplum/packages/hl7/src/server.ts` 的 `start()` 用
 * `net.createServer` 监听端口，每个 socket 包一层连接对象放进 `connections: Set`，
 * 连接 `close` 事件里从集合删除（:14-24）；`DEFAULT_FORCE_DRAIN_TIMEOUT_MS = 10_000`
 * 作为 `stop()` 的强制回收上限（:8）；`EADDRINUSE` 时走
 * `server.close(() => sleep(50).then(() => listenOnPort(port)))` 重试（:98-107）。
 * 本产品沿用这套运行主路径，并按院内运维口径做了两处收紧：
 *
 * 1. **端口占用不再无限重试**。参考实现在 `EADDRINUSE` 时自己重试监听；
 *    但超声科现场更常见的情况是「上一个进程没退干净 / 别的设备占着 2575」。
 *    运维要的是**一条能定位的错误码**，不是一个默默重试的服务。所以本产品
 *    `start()` 直接以 `MLLP_PORT_IN_USE` 失败（`retryable: true`，
 *    带 `retryAfterMs`），由调用方决定重试节奏（进程守护、运维脚本），
 *    并提供 `startWithRetry()` 做**有界**重试，绝不静默挂起。
 * 2. **强制回收前先让连接自己收尾**。`stop()` 先停止接受新连接、给在途连接
 *    优雅关闭窗口（默认 10s，与参考实现同值），超时再 `destroy`，
 *    并把「被强制断开」的条数计入指标——被强断的连接意味着对端那次回传没有拿到 ACK，
 *    运维需要据此回查 RIS 是否需要重发。
 *
 * **纪律**：本模块只管传输（连、断、留不留、留多久），不碰业务判定；
 * 报文怎么处理由注入的 `handler` 决定，回 ACK 由连接层按 handler 的结论发出。
 */

import net from 'node:net';

import type { SupportedEncoding } from '../config.js';
import type { Db } from '../db/index.js';
import {
  MllpConnection,
  type AckCode,
  type AckDecision,
  type MllpConnectionMetrics,
  type MllpConnectionOptions,
  type MllpEnhancedMode,
  type MllpLogSink,
  type MessageHandler,
} from './mllp-connection.js';
import { dispatchInboundMessage, type DispatchResult } from './dispatch.js';

/** 强制回收的默认等待上限（与参考实现 `DEFAULT_FORCE_DRAIN_TIMEOUT_MS` 同值）。 */
export const DEFAULT_FORCE_DRAIN_TIMEOUT_MS = 10_000;
/** 端口占用时的建议重试间隔（与参考实现 sleep(50) 同量级）。 */
export const DEFAULT_PORT_RETRY_DELAY_MS = 50;

export const MLLP_SERVER_ERROR_CODES = ['MLLP_PORT_IN_USE', 'MLLP_LISTEN_FAILED', 'MLLP_NOT_RUNNING'] as const;
export type MllpServerErrorCode = (typeof MLLP_SERVER_ERROR_CODES)[number];

export class MllpServerError extends Error {
  readonly retryable: boolean;
  readonly port: number;
  readonly retryAfterMs: number;

  constructor(
    readonly code: MllpServerErrorCode,
    message: string,
    args: { readonly port: number; readonly retryable: boolean; readonly retryAfterMs?: number; readonly cause?: unknown },
  ) {
    super(message);
    this.name = 'MllpServerError';
    this.port = args.port;
    this.retryable = args.retryable;
    this.retryAfterMs = args.retryAfterMs ?? 0;
    if (args.cause !== undefined) this.cause = args.cause;
  }
}

export interface MllpServerOptions {
  /** 监听端口，来自配置 `inbound.port`（默认 2575） */
  readonly port: number;
  /** 监听地址；默认回环以外全网卡，便于 RIS 从院区内网接入 */
  readonly host?: string;
  /** 报文处理入口（业务侧注入） */
  readonly handler: MessageHandler;
  /** 编码协商候选 */
  readonly encodings?: readonly SupportedEncoding[];
  /** 连接初始编码；缺省取候选表首项 */
  readonly encoding?: SupportedEncoding;
  readonly enhancedMode?: MllpEnhancedMode;
  readonly idleTimeoutMs?: number;
  readonly maxMessageBytes?: number;
  readonly gracefulCloseTimeoutMs?: number;
  readonly applicationName?: string;
  readonly logSink?: MllpLogSink;
}

export interface MllpServerStopOptions {
  /**
   * 强制回收等待上限（毫秒）。默认 10s（与参考实现同值）；
   * 传 `-1` 表示**不强制回收**，等到所有连接自然关闭为止（与参考实现 `stop({forceDrainTimeoutMs:-1})` 的语义一致）。
   */
  readonly forceDrainTimeoutMs?: number;
}

export interface MllpServerMetrics {
  readonly port: number | null;
  readonly listening: boolean;
  /** 当前在线连接数（= 连接集合大小） */
  readonly connectionCount: number;
  readonly totalConnectionsAccepted: number;
  readonly totalConnectionsClosed: number;
  readonly framesReceived: number;
  readonly messagesDispatched: number;
  readonly ackSent: number;
  readonly ackErrors: number;
  readonly orphanAcks: number;
  /** 因空闲被回收的连接数 */
  readonly idleClosedCount: number;
  /** 停机时被强制断开的连接数（这些连接的对端没拿到 ACK，需回查） */
  readonly forceDrainedCount: number;
}

export class MllpInboundServer {
  private server: net.Server | null = null;
  private readonly connections = new Set<MllpConnection>();
  private boundPort: number | null = null;
  private listening = false;
  private forceDrainedCount = 0;
  private idleClosedCount = 0;
  private totalAccepted = 0;
  private totalClosed = 0;

  constructor(private readonly options: MllpServerOptions) {}

  get port(): number | null {
    return this.boundPort;
  }

  isListening(): boolean {
    return this.listening;
  }

  /** 当前连接集合快照（只读）。 */
  getConnections(): readonly MllpConnection[] {
    return [...this.connections];
  }

  getMetrics(): MllpServerMetrics {
    const perConnection = [...this.connections];
    return {
      port: this.boundPort,
      listening: this.listening,
      connectionCount: this.connections.size,
      totalConnectionsAccepted: this.totalAccepted,
      totalConnectionsClosed: this.totalClosed,
      framesReceived: perConnection.reduce((sum, c) => sum + c.getMetrics().framesReceived, 0),
      messagesDispatched: this.totalMessagesDispatched + perConnection.reduce((sum, c) => sum + c.getMetrics().messagesDispatched, 0),
      ackSent: this.totalAckSent + perConnection.reduce((sum, c) => sum + c.getMetrics().ackSent, 0),
      ackErrors: this.totalAckErrors + perConnection.reduce((sum, c) => sum + c.getMetrics().ackErrors, 0),
      orphanAcks: this.totalOrphanAcks + perConnection.reduce((sum, c) => sum + c.getMetrics().orphanAcks, 0),
      idleClosedCount: this.idleClosedCount,
      forceDrainedCount: this.forceDrainedCount,
    };
  }

  /* 已关闭连接的历史计数（关闭后其指标不再在连接集合里） */
  private totalMessagesDispatched = 0;
  private totalAckSent = 0;
  private totalAckErrors = 0;
  private totalOrphanAcks = 0;

  /**
   * 开始监听。端口占用时以 `MLLP_PORT_IN_USE` 明确失败并保持可重试。
   *
   * 返回实际绑定到的端口（配置端口传 0 时由系统分配空闲端口）。
   */
  async start(): Promise<number> {
    if (this.server !== null) {
      throw new MllpServerError('MLLP_LISTEN_FAILED', `端口 ${this.options.port} 的 MLLP 监听已启动，勿重复启动`, {
        port: this.options.port,
        retryable: false,
      });
    }
    const port = this.options.port;
    const server = net.createServer((socket) => this.onConnection(socket));
    this.server = server;

    try {
      const bound = await new Promise<number>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException): void => {
          server.removeListener('listening', onListening);
          if (error.code === 'EADDRINUSE') {
            reject(
              new MllpServerError('MLLP_PORT_IN_USE', `MLLP 端口 ${port} 已被占用：超声工作站回传通道无法建立。请确认上一个准入节点进程已退出，或改配 MLLP_PORT`, {
                port,
                retryable: true,
                retryAfterMs: DEFAULT_PORT_RETRY_DELAY_MS,
                cause: error,
              }),
            );
            return;
          }
          reject(
            new MllpServerError('MLLP_LISTEN_FAILED', `MLLP 端口 ${port} 监听失败：${error.message}`, {
              port,
              retryable: false,
              cause: error,
            }),
          );
        };
        const onListening = (): void => {
          server.removeListener('error', onError);
          resolve((server.address() as net.AddressInfo).port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, this.options.host ?? '0.0.0.0');
      });

      this.boundPort = bound;
      this.listening = true;
      this.log('info', 'MLLP_SERVER_LISTENING', `超声回传入站通道已监听 MLLP 端口 ${bound}（RIS / 超声工作站长连接接入）`, {
        port: bound,
      });
      return bound;
    } catch (error) {
      this.server = null;
      try {
        server.close();
      } catch {
        // 监听失败时 close 可能同步抛错，忽略即可
      }
      throw error;
    }
  }

  /**
   * 有界重试启动：仅对 `MLLP_PORT_IN_USE` 重试（端口占用是**瞬时**的——
   * 上一个进程正在退出的那几秒内端口还没释放），其余错误立即抛出。
   * `attempts` 用尽后把最后一次错误原样抛出，不吞。
   */
  async startWithRetry(options: { readonly attempts?: number; readonly delayMs?: number } = {}): Promise<number> {
    const attempts = options.attempts ?? 3;
    const delayMs = options.delayMs ?? DEFAULT_PORT_RETRY_DELAY_MS;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await this.start();
      } catch (error) {
        lastError = error;
        if (!(error instanceof MllpServerError) || !error.retryable || attempt === attempts) throw error;
        this.log('warn', 'MLLP_PORT_IN_USE_RETRY', `MLLP 端口 ${this.options.port} 被占用，第 ${attempt}/${attempts} 次启动失败，${delayMs}ms 后重试`, {
          port: this.options.port,
          attempt,
          attempts,
        });
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, error instanceof MllpServerError ? Math.max(error.retryAfterMs, delayMs) : delayMs);
          timer.unref?.();
        });
      }
    }
    throw lastError;
  }

  /**
   * 停机：先停止接受新连接，再给在途连接优雅关闭窗口，超时强制断开。
   * `forceDrainTimeoutMs = -1` 时不强制回收，等连接自然关闭。
   */
  async stop(options: MllpServerStopOptions = {}): Promise<void> {
    const forceDrainTimeoutMs = options.forceDrainTimeoutMs ?? DEFAULT_FORCE_DRAIN_TIMEOUT_MS;
    const server = this.server;
    const connections = [...this.connections];
    this.server = null;

    // close() 只停新连接，已建立的 socket 交给下面的优雅关闭（不调 closeAllConnections：
    // 那会把在途连接直接 destroy 掉，等于跳过了 ACK 回写的窗口）。
    // **注意不要在这里 await close() 的回调**：Node 的 server.close 回调要等**所有**连接都结束
    // 才触发，若在途连接还挂着就 await，会先把停机卡死、连下面的强制回收都走不到。
    // 这里只启动 close 并把完成信号存下来，在途连接 drain 之后再等它。
    let markServerClosed: () => void = () => undefined;
    const serverClosed = new Promise<void>((resolve) => {
      markServerClosed = resolve;
    });
    if (server !== null && this.listening) server.close(() => markServerClosed());
    this.listening = false;

    if (connections.length === 0) {
      await serverClosed;
      this.log('info', 'MLLP_SERVER_STOPPED', `超声回传入站通道已停止监听端口 ${this.boundPort ?? '未监听'}`);
      return;
    }

    this.log('info', 'MLLP_DRAIN_STARTED', `端口 ${this.boundPort ?? '未监听'} 已停止接受新连接，正在对 ${connections.length} 条在途连接做优雅关闭（上限 ${forceDrainTimeoutMs}ms）`, {
      connectionCount: connections.length,
      forceDrainTimeoutMs,
    });

    if (forceDrainTimeoutMs < 0) {
      await Promise.all(connections.map((c) => c.close('server-drain')));
      await serverClosed;
      this.log('info', 'MLLP_DRAINED', `${connections.length} 条在途连接已自然关闭（未启用强制回收）`, {
        connectionCount: connections.length,
      });
      return;
    }

    const closed = Promise.all(connections.map((c) => c.close('server-drain')));
    let timer: NodeJS.Timeout | null = null;
    const forced = new Promise<typeof connections>((resolve) => {
      timer = setTimeout(() => resolve(connections), forceDrainTimeoutMs);
      timer.unref?.();
    });
    const survivors = await Promise.race([closed.then(() => [] as typeof connections), forced]);
    if (timer !== null) clearTimeout(timer);

    if (survivors.length > 0) {
      this.forceDrainedCount += survivors.length;
      for (const connection of survivors) connection.socket.destroy();
      this.log('warn', 'MLLP_FORCE_DRAINED', `${survivors.length} 条在途连接在 ${forceDrainTimeoutMs}ms 内未自然结束，已强制断开；这些连接的对端未收到 ACK，需回查 RIS 是否需要重发`, {
        forceDrainedCount: survivors.length,
        forceDrainTimeoutMs,
      });
    }
    this.log('info', 'MLLP_DRAINED', `端口 ${this.boundPort ?? '未监听'} 停机完成，自然关闭 ${connections.length - survivors.length} 条，强制断开 ${survivors.length} 条`, {
      forceDrainedCount: survivors.length,
    });
    // 强制断开后 socket 已销毁，监听句柄的 close 回调这时才可能到；显式等它，确保 stop() 返回即彻底停干净
    await serverClosed;
  }

  /* ── 内部实现 ───────────────────────────────────────────────────── */

  private onConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    // 只传确实配置了的项，缺省一律交给连接层自己的默认值（编码候选、空闲阈值、优雅关闭上限）
    const connectionOptions: MllpConnectionOptions = {
      ...(this.options.encodings === undefined ? {} : { encodings: this.options.encodings }),
      ...(this.options.encoding === undefined ? {} : { encoding: this.options.encoding }),
      ...(this.options.enhancedMode === undefined ? {} : { enhancedMode: this.options.enhancedMode }),
      ...(this.options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: this.options.idleTimeoutMs }),
      ...(this.options.maxMessageBytes === undefined ? {} : { maxMessageBytes: this.options.maxMessageBytes }),
      ...(this.options.gracefulCloseTimeoutMs === undefined ? {} : { gracefulCloseTimeoutMs: this.options.gracefulCloseTimeoutMs }),
      ...(this.options.applicationName === undefined ? {} : { applicationName: this.options.applicationName }),
      ...(this.options.logSink === undefined ? {} : { logSink: this.options.logSink }),
    };

    const connection = new MllpConnection(socket, this.options.handler, connectionOptions);
    this.connections.add(connection);
    this.totalAccepted += 1;

    connection.on('idleTimeout', () => {
      this.idleClosedCount += 1;
    });
    connection.on('orphanAck', () => {
      this.log('warn', 'MLLP_ORPHAN_ACK_TOTAL', `连接 ${connection.connectionId} 收到孤儿 ACK，累计 ${connection.getMetrics().orphanAcks} 条`, {
        connectionId: connection.connectionId,
      });
    });
    connection.on('protocolError', (detail: unknown) => {
      this.log('error', 'MLLP_PROTOCOL_ERROR', `连接 ${connection.connectionId} 协议异常：${JSON.stringify(detail)}`, {
        connectionId: connection.connectionId,
      });
    });
    connection.on('closed', (metrics: MllpConnectionMetrics) => {
      this.connections.delete(connection);
      this.totalClosed += 1;
      this.totalMessagesDispatched += metrics.messagesDispatched;
      this.totalAckSent += metrics.ackSent;
      this.totalAckErrors += metrics.ackErrors;
      this.totalOrphanAcks += metrics.orphanAcks;
      this.log('info', 'MLLP_CONNECTION_CLOSED', `连接 ${connection.connectionId} 已从连接集合移除，当前在线 ${this.connections.size} 条`, {
        connectionId: connection.connectionId,
        connectionCount: this.connections.size,
      });
    });
    connection.on('connectionError', (error: Error) => {
      this.log('error', 'MLLP_CONNECTION_ERROR', `连接 ${connection.connectionId} 出错：${error.message}`, {
        connectionId: connection.connectionId,
      });
    });
  }

  private log(
    level: 'info' | 'warn' | 'error',
    code: string,
    message: string,
    extra: Record<string, string | number | boolean | null> = {},
  ): void {
    const sink = this.options.logSink;
    const entry = { level, code, message, connectionId: '', ...extra } as Parameters<MllpLogSink>[0];
    if (sink) {
      sink(entry);
      return;
    }
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), component: 'mllp-server', ...entry })}\n`);
  }
}

/* ── 与入站编排的接线 ────────────────────────────────────────────────── */

/** 入站编排给出的确认码 → HL7 确认码。 */
export function decideAckCode(reasonCode: string | null): AckCode {
  if (reasonCode === null) return 'AA';
  // 报文本身对不上（结构不合法、键缺失、键冲突）→ 数据错误 AE：对端改报文重发即可
  if (reasonCode.startsWith('HL7_') || reasonCode.startsWith('BIND_')) return 'AE';
  // 本节点处理失败（落库失败、非法状态迁移、判定钩子异常）→ 应用拒绝 AR：要人工介入
  return 'AR';
}

export interface DispatchAckHandlerOptions {
  /** 透传给入站编排的可选项（如 onJudgment） */
  readonly dispatchOptions?: Parameters<typeof dispatchInboundMessage>[2];
  /** 落进 MSA-3 的原因码是否一并写出（默认写，帮助现场定位） */
  readonly includeReasonCode?: boolean;
}

/**
 * 把传输层接到业务主路径：入站编排（`dispatchInboundMessage`）判定一条已解码报文，
 * 本函数只把结论翻译成确认码。**传输层不解释业务语义，业务层不碰字节。**
 */
export function createDispatchAckHandler(db: Db, options: DispatchAckHandlerOptions = {}): MessageHandler {
  return (content: string): AckDecision => {
    let result: DispatchResult;
    try {
      result = dispatchInboundMessage(db, content, options.dispatchOptions ?? {});
    } catch (error) {
      // 编排层约定不抛异常；真抛了也只能转成 AR，不能让整条连接断掉
      return { code: 'AR', text: `准入处理异常：${error instanceof Error ? error.message : String(error)}` };
    }
    if (result.ok) {
      return { code: 'AA', text: options.includeReasonCode === false ? '' : `已受理：${result.outcome}` };
    }
    const code = decideAckCode(result.reasonCode);
    const reason = options.includeReasonCode === false ? result.message : `${result.reasonCode}：${result.message}`;
    return { code, text: reason };
  };
}

export type { AckCode, AckDecision, MessageHandler, MllpLogSink, MllpEnhancedMode };