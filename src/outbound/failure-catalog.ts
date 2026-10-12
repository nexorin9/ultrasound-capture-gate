/**
 * 出站失败分类目录：把出站客户端抛出的错误码 / HTTP 状态，翻译成**信息科能照着做**的六类失败。
 *
 * 为什么单独一层：出站失败原先只有一句「写入失败」加一个 `FHIR_REQUEST_FAILED`。一线看到它无法判断
 * 到底该不该等重试、要不要叫信息科、要不要联系厂商。分类只做一件事——把同一堆错误码分成六类，
 * 每类给一条**责任方 + 下一步动作**，写死成中文文案，页面和导出共用同一份，避免两边说法不一致。
 *
 * 三条硬规矩：
 * 1. 分类**只影响呈现与转人工判断**，不改变任何业务状态。出站失败时记录状态一律保持「已准入」，
 *    本目录任何返回值都不得暗示「已回写」。
 * 2. 分类只吃错误码、HTTP 状态、传输失败形态与已有的 `reason` 文本，**不碰 body_json**，
 *    因此不会把患者标识带进卡片或导出。
 * 3. 没有把握时不猜：认不出的错误码归入「服务端错误或响应不合规」这类**可安全转人工**的类别，
 *    绝不臆测成凭据问题去误导信息科改配置。
 */

/** 六类可操作失败。顺序即看板与导出里的呈现顺序，从「立刻要人处理」到「可以先等」。 */
export const FAILURE_CATEGORIES = [
  'credential_invalid',
  'resource_not_found',
  'conflict',
  'server_error',
  'network_unreachable',
  'local_validation',
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

/** 分类的中文短名，直接上卡片徽标。 */
export const FAILURE_CATEGORY_LABELS: Readonly<Record<FailureCategory, string>> = {
  credential_invalid: '凭据无效或权限不足',
  resource_not_found: '对端找不到目标资源',
  conflict: '对端资源版本冲突',
  server_error: '服务端错误或响应不合规',
  network_unreachable: '网络不可达或请求超时',
  local_validation: '本端前置校验未通过',
};

/** 责任方：卡片上直接写清楚「找谁」，避免一线在科室与信息科之间来回问。 */
export const FAILURE_CATEGORY_OWNERS: Readonly<Record<FailureCategory, string>> = {
  credential_invalid: '信息科（对接账号与权限）',
  resource_not_found: '信息科（先自查引用，再联系接口厂商）',
  conflict: '信息科（核对同键资源后决定重试或人工）',
  server_error: '信息科（先重试观察，仍失败联系接口厂商）',
  network_unreachable: '信息科（网络与端点，不是一线动作）',
  local_validation: '信息科（本端配置或申请单数据）',
};

/**
 * 每类的可执行指引。文案按「先做什么、为什么、还不行怎么办」写，不写「联系管理员」这类空话。
 */
export const FAILURE_CATEGORY_GUIDANCE: Readonly<Record<FailureCategory, readonly string[]>> = {
  credential_invalid: [
    '核对出站 OAuth2 客户端凭据是否仍在有效期内：环境变量中的 client 标识与密钥是否已轮换、是否已过期。',
    '核对该客户端是否仍被授权写入 ImagingStudy / DiagnosticReport 两种资源，授权范围被收窄时就会出现 403。',
    '确认凭据未混入日志、队列与台账；修正凭据后由信息科在服务端重试队列，**不要**让超声科室改配置。',
  ],
  resource_not_found: [
    '先核对本次引用：ImagingStudy 的 subject / encounter / performer 引用是否指向对端已存在的资源 ID。',
    '若引用的是本系统内部 ID（如 RIS 申请号或患者标识明文），需先在 RIS 侧完成主索引映射后再重试。',
    '同一记录自洽但对端报 404 时，抓取对端接口返回码并交接口厂商核对路由与数据同步延迟。',
  ],
  conflict: [
    '确认同一出站幂等键是否已在对端存在版本：对端已存在但版本不同，需先比对再决定覆盖或人工合并。',
    '不要直接重试覆盖：连续重试会反复触发冲突，请先由信息科在测试端核对资源内容差异。',
    '处理完成后在服务端对该条执行人工重放，重放会沿用原幂等键，不会产生重复资源。',
  ],
  server_error: [
    '5xx 属对端临时故障：队列会按退避策略自动重试（最多 5 次，间隔由 30 秒逐步拉长），一线无需手工干预。',
    '若响应体不是合法 JSON 或缺少资源 id（`FHIR_RESPONSE_INVALID`），属对端接口实现与规范不符，请记录该次请求时间与资源类型交接口厂商。',
    '连续多次重试仍失败时，条目会转为「需人工处理」并保留现场，不会被丢弃。',
  ],
  network_unreachable: [
    '先区分两种情况：超时（对端收到但未在时限内应答）与不可达（请求未送达端点），二者的排查方向不同。',
    '核查出站端点地址、院内网段与防火墙策略，以及代理是否放行 HTTPS 出站。',
    '网络恢复后由服务端按原幂等键重试；重试不会回退业务状态，也不会产生重复资源。',
  ],
  local_validation: [
    '本端在发出请求前就拦下的失败，重试无意义，请按提示修正后再触发。',
    '`FHIR_STATUS_NOT_CONFIGURED`：状态取值域未由环境变量注入，须先配置 `FHIR_STATUS_DOMAIN` 再运行。',
    '`FHIR_STATUS_OUT_OF_DOMAIN`：本条状态值不在配置的取值域内，须核对状态映射或补充取值域。',
    '`FHIR_MISSING_SUBJECT` / `FHIR_NOT_CONFIRMED`：申请单缺少患者引用或尚未准入，先补齐采集记录再出站。',
  ],
};

/** 是否值得自动重试。前四类里只有 server_error / network_unreachable 会自己好，其余须人工。 */
export const FAILURE_CATEGORY_RETRIABLE: Readonly<Record<FailureCategory, boolean>> = {
  credential_invalid: false,
  resource_not_found: false,
  conflict: false,
  server_error: true,
  network_unreachable: true,
  local_validation: false,
};

/** 分类输入：只吃错误码、HTTP 状态、传输失败形态与已有的失败说明文本。 */
export interface FailureClassificationInput {
  /** 出站错误码（`FhirErrorCode`）；缺失时按 `null` 处理 */
  readonly code?: string | null;
  /** 对端返回的 HTTP 状态；网络层失败没有状态码 */
  readonly httpStatus?: number | null;
  /** 传输失败形态：请求超时 vs 未送达端点；缺省时从 `detail` 保守推断 */
  readonly transport?: 'timeout' | 'unreachable' | null;
  /** 出站客户端已经写好的失败说明文本，仅用于取传输形态，不原样上卡片 */
  readonly detail?: string | null;
}

/** 分类结果：类别 + 徽标文案 + 指引 + 是否可自动重试。 */
export interface FailureClassification {
  readonly category: FailureCategory;
  readonly label: string;
  readonly owner: string;
  readonly guidance: readonly string[];
  readonly retriable: boolean;
  /** 归类依据，用于审计与排查（一句话，不含任何患者标识或凭据） */
  readonly basis: string;
}

/** 本端在发请求前就能拦下的错误码：这六类不涉及对端，改配置或补数据即可。 */
const LOCAL_VALIDATION_CODES: ReadonlySet<string> = new Set([
  'FHIR_NOT_CONFIGURED',
  'FHIR_STATUS_NOT_CONFIGURED',
  'FHIR_STATUS_OUT_OF_DOMAIN',
  'FHIR_NOT_CONFIRMED',
  'FHIR_MISSING_SUBJECT',
]);

/**
 * 超时 vs 不可达：只认两种明确措辞（出站客户端自己写的），其余一律按不可达处理——
 * 宁可让信息科多查一次网络，也不能把「点错了地址」说成「对端慢」。
 */
function resolveTransport(
  transport: FailureClassificationInput['transport'],
  detail: string | null | undefined,
): 'timeout' | 'unreachable' {
  if (transport === 'timeout' || transport === 'unreachable') return transport;
  return typeof detail === 'string' && /未响应|超时|timeout|aborted/i.test(detail)
    ? 'timeout'
    : 'unreachable';
}

function build(
  category: FailureCategory,
  basis: string,
): FailureClassification {
  return {
    category,
    label: FAILURE_CATEGORY_LABELS[category],
    owner: FAILURE_CATEGORY_OWNERS[category],
    guidance: FAILURE_CATEGORY_GUIDANCE[category],
    retriable: FAILURE_CATEGORY_RETRIABLE[category],
    basis,
  };
}

/**
 * 按错误码 → HTTP 状态 → 传输形态的顺序分类。**判定顺序是约定好的**，测试逐条钉住。
 *
 * - 有 HTTP 状态：先按状态码分类（401/403 → 凭据；404 → 不存在；409 → 冲突；5xx → 服务端）。
 * - 无 HTTP 状态：`FHIR_TOKEN_FAILED` 归凭据；本端校验码归本地校验；其余（含
 *   `FHIR_REQUEST_FAILED`、`FHIR_RESPONSE_INVALID`）归服务端/响应不合规或网络不可达。
 */
export function classifyOutboundFailure(
  input: FailureClassificationInput,
): FailureClassification {
  const code = typeof input.code === 'string' && input.code !== '' ? input.code : null;
  const status =
    typeof input.httpStatus === 'number' && Number.isFinite(input.httpStatus)
      ? input.httpStatus
      : null;

  if (status !== null) {
    if (status === 401 || status === 403) {
      return build('credential_invalid', `对端返回 HTTP ${status}`);
    }
    if (status === 404) {
      return build('resource_not_found', `对端返回 HTTP ${status}`);
    }
    if (status === 409) {
      return build('conflict', `对端返回 HTTP ${status}`);
    }
    if (status >= 500) {
      return build('server_error', `对端返回 HTTP ${status}`);
    }
    // 4xx 其余（如 400/422）属请求内容被对端拒绝：按「响应不合规」处理，
    // 归服务端一类交接口厂商，不误导信息科去改凭据。
    return build('server_error', `对端返回 HTTP ${status}（请求被拒绝）`);
  }

  if (code === 'FHIR_TOKEN_FAILED') {
    return build('credential_invalid', '取 OAuth2 访问令牌失败');
  }

  if (code !== null && LOCAL_VALIDATION_CODES.has(code)) {
    return build('local_validation', `本端前置校验未通过：${code}`);
  }

  if (code === 'FHIR_RESPONSE_INVALID') {
    return build('server_error', '对端响应体不是合法 FHIR 资源');
  }

  const kind = resolveTransport(input.transport, input.detail);
  if (kind === 'timeout') {
    return build('network_unreachable', '请求已发出但超时未应答');
  }
  return build('network_unreachable', '请求未送达对端端点');
}

/**
 * 从队列条目的 `reason`（形如 `ImagingStudy 回写失败：…`）里取出 HTTP 状态。
 *
 * 取不到就返回 null，让分类退回按错误码与传输形态判定；**不猜**。
 */
export function httpStatusFromReason(reason: string | null | undefined): number | null {
  if (typeof reason !== 'string') return null;
  const m = /HTTP\s+(\d{3})/.exec(reason);
  if (m === null) return null;
  const parsed = Number.parseInt(m[1] as string, 10);
  return Number.isFinite(parsed) ? parsed : null;
}
