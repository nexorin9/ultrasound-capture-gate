/**
 * 任务 44 验收：看板实时推送 + 断线退避重连 + 重连后全量补拉 + 增量换卡不打断确认操作。
 *
 * 分三层验收，对应三处代码：
 *
 * 1. **`board-realtime.ts`（浏览器侧通道）**：用替身 socket 逐帧驱动，
 *    验证「断开 → 指数退避 → 重连 → 补拉快照」「重放旧批次被丢弃」「缺口触发补拉」；
 * 2. **`board-incremental.ts`（差量与忙碌守卫）**：验证组长正在点的那条卡不会被推送覆盖，
 *    操作结束后补刷；断线期间积压的变更在重连快照里一次补齐；
 * 3. **`board-app.ts` 的两条新路由**（`GET /board/sync`、`GET /records/:id/fragment`）：
 *    走真实内存 sqlite + 真实 HTTP server 断言服务端确实出了片段与计数。
 *
 * 第 1、2 层不依赖真实网络时序，所以用假定时器推进退避；第 3 层保持真实端口，避免把
 * 「路由没挂上」这种错误在假环境里藏住。
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import express from 'express';
import { loadConfig } from '../src/config.js';
import { GateDao } from '../src/db/dao.js';
import { openDatabase, type Db } from '../src/db/index.js';
import type { CaptureState } from '../src/db/schema.js';
import { createCaptureRecord } from '../src/domain/capture-record.js';
import { createBoardRouter } from '../src/web/ui/board-app.js';
import { renderBoardPage } from '../src/web/ui/board-view.js';
import { buildBoardModel } from '../src/web/ui/board-model.js';
import {
  BOARD_RECONNECT_DEFAULT,
  BoardRealtimeClient,
  computeReconnectDelay,
  reconnectDelayHelperSource,
  type BoardLiveEvent,
  type BoardLiveSnapshotMessage,
  type BoardSocketLike,
  type BoardSocketStatus,
  type StaleReason,
} from '../src/web/ui/board-realtime.js';
import { BoardIncrementalState, type IncrementalOp, type LiveCardRef } from '../src/web/ui/board-incremental.js';

const config = loadConfig({}, { strict: false });

/** 差量标签：`counts` 不带 recordId，单独列出来才好一眼看出差量序列。 */
function opLabel(op: IncrementalOp): string {
  return 'recordId' in op ? `${op.kind}:${op.recordId}` : op.kind;
}

/** 替身 socket：记录发过的帧，并允许测试手动触发 open/message/close。 */
class FakeSocket implements BoardSocketLike {
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data?: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
  }

  /** 服务端下发一帧 */
  emit(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  /** 服务端断开：浏览器里 error 之后必跟 close */
  drop(): void {
    this.onerror?.({});
    this.onclose?.({});
  }
}

function snapshotFrame(revision: number, reason: 'initial' | 'reconnect'): string {
  return JSON.stringify({
    type: 'snapshot',
    reason,
    at: '2026-10-12T08:30:00.000Z',
    snapshot: { revision, generatedAt: '2026-10-12T08:30:00.000Z', data: { revision } },
  });
}

function eventFrame(revision: number, recordId: number): string {
  return JSON.stringify({
    type: 'event',
    kind: 'review.confirmed',
    at: '2026-10-12T08:31:00.000Z',
    revision,
    payload: { recordId, status: 'approved' },
  });
}

describe('board-realtime · 断线退避重连与重连补拉', () => {
  let sockets: FakeSocket[];

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 最近一次建出来的 socket：重连后旧 socket 已摘掉监听，断言都针对当前这条连接。 */
  function last(): FakeSocket {
    const socket = sockets[sockets.length - 1];
    if (socket === undefined) throw new Error('尚未建连');
    return socket;
  }

  function makeClient(overrides: Partial<{ onSnapshot: (m: BoardLiveSnapshotMessage) => void; onEvent: (e: BoardLiveEvent) => void; onStale: (r: StaleReason, d: { have: number; expected: number }) => void; onStatus: (s: BoardSocketStatus) => void }> = {}) {
    const client = new BoardRealtimeClient({
      url: 'ws://127.0.0.1:9/ws/board',
      createSocket: (): BoardSocketLike => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      ...overrides,
    });
    return client;
  }

  it('退避间隔按 min*grow^(retry-1) 递增并封顶到 max', () => {
    const policy = BOARD_RECONNECT_DEFAULT;
    expect(computeReconnectDelay(policy, 1)).toBe(1000);
    expect(computeReconnectDelay(policy, 2)).toBe(1300);
    expect(computeReconnectDelay(policy, 3)).toBe(1690);
    expect(computeReconnectDelay(policy, 4)).toBe(2197);
    // 封顶：内网交换机抖动会让所有工位机同时断线，不封顶的话要等十几分钟
    expect(computeReconnectDelay(policy, 30)).toBe(policy.maxDelayMs);
    // 第 0 次也按第 1 次算，避免调用方漏传时算出 0ms 打死循环
    expect(computeReconnectDelay(policy, 0)).toBe(policy.minDelayMs);
  });

  it('连上即声明 resume，重连后收到 reason=reconnect 的全量快照', () => {
    const seen: BoardLiveSnapshotMessage[] = [];
    const client = makeClient({ onSnapshot: (m) => seen.push(m) });
    client.start();

    expect(sockets).toHaveLength(1);
    last().onopen?.({});
    expect(JSON.parse(last().sent[0] as string)).toEqual({ type: 'resume' });

    // 服务端在连上后补一份全量快照
    last().onmessage?.({ data: snapshotFrame(7, 'initial') });
    expect(seen.map((m) => m.reason)).toEqual(['initial']);
    expect(client.lastSeenRevision()).toBe(7);

    // 断线 → 退避重连：第二次握手要带上见过的修订号
    last().drop();
    expect(sockets).toHaveLength(1);
    expect(client.currentStatus()).toBe('reconnecting');
    expect(client.nextDelayMs()).toBe(1000);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);

    last().onopen?.({});
    expect(JSON.parse(last().sent[0] as string)).toEqual({ type: 'resume', lastRevision: 7 });
    last().onmessage?.({ data: snapshotFrame(9, 'reconnect') });

    expect(seen.map((m) => m.reason)).toEqual(['initial', 'reconnect']);
    expect(client.snapshotsReceived()).toBe(2);
    expect(client.lastSeenRevision()).toBe(9);
    // 连上一次就重置退避：这次连接是好的，继续用旧间隔没有意义
    expect(client.retries()).toBe(0);
  });

  it('连续断线时退避逐次拉长，一次抖动只排一个重连', () => {
    const client = makeClient();
    client.start();
    last().onopen?.({});

    last().drop(); // error + close 只算一次
    expect(client.nextDelayMs()).toBe(1000);
    vi.advanceTimersByTime(1000);

    last().drop();
    expect(client.nextDelayMs()).toBe(1300);
    vi.advanceTimersByTime(1300);

    last().drop();
    expect(client.nextDelayMs()).toBe(1690);
    expect(client.retries()).toBe(3);
    expect(client.currentStatus()).toBe('reconnecting');

    client.stop();
    expect(client.currentStatus()).toBe('closed');
    expect(client.nextDelayMs()).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(3); // 页面卸载后不再重连
  });

  it('重放旧批次按修订号丢弃，缺口与服务端丢弃都要求补拉全量', () => {
    const stale: StaleReason[] = [];
    const events: number[] = [];
    const client = makeClient({
      onEvent: (e) => events.push(e.revision),
      onStale: (reason) => stale.push(reason),
    });
    client.start();
    last().onopen?.({});
    last().onmessage?.({ data: snapshotFrame(10, 'initial') });

    last().onmessage?.({ data: eventFrame(11, 42) });
    expect(events).toEqual([11]);

    // 重连后服务端重放断线前的旧批次：不能重复渲染
    last().onmessage?.({ data: eventFrame(11, 42) });
    expect(events).toEqual([11]);

    // 修订号跳号：中间那几条我们没见过，只能靠补拉追平
    last().onmessage?.({ data: eventFrame(15, 43) });
    expect(stale).toEqual(['revision-gap']);
    expect(events).toEqual([11, 15]);

    // 服务端明说丢过事件（批量上限溢出）：同样必须补拉
    last().onmessage?.({
      data: JSON.stringify({ type: 'batch', at: '2026-10-12T08:32:00.000Z', events: [{ type: 'event', kind: 'writeback.updated', at: '2026-10-12T08:32:00.000Z', revision: 16, payload: { recordId: 43 } }], dropped: 2 }),
    });
    expect(stale).toEqual(['revision-gap', 'batch-dropped']);
  });

  it('代理塞进来的非 JSON 心跳不打断看板', () => {
    const logs: string[] = [];
    const client = new BoardRealtimeClient({
      url: 'ws://127.0.0.1:9/ws/board',
      createSocket: () => new FakeSocket(),
      onLog: (m) => logs.push(m),
    });
    client.start();
    expect(() => client.ingest('PING from proxy')).not.toThrow();
    expect(client.snapshotsReceived()).toBe(0);
    expect(client.eventsReceived()).toBe(0);
    expect(logs.join()).toContain('非 JSON');
  });

  it('页内脚本与 Node 侧共用同一份退避函数源码', () => {
    const source = reconnectDelayHelperSource();
    expect(source).toContain('var BOARD_RECONNECT_POLICY=');
    expect(source).toContain('var computeReconnectDelay=');
    // 序列化的是函数体本身：policy 改了，两边一起改
    expect(source).toContain(JSON.stringify(BOARD_RECONNECT_DEFAULT));
    // eslint-disable-next-line no-new-func
    const factory = new Function(`${source}; return computeReconnectDelay(BOARD_RECONNECT_POLICY, 2);`);
    expect(factory()).toBe(1300);
  });
});

describe('board-incremental · 定点换卡与忙碌守卫', () => {
  function card(id: number, lane: LiveCardRef['lane'], status: string, updatedAt = '2026-10-12T08:30:00.000Z'): LiveCardRef {
    return { id, lane, status, updatedAt };
  }

  it('推送只换被点名的那张卡，其余不动', () => {
    const ops: IncrementalOp[] = [];
    const state = new BoardIncrementalState([card(1, 'leader', '待审核'), card(2, 'leader', '待审核')], {
      onOps: (batch) => ops.push(...batch),
    });
    state.applyEvent(1, 'technician');
    expect(ops.map(opLabel)).toEqual(['refresh:1', 'counts']);
    expect(ops[0]).toMatchObject({ kind: 'refresh', lane: 'technician' });
  });

  it('组长正在确认时到达的推送只记账不换卡，操作结束后按记下的去向补刷', () => {
    const ops: IncrementalOp[] = [];
    const state = new BoardIncrementalState([card(1, 'leader', '待审核')], { onOps: (batch) => ops.push(...batch) });

    state.beginAction(1);
    state.applyEvent(1, 'technician'); // 状态已经变了，但卡不能此刻换掉
    expect(ops).toEqual([{ kind: 'deferred', recordId: 1, reason: 'event' }]);
    expect(state.pendingDefers()).toBe(1);
    expect(state.isBusy(1)).toBe(true);

    // 补刷用积压期间记下的新泳道，不是退回旧泳道
    const flushed = state.endAction(1);
    expect(flushed.map(opLabel)).toEqual(['refresh:1', 'counts']);
    expect(flushed[0]).toMatchObject({ kind: 'refresh', lane: 'technician', reason: 'event' });
    expect(state.pendingDefers()).toBe(0);
    expect(state.isBusy(1)).toBe(false);
  });

  it('忙碌期间记录已不上卡：补刷摘节点，不会把它留在组长泳道', () => {
    const state = new BoardIncrementalState([card(1, 'leader', '待审核')]);
    state.beginAction(1);
    state.applyEvent(1, null); // 本人点的确认已生效 → 已准入，不再上卡
    const flushed = state.endAction(1);
    expect(flushed.map(opLabel)).toEqual(['remove:1', 'counts']);
    expect(state.knownCards()).toEqual([]);
  });

  it('确认失败也会解除忙碌（调用方漏调就会永久卡住那条记录）', () => {
    const state = new BoardIncrementalState([card(1, 'leader', '待审核')]);
    state.beginAction(1);
    state.applyEvent(1, null);
    expect(state.pendingDefers()).toBe(1);
    state.endAction(1); // 成功失败都要调
    expect(state.isBusy(1)).toBe(false);
    expect(state.pendingDefers()).toBe(0);
  });

  it('重连快照与本地账本逐条比对：断线期间积压的变更一次补齐', () => {
    const ops: IncrementalOp[] = [];
    const state = new BoardIncrementalState([card(1, 'leader', '待审核'), card(2, 'technician', '待补')], {
      onOps: (batch) => ops.push(...batch),
    });
    ops.length = 0;

    // 服务重启期间：1 被批准（不上卡）、3 新建、2 未变
    const opsAfter = state.applySnapshot(
      [card(1, null, '已准入'), card(2, 'technician', '待补'), card(3, 'leader', '待审核')],
      'snapshot',
    );
    expect(opsAfter.map(opLabel)).toEqual(['remove:1', 'refresh:3', 'counts']);
    expect(state.knownCards().map((c) => c.id)).toEqual([1, 2, 3]);
  });

  it('快照里已不存在的记录被摘掉，指纹没变的不动', () => {
    const state = new BoardIncrementalState([card(1, 'leader', '待审核'), card(2, 'leader', '待审核')]);
    expect(state.applySnapshot([card(1, 'leader', '待审核')]).map((op) => op.kind)).toEqual(['remove', 'counts']);
    expect(state.applySnapshot([card(1, 'leader', '待审核')])).toEqual([]);
  });

  it('事件刷过一次不会把后续快照里的真实变化吞掉', () => {
    const state = new BoardIncrementalState([card(1, 'leader', '待审核', '2026-10-12T08:30:00.000Z')]);
    state.applyEvent(1, 'technician');
    // 事件只知道泳道，不知道状态与更新时间：快照到达时指纹不同 → 必须再刷一次
    const ops = state.applySnapshot([card(1, 'technician', '待补', '2026-10-12T08:31:00.000Z')]);
    expect(ops.map((op) => op.kind)).toEqual(['refresh', 'counts']);
  });
});

describe('board-app · 增量片段与全量补拉两条路由', () => {
  let db: Db;
  let dao: GateDao;
  let server: Server;
  let baseUrl = '';
  let seq = 0;

  beforeEach(async () => {
    db = openDatabase(config, { path: ':memory:' });
    dao = GateDao.open(db);
    seq = 0;
    const app = express();
    app.use('/', createBoardRouter({ dao, now: () => new Date('2026-10-12T08:30:00.000Z') }));
    server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    db.close();
  });

  function seed(status: CaptureState, suffix = '001'): number {
    seq += 1;
    const record = createCaptureRecord(db, {
      accessionNo: `ACC-${String(seq).padStart(3, '0')}`,
      patientId: `P0001234${suffix}`,
      bodyPart: '甲状腺',
      examType: '超声',
      urgency: '普通',
    });
    db.prepare('UPDATE capture_record SET status = ? WHERE id = ?').run(status, record.id);
    return record.id;
  }

  it('GET /records/:id/fragment 按服务端泳道归属返回单卡 HTML 与页头计数', async () => {
    const pendingId = seed('待审核');
    seed('待补');

    const res = await fetch(`${baseUrl}/records/${pendingId}/fragment`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { recordId: number; lane: string; html: string; counts: { leader: number; technician: number } };

    expect(body.recordId).toBe(pendingId);
    expect(body.lane).toBe('leader'); // 泳道归属由 buildBoardModel 决定，不在片段路径里另写一套
    expect(body.html).toContain('card');
    expect(body.counts).toMatchObject({ leader: 1, technician: 1 });
  });

  it('已准入的记录不再上卡：片段回 lane=null，客户端据此摘节点', async () => {
    const id = seed('已准入');
    const res = await fetch(`${baseUrl}/records/${id}/fragment`);
    expect(res.status).toBe(200);
    expect(await res.json() as Record<string, unknown>).toMatchObject({ recordId: id, lane: null, html: '' });
  });

  it('非法 id 与不存在的记录分别回 400 / 404，不给 500', async () => {
    const bad = await fetch(`${baseUrl}/records/abc/fragment`);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { errorCode: string }).errorCode).toBe('API_BAD_REQUEST');

    const missing = await fetch(`${baseUrl}/records/999999/fragment`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { errorCode: string }).errorCode).toBe('API_RECORD_NOT_FOUND');
  });

  it('GET /board/sync 一次给齐三条泳道与页头计数', async () => {
    seed('待补');
    seed('待审核', '002');
    const res = await fetch(`${baseUrl}/board/sync`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      generatedAt: string;
      counts: Record<string, number>;
      lanes: { technician: unknown[]; leader: unknown[]; writeback: unknown[] };
    };

    expect(body.lanes.technician).toHaveLength(1);
    expect(body.lanes.leader).toHaveLength(1);
    expect(body.lanes.writeback).toHaveLength(0);
    expect(body.counts).toMatchObject({ technician: 1, leader: 1, admitted: 0, total: 2 });
    expect((body.lanes.technician[0] as { html: string }).html).toContain('card');
  });
});

describe('board-view · 页面脚本按增量与退避工作', () => {
  const page = renderBoardPage(
    buildBoardModel({ cards: [], decisions: new Map(), writebacks: [], generatedAt: '2026-10-12T08:30:00.000Z' }),
  );

  it('页面不再整屏 reload，改为定点换卡与退避重连', () => {
    expect(page).not.toContain('location.reload()');
    expect(page).toContain("fetch('/board/sync'");
    expect(page).toContain("'/records/'+encodeURIComponent(id)+'/fragment'");
    expect(page).toContain('computeReconnectDelay(BOARD_RECONNECT_POLICY,retryCount)');
    expect(page).toContain('sendResume()');
  });

  it('页内脚本自带退避公式与策略常量（无需打包器即可运行）', () => {
    expect(page).toContain('var BOARD_RECONNECT_POLICY=');
    expect(page).toContain('var computeReconnectDelay=');
  });

  it('忙碌守卫在页内存在：推送不覆盖正在操作的记录，操作结束再补拉', () => {
    expect(page).toContain('busy[id]=true');
    expect(page).toContain('if(busy[id]){return Promise.resolve();}');
    expect(page).toContain("delete busy[id];syncLanes();");
    // 首屏计数标签按文本回填：不改 renderCounts 的标记，以免既有断言与页面样式耦合
    expect(page).toContain("setCounts(d.counts)");
    expect(page).toContain('data-realtime-status');
  });
});