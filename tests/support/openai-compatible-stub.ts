/**
 * OpenAI 兼容端点的**本地协议替身** —— 只存在于 tests/ 内，产品代码看不见它。
 *
 * 为什么不用注入 fetch 就完事：注入 fetch 只能证明「我们构造了一个对象」，
 * 证不了「我们真的按 OpenAI 兼容的 HTTP 形状发出去了」。这一层起真实 TCP 监听，
 * 让请求真的走一次 socket：方法、路径、请求头、请求体逐字从网上落到这里，
 * 返回的响应体再逐字回到网关。协议形状对不上，这里先炸。
 *
 * 边界（务必保留）：
 * - 本文件在 tests/ 下，src/ 里没有任何 import 它的路径，产品代码不感知替身存在。
 * - 替身里的凭据（Authorization）只用于断言「凭据出现在该出现的地方」，
 *   测试串一律是 test-only-*，不连任何真实推理服务、不读真实环境变量。
 * - 它模拟的是**协议形状**，不是院内真实推理服务的行为：真实端点尚未实连。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** 替身能摆出的响应形态，与 OpenAI 兼容端点在异常时的常见回法一一对应。 */
export const STUB_MODES = [
  /** 200 + 合法 chat.completion（content 是调用方给定的 JSON 串） */
  'ok',
  /** 429 Too Many Requests + OpenAI 风格错误体 */
  'rate_limited',
  /** 503 Service Unavailable + 纯文本体 */
  'server_error',
  /** 200 但响应体不是 JSON（推理服务被打回成人话时常见） */
  'non_json',
  /** 200 + JSON 但形状不是 chat.completion（choices 缺失） */
  'malformed_shape',
  /** 200 + 标准错误体（error.message 契约） */
  'error_body',
  /** 挂住不回应，用于触发客户端超时 */
  'slow',
] as const;

export type StubMode = (typeof STUB_MODES)[number];

export interface CapturedRequest {
  method: string;
  /** 原始请求行里的路径（含 base_url 前缀），用于核对 base_url 拼接 */
  path: string;
  headers: Record<string, string>;
  rawBody: string;
  /** rawBody 解析结果；非 JSON 时为 null */
  json: Record<string, unknown> | null;
}

export interface StubOptions {
  /** 固定形态，或按第 n 次请求（从 0 起）分别给形态，用于验证重试序列 */
  mode?: StubMode | ((index: number) => StubMode);
  /** slow 形态下延迟多久才回应；其余形态忽略 */
  delayMs?: number;
  /**
   * 正常形态回给 content 的 JSON 串；不给则回一个合法的判读结论。
   * 也可以给「第 n 次请求（从 0 起）各回什么」的函数——同一次会话里判读与整改草稿
   * 走的是两条链路、两种 schema，一次性的串表达不了这个差异。
   */
  content?: string | ((index: number) => string);
  /** ok 形态回给 usage 的 token 数 */
  usage?: { prompt_tokens: number; completion_tokens: number };
}

export interface OpenAiCompatibleStub {
  /** 形如 http://127.0.0.1:<port>/v1；末段无斜杠，直接拼 /chat/completions */
  baseUrl: string;
  /** 逐次记录收到的请求，重试场景下会有多条 */
  captured: CapturedRequest[];
  /** 请求总次数（含重试） */
  requestCount(): number;
  close(): Promise<void>;
}

const DEFAULT_CONTENT = JSON.stringify({
  verdict: 'fail',
  confidence: 0.82,
  reasons: [{ code: 'DEPTH_OUT_OF_RANGE', message: '深度超出腹部档区间' }],
  focus: '把深度调回档位区间后重新采集',
});

/** 起一个真实监听的 OpenAI 兼容端点替身。调用方负责 close()（afterEach 里做）。 */
export async function startOpenAiCompatibleStub(options: StubOptions = {}): Promise<OpenAiCompatibleStub> {
  const captured: CapturedRequest[] = [];
  const pendingTimers = new Set<NodeJS.Timeout>();

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        json = null;
      }
      const index = captured.length;
      captured.push({
        method: req.method ?? '',
        path: req.url ?? '',
        headers: normalizeHeaders(req),
        rawBody,
        json,
      });

      const mode =
        typeof options.mode === 'function'
          ? options.mode(index)
          : (options.mode ?? 'ok');

      if (mode === 'slow') {
        // 挂住不回，让客户端自己的 AbortController 触发超时；close 时一并清掉。
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          sendCompletion(res, options, index);
        }, options.delayMs ?? 5_000);
        pendingTimers.add(timer);
        return;
      }
      switch (mode) {
        case 'rate_limited':
          sendJson(res, 429, {
            error: {
              message: 'Rate limit reached for requests. Please try again in 2s.',
              type: 'rate_limit_error',
              code: 'rate_limit_exceeded',
            },
          });
          return;
        case 'server_error':
          sendText(res, 503, 'upstream inference backend unavailable');
          return;
        case 'non_json':
          sendText(res, 200, '抱歉，我不能完成这个请求。');
          return;
        case 'malformed_shape':
          sendJson(res, 200, { object: 'chat.completion', id: 'chatcmpl-shape-1' });
          return;
        case 'error_body':
          sendJson(res, 200, {
            error: {
              message: 'response_format.json_schema is not supported by this deployment',
              type: 'invalid_request_error',
              code: 'unsupported_value',
            },
          });
          return;
        default:
          sendCompletion(res, options, index);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    captured,
    requestCount: () => captured.length,
    close: async () => {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      server.closeAllConnections?.();
    },
  };
}

function sendCompletion(res: ServerResponse, options: StubOptions, index: number): void {
  const content =
    typeof options.content === 'function' ? options.content(index) : options.content;
  sendJson(res, 200, {
    object: 'chat.completion',
    id: 'chatcmpl-stub-1',
    model: 'stub-model',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: content ?? DEFAULT_CONTENT },
      },
    ],
    usage: options.usage ?? { prompt_tokens: 731, completion_tokens: 96 },
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function normalizeHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : (v ?? '');
  }
  return out;
}