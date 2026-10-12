/**
 * OpenAI 兼容协议兼容性测试（契约层）。
 *
 * ══════════════════════════════════════════════════════════════════════
 *  【标注】**协议已实现 / 真实端点未实连**
 *   - 已实现：`ModelGateway` 按 OpenAI 兼容的 `/chat/completions` 真实 HTTP
 *     形状发请求（方法、路径、请求头、请求体字段、响应解析、错误体解析），
 *     本文件用真实 TCP 监听逐字核对，不连任何推理服务。
 *   - 未实连：本轮**没有**对本院/院内推理服务的真实端点发起过调用。
 *     端点的鉴权方式、是否真支持 `response_format.json_schema`、
 *     `max_tokens` 上限与 usage 字段口径，均需部署方在联调时以真实端点复验。
 *     替身只存在于 tests/ 内（tests/support/openai-compatible-stub.ts），
 *     src/ 不感知替身，也没有任何代码路径指向它。
 * ══════════════════════════════════════════════════════════════════════
 *
 * 与 tests/model-gateway.test.ts 的分工：那份注入 fetch，覆盖 outcome 分类；
 * 这份起真实 socket，锁死协议形状（字段、头、路径、拼接、错误体）。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, type GateConfig } from '../src/config';
import { ModelGateway } from '../src/gate/model-gateway';
import type { RuleGateResult } from '../src/gate/rules';
import {
  startOpenAiCompatibleStub,
  type OpenAiCompatibleStub,
  type StubMode,
  type StubOptions,
} from './support/openai-compatible-stub';

const GATE_RESULT: RuleGateResult = {
  recordKey: 'EX-2026-0001',
  tier: '腹部',
  tierFallback: false,
  baselineSource: 'baselines/abdominal.tsv',
  missing: [
    {
      code: 'RULE_MISSING_TAG',
      tag: 'GAIN',
      label: '增益',
      message: '增益字段缺失，无法判断是否落在档位区间',
    },
  ],
  reasonCodes: ['RULE_MISSING_TAG'],
  paramChecks: [],
  timeWindow: {
    orderTime: '2026-03-04T09:20:00+08:00',
    capturedAt: '2026-03-04T09:41:00+08:00',
    elapsedMinutes: 21,
    windowMinutes: 30,
    orderTimeParsed: true,
    capturedAtParsed: true,
    beforeOrder: false,
    withinWindow: true,
  },
  advisories: [],
  comboFindings: [],
  comboBlocking: false,
  hasBlocking: true,
};

let stub: OpenAiCompatibleStub | null = null;

afterEach(async () => {
  if (stub !== null) {
    await stub.close();
    stub = null;
  }
});

function configFor(env: Record<string, string | undefined>): GateConfig {
  return loadConfig(
    {
      FHIR_BASE_URL: 'https://fhir.example.cn',
      FHIR_CLIENT_ID: 'client',
      FHIR_CLIENT_SECRET: 'secret',
      ...env,
    },
    { strict: true },
  );
}

/** 用替身起一个配置：base_url 直接取替身给的地址，其余参数写死便于断言。 */
async function stubbedGateway(
  mode: StubMode | ((index: number) => StubMode),
  extraEnv: Record<string, string> = {},
  stubOptions: Pick<StubOptions, 'delayMs' | 'usage' | 'content'> = {},
): Promise<{ gw: ModelGateway; stub: OpenAiCompatibleStub }> {
  const created = await startOpenAiCompatibleStub({ mode, ...stubOptions });
  stub = created;
  const config = configFor({
    MODEL_BASE_URL: created.baseUrl,
    MODEL_NAME: 'hospital-qwen',
    MODEL_API_KEY: 'test-only-key',
    MODEL_TIMEOUT_MS: '200',
    MODEL_MAX_RETRIES: '1',
    MODEL_MAX_TOKENS: '512',
    ...extraEnv,
  });
  return { gw: new ModelGateway({ config }), stub: created };
}

describe('OpenAI 兼容契约 · 请求形状（协议已实现 / 真实端点未实连）', () => {
  it('POST /v1/chat/completions：base_url 拼接无重斜杠、缺尾斜杠也能对上', async () => {
    const { gw, stub: s } = await stubbedGateway('ok');

    // 运维常把 MODEL_BASE_URL 写成带尾斜杠的 .../v1/；装载层应抹平，
    // 否则拼出来是 .../v1//chat/completions，多数推理网关会直接 404。
    const trailing = configFor({
      MODEL_BASE_URL: `${s.baseUrl}/`,
      MODEL_NAME: 'hospital-qwen',
      MODEL_API_KEY: 'test-only-key',
    });
    expect(trailing.model.baseUrl).toBe(s.baseUrl);

    const res = await new ModelGateway({ config: trailing }).judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(true);
    expect(s.captured).toHaveLength(1);
    expect(s.captured[0]!.method).toBe('POST');
    expect(s.captured[0]!.path).toBe('/v1/chat/completions');
    void gw;
  });

  it('请求头：content-type 为 JSON，凭据只出现在 authorization 头', async () => {
    const { gw, stub: s } = await stubbedGateway('ok');
    await gw.judgeCapture(GATE_RESULT);

    const sent = s.captured[0]!;
    expect(sent.headers['content-type']).toContain('application/json');
    expect(sent.headers['authorization']).toBe('Bearer test-only-key');
    // 凭据绝不能顺路出现在请求体里
    expect(sent.rawBody).not.toContain('test-only-key');
  });

  it('未配 MODEL_API_KEY 时不带 authorization 头（院内免鉴权部署）', async () => {
    const s = await startOpenAiCompatibleStub({ mode: 'ok' });
    stub = s;
    const config = configFor({ MODEL_BASE_URL: s.baseUrl, MODEL_NAME: 'hospital-qwen' });
    expect(config.model.apiKey).toBeNull();

    const res = await new ModelGateway({ config }).judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(true);
    expect(s.captured[0]!.headers['authorization']).toBeUndefined();
  });

  it('请求体字段齐备：model / messages / temperature / max_tokens / response_format', async () => {
    const { gw, stub: s } = await stubbedGateway('ok');
    await gw.judgeCapture(GATE_RESULT);

    const body = s.captured[0]!.json as {
      model: string;
      temperature: number;
      max_tokens: number;
      messages: Array<{ role: string; content: string }>;
      response_format: {
        type: string;
        json_schema: { name: string; strict: boolean; schema: unknown };
      };
    };
    expect(body.model).toBe('hospital-qwen');
    expect(body.temperature).toBe(0);
    expect(body.max_tokens).toBe(512); // 来自 MODEL_MAX_TOKENS
    expect(Array.isArray(body.messages)).toBe(true);
    expect(body.messages.length).toBeGreaterThan(0);
    expect(body.messages.every((m) => m.role === 'system' || m.role === 'user')).toBe(true);
    // 结构化输出：json_schema 是本产品不靠提示词硬凑结构的关键开关
    expect(body.response_format.type).toBe('json_schema');
    expect(body.response_format.json_schema.name).toBe('gate_decision');
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema).toBeTruthy();
  });

  it('响应解析：choices[0].message.content + usage 两个计数', async () => {
    const { gw } = await stubbedGateway('ok', {}, { usage: { prompt_tokens: 731, completion_tokens: 96 } });
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.verdict).toBe('fail');
    expect(res.meta.tokensIn).toBe(731);
    expect(res.meta.tokensOut).toBe(96);
  });

  it('重试耗尽后仍返回同一份元数据字段，审计口径不随协议异常漂移', async () => {
    const { gw } = await stubbedGateway('server_error');
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.meta.attempts).toBe(2);
    expect(res.meta.tokensIn).toBe(0);
    expect(Object.keys(res.meta).sort()).toContain('promptVersion');
  });
});

describe('OpenAI 兼容契约 · 错误路径（协议已实现 / 真实端点未实连）', () => {
  it('非 JSON 响应体：schema_invalid 且说明里写明是 JSON 问题', async () => {
    const { gw } = await stubbedGateway('non_json');
    const res = await gw.suggestRemediation(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('schema_invalid');
    expect(res.detail).toContain('JSON');
    // 不重试：同样的请求再来一遍还是同样的响应体
    expect(res.meta.attempts).toBe(1);
  });

  it('200 但缺 choices：按结构不合规处理，不拿空 content 去凑', async () => {
    const { gw } = await stubbedGateway('malformed_shape');
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('schema_invalid');
    expect(res.meta.attempts).toBe(1);
  });

  it('error.message 契约：把端点给的原因摘出来，并打掉凭据字样', async () => {
    const config = configFor({
      MODEL_BASE_URL: 'http://127.0.0.1:1/v1', // 本用例不连网，fetchImpl 全权接管
      MODEL_NAME: 'hospital-qwen',
      MODEL_API_KEY: 'test-only-key',
      MODEL_MAX_RETRIES: '0',
    });
    // 故意让替身把 key 原文塞回错误体（真实端点在鉴权失败时确会回显 token 片段），
    // 验证网关拼 detail 时会打码，而不是把它抄进审计。
    const gw = new ModelGateway({
      config,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: { message: 'bad key test-only-key rejected', type: 'invalid_request_error' },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    });
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.detail).toContain('HTTP 400');
    expect(res.detail).toContain('bad key *** rejected');
    expect(res.detail).not.toContain('test-only-key');
    expect(res.detail).toContain('不重试');
  });

  it('200 却回 error 体：判为结构不合规，不把错误消息当结论', async () => {
    const { gw, stub: s } = await stubbedGateway('error_body');
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(s.requestCount()).toBe(1);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('schema_invalid');
    expect(res.meta.attempts).toBe(1);
  });

  it('429：重试到上限，归 unreachable 且带状态码', async () => {
    const { gw, stub: s } = await stubbedGateway('rate_limited');
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(s.requestCount()).toBe(2);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('unreachable');
    expect(res.detail).toContain('429');
  });

  it('429 后恢复：第一次限流、第二次正常，重试序列按契约走通', async () => {
    const { gw, stub: s } = await stubbedGateway((i) => (i === 0 ? 'rate_limited' : 'ok'));
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(s.requestCount()).toBe(2);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.meta.attempts).toBe(2);
  });

  it('5xx：重试到上限后归 unreachable', async () => {
    const { gw, stub: s } = await stubbedGateway('server_error');
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(s.requestCount()).toBe(2);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('unreachable');
    expect(res.detail).toContain('503');
  });

  it('5xx 后恢复：第二次拿到结构化结果', async () => {
    const { gw, stub: s } = await stubbedGateway((i) => (i === 0 ? 'server_error' : 'ok'));
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(s.requestCount()).toBe(2);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.meta.attempts).toBe(2);
  });

  it('超时：端点不回，按 timeout 归类并重试一次', async () => {
    const { gw, stub: s } = await stubbedGateway('slow', {}, { delayMs: 3_000 });
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('timeout');
    expect(res.meta.attempts).toBe(2);
    expect(res.detail).toContain('200ms');
    // 端点确实收到了两次挂起的请求（替身不回应，由客户端超时先到）
    expect(s.requestCount()).toBe(2);
  });

  it('连接被拒：端点没起时归 unreachable，不抛裸异常给调用方', async () => {
    // 先起一个替身只为拿到一个确定没在监听的端口
    const s = await startOpenAiCompatibleStub({ mode: 'ok' });
    const deadBase = s.baseUrl;
    await s.close();
    stub = null; // 已关闭，afterEach 不再重复 close

    const config = configFor({
      MODEL_BASE_URL: deadBase,
      MODEL_NAME: 'hospital-qwen',
      MODEL_TIMEOUT_MS: '500',
      MODEL_MAX_RETRIES: '0',
    });
    const res = await new ModelGateway({ config }).judgeCapture(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('unreachable');
    expect(res.meta.attempts).toBe(1);
    expect(res.detail).toMatch(/ECONNREFUSED|EADDRNOTAVAIL|unknown_error/);
  });
});