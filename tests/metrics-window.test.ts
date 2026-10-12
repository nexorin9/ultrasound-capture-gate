/**
 * 容量与可观测性指标窗口的测试（任务 42）。
 *
 * 覆盖三件事：
 *   1. **P95 与计数在阈值内**：注入样本后 ACK / 判定耗时的 P95 落在实测区间，
 *      降级率与差分计数对得上；
 *   2. **重启后计数不异常归零**：落盘 → 新进程接续，累计值接着往上加，
 *      而不是清零重记（交班对比最怕这个）；
 *   3. **窗口切换落盘**：到期写出一个窗口文件，窗口增量清零、累计不动。
 *
 * 走真实文件系统（临时目录）与真实 `RuntimeLog`，没有 mock 写盘；
 * 断言只引用业务可读的量（延迟毫秒、条数、比率），不绑实现细节。
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MetricsWindow, type InboundAbsoluteCounters } from '../src/audit/metrics-window.js';
import { RuntimeLog } from '../src/audit/runtime-log.js';

/** 可推进的假时钟：窗口与节流都靠它，不用真等 15 分钟。 */
class FakeClock {
  constructor(private current: Date) {}
  now = (): Date => this.current;
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

let dir: string;
let clock: FakeClock;
let logLines: string[];
let log: RuntimeLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ucg-metrics-'));
  clock = new FakeClock(new Date('2026-03-02T01:00:00.000Z'));
  logLines = [];
  log = new RuntimeLog({ sink: (line) => logLines.push(line), minLevel: 'debug', now: clock.now });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 入站绝对计数构造器：只写关心的字段，其余给 0。 */
function inbound(partial: Partial<InboundAbsoluteCounters>): InboundAbsoluteCounters {
  return {
    connectionsAccepted: 0,
    connectionsClosed: 0,
    connectionsActive: 0,
    messagesDispatched: 0,
    ackSent: 0,
    ackErrors: 0,
    orphanAcks: 0,
    idleClosedCount: 0,
    ...partial,
  };
}

describe('指标窗口 · P95 与计数', () => {
  it('注入样本后 ACK 与判定的 P95 落在实测区间、降级率对得上', () => {
    const metrics = new MetricsWindow({ now: clock.now, windowMs: 15 * 60 * 1000, log });

    // 18 条快包（5–20ms）+ 2 条慢包（900 / 1200ms）
    for (const ms of [5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 6, 7, 8]) metrics.observeAck(ms);
    metrics.observeAck(900);
    metrics.observeAck(1200);

    // 10 条判定：8 条 20–60ms 快判，1 条降级（220ms），1 条 180ms
    for (const ms of [20, 25, 30, 35, 40, 45, 50, 55]) metrics.observeJudgment(ms, false);
    metrics.observeJudgment(220, true);
    metrics.observeJudgment(180, false);

    const snap = metrics.snapshot();
    expect(snap.window.ackSamples).toBe(20);
    expect(snap.window.ackP95Ms).toBe(900); // 最慢那 5% 就是 900ms，不插值
    expect(snap.window.ackP95Ms).toBeLessThanOrEqual(1200);
    expect(snap.window.judgmentSamples).toBe(10);
    expect(snap.window.judgmentP95Ms).toBeGreaterThanOrEqual(180);
    expect(snap.window.judged).toBe(10);
    expect(snap.window.degraded).toBe(1);
    expect(snap.window.degradationRate).toBeCloseTo(0.1, 4);
  });

  it('入站计数按绝对值差分累加，重复喂同一组不重复计数、连接峰值不回退', () => {
    const metrics = new MetricsWindow({ now: clock.now, windowMs: 15 * 60 * 1000 });

    metrics.observeInbound(inbound({ connectionsAccepted: 4, connectionsActive: 4, messagesDispatched: 10, ackSent: 10 }));
    metrics.observeInbound(inbound({ connectionsAccepted: 4, connectionsActive: 4, messagesDispatched: 10, ackSent: 10 }));
    metrics.observeInbound(inbound({ connectionsAccepted: 6, connectionsClosed: 2, connectionsActive: 4, messagesDispatched: 25, ackSent: 24, orphanAcks: 1 }));

    const snap = metrics.snapshot();
    expect(snap.inbound.connectionsAccepted).toBe(6);
    expect(snap.inbound.connectionsClosed).toBe(2);
    expect(snap.inbound.messagesDispatched).toBe(25);
    expect(snap.inbound.ackSent).toBe(24);
    expect(snap.inbound.orphanAcks).toBe(1);
    expect(snap.inbound.peakConnections).toBe(4);
    expect(snap.inbound.connectionsActive).toBe(4);
    expect(snap.window.messagesDispatched).toBe(25);
  });

  it('对端计数器归零（入站重启 / 切备机）后累计值接着加，不会永久冻住', () => {
    const metrics = new MetricsWindow({ now: clock.now, windowMs: 15 * 60 * 1000 });
    metrics.observeInbound(inbound({ connectionsAccepted: 3, connectionsActive: 3, messagesDispatched: 12, ackSent: 12 }));
    // 入站服务器换了实例、绝对值从头再来：累计不能被拉回 0，也不能从此不再增长
    metrics.observeInbound(inbound({ connectionsAccepted: 1, connectionsActive: 1, messagesDispatched: 2, ackSent: 2 }));

    const snap = metrics.snapshot();
    expect(snap.inbound.connectionsAccepted).toBe(4);
    expect(snap.inbound.messagesDispatched).toBe(14);
    expect(snap.inbound.ackSent).toBe(14);
    expect(snap.window.messagesDispatched).toBe(14);
  });
});

describe('指标窗口 · 重启后接续', () => {
  it('落盘后新进程接续累计计数，不清零重记', () => {
    const persistPath = join(dir, 'metrics-state.json');

    const first = new MetricsWindow({ now: clock.now, windowMs: 15 * 60 * 1000, persistPath, log });
    first.observeInbound(inbound({ connectionsAccepted: 5, connectionsActive: 5, messagesDispatched: 40, ackSent: 39, orphanAcks: 1 }));
    expect(first.flush()).toBe(true);
    expect(first.snapshot().countersPersisted).toBe(true);

    // 重启：时钟前移、入站服务器绝对值从 0 重新开始
    clock.advance(60_000);
    const second = new MetricsWindow({ now: clock.now, windowMs: 15 * 60 * 1000, persistPath, log });
    const restored = second.snapshot();
    expect(restored.inbound.messagesDispatched).toBe(40);
    expect(restored.inbound.ackSent).toBe(39);
    expect(restored.inbound.orphanAcks).toBe(1);
    expect(restored.inbound.peakConnections).toBe(5);

    second.observeInbound(inbound({ connectionsAccepted: 2, connectionsActive: 2, messagesDispatched: 7, ackSent: 7 }));
    const after = second.snapshot();
    expect(after.inbound.messagesDispatched).toBe(47);
    expect(after.inbound.ackSent).toBe(46);
    expect(after.inbound.peakConnections).toBe(5); // 历史峰值不被重启抹掉
    expect(logLines.some((l) => l.includes('METRICS_COUNTERS_RESTORED'))).toBe(true);
  });

  it('状态文件损坏时按首次启动处理并留告警，不拿半截数字当基线', () => {
    const persistPath = join(dir, 'metrics-state.json');
    const first = new MetricsWindow({ now: clock.now, persistPath, log });
    first.observeInbound(inbound({ connectionsAccepted: 9, connectionsActive: 9, messagesDispatched: 90, ackSent: 90 }));
    first.flush();
    // 模拟断电留下的半截文件
    writeFileSync(persistPath, '{"version":1,"cumul', 'utf8');

    const second = new MetricsWindow({ now: clock.now, persistPath, log });
    expect(second.snapshot().inbound.messagesDispatched).toBe(0);
    expect(logLines.some((l) => l.includes('METRICS_PERSIST_FAILED'))).toBe(true);
  });
});

describe('指标窗口 · 窗口切换落盘', () => {
  it('到期写出一个窗口文件：窗口增量清零、累计不变、窗口号递增', () => {
    const snapshotDir = join(dir, 'windows');
    const metrics = new MetricsWindow({ now: clock.now, windowMs: 60_000, snapshotDir, persistPath: join(dir, 'state.json'), log });

    for (const ms of [10, 12, 14, 16, 18, 900]) metrics.observeAck(ms);
    metrics.observeJudgment(40, false);
    metrics.observeJudgment(60, true);
    metrics.observeInbound(inbound({ connectionsAccepted: 3, connectionsActive: 3, messagesDispatched: 8, ackSent: 8 }));
    expect(metrics.snapshot().window.ackSamples).toBe(6);

    clock.advance(60_001);
    const next = metrics.snapshot();

    expect(next.windowIndex).toBe(1);
    expect(next.window.ackSamples).toBe(0);
    expect(next.window.ackP95Ms).toBeNull(); // 没样本是 null，不是 0
    expect(next.window.degradationRate).toBeNull();
    expect(next.window.messagesDispatched).toBe(0);
    expect(next.inbound.messagesDispatched).toBe(8); // 累计不动

    const files = readdirSync(snapshotDir);
    expect(files).toEqual(['metrics-window-0000.json']);
    const written = JSON.parse(readFileSync(join(snapshotDir, files[0] ?? ''), 'utf8')) as {
      version: number;
      window: { ackSamples: number; ackP95Ms: number | null; judged: number; degraded: number };
      inbound: { messagesDispatched: number };
    };
    expect(written.version).toBe(1);
    expect(written.window.ackSamples).toBe(6);
    expect(written.window.ackP95Ms).toBe(900);
    expect(written.window.judged).toBe(2);
    expect(written.window.degraded).toBe(1);
    expect(written.inbound.messagesDispatched).toBe(8);
    expect(logLines.some((l) => l.includes('METRICS_WINDOW_SNAPSHOT_WRITTEN'))).toBe(true);
  });

  it('时钟跨过多个窗口时逐个补写，不吞掉中间的窗口', () => {
    const snapshotDir = join(dir, 'windows');
    const metrics = new MetricsWindow({ now: clock.now, windowMs: 60_000, snapshotDir });

    metrics.observeInbound(inbound({ connectionsAccepted: 1, connectionsActive: 1, messagesDispatched: 3, ackSent: 3 }));
    clock.advance(3 * 60_000 + 5);
    metrics.observeInbound(inbound({ connectionsAccepted: 1, connectionsActive: 1, messagesDispatched: 4, ackSent: 4 }));

    expect(metrics.snapshot().windowIndex).toBe(3);
    expect(readdirSync(snapshotDir)).toEqual([
      'metrics-window-0000.json',
      'metrics-window-0001.json',
      'metrics-window-0002.json',
    ]);
  });

  it('落盘目录不可写时主流程不受影响，只留一条告警', () => {
    const blocked = join(dir, 'windows', 'windows'); // 父级先建成文件，mkdir 会失败
    mkdirSync(join(dir, 'windows'), { recursive: true });
    writeFileSync(blocked, 'not-a-dir', 'utf8');
    const metrics = new MetricsWindow({ now: clock.now, windowMs: 60_000, snapshotDir: blocked, log });

    metrics.observeAck(12);
    clock.advance(60_001);
    const snap = metrics.snapshot();

    expect(snap.windowIndex).toBe(1);
    expect(snap.inbound.peakConnections).toBe(0);
    expect(logLines.some((l) => l.includes('METRICS_PERSIST_FAILED'))).toBe(true);
  });
});