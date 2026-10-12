/**
 * 提示模板本体：判读、整改建议两套各自独立成条，带版本号与必填变量声明。
 *
 * 为什么要从 `prompts.ts` 里拆出来：话术和取数混在一个文件里时，改一句「不要重复罗列
 * 规则原文」没人看得出来，可它恰恰是能悄悄改变放行口径的东西。这里把两条链路拆成
 * 两条带版本的模板记录，改哪条、给哪条升版本、`prompt_version` 写进审计元数据，
 * 都能一眼对上；回归脚本（`src/gate/prompt-regression.ts`）拿同一批固定样例把两版
 * 的渲染结果逐条比指纹，话术变了就红。
 *
 * 三条硬纪律（与 `prompts.ts`、`schema.ts` 一致，不因拆分而放松）：
 * 1. 模板只吃规则层已算好的**事实**，不让模型自己猜设备参数、不自己定阈值。
 * 2. 姓名、住院号、患者标识一律**不进模板**——这是变量层面的约束，不是靠自觉。
 * 3. 模型输出永远只是草稿；模板里没有任何「自动推进状态」的话。
 *
 * 缺变量即报错（`PROMPT_VAR_MISSING`），**不做静默降级**：模板渲染出一个残缺的
 * prompt 交给模型，模型照样会给出一个看起来很像样的结论，而那份结论会被人当成判读
 * 依据——这比直接失败危险得多。宁可让调用方崩在渲染这一步。
 */

/** 模板族版本：两套模板共用一个族号，进审计元数据（`ModelCallMeta.promptVersion`）。 */
export const PROMPT_VERSION = 'p1';

export const PROMPT_TEMPLATE_IDS = ['judge_capture', 'suggest_remediation'] as const;
export type PromptTemplateId = (typeof PROMPT_TEMPLATE_IDS)[number];

export const PROMPT_TEMPLATE_LABELS: Readonly<Record<PromptTemplateId, string>> = {
  judge_capture: '采集参数判读',
  suggest_remediation: '整改建议',
};

export const PROMPT_ERROR_CODES = [
  'PROMPT_UNKNOWN_TEMPLATE',
  'PROMPT_VAR_MISSING',
  'PROMPT_VAR_EMPTY',
  'PROMPT_VAR_UNDECLARED',
  'PROMPT_VERSION_MISMATCH',
] as const;

export type PromptErrorCode = (typeof PROMPT_ERROR_CODES)[number];

export class PromptTemplateError extends Error {
  readonly code: PromptErrorCode;
  /** 模板 id；版本兼容类错误在家族级校验时为 null */
  readonly templateId: PromptTemplateId | null;
  /** 出问题的变量名或指针，如 `fact_block` / `judge_capture.user` */
  readonly pointer: string;

  constructor(
    code: PromptErrorCode,
    templateId: PromptTemplateId | null,
    pointer: string,
    message: string,
  ) {
    super(`[${code}] ${templateId ?? 'prompt'}.${pointer}: ${message}`);
    this.name = 'PromptTemplateError';
    this.code = code;
    this.templateId = templateId;
    this.pointer = pointer;
  }
}

export interface PromptTemplateSpec {
  readonly id: PromptTemplateId;
  readonly label: string;
  /** 模板自己的版本号，形如 `p1.judge-capture` */
  readonly version: string;
  readonly systemPrompt: string;
  /** 用户段模板，占位符写作 `{{var}}` */
  readonly userTemplate: string;
  /** 必填变量；必须在 `userTemplate` 里各出现至少一次 */
  readonly requiredVars: readonly string[];
}

const PLACEHOLDER = /\{\{\s*([a-z0-9_]+)\s*\}\}/g;

function placeholdersIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PLACEHOLDER)) {
    const name = match[1];
    if (name !== undefined && !found.includes(name)) found.push(name);
  }
  return found;
}

const JUDGE_CAPTURE: PromptTemplateSpec = {
  id: 'judge_capture',
  label: PROMPT_TEMPLATE_LABELS.judge_capture,
  version: `${PROMPT_VERSION}.judge-capture`,
  systemPrompt: [
    '你是医院超声科的质量把关助手，只看采集参数是否够格，不做诊断、不给治疗建议。',
    '你会拿到规则层已经核过一遍的事实：哪个采集项缺失、哪个数值超出了本科室档位区间。',
    '你要做的是把这些事实翻译成技师当场能懂的一句话，并按需要重采、还是先请组长看一眼来判断。',
    '不要重复罗列规则原文，也不要发明新的阈值；阈值以给定的事实为准。',
    '只输出 JSON，不要解释，不要 Markdown 代码块。',
  ].join('\n'),
  userTemplate: [
    '{{fact_block}}',
    '',
    '请只输出 JSON，字段：verdict(pass|hold|fail)、confidence(0~1)、reasons[{code,message}]、focus。',
    'verdict 含义：pass=参数齐备可提交组长确认；hold=有疑点需组长人工判断；fail=缺项或越界须重采。',
  ].join('\n'),
  requiredVars: ['fact_block'],
};

const SUGGEST_REMEDIATION: PromptTemplateSpec = {
  id: 'suggest_remediation',
  label: PROMPT_TEMPLATE_LABELS.suggest_remediation,
  version: `${PROMPT_VERSION}.suggest-remediation`,
  systemPrompt: [
    '你是医院超声科的质量把关助手，帮技师把「采集参数不合格」变成几条照着做就能改的动作。',
    '只依据给定的事实给动作，不要假设设备型号、不要编菜单路径、不给诊断或治疗建议。',
    '每条动作都要能被技师当场做完并自查，句子短、用词用科室日常叫法。',
    '只输出 JSON，不要解释，不要 Markdown 代码块。',
  ].join('\n'),
  userTemplate: [
    '{{fact_block}}',
    '',
    '优先解决的事项：{{priority_line}}',
    '',
    '请只输出 JSON，字段：summary、steps[{order,action,expect}]、cautions。',
    'steps 最多 6 条，按 1 起编号；cautions 最多 5 条，没有就给空数组。',
  ].join('\n'),
  requiredVars: ['fact_block', 'priority_line'],
};

export const PROMPT_TEMPLATES: Readonly<Record<PromptTemplateId, PromptTemplateSpec>> = {
  judge_capture: JUDGE_CAPTURE,
  suggest_remediation: SUGGEST_REMEDIATION,
};

/**
 * 模板自检：占位符与必填变量必须两两对齐。
 *
 * 这一步放在装载期而不是测试期，是为了让「多写了一个 `{{x}}` 没声明」这种错误在进程
 * 启动时就被抓到，而不是等到某条采集记录真的走到渲染才崩。
 */
export function assertTemplateWellFormed(spec: PromptTemplateSpec): void {
  const declared = new Set(spec.requiredVars);
  for (const name of placeholdersIn(spec.userTemplate)) {
    if (!declared.has(name)) {
      throw new PromptTemplateError(
        'PROMPT_VAR_UNDECLARED',
        spec.id,
        'user',
        `模板里出现占位符 {{${name}}}，但 requiredVars 没声明它；` +
          '声明了才会在渲染时检查非空，不声明就等于这个位置谁都能填',
      );
    }
  }
  for (const name of spec.requiredVars) {
    if (!placeholdersIn(spec.userTemplate).includes(name)) {
      throw new PromptTemplateError(
        'PROMPT_VAR_UNDECLARED',
        spec.id,
        name,
        'requiredVars 声明了这个变量，但模板里没有对应的 {{占位符}}',
      );
    }
  }
}

for (const spec of Object.values(PROMPT_TEMPLATES)) {
  assertTemplateWellFormed(spec);
}

/** 取模板；未知 id 明确报错，不返回 undefined 让调用方自己摸。 */
export function getPromptTemplate(id: string): PromptTemplateSpec {
  if (!(PROMPT_TEMPLATE_IDS as readonly string[]).includes(id)) {
    throw new PromptTemplateError(
      'PROMPT_UNKNOWN_TEMPLATE',
      null,
      'id',
      `未知模板「${id}」；可用：${PROMPT_TEMPLATE_IDS.join(' / ')}`,
    );
  }
  return PROMPT_TEMPLATES[id as PromptTemplateId];
}

/**
 * 严格渲染用户段：缺变量 / 变量为空一律抛 `PromptTemplateError`。
 *
 * 只替换模板里真正声明过的变量；传入多余的键不报错（调用方可能顺手带了一堆事实），
 * 但绝不会把多余内容拼进 prompt——模板长什么样由模板自己说了算。
 */
export function renderUserPrompt(
  spec: PromptTemplateSpec,
  vars: Readonly<Record<string, string>>,
): string {
  for (const name of spec.requiredVars) {
    const value = vars[name];
    if (value === undefined) {
      throw new PromptTemplateError(
        'PROMPT_VAR_MISSING',
        spec.id,
        name,
        '必填变量未提供；宁可这里失败，也不渲染一份残缺 prompt 交给模型',
      );
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new PromptTemplateError(
        'PROMPT_VAR_EMPTY',
        spec.id,
        name,
        '必填变量为空串或非字符串',
      );
    }
  }

  return spec.userTemplate.replace(PLACEHOLDER, (_all, name: string) => {
    const value = vars[name];
    return value === undefined ? '' : value;
  });
}

/** 模板版本与族版本的兼容校验：模板版本必须挂在族版本下，否则审计里对不上。 */
export function assertPromptVersionCompatible(spec: PromptTemplateSpec): void {
  const prefix = `${PROMPT_VERSION}.`;
  if (!spec.version.startsWith(prefix)) {
    throw new PromptTemplateError(
      'PROMPT_VERSION_MISMATCH',
      spec.id,
      'version',
      `模板版本「${spec.version}」不属于模板族「${PROMPT_VERSION}」；` +
        `审计元数据只记族号，模板版本必须以 ${prefix} 开头`,
    );
  }
}
