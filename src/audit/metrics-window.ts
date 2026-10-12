/**
 * 容量与可观测性指标的窗口聚合（任务 42）。
 *
 * `RuntimeMetrics` 只管「把各处的数收到一处」，它不知道窗口、也不管落盘；
 * 这里补上排障真正要问的三件事：
 *   1. **容量**：入站连接数与进程内峰值（PACS 设备一批接上来时会不会顶不住）；
 *   2. **窗口口径**：ACK 延迟 P95、判定耗时 P95、降级率、孤儿 ACK——都是「这一段内」的值，
 *      累计值会把昨晚的慢包算进今天早交班；
 *   3. **重启不断数**：累计计数落盘，重启后接着往上加，而不是清零重记——
 *      交班对比时「今天比昨天少一半」往往只是服务重启过，不是业务真的降了。
 *
 * 三条纪律：
 *   - **只收代号不收内容**：落盘的窗口快照与 `/metrics` 里只有计数与耗时，没有任何患者字段；
 *   - **落盘失败不拖垮主流程**：写文件抛错只留一条 `METRICS_PERSIST_FAILED`，计数照常在内存里走；
 *   - **单调不减**：入站累计按「绝对值差分」累加，任何路径都不会出现计数变小。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  RuntimeMetrics,
  type RuntimeLog,
  type WritebackDepthSnapshot,
} from './runtime-log.js';

/* ── 入站口径 ───────────────────────────────────────────────────────────── */

/**
 * 入站服务器的**绝对**计数（与 `MllpInboundServer.getMetrics()` 同名同义）。
 *
 * 必须是绝对值而不是增量：本类自己算差分，才能在服务重启后继续往上加。
 */
export interface InboundAbsoluteCounters {
  readonly connectionsAccepted: number;
  readonly connectionsClosed: number;
  /** 当前在线连接数 */
  readonly connectionsActive: number;
  readonly messagesDispatched: number;
  readonly ackSent: number;
  readonly ackErrors: number;
  readonly orphanAcks: number;
  readonly idleClosedCount: number;
}

/** 累计口径（跨窗口、跨重启，单调不减）。 */
export interface InboundCumulativeCounters {
  readonly connectionsAccepted: number;
  readonly connectionsClosed: number;
  readonly messagesDispatched: number;
  readonly ackSent: number;
  readonly ackErrors: number;
  readonly orphanAcks: number;
  readonly idleClosedCount: number;
  /** 进程启动以来的入站连接峰值（含重启前接续下来的峰值） */
  readonly peakConnections: number;
}

export const EMPTY_INBOUND_CUMULATIVE: InboundCumulativeCounters = {
  connectionsAccepted: 0,
  connectionsClosed: 0,
  messagesDispatched: 0,
  ackSent: 0,
  ackErrors: 0,
  orphanAcks: 0,
  idleClosedCount: 0,
  peakConnections: 0,
};

/* ── 快照形状 ───────────────────────────────────────────────────────────── */

export interface MetricsWindowSnapshot {
  readonly capturedAt: string;
  readonly windowIndex: number;
  readonly windowStart: string;
  readonly windowSeconds: number;
  /** 累计口径：跨窗口跨重启，接续上一次运行 */
  readonly inbound: InboundCumulativeCounters & { readonly connectionsActive: number };
  /** 窗口口径：只算本窗口内的增量与耗时分布 */
  readonly window: {
    readonly messagesDispatched: number;
    readonly ackSent: number;
    readonly orphanAcks: number;
    readonly ackSamples: number;
    readonly ackP95Ms: number | null;
    readonly judgmentSamples: number;
    readonly judgmentP95Ms: number | null;
    readonly judged: number;
    readonly degraded: number;
    readonly degradationRate: number | null;
  };
  readonly boardClients: number;
  readonly writebackDepth: WritebackDepthSnapshot;
  readonly errorsByCode: Readonly<Record<string, number>>;
  /** 累计计数是否已成功落盘（false 表示此刻重启会丢这一段） */
  readonly countersPersisted: boolean;
}

export interface MetricsWindowOptions {
  readonly now?: () => Date;
  /** 窗口长度（毫秒），默认 15 分钟——正好一个交班班次的一半，便于横向对比。 */
  readonly windowMs?: number;
  /** 累计计数落盘路径；null / 缺省表示只在内存里跑（测试与一次性排查用）。 */
  readonly persistPath?: string | null;
  /** 窗口快照落盘目录；null / 缺省表示窗口切换时不写文件。 */
  readonly snapshotDir?: string | null;
  /** 两次落盘之间的最小间隔（毫秒），默认 5000，避免高频写盘。 */
  readonly persistIntervalMs?: number;
  readonly log?: RuntimeLog;
}

export const DEFAULT_METRICS_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_PERSIST_INTERVAL_MS = 5000;
const PERSIST_VERSION = 1;

/** 窗口落盘文件的正文（交班对比时读它）。 */
export interface MetricsWindowFile extends MetricsWindowSnapshot {
  readonly version: number;
}

interface PersistFileShape {
  readonly version: number;
  readonly savedAt: string;
  readonly windowIndex: number;
  readonly cumulative: InboundCumulativeCounters;
}

/* ── 采集器 ─────────────────────────────────────────────────────────────── */

/**
 * 指标窗口采集器。
 *
 * 典型用法（服务常驻）：
 * ```ts
 * const metrics = new MetricsWindow({ persistPath, snapshotDir, log });
 * setInterval(() => metrics.observeInbound(server.getMetrics()), 1000);
 * metrics.observeAck(ackLatencyMs);
 * metrics.observeJudgment(judgeMs, degraded);
 * app.get('/api/metrics', (_req, res) => res.json(metrics.snapshot({ boardClients: hub.clientCount() })));
 * ```
 */
export class MetricsWindow {
  private readonly metrics = new RuntimeMetrics();
  private readonly now: () => Date;
  private readonly windowMs: number;
  private readonly persistPath: string | null;
  private readonly snapshotDir: string | null;
  private readonly persistIntervalMs: number;
  private readonly log: RuntimeLog | undefined;

  private cumulative: InboundCumulativeCounters = { ...EMPTY_INBOUND_CUMULATIVE };
  /** 入站服务器的绝对值（上一次读到的），用于算差分；重启后从 0 起算。 */
  private lastAbsolute: InboundAbsoluteCounters | null = null;
  private activeConnections = 0;
  private windowIndex = 0;
  private windowStartAt: number;
  /** 本窗口内的入站增量 */
  private windowInbound = { messagesDispatched: 0, ackSent: 0, orphanAcks: 0 };
  private boardClients = 0;
  private writebackDepth: WritebackDepthSnapshot = { pending: 0, manualRequired: 0, total: 0 };
  private persisted = false;
  private lastPersistedAt = 0;
  /** 上一次窗口切换时写出的快照（供交班导出直接引用，不重复落盘）。 */
  private lastClosedWindow: MetricsWindowFile | null = null;

  constructor(options: MetricsWindowOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.windowMs = Math.max(1, options.windowMs ?? DEFAULT_METRICS_WINDOW_MS);
    this.persistPath = options.persistPath ?? null;
    this.snapshotDir = options.snapshotDir ?? null;
    this.persistIntervalMs = Math.max(0, options.persistIntervalMs ?? DEFAULT_PERSIST_INTERVAL_MS);
    this.log = options.log;
    this.windowStartAt = this.now().getTime();
    this.restore();
  }

  /* ── 采集 ─────────────────────────────────────────────────────────────── */

  /**
   * 收一眼前入站的绝对计数。
   *
   * 差分后累加，所以重复喂同一组绝对值不会重复计数；连接峰值取历史最大值，
   * 连接关闭后峰值也不会掉下去（不然「峰值 1」会盖掉刚才的 8）。
   */
  observeInbound(absolute: InboundAbsoluteCounters): void {
    this.rotateIfDue();
    const prev = this.lastAbsolute;
    const delta = {
      messagesDispatched: diff(absolute.messagesDispatched, prev?.messagesDispatched ?? 0),
      ackSent: diff(absolute.ackSent, prev?.ackSent ?? 0),
      orphanAcks: diff(absolute.orphanAcks, prev?.orphanAcks ?? 0),
    };
    this.lastAbsolute = absolute;
    this.activeConnections = absolute.connectionsActive;
    this.cumulative = {
      connectionsAccepted: this.cumulative.connectionsAccepted + diff(absolute.connectionsAccepted, prev?.connectionsAccepted ?? 0),
      connectionsClosed: this.cumulative.connectionsClosed + diff(absolute.connectionsClosed, prev?.connectionsClosed ?? 0),
      messagesDispatched: this.cumulative.messagesDispatched + delta.messagesDispatched,
      ackSent: this.cumulative.ackSent + delta.ackSent,
      ackErrors: this.cumulative.ackErrors + diff(absolute.ackErrors, prev?.ackErrors ?? 0),
      orphanAcks: this.cumulative.orphanAcks + delta.orphanAcks,
      idleClosedCount: this.cumulative.idleClosedCount + diff(absolute.idleClosedCount, prev?.idleClosedCount ?? 0),
      peakConnections: Math.max(this.cumulative.peakConnections, absolute.connectionsActive),
    };
    this.windowInbound = {
      messagesDispatched: this.windowInbound.messagesDispatched + delta.messagesDispatched,
      ackSent: this.windowInbound.ackSent + delta.ackSent,
      orphanAcks: this.windowInbound.orphanAcks + delta.orphanAcks,
    };
    this.maybePersist();
  }

  /** 收一条 ACK 延迟样本（毫秒）。 */
  observeAck(durationMs: number): void {
    this.rotateIfDue();
    this.metrics.observeAck(durationMs);
  }

  /** 收一条判定样本：耗时 + 是否走了降级路径。 */
  observeJudgment(durationMs: number, degraded: boolean): void {
    this.rotateIfDue();
    this.metrics.observeJudgment(durationMs, degraded);
  }

  /** 记一次错误码累计。 */
  countError(code: string): void {
    this.metrics.countError(code);
  }

  /* ── 读取 ─────────────────────────────────────────────────────────────── */

  /**
   * 合成一份窗口快照。
   *
   * `boardClients` / `writebackDepth` 由调用方给（看板连接数在 ws-hub、
   * 队列深度在出站队列），本类不主动去拉那两个模块——保持单向依赖。
   */
  snapshot(overrides: { boardClients?: number; writebackDepth?: Partial<WritebackDepthSnapshot> } = {}): MetricsWindowSnapshot {
    this.rotateIfDue();
    return this.buildSnapshot(overrides);
  }

  /** 不触发窗口切换地合成快照（窗口切换内部用，避免切换时再次递归切换）。 */
  private buildSnapshot(overrides: { boardClients?: number; writebackDepth?: Partial<WritebackDepthSnapshot> } = {}): MetricsWindowSnapshot {
    const counts = this.metrics.windowCounts();
    return {
      capturedAt: this.now().toISOString(),
      windowIndex: this.windowIndex,
      windowStart: new Date(this.windowStartAt).toISOString(),
      windowSeconds: Math.round(this.windowMs / 1000),
      inbound: { ...this.cumulative, connectionsActive: this.activeConnections },
      window: {
        messagesDispatched: this.windowInbound.messagesDispatched,
        ackSent: this.windowInbound.ackSent,
        orphanAcks: this.windowInbound.orphanAcks,
        ackSamples: counts.ackSamples,
        ackP95Ms: this.metrics.ackP95Ms(),
        judgmentSamples: counts.judgmentSamples,
        judgmentP95Ms: this.metrics.judgmentP95Ms(),
        judged: counts.judged,
        degraded: counts.degraded,
        degradationRate: this.metrics.degradationRate(),
      },
      boardClients: overrides.boardClients ?? this.boardClients,
      writebackDepth: {
        pending: overrides.writebackDepth?.pending ?? this.writebackDepth.pending,
        manualRequired: overrides.writebackDepth?.manualRequired ?? this.writebackDepth.manualRequired,
        total: overrides.writebackDepth?.total ?? this.writebackDepth.total,
      },
      errorsByCode: this.metrics.errorCounts(),
      countersPersisted: this.persisted,
    };
  }

  /** 上一次窗口切换时落盘的窗口快照；没有切换过则为 null。 */
  lastWindowFile(): MetricsWindowFile | null {
    return this.lastClosedWindow;
  }

  /** 累计计数（只读副本），供交班导出与回归断言取数。 */
  cumulativeCounters(): InboundCumulativeCounters {
    return { ...this.cumulative };
  }

  /** 强制把累计计数落盘（停机前调用）；返回是否写成功。 */
  flush(): boolean {
    return this.persist();
  }

  /* ── 窗口切换 ─────────────────────────────────────────────────────────── */

  /**
   * 窗口到期就切换：先把当前窗口的聚合写成一个文件，再清样本。
   *
   * 用循环而不是 if——时钟被往前调或测试里一次跨过两个窗口时，
   * 不能把中间的窗口悄悄吞掉（交班对比会缺一段）。
   */
  private rotateIfDue(): void {
    const nowMs = this.now().getTime();
    let guard = 0;
    while (nowMs - this.windowStartAt >= this.windowMs && guard < 1024) {
      this.closeWindow();
      guard += 1;
    }
  }

  private closeWindow(): void {
    const file: MetricsWindowFile = { ...this.buildSnapshot(), version: PERSIST_VERSION };
    // 先清窗口再落盘：snapshot() 里含窗口增量，留着会让新窗口重复计数。
    this.windowInbound = { messagesDispatched: 0, ackSent: 0, orphanAcks: 0 };
    this.metrics.rotateWindow();
    this.windowIndex += 1;
    this.windowStartAt += this.windowMs;
    this.lastClosedWindow = file;
    if (this.snapshotDir !== null) {
      const path = this.writeWindowFile(file);
      if (path !== null) {
        this.log?.info('METRICS_WINDOW_SNAPSHOT_WRITTEN', '指标窗口已落盘', {
          windowIndex: file.windowIndex,
          ackP95Ms: file.window.ackP95Ms,
          judgmentP95Ms: file.window.judgmentP95Ms,
          orphanAcks: file.window.orphanAcks,
        });
      }
    }
    this.persist();
  }

  /** 写一个窗口文件；返回路径，失败返回 null（不抛——排障面不该把主流程带崩）。 */
  private writeWindowFile(file: MetricsWindowFile): string | null {
    try {
      mkdirSync(this.snapshotDir as string, { recursive: true });
      const name = `metrics-window-${String(file.windowIndex).padStart(4, '0')}.json`;
      const path = join(this.snapshotDir as string, name);
      writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
      return path;
    } catch (err) {
      this.log?.warn('METRICS_PERSIST_FAILED', '指标窗口落盘失败，内存计数继续', {
        reason: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /* ── 累计计数落盘 ─────────────────────────────────────────────────────── */

  /**
   * 按间隔节流落盘。
   *
   * 高频写盘在长跑的超声科室机器上不值当：一份状态文件几百字节，
   * 每 5 秒写一次足够在异常重启后接得上。
   */
  private maybePersist(): void {
    if (this.persistPath === null) return;
    const nowMs = this.now().getTime();
    if (nowMs - this.lastPersistedAt < this.persistIntervalMs) return;
    this.persist();
  }

  private persist(): boolean {
    if (this.persistPath === null) return false;
    const payload: PersistFileShape = {
      version: PERSIST_VERSION,
      savedAt: this.now().toISOString(),
      windowIndex: this.windowIndex,
      cumulative: this.cumulative,
    };
    try {
      // 先写临时文件再改名：断电时不会留下半截 JSON 被下一次启动读成 0。
      mkdirSync(dirname(this.persistPath), { recursive: true });
      const tmp = `${this.persistPath}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.persistPath);
      this.persisted = true;
      this.lastPersistedAt = this.now().getTime();
      return true;
    } catch (err) {
      this.persisted = false;
      this.log?.warn('METRICS_PERSIST_FAILED', '累计计数落盘失败，重启后将从上一份接续', {
        reason: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * 启动时接续上一轮运行的累计计数。
   *
   * 文件缺失、损坏或是旧版本一律当作「首次启动」处理：宁可从零开始并留一条告警，
   * 也不能拿一份半截数字当累计基线——那会让交班对比一直偏着。
   */
  private restore(): void {
    if (this.persistPath === null) return;
    let raw: string;
    try {
      raw = readFileSync(this.persistPath, 'utf8');
    } catch {
      return; // 首次启动：没有状态文件是正常路径，不记日志。
    }
    try {
      const parsed = JSON.parse(raw) as PersistFileShape;
      if (parsed.version !== PERSIST_VERSION || parsed.cumulative === undefined) {
        throw new Error('状态文件版本不匹配');
      }
      this.cumulative = { ...EMPTY_INBOUND_CUMULATIVE, ...parsed.cumulative };
      this.windowIndex = Number.isFinite(parsed.windowIndex) ? Math.max(0, Math.trunc(parsed.windowIndex)) : 0;
      this.persisted = true;
      this.log?.info('METRICS_COUNTERS_RESTORED', '已接续上一轮运行的累计计数', {
        windowIndex: this.windowIndex,
        messagesDispatched: this.cumulative.messagesDispatched,
      });
    } catch (err) {
      this.log?.warn('METRICS_PERSIST_FAILED', '累计计数文件无法解析，按首次启动处理', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * 差分：算「这一眼又多了多少」。
 *
 * 比上次大就取差值，一模一样说明没动、取 0（重复喂同一组不会重复计数）。
 * **比上次小按「对端计数器归零」处理**——入站服务重启或切到备机时绝对值会从头再来，
 * 此时该取当前值当增量；要是只认「变大才计」，重启一次之后累计值就永久冻住，
 * 交班对比会得出「今天业务降了一半」的错误结论。
 * 两种情形都不减数，累计值单调不减。
 */
function diff(current: number, previous: number): number {
  if (!Number.isFinite(current) || current < 0) return 0;
  if (current <= previous) return current === previous ? 0 : current;
  return current - previous;
}