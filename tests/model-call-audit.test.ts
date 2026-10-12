/**
 * 模型调用元数据审计与调用链关联（task 26）。
 *
 * 关注五件事：
 * 1. 正常调用与四类异常 outcome（not_configured / timeout / unreachable /
 *    schema_invalid）**各落一行**元数据，且 request_id ↔ record_id 能对上；
 * 2. 脱敏过滤：detail 里带患者姓名 / 身份证 / 手机号的，落库后一律是〔已脱敏〕；
 * 3. 凭据不落库：整张表序列化后搜不到 api_key 原文；
 * 4. 按记录查调用链：只回本条记录的调用，顺序按写入序，重试折进 attempts 不拆行；
 * 5. 审计写失败不拖垮判定：落库钩子抛错被兜住并交 onError，判定结果照常返回。
 *
 * 端点用**本地协议替身**（注入 fetchImpl），不连任何真实推理服务。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig, type GateConfig } from '../src/config';
import { openDatabase, type Db } from '../src/db/index.js';
import { createCaptureRecord } from '../src/domain/capture-record.js';
import { ModelGateway, type FetchLike, type ModelCallMeta } from '../src/gate/model-gateway';
import type { RuleGateResult } from '../src/gate/rules';
import {
  attachModelCallToRecord,
  createModelCallSink,
  findModelCallByRequestId,
  listModelCallsForRecord,
  recordModelCall,
  renderCallChain,
  scrubPatientFields,
  summarizeCallChain,
} from '../src/audit/model-call-log.js';

const config: GateConfig = loadConfig({}, { strict: false });

const GATE_RESULT: RuleGateResult = {
  recordKey: 'EX-2026-0001',
  tier: '腹部',
  tierFallback: false,
  baselineSource: 'baselines/abdominal.tsv',
  missing: [],
  reasonCodes: ['RULE_PARAM_OUT_OF_RANGE'],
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

const VALID_CONTENT = JSON.stringify({
  verdict: 'fail',
  confidence: 0.82,
  reasons: [{ code: 'DEPTH_OUT_OF_RANGE', message: '深度超出腹部档区间' }],
  focus: '把深度调回档位区间后重新采集',
});

function modelConfig(env: Record<string, string | undefined> = {}): GateConfig {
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

const UNCONFIGURED = modelConfig();

const CONFIGURED = modelConfig({
  MODEL_BASE_URL: 'https://llm.intra.example.cn/v1',
  MODEL_NAME: 'hospital-qwen',
  MODEL_API_KEY: 'test-only-key',
  MODEL_TIMEOUT_MS: '200',
  MODEL_MAX_RETRIES: '1',
});

/** 已配置端点，只改某一两个模型参数（重试次数、超时时长）。 */
function configured(overrides: Record<string, string>): GateConfig {
  return modelConfig({
    MODEL_BASE_URL: 'https://llm.intra.example.cn/v1',
    MODEL_NAME: 'hospital-qwen',
    MODEL_API_KEY: 'test-only-key',
    MODEL_TIMEOUT_MS: '200',
    MODEL_MAX_RETRIES: '1',
    ...overrides,
  });
}

function completionResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 512, completion_tokens: 128 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

let db: Db;
let recordId: number;
let seq = 0;

beforeEach(() => {
  db = openDatabase(config, { path: ':memory:' });
  recordId = createCaptureRecord(db, {
    accessionNo: 'ACC-2026-0001',
    patientId: 'P-8891',
    examNo: `EX-2026-${String((seq += 1)).padStart(4, '0')}`,
    status: '待审核',
  }).id;
});

afterEach(() => {
  db.close();
});

describe('调用元数据落库', () => {
  it('正常调用：落一行，元数据与 request_id ↔ record_id 关联正确', async () => {
    const gw = new ModelGateway({
      config: CONFIGURED,
      fetchImpl: async () => completionResponse(VALID_CONTENT),
      onCall: createModelCallSink({ db, recordId }),
    });

    const res = await gw.judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(true);

    const rows = listModelCallsForRecord(db, recordId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.recordId).toBe(recordId);
    expect(row.requestId).toBe(res.ok ? res.meta.requestId : '');
    expect(row.model).toBe('hospital-qwen');
    expect(row.outcome).toBe('ok');
    expect(row.outcomeLabel).toBe('调用成功');
    expect(row.degraded).toBe(false);
    expect(row.attempts).toBe(1);
    expect(row.tokensIn).toBe(512);
    expect(row.tokensOut).toBe(128);
    expect(row.templateId).toBe('judge_capture');
    expect(row.promptVersion).not.toBeNull();
    expect(row.schemaVersion).not.toBeNull();
    expect(row.latencyMs).toBeGreaterThanOrEqual(0);
    // 单查与列表是同一行
    expect(findModelCallByRequestId(db, row.requestId)?.id).toBe(row.id);
  });

  it('未配置端点：落一行 not_configured，且不发任何 HTTP 请求', async () => {
    let calls = 0;
    const gw = new ModelGateway({
      config: UNCONFIGURED,
      fetchImpl: async () => {
        calls += 1;
        return completionResponse(VALID_CONTENT);
      },
      onCall: createModelCallSink({ db, recordId }),
    });

    const res = await gw.judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(false);
    expect(calls).toBe(0);

    const rows = listModelCallsForRecord(db, recordId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('not_configured');
    expect(rows[0]!.degraded).toBe(true);
    expect(rows[0]!.attempts).toBe(0);
    expect(rows[0]!.detail).toContain('未配置');
  });

  it('调用超时：落一行 timeout，重试一次后 attempts=2', async () => {
    const gw = new ModelGateway({
      config: configured({ MODEL_TIMEOUT_MS: '30' }),
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      onCall: createModelCallSink({ db, recordId }),
    });

    const res = await gw.judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(false);

    const rows = listModelCallsForRecord(db, recordId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('timeout');
    expect(rows[0]!.degraded).toBe(true);
    expect(rows[0]!.attempts).toBe(2);
    expect(rows[0]!.detail).toContain('30ms');
  });

  it('端点不可达：503 重试后落一行 unreachable', async () => {
    const gw = new ModelGateway({
      config: configured({}),
      fetchImpl: async () =>
        new Response('upstream unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
      onCall: createModelCallSink({ db, recordId }),
    });

    const res = await gw.judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(false);

    const rows = listModelCallsForRecord(db, recordId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('unreachable');
    expect(rows[0]!.degraded).toBe(true);
    expect(rows[0]!.attempts).toBe(2);
  });

  it('4xx 不重试：落一行 unreachable 且 attempts=1（不谎称重试过）', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(
        JSON.stringify({
          error: { message: 'json_schema is not supported by this endpoint', type: 'invalid_request_error' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    const gw = new ModelGateway({
      config: configured({ MODEL_MAX_RETRIES: '2' }),
      fetchImpl,
      onCall: createModelCallSink({ db, recordId }),
    });

    await gw.judgeCapture(GATE_RESULT);
    const rows = listModelCallsForRecord(db, recordId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('unreachable');
    expect(rows[0]!.attempts).toBe(1);
    // 端点回了 error.message，比光一个 HTTP 400 有用
    expect(rows[0]!.detail).toContain('json_schema is not supported');
    expect(rows[0]!.detail).toContain('请求被拒，不重试');
  });

  it('结构化输出不合规：落一行 schema_invalid，不重试', async () => {
    const gw = new ModelGateway({
      config: configured({ MODEL_MAX_RETRIES: '2' }),
      fetchImpl: async () => completionResponse(JSON.stringify({ verdict: 'fail' })),
      onCall: createModelCallSink({ db, recordId }),
    });

    const res = await gw.judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(false);

    const rows = listModelCallsForRecord(db, recordId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('schema_invalid');
    expect(rows[0]!.degraded).toBe(true);
    expect(rows[0]!.attempts).toBe(1);
  });

  it('四类异常 outcome 各落一行，互不覆盖', () => {
    const outcomes = ['not_configured', 'timeout', 'unreachable', 'schema_invalid'] as const;
    for (const outcome of outcomes) {
      recordModelCall(db, {
        recordId,
        meta: {
          requestId: `req-${outcome}`,
          model: 'hospital-qwen',
          latencyMs: 12,
          tokensIn: 0,
          tokensOut: 0,
          outcome,
          attempts: 1,
          templateId: 'judge_capture',
          promptVersion: 'p1',
          schemaVersion: 's1',
          detail: null,
        },
      });
    }
    const rows = listModelCallsForRecord(db, recordId);
    expect(rows.map((r) => r.outcome)).toEqual([...outcomes]);
    expect(rows.every((r) => r.degraded)).toBe(true);
  });

  it('同一 request_id 只落一行（重试折进 attempts，不按次拆行）', () => {
    const meta = {
      requestId: 'req-dup',
      model: 'hospital-qwen',
      latencyMs: 10,
      tokensIn: 1,
      tokensOut: 2,
      outcome: 'unreachable' as const,
      attempts: 2,
      templateId: 'judge_capture',
      promptVersion: 'p1',
      schemaVersion: 's1',
      detail: '端点返回 HTTP 503',
    };
    recordModelCall(db, { recordId, meta });
    expect(() => recordModelCall(db, { recordId, meta })).toThrow();
    expect(listModelCallsForRecord(db, recordId)).toHaveLength(1);
  });
});

describe('脱敏过滤', () => {
  it('患者字段名后的取值整段打码；裸身份证与手机号一并打码', () => {
    const scrubbed = scrubPatientFields(
      '端点返回 HTTP 400；上下文 PID-5: 张三；patient_id=P-8891；身份证号 11010119900307461X；联系 13800001111',
    );
    expect(scrubbed.redactedCount).toBeGreaterThanOrEqual(4);
    expect(scrubbed.text).not.toContain('张三');
    expect(scrubbed.text).not.toContain('P-8891');
    expect(scrubbed.text).not.toContain('11010119900307461X');
    expect(scrubbed.text).not.toContain('13800001111');
    expect(scrubbed.text).toContain('〔已脱敏〕');
    expect(scrubbed.text).toContain('HTTP 400');
  });

  it('不含患者信息的失败原因原样保留（不把正常句子打烂）', () => {
    const detail = '响应体不是合法 JSON';
    expect(scrubPatientFields(detail)).toEqual({ text: detail, redactedCount: 0, fields: [] });
    expect(scrubPatientFields(null).text).toBe('');
  });

  it('写库前脱敏：detail 里的患者字段落库后查不到明文', () => {
    const row = recordModelCall(db, {
      recordId,
      meta: {
        requestId: 'req-redact',
        model: 'hospital-qwen',
        latencyMs: 5,
        tokensIn: 0,
        tokensOut: 0,
        outcome: 'unreachable',
        attempts: 1,
        templateId: 'judge_capture',
        promptVersion: 'p1',
        schemaVersion: 's1',
        detail: '请求被拒：patient_name=李秀英，手机号 13900002222',
      },
    });
    expect(row).toBeGreaterThan(0);
    const stored = findModelCallByRequestId(db, 'req-redact');
    expect(stored?.detail).toContain('〔已脱敏〕');
    expect(stored?.detail).not.toContain('李秀英');
    expect(stored?.detail).not.toContain('13900002222');
  });

  it('凭据零落库：端点把 api_key 回显在错误体里，落库后也搜不到原文', async () => {
    const gw = new ModelGateway({
      config: configured({ MODEL_MAX_RETRIES: '0' }),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { message: 'invalid api key: test-only-key' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      onCall: createModelCallSink({ db, recordId }),
    });

    await gw.judgeCapture(GATE_RESULT);
    const rows = listModelCallsForRecord(db, recordId);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('test-only-key');
    // 打码后仍要留下「401 / 凭据不对」这条可排障的信息，不能整句抹掉
    expect(rows[0]!.detail).toContain('HTTP 401');
    expect(rows[0]!.detail).toContain('***');
  });

  it('凭据零落库：审计字段是封闭白名单，元数据上多挂的键进不了表', () => {
    recordModelCall(db, {
      recordId,
      meta: {
        requestId: 'req-secret',
        model: 'hospital-qwen',
        latencyMs: 5,
        tokensIn: 0,
        tokensOut: 0,
        outcome: 'unreachable',
        attempts: 1,
        templateId: 'judge_capture',
        promptVersion: 'p1',
        schemaVersion: 's1',
        detail: null,
        // 模拟有人图省事把整个 config.model 塞进元数据
        apiKey: 'test-only-key',
        patient_name: '李秀英',
      } as unknown as ModelCallMeta,
    });
    const dump = JSON.stringify(listModelCallsForRecord(db, recordId));
    expect(dump).not.toContain('test-only-key');
    expect(dump).not.toContain('李秀英');
  });
});

describe('按记录查询调用链', () => {
  function seed(requestId: string, record: number, outcome: 'ok' | 'timeout', detail: string | null): void {
    recordModelCall(db, {
      recordId: record,
      meta: {
        requestId,
        model: 'hospital-qwen',
        latencyMs: 30,
        tokensIn: 10,
        tokensOut: 5,
        outcome,
        attempts: 1,
        templateId: 'judge_capture',
        promptVersion: 'p1',
        schemaVersion: 's1',
        detail,
      },
    });
  }

  it('只回本条记录的调用，按写入序排列', () => {
    const other = createCaptureRecord(db, {
      accessionNo: 'ACC-OTHER',
      patientId: 'P-7702',
      examNo: 'EX-OTHER',
      status: '待审核',
    }).id;

    seed('r-1', recordId, 'ok', null);
    seed('r-2', recordId, 'timeout', '超过 200ms 未响应');
    seed('r-3', other, 'ok', null);

    const rows = listModelCallsForRecord(db, recordId);
    expect(rows.map((r) => r.requestId)).toEqual(['r-1', 'r-2']);
    expect(listModelCallsForRecord(db, other).map((r) => r.requestId)).toEqual(['r-3']);
    expect(listModelCallsForRecord(db, 999999)).toEqual([]);
  });

  it('摘要给出次数、降级数、token 合计与最近一次结论', () => {
    seed('r-1', recordId, 'ok', null);
    seed('r-2', recordId, 'timeout', null);

    const summary = summarizeCallChain(db, recordId);
    expect(summary.total).toBe(2);
    expect(summary.okCount).toBe(1);
    expect(summary.degradedCount).toBe(1);
    expect(summary.byOutcome.ok).toBe(1);
    expect(summary.byOutcome.timeout).toBe(1);
    expect(summary.byOutcome.schema_invalid).toBe(0);
    expect(summary.totalTokensIn).toBe(20);
    expect(summary.totalTokensOut).toBe(10);
    expect(summary.latest?.requestId).toBe('r-2');
    expect(summarizeCallChain(db, 999999).latest).toBeNull();
  });

  it('调用先于建记录时可后挂，重复挂载幂等', () => {
    // record_id 为 null 的调用不在任何记录下，查不出来
    recordModelCall(db, {
      recordId: null,
      meta: {
        requestId: 'r-attach',
        model: 'hospital-qwen',
        latencyMs: 8,
        tokensIn: 1,
        tokensOut: 1,
        outcome: 'ok',
        attempts: 1,
        templateId: 'suggest_remediation',
        promptVersion: 'p1',
        schemaVersion: 's2',
        detail: null,
      },
    });
    expect(attachModelCallToRecord(db, 'r-attach', recordId)).toEqual({
      attached: true,
      previousRecordId: null,
    });
    expect(attachModelCallToRecord(db, 'r-attach', recordId)).toEqual({
      attached: true,
      previousRecordId: recordId,
    });
    expect(attachModelCallToRecord(db, 'r-not-exist', recordId).attached).toBe(false);
    expect(listModelCallsForRecord(db, recordId).map((r) => r.requestId)).toEqual(['r-attach']);
    expect(listModelCallsForRecord(db, 999999)).toEqual([]);
  });

  it('人读调用链：标出结论、耗时、降级与否；无调用时明说结论来自规则引擎', () => {
    seed('r-1', recordId, 'ok', null);
    seed('r-2', recordId, 'timeout', '超过 200ms 未响应');
    const text = renderCallChain(listModelCallsForRecord(db, recordId));
    expect(text).toContain('调用成功');
    expect(text).toContain('降级 是');
    expect(text).toContain('超过 200ms 未响应');
    expect(text).toContain('采集判读');
    expect(renderCallChain([])).toContain('没有模型调用记录');
  });
});

describe('审计钩子失败不拖垮判定', () => {
  it('落库抛错时被兜住并交 onError，模型结果照常返回', async () => {
    const errors: unknown[] = [];
    const brokenDb = {
      prepare: () => {
        throw new Error('database is locked');
      },
    } as unknown as Db;

    const gw = new ModelGateway({
      config: CONFIGURED,
      fetchImpl: async () => completionResponse(VALID_CONTENT),
      onCall: createModelCallSink({
        db: brokenDb,
        recordId,
        onError: (err) => errors.push(err),
      }),
    });

    const res = await gw.judgeCapture(GATE_RESULT);
    expect(res.ok).toBe(true);
    expect(errors).toHaveLength(1);
    expect(listModelCallsForRecord(db, recordId)).toHaveLength(0);
  });
});
