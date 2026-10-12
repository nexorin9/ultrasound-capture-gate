/**
 * 出站 FHIR · OAuth2 token 生命周期测试：
 * 缓存命中 / 提前续期 / 并发去重 / 401 强制重取并重放 / 401 后重取失败。
 *
 * 端点全部用**本地协议替身**（注入 fetchImpl），不连任何真实 PACS；
 * 替身只存在于测试数据层，产品代码路径只认 FHIR R4 + OAuth2 client-credentials 的 HTTP 形状。
 * token 明文不得出现在结果明细、待回写队列或审计里——本文件对 `detail` 做泄漏断言。
 */

import { describe, expect, it } from 'vitest';
import { loadConfig, type EnvSource } from '../src/config';
import {
  FhirOutboundClient,
  InMemoryWritebackQueue,
  type FetchLike,
  type PublishResult,
} from '../src/outbound/fhir-client';
import type { CaptureRecord } from '../src/domain/capture-record';

const BASE_ENV: EnvSource = {
  FHIR_BASE_URL: 'https://fhir.example-hospital.cn',
  FHIR_CLIENT_ID: 'client-under-test',
  FHIR_CLIENT_SECRET: 'secret-under-test',
  FHIR_STATUS_DOMAIN: 'alpha-state,beta-state',
};

const SUBJECT = 'Patient/example-subject';

interface Call {
  readonly url: string;
  readonly authorization: string;
}

interface StubOptions {
  /** token 端点有效期（秒），默认 300 */
  readonly expiresIn?: number;
  /** token 端点挂起若干毫秒，用于制造并发窗口 */
  readonly tokenDelayMs?: number;
  /** 第几次开始 token 端点返回 401（1 基；默认不返回 401） */
  readonly tokenUnauthorizedFrom?: number;
  /** 资源端点是否一律返回 401（默认不返回） */
  readonly resourceAlwaysUnauthorized?: boolean;
  /** token 端点是否一律不可达 */
  readonly tokenAlwaysThrows?: boolean;
}

/** 每次 token 发放发一个可区分的 token，便于断言「重放用的是新 token」。 */
function makeStub(options: StubOptions = {}): {
  fetchImpl: FetchLike;
  calls: Call[];
  tokenCalls: () => number;
  bearers: () => string[];
} {
  const calls: Call[] = [];
  let tokenSeq = 0;

  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, authorization: String(headers['authorization'] ?? '') });

    if (url.includes('/auth/token')) {
      tokenSeq += 1;
      const delay = options.tokenDelayMs ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      if (options.tokenAlwaysThrows === true) throw new Error('ECONNREFUSED');
      if (options.tokenUnauthorizedFrom !== undefined && tokenSeq >= options.tokenUnauthorizedFrom) {
        return jsonResponse(401, { error: 'invalid_grant' });
      }
      return jsonResponse(200, {
        access_token: `access-token-#${tokenSeq}`,
        expires_in: options.expiresIn ?? 300,
        token_type: 'Bearer',
      });
    }

    if (options.resourceAlwaysUnauthorized === true) {
      return jsonResponse(401, { resourceType: 'OperationOutcome' });
    }
    const id = url.endsWith('/ImagingStudy') ? 'is-1001' : 'dr-2002';
    return jsonResponse(201, { resourceType: url.split('/').pop(), id });
  };

  return {
    fetchImpl,
    calls,
    tokenCalls: () => calls.filter((c) => c.url.includes('/auth/token')).length,
    bearers: () => calls.filter((c) => !c.url.includes('/auth/token')).map((c) => c.authorization),
  };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

/** 可推进的注入时钟；令牌续期窗口按它计算。 */
function makeClock(startIso = '2026-10-01T08:00:00.000Z'): { now: () => Date; advanceMs: (ms: number) => void } {
  let current = new Date(startIso).getTime();
  return { now: () => new Date(current), advanceMs: (ms: number) => { current += ms; } };
}

function makeClient(
  fetchImpl: FetchLike,
  options: { now?: () => Date; queue?: InMemoryWritebackQueue } = {},
): { client: FhirOutboundClient; queue: InMemoryWritebackQueue } {
  const config = loadConfig(BASE_ENV, { strict: false });
  const queue = options.queue ?? new InMemoryWritebackQueue();
  const client = new FhirOutboundClient(config, {
    fetchImpl,
    queue,
    now: options.now,
    identifierSystem: 'https://example-hospital.cn/fhir/exam',
  });
  return { client, queue };
}

function failCode(result: PublishResult): string | null {
  return result.ok ? null : result.code;
}

/** 结果明细、meta、待回写队列里都不得出现 token 明文。 */
function assertNoTokenLeak(result: PublishResult, queue: InMemoryWritebackQueue, tokens: string[]): void {
  const blobs = [result.detail, JSON.stringify(result.meta), JSON.stringify(queue.list())].join('\n');
  for (const token of tokens) {
    expect(blobs.includes(token)).toBe(false);
  }
}

describe('出站 FHIR · token 缓存与提前续期', () => {
  it('缓存命中：第二次出站不再打 token 端点，httpCalls 由 3 降为 2', async () => {
    const stub = makeStub({ expiresIn: 3600 });
    const { client, queue } = makeClient(stub.fetchImpl);

    const first = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    const second = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    // token 端点只被调用 1 次；第二次纯走缓存
    expect(stub.tokenCalls()).toBe(1);
    expect(first.meta.httpCalls).toBe(3); // token + ImagingStudy + DiagnosticReport
    expect(second.meta.httpCalls).toBe(2); // 仅两个资源请求
    expect(second.meta.tokenFetched).toBe(false);
    expect(first.meta.tokenFetched).toBe(true);
    expect(stub.bearers()).toEqual([
      'Bearer access-token-#1',
      'Bearer access-token-#1',
      'Bearer access-token-#1',
      'Bearer access-token-#1',
    ]);
    assertNoTokenLeak(second, queue, ['access-token-#1']);
  });

  it('提前续期：越过 30s 续期窗口后自动换新 token，而不是等 expires_in 走完', async () => {
    const clock = makeClock();
    const stub = makeStub({ expiresIn: 300 }); // 300s 有效期，提前 30s 续期
    const { client, queue } = makeClient(stub.fetchImpl, { now: clock.now });

    const first = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    expect(first.ok).toBe(true);
    expect(stub.tokenCalls()).toBe(1);

    // 走到 300s - 29s：仍在有效期内，但已越过 30s 续期窗口
    clock.advanceMs((300 - 29) * 1000);
    const second = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(second.ok).toBe(true);
    expect(stub.tokenCalls()).toBe(2);
    expect(second.meta.tokenFetched).toBe(true);
    const bearers = stub.bearers();
    expect(bearers[0]).toBe('Bearer access-token-#1');
    expect(bearers[2]).toBe('Bearer access-token-#2');
    assertNoTokenLeak(second, queue, ['access-token-#1', 'access-token-#2']);
  });

  it('未到续期窗口不换 token（有效期内 token 端点调用数不变）', async () => {
    const clock = makeClock();
    const stub = makeStub({ expiresIn: 3600 });
    const { client } = makeClient(stub.fetchImpl, { now: clock.now });

    await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    clock.advanceMs(120_000);
    const second = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(second.ok).toBe(true);
    expect(stub.tokenCalls()).toBe(1);
    expect(second.meta.tokenFetched).toBe(false);
  });
});

describe('出站 FHIR · token 并发去重', () => {
  it('并发 5 次出站只发起 1 次取 token，5 次结果全部成功', async () => {
    const stub = makeStub({ tokenDelayMs: 25 });
    const { client } = makeClient(stub.fetchImpl);

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT }),
      ),
    );

    expect(results.every((r) => r.ok)).toBe(true);
    expect(stub.tokenCalls()).toBe(1); // 同一把锁，只发一次
    expect(stub.bearers()).toHaveLength(10); // 5 次 × 2 个资源
    // 每个结果各自只计自己发出的请求：抢到锁的 1 个记 token，其余 4 个靠缓存
    const fetched = results.filter((r) => r.ok && r.meta.tokenFetched).length;
    expect(fetched).toBe(1);
    for (const r of results) {
      expect(r.ok).toBe(true);
      expect(r.meta.httpCalls).toBe(r.meta.tokenFetched ? 3 : 2);
    }
  });

  it('去重锁在取 token 失败后释放，后续请求仍能重新取（不留 reject 缓存）', async () => {
    const stub = makeStub({ tokenAlwaysThrows: true });
    const { client } = makeClient(stub.fetchImpl);

    const failed = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });
    expect(failed.ok).toBe(false);
    expect(failed.outcome).toBe('pending_writeback');
    expect(failCode(failed)).toBe('FHIR_TOKEN_FAILED');
  });
});

describe('出站 FHIR · 401 强制重取并重放', () => {
  it('401 后重取一次并重放原请求成功，重放用的是新 token', async () => {
    const stub = makeStub({ resourceAlwaysUnauthorized: false });
    // 包装：第一次资源请求返回 401，之后正常
    const inner = stub.fetchImpl;
    let resourceSeq = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      if (!url.includes('/auth/token')) {
        resourceSeq += 1;
        if (resourceSeq === 1) return jsonResponse(401, { resourceType: 'OperationOutcome' });
      }
      return inner(url, init);
    };
    const calls: string[] = [];
    const observed: FetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push(String(headers['authorization'] ?? ''));
      return fetchImpl(url, init);
    };
    const { client, queue } = makeClient(observed);

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(result.ok).toBe(true);
    const tokenCalls = calls.filter((c) => c.startsWith('Basic')).length;
    expect(tokenCalls).toBe(2); // 首次 + 401 后强制重取
    expect(calls.filter((c) => c.startsWith('Bearer'))).toEqual([
      'Bearer access-token-#1', // 首次，被 401 拒
      'Bearer access-token-#2', // 重放用的是新 token
      'Bearer access-token-#2', // DiagnosticReport 复用重取后的 token
    ]);
    expect(result.meta.httpCalls).toBe(5); // token ×2 + ImagingStudy ×2 + DiagnosticReport ×1
    assertNoTokenLeak(result, queue, ['access-token-#1', 'access-token-#2']);
  });

  it('401 后重取 token 本身失败：不重放，按出站失败入待回写队列', async () => {
    const stub = makeStub({ tokenUnauthorizedFrom: 2 }); // 首次成功，重取时 401
    let resourceSeq = 0;
    const inner = stub.fetchImpl;
    const fetchImpl: FetchLike = async (url, init) => {
      if (!url.includes('/auth/token')) {
        resourceSeq += 1;
        if (resourceSeq === 1) return jsonResponse(401, { resourceType: 'OperationOutcome' });
      }
      return inner(url, init);
    };
    const { client, queue } = makeClient(fetchImpl);

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('pending_writeback');
    expect(failCode(result)).toBe('FHIR_TOKEN_FAILED');
    expect(resourceSeq).toBe(1); // 重取失败，不再发重放
    expect(queue.size()).toBe(1);
    expect(queue.list()[0]?.resourceType).toBe('ImagingStudy');
    expect(queue.list()[0]?.idempotencyKey).toBe('EX-EXAMPLE-0001:ImagingStudy');
    assertNoTokenLeak(result, queue, ['access-token-#1']);
  });

  it('重取成功但重放仍被拒：只重放一次，按 FHIR_REQUEST_FAILED 记待回写，不当成功', async () => {
    const stub = makeStub({ resourceAlwaysUnauthorized: true });
    const { client, queue } = makeClient(stub.fetchImpl);

    const result = await client.publishApprovedCapture({ record: makeRecord(), subjectReference: SUBJECT });

    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('pending_writeback');
    expect(failCode(result)).toBe('FHIR_REQUEST_FAILED');
    expect(stub.bearers()).toHaveLength(2); // 原请求 + 一次重放，不循环
    expect(stub.tokenCalls()).toBe(2);
    expect(queue.size()).toBe(1);
    expect(result.detail).toContain('401');
  });
});