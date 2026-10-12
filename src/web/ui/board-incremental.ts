/**
 * 看板增量更新：**按记录算差量 + 组长正在点的卡片不许被推送覆盖**。
 *
 * 这条路径的由来很直接：上一版页面收到任何推送就 `location.reload()`，早班时组长正要点「确认」，
 * 整屏刷新把输入框里刚打了一半的驳回理由冲掉，还得重新点一遍那条卡——**这在科室是要被投诉的**。
 * 所以推送不能整屏刷新，只能做到「一次只换一张卡」。
 *
 * 两个约束决定实现形状：
 *
 * 1. **换卡而非重画页**。差量（`IncrementalOp`）在 Node 里算——和 `board-model.ts` 一样是纯函数，
 *    页面里的脚本只负责执行 `refresh`（换节点）/`remove`（摘节点）/`counts`（改页头计数）。
 *    这样「该换哪张卡」能被单测直接断言，不必开浏览器。
 * 2. **忙碌优先于实时**。组长点了确认/驳回后，那条记录进入忙碌集；此后来���的推送对它只记一次
 *    `deferred`，等操作结束（`endAction`）再补一次刷新。**宁可这条卡晚 200ms 到位，
 *    也不能把他正在点的按钮换掉。**
 *
 * 与 `board-model.ts` 的分工：泳道归属仍由 `buildBoardModel` 单独说了算（服务端算 fragment 时调用），
 * 本模块只接收「这条记录现在属于哪条泳道 / 已经不上卡」这一句结论，不自己复述归并规则。
 */

/** 卡片在页面上的当前位置。`null` = 不上卡（已准入且已回写、或已不在当前页）。 */
export type CardLane = 'technician' | 'leader' | 'writeback' | null;

export interface LiveCardRef {
  readonly id: number;
  readonly status: string;
  readonly lane: CardLane;
  readonly updatedAt: string;
}

export type IncrementalReason = 'snapshot' | 'event' | 'stale' | 'action-end';

export type IncrementalOp =
  /** 用服务端渲染好的片段换掉这条记录的卡片节点 */
  | { readonly kind: 'refresh'; readonly recordId: number; readonly lane: Exclude<CardLane, null>; readonly reason: IncrementalReason }
  /** 这条记录不再上卡（已准入/已移出当前页）：摘掉节点 */
  | { readonly kind: 'remove'; readonly recordId: number; readonly reason: IncrementalReason }
  /** 页头计数要重算 */
  | { readonly kind: 'counts'; readonly reason: IncrementalReason }
  /** 这条记录正在被组长操作，本次推送不换它 */
  | { readonly kind: 'deferred'; readonly recordId: number; readonly reason: IncrementalReason };

export interface BoardIncrementalOptions {
  /** 每次产出差量时的回调；页面里挂它执行，测试里收集断言。 */
  readonly onOps?: (ops: readonly IncrementalOp[]) => void;
}

/** 一张卡的「指纹」：状态或更新时间任一变化都算这张卡变了，必须重画。 */
function fingerprintOf(ref: LiveCardRef): string {
  return `${ref.lane ?? '-'}|${ref.status}|${ref.updatedAt}`;
}

export class BoardIncrementalState {
  private readonly onOps: ((ops: readonly IncrementalOp[]) => void) | undefined;
  private readonly known = new Map<number, LiveCardRef>();
  private readonly busy = new Set<number>();
  /** 忙碌期间积压的最新去向。**必须连 lane 一起记**：只记「变了」会在补刷时退回旧泳道，
   *  把已准入的卡又画回组长泳道——那正是本次要消灭的「推送把页面搞乱」。 */
  private readonly deferred = new Map<number, { readonly reason: IncrementalReason; readonly lane: CardLane }>();

  constructor(initial: readonly LiveCardRef[] = [], options: BoardIncrementalOptions = {}) {
    this.onOps = options.onOps;
    for (const ref of initial) this.known.set(ref.id, { ...ref });
  }

  /** 组长正在操作这条记录：后续推送只记延后，不换卡。 */
  beginAction(recordId: number): void {
    this.busy.add(recordId);
  }

  /**
   * 操作结束：把这条记录期间积压的刷新补上。
   *
   * **成功失败都要调**：确认接口报错时若不调，这条卡会永远停在忙碌态，后续推送全被 `deferred` 吃掉。
   */
  endAction(recordId: number): readonly IncrementalOp[] {
    this.busy.delete(recordId);
    const pending = this.deferred.get(recordId);
    if (pending === undefined) return [];
    this.deferred.delete(recordId);
    // 用积压期间记下的去向补刷：本人点的确认已把它推到已准入 → 摘节点，而不是留在组长泳道
    const ops = this.opsFor(recordId, pending.reason, pending.lane);
    this.emit(ops);
    return ops;
  }

  isBusy(recordId: number): boolean {
    return this.busy.has(recordId);
  }

  pendingDefers(): number {
    return this.deferred.size;
  }

  knownCards(): readonly LiveCardRef[] {
    return [...this.known.values()];
  }

  /**
   * 应用一份全量快照（首屏连上、或重连成功后补拉到的）。
   *
   * 差量规则：新增或指纹变了 → `refresh`；本轮快照里没有的 → `remove`；其余不动。
   * **重连快照与本地账本逐条比对**，所以服务重启期间积压的那批变更会被一次性补齐。
   */
  applySnapshot(cards: readonly LiveCardRef[], reason: IncrementalReason = 'snapshot'): readonly IncrementalOp[] {
    const incoming = new Map(cards.map((ref) => [ref.id, ref]));
    const ops: IncrementalOp[] = [];
    for (const ref of cards) {
      const prev = this.known.get(ref.id);
      const busy = this.busy.has(ref.id);
      if (prev !== undefined && fingerprintOf(prev) === fingerprintOf(ref)) continue; // 没变，不动
      if (busy) {
        // 组长正在点：只记账不改页面，等 endAction 补
        this.deferred.set(ref.id, { reason, lane: ref.lane });
        ops.push({ kind: 'deferred', recordId: ref.id, reason });
        continue;
      }
      this.known.set(ref.id, { ...ref });
      ops.push(ref.lane === null ? { kind: 'remove', recordId: ref.id, reason } : { kind: 'refresh', recordId: ref.id, lane: ref.lane, reason });
    }
    for (const id of [...this.known.keys()]) {
      if (incoming.has(id)) continue;
      // 本轮快照里没有这条：要么已准入不再上卡，要么已移出当前页——两种都摘节点
      this.known.delete(id);
      if (this.busy.has(id)) {
        this.deferred.set(id, { reason, lane: null });
        ops.push({ kind: 'deferred', recordId: id, reason });
        continue;
      }
      ops.push({ kind: 'remove', recordId: id, reason });
    }
    if (ops.some((op) => op.kind !== 'deferred')) ops.push({ kind: 'counts', reason });
    this.emit(ops);
    return ops;
  }

  /**
   * 应用一条推送事件：按事件里的 `recordId` 与服务端告知的新泳道做定点刷新。
   *
   * `lane === null` 表示这条记录已经不上卡（例：组长点了确认 → 已准入 → 该从组长泳道摘掉）。
   */
  applyEvent(recordId: number, lane: CardLane, reason: IncrementalReason = 'event'): readonly IncrementalOp[] {
    const ops = this.opsFor(recordId, reason, lane);
    this.emit(ops);
    return ops;
  }

  private opsFor(recordId: number, reason: IncrementalReason, lane?: CardLane): IncrementalOp[] {
    const target: CardLane = lane === undefined ? this.known.get(recordId)?.lane ?? 'leader' : lane;
    if (this.busy.has(recordId)) {
      this.deferred.set(recordId, { reason, lane: target });
      return [{ kind: 'deferred', recordId, reason }];
    }
    this.deferred.delete(recordId);
    if (target === null) {
      this.known.delete(recordId);
      return [{ kind: 'remove', recordId, reason }, { kind: 'counts', reason }];
    }
    const prev = this.known.get(recordId);
    // 事件只知道「它现在在哪条泳道」，不知道新状态与新更新时间：只更新泳道，
    // `status`/`updatedAt` 留旧值——指纹因此与下一份快照不一致，那份快照到达时会再刷一次，
    // 保证「事件刷过一次」不会把后续快照里的真实变化吞掉。
    if (prev !== undefined) this.known.set(recordId, { ...prev, lane: target });
    return [{ kind: 'refresh', recordId, lane: target, reason }, { kind: 'counts', reason }];
  }

  private emit(ops: readonly IncrementalOp[]): void {
    if (ops.length > 0) this.onOps?.(ops);
  }
}
