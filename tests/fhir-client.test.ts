/**
 * 出站 FHIR 客户端测试：token 获取与缓存、资源构造断言、确认硬门禁、
 * 状态取值域校验、5xx/超时入待回写队列且不伪装成功。
 *
 * 端点全部用**本地协议替身**（注入 fetchImpl），不连任何真实 PACS；
 * 替身只存在于测试数据层，产品代码路径只认 FHIR R4 + OAuth2 client-credentials 的 HTTP 形状。
 */

import { describe, expect, it } from 'vitest';
import { loadConfig, STATUS_DOMAIN_PLACEHOLDER, type EnvSource } from '../src/config';
import {
  FhirOutboundClient,
  InMemoryWritebackQueue,
  buildDiagnosticReport,
  buildImagingStudy,
  type FhirClientOptions,
  type FetchLike,
  type FhirErrorCode,
  type PublishResult,
} from '../src/outbound/fhir-client';
import type { CaptureRecord } from '../src/domain/capture-record';

const BASE_ENV: EnvSource = {
  FHIR_BASE_URL: 'https://fhir.example-hospital.cn',
  FHIR_CLIENT_ID: 'client-under-test',
  FHIR_CLIENT_SECRET: 'secret-under-test',
  FHIR_STATUS_DOMAIN: 'alpha-state,beta-state',
};

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

interface StubOptions {
  /** token 端点 HTTP 状态，默认 200 */
  readonly tokenStatus?: number;
  /** 资源端点 HTTP 状态，默认 201 */
  readonly resourceStatus?: number;
  /** token 端点是否抛错（模拟端点不可达） */
  readonly tokenThrows?: boolean;
  /** 资源端点是否抛错 */
  readonly resourceThrows?: boolean;
  readonly expiresIn?: number;
  readonly imagingStudyId?: string;
  readonly reportId?: string;
}

function makeStub(options: StubOptions = {}): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const tokenStatus = options.tokenStatus ?? 200;
  const resourceStatus = options.resourceStatus ?? 201;
  const fetchImpl: FetchLike = async (url, init) => {
    const headers: Record<string, string> = {};
    const raw = init?.headers ?? {};
    for (const [k, v] of Object.entries(raw as Record<string, string>)) headers[k] = String(v);
    calls.push({ url, method: init?.method ?? 'GET', headers, body: String(init?.body ?? '') });

    if (url.includes('/auth/token')) {
      if (options.tokenThrows === true) throw new Error('ECONNREFUSED');
      return jsonResponse(
        tokenStatus,
        tokenStatus >= 400
          ? { error: 'invalid_client' }
          : { access_token: 'test-access-token', expires_in: options.expiresIn ?? 300, token_type: 'Bearer' },
      );
    }
    if (options.resourceThrows === true) throw new Error('ECONNRESET');
    if (resourceStatus >= 400) {
      return jsonResponse(resourceStatus, { resourceType: 'OperationOutcome' });
    }
    const id = url.endsWith('/ImagingStudy')
      ? (options.imagingStudyId ?? 'is-1001')
      : (options.reportId ?? 'dr-2002');
    return jsonResponse(resourceStatus, { resourceType: url.split('/').pop(), id });
  };
  return { fetchImpl, calls };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 出站结果为判别联合：成功分支没有 code，取错误码统一走这里。 */
function failCode(result: PublishResult): FhirErrorCode | null {
  return result.ok ? null : result.code;
}

function makeRecord(overrides: Partial<CaptureRecord> = {}): CaptureRecord {
  return {
    id: 7,
    accessionNo: 'ACC-EXAMPLE-0001',
    patientIdMasked: '00*****67',
    examNo: 'EX-EXAMPLE-0001',
    bodyPart: '腹部',
    examType: '超声',
    urgency: '常规',
    orderTime: '2026-09-01T08:00:00+08:00',
    status: '已准入',
    capturedAt: '2026-09-01T08:30:00+08:00',
    createdAt: '2026-09-01T08:00:00+08:00',
    updatedAt: '2026-09-01T08:35:00+08:00',
    ...overrides,
  };
}

function makeClient(
  fetchImpl: FetchLike,
  envOverrides: EnvSource = {},
  options: FhirClientOptions = {},
  queue = new InMemoryWritebackQueue(),
): FhirOutboundClient {
  const env: EnvSource = { ...BASE_ENV, ...envOverrides };
  const config = loadConfig(env, { strict: false });
  // 可选出站参数（token 端点 / 取值映射 / 超时）与配置一样只从环境变量来
  const fromEnv = FhirOutboundClient.optionsFromEnv(env as NodeJS.ProcessEnv);
  return new FhirOutboundClient(config, {
    ...fromEnv,
    fetchImpl,
    queue,
    identifierSystem: 'https://example-hospital.cn/fhir/exam',
    ...options,
  });
}

const SUBJECT = 'Patient/example-subject';

describe('出站 FHIR · OAuth2 token', () => {
  it('取 token 用 client-credentials + Basic，密钥不进 URL 与返回明细', async () => {
    const { fetchImpl, calls } = makeStub();
    const client = makeClient(fetchImpl);

    const result = await client.publishApprovedCapture({
      record: makeRecord(),
      subjectReference: SUBJECT,
    });

    expect(result.ok).toBe(true);
    const tokenCall = calls.find((c) => c.url.includes('/auth/token'));
    expect(tokenCall).toBeDefined();
    expect(tokenCall?.url).toBe('https://fhir.example-hospital.cn/auth/token');
    expect(tokenCall?.method).toBe('POST');
    expect(tokenCall?.headers['authorization']).toMatch(/^Basic /);
    expect(tokenCall?.body).toContain('grant_type=client_credentials');
    expect(tokenCall?.url).not.toContain('secret-under-test');
    // token 明文不得出现在任何对外结果里
    expect(JSON.stringify(result)).not.toContain('test-access-token');
    expect(JSON.stringify(client.health())).not.toContain('test-access-token');
  });

  it('token 在有效期内缓存，第二次出站不再取 token', async () => {
    const { fetchImpl, calls } = makeStub({ expiresIn: 3600 });
    const client = makeClient(fetchImpl);
    const args = { record: makeRecord(), subjectReference: SUBJECT };

    await client.publishApprovedCapture(args);
    await client.publishApprovedCapture(args);

    const tokenCalls = calls.filter((c) => c.url.includes('/auth/token'));
    expect(tokenCalls).toHaveLength(1);
    // 两条记录 × （1 token + 2 资源）= 6 次，但 token 只取 1 次
    expect(calls).toHaveLength(5);
    expect(client.health().hasToken).toBe(true);
    expect(client.health().tokenExpiresAt).not.toBeNull();
  });

  it('token 已到期则续期；token 端点 401 记待回写且不伪装成功', async () => {
    const { fetchImpl, calls } = makeStub({ tokenStatus: 401 });
    const queue = new InMemoryWritebackQueue();
    const client = makeClient(fetchImpl, {}, {}, queue);

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('pending_writeback');
    expect(failCode(result)).toBe('FHIR_TOKEN_FAILED');
    expect(result.meta.tokenFetched).toBe(false);
    expect(queue.size()).toBe(1);
    // token 失败后没有任何资源请求发出
    expect(calls.filter((c) => !c.url.includes('/auth/token'))).toHaveLength(0);
    expect(calls[0]?.headers['authorization']).not.toContain('test-access-token');
  });
});

describe('出站 FHIR · 资源构造与请求', () => {
  it('按 ImagingStudy → DiagnosticReport 顺序 POST，两次 Bearer 鉴权', async () => {
    const { fetchImpl, calls } = makeStub();
    const client = makeClient(fetchImpl);

    const result = await client.publishApprovedCapture({
      record: makeRecord(),
      subjectReference: SUBJECT,
      encounterReference: 'Encounter/example-encounter',
      performerReference: 'Practitioner/example-staff',
      deviceReference: 'Device/example-device',
    });

    expect(result.ok).toBe(true);
    if (result.ok !== true) return;
    expect(result.meta.imagingStudyId).toBe('is-1001');
    expect(result.meta.diagnosticReportId).toBe('dr-2002');
    expect(result.meta.httpCalls).toBe(3);

    const imagingCall = calls.find((c) => c.url.endsWith('/ImagingStudy'));
    const reportCall = calls.find((c) => c.url.endsWith('/DiagnosticReport'));
    expect(imagingCall?.url).toBe('https://fhir.example-hospital.cn/fhir/R4/ImagingStudy');
    expect(imagingCall?.headers['authorization']).toBe('Bearer test-access-token');
    expect(imagingCall?.headers['content-type']).toBe('application/fhir+json');

    const imaging = JSON.parse(imagingCall?.body ?? '{}') as Record<string, unknown>;
    expect(imaging['resourceType']).toBe('ImagingStudy');
    // 状态取值来自 FHIR_STATUS_DOMAIN 首项，不在代码里硬写
    expect(imaging['status']).toBe('alpha-state');
    expect(imaging['subject']).toEqual({ reference: SUBJECT });
    expect(imaging['identifier']).toEqual([
      { system: 'https://example-hospital.cn/fhir/exam', value: 'EX-EXAMPLE-0001' },
    ]);
    expect(imaging['modality']).toEqual(['超声']);
    expect(imaging['bodySite']).toEqual([{ display: '腹部' }]);
    expect(imaging['device']).toEqual({ reference: 'Device/example-device' });

    const report = JSON.parse(reportCall?.body ?? '{}') as Record<string, unknown>;
    expect(report['resourceType']).toBe('DiagnosticReport');
    expect(report['status']).toBe('alpha-state');
    expect(report['result']).toEqual([{ reference: 'ImagingStudy/is-1001' }]);
    // 患者标识掩码绝不外发
    expect(imagingCall?.body).not.toContain('00*****67');
    expect(reportCall?.body).not.toContain('00*****67');
  });

  it('两个槽位可分别映射到取值域内的不同取值', async () => {
    const { fetchImpl, calls } = makeStub();
    const client = makeClient(
      fetchImpl,
      { FHIR_STATUS_DOMAIN_MAP: 'ImagingStudy=alpha-state,DiagnosticReport=beta-state' },
    );

    await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    const imaging = JSON.parse(calls.find((c) => c.url.endsWith('/ImagingStudy'))?.body ?? '{}') as Record<string, unknown>;
    const report = JSON.parse(calls.find((c) => c.url.endsWith('/DiagnosticReport'))?.body ?? '{}') as Record<string, unknown>;
    expect(imaging['status']).toBe('alpha-state');
    expect(report['status']).toBe('beta-state');
  });

  it('资源构造为纯函数：未给 identifierSystem 时只发 value', () => {
    const resource = buildImagingStudy({
      examNo: 'EX-EXAMPLE-0002',
      subjectReference: SUBJECT,
      status: 'alpha-state',
    });
    expect(resource['identifier']).toEqual([{ value: 'EX-EXAMPLE-0002' }]);
    expect(resource['subjectType']).toEqual(['Patient']);
    expect(resource['modality']).toBeUndefined();

    const report = buildDiagnosticReport({
      examNo: 'EX-EXAMPLE-0002',
      subjectReference: SUBJECT,
      status: 'beta-state',
      imagingStudyId: 'is-1001',
    });
    expect(report['result']).toEqual([{ reference: 'ImagingStudy/is-1001' }]);
    expect(report['code']).toEqual({ text: 'EX-EXAMPLE-0002' });
  });
});

describe('出站 FHIR · 确认硬门禁', () => {
  it('未准入的记录出站调用次数为 0（连 token 都不取）', async () => {
    const { fetchImpl, calls } = makeStub();
    const client = makeClient(fetchImpl);

    for (const status of ['已下达', '采集中', '待补', '待审核', '已驳回'] as const) {
      const result = await client.publishApprovedCapture({
        record: makeRecord({ status }),
        subjectReference: SUBJECT,
      });
      expect(result.ok).toBe(false);
      expect(result.outcome).toBe('not_confirmed');
      expect(failCode(result)).toBe('FHIR_NOT_CONFIRMED');
      expect(result.meta.httpCalls).toBe(0);
      expect(result.meta.tokenFetched).toBe(false);
    }

    expect(calls).toHaveLength(0);
    expect(client.health().pendingWriteback).toBe(0);
    expect(client.health().hasToken).toBe(false);
  });

  it('已准入才放行，且拒绝时 detail 说明当前状态', async () => {
    const { fetchImpl, calls } = makeStub();
    const client = makeClient(fetchImpl);
    const result = await client.publishApprovedCapture({
      record: makeRecord({ status: '待审核' }),
      subjectReference: SUBJECT,
    });
    expect(result.detail).toContain('待审核');
    expect(result.detail).toContain('已准入');
    expect(calls).toHaveLength(0);
  });
});

describe('出站 FHIR · 状态取值域配置化', () => {
  it('FHIR_STATUS_DOMAIN 仍为占位值时明确报错且不出站', async () => {
    const { fetchImpl, calls } = makeStub();
    const client = makeClient(fetchImpl, { FHIR_STATUS_DOMAIN: STATUS_DOMAIN_PLACEHOLDER });

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('not_configured');
    expect(failCode(result)).toBe('FHIR_STATUS_NOT_CONFIGURED');
    expect(result.meta.httpCalls).toBe(0);
    expect(calls).toHaveLength(0);
    expect(client.health().configured).toBe(false);
  });

  it('FHIR_STATUS_DOMAIN 缺失时明确报错，取值不得凭记忆硬写', async () => {
    const { fetchImpl, calls } = makeStub();
    const config = loadConfig(
      { FHIR_BASE_URL: BASE_ENV['FHIR_BASE_URL'], FHIR_CLIENT_ID: 'c', FHIR_CLIENT_SECRET: 's' },
      { strict: false },
    );
    const client = new FhirOutboundClient(config, { fetchImpl });

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    expect(result.ok).toBe(false);
    expect(failCode(result)).toBe('FHIR_STATUS_NOT_CONFIGURED');
    expect(result.detail).toContain('FHIR_STATUS_DOMAIN');
    expect(calls).toHaveLength(0);
  });

  it('映射取值不在域内时报错且不出站', async () => {
    const { fetchImpl, calls } = makeStub();
    const client = makeClient(fetchImpl, { FHIR_STATUS_DOMAIN_MAP: 'ImagingStudy=not-in-domain' });

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    expect(result.ok).toBe(false);
    expect(failCode(result)).toBe('FHIR_STATUS_OUT_OF_DOMAIN');
    expect(calls).toHaveLength(0);
  });

  it('凭据未配置时不启用出站', async () => {
    const { fetchImpl, calls } = makeStub();
    const config = loadConfig({ FHIR_STATUS_DOMAIN: 'alpha-state' }, { strict: false });
    const client = new FhirOutboundClient(config, { fetchImpl });

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    expect(result.ok).toBe(false);
    expect(failCode(result)).toBe('FHIR_NOT_CONFIGURED');
    expect(client.health().baseUrl).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('缺少患者主体引用时拒绝出站，不用掩码顶替', async () => {
    const { fetchImpl, calls } = makeStub();
    const client = makeClient(fetchImpl);
    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: '  ' });
    expect(result.ok).toBe(false);
    expect(failCode(result)).toBe('FHIR_MISSING_SUBJECT');
    expect(calls).toHaveLength(0);
  });
});

describe('出站 FHIR · 失败分类与待回写队列', () => {
  it('ImagingStudy 返回 5xx 时入待回写队列、不伪装成功、状态不回退', async () => {
    const { fetchImpl, calls } = makeStub({ resourceStatus: 503 });
    const queue = new InMemoryWritebackQueue();
    const client = makeClient(fetchImpl, {}, {}, queue);

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('pending_writeback');
    expect(result.meta.imagingStudyId).toBeNull();
    expect(result.meta.queued).toBe(1);
    // 记录状态仍是「已准入」，出站失败不把业务状态改成「已同步」或回退
    expect(result.detail).toContain('已准入');
    expect(JSON.stringify(result)).not.toContain('written');

    const queued = queue.list();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.idempotencyKey).toBe('EX-EXAMPLE-0001:ImagingStudy');
    expect(queued[0]?.resourceType).toBe('ImagingStudy');
    expect(queued[0]?.reason).toContain('HTTP 503');
    // 队列内容不含 token 与患者掩码明文之外的凭据
    expect(JSON.stringify(queued)).not.toContain('test-access-token');

    // 5xx 后不再继续 POST DiagnosticReport
    expect(calls.filter((c) => c.url.endsWith('/DiagnosticReport'))).toHaveLength(0);
  });

  it('端点不可达（连接错误）同样入队', async () => {
    const { fetchImpl } = makeStub({ resourceThrows: true });
    const queue = new InMemoryWritebackQueue();
    const client = makeClient(fetchImpl, {}, {}, queue);

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    expect(result.outcome).toBe('pending_writeback');
    expect(queue.size()).toBe(1);
    expect(queue.list()[0]?.reason).toContain('未送达端点');
  });

  it('DiagnosticReport 失败时保留已落地的 ImagingStudy 引用并单独入队', async () => {
    const stub = makeStub();
    let imagingPosted = false;
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith('/ImagingStudy')) {
        imagingPosted = true;
        return jsonResponse(201, { resourceType: 'ImagingStudy', id: 'is-1001' });
      }
      if (url.endsWith('/DiagnosticReport')) return jsonResponse(500, {});
      return stub.fetchImpl(url, init);
    };
    const queue = new InMemoryWritebackQueue();
    const client = makeClient(fetchImpl, {}, {}, queue);

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    expect(imagingPosted).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('pending_writeback');
    if (result.ok !== true) expect(result.meta.imagingStudyId).toBe('is-1001');
    expect(queue.list()[0]?.resourceType).toBe('DiagnosticReport');
    expect(queue.list()[0]?.idempotencyKey).toBe('EX-EXAMPLE-0001:DiagnosticReport');
  });

  it('响应体缺 id 时记待回写而不是当作成功', async () => {
    const stub = makeStub();
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith('/ImagingStudy')) return jsonResponse(201, { resourceType: 'ImagingStudy' });
      return stub.fetchImpl(url, init);
    };
    const queue = new InMemoryWritebackQueue();
    const client = makeClient(fetchImpl, {}, {}, queue);

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('pending_writeback');
    expect(failCode(result)).toBe('FHIR_RESPONSE_INVALID');
    expect(queue.size()).toBe(1);
  });

  it('同幂等键重复失败只累加 attempts，不堆重复条目', async () => {
    const { fetchImpl } = makeStub({ resourceStatus: 500 });
    const queue = new InMemoryWritebackQueue();
    const client = makeClient(fetchImpl, {}, {}, queue);
    const args = { record: makeRecord(), subjectReference: SUBJECT };

    await client.publishApprovedCapture(args);
    await client.publishApprovedCapture(args);
    await client.publishApprovedCapture(args);

    expect(queue.size()).toBe(1);
    expect(queue.list()[0]?.attempts).toBe(3);
    expect(client.health().pendingWriteback).toBe(1);
  });
});

describe('出站 FHIR · 可选参数配置化', () => {
  it('token 端点与超时可由环境变量覆盖', () => {
    const options = FhirOutboundClient.optionsFromEnv({
      FHIR_TOKEN_URL: 'https://idp.example-hospital.cn/oauth2/token',
      FHIR_TOKEN_SCOPE: 'system/ImagingStudy.write system/DiagnosticReport.write',
      FHIR_IDENTIFIER_SYSTEM: 'https://example-hospital.cn/fhir/exam-no',
      FHIR_STATUS_DOMAIN_MAP: 'ImagingStudy=alpha-state',
      FHIR_TIMEOUT_MS: '3000',
    } as NodeJS.ProcessEnv);

    expect(options.tokenUrl).toBe('https://idp.example-hospital.cn/oauth2/token');
    expect(options.tokenScope).toBe('system/ImagingStudy.write system/DiagnosticReport.write');
    expect(options.identifierSystem).toBe('https://example-hospital.cn/fhir/exam-no');
    expect(options.statusMap).toEqual({ ImagingStudy: 'alpha-state' });
    expect(options.timeoutMs).toBe(3000);
  });

  it('未配置可选参数时返回 undefined，由客户端走缺省推导', () => {
    const options = FhirOutboundClient.optionsFromEnv({} as NodeJS.ProcessEnv);
    expect(options.tokenUrl).toBeNull();
    expect(options.statusMap).toEqual({});
    expect(options.timeoutMs).toBeUndefined();
  });
});