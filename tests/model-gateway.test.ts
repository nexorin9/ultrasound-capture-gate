/**
 * ModelGateway 测试：结构化输出、超时、5xx、非 JSON、schema 不符、元数据落审计。
 *
 * 端点全部用**本地协议替身**（注入 fetchImpl），不连任何真实推理服务；
 * 替身只存在于测试数据层，产品代码路径只认 OpenAI 兼容的 HTTP 形状。
 */

import { describe, expect, it } from 'vitest';
import { loadConfig, type GateConfig } from '../src/config';
import { ModelGateway, type FetchLike, type ModelCallMeta } from '../src/gate/model-gateway';
import type { RuleGateResult } from '../src/gate/rules';
import { validateJudgeCapture } from '../src/gate/schema';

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
  paramChecks: [
    {
      tag: 'DEPTH',
      label: '深度',
      raw: 16,
      value: 16,
      unit: 'cm',
      unitResolved: true,
      baseMin: 6,
      baseMax: 12,
      min: 5.4,
      max: 12.6,
      tolerance: 0.6,
      inRange: false,
    },
  ],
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
  advisories: ['深度单位已折算为 cm'],
  comboFindings: [],
  comboBlocking: false,
  hasBlocking: true,
};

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

const CONFIGURED = configFor({
  MODEL_BASE_URL: 'https://llm.intra.example.cn/v1',
  MODEL_NAME: 'hospital-qwen',
  MODEL_API_KEY: 'test-only-key',
  MODEL_TIMEOUT_MS: '200',
  MODEL_MAX_RETRIES: '1',
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function completionResponse(content: string): Response {
  return jsonResponse({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 512, completion_tokens: 128 },
  });
}

describe('ModelGateway', () => {
  it('正常结构化响应：解析出判读结论并把元数据交给审计钩子', async () => {
    const seen: ModelCallMeta[] = [];
    let requestBody: Record<string, unknown> | null = null;
    const fetchImpl: FetchLike = async (_url, init) => {
      requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return completionResponse(
        JSON.stringify({
          verdict: 'fail',
          confidence: 0.82,
          reasons: [{ code: 'DEPTH_OUT_OF_RANGE', message: '深度 16 cm 超出腹部档 5.4–12.6 cm' }],
          focus: '把深度调到 12 cm 以内后重新采集',
        }),
      );
    };
    const gw = new ModelGateway({ config: CONFIGURED, fetchImpl, onCall: (m) => seen.push(m) });

    const res = await gw.judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.verdict).toBe('fail');
    expect(res.value.reasons[0]?.code).toBe('DEPTH_OUT_OF_RANGE');
    expect(res.meta.tokensIn).toBe(512);
    expect(res.meta.tokensOut).toBe(128);
    expect(res.meta.outcome).toBe('ok');
    expect(res.meta.attempts).toBe(1);
    // 模板各自带版本：判读链路为 p1.judge-capture（族号 p1），审计里能区分是哪套话术判的
    expect(res.meta.promptVersion).toBe('p1.judge-capture');
    expect(res.meta.schemaVersion).toBe('s1');

    // 请求确实走 OpenAI 兼容的 /chat/completions，并带上 json_schema
    expect(seen).toHaveLength(1);
    const sent = requestBody as unknown as {
      model: string;
      response_format: { type: string; json_schema: { schema: unknown } };
    };
    expect(sent.model).toBe('hospital-qwen');
    expect(sent.response_format.type).toBe('json_schema');
    expect(sent.response_format.json_schema.schema).toBeTruthy();
  });

  it('凭据只出现在请求头，不进元数据与审计', async () => {
    let authHeader: string | undefined;
    const seen: ModelCallMeta[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      authHeader = (init.headers as Record<string, string>)['authorization'];
      return completionResponse(
        JSON.stringify({ verdict: 'hold', confidence: 0.5, reasons: [], focus: '请组长看一眼' }),
      );
    };
    const gw = new ModelGateway({ config: CONFIGURED, fetchImpl, onCall: (m) => seen.push(m) });
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(authHeader).toBe('Bearer test-only-key');
    expect(JSON.stringify(seen)).not.toContain('test-only-key');
    expect(JSON.stringify(res.meta)).not.toContain('test-only-key');
    // 患者可识别字段不进元数据
    expect(JSON.stringify(seen)).not.toContain('姓名');
  });

  it('超时：按 timeout 归类，不推进任何业务状态', async () => {
    const fetchImpl: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    const gw = new ModelGateway({ config: CONFIGURED, fetchImpl });
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('timeout');
    expect(res.meta.attempts).toBe(2); // 首次 + 1 次重试
    expect(res.detail).toContain('200ms');
  });

  it('5xx：重试到上限后归为 unreachable', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response('boom', { status: 503 });
    };
    const gw = new ModelGateway({ config: CONFIGURED, fetchImpl });
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(calls).toBe(2);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('unreachable');
    expect(res.detail).toContain('503');
  });

  it('4xx：不重试，请求本身有问题重试无意义', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response('unauthorized', { status: 401 });
    };
    const gw = new ModelGateway({ config: CONFIGURED, fetchImpl });
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(calls).toBe(1);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('unreachable');
    expect(res.detail).toContain('不重试');
  });

  it('非 JSON 响应：归为 schema_invalid 并写明原因', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response('抱歉，我不能完成这个请求。', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    const gw = new ModelGateway({ config: CONFIGURED, fetchImpl });
    const res = await gw.suggestRemediation(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('schema_invalid');
    expect(res.detail).toContain('JSON');
  });

  it('JSON 但不符合 schema：与不可达同义，不做猜测性修补', async () => {
    const fetchImpl: FetchLike = async () =>
      completionResponse(JSON.stringify({ verdict: 'pass', confidence: '很高' }));
    const gw = new ModelGateway({ config: CONFIGURED, fetchImpl });
    const res = await gw.judgeCapture(GATE_RESULT);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('schema_invalid');
    expect(res.detail).toContain('$.confidence');
    // 不做猜测性修补：失败分支不携带任何半截结论给调用方
    expect(Object.keys(res)).not.toContain('value');
  });

  it('整改提示：按 schema 校验并保持步骤有序', async () => {
    const fetchImpl: FetchLike = async () =>
      completionResponse(
        JSON.stringify({
          summary: '深度越界且增益缺失，重采一幅即可提交',
          steps: [
            { order: 1, action: '把深度上限调到 12 cm', expect: '看板不再报深度越界' },
            { order: 2, action: '在设备上补录增益值', expect: '缺项列表里增益消失' },
          ],
          cautions: ['床旁检查无 ECG 同步，请人工确认心率'],
        }),
      );
    const gw = new ModelGateway({ config: CONFIGURED, fetchImpl });
    const res = await gw.suggestRemediation(GATE_RESULT);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.steps).toHaveLength(2);
    expect(res.value.steps[1]?.order).toBe(2);
    expect(res.value.cautions).toHaveLength(1);
  });

  it('未配置端点：不发任何请求，直接 not_configured', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return completionResponse('{}');
    };
    const gw = new ModelGateway({ config: configFor({}), fetchImpl });
    expect(gw.isConfigured()).toBe(false);

    const res = await gw.judgeCapture(GATE_RESULT);
    expect(calls).toBe(0);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.outcome).toBe('not_configured');
  });

  it('元数据落审计：sink 收到一条完整记录', async () => {
    const rows: ModelCallMeta[] = [];
    const fetchImpl: FetchLike = async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    };
    const gw = new ModelGateway({
      config: configFor({ MODEL_MAX_RETRIES: '0', ...pick(CONFIGURED) }),
      fetchImpl,
      onCall: (m) => rows.push(m),
    });
    await gw.judgeCapture(GATE_RESULT);

    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(Object.keys(row).sort()).toEqual(
      [
        'attempts',
        'detail',
        'latencyMs',
        'model',
        'outcome',
        'promptVersion',
        'requestId',
        'schemaVersion',
        'templateId',
        'tokensIn',
        'tokensOut',
      ].sort(),
    );
    expect(row.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.templateId).toBe('judge_capture');
    expect(row.outcome).toBe('unreachable');
    expect(row.detail).toContain('ECONNREFUSED');
    expect(row.attempts).toBe(1);
  });
});

function pick(config: GateConfig): Record<string, string> {
  return {
    MODEL_BASE_URL: config.model.baseUrl ?? '',
    MODEL_NAME: config.model.name ?? '',
    MODEL_API_KEY: config.model.apiKey ?? '',
    MODEL_TIMEOUT_MS: String(config.model.timeoutMs),
  };
}

describe('本地 schema 校验器', () => {
  it('缺字段即判不合规，并指出字段路径', () => {
    const res = validateJudgeCapture({ verdict: 'pass', confidence: 0.9, reasons: [] });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.violations.map((v) => v.path)).toContain('$.focus');
  });

  it('verdict 不在三分之内即拒绝', () => {
    const res = validateJudgeCapture({
      verdict: 'approved',
      confidence: 0.9,
      reasons: [],
      focus: '直接放行',
    });
    expect(res.ok).toBe(false);
  });

  it('confidence 越界即拒绝', () => {
    const res = validateJudgeCapture({
      verdict: 'pass',
      confidence: 3,
      reasons: [],
      focus: '通过',
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.violations.map((v) => v.path)).toContain('$.confidence');
  });
});
