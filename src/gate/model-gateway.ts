/**
 * 单一 ModelGateway：只讲一种协议 —— OpenAI 兼容的 `/chat/completions`。
 *
 * 为什么锁一种：院内自建推理服务、云端兼容网关、本地 vLLM / Ollama / one-api 走的都是
 * 这条路，配置面也只有 base_url / api_key / model / timeout 四个。锁一种之后换端点
 * 只改环境变量，业务层一行不动；再引第二种厂商协议，等于把「谁能审我们」的问题
 * 变成代码问题。业务层不 import 任何厂商 SDK（依赖清单里也确实没有）。
 *
 * 三条硬纪律：
 * 1. 凭据只从环境变量进来，**不**进日志、**不**进审计、**不**进异常消息。
 * 2. 审计只记 {request_id, template_id, model, latency_ms, tokens_in/out, outcome,
 *    attempts, prompt_version, schema_version}；患者可识别字段一律不进元数据。
 * 3. 网关**永不推进业务状态**：返回 ok=false 时调用方必须走确定性降级。
 *    模型说 pass 也只是草稿，最终「已准入」只能由组长点确认。
 *
 * 失败一律归到四个可观测 outcome：`not_configured` / `timeout` / `unreachable` /
 * `schema_invalid`，外加 `ok`。调用方不需要区分「超时还是 502」去做业务决策，
 * 但审计里分得清，排障时能看出是网络抖动还是端点返回了垃圾。
 */

import { randomUUID } from 'node:crypto';
import { isModelConfigured, type GateConfig } from '../config';
import { judgeCaptureTemplate, suggestRemediationTemplate, type GatewayTemplate } from './prompts';
import type { RuleGateResult } from './rules';
import {
  formatViolations,
  parseJsonLoose,
  validateJudgeCapture,
  validateSuggestRemediation,
  type JudgeCaptureResult,
  type SuggestRemediationResult,
  type ValidationResult,
} from './schema';

export const MODEL_OUTCOMES = [
  'ok',
  'not_configured',
  'timeout',
  'unreachable',
  'schema_invalid',
] as const;
export type ModelOutcome = (typeof MODEL_OUTCOMES)[number];

export const MODEL_OUTCOME_LABELS: Readonly<Record<ModelOutcome, string>> = {
  ok: '调用成功',
  not_configured: '未配置模型端点',
  timeout: '调用超时',
  unreachable: '端点不可达',
  schema_invalid: '结构化输出不合规',
};

/** 一次模型调用的可审计元数据。字段是封闭的：加字段要过审，不是随手塞。 */
export interface ModelCallMeta {
  requestId: string;
  model: string | null;
  latencyMs: number;
  tokensIn: number;
  tokensOut: number;
  outcome: ModelOutcome;
  /** 实际发出的 HTTP 请求次数（首次 + 重试） */
  attempts: number;
  /** 模板口径：judge_capture / suggest_remediation —— 判读与整改建议不是同一次调用 */
  templateId: string;
  promptVersion: string | null;
  schemaVersion: string | null;
  /** 失败原因摘要，已剔除凭据与患者字段 */
  detail: string | null;
}

/** 元数据落库钩子。判定引擎在 Task 26 会把它与采集记录关联（request_id ↔ 记录）。 */
export type ModelCallSink = (meta: ModelCallMeta) => void;

export type ModelGatewayResult<T> =
  | { ok: true; value: T; meta: ModelCallMeta }
  | { ok: false; outcome: ModelOutcome; detail: string; meta: ModelCallMeta };

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ModelGatewayOptions {
  config: GateConfig;
  /** 注入 fetch，便于测试用本地协议替身；默认取全局 fetch */
  fetchImpl?: FetchLike;
  /** 元数据落审计的钩子；不给则只在内存里返回，不落库 */
  onCall?: ModelCallSink;
  /** 请求体温度；0 = 同一份事实给同一份判读 */
  temperature?: number;
}

interface RawResponse {
  content: string | null;
  tokensIn: number;
  tokensOut: number;
}

const DEFAULT_TEMPERATURE = 0;

export class ModelGateway {
  private readonly config: GateConfig;
  private readonly fetchImpl: FetchLike;
  private readonly onCall: ModelCallSink | undefined;
  private readonly temperature: number;

  constructor(options: ModelGatewayOptions) {
    this.config = options.config;
    const injected = options.fetchImpl;
    this.fetchImpl = injected
      ? injected
      : ((input, init) => globalThis.fetch(input, init));
    this.onCall = options.onCall;
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
  }

  /** 未配置端点时不发任何请求，由调用方走确定性降级。 */
  isConfigured(): boolean {
    return isModelConfigured(this.config);
  }

  async judgeCapture(result: RuleGateResult): Promise<ModelGatewayResult<JudgeCaptureResult>> {
    const template = judgeCaptureTemplate(result);
    return this.invoke(template, validateJudgeCapture);
  }

  async suggestRemediation(
    result: RuleGateResult,
  ): Promise<ModelGatewayResult<SuggestRemediationResult>> {
    const template = suggestRemediationTemplate(result);
    return this.invoke(template, validateSuggestRemediation);
  }

  private async invoke<T>(
    template: GatewayTemplate,
    validate: (raw: unknown) => ValidationResult<T>,
  ): Promise<ModelGatewayResult<T>> {
    // 注意：这里取的是 model.name（模型名），不是 config.model 这层配置对象——
    // 之前写成解构整个 model 会把 apiKey 一并塞进审计元数据，是凭据泄漏路径。
    const modelName = this.config.model.name;
    const requestId = randomUUID();
    const base: ModelCallMeta = {
      requestId,
      model: modelName,
      latencyMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      outcome: 'unreachable',
      attempts: 0,
      templateId: template.templateId,
      promptVersion: template.promptVersion,
      schemaVersion: template.schemaVersion,
      detail: null,
    };

    if (!this.isConfigured() || modelName === null || this.config.model.baseUrl === null) {
      return this.finish({
        ...base,
        outcome: 'not_configured',
        detail: '未配置 MODEL_BASE_URL / MODEL_NAME，判定引擎应走确定性降级',
      });
    }

    const body = JSON.stringify({
      model: modelName,
      temperature: this.temperature,
      max_tokens: this.config.model.maxTokens,
      messages: template.messages,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'gate_decision', schema: template.jsonSchema, strict: true },
      },
    });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.config.model.apiKey !== null) {
      headers['authorization'] = `Bearer ${this.config.model.apiKey}`;
    }

    const maxRetries = this.config.model.maxRetries;
    const startedAt = Date.now();
    let lastOutcome: ModelOutcome = 'unreachable';
    let lastDetail = '未知失败';
    // 真实发出的 HTTP 次数。不重试的失败（如 4xx）只发一次，审计里必须如实记 1，
    // 不能一律记成 maxRetries+1 —— 否则排障时会以为「重试过了」而实际根本没试。
    let attempts = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const single = await this.attempt(this.config.model.baseUrl, headers, body);
      attempts = attempt + 1;
      if (single.kind === 'ok') {
        const parsed = validate(parseJsonLoose(single.raw.content ?? ''));
        if (parsed.ok) {
          return this.finish({
            ...base,
            latencyMs: Date.now() - startedAt,
            tokensIn: single.raw.tokensIn,
            tokensOut: single.raw.tokensOut,
            outcome: 'ok',
            attempts,
            detail: null,
          }, parsed.value);
        }
        // 端点回了 200 但结构不合法：与不可达同义，不重试（同样的 prompt 再来一遍
        // 大概率还是同样的形状），直接交给调用方降级。
        return this.finish({
          ...base,
          latencyMs: Date.now() - startedAt,
          tokensIn: single.raw.tokensIn,
          tokensOut: single.raw.tokensOut,
          outcome: 'schema_invalid',
          attempts,
          detail: formatViolations(parsed.violations),
        });
      }

      lastOutcome = single.outcome;
      lastDetail = single.detail;
      if (!single.retryable) break;
    }

    return this.finish({
      ...base,
      latencyMs: Date.now() - startedAt,
      outcome: lastOutcome,
      attempts,
      detail: lastDetail,
    });
  }

  private finish<T>(
    meta: ModelCallMeta,
    value?: T,
  ): ModelGatewayResult<T> {
    this.onCall?.(meta);
    if (value !== undefined && meta.outcome === 'ok') {
      return { ok: true, value, meta };
    }
    return {
      ok: false,
      outcome: meta.outcome,
      detail: meta.detail ?? MODEL_OUTCOME_LABELS[meta.outcome],
      meta,
    };
  }

  private async attempt(
    baseUrl: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<
    | { kind: 'ok'; raw: RawResponse }
    | { kind: 'fail'; outcome: ModelOutcome; detail: string; retryable: boolean }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.model.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
    } catch (err) {
      const aborted = controller.signal.aborted;
      return {
        kind: 'fail',
        outcome: aborted ? 'timeout' : 'unreachable',
        // 只取 err.name / err.code，不取 err.message 全文：端点地址可能带内网凭据形态。
        detail: aborted
          ? `超过 ${this.config.model.timeoutMs}ms 未响应`
          : `请求未送达端点（${errorTag(err)}）`,
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 400) {
      // OpenAI 兼容端点的错误体是 {"error":{"message":...,"type":...,"code":...}}。
      // 排障时「HTTP 400」没什么用，「不支持 response_format.json_schema」才有用，
      // 所以把 error.message 摘出来拼进 detail（只摘这一个字段，不落整个错误体）。
      const described = await this.describeEndpointError(response);
      if (response.status >= 500 || response.status === 429) {
        return { kind: 'fail', outcome: 'unreachable', detail: described, retryable: true };
      }
      // 4xx 是请求本身有问题（鉴权、schema 名不对），重试没有意义。
      return {
        kind: 'fail',
        outcome: 'unreachable',
        detail: `${described}（请求被拒，不重试）`,
        retryable: false,
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        kind: 'fail',
        outcome: 'schema_invalid',
        detail: '响应体不是合法 JSON',
        retryable: false,
      };
    }
    return { kind: 'ok', raw: readContent(payload) };
  }

  /**
   * 把错误响应回成一句人能读的说明：`端点返回 HTTP 4xx：<error.message>`。
   * 错误体不是 JSON 时只留状态码，不猜内容；凭据字样一律打码后再拼进去。
   */
  private async describeEndpointError(response: Response): Promise<string> {
    const head = `端点返回 HTTP ${response.status}`;
    let message: string | null = null;
    try {
      const payload = (await response.json()) as { error?: { message?: unknown } };
      const raw = payload?.error?.message;
      if (typeof raw === 'string' && raw.trim() !== '') message = raw.trim();
    } catch {
      // 错误体不是合法 JSON（网关返回 HTML 错误页很常见）：只用状态码。
    }
    if (message === null) return head;
    const secret = this.config.model.apiKey;
    const redacted =
      secret === null || secret === '' ? message : message.split(secret).join('***');
    return `${head}：${redacted.slice(0, 200)}`;
  }
}

interface ChatCompletionPayload {
  choices?: unknown;
  usage?: unknown;
}

function readContent(payload: unknown): RawResponse {
  const body = (payload ?? {}) as ChatCompletionPayload;
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content =
    first && typeof first.message?.content === 'string' ? first.message.content : null;
  const usage = (body.usage ?? {}) as { prompt_tokens?: unknown; completion_tokens?: unknown };
  return {
    content,
    tokensIn: toCount(usage.prompt_tokens),
    tokensOut: toCount(usage.completion_tokens),
  };
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

/**
 * 抓一个能定位问题的错误标签，但只取 code / name，不取 message 全文：
 * 端点地址与内网凭据形态可能出现在 message 里。
 * undici 抛的是 TypeError，真正的 ECONNREFUSED 挂在 cause 上，所以要往下看一层，
 * 否则所有网络故障在审计里都长成 "TypeError"，等于没记。
 */
function errorTag(err: unknown): string {
  return errorTagAt(err, 0);
}

function errorTagAt(err: unknown, depth: number): string {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
    if (depth < 3) {
      const nested = errorTagAt((err as { cause?: unknown }).cause, depth + 1);
      if (nested !== 'unknown_error') return nested;
    }
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string' && name !== '') return name;
  }
  return 'unknown_error';
}
