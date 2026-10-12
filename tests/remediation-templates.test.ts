/**
 * 整改草稿生成测试（Task 33）。
 *
 * 覆盖任务书要求的三个场景：
 * 1. **模型正常输出** —— 网关回了合规 JSON，看板上的整改草稿就是模型那份，
 *    模板一个字都不掺（否则等于拿模板冒充模型输出，审计上说不清）。
 * 2. **输出不可解析 / 超时 / 不可达 → 模板文案** —— 模型这一环挂掉时整改栏**不能空**，
 *    这是本任务存在的全部理由；空栏是「模型失灵」最容易被误读成「系统没跑」的地方。
 * 3. **缺项集合驱动文案正确** —— 缺哪几项就写哪几条，固定次序、条数上限、
 *    越界项带上档位区间、组合缺陷带上规则名。
 *
 * 端点用**本地协议替身**（tests/support/），不连任何真实推理服务；
 * 替身只存在于测试数据层，src/ 不感知它的存在。
 */

import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig, type GateConfig } from '../src/config.js';
import { decideCapture } from '../src/gate/engine.js';
import { ModelGateway } from '../src/gate/model-gateway.js';
import {
  MAX_TEMPLATE_CAUTIONS,
  MAX_TEMPLATE_STEPS,
  TEMPLATE_MARKER,
  templateRemediation,
} from '../src/gate/remediation-templates.js';
import {
  REQUIRED_ACQUISITION_TAGS,
  evaluateRuleGate,
  type RuleGateInput,
  type RuleGateResult,
} from '../src/gate/rules.js';
import { ACQUISITION_TAG_LABELS } from '../src/inbound/parsers/types.js';
import {
  startOpenAiCompatibleStub,
  type OpenAiCompatibleStub,
  type StubMode,
} from './support/openai-compatible-stub.js';

/* ── 夹具 ─────────────────────────────────────────────────────────────── */

function num(tag: string, value: string, numeric: number, unit: string) {
  return { tag, identifier: tag, value, numeric, unit, setId: 1, occurrence: 1 } as never;
}

function text(tag: string, value: string) {
  return { tag, identifier: tag, value, numeric: null, unit: null, setId: 1, occurrence: 1 } as never;
}

/** 缺了 gain 与 scale 的一次腹部采集：其余必填项齐全且都落在腹部档内。 */
function missingTwoInput(overrides: Partial<RuleGateInput> = {}): RuleGateInput {
  return {
    recordKey: 'EX-2026-0001',
    bodyPart: '肝脏+胆囊',
    examType: '常规',
    urgency: 'ROUTINE',
    orderTime: '2026-03-04T09:00:00',
    capturedAt: '2026-03-04T10:00:00',
    params: {
      FREQ: num('FREQ', '3.5', 3.5, 'MHz'),
      DEPTH: num('DEPTH', '12', 12, 'cm'),
      FRAME_RATE: num('FRAME_RATE', '25', 25, 'fps'),
      POSITION: text('POSITION', '右肝斜位'),
    },
    ...overrides,
  };
}

/** 由真实规则层跑出 RuleGateResult，避免手写夹具与实际字段口径漂移。 */
function ruleResultFor(input: RuleGateInput): RuleGateResult {
  return evaluateRuleGate(input);
}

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

let stub: OpenAiCompatibleStub | null = null;

afterEach(async () => {
  if (stub !== null) {
    await stub.close();
    stub = null;
  }
});

/**
 * 起真实 TCP 替身按脚本回放。第 0 次是判读、第 1 次是整改草稿——两条链路两种 schema。
 * 脚本给多了就停在最后一条，不静默改写调用方排好的次序。
 */
async function gatewayWith(
  replies: Array<{ content?: string; mode?: StubMode }>,
): Promise<ModelGateway> {
  const queue = [...replies];
  const at = (index: number) => queue[Math.min(index, queue.length - 1)]!;
  const created = await startOpenAiCompatibleStub({
    mode: (index) => at(index).mode ?? 'ok',
    content: (index) => at(index).content ?? judgeReply(),
  });
  stub = created;
  return new ModelGateway({
    config: configFor({
      MODEL_BASE_URL: created.baseUrl,
      MODEL_NAME: 'hospital-qwen',
      MODEL_API_KEY: 'test-only-key',
      MODEL_TIMEOUT_MS: '2000',
      MODEL_MAX_RETRIES: '0',
      MODEL_MAX_TOKENS: '512',
    }),
  });
}

function judgeReply(verdict = 'fail'): string {
  return JSON.stringify({
    verdict,
    confidence: 0.78,
    reasons: [{ code: 'GAIN_ABSENT', message: '增益未上报，无法确认是否落在档位区间' }],
    focus: '补齐缺失采集参数后重新采集',
  });
}

function remediationReply(): string {
  return JSON.stringify({
    summary: '补齐增益与标尺后重新采集',
    steps: [
      { order: 1, action: '按腹部档常规增益重新调节并确认已写入采集参数', expect: '看板「增益」不再显示缺失' },
    ],
    cautions: ['本条为模型草稿，须组长人工确认'],
  });
}

/** 未配置模型的网关配置：MODEL_* 全空，模拟院内没接推理服务的那条路。 */
const UNCONFIGURED = configFor({});

/* ── 场景 1：模型正常输出 ─────────────────────────────────────────────── */

describe('整改草稿 · 模型正常输出', () => {
  it('模型返回合规 JSON 时用模型草稿，不混入模板文案', async () => {
    const gateway = await gatewayWith([
      { content: judgeReply() },
      { content: remediationReply() },
    ]);

    const decision = await decideCapture({ input: missingTwoInput(), gateway });

    expect(decision.remediationOutcome).toBe('ok');
    expect(decision.remediation).not.toBeNull();
    expect(decision.remediation!.summary).toBe('补齐增益与标尺后重新采集');
    // 模板标记不得出现在模型出口上：出现即说明降级被当成正常结果报出去了。
    expect(JSON.stringify(decision.remediation)).not.toContain(TEMPLATE_MARKER);
    // 状态仍只能是待补/待审核，绝不因「整改建议拿到了」就放行。
    expect(decision.nextState).toBe('待补');
    expect(decision.nextState).not.toBe('已准入');
  });
});

/* ── 场景 2：模型这环挂掉 → 模板文案 ──────────────────────────────────── */

describe('整改草稿 · 模型降级时落到模板文案', () => {
  it('整改响应不是 JSON（schema_invalid）时仍给出可执行的下一步', async () => {
    const gateway = await gatewayWith([
      { content: judgeReply() },
      { mode: 'non_json' },
    ]);

    const decision = await decideCapture({ input: missingTwoInput(), gateway });

    expect(decision.remediationOutcome).toBe('schema_invalid');
    expect(decision.remediation).not.toBeNull();
    const remediation = decision.remediation!;
    expect(remediation.steps.length).toBeGreaterThan(0);
    // 缺的是增益与标尺，模板就得写这两件事，而不是泛泛一句「请完善采集」
    const joined = remediation.steps.map((s) => s.action).join('\n');
    expect(joined).toContain('增益');
    expect(joined).toContain('标尺');
    expect(remediation.summary).toContain('EX-2026-0001');
    expect(remediation.cautions[0]).toContain(TEMPLATE_MARKER);
  });

  it('模型端点整体不可达（unreachable）时也不留空白整改栏', async () => {
    const gateway = await gatewayWith([
      { mode: 'error_body' },
      { mode: 'error_body' },
    ]);

    const decision = await decideCapture({ input: missingTwoInput(), gateway });

    expect(decision.remediation).not.toBeNull();
    expect(decision.remediation!.cautions[0]).toContain(TEMPLATE_MARKER);
  });

  it('模型未配置时直接走模板，且如实记为 not_configured', async () => {
    const decision = await decideCapture({
      input: missingTwoInput(),
      gateway: new ModelGateway({ config: UNCONFIGURED }),
    });

    expect(decision.remediationOutcome).toBe('not_configured');
    expect(decision.modelOutcome).toBe('not_configured');
    expect(decision.remediation).not.toBeNull();
    expect(decision.remediation!.cautions[0]).toContain(TEMPLATE_MARKER);
    expect(decision.degraded).toBe(true);
  });
});

/* ── 场景 3：缺项集合驱动文案正确 ─────────────────────────────────────── */

describe('整改草稿 · 缺项集合驱动模板文案', () => {
  it('确实没有要整改的东西时返回 null（不硬凑噪声文案）', () => {
    const result = ruleResultFor({
      ...missingTwoInput(),
      params: {
        FREQ: num('FREQ', '3.5', 3.5, 'MHz'),
        DEPTH: num('DEPTH', '12', 12, 'cm'),
        GAIN: num('GAIN', '55', 55, 'dB'),
        FRAME_RATE: num('FRAME_RATE', '25', 25, 'fps'),
        SCALE: text('SCALE', 'A 段 5cm 间隔'),
        POSITION: text('POSITION', '右肝斜位'),
      },
    });
    expect(result.missing).toHaveLength(0);
    expect(templateRemediation(result)).toBeNull();
  });

  it('六个必填项各自都有一句能照做的动作，且按固定次序给出', () => {
    const result = ruleResultFor({
      ...missingTwoInput(),
      params: {},
      urgency: null,
    });
    // 必填 tag 全缺 + 危急级别缺：缺项数应当覆盖 required 表全集
    for (const tag of REQUIRED_ACQUISITION_TAGS) {
      expect(result.missing.some((m) => m.tag === tag)).toBe(true);
    }

    const remediation = templateRemediation(result)!;
    expect(remediation).not.toBeNull();
    const actions = remediation.steps.map((s) => s.action);
    // 必填项按 REQUIRED_ACQUISITION_TAGS 的次序排在前面，且不重复
    const tagOrder = REQUIRED_ACQUISITION_TAGS.map((tag) =>
      actions.findIndex((a) => a.includes(ACQUISITION_TAG_LABELS[tag])),
    );
    expect(tagOrder).toEqual([...tagOrder].sort((a, b) => a - b));
    for (const tag of REQUIRED_ACQUISITION_TAGS) {
      expect(actions.some((a) => a.includes(ACQUISITION_TAG_LABELS[tag]))).toBe(true);
    }
    // 每条都要有「做完怎么确认」，否则看板只是给人一句安慰
    for (const step of remediation.steps) {
      expect(step.expect.length).toBeGreaterThan(0);
      expect(step.order).toBeGreaterThan(0);
    }
    expect(remediation.steps.map((s) => s.order)).toEqual(
      remediation.steps.map((_, i) => i + 1),
    );
  });

  it('危急级别与时间类缺项各有专属话术，不落进泛化兜底', () => {
    const result = ruleResultFor({
      ...missingTwoInput(),
      params: {
        FREQ: num('FREQ', '3.5', 3.5, 'MHz'),
        DEPTH: num('DEPTH', '12', 12, 'cm'),
        GAIN: num('GAIN', '55', 55, 'dB'),
        FRAME_RATE: num('FRAME_RATE', '25', 25, 'fps'),
        SCALE: text('SCALE', 'A 段 5cm 间隔'),
        POSITION: text('POSITION', '右肝斜位'),
      },
      urgency: null,
      orderTime: null,
      capturedAt: null,
    });

    const remediation = templateRemediation(result)!;
    const joined = remediation.steps.map((s) => s.action).join('\n');
    expect(joined).toContain('危急级别');
    expect(joined).toContain('开单时间');
    expect(joined).toContain('采集时间');
  });

  it('取值非数值的缺项说清「查单位」，不是笼统重采', () => {
    const result = ruleResultFor({
      ...missingTwoInput(),
      params: {
        FREQ: num('FREQ', '3.5', 3.5, 'MHz'),
        DEPTH: text('DEPTH', '十二厘米'),
        GAIN: num('GAIN', '55', 55, 'dB'),
        FRAME_RATE: num('FRAME_RATE', '25', 25, 'fps'),
        SCALE: text('SCALE', ''),
        POSITION: text('POSITION', '右肝斜位'),
      },
    });

    const joined = templateRemediation(result)!.steps.map((s) => s.action).join('\n');
    expect(joined).toContain('单位');
    expect(joined).toContain('为空');
  });

  it('越界项带出档位区间与实测值，让技师知道调到哪儿', () => {
    const result = ruleResultFor({
      ...missingTwoInput(),
      params: {
        FREQ: num('FREQ', '9', 9, 'MHz'),
        DEPTH: num('DEPTH', '12', 12, 'cm'),
        GAIN: num('GAIN', '5', 5, 'dB'),
        FRAME_RATE: num('FRAME_RATE', '4', 4, 'fps'),
        SCALE: text('SCALE', 'A 段 5cm 间隔'),
        POSITION: text('POSITION', '右肝斜位'),
      },
    });

    const outOfRange = result.paramChecks.filter((p) => !p.inRange);
    expect(outOfRange.map((p) => p.tag)).toEqual(['FREQ', 'GAIN', 'FRAME_RATE']);
    const joined = templateRemediation(result)!.steps.map((s) => s.action).join('\n');
    for (const p of outOfRange) {
      expect(joined).toContain(String(p.raw));
      expect(joined).toContain(`${p.min}~${p.max}`);
      expect(joined).toContain(p.label);
    }
  });

  it('条目超过上限时截断到 6 条、注意事项截到 5 条，且截断在文案里说清楚', () => {
    // 标尺空值 + 体位缺 + 危急级别缺 + 开单时间缺 + 采集时间缺 = 5 条缺项，
    // 再加频率／增益／帧率三项越界 = 8 条草案，超出 6 条上限。
    const result = ruleResultFor({
      ...missingTwoInput(),
      orderTime: null,
      capturedAt: null,
      params: {
        FREQ: num('FREQ', '9', 9, 'MHz'),
        DEPTH: num('DEPTH', '16', 16, 'cm'),
        GAIN: num('GAIN', '5', 5, 'dB'),
        FRAME_RATE: num('FRAME_RATE', '4', 4, 'fps'),
        SCALE: text('SCALE', ''),
      },
      urgency: null,
    });

    const remediation = templateRemediation(result)!;
    expect(remediation.steps.length).toBe(MAX_TEMPLATE_STEPS);
    expect(remediation.cautions.length).toBeLessThanOrEqual(MAX_TEMPLATE_CAUTIONS);
    expect(remediation.summary).toContain('其余见缺项清单');
  });

  it('档位回退时把「档位口径请复核」写进注意事项，不替科室拍板', () => {
    const result = ruleResultFor({
      ...missingTwoInput(),
      bodyPart: '申请单未填写的罕见部位',
    });
    expect(result.tierFallback).toBe(true);

    const cautions = templateRemediation(result)!.cautions.join('\n');
    expect(cautions).toContain('档位');
    expect(cautions).toContain(TEMPLATE_MARKER);
  });
});