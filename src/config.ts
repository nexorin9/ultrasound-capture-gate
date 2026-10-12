/**
 * 配置装载与凭据位。
 *
 * 纪律：
 * 1. 凭据一律只从环境变量读取，代码中不硬编码、不写日志、不落审计。
 * 2. 启动期做校验与缺省填充，配置不合法即抛出带**明确错误码**的 ConfigError，
 *    而不是带着半截配置进入常驻运行（对齐源产品 Agent 启动时对缺失参数的
 *    「打印应有参数后以非零码退出」形态，见 github_ref/.../agent/src/agent-main.ts）。
 * 3. 模型侧允许缺省：缺省即走确定性降级（绝不自动放行）。
 */

export const CONFIG_ERROR_CODES = [
  'CFG_INVALID_PORT',
  'CFG_INVALID_ENCODING',
  'CFG_INVALID_NUMBER',
  'CFG_MISSING_FHIR_BASE_URL',
  'CFG_MISSING_FHIR_CLIENT_ID',
  'CFG_MISSING_FHIR_CLIENT_SECRET',
  'CFG_MISSING_MODEL_NAME',
  'CFG_MISSING_MODEL_BASE_URL',
  'CFG_STATUS_DOMAIN_PLACEHOLDER',
] as const;

export type ConfigErrorCode = (typeof CONFIG_ERROR_CODES)[number];

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly variable: string;

  constructor(code: ConfigErrorCode, variable: string, message: string) {
    super(`[${code}] ${variable}: ${message}`);
    this.name = 'ConfigError';
    this.code = code;
    this.variable = variable;
  }
}

/** 入站按连接允许切换的编码（iconv-lite 支持，本轮只开放这两种）。 */
export const SUPPORTED_ENCODINGS = ['utf-8', 'gb18030'] as const;
export type SupportedEncoding = (typeof SUPPORTED_ENCODINGS)[number];

/**
 * FHIR 状态取值域占位值。R4 规范原文本轮未能核实（网络受限），
 * 故该占位串出现时不视为已配置，避免把占位当真值发往 PACS。
 */
export const STATUS_DOMAIN_PLACEHOLDER = 'placeholder-set-to-be-confirmed';

export interface GateConfig {
  inbound: {
    /** MLLP over TCP 监听端口 */
    port: number;
    /** 按连接协商的编码候选，按顺序优先匹配 */
    encodings: SupportedEncoding[];
  };
  http: {
    /** 看板 HTTP + WebSocket 端口 */
    port: number;
  };
  db: {
    /** SQLite 文件路径 */
    path: string;
  };
  outbound: {
    fhir: {
      baseUrl: string | null;
      clientId: string | null;
      clientSecret: string | null;
      /** 状态取值域；未配置为 null，出站前必须由部署方注入 */
      statusDomain: string[] | null;
    };
  };
  model: {
    baseUrl: string | null;
    apiKey: string | null;
    name: string | null;
    timeoutMs: number;
    maxRetries: number;
    /** 单次判读的最大输出 token；OpenAI 兼容端点普遍支持 max_tokens */
    maxTokens: number;
  };
  baselinePath: string | null;
  /** 非致命提示（如取值域仍为占位），由启动日志打印 */
  warnings: string[];
}

export interface LoadConfigOptions {
  /** 缺参时是否只收集不抛出，默认抛出 */
  strict?: boolean;
  /** 出站 FHIR 三件套是否必填；默认随 strict */
  requireOutbound?: boolean;
}

export type EnvSource = Record<string, string | undefined>;

const DEFAULT_MLLP_PORT = 2575;
const DEFAULT_HTTP_PORT = 8080;
const DEFAULT_DB_PATH = './data/gate.db';
const DEFAULT_MODEL_TIMEOUT_MS = 15_000;
const DEFAULT_MODEL_MAX_RETRIES = 1;
const DEFAULT_MODEL_MAX_TOKENS = 1_024;

function readPort(env: EnvSource, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ConfigError('CFG_INVALID_PORT', name, `端口必须是 1-65535 的整数，收到 "${raw}"`);
  }
  return value;
}

function readPositiveInt(env: EnvSource, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError('CFG_INVALID_NUMBER', name, `必须是正整数，收到 "${raw}"`);
  }
  return value;
}

function readNonNegativeInt(env: EnvSource, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new ConfigError('CFG_INVALID_NUMBER', name, `必须是非负整数，收到 "${raw}"`);
  }
  return value;
}

function readEncodings(env: EnvSource): SupportedEncoding[] {
  const raw = env['MLLP_ENCODINGS'];
  if (raw === undefined || raw.trim() === '') return ['utf-8', 'gb18030'];
  const items = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
  if (items.length === 0) {
    throw new ConfigError('CFG_INVALID_ENCODING', 'MLLP_ENCODINGS', '至少要给一个编码');
  }
  const unknown = items.filter((s) => !SUPPORTED_ENCODINGS.includes(s as SupportedEncoding));
  if (unknown.length > 0) {
    throw new ConfigError(
      'CFG_INVALID_ENCODING',
      'MLLP_ENCODINGS',
      `不支持的编码 ${unknown.join(', ')}；本轮仅支持 ${SUPPORTED_ENCODINGS.join(' / ')}`,
    );
  }
  return [...new Set(items)] as SupportedEncoding[];
}

function trimmedOrNull(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function readStatusDomain(
  env: EnvSource,
  warnings: string[],
  errors: ConfigError[],
): string[] | null {
  const raw = trimmedOrNull(env['FHIR_STATUS_DOMAIN']);
  if (raw === null) return null;
  if (raw.toLowerCase() === STATUS_DOMAIN_PLACEHOLDER) {
    const message =
      'FHIR_STATUS_DOMAIN 仍为占位值，出站写入前必须由信息科按本院 PACS 实测取值域后覆盖';
    warnings.push(message);
    errors.push(new ConfigError('CFG_STATUS_DOMAIN_PLACEHOLDER', 'FHIR_STATUS_DOMAIN', message));
    return null;
  }
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return items.length > 0 ? [...new Set(items)] : null;
}

/**
 * 从环境变量装载配置。
 *
 * @param env 环境变量来源，默认 process.env（便于测试注入）
 * @param options.strict 缺必填项时抛错（默认 true）；strict=false 时缺项记入 errors 返回
 */
export function loadConfig(
  env: EnvSource = process.env,
  options: LoadConfigOptions = {},
): GateConfig {
  const strict = options.strict ?? true;
  const requireOutbound = options.requireOutbound ?? true;
  const errors: ConfigError[] = [];
  const warnings: string[] = [];

  // 值不合法（端口越界、编码不认识、超时非正数）一律直接抛错：
  // 这是运维写错了环境变量，不能静默吞掉后带着半截配置启动。
  // 只有「缺凭据」才允许在非严格模式下降级为警告。
  const requireOrWarn = (err: ConfigError): void => {
    if (strict) throw err;
    errors.push(err);
  };

  const mllpPort = readPort(env, 'MLLP_PORT', DEFAULT_MLLP_PORT);
  const httpPort = readPort(env, 'HTTP_PORT', DEFAULT_HTTP_PORT);
  const encodings = readEncodings(env);
  const modelTimeoutMs = readPositiveInt(env, 'MODEL_TIMEOUT_MS', DEFAULT_MODEL_TIMEOUT_MS);
  const modelMaxRetries = readNonNegativeInt(
    env,
    'MODEL_MAX_RETRIES',
    DEFAULT_MODEL_MAX_RETRIES,
  );
  const modelMaxTokens = readPositiveInt(env, 'MODEL_MAX_TOKENS', DEFAULT_MODEL_MAX_TOKENS);

  const fhirBaseUrlRaw = trimmedOrNull(env['FHIR_BASE_URL']);
  const fhirClientId = trimmedOrNull(env['FHIR_CLIENT_ID']);
  const fhirClientSecret = trimmedOrNull(env['FHIR_CLIENT_SECRET']);

  if (requireOutbound) {
    if (fhirBaseUrlRaw === null) {
      requireOrWarn(
        new ConfigError(
          'CFG_MISSING_FHIR_BASE_URL',
          'FHIR_BASE_URL',
          '出站 FHIR 基址必填，例如 https://fhir.example-hospital.cn',
        ),
      );
    }
    if (fhirClientId === null) {
      requireOrWarn(
        new ConfigError(
          'CFG_MISSING_FHIR_CLIENT_ID',
          'FHIR_CLIENT_ID',
          '出站 OAuth2 client-credentials 客户端 ID 必填',
        ),
      );
    }
    if (fhirClientSecret === null) {
      requireOrWarn(
        new ConfigError(
          'CFG_MISSING_FHIR_CLIENT_SECRET',
          'FHIR_CLIENT_SECRET',
          '出站 OAuth2 client-credentials 客户端密钥必填（只读环境变量，不落日志）',
        ),
      );
    }
  }

  const modelBaseUrl = trimmedOrNull(env['MODEL_BASE_URL']);
  const modelName = trimmedOrNull(env['MODEL_NAME']);
  if (modelBaseUrl !== null && modelName === null) {
    requireOrWarn(
      new ConfigError('CFG_MISSING_MODEL_NAME', 'MODEL_NAME', '配了 MODEL_BASE_URL 就必须给 MODEL_NAME'),
    );
  }
  if (modelName !== null && modelBaseUrl === null) {
    requireOrWarn(
      new ConfigError(
        'CFG_MISSING_MODEL_BASE_URL',
        'MODEL_BASE_URL',
        '配了 MODEL_NAME 就必须给 MODEL_BASE_URL（OpenAI-compatible 基址）',
      ),
    );
  }

  const statusDomain = readStatusDomain(env, warnings, errors);
  // 非严格模式：不抛出，缺项逐条降级为可观测的 warnings（看板「出站未配置」卡据此显示）
  if (!strict) {
    for (const err of errors) warnings.push(err.message);
  }

  const fhirBaseUrl =
    fhirBaseUrlRaw === null ? null : `${stripTrailingSlash(fhirBaseUrlRaw)}/fhir/R4`;

  return {
    inbound: { port: mllpPort, encodings },
    http: { port: httpPort },
    db: { path: env['DB_PATH']?.trim() || DEFAULT_DB_PATH },
    outbound: {
      fhir: {
        baseUrl: fhirBaseUrl,
        clientId: fhirClientId,
        clientSecret: fhirClientSecret,
        statusDomain,
      },
    },
    model: {
      baseUrl: modelBaseUrl ? stripTrailingSlash(modelBaseUrl) : null,
      apiKey: trimmedOrNull(env['MODEL_API_KEY']),
      name: modelName,
      timeoutMs: modelTimeoutMs,
      maxRetries: modelMaxRetries,
      maxTokens: modelMaxTokens,
    },
    baselinePath: trimmedOrNull(env['BASELINE_PATH']),
    warnings,
  };
}

/** 启动期把 dotenv 载入 process.env（仅在 .env 存在时）。 */
export async function loadDotEnvOnce(): Promise<void> {
  try {
    const dotenv = await import('dotenv');
    dotenv.config();
  } catch {
    // dotenv 未安装时不阻断启动：部署方可直接用真实环境变量
  }
}

/** 是否具备出站条件；不满足时看板出站卡显示「未配置」而非伪装成功。 */
export function isOutboundConfigured(config: GateConfig): boolean {
  const { baseUrl, clientId, clientSecret } = config.outbound.fhir;
  return baseUrl !== null && clientId !== null && clientSecret !== null;
}

/** 是否具备模型判读条件；不满足时判定引擎走确定性降级。 */
export function isModelConfigured(config: GateConfig): boolean {
  return config.model.baseUrl !== null && config.model.name !== null;
}
