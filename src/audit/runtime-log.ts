/**
 * 结构化运行日志与指标采集。
 *
 * 看板外的运行面只看两类东西：
 *   1. **事件流**：每条一行 JSON，带 `code` 与若干 `fields`，便于按码聚合；
 *   2. **指标快照**：连接数 / ACK 计数 / 孤儿 ACK / 出站回写队列深度 / 错误码分布。
 *
 * 三条纪律：
 *   - **只记代号不记内容**：`fields` 里禁止出现患者可识别字段，日志与审计同口径；
 *   - **不吞异常**：写日志失败不影响主流程，但会留一条 `LOG_SINK_FAILED`；
 *   - **快照是纯读**：`snapshot()` 不改任何计数，可在任意请求里安全调用。
 */

import { EventEmitter } from 'node:events';

/* ── 事件码（与 inbound/outbound 已有码同族，便于一处聚合） ────────────── */

export const RUNTIME_LOG_CODES = [
  'WEB_CLIENT_CONNECTED',
  'WEB_CLIENT_DISCONNECTED',
  'WEB_SNAPSHOT_SENT',
  'WEB_EVENT_PUSHED',
  'WEB_REJECT_WITHOUT_REASON',
  'WEB_CONFIRM_TRIGGERED_OUTBOUND',
  'WEB_ACTION_FAILED',
  'WEB_EXPORT_SENT',
  'WEB_HANDOVER_EXPORT_SENT',
  'MLLP_DRAIN_STARTED',
  'MLLP_DRAINED',
  'MLLP_ORPHAN_ACK_TOTAL',
  'MLLP_PROTOCOL_ERROR',
  'MLLP_CONNECTION_CLOSED',
  'MLLP_CONNECTION_ERROR',
  'OUTBOUND_ENQUEUED',
  'OUTBOUND_MANUAL_REQUIRED',
  'METRICS_WINDOW_SNAPSHOT_WRITTEN',
  'METRICS_COUNTERS_RESTORED',
  'METRICS_PERSIST_FAILED',
  'SERVER_STARTED',
  'SERVER_STOPPED',
  'SERVER_MLLP_STOP_FAILED',
  'INBOUND_ACCEPTED',
  'INBOUND_REJECTED',
  'OUTBOUND_SUBJECT_MISSING',
  'OUTBOUND_WRITEBACK_STATE_CHANGED',
  'LOG_SINK_FAILED',
] as const;

export type RuntimeLogCode = (typeof RUNTIME_LOG_CODES)[number];

export const RUNTIME_LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type RuntimeLogLevel = (typeof RUNTIME_LOG_LEVELS)[number];

export interface RuntimeLogEntry {
  readonly ts: string;
  readonly level: RuntimeLogLevel;
  readonly code: RuntimeLogCode;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export type LogSink = (line: string) => void;

export interface RuntimeLogOptions {
  /** 落盘/输出回调；默认写 stdout（单行 JSON）。 */
  readonly sink?: LogSink;
  /** 低于此级别不输出（`entries()` 仍全部保留，便于测试与排障回看）。 */
  readonly minLevel?: RuntimeLogLevel;
  readonly now?: () => Date;
  /** 内存里最多留多少条；0 表示不留（只落盘）。 */
  readonly bufferSize?: number;
}

const LEVEL_ORDER: Readonly<Record<RuntimeLogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

function defaultSink(line: string): void {
  process.stdout.write(`${line}\n`);
}

/**
 * 结构化运行日志。
 *
 * 用法：`const log = new RuntimeLog(); log.info('WEB_CLIENT_CONNECTED', '看板接入', { clients: 3 });`
 * 也可以 `log.child({ scope: 'ws-hub' })` 派生一个带固定字段的子日志。
 */
export class RuntimeLog extends EventEmitter {
  private readonly sink: LogSink;
  private readonly minLevel: RuntimeLogLevel;
  private readonly now: () => Date;
  private readonly bufferSize: number;
  private readonly scopeFields: Readonly<Record<string, unknown>>;
  private buffer: RuntimeLogEntry[] = [];

  constructor(options: RuntimeLogOptions = {}, scopeFields: Readonly<Record<string, unknown>> = {}) {
    super();
    this.sink = options.sink ?? defaultSink;
    this.minLevel = options.minLevel ?? 'info';
    this.now = options.now ?? (() => new Date());
    this.bufferSize = options.bufferSize ?? 500;
    this.scopeFields = scopeFields;
  }

  /** 派生带固定字段的子日志（scope 不串味，各自独立计数与字段）。 */
  child(fields: Readonly<Record<string, unknown>>): RuntimeLog {
    const child = new RuntimeLog(
      { sink: this.sink, minLevel: this.minLevel, now: this.now, bufferSize: this.bufferSize },
      { ...this.scopeFields, ...fields },
    );
    return child;
  }

  debug(code: RuntimeLogCode, message: string, fields: Record<string, unknown> = {}): RuntimeLogEntry {
    return this.write('debug', code, message, fields);
  }

  info(code: RuntimeLogCode, message: string, fields: Record<string, unknown> = {}): RuntimeLogEntry {
    return this.write('info', code, message, fields);
  }

  warn(code: RuntimeLogCode, message: string, fields: Record<string, unknown> = {}): RuntimeLogEntry {
    return this.write('warn', code, message, fields);
  }

  error(code: RuntimeLogCode, message: string, fields: Record<string, unknown> = {}): RuntimeLogEntry {
    return this.write('error', code, message, fields);
  }

  /** 最近若干条事件（按时间序），用于 `/metrics` 与排障。 */
  entries(limit?: number): RuntimeLogEntry[] {
    if (limit === undefined || limit >= this.buffer.length) return [...this.buffer];
    return this.buffer.slice(this.buffer.length - limit);
  }

  private write(level: RuntimeLogLevel, code: RuntimeLogCode, message: string, fields: Record<string, unknown>): RuntimeLogEntry {
    const entry: RuntimeLogEntry = {
      ts: this.now().toISOString(),
      level,
      code,
      message,
      fields: { ...this.scopeFields, ...fields },
    };
    if (this.bufferSize > 0) {
      this.buffer.push(entry);
      if (this.buffer.length > this.bufferSize) this.buffer.splice(0, this.buffer.length - this.bufferSize);
    }
    if (LEVEL_ORDER[level] >= LEVEL_ORDER[this.minLevel]) {
      try {
        this.sink(JSON.stringify(entry));
      } catch {
        // 落盘失败不拖垮主流程；但要留下痕迹，否则问题会被静默吞掉。
        if (code !== 'LOG_SINK_FAILED') this.buffer.push({ ...entry, level: 'error', code: 'LOG_SINK_FAILED', message: '日志落盘失败' });
      }
    }
    this.emit('entry', entry);
    return entry;
  }
}

/* ── 指标 ───────────────────────────────────────────────────────────────── */

export interface WritebackDepthSnapshot {
  readonly pending: number;
  readonly manualRequired: number;
  readonly total: number;
}

/** 一次采样的完整指标快照。`capturedAt` 让看板能判断这是不是旧数据。 */
export interface RuntimeMetricsSnapshot {
  readonly capturedAt: string;
  /** 入站 MLLP 累计连接数（含已关闭） */
  readonly connections: number;
  /** 入站已分发报文数 */
  readonly messagesDispatched: number;
  /** 已回 ACK 数 */
  readonly ackSent: number;
  /** 孤儿 ACK 数（收到 ACK 但找不到对应在途报文） */
  readonly orphanAcks: number;
  /** 因空闲被收起的连接数 */
  readonly idleClosedCount: number;
  /** 当前看板客户端连接数 */
  readonly boardClients: number;
  /** 出站回写队列深度 */
  readonly writebackDepth: WritebackDepthSnapshot;
  /** 判定耗时 P95（毫秒），无样本时为 null */
  readonly judgmentP95Ms: number | null;
  /** 降级判定占比（0–1），无样本时为 null */
  readonly degradationRate: number | null;
  /** 各错误码累计次数 */
  readonly errorsByCode: Readonly<Record<string, number>>;
}

/** 本窗口内的样本与判定计数（窗口口径，与累计错误码口径互不覆盖）。 */
export interface RuntimeMetricsWindowCounts {
  readonly judgmentSamples: number;
  readonly ackSamples: number;
  readonly judged: number;
  readonly degraded: number;
}

/**
 * P95：升序排序后取 `ceil(n * 0.95) - 1` 位，钳到数组内。
 *
 * 不做插值——排障看的是「最慢那批有多慢」，取实测样本比插出来的数更可信；
 * 空样本返回 null 而不是 0，免得「没测过」被读成「快得很」。
 */
export function percentile95(samples: readonly number[]): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return sorted[idx] ?? null;
}

export interface RuntimeMetricsInput {
  readonly connections?: number;
  readonly messagesDispatched?: number;
  readonly ackSent?: number;
  readonly orphanAcks?: number;
  readonly idleClosedCount?: number;
  readonly boardClients?: number;
  readonly writebackDepth?: Partial<WritebackDepthSnapshot>;
  readonly judgmentP95Ms?: number | null;
  readonly degradationRate?: number | null;
  readonly errorsByCode?: Readonly<Record<string, number>>;
}

const EMPTY_DEPTH: WritebackDepthSnapshot = { pending: 0, manualRequired: 0, total: 0 };

/**
 * 指标聚合器：只做「把各处的计数收到一处」这一件事。
 *
 * 判定耗时与降级占比由判定引擎侧累加进来（见 `observeJudgment`），
 * 连接/ACK 来自入站服务器，出站深度来自回写队列——三路口径互不覆盖。
 */
export class RuntimeMetrics {
  private judgmentSamples: number[] = [];
  private ackSamples: number[] = [];
  private judged = 0;
  private degraded = 0;
  private errorsByCode: Record<string, number> = {};
  private now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  /** 记一条判定样本：耗时与是否降级。样本数封顶 512，超出后按窗口丢弃最旧的一半。 */
  observeJudgment(durationMs: number, degraded: boolean): void {
    this.judgmentSamples.push(Math.max(0, durationMs));
    if (this.judgmentSamples.length > 512) this.judgmentSamples = this.judgmentSamples.slice(-256);
    this.judged += 1;
    if (degraded) this.degraded += 1;
  }

  /**
   * 记一条 ACK 回写延迟样本（毫秒）。
   *
   * 与判定耗时分开记：ACK 慢说明入站设备/网络拖腿，判定慢说明规则或模型拖腿，
   * 两者混在一个 P95 里就分不清该找谁。
   */
  observeAck(durationMs: number): void {
    this.ackSamples.push(Math.max(0, durationMs));
    if (this.ackSamples.length > 512) this.ackSamples = this.ackSamples.slice(-256);
  }

  countError(code: string): void {
    this.errorsByCode[code] = (this.errorsByCode[code] ?? 0) + 1;
  }

  /** 判定耗时 P95（毫秒）；无样本返回 null。 */
  judgmentP95Ms(): number | null {
    return percentile95(this.judgmentSamples);
  }

  /** ACK 延迟 P95（毫秒）；无样本返回 null。 */
  ackP95Ms(): number | null {
    return percentile95(this.ackSamples);
  }

  /** 降级占比（0–1）；无样本返回 null。 */
  degradationRate(): number | null {
    if (this.judged === 0) return null;
    return Number((this.degraded / this.judged).toFixed(4));
  }

  /** 本窗口内的样本与判定计数（供 `/metrics` 直接引用，避免各处重算）。 */
  windowCounts(): RuntimeMetricsWindowCounts {
    return {
      judgmentSamples: this.judgmentSamples.length,
      ackSamples: this.ackSamples.length,
      judged: this.judged,
      degraded: this.degraded,
    };
  }

  /**
   * 窗口切换：清空耗时样本与本窗口判定计数，**保留**错误码累计。
   *
   * 错误码是累计口径（要看今天一共报了多少次错），样本是窗口口径
   * （只看这一段慢不慢），两者不能一起清。
   */
  rotateWindow(): void {
    this.judgmentSamples = [];
    this.ackSamples = [];
    this.judged = 0;
    this.degraded = 0;
  }

  /** 合成一份快照；缺失项按 0 / null 补齐，绝不返回 undefined。 */
  snapshot(input: RuntimeMetricsInput = {}): RuntimeMetricsSnapshot {
    const depth: WritebackDepthSnapshot = {
      pending: input.writebackDepth?.pending ?? EMPTY_DEPTH.pending,
      manualRequired: input.writebackDepth?.manualRequired ?? EMPTY_DEPTH.manualRequired,
      total: input.writebackDepth?.total ?? EMPTY_DEPTH.total,
    };
    return {
      capturedAt: this.now().toISOString(),
      connections: input.connections ?? 0,
      messagesDispatched: input.messagesDispatched ?? 0,
      ackSent: input.ackSent ?? 0,
      orphanAcks: input.orphanAcks ?? 0,
      idleClosedCount: input.idleClosedCount ?? 0,
      boardClients: input.boardClients ?? 0,
      writebackDepth: depth,
      judgmentP95Ms: input.judgmentP95Ms ?? this.judgmentP95Ms(),
      degradationRate: input.degradationRate ?? this.degradationRate(),
      errorsByCode: { ...(input.errorsByCode ?? {}), ...this.errorsByCode },
    };
  }

  /** 只读当前错误码计数副本。 */
  errorCounts(): Record<string, number> {
    return { ...this.errorsByCode };
  }
}
