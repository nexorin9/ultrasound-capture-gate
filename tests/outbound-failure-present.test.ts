/**
 * 出站失败分类与看板回写卡：**六类失败各一用例**。
 *
 * 每个用例同时钉三件事：
 * 1. 分类正确（错误码 / HTTP 状态 → 类别）；
 * 2. 中文处理指引文案正确且**可执行**（含责任方与非空指引行）；
 * 3. 卡片**不把失败说成成功**、也**不回退业务状态**——这是出站失败最容易被前端糊弄过去的地方。
 */

import { describe, expect, it } from 'vitest';

import {
  FAILURE_CATEGORIES,
  classifyOutboundFailure,
  httpStatusFromReason,
  type FailureCategory,
} from '../src/outbound/failure-catalog.js';
import type { WritebackQueueEntry } from '../src/outbound/writeback-queue.js';
import {
  WRITEBACK_STATE_NOTE,
  presentWritebackFailure,
  presentWritebackFailures,
  summarizeWritebackFailure,
} from '../src/view/writeback-failure-present.js';

function entry(overrides: Partial<WritebackQueueEntry> = {}): WritebackQueueEntry {
  return {
    idempotencyKey: 'EVT-1:ImagingStudy',
    approvalEventId: 'EVT-1',
    recordId: 42,
    examNo: 'EX-SAMPLE-001',
    resourceType: 'ImagingStudy',
    body: { resourceType: 'ImagingStudy', subject: { reference: 'Patient/RIS-REF-1' } },
    reason: 'ImagingStudy 回写失败：出站 FHIR 未配置',
    attempts: 1,
    maxAttempts: 5,
    state: 'pending',
    nextAttemptAt: '2026-10-12T02:00:00.000Z',
    lastErrorCode: 'FHIR_NOT_CONFIGURED',
    manualReason: null,
    enqueuedAt: '2026-10-12T01:00:00.000Z',
    ...overrides,
  };
}

/** 卡片全文：把标题、结论、指引、状态说明拼起来，供「不许说成功」的断言使用。 */
function cardText(card: ReturnType<typeof presentWritebackFailure>): string {
  return [
    card.title,
    card.summary,
    card.stateNote,
    card.retryAdvice ?? '',
    ...card.guidance,
  ].join('\n');
}

/** 六类失败：一例一类别，参数即真实出站路径上会出现的错误码与 HTTP 状态。 */
const SIX_CASES: ReadonlyArray<{
  readonly category: FailureCategory;
  readonly what: string;
  readonly code: string | null;
  readonly reason: string;
  readonly expectInGuidance: RegExp;
  readonly expectOwner: RegExp;
  readonly retriable: boolean;
}> = [
  {
    category: 'credential_invalid',
    what: '凭据无效（401/403）',
    code: 'FHIR_REQUEST_FAILED',
    reason: 'ImagingStudy 回写返回 HTTP 401（5xx 与网络不可达记待回写）',
    expectInGuidance: /凭据/,
    expectOwner: /信息科/,
    retriable: false,
  },
  {
    category: 'resource_not_found',
    what: '资源不存在（404）',
    code: 'FHIR_REQUEST_FAILED',
    reason: 'DiagnosticReport 回写返回 HTTP 404（5xx 与网络不可达记待回写）',
    expectInGuidance: /引用/,
    expectOwner: /信息科/,
    retriable: false,
  },
  {
    category: 'conflict',
    what: '资源冲突（409）',
    code: 'FHIR_REQUEST_FAILED',
    reason: 'ImagingStudy 回写返回 HTTP 409（5xx 与网络不可达记待回写）',
    expectInGuidance: /幂等键/,
    expectOwner: /信息科/,
    retriable: false,
  },
  {
    category: 'server_error',
    what: '服务端错误（5xx）',
    code: 'FHIR_REQUEST_FAILED',
    reason: 'ImagingStudy 回写返回 HTTP 503（5xx 与网络不可达记待回写）',
    expectInGuidance: /重试|接口厂商/,
    expectOwner: /信息科/,
    retriable: true,
  },
  {
    category: 'network_unreachable',
    what: '网络不可达 / 超时',
    code: 'FHIR_REQUEST_FAILED',
    reason: 'ImagingStudy 回写失败：请求未送达端点（ECONNREFUSED）',
    expectInGuidance: /超时|防火墙/,
    expectOwner: /信息科/,
    retriable: true,
  },
  {
    category: 'local_validation',
    what: '本地资源校验不通过（状态取值域未配置）',
    code: 'FHIR_STATUS_NOT_CONFIGURED',
    reason: 'ImagingStudy 回写失败：状态取值域未由环境变量注入',
    expectInGuidance: /FHIR_STATUS_DOMAIN/,
    expectOwner: /信息科/,
    retriable: false,
  },
];

describe('出站失败分类与看板回写卡', () => {
  it('六类失败各一用例：分类、指引文案、且不伪造成功', () => {
    expect(SIX_CASES.map((c) => c.category).sort()).toEqual([...FAILURE_CATEGORIES].sort());

    for (const c of SIX_CASES) {
      const card = presentWritebackFailure(
        entry({ reason: c.reason, lastErrorCode: c.code, resourceType: c.reason.includes('DiagnosticReport') ? 'DiagnosticReport' : 'ImagingStudy' }),
      );
      const where = `${c.what}（${c.reason}）`;

      // 1) 分类正确
      expect(card.category, where).toBe(c.category);
      expect(card.categoryLabel.length, where).toBeGreaterThan(0);

      // 2) 指引可执行：非空、逐条成句、点名责任方
      expect(card.guidance.length, where).toBeGreaterThanOrEqual(3);
      for (const line of card.guidance) {
        expect(line.length, where).toBeGreaterThan(10);
      }
      expect(
        card.guidance.some((line) => c.expectInGuidance.test(line)),
        `${where} 的指引应包含 ${c.expectInGuidance}`,
      ).toBe(true);
      expect(card.owner, where).toMatch(c.expectOwner);

      // 3) 状态不回退、不伪造已回写
      expect(card.summary, where).toContain('回写未成功');
      expect(card.summary, where).not.toContain('已回写');
      expect(card.title, where).not.toContain('已回写');
      expect(card.stateNote, where).toBe(WRITEBACK_STATE_NOTE);
      expect(card.stateNote, where).toContain('已准入');
      expect(card.retriable, where).toBe(c.retriable);
      if (c.retriable) expect(card.retryAdvice, where).not.toBeNull();
      else expect(card.retryAdvice, where).toBeNull();
    }
  });

  it('六类失败的卡片全文都不出现「已回写」成功字样，也不出现患者标识', () => {
    for (const c of SIX_CASES) {
      const text = cardText(presentWritebackFailure(entry({ reason: c.reason, lastErrorCode: c.code })));
      expect(text, c.what).not.toMatch(/已回写成功|回写成功|同步成功/);
      expect(text, c.what).not.toMatch(/患者姓名|身份证/);
    }
  });

  it('本地校验类明确点名环境变量，重试无意义', () => {
    const cls = classifyOutboundFailure({ code: 'FHIR_STATUS_OUT_OF_DOMAIN' });
    expect(cls.category).toBe('local_validation');
    expect(cls.retriable).toBe(false);
    expect(cls.guidance.join('\n')).toContain('FHIR_STATUS_DOMAIN');
  });

  it('取 token 失败归凭据类；响应体不合法归服务端类', () => {
    expect(classifyOutboundFailure({ code: 'FHIR_TOKEN_FAILED' }).category).toBe('credential_invalid');
    expect(classifyOutboundFailure({ code: 'FHIR_RESPONSE_INVALID' }).category).toBe('server_error');
  });

  it('传输形态：超时与不可达分开，归类不靠猜', () => {
    expect(classifyOutboundFailure({ code: 'FHIR_REQUEST_FAILED', transport: 'timeout' }).basis).toContain('超时');
    expect(classifyOutboundFailure({ code: 'FHIR_REQUEST_FAILED', transport: 'unreachable' }).basis).toContain('未送达');
    // 两种都归网络类
    expect(classifyOutboundFailure({ code: 'FHIR_REQUEST_FAILED', transport: 'timeout' }).category).toBe('network_unreachable');
    expect(classifyOutboundFailure({ code: 'FHIR_REQUEST_FAILED', transport: 'unreachable' }).category).toBe('network_unreachable');
  });

  it('HTTP 状态从 reason 里取，取不到就退回按错误码判定而不是乱猜', () => {
    expect(httpStatusFromReason('ImagingStudy 回写返回 HTTP 401（…）')).toBe(401);
    expect(httpStatusFromReason('请求未送达端点（ECONNREFUSED）')).toBeNull();
    expect(httpStatusFromReason(null)).toBeNull();
    // 无状态码但错误码是本端校验 → 仍落到本地校验
    expect(classifyOutboundFailure({ code: 'FHIR_MISSING_SUBJECT', detail: 'x' }).category).toBe('local_validation');
  });

  it('批量渲染：需人工处理的排在可重试的前面', () => {
    const cards = presentWritebackFailures([
      entry({ idempotencyKey: 'A', reason: 'ImagingStudy 回写返回 HTTP 503', lastErrorCode: 'FHIR_REQUEST_FAILED' }),
      entry({ idempotencyKey: 'B', reason: 'ImagingStudy 回写返回 HTTP 401', lastErrorCode: 'FHIR_REQUEST_FAILED' }),
    ]);
    expect(cards.map((c) => c.retriable)).toEqual([false, true]);
    expect(cards[0]?.category).toBe('credential_invalid');
  });

  it('单行摘要同时给出队列状态、类别、责任方与状态不变说明', () => {
    const line = summarizeWritebackFailure(
      entry({ state: 'manual_required', reason: 'ImagingStudy 回写返回 HTTP 401', lastErrorCode: 'FHIR_REQUEST_FAILED' }),
    );
    expect(line).toContain('需人工处理');
    expect(line).toContain('凭据无效或权限不足');
    expect(line).toContain('信息科');
    expect(line).toContain('已准入');
    expect(line).not.toMatch(/回写成功|已回写成功/);
  });
});
