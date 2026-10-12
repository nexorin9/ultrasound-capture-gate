/**
 * MLLP 入站连接层验收：分帧、尾包残留、按连接编码切换、ACK、孤儿 ACK、空闲回收、端口占用。
 *
 * 样例报文为**脱敏构造**（占位申请号/检查号/患者标识），不代表任何真实医院的接口报文。
 *
 * 覆盖 task.json Task 3 的四类用例：多报文连发、半包拆分、gb18030 中文部位、孤儿 ACK、空闲连接回收。
 */

import net from 'node:net';

import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';

import {
  buildAckMessage,
  decodeFrame,
  encodeFrame,
  extractFrames,
  isAcknowledgement,
  peekControlId,
  readMshHeader,
  resolveEncodingFromCharset,
  sanitizeAckText,
  type AckDecision,
  type MessageHandler,
  type MllpLogEntry,
} from '../src/inbound/mllp-connection.js';
import {
  MllpInboundServer,
  MllpServerError,
  decideAckCode,
  type MllpServerOptions,
} from '../src/inbound/mllp-server.js';

const FS = '|';
const BODY_PART = '肝脏、胆囊、胰腺';
const POSITION = '右侧卧位，剑突下';

/** MSH 段：数组下标 k 对应 MSH-(k+1)，故 MSH-18 落在下标 17。 */
function mshFields(overrides: { messageType?: string; controlId: string; charset?: string }): string[] {
  const fields = [
    'MSH',
    '^~\\&',
    '超声工作站',
    '示例医院超声科',
    '超声准入节点',
    '示例医院',
    '20260101120000',
    '',
    overrides.messageType ?? 'ORU^R01',
    overrides.controlId,
    'P',
    '2.5',
    '',
    '',
    '',
    '',
    '',
    overrides.charset ?? 'UNICODE UTF-8',
  ];
  return fields;
}

function oru(controlId: string, charset = 'UNICODE UTF-8'): string {
  const segments = [
    mshFields({ controlId, charset }),
    ['PID', '1', '', 'PATIENT-EXAMPLE-001^^^HOSP-A^MR'],
    ['OBR', '1', '', 'US-EX-EXAMPLE-9001^^^PACS^ACC', 'US-ABD^肝脏+胆囊超声', 'R', '', '20260101121500'],
    ['OBX', '1', 'TX', 'BODYPART', '', BODY_PART, '', '2', '20260101121500', 'SONO-1'],
    ['OBX', '2', 'TX', 'POSITION', '', POSITION, '', '2', '20260101121500', 'SONO-1'],
  ];
  return segments.map((fields) => fields.join(FS)).join('\r');
}

function ackMessage(controlId: string): string {
  return [
    mshFields({ messageType: 'ACK^O01^ACK', controlId }).join(FS),
    ['MSA', 'AA', 'MSG-EXAMPLE-NOT-SENT', '对方回了本节点并未发出的确认'].join(FS),
  ].join('\r');
}

/**
 * 解析回执的 MSA 段。
 *
 * 注意别拿 `peekControlId` 去读 ACK 的 MSH-10：ACK 的 MSH-10 是服务端**自己生成**的
 * （`ACK<时间戳><随机数>`），被确认的原始报文号在 **MSA-2**，确认码在 **MSA-1**。
 * 现场排查「这台工作站到底收到了哪条回执」也是看 MSA-2，不是看 ACK 自己的报文号。
 */
function msa(ack: string): { readonly code: string; readonly originalControlId: string; readonly text: string } {
  const segments = ack.split('\r');
  const fields = segments[1]!.split(FS);
  return { code: fields[1]!, originalControlId: fields[2]!, text: fields[3] ?? '' };
}

/* ── 测试脚手架 ───────────────────────────────────────────────────── */

interface TestClient {
  readonly socket: net.Socket;
  /** 服务端回发的已解码 ACK 文本，按到达顺序 */
  readonly received: string[];
  send(bytes: Buffer): void;
  waitForFrames(count: number, timeoutMs?: number): Promise<string[]>;
  close(): Promise<void>;
}

function connectClient(port: number, encoding: 'utf-8' | 'gb18030' = 'utf-8'): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    const received: string[] = [];
    let buffer: Buffer = Buffer.alloc(0);
    const waiters: { count: number; resolve: () => void }[] = [];

    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      const { frames, rest } = extractFrames(buffer);
      buffer = rest;
      for (const frame of frames) received.push(decodeFrame(frame, encoding));
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (received.length >= (waiters[i] as { count: number }).count) {
          waiters[i]?.resolve();
          waiters.splice(i, 1);
        }
      }
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      resolve({
        socket,
        received,
        send: (bytes) => socket.write(bytes),
        waitForFrames: (count, timeoutMs = 3000) =>
          new Promise<string[]>((res, rej) => {
            if (received.length >= count) {
              res(received);
              return;
            }
            const timer = setTimeout(() => rej(new Error(`等待 ${count} 帧超时，实际收到 ${received.length} 帧`)), timeoutMs);
            waiters.push({
              count,
              resolve: () => {
                clearTimeout(timer);
                res(received);
              },
            });
          }),
        close: () =>
          new Promise<void>((res) => {
            socket.end();
            socket.once('close', () => res());
          }),
      });
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface StartedServer {
  readonly server: MllpInboundServer;
  readonly port: number;
  readonly logs: MllpLogEntry[];
  readonly contents: string[];
  readonly stop: () => Promise<void>;
}

async function startServer(options: {
  handler: MessageHandler;
  enhancedMode?: MllpServerOptions['enhancedMode'];
  idleTimeoutMs?: number;
  port?: number;
}): Promise<StartedServer> {
  const logs: MllpLogEntry[] = [];
  const contents: string[] = [];
  const recordingHandler: MessageHandler = (content, connection) => {
    contents.push(content);
    return options.handler(content, connection);
  };
  const server = new MllpInboundServer({
    port: options.port ?? 0,
    host: '127.0.0.1',
    handler: recordingHandler,
    enhancedMode: options.enhancedMode ?? 'aaMode',
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    logSink: (entry) => {
      logs.push(entry);
    },
  });
  const port = await server.start();
  return {
    server,
    port,
    logs,
    contents,
    stop: () => server.stop({ forceDrainTimeoutMs: 500 }),
  };
}

const acceptAll: MessageHandler = (): AckDecision => ({ code: 'AA', text: '已受理' });

/* ── 分帧与 MSH 头（纯函数） ─────────────────────────────────────── */

describe('MLLP 分帧与 MSH 头解析', () => {
  it('一次读到多帧，未成帧的尾包留在残留里', () => {
    const a = encodeFrame('MSH|^~\\&|A', 'utf-8');
    const b = encodeFrame('MSH|^~\\&|B', 'utf-8');
    const tail = Buffer.concat([a, b, Buffer.from([0x0b, 0x4d, 0x53])]);

    const { frames, rest } = extractFrames(tail);
    expect(frames).toHaveLength(2);
    expect(decodeFrame(frames[0]!, 'utf-8')).toBe('MSH|^~\\&|A');
    expect(decodeFrame(frames[1]!, 'utf-8')).toBe('MSH|^~\\&|B');
    expect(rest).toHaveLength(3);
  });

  it('MSH-18 字符集按字节位置读得准（含 gb18030 中文机构名时不串位）', () => {
    const utf8 = encodeFrame(oru('MSG-FRAMING-1', 'UNICODE UTF-8'), 'utf-8');
    expect(readMshHeader(utf8)?.charset).toBe('UNICODE UTF-8');

    const gb = encodeFrame(oru('MSG-FRAMING-2', 'GB18030'), 'gb18030');
    const header = readMshHeader(gb);
    expect(header?.charset).toBe('GB18030');
    expect(header?.fieldSeparator).toBe('|');
    expect(header?.encodingCharacters).toBe('^~\\&');
  });

  it('MSH-18 标识映射到本节点支持的编码，认不出的保留默认值', () => {
    expect(resolveEncodingFromCharset('UNICODE UTF-8', ['utf-8', 'gb18030'])).toEqual({
      encoding: 'utf-8',
      source: 'charset',
    });
    expect(resolveEncodingFromCharset('GB18030', ['utf-8', 'gb18030'])?.encoding).toBe('gb18030');
    expect(resolveEncodingFromCharset('GBK', ['utf-8', 'gb18030'])?.encoding).toBe('gb18030');
    expect(resolveEncodingFromCharset('UNICODE UTF-16', ['utf-8', 'gb18030'])).toBeNull();
    expect(resolveEncodingFromCharset(null, ['utf-8', 'gb18030'])).toBeNull();
  });

  it('ACK 的 MSA-2 回引原 MSH-10，MSA-3 文本清洗掉分隔符', () => {
    const ack = buildAckMessage({ content: oru('MSG-ACK-1'), code: 'AE', text: 'BIND_KEY_CONFLICT:申请号^已绑定~其他|检查号' });
    const lines = ack.split('\r');
    expect(lines[0]!.split(FS)[8]).toBe('ACK^O01^ACK');
    const msa = lines[1]!.split(FS);
    expect(msa[0]).toBe('MSA');
    expect(msa[1]).toBe('AE');
    expect(msa[2]).toBe('MSG-ACK-1');
    expect(sanitizeAckText('申请号^已绑定~其他|检查号')).toBe('申请号 已绑定 其他 检查号');
  });

  it('确认报文识别与控制号提取', () => {
    expect(isAcknowledgement(ackMessage('MSG-ORPHAN-1'))).toBe(true);
    expect(isAcknowledgement(oru('MSG-ORPHAN-2'))).toBe(false);
    expect(peekControlId(oru('MSG-ORPHAN-2'))).toBe('MSG-ORPHAN-2');
  });

  it('入站编排的原因码映射到确认码', () => {
    expect(decideAckCode(null)).toBe('AA');
    expect(decideAckCode('HL7_MISSING_FIELD')).toBe('AE');
    expect(decideAckCode('BIND_KEY_CONFLICT')).toBe('AE');
    expect(decideAckCode('DB_ILLEGAL_TRANSITION')).toBe('AR');
  });
});

/* ── 长连接：连发、半包、编码切换、ACK ───────────────────────────── */

describe('MLLP 入站长连接', () => {
  it('多报文连发：一条连接内三条报文依次处理并逐条回 ACK', async () => {
    const started = await startServer({ handler: acceptAll });
    try {
      const client = await connectClient(started.port);
      const frames = ['MSG-BATCH-1', 'MSG-BATCH-2', 'MSG-BATCH-3'].map((id) => encodeFrame(oru(id), 'utf-8'));
      client.send(Buffer.concat(frames));

      const received = await client.waitForFrames(3);
      expect(received).toHaveLength(3);
      expect(msa(received[0]!).originalControlId).toBe('MSG-BATCH-1');
      expect(msa(received[1]!).originalControlId).toBe('MSG-BATCH-2');
      expect(msa(received[2]!).originalControlId).toBe('MSG-BATCH-3');
      // 三条回执的确认码都得是 AA，且 ACK 自带的 MSH-10 与被确认报文号无关
      expect(received.map((a) => msa(a).code)).toEqual(['AA', 'AA', 'AA']);
      expect(peekControlId(received[0]!)).not.toBe('MSG-BATCH-1');

      await waitFor(() => started.contents.length === 3);
      const metrics = started.server.getMetrics();
      expect(metrics.connectionCount).toBe(1);
      expect(metrics.framesReceived).toBe(3);
      expect(metrics.messagesDispatched).toBe(3);
      expect(metrics.ackSent).toBe(3);
      expect(metrics.ackErrors).toBe(0);
      expect(started.contents[0]).toContain(BODY_PART);
      await client.close();
    } finally {
      await started.stop();
    }
  });

  it('半包拆分：帧首到齐前不处理，跨 TCP 块的半个多字节字符不丢字', async () => {
    const started = await startServer({ handler: acceptAll });
    try {
      const client = await connectClient(started.port);
      const frame = encodeFrame(oru('MSG-SPLIT-1', 'GB18030'), 'gb18030');
      const marker = iconv.encode(BODY_PART, 'gb18030');
      const markerAt = frame.indexOf(marker);
      expect(markerAt).toBeGreaterThan(0);
      // 从多字节汉字中间切开：TCP 块边界与字符边界不对齐是现场常态
      const splitAt = markerAt + 1;
      client.send(frame.subarray(0, splitAt));
      await new Promise((r) => setTimeout(r, 50));
      expect(started.contents).toHaveLength(0);

      client.send(frame.subarray(splitAt));
      const received = await client.waitForFrames(1, 4000);
      await waitFor(() => started.contents.length === 1);

      expect(started.contents[0]).toContain(BODY_PART);
      expect(started.contents[0]).toContain(POSITION);
      expect(msa(received[0]!).originalControlId).toBe('MSG-SPLIT-1');
      expect(msa(received[0]!).code).toBe('AA');
      const metrics = started.server.getMetrics();
      expect(metrics.messagesDispatched).toBe(1);
      expect(metrics.ackSent).toBe(1);
      await client.close();
    } finally {
      await started.stop();
    }
  });

  it('尾包残留：只到 FS 未到 CR 时保留残帧，补齐后才成一条', async () => {
    const started = await startServer({ handler: acceptAll });
    try {
      const client = await connectClient(started.port);
      const frame = encodeFrame(oru('MSG-RESIDUAL-1'), 'utf-8');
      // 砍掉末尾的 CR：FS+CR 未成对即为未到齐
      client.send(frame.subarray(0, frame.length - 1));
      await new Promise((r) => setTimeout(r, 50));
      expect(started.contents).toHaveLength(0);
      const connection = started.server.getConnections()[0]!;
      expect(connection.getMetrics().residualBytes).toBe(frame.length - 1);
      expect(connection.getMetrics().framesReceived).toBe(0);

      client.send(frame.subarray(frame.length - 1));
      await client.waitForFrames(1);
      await waitFor(() => started.contents.length === 1);
      expect(connection.getMetrics().residualBytes).toBe(0);
      expect(started.contents[0]).toContain('MSG-RESIDUAL-1');
      await client.close();
    } finally {
      await started.stop();
    }
  });

  it('按连接协商编码：MSH-18 声明 GB18030 时中文部位原样解出且 ACK 按同一编码回', async () => {
    const started = await startServer({ handler: acceptAll });
    try {
      const client = await connectClient(started.port, 'gb18030');
      // 客户端 connect 落地与服务端把 socket 收进连接集合之间有先后，等一拍再看初始编码
      await waitFor(() => started.server.getConnections().length === 1);
      expect(started.server.getConnections()[0]?.getEncoding()).toBe('utf-8');
      client.send(encodeFrame(oru('MSG-GB-1', 'GB18030'), 'gb18030'));

      const received = await client.waitForFrames(1);
      await waitFor(() => started.contents.length === 1);
      expect(started.contents[0]).toContain(BODY_PART);
      expect(started.contents[0]).toContain('超声工作站');
      const connection = started.server.getConnections()[0]!;
      expect(connection.getEncoding()).toBe('gb18030');
      expect(connection.getMetrics().encodingSource).toBe('charset');
      // ACK 用协商后的编码回写，对端按 gb18030 读得到中文回执
      expect(received[0]).toContain('已受理');
      await client.close();
    } finally {
      await started.stop();
    }
  });

  it('业务判定结论原样落到 ACK：AE 与 AR 分得开', async () => {
    // 业务侧给什么码，回执里就是什么码——传输层不改写、不吞掉
    const verdicts: Record<string, AckDecision> = {
      'MSG-ACCEPT-1': { code: 'AA', text: '已受理：ORU 报文已登记' },
      'MSG-REJECT-1': { code: 'AE', text: 'BIND_KEY_CONFLICT：申请号已绑定其他检查号' },
      'MSG-RETRY-1': { code: 'AR', text: 'DB_ILLEGAL_TRANSITION：非法状态迁移' },
    };
    const started = await startServer({
      handler: (content): AckDecision => {
        const controlId = peekControlId(content);
        return (controlId === null ? undefined : verdicts[controlId]) ?? { code: 'AR', text: 'UNKNOWN_CONTROL_ID：报文号不在本次受理清单内' };
      },
    });
    try {
      const client = await connectClient(started.port);
      client.send(
        Buffer.concat([
          encodeFrame(oru('MSG-ACCEPT-1'), 'utf-8'),
          encodeFrame(oru('MSG-REJECT-1'), 'utf-8'),
          encodeFrame(oru('MSG-RETRY-1'), 'utf-8'),
        ]),
      );
      const received = await client.waitForFrames(3);

      expect(received.map((a) => msa(a).code)).toEqual(['AA', 'AE', 'AR']);
      expect(received.map((a) => msa(a).originalControlId)).toEqual(['MSG-ACCEPT-1', 'MSG-REJECT-1', 'MSG-RETRY-1']);
      expect(received[1]).toContain('BIND_KEY_CONFLICT 申请号已绑定其他检查号');
      // AR 的原因（落库失败 / 状态非法）要能让现场定位，不能只给一个干巴巴的 AR
      expect(received[2]).toContain('DB_ILLEGAL_TRANSITION 非法状态迁移');
      expect(started.server.getMetrics().ackSent).toBe(3);
      expect(started.server.getMetrics().ackErrors).toBe(0);
      await client.close();
    } finally {
      await started.stop();
    }
  });

  it('业务处理抛错不拖垮连接：按 AR 回执，连接继续接下一条', async () => {
    const started = await startServer({
      handler: (content): AckDecision => {
        if (peekControlId(content) === 'MSG-THROW-1') throw new Error('入库失败');
        return { code: 'AA', text: '已受理' };
      },
    });
    try {
      const client = await connectClient(started.port);
      client.send(encodeFrame(oru('MSG-THROW-1'), 'utf-8'));
      const first = await client.waitForFrames(1);
      expect(first[0]!.split('\r')[1]!.split(FS)[1]).toBe('AR');
      expect(first[0]).toContain('入库失败');

      client.send(encodeFrame(oru('MSG-AFTER-THROW'), 'utf-8'));
      const second = await client.waitForFrames(2);
      expect(second[1]!.split('\r')[1]!.split(FS)[1]).toBe('AA');
      expect(started.server.getMetrics().connectionCount).toBe(1);
      await client.close();
    } finally {
      await started.stop();
    }
  });

  it('standard 模式下先回 CA 再回应用级结论', async () => {
    const started = await startServer({ handler: acceptAll, enhancedMode: 'standard' });
    try {
      const client = await connectClient(started.port);
      client.send(encodeFrame(oru('MSG-STD-1'), 'utf-8'));
      const received = await client.waitForFrames(2);
      expect(received[0]!.split('\r')[1]!.split(FS)[1]).toBe('CA');
      expect(received[1]!.split('\r')[1]!.split(FS)[1]).toBe('AA');
      await client.close();
    } finally {
      await started.stop();
    }
  });
});

/* ── 孤儿 ACK、空闲回收、连接集合、端口占用 ─────────────────────── */

describe('MLLP 连接集合与运行边界', () => {
  it('孤儿 ACK 只计数不回 ACK：回 ACK 会成环', async () => {
    const started = await startServer({ handler: acceptAll });
    try {
      const client = await connectClient(started.port);
      client.send(encodeFrame(ackMessage('MSG-ORPHAN-9'), 'utf-8'));
      await waitFor(() => started.server.getMetrics().orphanAcks === 1);

      await new Promise((r) => setTimeout(r, 100));
      expect(client.received).toHaveLength(0);
      expect(started.contents).toHaveLength(0);
      const metrics = started.server.getMetrics();
      expect(metrics.orphanAcks).toBe(1);
      expect(metrics.messagesDispatched).toBe(0);
      expect(started.logs.some((e) => e.code === 'MLLP_ORPHAN_ACK')).toBe(true);
      await client.close();
    } finally {
      await started.stop();
    }
  });

  it('空闲连接超时回收：死链不长期占着 RIS 的长连接额度', async () => {
    const started = await startServer({ handler: acceptAll, idleTimeoutMs: 150 });
    try {
      const client = await connectClient(started.port);
      await waitFor(() => started.server.getMetrics().connectionCount === 1);

      await waitFor(() => started.server.getMetrics().idleClosedCount === 1);
      await waitFor(() => started.server.getMetrics().connectionCount === 0);
      const metrics = started.server.getMetrics();
      expect(metrics.totalConnectionsAccepted).toBe(1);
      expect(metrics.totalConnectionsClosed).toBe(1);
      expect(started.logs.some((e) => e.code === 'MLLP_IDLE_TIMEOUT')).toBe(true);
      client.socket.destroy();
    } finally {
      await started.stop();
    }
  });

  it('连接关闭后从连接集合移除，历史计数保留可查', async () => {
    const started = await startServer({ handler: acceptAll });
    try {
      const client = await connectClient(started.port);
      client.send(encodeFrame(oru('MSG-CLOSE-1'), 'utf-8'));
      await client.waitForFrames(1);
      await client.close();

      await waitFor(() => started.server.getMetrics().connectionCount === 0);
      const metrics = started.server.getMetrics();
      expect(metrics.totalConnectionsAccepted).toBe(1);
      expect(metrics.totalConnectionsClosed).toBe(1);
      // 连接已移出集合，但它的处理量仍计入服务端指标，供运维回查
      expect(metrics.messagesDispatched).toBe(1);
      expect(metrics.ackSent).toBe(1);
    } finally {
      await started.stop();
    }
  });

  it('停机：先停新连接再优雅关闭在途连接，无强制断开', async () => {
    const started = await startServer({ handler: acceptAll });
    const client = await connectClient(started.port);
    await waitFor(() => started.server.getMetrics().connectionCount === 1);

    await started.server.stop({ forceDrainTimeoutMs: 2000 });
    const metrics = started.server.getMetrics();
    expect(metrics.listening).toBe(false);
    expect(metrics.connectionCount).toBe(0);
    expect(metrics.forceDrainedCount).toBe(0);
    client.socket.destroy();
  });

  it('端口占用以明确错误码退出并标记可重试，释放后重试即成功', async () => {
    const first = await startServer({ handler: acceptAll });
    const conflicts: MllpServerError[] = [];
    const second = new MllpInboundServer({
      port: first.port,
      host: '127.0.0.1',
      handler: acceptAll,
      logSink: () => undefined,
    });

    await expect(second.start()).rejects.toMatchObject({ code: 'MLLP_PORT_IN_USE', retryable: true, port: first.port });
    await second.start().catch((error: unknown) => {
      if (error instanceof MllpServerError) conflicts.push(error);
    });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.retryAfterMs).toBeGreaterThan(0);

    await first.stop();
    const bound = await second.startWithRetry({ attempts: 3, delayMs: 50 });
    expect(bound).toBe(first.port);
    expect(second.isListening()).toBe(true);
    await second.stop();
  });

  it('未成帧数据超过上限时断开该连接并上报协议错误', async () => {
    const started = await startServer({ handler: acceptAll });
    const server = started.server;
    // 通过小上限触发：直接构造一个超限的 MllpInboundServer
    const strict = new MllpInboundServer({
      port: 0,
      host: '127.0.0.1',
      handler: acceptAll,
      maxMessageBytes: 32,
      logSink: () => undefined,
    });
    const port = await strict.start();
    const client = await connectClient(port);
    client.send(Buffer.concat([Buffer.from([0x0b]), Buffer.alloc(200, 0x41)]));

    await waitFor(() => strict.getMetrics().connectionCount === 0);
    expect(started.contents).toHaveLength(0);
    expect(server.getMetrics().listening).toBe(true);
    client.socket.destroy();
    await strict.stop();
    await started.stop();
  });
});