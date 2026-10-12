/**
 * 看板实时通道测试：批量推送 + 断线自动重连 + 重连后补拉最新快照。
 *
 * 走真实 `ws` 服务端 + 真实 socket，不注入替身：重连退避、握手、快照时机
 * 只有真连一遍才算验过。退避间隔调到几十毫秒，保证测试秒级跑完。
 */

import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RuntimeLog } from '../src/audit/runtime-log.js';
import { BoardEventHub, ReconnectingBoardClient, type BoardEvent, type BoardSnapshotMessage } from '../src/web/ws-hub.js';

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 本轮建过的 HTTP 服务器上的裸连接；`closeAllConnections` 不管已升级的 WebSocket，只能自己掐。 */
let sockets = new Set<Socket>();

/** 起一个最小 HTTP 服务器，并记下它接到的每条 TCP 连接。 */
function makeServer(): Server {
  sockets = new Set();
  const s = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('board');
  });
  s.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  return s;
}

/** 关停服务：先掐掉所有 TCP 连接（含升级成 WebSocket 的），否则 `server.close()` 会一直挂着等它。 */
function shut(server: Server): Promise<void> {
  return new Promise((resolve) => {
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

let logLines: string[];
let log: RuntimeLog;
let hub: BoardEventHub;
let server: Server;
let client: ReconnectingBoardClient | null = null;
/** 快照数据源：改动它就等于「库里有了新数据」，重连后应看到最新值。 */
let snapshotData: { pending: number; admitted: number };

function snapshotProvider(): { revision: number; generatedAt: string; data: { pending: number; admitted: number } } {
  return { revision: hub.currentRevision(), generatedAt: new Date().toISOString(), data: { ...snapshotData } };
}

beforeEach(async () => {
  logLines = [];
  log = new RuntimeLog({ sink: (line) => logLines.push(line), minLevel: 'debug' });
  snapshotData = { pending: 3, admitted: 1 };
  hub = new BoardEventHub({ snapshotProvider, log, batchWindowMs: 10 });
  server = makeServer();
  hub.attachToHttp(server, '/ws/board');
  await new Promise<void>((resolve) => server.listen(0, resolve));
});

afterEach(async () => {
  client?.close();
  client = null;
  hub.close();
  await shut(server);
});

function startClient(port: number): ReconnectingBoardClient {
  const c = new ReconnectingBoardClient({
    url: `ws://127.0.0.1:${port}/ws/board`,
    minReconnectionDelay: 40,
    maxReconnectionDelay: 200,
    minUptime: 20,
    connectionTimeout: 1_000,
    logger: (message) => logLines.push(message),
  });
  c.start();
  client = c;
  return c;
}

describe('首连与批量推送', () => {
  it('首连即下发全量快照，随后按批推送事件', async () => {
    const port = (server.address() as AddressInfo).port;
    const snapshots: BoardSnapshotMessage[] = [];
    const events: BoardEvent[] = [];
    const c = new ReconnectingBoardClient({
      url: `ws://127.0.0.1:${port}/ws/board`,
      onSnapshot: (m) => snapshots.push(m),
      onEvent: (e) => events.push(e),
      minReconnectionDelay: 40,
      minUptime: 20,
      connectionTimeout: 1_000,
    });
    client = c;
    c.start();

    await waitFor(() => snapshots.length >= 1);
    expect(snapshots[0]?.reason).toBe('initial');
    expect(snapshots[0]?.snapshot.data).toEqual({ pending: 3, admitted: 1 });

    const before = hub.currentRevision();
    hub.publishMany([
      { kind: 'review.confirmed', payload: { recordId: 1 } },
      { kind: 'review.rejected', payload: { recordId: 2 } },
      { kind: 'writeback.updated', payload: { pending: 1 } },
    ]);
    hub.flush();
    expect(hub.currentRevision()).toBe(before + 3);

    await waitFor(() => events.length >= 3);
    expect(events.map((e) => e.revision)).toEqual([before + 1, before + 2, before + 3]);
    expect(events.map((e) => e.kind)).toEqual(['review.confirmed', 'review.rejected', 'writeback.updated']);
    expect(c.eventsReceived()).toBe(3);
    expect(logLines.some((l) => l.includes('WEB_EVENT_PUSHED'))).toBe(true);
  });
});

describe('断线自动重连并补拉快照', () => {
  it('服务重启后客户端自己接回，并拉到最新快照', async () => {
    const port = (server.address() as AddressInfo).port;
    const snapshots: BoardSnapshotMessage[] = [];
    const c = new ReconnectingBoardClient({
      url: `ws://127.0.0.1:${port}/ws/board`,
      onSnapshot: (m) => snapshots.push(m),
      minReconnectionDelay: 40,
      maxReconnectionDelay: 200,
      minUptime: 20,
      connectionTimeout: 1_000,
      logger: (message) => logLines.push(message),
    });
    client = c;
    c.start();

    await waitFor(() => snapshots.length === 1);
    expect(snapshots[0]?.reason).toBe('initial');

    // 断线：服务停掉，老连接随之断开
    await shut(server);
    // 断线期间业务又推进了几单——重连拿到的必须是这之后的数据，而不是断线前的旧值
    snapshotData = { pending: 9, admitted: 5 };
    hub.publishMany([{ kind: 'capture.updated', payload: { recordId: 3 } }]);

    // 原地重开同一个端口（等价于服务重启）
    server = makeServer();
    hub.attachToHttp(server, '/ws/board');
    await new Promise<void>((resolve) => server.listen(port, resolve));

    await waitFor(() => c.snapshotsReceived() >= 2, 8_000);
    expect(snapshots[0]?.reason).toBe('initial');
    expect(snapshots[1]?.reason).toBe('reconnect');
    // 「最新」快照：断线期间新增的单在里头
    expect(snapshots[1]?.snapshot.data).toEqual({ pending: 9, admitted: 5 });
    expect(snapshots[1]?.snapshot.revision).toBeGreaterThan(snapshots[0]?.snapshot.revision ?? 0);
    expect(logLines.some((l) => l.includes('WEB_CLIENT_DISCONNECTED'))).toBe(true);
    expect(logLines.some((l) => l.includes('WEB_SNAPSHOT_SENT'))).toBe(true);
  }, 20_000);

  it('端口无人监听时按指数退避重试，间隔封顶在 maxReconnectionDelay', async () => {
    const port = (server.address() as AddressInfo).port;
    await shut(server); // 先停服务，客户端只能对着没人监听的端口重试

    const delays: number[] = [];
    const c = new ReconnectingBoardClient({
      url: `ws://127.0.0.1:${port}/ws/board`,
      minReconnectionDelay: 40,
      maxReconnectionDelay: 90,
      reconnectionDelayGrowFactor: 2,
      minUptime: 20,
      connectionTimeout: 300,
      logger: (message) => {
        const m = /间隔 (\d+)ms/.exec(message);
        if (m?.[1] !== undefined) delays.push(Number(m[1]));
      },
    });
    client = c;
    c.start();

    await waitFor(() => delays.length >= 3, 8_000);
    // min * grow^(retry-1)：40 → 80 → 90（封顶）
    expect(delays[0]).toBe(40);
    expect(delays[1]).toBe(80);
    expect(delays[2]).toBe(90);
    expect(Math.max(...delays)).toBeLessThanOrEqual(90);
    expect(c.snapshotsReceived()).toBe(0);
  }, 20_000);

  it('主动关闭后不再重连', async () => {
    const port = (server.address() as AddressInfo).port;
    const c = startClient(port);
    await waitFor(() => c.snapshotsReceived() === 1);
    const before = c.retries();
    c.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(c.snapshotsReceived()).toBe(1);
    expect(c.retries()).toBe(before);
  });
});
