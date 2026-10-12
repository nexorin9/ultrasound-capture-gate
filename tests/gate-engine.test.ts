/**
 * 准入判定引擎测试（Task 8）。
 *
 * ══════════════════════════════════════════════════════════════════════
 *  【标注】**模型协议已实现 / 真实推理端点未实连**
 *   - 已实现：`decideCapture` 按 OpenAI 兼容的 `/chat/completions` 真实 HTTP
 *     形状调用模型（经 `ModelGateway`），本文件用真实 TCP 替身逐字核对
 *     请求与响应，验证的是契约而不是某一家模型的措辞。
 *   - 未实连：本轮**没有**对本院/院内推理服务的真实端点发起过调用。端点是否真支持
 *     `response_format.json_schema`、`max_tokens` 上限与 usage 字段口径，
 *     需部署方在联调时以真实端点复验。替身只存在于 tests/ 内，src/ 不感知替身。
 * ══════════════════════════════════════════════════════════════════════
 *
 * 四个必答场景（对应 task.json 步骤 4）：
 * 1. 组合缺陷命中——单看每项都在区间内，合起来是取景错误；
 * 2. 注释语义冲突命中——申请单部位与自由文本注释对不上；
 * 3. 正常采集通过——无缺项无判读提示；
 * 4. 无缺项仍进待审核——判定通过也**不**自动放行。
 *
 * 另外覆盖降级四态（未配置 / 超时 / 不可达 / 结构不合规）与状态机落库：
 * 模型失灵时结论必须可核对，且状态只落「待补 / 待审核」，永远不出现「已准入」。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig, type GateConfig } from '../src/config.js';
import { openDatabase, type Db } from '../src/db/index.js';
import { createCaptureRecord, attachExamNo } from '../src/domain/capture-record.js';
import { markCollecting, readState } from '../src/domain/state-machine.js';
import { ModelGateway } from '../src/gate/model-gateway.js';
import {
  applyGateDecision,
  createEngineGateway,
  decideCapture,
  engineCallSummary,
  judgeCaptureSync,
  postProcess,
  type GateDecision,
} from '../src/gate/engine.js';
import { listModelCallsForRecord } from '../src/audit/model-call-log.js';
import { evaluateRuleGate, type RuleGateInput } from '../src/gate/rules.js';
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

/** 一次「各项单看都合规」的腹部常规采集：6 个必填项齐全、值都落在腹部档区间内。 */
function completeInput(overrides: Partial<RuleGateInput> = {}): RuleGateInput {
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
      GAIN: num('GAIN', '55', 55, 'dB'),
      FRAME_RATE: num('FRAME_RATE', '25', 25, 'fps'),
      SCALE: text('SCALE', 'A 段 5cm 间隔'),
      POSITION: text('POSITION', '右肝斜位'),
    },
    ...overrides,
  };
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
 * 起一个真实 TCP 替身，把每次调用的响应按脚本回放。
 *
 * 回放走替身自己的 content 钩子而不是注入 fetch：判读与整改草稿是同一次会话里的
 * 两次真实 HTTP 往返，走真 socket 才顺带证明「第二次调用没有因为缓存被吞掉」。
 * 脚本给多了就停在最后一条——不静默改写调用方排好的次序。
 */
async function gatewayWith(
  replies: Array<{ content?: string; mode?: StubMode }>,
): Promise<ModelGateway> {
  const queue = [...replies];
  const at = (index: number) => queue[Math.min(index, queue.length - 1)]!;
  const created = await startOpenAiCompatibleStub({
    mode: (index) => at(index).mode ?? 'ok',
    content: (index) => at(index).content ?? judgeReply('pass', [], '采集项齐备，可提交审核'),
  });
  stub = created;
  const config = configFor({
    MODEL_BASE_URL: created.baseUrl,
    MODEL_NAME: 'hospital-qwen',
    MODEL_API_KEY: 'test-only-key',
    MODEL_TIMEOUT_MS: '2000',
    MODEL_MAX_RETRIES: '0',
    MODEL_MAX_TOKENS: '512',
  });
  return new ModelGateway({ config });
}

/**
 * 拼一份判读响应。
 *
 * `focus` 默认给非空串是**刻意的**：结构校验拒绝空字符串（"不能为空串"），模型真回一个
 * 空 focus 是 schema_invalid，不是「通过但没话说」。这里给默认值，是为了让「通过」这条路
 * 在协议层真的合法，而不是让降级分支替它兜底。
 */
function judgeReply(
  verdict: string,
  reasons: Array<{ code: string; message: string }>,
  focus = '按采集规范核对后可提交组长审核',
): string {
  return JSON.stringify({ verdict, confidence: 0.78, reasons, focus });
}

function remediationReply(summary = '把深度调回档位区间后重新采集'): string {
  return JSON.stringify({
    summary,
    steps: [{ order: 1, action: '调整探头深度后重采', expect: '深度落在腹部档区间内' }],
    cautions: ['不据此出具诊断结论'],
  });
}

/* ── 数据库夹具 ───────────────────────────────────────────────────────── */

let db: Db;
let seq = 0;

beforeEach(() => {
  db = openDatabase(loadConfig({}, { strict: false }), { path: ':memory:' });
  seq = 0;
});

/**
 * 造一条「真实的申请单 + 已绑定 + 采集中」的记录。
 *
 * 危急级别与开单时间不是凑数：`judgeCaptureSync` 的规则门禁要核时窗，
 * ORM 没带这两项时规则层会如实报缺项并把结论打成「待补」——那是正确行为，
 * 不是夹具该绕开的东西。所以夹具按真实 ORM 的样子给全，让「齐备」这条路真的走得通。
 * 检查号与采集时刻则模拟三键绑定那一步写回的行。
 */
function seedCollecting(examNo = `EX-2026-9${String(seq + 1).padStart(3, '0')}`): { recordId: number } {
  seq += 1;
  const record = createCaptureRecord(db, {
    accessionNo: `ACC-${seq}`,
    patientId: `P00012345${String(seq).padStart(2, '0')}`,
    examNo,
    bodyPart: '肝脏+胆囊',
    examType: '常规',
    urgency: 'ROUTINE',
    orderTime: '2026-03-04T09:00:00',
  });
  attachExamNo(db, { recordId: record.id, examNo, capturedAt: '2026-03-04T09:41:00' });
  markCollecting(db, { recordId: record.id, actor: 'test', detail: '测试起点' });
  return { recordId: record.id };
}

/* ── 场景 1：组合缺陷命中 ─────────────────────────────────────────────── */

describe('判定引擎 · 组合缺陷命中（单看每项在区间内）', () => {
  it('规则零缺项时，模型判出的跨字段组合缺陷仍能把结论打成阻断并落「待补」', () => {
    const input = completeInput();
    // 先确认规则层确实什么都没报——否则测的就不是「组合」这条路径了。
    const ruleOnly = evaluateRuleGate(input);
    expect(ruleOnly.missing).toHaveLength(0);
    expect(ruleOnly.hasBlocking).toBe(false);

    const decision = postProcess({
      ruleResult: ruleOnly,
      context: {
        recordKey: input.recordKey,
        bodyPart: input.bodyPart,
        examType: input.examType,
        urgency: input.urgency,
        orderTime: input.orderTime,
        params: input.params,
      },
      judge: {
        verdict: 'fail',
        confidence: 0.81,
        reasons: [
          {
            code: 'COMBO_DEPTH_FRAME_MISMATCH',
            message: '深度 12cm 配帧率 25fps，符合腹部深部取景，但申请单是甲状腺浅表档，组合不成立',
          },
        ],
        focus: '核对申请部位与实际取景是否一致',
      },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    expect(decision.severity).toBe('blocking');
    expect(decision.nextState).toBe('待补');
    expect(decision.missing).toHaveLength(0); // 组合缺陷不是缺项
    expect(decision.combinationFindings).toHaveLength(1);
    expect(decision.combinationFindings[0]!.lane).toBe('combination');
    expect(decision.combinationFindings[0]!.source).toBe('model');
    expect(decision.degraded).toBe(false);
    expect(decision.summary).toContain('组合判读不通过');
  });

  it('模型把规则已报的缺项再叙述一遍时只留一条，不在看板上重复出列', () => {
    const input = completeInput({ params: { ...completeInput().params, GAIN: undefined } });
    const ruleResult = evaluateRuleGate(input);
    expect(ruleResult.missing.map((m) => m.code)).toContain('RULE_MISSING_TAG');

    const decision = postProcess({
      ruleResult,
      context: {
        recordKey: input.recordKey,
        bodyPart: input.bodyPart,
        examType: input.examType,
        urgency: input.urgency,
        orderTime: input.orderTime,
        params: input.params,
      },
      judge: {
        verdict: 'fail',
        confidence: 0.9,
        reasons: [{ code: 'RULE_MISSING_TAG', message: '增益没有上报' }],
        focus: '补录增益',
      },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    expect(decision.missing.filter((f) => f.code === 'RULE_MISSING_TAG')).toHaveLength(1);
    expect(decision.missing[0]!.source).toBe('rule');
  });
});

/* ── 场景 2：注释语义冲突命中 ─────────────────────────────────────────── */

describe('判定引擎 · 注释语义冲突命中', () => {
  it('自由文本注释与申请部位语义冲突时归注释泳道，且不自行判定为诊断结论', () => {
    const input = completeInput({
      bodyPart: '甲状腺',
      params: { ...completeInput().params, POSITION: text('POSITION', '肝下缘可见') },
    });
    const ruleResult = evaluateRuleGate(input);

    const decision = postProcess({
      ruleResult,
      context: {
        recordKey: input.recordKey,
        bodyPart: input.bodyPart,
        examType: input.examType,
        urgency: input.urgency,
        orderTime: input.orderTime,
        params: input.params,
      },
      judge: {
        verdict: 'fail',
        confidence: 0.86,
        reasons: [
          {
            code: 'ANNOTATION_BODY_PART_CONFLICT',
            message: '申请单部位为甲状腺，体位注释写「肝下缘可见」，注释与部位语义冲突',
          },
        ],
        focus: '请技师确认本次实际检查部位',
      },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    expect(decision.annotationFindings).toHaveLength(1);
    expect(decision.annotationFindings[0]!.lane).toBe('annotation');
    expect(decision.annotationFindings[0]!.severity).toBe('blocking');
    expect(decision.combinationFindings).toHaveLength(0);
    expect(decision.nextState).toBe('待补');
    // 冲突结论只能落到「请人确认」，不得升级为诊断/治疗建议
    expect(decision.annotationFindings[0]!.message).toContain('语义冲突');
  });

  it('注释一致时只给不阻断提示，结论仍进待审核', () => {
    const ruleResult = evaluateRuleGate(completeInput());
    const decision = postProcess({
      ruleResult,
      context: {
        recordKey: 'EX-2026-0001',
        bodyPart: '肝脏+胆囊',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: '2026-03-04T09:00:00',
        params: completeInput().params,
      },
      judge: {
        verdict: 'hold',
        confidence: 0.66,
        reasons: [{ code: 'ANNOTATION_SCALE_UNCLEAR', message: '标尺注释写「A 段 5cm 间隔」，未写明标尺档位' }],
        focus: '补一句标尺说明',
      },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    expect(decision.annotationFindings).toHaveLength(1);
    expect(decision.annotationFindings[0]!.severity).toBe('advisory');
    expect(decision.severity).toBe('advisory');
    expect(decision.nextState).toBe('待审核');
  });
});

/* ── 场景 3：正常采集通过 ─────────────────────────────────────────────── */

describe('判定引擎 · 正常采集通过', () => {
  it('缺项齐备、判读 pass 时结论为 clear，且 needHumanReview 恒为真', () => {
    const input = completeInput();
    const decision = postProcess({
      ruleResult: evaluateRuleGate(input),
      context: {
        recordKey: input.recordKey,
        bodyPart: input.bodyPart,
        examType: input.examType,
        urgency: input.urgency,
        orderTime: input.orderTime,
        params: input.params,
      },
      judge: { verdict: 'pass', confidence: 0.93, reasons: [], focus: '' },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    expect(decision.severity).toBe('clear');
    expect(decision.nextState).toBe('待审核');
    expect(decision.needHumanReview).toBe(true);
    expect(decision.missing).toHaveLength(0);
    expect(decision.combinationFindings).toHaveLength(0);
    expect(decision.annotationFindings).toHaveLength(0);
    expect(decision.summary).toBe('缺项齐备且无判读提示，转组长审核');
  });

  // 下面两条按 **Task 31 之后**的调用次序记账：判读 → 一致性复判（放行参考路径上
  // 必定发生，缺省 2 次）→ 有缺陷时再取整改草稿。整改草稿仍只在「有缺项/有组合缺陷」
  // 时才取，一次干净采集不会为它多花一次往返。
  it('齐备时不额外调用整改接口——不为一次干净采集多花一次模型往返', async () => {
    const gateway = await gatewayWith([
      { content: judgeReply('pass', []) },
      { content: judgeReply('pass', []) },
    ]);
    const decision = await decideCapture({ input: completeInput(), gateway });
    expect(stub!.requestCount()).toBe(2); // 判读 + 一致性复判，没要整改草稿
    expect(decision.stability?.status).toBe('stable');
    expect(decision.remediation).toBeNull();
    expect(decision.nextState).toBe('待审核');
  });

  it('有组合缺陷时才会顺带取整改草稿，挂进 GateDecision', async () => {
    const comboReason = [
      { code: 'COMBO_DEPTH_SCALE_MISMATCH', message: '深度与标尺刻度对不上' },
    ];
    const gateway = await gatewayWith([
      { content: judgeReply('fail', comboReason) },
      // 一致性复判给同一份结论：判读没在抖，不该因为多判一次就凭空长出「不稳定」
      { content: judgeReply('fail', comboReason) },
      { content: remediationReply('先把标尺刻度对齐档位后重采') },
    ]);
    const decision = await decideCapture({ input: completeInput(), gateway });

    expect(stub!.requestCount()).toBe(3); // 判读 + 一致性复判 + 整改草稿
    expect(decision.stability?.status).toBe('stable');
    expect(decision.remediation).not.toBeNull();
    expect(decision.remediation!.summary).toContain('标尺刻度');
    expect(decision.remediation!.steps[0]!.order).toBe(1);
    expect(decision.nextState).toBe('待补');
  });
});

/* ── 场景 4：无缺项仍进待审核 ─────────────────────────────────────────── */

describe('判定引擎 · 无缺项仍进待审核（不自动放行）', () => {
  it('nextState 的类型与取值里根本没有「已准入」', () => {
    const decision = postProcess({
      ruleResult: evaluateRuleGate(completeInput()),
      context: {
        recordKey: 'EX-2026-0001',
        bodyPart: '肝脏+胆囊',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: '2026-03-04T09:00:00',
        params: completeInput().params,
      },
      judge: { verdict: 'pass', confidence: 0.99, reasons: [], focus: '' },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });
    expect(['待补', '待审核']).toContain(decision.nextState);
    expect(decision.nextState).not.toBe('已准入');
  });

  it('落库：判定通过只把记录推进到「待审核」，状态仍在审核队列里', () => {
    const { recordId } = seedCollecting();
    expect(readState(db, recordId)).toBe('采集中');

    const decision = postProcess({
      ruleResult: evaluateRuleGate(completeInput()),
      context: {
        recordKey: 'EX-2026-0001',
        bodyPart: '肝脏+胆囊',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: '2026-03-04T09:00:00',
        params: completeInput().params,
      },
      judge: { verdict: 'pass', confidence: 0.95, reasons: [], focus: '' },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    const outcome = applyGateDecision(db, decision, { recordId, actor: 'gate-engine' });
    expect(outcome.applied).toBe(true);
    expect(readState(db, recordId)).toBe('待审核');
  });

  it('落库：有缺项时推进到「待补」，并在审计里留下结论摘要', () => {
    const { recordId } = seedCollecting();
    const input = completeInput({ params: { ...completeInput().params, FRAME_RATE: undefined } });
    const decision = postProcess({
      ruleResult: evaluateRuleGate(input),
      context: {
        recordKey: input.recordKey,
        bodyPart: input.bodyPart,
        examType: input.examType,
        urgency: input.urgency,
        orderTime: input.orderTime,
        params: input.params,
      },
      judge: null,
      modelOutcome: 'skipped',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    expect(decision.nextState).toBe('待补');
    applyGateDecision(db, decision, { recordId, actor: 'gate-engine' });
    expect(readState(db, recordId)).toBe('待补');
  });

  it('重复判定时不重复迁移，也不把已推进的状态倒回去', () => {
    const { recordId } = seedCollecting();
    const decision = postProcess({
      ruleResult: evaluateRuleGate(completeInput()),
      context: {
        recordKey: 'EX-2026-0001',
        bodyPart: '肝脏+胆囊',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: '2026-03-04T09:00:00',
        params: completeInput().params,
      },
      judge: { verdict: 'pass', confidence: 0.9, reasons: [], focus: '' },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    const first = applyGateDecision(db, decision, { recordId, actor: 'gate-engine' });
    expect(first.applied).toBe(true);
    const second = applyGateDecision(db, decision, { recordId, actor: 'gate-engine' });
    expect(second.applied).toBe(false);
    expect(readState(db, recordId)).toBe('待审核');
  });

  it('伪造一张把 nextState 写成「已准入」的结论，落库时运行期也会挡下来', () => {
    const { recordId } = seedCollecting();
    const base = postProcess({
      ruleResult: evaluateRuleGate(completeInput()),
      context: {
        recordKey: 'EX-2026-0001',
        bodyPart: '肝脏+胆囊',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: '2026-03-04T09:00:00',
        params: completeInput().params,
      },
      judge: { verdict: 'pass', confidence: 0.99, reasons: [], focus: '' },
      modelOutcome: 'ok',
      remediation: null,
      remediationOutcome: 'skipped',
    });
    const forged = { ...base, nextState: '已准入' } as unknown as GateDecision;

    expect(() => applyGateDecision(db, forged, { recordId, actor: 'gate-engine' })).toThrow(
      /GATE_AUTO_APPROVE_BLOCKED/,
    );
    expect(readState(db, recordId)).toBe('采集中');
  });
});

/* ── 降级：模型不可达 / 超时 / 结构不合规 ────────────────────────────── */

describe('判定引擎 · 降级路径（一律进待审核，不静默放行）', () => {
  const degradedCases: Array<{ outcome: EngineOutcome; model: 'not_configured' | 'timeout' | 'unreachable' | 'schema_invalid' }> = [
    { outcome: 'skipped', model: 'not_configured' },
    { outcome: 'timeout', model: 'timeout' },
    { outcome: 'unreachable', model: 'unreachable' },
    { outcome: 'schema_invalid', model: 'schema_invalid' },
  ];

  for (const { outcome, model } of degradedCases) {
    it(`${model}：降级留痕（可核对），结论按逐项缺项提示处理，且不落阻断`, () => {
      const decision = postProcess({
        ruleResult: evaluateRuleGate(completeInput()),
        context: {
          recordKey: 'EX-2026-0001',
          bodyPart: '肝脏+胆囊',
          examType: '常规',
          urgency: 'ROUTINE',
          orderTime: '2026-03-04T09:00:00',
          params: completeInput().params,
        },
        // 模型这轮没给出结论：judge 必须是 null，不能拿半截草稿当依据
        judge: null,
        modelOutcome: outcome,
        remediation: null,
        remediationOutcome: 'skipped',
      });

      expect(decision.degraded).toBe(true);
      expect(decision.modelOutcome).toBe(outcome);
      expect(decision.severity).not.toBe('blocking');
      expect(decision.nextState).toBe('待审核');
      expect(decision.needHumanReview).toBe(true);
      const degraded = decision.combinationFindings.find((f) => f.code === 'GATE_MODEL_DEGRADED');
      expect(degraded).toBeDefined();
      expect(degraded!.source).toBe('degraded');
      expect(degraded!.severity).toBe('advisory');
    });
  }

  it('降级时即便拿到半截判读也不作数：fail 不再把结论打成阻断', () => {
    const decision = postProcess({
      ruleResult: evaluateRuleGate(completeInput()),
      context: {
        recordKey: 'EX-2026-0001',
        bodyPart: '肝脏+胆囊',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: '2026-03-04T09:00:00',
        params: completeInput().params,
      },
      judge: {
        verdict: 'fail',
        confidence: 0.4,
        reasons: [{ code: 'COMBO_UNVERIFIABLE', message: '组合无法确认' }],
        focus: '',
      },
      modelOutcome: 'timeout',
      remediation: null,
      remediationOutcome: 'skipped',
    });

    expect(decision.severity).not.toBe('blocking');
    expect(decision.nextState).toBe('待审核');
    expect(decision.combinationFindings.every((f) => f.severity === 'advisory')).toBe(true);
  });

  it('规则层本身有阻断时，模型降级不改变「待补」结论', () => {
    const input = completeInput({ params: { ...completeInput().params, GAIN: undefined } });
    const decision = postProcess({
      ruleResult: evaluateRuleGate(input),
      context: {
        recordKey: input.recordKey,
        bodyPart: input.bodyPart,
        examType: input.examType,
        urgency: input.urgency,
        orderTime: input.orderTime,
        params: input.params,
      },
      judge: null,
      modelOutcome: 'unreachable',
      remediation: null,
      remediationOutcome: 'skipped',
    });
    expect(decision.degraded).toBe(true);
    expect(decision.nextState).toBe('待补');
  });
});

type EngineOutcome = 'ok' | 'not_configured' | 'timeout' | 'unreachable' | 'schema_invalid' | 'skipped';

/* ── 审计归属：模型调用必须挂到本条采集记录（Task 26 交接项） ─────────── */

describe('判定引擎 · 模型调用元数据落审计', () => {
  it('经 createEngineGateway 跑判读后，该次调用的元数据挂在记录上', async () => {
    const { recordId } = seedCollecting();
    const created = await startOpenAiCompatibleStub({
      content: () => judgeReply('pass', []),
    });
    stub = created;

    const gateway = createEngineGateway({
      config: configFor({
        MODEL_BASE_URL: created.baseUrl,
        MODEL_NAME: 'hospital-qwen',
        MODEL_API_KEY: 'test-only-key',
        MODEL_TIMEOUT_MS: '2000',
        MODEL_MAX_RETRIES: '0',
      }),
      db,
      recordId,
    });

    const decision = await decideCapture({ input: completeInput(), gateway });
    expect(decision.nextState).toBe('待审核');

    const rows = listModelCallsForRecord(db, recordId);
    // 两次调用都要挂到本条记录上：判读 1 次 + 一致性复判 1 次（Task 31）。
    // 复判漏记等于飞检时查不到「这条结论判了几遍」，所以这里逐行核对归属。
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.templateId)).toEqual(['judge_capture', 'judge_capture']);
    expect(rows.map((r) => r.outcome)).toEqual(['ok', 'ok']);
    expect(rows.every((r) => r.recordId === recordId)).toBe(true);
  });

  it('判定失败（模型超时）同样留痕：降级也必须可核对', async () => {
    const { recordId } = seedCollecting();
    const created = await startOpenAiCompatibleStub({ mode: () => 'slow', delayMs: 5_000 });
    stub = created;

    const gateway = createEngineGateway({
      config: configFor({
        MODEL_BASE_URL: created.baseUrl,
        MODEL_NAME: 'hospital-qwen',
        MODEL_API_KEY: 'test-only-key',
        MODEL_TIMEOUT_MS: '200',
        MODEL_MAX_RETRIES: '0',
      }),
      db,
      recordId,
    });

    const decision = await decideCapture({ input: completeInput(), gateway });
    expect(decision.degraded).toBe(true);
    expect(decision.nextState).toBe('待审核');

    // 降级不是「没调过模型」：判读超时后引擎仍按待补路径走了一次整改建议，
    // 两次外发都必须留痕，且都要如实记成 timeout。
    const rows = listModelCallsForRecord(db, recordId);
    expect(rows.map((r) => r.templateId)).toEqual(['judge_capture', 'suggest_remediation']);
    expect(rows.every((r) => r.outcome === 'timeout')).toBe(true);
    expect(rows.every((r) => r.recordId === recordId)).toBe(true);
  });

  it('审计落库失败不打断判定：结论照出，只走 onError 出口', async () => {
    const created = await startOpenAiCompatibleStub({
      content: () => judgeReply('pass', []),
    });
    stub = created;
    const seen: unknown[] = [];

    const gateway = createEngineGateway({
      config: configFor({
        MODEL_BASE_URL: created.baseUrl,
        MODEL_NAME: 'hospital-qwen',
        MODEL_API_KEY: 'test-only-key',
        MODEL_TIMEOUT_MS: '2000',
        MODEL_MAX_RETRIES: '0',
      }),
      db: null as never, // 故意给坏库，逼 sink 走异常分支
      recordId: null,
      onError: (err) => seen.push(err),
    });

    const decision = await decideCapture({ input: completeInput(), gateway });
    expect(decision.nextState).toBe('待审核');
    expect(seen.length).toBeGreaterThan(0);
  });

  it('engineCallSummary 只给口径与 request_id，不带 prompt 原文与患者字段', () => {
    const text = engineCallSummary({
      requestId: 'req-abc',
      outcome: 'ok',
      attempts: 1,
      templateId: 'judge_capture',
      promptVersion: '2026.10.1',
      schemaVersion: '1',
      detail: null,
    } as never);
    expect(text).toContain('judge_capture');
    expect(text).toContain('req-abc');
    expect(text).not.toMatch(/患者|patient|P\d{6,}/i);
  });
});

/* ── 同步入口：给入站分派的 judgment 钩子用 ──────────────────────────── */

describe('判定引擎 · 同步入口（不等模型也能落状态）', () => {
  it('同步跑规则门禁：缺项 → 待补', () => {
    const { recordId } = seedCollecting();
    const decision = judgeCaptureSync({
      db,
      recordId,
      examNo: 'EX-2026-0002',
      params: {
        FREQ: num('FREQ', '3.5', 3.5, 'MHz'),
        DEPTH: num('DEPTH', '12', 12, 'cm'),
        // 增益、帧率、标尺、体位全缺
      },
    });
    expect(decision.modelOutcome).toBe('skipped');
    expect(decision.nextState).toBe('待补');
    expect(readState(db, recordId)).toBe('待补');
  });

  it('同步跑规则门禁：六项齐备 → 待审核，绝不停在采集中也不越过审核', () => {
    const { recordId } = seedCollecting();
    const decision = judgeCaptureSync({
      db,
      recordId,
      examNo: 'EX-2026-0003',
      params: completeInput().params,
    });
    expect(decision.severity).not.toBe('blocking');
    expect(decision.nextState).toBe('待审核');
    expect(readState(db, recordId)).toBe('待审核');
  });
});
