/**
 * 看板详情抽屉验收（`/records/:id`）。
 *
 * 与 `tests/board-view.test.ts` 同一套测法：真实内存 sqlite + 真实 DAO + 真实 HTTP，
 * 对 `renderRecordDetailPage` 出的 HTML 字符串逐项断言。页面是服务端渲染的字符串，
 * 没有 jsdom 也能测「超界那行到底标没标」「没判读时是不是明说了」。
 *
 * 只断言**产品纪律**，不锁死样式：
 * - 区间必须来自 `effectiveRange()` 复算，不是页面临编的数；
 * - 实测值只在入站报文真回传过的时候显示，否则一律「（未回传）」，**不填占位数值**；
 * - 模型没指明触发字段的结论单列一区，不混进「已核过」的依据里；
 * - 页面只出掩码患者标识。
 *
 * 测试里刻意**用基线表算出越界值**而不是写死一个数字：档位或容差一改，
 * 写死的数字会悄悄变成「区间内」，那条超界断言就废了。
 */

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import express from 'express';
import { loadConfig } from '../src/config.js';
import { GateDao } from '../src/db/dao.js';
import { openDatabase, type Db } from '../src/db/index.js';
import type { CaptureState } from '../src/db/schema.js';
import { createCaptureRecord } from '../src/domain/capture-record.js';
import { markPendingReview } from '../src/domain/state-machine.js';
import { createBoardRouter } from '../src/web/ui/board-app.js';
import { recordModelCall } from '../src/audit/model-call-log.js';
import { ACQUISITION_TAG_LABELS } from '../src/inbound/parsers/types.js';
import { defaultCalibrationTable, effectiveRange, resolveTier, type CalibrationTable, type NumericTag } from '../src/gate/calibration.js';
import type { ModelCallMeta } from '../src/gate/model-gateway.js';

const config = loadConfig({}, { strict: false });

let db: Db;
let dao: GateDao;
let seq = 0;
let server: Server;
let baseUrl = '';

const table: CalibrationTable = defaultCalibrationTable();

/** 与播种记录的部位/类型一致，才能算出抽屉里复算用的那一档。 */
const SEED_BODY_PART = '甲状腺';
const SEED_EXAM_TYPE = '超声';

function rangeOf(tag: NumericTag): { min: number; max: number; unit: string } {
  const tier = resolveTier(table, SEED_BODY_PART, SEED_EXAM_TYPE);
  const r = effectiveRange(table, tier.tier, tag);
  return { min: r.min, max: r.max, unit: r.unit };
}

/** 越界值：取上限再加 1（带单位），矩阵按数值比较，落在区间外。 */
function outOfRangeText(tag: NumericTag): string {
  const r = rangeOf(tag);
  return `${r.max + 1}${r.unit}`;
}

/** 区间内值：取上下限中点，保证任何档位下都判 in-range。 */
function inRangeText(tag: NumericTag): string {
  const r = rangeOf(tag);
  return `${(r.min + r.max) / 2}${r.unit}`;
}

beforeEach(async () => {
  db = openDatabase(config, { path: ':memory:' });
  dao = GateDao.open(db);
  seq = 0;
  const app = express();
  app.use('/api', express.json());
  app.use('/', createBoardRouter({ dao, now: () => new Date('2026-10-12T08:30:00.000Z') }));
  server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  db.close();
});

/** 与 `tests/board-view.test.ts` 同款播种：建记录后用一条 UPDATE 直接落状态。 */
function seed(status: CaptureState, patientIdSuffix = '001'): number {
  seq += 1;
  const record = createCaptureRecord(db, {
    accessionNo: `ACC-${String(seq).padStart(3, '0')}`,
    patientId: `P0001234${patientIdSuffix}`,
    bodyPart: SEED_BODY_PART,
    examType: SEED_EXAM_TYPE,
    urgency: '普通',
  });
  db.prepare('UPDATE capture_record SET status = ? WHERE id = ?').run(status, record.id);
  return record.id;
}

async function fetchDetail(recordId: number): Promise<{ status: number; body: string }> {
  const res = await fetch(`${baseUrl}/records/${recordId}`);
  return { status: res.status, body: await res.text() };
}

function callMeta(overrides: Partial<ModelCallMeta> = {}): ModelCallMeta {
  return {
    requestId: 'req-00000001-abcd',
    model: 'local-judge',
    latencyMs: 812,
    tokensIn: 640,
    tokensOut: 96,
    outcome: 'ok',
    attempts: 1,
    templateId: 'judge_capture',
    promptVersion: 'judge_capture@v3',
    schemaVersion: 'gate_decision@v2',
    detail: null,
    ...overrides,
  };
}

describe('详情抽屉：有判读时', () => {
  it('矩阵按档位复算区间，超界与缺项分别高亮，实测没回传就写没回传', async () => {
    const id = seed('待审核');
    const freqOut = outOfRangeText('FREQ');
    const depthIn = inRangeText('DEPTH');
    dao.decisions.insert({
      recordId: id,
      missing: [
        {
          code: 'RULE_MISSING_TAG',
          tag: 'POSITION',
          label: ACQUISITION_TAG_LABELS.POSITION,
          message: '缺体位注释：本次采集参数里没有 POSITION 这一项',
          severity: 'blocking',
        },
      ],
      combination: [
        {
          code: 'MODEL_PARAM_COMBO',
          label: '深度与标尺组合异常',
          message: '深度与标尺档位不匹配',
          severity: 'advisory',
          source: 'model',
          evidence: [
            { field: ACQUISITION_TAG_LABELS.FREQ, value: freqOut, expected: `≤ ${rangeOf('FREQ').max}${rangeOf('FREQ').unit}`, source: 'model' },
            { field: ACQUISITION_TAG_LABELS.DEPTH, value: depthIn, expected: '按档位区间', source: 'model' },
          ],
        },
      ],
      remediation: {
        summary: '补录体位注释后重提',
        steps: [{ order: 1, action: '在采集端补录体位注释', expect: '队列缺项里该项消失' }],
        cautions: [],
      },
      severity: '阻断',
      degraded: true,
      degradeReason: 'MODEL_UNREACHABLE',
      needHumanReview: true,
    });

    const { status, body } = await fetchDetail(id);
    expect(status).toBe(200);
    expect(body).toContain('<!doctype html>');
    expect(body).toContain('data-view="record-detail"');

    // 档位与基线来源写在矩阵上方，区间是复算来的。取什么档由基线表决定，
    // 这里照着 `resolveTier()` 的实际结果断言，不预设「甲状腺一定落在某一档」。
    const resolution = resolveTier(table, SEED_BODY_PART, SEED_EXAM_TYPE);
    expect(body).toContain(`data-tier="${resolution.tier}" data-fallback="${resolution.fallback}"`);
    expect(body).toContain(`基线来源：${table.source}`);

    // 超界：模型判读给的实测值高于区间上限，整行高亮
    expect(body).toContain('<tr class="row row-out" data-tag="FREQ" data-state="out-of-range" data-in-range="false">');
    expect(body).toContain('超出档位区间');
    // 区间内：不当作问题
    expect(body).toContain('<tr class="row" data-tag="DEPTH" data-state="in-range" data-in-range="true">');
    expect(body).toContain('区间内');
    // 缺项：规则层报上来的 tag，整行标缺，且没有实测就不给区间判定
    expect(body).toContain('<tr class="row row-missing" data-tag="POSITION" data-state="missing" data-in-range="null">');
    expect(body).toContain('缺项');

    // 实测值没回传的那几项：统一写「（未回传）」，依据来源写「（无实测依据）」，
    // 状态写「未回传」而不是「已回传」——这一格此刻没有依据，说成已回传就是编事实
    expect(body).toContain('（未回传）');
    expect(body).toContain('（无实测依据）');
    expect(body).toContain('>未回传<');
    expect(body).toContain('实测值只在入站报文真正回传时显示');
    // 缺项只统计规则层真报上来的那一项，没回传的不算缺项
    expect(body).toContain(`共 ${6} 项必填：超界 1 项、缺项 1 项。`);
  });

  it('判读理由区分规则层缺项与模型组合结论，并带上触发字段', async () => {
    const id = seed('待审核');
    const depthIn = inRangeText('DEPTH');
    dao.decisions.insert({
      recordId: id,
      missing: [
        {
          code: 'RULE_MISSING_TAG',
          tag: 'GAIN',
          label: ACQUISITION_TAG_LABELS.GAIN,
          message: '缺增益：本次采集参数里没有 GAIN 这一项',
          severity: 'blocking',
        },
      ],
      combination: [
        {
          code: 'MODEL_PARAM_COMBO',
          label: '深度与标尺组合异常',
          message: '深度与标尺档位不匹配',
          severity: 'advisory',
          source: 'model',
          evidence: [{ field: ACQUISITION_TAG_LABELS.DEPTH, value: depthIn, expected: '按档位区间', source: 'model' }],
        },
      ],
      remediation: {
        summary: '补录增益后重提',
        steps: [{ order: 1, action: '在采集端补录增益', expect: '队列缺项里该项消失' }],
        cautions: [],
      },
      severity: '阻断',
      degraded: false,
      degradeReason: null,
    });

    const { body } = await fetchDetail(id);
    expect(body).toContain('规则层缺项');
    expect(body).toContain('模型组合结论');
    expect(body).toContain('data-code="RULE_MISSING_TAG" data-source="rule"');
    expect(body).toContain('缺增益：本次采集参数里没有 GAIN 这一项');
    expect(body).toContain('data-code="MODEL_PARAM_COMBO" data-source="model"');
    // 触发字段来自模型给出的依据，不替它编
    expect(body).toContain(`<span class="f">${ACQUISITION_TAG_LABELS.DEPTH}</span>：${depthIn}`);
    expect(body).toContain('模型判读');
    // 整改草稿带验收句，并写明不含诊断建议
    expect(body).toContain('补录增益后重提');
    expect(body).toContain('在采集端补录增益（验收：队列缺项里该项消失）');
    expect(body).toContain('整改草稿仅供补录操作参考，不含诊断或治疗建议');
  });

  it('降级标记与调用链元数据同屏展示，元数据里不出现凭据', async () => {
    const id = seed('待审核');
    dao.decisions.insert({
      recordId: id,
      missing: [],
      combination: [
        {
          code: 'MODEL_PARAM_COMBO',
          label: '深度与标尺组合异常',
          message: '深度与标尺档位不匹配',
          severity: 'advisory',
          source: 'model',
          evidence: [{ field: ACQUISITION_TAG_LABELS.DEPTH, value: inRangeText('DEPTH'), expected: '按档位区间', source: 'model' }],
        },
      ],
      remediation: { summary: '人工复核后放行或补录', steps: [], cautions: [] },
      severity: '提示',
      degraded: true,
      degradeReason: 'MODEL_UNREACHABLE',
      needHumanReview: true,
    });
    recordModelCall(db, { meta: callMeta({ outcome: 'unreachable', detail: '模型端点连接超时' }), recordId: id });
    recordModelCall(db, { meta: callMeta({ requestId: 'req-00000002-bcde', templateId: 'suggest_remediation', outcome: 'ok' }), recordId: id });

    const { body } = await fetchDetail(id);
    // 降级徽标：与导出、首屏复用同一句措辞，不另编
    expect(body).toContain('data-degrade="true"');
    expect(body).toContain('模型未参与判定');
    expect(body).toContain('本次判定未获模型交叉印证，请以参数矩阵为准人工判断');
    // 调用链汇总 + 明细都在同一屏
    expect(body).toContain('模型调用');
    expect(body).toContain('2 次');
    expect(body).toContain('class="callchain"');
    expect(body).toContain('采集判读');
    expect(body).toContain('整改建议');
    expect(body).toContain('提示词版本');
    expect(body).toContain('judge_capture@v3');
    expect(body).toContain('调用链只记录模型调用的可审计元数据，不含提示词原文与任何凭据');
    expect(body).not.toContain('sk-');
  });

  it('记录不存在时出提示页，不抛 500', async () => {
    const res = await fetch(`${baseUrl}/records/999999`);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain('data-view="record-missing"');
    expect(body).toContain('data-missing-record="true"');
    expect(body).toContain('该记录不存在或已被清理，请回到看板重新选择一条。');
  });

  it('出参只有掩码患者标识，明文患者号不出现在详情页', async () => {
    const id = seed('待补', '777');
    const { body } = await fetchDetail(id);
    expect(body).toContain('患者标识仅掩码，明文不出接口');
    expect(body).not.toContain('P0001234777');
    expect(body).toMatch(/P0\*+77/);
    expect(body).not.toMatch(/P0001/);
  });
});

describe('详情抽屉：无判读记录（降级）时', () => {
  it('矩阵照出、理由区明说没有结论，不画一条空理由让人以为判过了', async () => {
    const id = seed('待补');
    // 刻意不写 gate_decision：模拟刚下达还没判、或判定落库失败
    const { status, body } = await fetchDetail(id);
    expect(status).toBe(200);
    expect(body).toContain('data-view="record-detail"');

    // 区间是真依据，照样出；实测没回传就诚实写没回传
    expect(body).toContain('<table class="matrix">');
    expect(body).toContain('（未回传）');
    expect(body).toContain(`共 ${6} 项必填：超界 0 项、缺项 0 项。`);

    // 「没有判读」必须写在页面上，而不是只留一块空白
    expect(body).toContain('data-no-decision="true"');
    expect(body).toContain('本条记录还没有判读结论：下方的实测值列与判读理由暂无可核对内容，请等判定落库后再据此核对，或直接联系技师补录。');
    expect(body).not.toContain('规则层缺项');
    expect(body).not.toContain('模型组合结论');

    // 调用链明说结论全部来自规则引擎
    expect(body).toContain('本条记录没有模型调用记录：结论全部来自规则引擎');
    expect(body).toContain('data-degrade="false"');

    // 审计带建单那一条（不是空白页）；入站为空时给的是说明，不是空白表格
    expect(body).toContain('下达建单');
    expect(body).toContain('本条记录暂无入站报文记录。');
  });

  it('只有降级原因、没有模型组合结论时，降级徽标照出且不编触发字段', async () => {
    const id = seed('待补');
    dao.decisions.insert({
      recordId: id,
      missing: [],
      // 结论没带依据：模型自己也没说清触发什么字段
      combination: [{ code: 'MODEL_PARAM_COMBO', label: '组合异常', message: '模型未指明触发字段', severity: 'advisory', source: 'model' }],
      remediation: [],
      severity: '提示',
      degraded: true,
      degradeReason: 'MODEL_SCHEMA_INVALID',
      needHumanReview: true,
    });

    const { body } = await fetchDetail(id);
    expect(body).toContain('data-degrade="true"');
    expect(body).toContain('模型未指明字段');
    expect(body).toContain('下列结论没有带出触发字段，不能当作已核过的事实采信，请人工复核。');
    // 没有依据就没有依据行，页面不替它补字段名
    expect(body).not.toContain('<ul class="evidence">');
  });
});

describe('详情抽屉：注释一致性', () => {
  /** 按 `applyGateDecision` 的形状把注释泳道写进审计明细。 */
  function annotationAudit(recordId: number, annotation: unknown[]): void {
    markPendingReview(db, {
      recordId,
      actor: '判定引擎',
      detail: { annotation, severity: '阻断', degraded: false, needHumanReview: true },
    });
  }

  it('带出原因码、语义档位与判读当时摘出的命中片段，并明说原文不落库', async () => {
    const id = seed('采集中');
    annotationAudit(id, [
      {
        code: 'ANNOTATION_RULE_CONFLICT',
        severity: 'blocking',
        message: '注释里出现明确冲突表述「改侧」，与申请部位「甲状腺」对不上',
      },
    ]);

    const { body } = await fetchDetail(id);
    expect(body).toContain('注释一致性');
    expect(body).toContain('data-annotation-code="ANNOTATION_RULE_CONFLICT" data-consistency="conflict"');
    // 档位是从原因码反推出来的，不该让组长去查机器码
    expect(body).toContain('与申请部位冲突');
    expect(body).toContain('注释里出现明确冲突表述「改侧」，与申请部位「甲状腺」对不上');
    // 原文没落库这件事必须写在页面上，不能让组长以为下面那段就是原文
    expect(body).toContain('data-annotation-note="true"');
    expect(body).toContain('采集端自由文本注释原文不随判定落库');
    // 有注释判读就不算「还没有判读结论」
    expect(body).not.toContain('data-no-decision="true"');
  });

  it('原因码承载多个档位时明说不能反推，不挑一个像样的结论出来', async () => {
    const id = seed('采集中');
    annotationAudit(id, [{ code: 'ANNOTATION_MODEL_CONSISTENT', severity: 'advisory', message: '模型判读已完成注释比对' }]);

    const { body } = await fetchDetail(id);
    // 这一码同时表示「一致」与「无依据」，页面不许替它二选一
    expect(body).toContain('data-annotation-code="ANNOTATION_MODEL_CONSISTENT" data-consistency=""');
    expect(body).toContain('需回看判读当时的合并结论');
    expect(body).not.toContain('与申请部位一致');
  });

  it('模型自由原因码（不在对照表内）同样照实显示，不当成一致或冲突', async () => {
    const id = seed('采集中');
    annotationAudit(id, [{ code: 'ANNOTATION_BODY_PART_CONFLICT', severity: 'blocking', message: '模型认为描述部位与申请部位不符' }]);

    const { body } = await fetchDetail(id);
    expect(body).toContain('data-annotation-code="ANNOTATION_BODY_PART_CONFLICT" data-consistency=""');
    expect(body).toContain('需回看判读当时的合并结论');
    expect(body).not.toContain('与申请部位冲突');
  });

  it('审计明细不是对象时按「本次判定没有注释判读」处理，不让详情页 500', async () => {
    const id = seed('采集中');
    markPendingReview(db, { recordId: id, actor: '判定引擎', detail: 'not-a-detail-object' });

    const { status, body } = await fetchDetail(id);
    expect(status).toBe(200);
    expect(body).not.toContain('注释一致性');
    expect(body).toContain('data-no-decision="true"');
  });
});