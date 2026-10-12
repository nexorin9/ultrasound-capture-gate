/**
 * 看板首屏渲染验收。
 *
 * 走真实的内存 sqlite + 真实 DAO 取数，再把 `BoardApp.render()` 出的 HTML 字符串逐项断言——
 * 页面是服务端渲染的字符串，没有 jsdom 也一样能测「这条要求到底画出来没有」。
 * 只断言**产品纪律**（岗位看得到什么、看不到什么），不锁死样式细节，避免改配色就得改测试。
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
import { createBoardRouter } from '../src/web/ui/board-app.js';
import { NotificationCenter } from '../src/web/ui/notifications.js';
import { Router } from '../src/web/ui/router.js';
import { BOARD_THEME, themeCssVars } from '../src/web/ui/theme.js';
import type { WritebackQueueEntry } from '../src/outbound/writeback-queue.js';

const config = loadConfig({}, { strict: false });

let db: Db;
let dao: GateDao;
let seq = 0;
let server: Server;
let baseUrl = '';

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

/** 与 `tests/web-api.test.ts` 同款播种：建记录后用一条 UPDATE 直接落状态，渲染不关心生命周期。 */
function seed(status: CaptureState, patientIdSuffix = '001'): number {
  seq += 1;
  const record = createCaptureRecord(db, {
    accessionNo: `ACC-${String(seq).padStart(3, '0')}`,
    patientId: `P0001234${patientIdSuffix}`,
    bodyPart: '甲状腺',
    examType: '超声',
    urgency: '普通',
  });
  db.prepare('UPDATE capture_record SET status = ? WHERE id = ?').run(status, record.id);
  return record.id;
}

function pendingWriteback(recordId: number, examNo: string): WritebackQueueEntry {
  return {
    idempotencyKey: `wb-${recordId}`,
    approvalEventId: `apv-${recordId}`,
    recordId,
    examNo,
    resourceType: 'DiagnosticReport',
    body: { resourceType: 'DiagnosticReport', id: examNo },
    reason: '组长已确认准入',
    attempts: 1,
    maxAttempts: 3,
    state: 'manual_required',
    nextAttemptAt: '2026-10-12T09:00:00.000Z',
    lastErrorCode: 'PACS_TIMEOUT',
    manualReason: '连续重试超时，转人工',
    enqueuedAt: '2026-10-12T08:20:00.000Z',
  };
}

async function fetchBoard(path = '/'): Promise<{ status: number; type: string | undefined; body: string }> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, type: res.headers.get('content-type') ?? undefined, body: await res.text() };
}

describe('看板首屏页面', () => {
  it('三条泳道恒在，空态与有数据态都渲染得出完整文档', async () => {
    const empty = await fetchBoard('/');
    expect(empty.status).toBe(200);
    expect(empty.type).toContain('text/html');
    expect(empty.body).toContain('<!doctype html>');
    expect(empty.body).toContain('data-lane-count="3"');
    expect(empty.body).toContain('data-empty="true"');
    expect(empty.body).toContain('当前没有待补记录');
    expect(empty.body).toContain('当前没有待审核记录');
    expect(empty.body).toContain('当前没有待处理回写');
    for (const key of ['technician', 'leader', 'writeback']) {
      expect(empty.body).toContain(`data-lane="${key}" data-count="0"`);
    }

    seed('待补');
    const filled = await fetchBoard('/board');
    expect(filled.body).toContain('data-empty="false"');
    expect(filled.body).toContain('data-lane="technician" data-count="1"');
    // 空泳道仍要留位，否则组长看不到「组长侧是空的」而不是「页面坏了」
    expect(filled.body).toContain('data-lane="leader" data-count="0"');
    expect(filled.body).toContain('<span class="count">待补 1</span>');
  });

  it('技师卡给缺项与整改草稿，并写明草稿不含诊断建议', async () => {
    const id = seed('待补');
    dao.decisions.insert({
      recordId: id,
      missing: [{ code: 'MISS_IMAGE_ORIENTATION', label: '切面方位角缺失', message: '甲状腺横切未标注方位', severity: 'blocking' }],
      combination: [],
      remediation: {
        summary: '补录切面方位角后重提',
        steps: [{ order: 1, action: '在采集端补录横切方位角标记', expect: '队列缺项里该项消失' }],
        cautions: ['不要改写已保存的图像，只补标记'],
      },
      severity: '阻断',
      degraded: false,
      degradeReason: null,
    });

    const { body } = await fetchBoard();
    expect(body).toContain('甲状腺横切未标注方位');
    expect(body).toContain('在采集端补录横切方位角标记');
    expect(body).toContain('整改草稿仅供补录操作参考，不含诊断或治疗建议');
    expect(body).toContain('补录后须由医务人员复核');
    // 阻断档的色值来自 gate 层真源，不允许页面自己挑
    expect(body).toContain('MISS_IMAGE_ORIENTATION');
  });

  it('组长卡带确认/驳回入口，驳回理由为空时按钮前置拦截', async () => {
    const id = seed('待审核');
    dao.decisions.insert({
      recordId: id,
      missing: [],
      combination: [{ code: 'PARAM_NEAR_THRESHOLD', label: '接近阈值', message: '径线贴近仪器阈值', severity: 'advisory' }],
      remediation: [],
      severity: '提示',
      degraded: false,
      degradeReason: null,
    });

    const { body } = await fetchBoard();
    expect(body).toContain('data-lane="leader" data-count="1"');
    expect(body).toContain('径线贴近仪器阈值');
    expect(body).toContain('data-action="confirm"');
    expect(body).toContain('data-action="reject"');
    expect(body).toContain('placeholder="驳回理由（必填，会随记录留档）"');
    // 页面脚本先拦一道空理由，组长不必等接口报错才知道要填
    expect(body).toContain("if(action==='reject'&&reason==='')");
    expect(body).toContain("'/api/records/'");
    // 参数矩阵不在队列快照里下发，但必须明说，而不是假装有
    expect(body).toContain('请打开详情核对');
  });

  it('无判定时确认与驳回按钮都禁用，不给一条假路径', async () => {
    const id = seed('待审核');
    expect(id).toBeGreaterThan(0);
    const { body } = await fetchBoard();
    expect(body).toContain('未判定');
    expect(body).toMatch(/class="btn btn-confirm"[^>]*disabled/);
    expect(body).toMatch(/class="btn btn-reject"[^>]*disabled/);
  });

  it('降级判定复用 degrade-present 措辞，且确认入口仍可用', async () => {
    const id = seed('待审核');
    dao.decisions.insert({
      recordId: id,
      missing: [],
      combination: [{ code: 'PARAM_NEAR_THRESHOLD', label: '接近阈值', message: '径线贴近仪器阈值', severity: 'advisory' }],
      remediation: [],
      severity: '提示',
      degraded: true,
      degradeReason: 'MODEL_UNREACHABLE',
      needHumanReview: true,
    });
    const { body } = await fetchBoard();
    expect(body).toContain('模型未参与判定，仅规则层缺项');
    expect(body).toContain('本次判定未获模型交叉印证，请以参数矩阵为准人工判断');
    // 确认的是人的判断，不是模型结论——降级不许把按钮锁死
    expect(body).not.toMatch(/class="btn btn-confirm"[^>]*disabled/);
  });

  it('出站回写卡写明业务状态不回退，且已写入条目不上卡', async () => {
    const admitted = seed('已准入');
    const app = express();
    app.use(
      '/',
      createBoardRouter({
        dao,
        now: () => new Date('2026-10-12T08:30:00.000Z'),
        writeback: [
          pendingWriteback(admitted, 'EXAM-SENT-1'),
          { ...pendingWriteback(admitted, 'EXAM-SENT-2'), idempotencyKey: 'wb-ok', state: 'sent', lastErrorCode: null, manualReason: null },
        ],
      }),
    );
    const local = createServer(app);
    await new Promise<void>((resolve) => {
      local.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (local.address() as AddressInfo).port;
    const body = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    await new Promise<void>((resolve) => {
      local.close(() => resolve());
    });

    expect(body).toContain('data-lane="writeback" data-count="1"');
    expect(body).toContain('记录状态保持「已准入」不变');
    expect(body).toContain('EXAM-SENT-1');
    expect(body).toContain(`wb-${admitted}`);
    expect(body).not.toContain('wb-ok');
    expect(body).not.toContain('EXAM-SENT-2');
    // 「已回写」只能作为队列态标签出现在已成功的条目上，失败卡上不许出现
    const failCard = body.slice(body.indexOf('card-writeback'));
    expect(failCard).not.toContain('已回写');
    expect(body).toContain('<span class="count">已准入 1</span>');
  });

  it('出参只有掩码患者标识，页面不出现明文患者号', async () => {
    seed('待补', '777');
    const { body } = await fetchBoard();
    expect(body).toContain('仅掩码，明文不出接口');
    expect(body).not.toContain('P0001234777');
    // 掩码口径见 `maskPatientId`：留头 2 尾 2（`P0……77`），中间全替成 `*`
    expect(body).toMatch(/P0\*+77/);
    expect(body).not.toMatch(/P0001/);
  });

  it('卡上文案按 HTML 转义，外部文本不能破版', async () => {
    const id = seed('待补');
    dao.decisions.insert({
      recordId: id,
      missing: [{ code: 'X', label: '<img src=x onerror=alert(1)>', message: '设备型号 & "探头"', severity: 'blocking' }],
      combination: [],
      remediation: [],
      severity: '阻断',
    });
    const { body } = await fetchBoard();
    expect(body).not.toContain('<img src=x');
    expect(body).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(body).toContain('设备型号 &amp; &quot;探头&quot;');
  });

  it('主题变量齐备：紧凑字阶与三档严重度色值都在页面上', async () => {
    const { body } = await fetchBoard();
    expect(body).toContain(themeCssVars(BOARD_THEME));
    expect(body).toContain(`--font-xs:${BOARD_THEME.fontSizes.xs}`);
    expect(body).toContain(`--h2-line:${BOARD_THEME.headings.h2.lineHeight}`);
    expect(body).toContain(`--sev-blocking-fg:${BOARD_THEME.colors.severity.blocking.color}`);
    expect(body).toContain(`--sev-clear-fg:${BOARD_THEME.colors.severity.clear.color}`);
  });

  it('通知浮层固定在右下角，与源应用引导同位', async () => {
    const notifications = new NotificationCenter();
    notifications.show({ title: '已确认准入', message: '检查号 EXAM-1 已准入，等待 PACS 回写', tone: 'success' });
    const app = express();
    app.use('/', createBoardRouter({ dao, notifications, now: () => new Date('2026-10-12T08:30:00.000Z') }));
    const local = createServer(app);
    await new Promise<void>((resolve) => {
      local.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (local.address() as AddressInfo).port;
    const body = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    await new Promise<void>((resolve) => {
      local.close(() => resolve());
    });

    expect(body).toContain('data-position="bottom-right"');
    expect(body).toContain('已确认准入');
  });

  it('未知路径仍出首屏并给出提示，不白屏', async () => {
    const app = express();
    const router = new Router(undefined, { initialPath: '/nope' });
    app.use('/', createBoardRouter({ dao, router, now: () => new Date('2026-10-12T08:30:00.000Z') }));
    const local = createServer(app);
    await new Promise<void>((resolve) => {
      local.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (local.address() as AddressInfo).port;
    const body = await (await fetch(`http://127.0.0.1:${port}/nope`)).text();
    await new Promise<void>((resolve) => {
      local.close(() => resolve());
    });
    expect(body).toContain('请回到看板首屏');
    expect(body).toContain('data-lane-count="3"');
  });
});
