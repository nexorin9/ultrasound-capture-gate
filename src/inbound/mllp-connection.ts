/**
 * MLLP 入站连接层：TCP 长连接 → VT/FS/CR 分帧 → 按连接编码解码 → 回 ACK。
 *
 * 源参考对照（见 round 根 `spec.md → ## 7. 开源对照` 与 `## 8. 参考地基`）：
 * 参考实现 `github_ref/medplum/packages/hl7/src/connection.ts` 的
 * `parseMessages()`（:232-283）做两件事——**按 VT 起、FS+CR 止切帧**，并把
 * **未成帧的尾包留在 `this.chunks` 里等下一个 chunk**；`sendImpl()`（:192-201）
 * 用 `iconv.encode(replyString, this.encoding)` 加 VT/FS/CR 三字节回写；
 * 构造器（:61-73）持有 `socket / encoding / enhancedMode`，:124-130 按
 * `enhancedMode` 决定先发 CA 提交确认还是 AA 应用确认，:154/:162-178 对
 * 「找不到对应待回 ACK 的确认报文」只记警告（本产品记为孤儿 ACK 计数）。
 * 参考服务端 `github_ref/medplum/packages/hl7/src/server.ts` 用
 * `connections: Set` 管理连接生命周期、`DEFAULT_FORCE_DRAIN_TIMEOUT_MS = 10_000`
 * 强制回收残留连接，并对 `EADDRINUSE` 做重试处理。
 *
 * 本产品沿用同一条运行主路径，但边界更严，三处差异都有业务理由：
 *
 * 1. **先分帧后解码**。参考实现同样是在切出完整帧之后才 `iconv.decode()`，
 *    本产品把它作为硬约束：gb18030 的中文字符可能横跨两个 TCP chunk，
 *    若逐 chunk 解码会把「半个汉字」变成替换字符并污染部位/注释字段。
 *    因此**按字节累积到 FS+CR 才解码**，绝不按 chunk 解码。
 * 2. **编码按连接协商，且读 MSH-18 定夺**。RIS 与超声工作站的报文编码不一定相同，
 *    现场常见一台工作站发 gb18030、另一台发 utf-8。连接建立时先按候选顺序取默认，
 *    每条报文再按 MSH-18（字符集标识，HL7 规定为 ASCII 标识串）校正；
 *    MSH-18 认不出来时**保留连接级默认值并记一条日志**，不猜、不静默换编码。
 * 3. **ACK 由业务结论决定，不由连接层决定**。连接层只负责把判定结果（AA/AE/AR）
 *    编成合法 ACK 帧写回；「这条报文收不收」由入站编排给出，传输层绝不替业务做主。
 *
 * **纪律**：
 * 1. 本模块**不抛异常到 socket 事件循环**：一条报文对不上是超声现场常态，
 *    抛异常会把它放大成「整条 RIS 链路中断」。所有异常都转成结构化日志与计数。
 * 2. **不落患者可识别字段**：日志只带 MSH-10、编码、连接 id 与计数。
 * 3. 连接级计数（ACK 数、孤儿 ACK、帧数、残留字节）可被看板取用，
 *    是「某条回传为什么没进系统」的第一现场。
 */

import { EventEmitter } from 'node:events';
import net from 'node:net';

import iconv from 'iconv-lite';

import type { SupportedEncoding } from '../config.js';
import { splitMessage } from './parsers/segments.js';

/* ── MLLP 帧字节常量 ─────────────────────────────────────────────────── */

/** VT（Vertical Tab）= 帧起始字节 */
export const VT = 0x0b;
/** FS（File Separator）= 帧结束标记的起始字节 */
export const FS = 0x1c;
/** CR（Carriage Return）= 帧结束标记的第二个字节 */
export const CR = 0x0d;

/** 默认连接编码（与参考实现 `DEFAULT_ENCODING` 一致） */
export const DEFAULT_ENCODING: SupportedEncoding = 'utf-8';
/** 未配置协商候选时的默认候选顺序：先 utf-8，再 gb18030 */
export const DEFAULT_ENCODING_CANDIDATES: readonly SupportedEncoding[] = ['utf-8', 'gb18030'];
/** 优雅关闭等待上限（参考实现 `GRACEFUL_CLOSE_TIMEOUT_MS = 5000`） */
export const GRACEFUL_CLOSE_TIMEOUT_MS = 5_000;
/** 空闲连接回收阈值：15 分钟无任何字节即认为上游已死，回收连接 */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
/** 单连接未成帧缓冲上限：上游只发 VT 不发 FS+CR 时防止内存被吃光 */
export const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/* ── ACK 语义 ────────────────────────────────────────────────────────── */

/** 应用级确认码。AA=接受，AE=数据错误（报文本身不可用），AR=应用拒绝（本节点处理失败）。 */
export const ACK_CODES = ['AA', 'AE', 'AR'] as const;
export type AckCode = (typeof ACK_CODES)[number];

/**
 * 增强确认模式。
 * - `'aaMode'`：收到报文即回一条最终的应用级 ACK（本院 RIS / 工作站的常见期待，**本产品默认**）；
 * - `'standard'`：先回 CA 提交确认，再回应用级 ACK（对端分两阶段确认时用）；
 * - `undefined`：连接层不自动回 ACK，由上层自行决定。
 */
export type MllpEnhancedMode = 'standard' | 'aaMode' | undefined;

/** 业务侧给出的确认结论。`text` 会进 MSA-3，写入前一律做分隔符转义与截断。 */
export interface AckDecision {
  readonly code: AckCode;
  readonly text?: string;
}

/** 报文处理入口：拿到已解码报文文本，返回确认结论。 */
export type MessageHandler = (content: string, connection: MllpConnection) => AckDecision | Promise<AckDecision>;

/* ── 结构化日志 ──────────────────────────────────────────────────────── */

export const MLLP_LOG_LEVELS = ['info', 'warn', 'error'] as const;
export type MllpLogLevel = (typeof MLLP_LOG_LEVELS)[number];

export interface MllpLogEntry {
  readonly level: MllpLogLevel;
  /** 稳定事件码，便于日志聚合与看板取用 */
  readonly code: string;
  readonly message: string;
  /** 连接 id（本进程内自增）；无连接上下文时为空串 */
  readonly connectionId: string;
  readonly [field: string]: string | number | boolean | null | undefined;
}

/** 日志出口。默认写 stdout 一行 JSON；测试注入数组即可断言。 */
export type MllpLogSink = (entry: MllpLogEntry) => void;

function defaultLogSink(entry: MllpLogEntry): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), component: 'mllp', ...entry })}\n`);
}

/* ── 分帧（纯函数，可单独单测） ───────────────────────────────────────── */

/**
 * 从累积字节里切出所有完整帧，未成帧的尾包原样留在 `rest`。
 *
 * 与参考实现 `parseMessages()`（`connection.ts:232-283`）同形：帧间杂散字节跳过、
 * 未见 FS+CR 即视为报文未到齐（break 并把剩余全部留作残留）。
 * **返回的 raw 帧含首尾 VT/FS/CR**，解码时再剥掉。
 */
export function extractFrames(buffer: Buffer): { readonly frames: Buffer[]; readonly rest: Buffer } {
  const frames: Buffer[] = [];
  let idx = 0;

  while (idx < buffer.length) {
    // 跳过帧间杂散字节（部分工作站会在帧间塞 CRLF）
    while (idx < buffer.length && buffer[idx] !== VT) idx += 1;
    if (idx >= buffer.length) break;

    let end = -1;
    for (let i = idx + 1; i < buffer.length - 1; i += 1) {
      if (buffer[i] === FS && buffer[i + 1] === CR) {
        end = i + 1;
        break;
      }
    }
    // 未见结束标记即报文未到齐：剩余（含可能的半个多字节字符）全部留存
    if (end === -1) break;

    frames.push(buffer.subarray(idx, end + 1));
    idx = end + 1;
  }

  return { frames, rest: idx < buffer.length ? buffer.subarray(idx) : Buffer.alloc(0) };
}

/**
 * MSH 段的 ASCII 视图（1 字节 1 字符，gb18030 多字节原样呈现为乱码但**不影响分段**）。
 *
 * 用它读字段分隔符、编码字符与 MSH-18 字符集标识：HL7 规定 MSH-18 本身是 ASCII
 * 标识串，而字段分隔符/编码字符都是单字节 ASCII，因此即使 MSH-3/MSH-4 含中文机构名，
 * 按字节切分出的第 18 个字段位置依然准确。
 */
export function readMshHeader(frame: Buffer): {
  readonly fieldSeparator: string;
  readonly encodingCharacters: string;
  readonly charset: string | null;
} | null {
  // 帧首为 VT，取到帧尾的 CR（段结束）之间的字节即 MSH 段
  const body = frame.subarray(1, frame.length >= 3 ? frame.length - 2 : frame.length);
  let mshEnd = body.indexOf(CR);
  if (mshEnd === -1) mshEnd = body.length;
  const mshText = body.subarray(0, mshEnd).toString('latin1');
  if (!mshText.slice(0, 3).toUpperCase().startsWith('MSH')) return null;

  const fieldSeparator = mshText.charAt(3);
  if (fieldSeparator === '' || fieldSeparator.charCodeAt(0) < 0x20) return null;

  // 用 latin1 视图切分：latin1 下 1 字节 = 1 字符，段位下标不因中文机构名变成多字节而错位。
  // 注意这里是**纯文本切分**，不是 segments.ts 的 RawSegment 约定（后者在 fields[1] 补了
  // 一个编码字符副本，故 MSH-n 落在 fields[n]）：纯切分下 fields[0]='MSH'、fields[1]=MSH-2，
  // 因此 MSH-n 对应 fields[n-1]，MSH-18 字符集即 fields[17]。
  const fields = mshText.split(fieldSeparator);
  const encodingCharacters = fields[1] ?? '';
  const charset = fields[17]?.trim() ? fields[17].trim() : null;
  return { fieldSeparator, encodingCharacters, charset };
}

/**
 * 把 MSH-18 字符集标识映射到本节点支持的编码。
 *
 * 只认能确定对应关系的标识（`UNICODE UTF-8` / `GB18030` / `GBK` / `GB2312`）；
 * 认不出来（空、`UNICODE UTF-16`、厂商私有串）一律返回 null，由调用方保留默认值。
 */
export function resolveEncodingFromCharset(
  charset: string | null,
  candidates: readonly SupportedEncoding[],
): { readonly encoding: SupportedEncoding; readonly source: 'charset' } | null {
  if (charset === null || charset.trim() === '') return null;
  const normalized = charset.toUpperCase();
  for (const candidate of candidates) {
    if (candidate === 'utf-8' && /UTF-?8/.test(normalized)) return { encoding: 'utf-8', source: 'charset' };
    if (candidate === 'gb18030' && /(GB18030|GBK|GB2312)/.test(normalized)) return { encoding: 'gb18030', source: 'charset' };
  }
  return null;
}

/** 剥掉帧首 VT 与帧尾 FS+CR，再按连接编码解码。**只在完整帧上调用。** */
export function decodeFrame(frame: Buffer, encoding: SupportedEncoding): string {
  const content = frame.length >= 3 ? frame.subarray(1, frame.length - 2) : frame;
  return iconv.decode(content, encoding);
}

/** 按连接编码把确认报文编成 MLLP 帧（VT + 内容 + FS + CR）。 */
export function encodeFrame(content: string, encoding: SupportedEncoding): Buffer {
  const body = iconv.encode(content, encoding);
  return Buffer.concat([Buffer.from([VT]), body, Buffer.from([FS, CR])]);
}

/* ── ACK 报文构造 ────────────────────────────────────────────────────── */

const ACK_SEGMENT_TERMINATOR = '\r';
const MAX_ACK_TEXT_LENGTH = 120;
const DEFAULT_ACK_VERSION = '2.5';
export const DEFAULT_APPLICATION_NAME = 'ULTRASOUND-CAPTURE-GATE';

/**
 * MSA-3 文本清洗：分隔符与控制字符会让 ACK 结构错位（能写进去、回不去、解析器报错），
 * 一律替换为空格并截断。
 */
export function sanitizeAckText(text: string): string {
  const cleaned = text
    .replace(/[\^~\\|]/g, ' ')
    .replace(/[^ -~一-龥]/g, ' ')
    .trim();
  return cleaned.length > MAX_ACK_TEXT_LENGTH ? `${cleaned.slice(0, MAX_ACK_TEXT_LENGTH)}…` : cleaned;
}

function formatHl7Timestamp(now: Date): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

/** 从收到的 MSH 段取 ACK 需要回引的字段；取不到时用缺省值，保证 ACK 始终可解析。 */
function readAckContext(content: string): {
  readonly fieldSeparator: string;
  readonly encodingCharacters: string;
  readonly receivingApplication: string;
  readonly receivingFacility: string;
  readonly version: string;
} {
  const split = splitMessage(content);
  if (!split.ok) {
    return {
      fieldSeparator: '|',
      encodingCharacters: '^~\\&',
      receivingApplication: '',
      receivingFacility: '',
      version: DEFAULT_ACK_VERSION,
    };
  }
  const { value } = split;
  const msh = value.segments[0];
  const fieldAt = (position: number): string => {
    const raw = msh?.fields[position];
    return raw === undefined || raw.trim() === '' ? '' : raw.trim();
  };
  return {
    fieldSeparator: value.fieldSeparator,
    encodingCharacters: value.segments[0]?.fields[1] || '^~\\&',
    // 原报文的接收方（MSH-5/6）就是我们自己，回 ACK 时作为发送方署名回引
    receivingApplication: fieldAt(5),
    receivingFacility: fieldAt(6),
    version: fieldAt(12) || DEFAULT_ACK_VERSION,
  };
}

export interface BuildAckInput {
  /** 收到的报文全文（已解码） */
  readonly content: string;
  /** 确认码：AA / AE / AR（CA 仅在 standard 模式下由连接层先发） */
  readonly code: AckCode | 'CA';
  /** MSA-3 文本；写入前做转义与截断 */
  readonly text?: string;
  /** ACK 的 MSH-10；缺省自动生成 */
  readonly controlId?: string;
  /** 本节点发送方应用名（MSH-3） */
  readonly applicationName?: string;
  readonly now?: Date;
}

/**
 * 构造 ACK 报文文本。
 *
 * 结构：`MSH|^~\&|<本节点应用>|<本节点机构>|<原发送应用>|<原发送机构>|<时间>||ACK^O01^ACK|<新控制号>|P|<版本>|||AL|AL`
 * + `MSA|<码>|<原 MSH-10>|<文本>`。
 * MSH-15/16 置 `AL`（接受应用级确认），让对端知道本节点已确认接受它的确认模式。
 */
export function buildAckMessage(input: BuildAckInput): string {
  const ctx = readAckContext(input.content);
  const now = input.now ?? new Date();
  const controlId = input.controlId ?? `ACK${formatHl7Timestamp(now)}${Math.floor(Math.random() * 10000).toString().padStart(4, '0')}`;
  const senderApp = input.applicationName ?? ctx.receivingApplication ?? DEFAULT_APPLICATION_NAME;
  const senderFacility = ctx.receivingFacility;
  const receiverApp = ctx.receivingApplication;
  const receiverFacility = ctx.receivingFacility;

  const mshFields = [
    'MSH',
    ctx.encodingCharacters,
    senderApp,
    senderFacility,
    receiverApp,
    receiverFacility,
    formatHl7Timestamp(now),
    '',
    'ACK^O01^ACK',
    controlId,
    'P',
    ctx.version,
    '',
    '',
    'AL',
    'AL',
  ];
  const msh = mshFields.join(ctx.fieldSeparator);

  // MSA-2 必须原样回引收到的 MSH-10：上游正是靠它确认「我这条回传已被受理」
  const originalControlId = peekControlId(input.content) ?? '';
  const msaFields = ['MSA', input.code, originalControlId];
  const text = input.text === undefined ? '' : sanitizeAckText(input.text);
  if (text !== '') msaFields.push(text);
  const msa = msaFields.join(ctx.fieldSeparator);

  return `${msh}${ACK_SEGMENT_TERMINATOR}${msa}${ACK_SEGMENT_TERMINATOR}`;
}

/** 取收到的报文的 MSH-10；解析不了返回 null。 */
export function peekControlId(content: string): string | null {
  const split = splitMessage(content);
  if (!split.ok) return null;
  const raw = split.value.segments[0]?.fields[10];
  return raw === undefined || raw.trim() === '' ? null : raw.trim();
}

/** 是否是确认报文（含 MSA 段，或 MSH-9 动作码为 ACK / ACK^O01）。 */
export function isAcknowledgement(content: string): boolean {
  const split = splitMessage(content);
  if (!split.ok) return false;
  if (split.value.segments.some((s) => s.name === 'MSA')) return true;
  const raw = split.value.segments[0]?.fields[9] ?? '';
  return raw.trim().toUpperCase().startsWith('ACK^');
}

/* ── 连接 ────────────────────────────────────────────────────────────── */

export interface MllpConnectionOptions {
  /** 连接建立时的默认编码 */
  readonly encoding?: SupportedEncoding;
  /** 编码协商候选，按顺序优先匹配 */
  readonly encodings?: readonly SupportedEncoding[];
  readonly enhancedMode?: MllpEnhancedMode;
  /** 空闲多少毫秒无任何字节即回收连接 */
  readonly idleTimeoutMs?: number;
  /** 未成帧缓冲上限（字节）；超限即断开，防止只发 VT 的上游吃光内存 */
  readonly maxMessageBytes?: number;
  /** 优雅关闭等待上限，超时强制 destroy */
  readonly gracefulCloseTimeoutMs?: number;
  /** 取当前时间（ACK 时间戳与测试可确定性） */
  readonly now?: () => Date;
  readonly logSink?: MllpLogSink;
  /** 本节点发送方应用名，写进 ACK 的 MSH-3 */
  readonly applicationName?: string;
}

export interface MllpConnectionMetrics {
  readonly connectionId: string;
  readonly remoteAddress: string;
  readonly encoding: SupportedEncoding;
  readonly encodingSource: 'default' | 'charset';
  readonly framesReceived: number;
  readonly messagesDispatched: number;
  readonly ackSent: number;
  readonly ackErrors: number;
  readonly orphanAcks: number;
  readonly closedByIdleTimeout: boolean;
  readonly residualBytes: number;
}

let connectionSeq = 0;

export class MllpConnection extends EventEmitter {
  readonly socket: net.Socket;
  readonly connectionId: string;
  readonly remoteAddress: string;

  private readonly handler: MessageHandler;
  private readonly encodings: readonly SupportedEncoding[];
  private readonly enhancedMode: MllpEnhancedMode;
  private readonly idleTimeoutMs: number;
  private readonly maxMessageBytes: number;
  private readonly gracefulCloseTimeoutMs: number;
  private readonly now: () => Date;
  private readonly logSink: MllpLogSink;
  private readonly applicationName: string;

  private encoding: SupportedEncoding;
  private encodingSource: 'default' | 'charset' = 'default';
  /** 未成帧的残留字节（含可能的半个多字节字符） */
  private buffer: Buffer = Buffer.alloc(0);
  private idleTimer: NodeJS.Timeout | null = null;
  /** 报文处理串行队列：ACK 的先后顺序必须与收到顺序一致 */
  private queue: Promise<void> = Promise.resolve();
  private closing = false;
  private closedByIdleTimeout = false;
  private framesReceived = 0;
  private messagesDispatched = 0;
  private ackSent = 0;
  private ackErrors = 0;
  private orphanAcks = 0;

  constructor(socket: net.Socket, handler: MessageHandler, options: MllpConnectionOptions = {}) {
    super();
    connectionSeq += 1;
    this.socket = socket;
    this.connectionId = `c${connectionSeq}`;
    this.remoteAddress = `${socket.remoteAddress ?? 'unknown'}:${socket.remotePort ?? 0}`;
    this.handler = handler;
    this.encodings = options.encodings ?? DEFAULT_ENCODING_CANDIDATES;
    this.encoding = options.encoding ?? this.encodings[0] ?? DEFAULT_ENCODING;
    this.enhancedMode = options.enhancedMode ?? 'aaMode';
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    this.gracefulCloseTimeoutMs = options.gracefulCloseTimeoutMs ?? GRACEFUL_CLOSE_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
    this.logSink = options.logSink ?? defaultLogSink;
    this.applicationName = options.applicationName ?? DEFAULT_APPLICATION_NAME;

    this.log('info', 'MLLP_CONNECTED', `超声工作站/RIS 已接入：${this.remoteAddress}，初始编码 ${this.encoding}`);

    socket.on('data', (data: Buffer) => this.onData(data));
    socket.on('error', (error: Error) => {
      this.log('error', 'MLLP_SOCKET_ERROR', `连接 ${this.connectionId} 发生套接字错误：${error.message}`);
      this.emit('connectionError', error);
    });
    socket.on('close', () => {
      this.clearIdleTimer();
      this.log('info', 'MLLP_CLOSED', `连接 ${this.connectionId} 已关闭，共处理报文 ${this.messagesDispatched} 条`);
      this.emit('closed', this.getMetrics());
    });
    socket.on('end', () => {
      this.log('warn', 'MLLP_REMOTE_END', `连接 ${this.connectionId} 收到对端半关闭，等待残留帧后断开`);
    });

    this.armIdleTimer();
  }

  getEncoding(): SupportedEncoding {
    return this.encoding;
  }

  setEncoding(encoding: SupportedEncoding): void {
    this.encoding = encoding;
    this.encodingSource = 'default';
  }

  getEnhancedMode(): MllpEnhancedMode {
    return this.enhancedMode;
  }

  getMetrics(): MllpConnectionMetrics {
    return {
      connectionId: this.connectionId,
      remoteAddress: this.remoteAddress,
      encoding: this.encoding,
      encodingSource: this.encodingSource,
      framesReceived: this.framesReceived,
      messagesDispatched: this.messagesDispatched,
      ackSent: this.ackSent,
      ackErrors: this.ackErrors,
      orphanAcks: this.orphanAcks,
      closedByIdleTimeout: this.closedByIdleTimeout,
      residualBytes: this.buffer.length,
    };
  }

  isClosed(): boolean {
    return this.socket.destroyed;
  }

  /** 主动断开（服务停机或强制回收时调用）。 */
  async close(reason = 'manual'): Promise<void> {
    if (this.isClosed()) return;
    this.closing = true;
    this.clearIdleTimer();
    this.socket.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.socket.destroy(), this.gracefulCloseTimeoutMs);
      timer.unref?.();
      this.socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.log('info', 'MLLP_CLOSED_BY_PEER_OR_SERVER', `连接 ${this.connectionId} 按 ${reason} 关闭`);
  }

  /* ── 内部实现 ───────────────────────────────────────────────────── */

  private log(level: MllpLogLevel, code: string, message: string, extra: Record<string, string | number | boolean | null> = {}): void {
    try {
      this.logSink({ level, code, message, connectionId: this.connectionId, remoteAddress: this.remoteAddress, ...extra });
    } catch {
      // 日志出口失败不得影响连接处理：这里刻意吞掉，打印到 stderr 已由出口方负责
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const timer = setTimeout(() => this.onIdleTimeout(), this.idleTimeoutMs);
    timer.unref?.();
    this.idleTimer = timer;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private onIdleTimeout(): void {
    if (this.closing || this.isClosed()) return;
    this.closedByIdleTimeout = true;
    this.log('warn', 'MLLP_IDLE_TIMEOUT', `连接 ${this.connectionId} 空闲超过 ${this.idleTimeoutMs}ms 未收到任何字节，按死链回收`, {
      idleTimeoutMs: this.idleTimeoutMs,
      residualBytes: this.buffer.length,
    });
    this.emit('idleTimeout', this.getMetrics());
    void this.close('idle-timeout');
  }

  private onData(data: Buffer): void {
    if (this.closing) {
      this.log('warn', 'MLLP_DATA_AFTER_CLOSE', `连接 ${this.connectionId} 正在关闭，仍收到 ${data.length} 字节，已丢弃`);
      return;
    }
    this.armIdleTimer();

    this.buffer = this.buffer.length === 0 ? data : Buffer.concat([this.buffer, data]);

    if (this.buffer.length > this.maxMessageBytes) {
      const residual = this.buffer.length;
      this.buffer = Buffer.alloc(0);
      this.log('error', 'MLLP_FRAME_TOO_LARGE', `连接 ${this.connectionId} 未成帧数据达 ${residual} 字节（上限 ${this.maxMessageBytes}），上游只发了帧起始未发结束标记，已断开`, {
        residualBytes: residual,
        maxMessageBytes: this.maxMessageBytes,
      });
      this.emit('protocolError', { code: 'MLLP_FRAME_TOO_LARGE', message: '未成帧数据超过上限', connectionId: this.connectionId });
      this.socket.destroy();
      return;
    }

    const { frames, rest } = extractFrames(this.buffer);
    this.buffer = rest;
    this.framesReceived += frames.length;

    for (const frame of frames) {
      this.enqueue(() => this.handleFrame(frame));
    }
  }

  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((error: unknown) => {
      this.log('error', 'MLLP_FRAME_HANDLER_FAILED', `连接 ${this.connectionId} 处理报文时异常：${error instanceof Error ? error.message : String(error)}`);
      this.emit('protocolError', {
        code: 'MLLP_FRAME_HANDLER_FAILED',
        message: error instanceof Error ? error.message : String(error),
        connectionId: this.connectionId,
      });
    });
  }

  /** 单帧处理：解码 → 孤儿 ACK 判定 → 业务处理 → 回 ACK。 */
  private async handleFrame(frame: Buffer): Promise<void> {
    // 编码校正必须**先于**解码：MSH-18 是 ASCII 标识串，用 latin1 视图直接读原始字节即可定夺，
    // 定夺后再按该编码解全文。否则 gb18030 正文会先被连接默认的 utf-8 解成乱码，
    // 到了 applyCharsetHint 切换编码也来不及了。
    this.applyCharsetHint(frame);

    let content: string;
    try {
      content = decodeFrame(frame, this.encoding);
    } catch (error) {
      this.log('error', 'MLLP_DECODE_FAILED', `连接 ${this.connectionId} 按 ${this.encoding} 解码失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    // 孤儿 ACK：确认报文不是给本节点的。本产品入站只有 RIS/工作站 → 准入节点单向报文，
    // 对端若回 ACK，说明对端在等本节点另发消息而本节点并未发出；计数并告警，**不回 ACK**（回 ACK 会成环）。
    if (isAcknowledgement(content)) {
      this.orphanAcks += 1;
      const controlId = peekControlId(content);
      this.log('warn', 'MLLP_ORPHAN_ACK', `连接 ${this.connectionId} 收到无对应待回报文的确认（MSH-10=${controlId ?? '未知'}），本节点未向其发出任何报文，已计入孤儿 ACK 且不回 ACK`, {
        orphanAckControlId: controlId,
        orphanAckCount: this.orphanAcks,
      });
      this.emit('orphanAck', { connectionId: this.connectionId, controlId });
      return;
    }

    // 编码已在解码前按 MSH-18 校正完毕；此处直接进入业务处理
    this.messagesDispatched += 1;
    let decision: AckDecision;
    try {
      decision = await this.handler(content, this);
    } catch (error) {
      // 业务处理抛错不拖垮连接：按应用拒绝回 ACK，让对端知道要人工介入
      decision = { code: 'AR', text: `本节点处理异常：${error instanceof Error ? error.message : String(error)}` };
      this.log('error', 'MLLP_HANDLER_THREW', `连接 ${this.connectionId} 业务处理抛错，已按 AR 回执：${error instanceof Error ? error.message : String(error)}`);
    }

    this.sendDecision(content, decision);
  }

  /** 按 MSH-18 校正连接编码。 */
  private applyCharsetHint(frame: Buffer): void {
    const header = readMshHeader(frame);
    if (header === null) return;
    const resolved = resolveEncodingFromCharset(header.charset, this.encodings);
    if (resolved === null) {
      if (header.charset !== null) {
        this.log('warn', 'MLLP_CHARSET_UNKNOWN', `连接 ${this.connectionId} 的 MSH-18 字符集标识 "${header.charset}" 不在本节点支持范围（${this.encodings.join(' / ')}），沿用连接默认编码 ${this.encoding}`, {
          charset: header.charset,
          encoding: this.encoding,
        });
      }
      return;
    }
    if (resolved.encoding !== this.encoding) {
      this.log('info', 'MLLP_CHARSET_NEGOTIATED', `连接 ${this.connectionId} 按 MSH-18="${header.charset}" 将编码切换为 ${resolved.encoding}`, {
        charset: header.charset,
        previousEncoding: this.encoding,
        encoding: resolved.encoding,
      });
    }
    this.encoding = resolved.encoding;
    this.encodingSource = 'charset';
  }

  /** 按增强确认模式把业务结论写成 ACK 帧发出。 */
  private sendDecision(content: string, decision: AckDecision): void {
    const controlId = peekControlId(content);

    if (this.enhancedMode === 'standard') {
      // 两阶段确认：先提交确认，再回应用级结论
      this.writeAck(buildAckMessage({ content, code: 'CA', now: this.now(), applicationName: this.applicationName }), controlId, 'CA');
    }
    if (this.enhancedMode === undefined) {
      this.log('info', 'MLLP_ACK_SUPPRESSED', `连接 ${this.connectionId} 处于非增强确认模式，本条不由连接层自动回 ACK`, { controlId });
      return;
    }

    const ack = buildAckMessage({
      content,
      code: decision.code,
      text: decision.text ?? '',
      now: this.now(),
      applicationName: this.applicationName,
    });
    this.writeAck(ack, controlId, decision.code);
  }

  private writeAck(ack: string, originalControlId: string | null, code: AckCode | 'CA'): void {
    if (this.isClosed()) {
      this.ackErrors += 1;
      this.log('error', 'MLLP_ACK_WRITE_FAILED', `连接 ${this.connectionId} 已断开，MSH-10=${originalControlId ?? '未知'} 的 ${code} 回执写不出去`, {
        originalControlId,
        code,
      });
      return;
    }
    try {
      this.socket.write(encodeFrame(ack, this.encoding));
      this.ackSent += 1;
      this.log('info', 'MLLP_ACK_SENT', `连接 ${this.connectionId} 已回 ${code}（原 MSH-10=${originalControlId ?? '未知'}，编码 ${this.encoding}）`, {
        originalControlId,
        code,
        encoding: this.encoding,
      });
    } catch (error) {
      this.ackErrors += 1;
      this.log('error', 'MLLP_ACK_WRITE_FAILED', `连接 ${this.connectionId} 回 ${code} 失败：${error instanceof Error ? error.message : String(error)}`, {
        originalControlId,
        code,
      });
    }
  }
}
