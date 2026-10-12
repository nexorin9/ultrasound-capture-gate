/**
 * 模型结构化输出的 schema 定义与**本地**校验器。
 *
 * 为什么要本地再校验一遍：模型端点是否真的按 schema 返回，是端点自己的实现细节；
 * 自建推理服务、院内知识库套壳、旧版推理框架都可能「HTTP 200 但字段缺一截」。
 * 网关把任何解析不出合法结构的响应一律记为 `schema_invalid`（等价于不可达），
 * 判定引擎随后走确定性降级，绝不把半截内容当成判读结论推进业务状态。
 *
 * 纪律：schema 只描述**采集参数是否够格**与**下一步动作**，
 * 不含诊断、不含治疗建议，也不含任何患者可识别字段。
 */

export const SCHEMA_VERSION = 's1';

export const SCHEMA_ERROR_CODES = ['SCHEMA_VERSION_UNKNOWN_KIND', 'SCHEMA_VERSION_MISMATCH'] as const;

export type SchemaErrorCode = (typeof SCHEMA_ERROR_CODES)[number];

/**
 * schema 版本不匹配是**明确报错**，不是「按旧版继续跑」。
 *
 * 场景很具体：判读 schema 与整改建议 schema 各自演进，某条链路的 schema 升到了
 * `s2`，另一条还停在 `s1`。如果按旧版继续，模型返回的字段少一截会被本地校验器
 * 判成 `schema_invalid`，运维看到的却是「模型时好时坏」——真正的原因被埋掉了。
 * 所以在装配阶段就把版本对齐问题喊出来，指明是哪条链路的哪一侧。
 */
export class SchemaVersionError extends Error {
  readonly code: SchemaErrorCode;
  /** 出错位置，形如 `judge_capture.expected` */
  readonly pointer: string;

  constructor(code: SchemaErrorCode, pointer: string, message: string) {
    super(`[${code}] ${pointer}: ${message}`);
    this.name = 'SchemaVersionError';
    this.code = code;
    this.pointer = pointer;
  }
}

/** 两条模型输出链路各自的 schema kind。 */
export const SCHEMA_KINDS = ['judge_capture', 'suggest_remediation'] as const;
export type SchemaKind = (typeof SCHEMA_KINDS)[number];

export const SCHEMA_KIND_LABELS: Readonly<Record<SchemaKind, string>> = {
  judge_capture: '采集参数判读',
  suggest_remediation: '整改建议',
};

/**
 * 每条链路各自的 schema 版本号。
 *
 * 字段增删改就升这里的号，审计元数据里能一眼看出「当时按哪版字段校验的」。
 * 注意与 `src/db/schema.ts` 里那个 SQLite `user_version`（同名的另一个常量）无关，
 * 那管的是建表版本，不是模型输出契约。
 */
export const SCHEMA_VERSIONS: Readonly<Record<SchemaKind, string>> = {
  judge_capture: SCHEMA_VERSION,
  suggest_remediation: SCHEMA_VERSION,
};

/**
 * 校验某条链路的实际 schema 版本是否符合预期。
 *
 * @param kind 链路标识
 * @param expected 调用方拿到的版本戳；与注册表不符即报错
 */
export function assertSchemaCompatible(kind: string, expected: string): void {
  if (!(SCHEMA_KINDS as readonly string[]).includes(kind)) {
    throw new SchemaVersionError(
      'SCHEMA_VERSION_UNKNOWN_KIND',
      'kind',
      `未知 schema 链路「${kind}」；可用：${SCHEMA_KINDS.join(' / ')}`,
    );
  }
  const actual = SCHEMA_VERSIONS[kind as SchemaKind];
  if (actual !== expected) {
    throw new SchemaVersionError(
      'SCHEMA_VERSION_MISMATCH',
      `${kind}.expected`,
      `拿到 schema 版本「${expected}」，本代码注册的是「${actual}」；` +
        '字段契约变了就该升 SCHEMA_VERSIONS 并同步回归样例集，不该靠旧版本继续跑',
    );
  }
}

/** 版本台账的一行行文本，供回归报告与审计打印使用。 */
export function describeSchemaVersions(): string {
  return SCHEMA_KINDS.map(
    (k) => `${SCHEMA_KIND_LABELS[k]}（${k}）= ${SCHEMA_VERSIONS[k]}`,
  ).join('；');
}

/** 判读结论三分：够格 / 需组长看一眼 / 直接退回重采。 */
export const JUDGE_VERDICTS = ['pass', 'hold', 'fail'] as const;
export type JudgeVerdict = (typeof JUDGE_VERDICTS)[number];

export const JUDGE_VERDICT_LABELS: Readonly<Record<JudgeVerdict, string>> = {
  pass: '参数齐备，可提交组长确认',
  hold: '有疑点，需组长人工判断',
  fail: '参数缺项或越界，需重采',
};

export interface JudgeReason {
  /** 对齐规则目录里的 reason_code（如 FREQ_MISSING / DEPTH_OUT_OF_RANGE） */
  code: string;
  /** 一句话说清是哪个采集项出的问题，面向技师，不用工程术语 */
  message: string;
}

export interface JudgeCaptureResult {
  verdict: JudgeVerdict;
  /** 0–1，仅作看板参考，不参与任何状态推进 */
  confidence: number;
  reasons: JudgeReason[];
  /** 一句话给技师看：这幅图下一步该做什么 */
  focus: string;
}

export interface RemediationStep {
  /** 1 起的执行顺序 */
  order: number;
  /** 技师能直接照做的动作，例如「把探头频率调到 3.5–5.0 MHz 后重新采集」 */
  action: string;
  /** 做完怎么确认，例如「回车重新采集后看板应不再报 FREQ 越界」 */
  expect: string;
}

export interface SuggestRemediationResult {
  summary: string;
  steps: RemediationStep[];
  /** 需要留意的坑，例如「床旁检查无 ECG 同步，请人工确认心率是否影响判读」 */
  cautions: string[];
}

// ---------------------------------------------------------------------------
// JSON Schema：随请求发给端点；本地校验器是它的可执行子集。
// ---------------------------------------------------------------------------

export const JUDGE_CAPTURE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'confidence', 'reasons', 'focus'],
  properties: {
    verdict: { type: 'string', enum: [...JUDGE_VERDICTS] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reasons: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'message'],
        properties: {
          code: { type: 'string', maxLength: 64 },
          message: { type: 'string', maxLength: 200 },
        },
      },
    },
    focus: { type: 'string', maxLength: 200 },
  },
} as const;

export const SUGGEST_REMEDIATION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'steps', 'cautions'],
  properties: {
    summary: { type: 'string', maxLength: 300 },
    steps: {
      type: 'array',
      maxItems: 6,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['order', 'action', 'expect'],
        properties: {
          order: { type: 'integer', minimum: 1, maximum: 99 },
          action: { type: 'string', maxLength: 200 },
          expect: { type: 'string', maxLength: 200 },
        },
      },
    },
    cautions: {
      type: 'array',
      maxItems: 5,
      items: { type: 'string', maxLength: 200 },
    },
  },
} as const;

// ---------------------------------------------------------------------------
// 本地校验器
// ---------------------------------------------------------------------------

export interface SchemaViolation {
  path: string;
  message: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; violations: SchemaViolation[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown, path: string, maxLength: number, out: SchemaViolation[]): string {
  if (typeof value !== 'string') {
    out.push({ path, message: '必须是字符串' });
    return '';
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    out.push({ path, message: '不能为空串' });
    return '';
  }
  if (trimmed.length > maxLength) {
    out.push({ path, message: `超过 ${maxLength} 字` });
  }
  return trimmed;
}

function num(value: unknown, path: string, min: number, max: number, out: SchemaViolation[]): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    out.push({ path, message: '必须是数字' });
    return min;
  }
  if (value < min || value > max) {
    out.push({ path, message: `必须落在 ${min}–${max}` });
    return value;
  }
  return value;
}

/** 解析失败时的兜底：无法还原类型，统一按不可达处理，不做猜测性修补。 */
export function parseJsonLoose(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export function validateJudgeCapture(raw: unknown): ValidationResult<JudgeCaptureResult> {
  const out: SchemaViolation[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, violations: [{ path: '$', message: '顶层必须是 JSON 对象' }] };
  }
  const verdict = raw['verdict'];
  if (typeof verdict !== 'string' || !JUDGE_VERDICTS.includes(verdict as JudgeVerdict)) {
    out.push({ path: '$.verdict', message: `取值必须是 ${JUDGE_VERDICTS.join(' / ')}` });
  }
  const confidence = num(raw['confidence'], '$.confidence', 0, 1, out);

  const reasons: JudgeReason[] = [];
  const rawReasons = raw['reasons'];
  if (!Array.isArray(rawReasons)) {
    out.push({ path: '$.reasons', message: '必须是数组' });
  } else {
    if (rawReasons.length > 8) out.push({ path: '$.reasons', message: '最多 8 条' });
    rawReasons.slice(0, 8).forEach((item, i) => {
      if (!isPlainObject(item)) {
        out.push({ path: `$.reasons[${i}]`, message: '必须是对象' });
        return;
      }
      const code = str(item['code'], `$.reasons[${i}].code`, 64, out);
      const message = str(item['message'], `$.reasons[${i}].message`, 200, out);
      if (code !== '' || message !== '') reasons.push({ code, message });
    });
  }

  const focus = str(raw['focus'], '$.focus', 200, out);
  if (out.length > 0) return { ok: false, violations: out };
  return {
    ok: true,
    value: {
      verdict: verdict as JudgeVerdict,
      confidence,
      reasons,
      focus,
    },
  };
}

export function validateSuggestRemediation(
  raw: unknown,
): ValidationResult<SuggestRemediationResult> {
  const out: SchemaViolation[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, violations: [{ path: '$', message: '顶层必须是 JSON 对象' }] };
  }
  const summary = str(raw['summary'], '$.summary', 300, out);

  const steps: RemediationStep[] = [];
  const rawSteps = raw['steps'];
  if (!Array.isArray(rawSteps)) {
    out.push({ path: '$.steps', message: '必须是数组' });
  } else {
    if (rawSteps.length === 0) out.push({ path: '$.steps', message: '至少给一条可执行动作' });
    if (rawSteps.length > 6) out.push({ path: '$.steps', message: '最多 6 条' });
    rawSteps.slice(0, 6).forEach((item, i) => {
      if (!isPlainObject(item)) {
        out.push({ path: `$.steps[${i}]`, message: '必须是对象' });
        return;
      }
      const order = num(item['order'], `$.steps[${i}].order`, 1, 99, out);
      const action = str(item['action'], `$.steps[${i}].action`, 200, out);
      const expect = str(item['expect'], `$.steps[${i}].expect`, 200, out);
      if (action !== '' || expect !== '') {
        steps.push({ order: Math.round(order), action, expect });
      }
    });
  }

  const cautions: string[] = [];
  const rawCautions = raw['cautions'];
  if (rawCautions !== undefined) {
    if (!Array.isArray(rawCautions)) {
      out.push({ path: '$.cautions', message: '必须是数组' });
    } else {
      if (rawCautions.length > 5) out.push({ path: '$.cautions', message: '最多 5 条' });
      rawCautions.slice(0, 5).forEach((item, i) => {
        const text = str(item, `$.cautions[${i}]`, 200, out);
        if (text !== '') cautions.push(text);
      });
    }
  }

  if (out.length > 0) return { ok: false, violations: out };
  return { ok: true, value: { summary, steps, cautions } };
}

/** 一行话版本，便于日志与看板直接打印。 */
export function formatViolations(violations: readonly SchemaViolation[]): string {
  return violations.map((v) => `${v.path} ${v.message}`).join('；');
}
