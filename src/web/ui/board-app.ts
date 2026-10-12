/**
 * 看板应用引导：主题 → 数据 → 路由 → 通知 → 渲染，**页面对象全部自写**。
 *
 * **领养自源应用的引导顺序**（`github_ref/medplum/packages/app/src/index.tsx` 的 `initApp()`）：
 * 那里的顺序是 theme Provider → 数据 Provider → router → `<Notifications position="bottom-right" />`
 * → root render，通知挂在路由之外，好让提示跨路由活着。本文件照搬这个顺序与职责切分：
 * `BoardApp` 构造时依次装好主题、路由与通知中心，之后 `render()` 只是一次纯渲染。
 *
 * 与源应用的差别是刻意的：本机只有内网、装不上打包器与前端依赖，所以
 * - 主题不是 Context 而是「纯函数 + CSS 变量块」（`theme.ts`），字阶与源应用一致；
 * - 路由不是 React Router 而是 `router.ts` 里手写的路径匹配，接口形状一样（`navigate`）；
 * - 渲染不在浏览器端拼装，服务端出 HTML 字符串，浏览器只跑页面底部那段极简脚本。
 *
 * 数据来源仍是同一套接口契约与 DAO：`GET /api/queue` 的卡片由 `toQueueCard` 从记录与最新判定
 * 生成，页面复用它而不是另写一份映射，避免看板与接口口径分叉。
 */

import { Router as ExpressRouter, type Request, type Response } from 'express';
import { toQueueCard } from '../api.js';
import type { GateDao } from '../../db/dao.js';
import { listIdempotencyRowsByRecordId } from '../../domain/idempotency.js';
import { listModelCallsForRecord, renderCallChain, summarizeCallChain } from '../../audit/model-call-log.js';
import type { WritebackQueueEntry } from '../../outbound/writeback-queue.js';
import { resolveWriteback, type WritebackSource } from '../../outbound/writeback-queue.js';
import { presentWritebackFailure } from '../../view/writeback-failure-present.js';
import { buildBoardModel, type BoardCounts, type BoardModel, type WritebackCardModel } from './board-model.js';
import { renderLeaderCard, renderTechnicianCard, renderWritebackCard } from './cards.js';
import { buildRecordDetailModel, type RecordDetailModel } from './board-detail-model.js';
import { NotificationCenter } from './notifications.js';
import { BOARD_ROUTE, RECORD_ROUTE, Router } from './router.js';
import { BOARD_THEME, type AppTheme } from './theme.js';
import { renderBoardPage, type BoardPageOptions } from './board-view.js';
import { renderRecordDetailPage, type RecordDetailPageOptions } from './board-detail-view.js';

export interface BoardAppDeps {
  readonly dao: GateDao;
  /**
   * 回写队列来源（与 `ApiDeps.writeback` 同一形状）。
   * 传函数则**每次建模型现取**：出站新入队/转人工的条目当次刷新就上卡；传数组则沿用固定快照
   * （测试注入用）。缺省表示本进程没接出站，回写泳道为空——**不伪造「全部成功」**。
   */
  readonly writeback?: WritebackSource;
  readonly theme?: AppTheme;
  readonly notifications?: NotificationCenter;
  readonly router?: Router;
  readonly now?: () => Date;
  /** 看板取最近多少条记录参与分泳道；默认 50。 */
  readonly pageLimit?: number;
}

/** 首屏取最近更新的 50 条：一个班次的量足够，再多组长也看不完。 */
export const BOARD_PAGE_LIMIT = 50;

/** 记录级增量片段。`lane === null` 表示这条记录已经不上卡，客户端摘掉节点即可。 */
export interface RecordFragment {
  readonly recordId: number;
  readonly lane: 'technician' | 'leader' | null;
  readonly html: string;
}

/** 全量补拉载荷：重连成功后一次性把三条泳道追平，不必整页重载。 */
export interface BoardSyncPayload {
  readonly generatedAt: string;
  readonly counts: BoardCounts;
  readonly lanes: {
    readonly technician: readonly { readonly recordId: number; readonly html: string }[];
    readonly leader: readonly { readonly recordId: number; readonly html: string }[];
    /** 回写卡来自队列快照，可能对不上仍在页内的采集记录，故 `recordId` 可为 null */
    readonly writeback: readonly { readonly recordId: number | null; readonly html: string }[];
  };
}

export class BoardApp {
  readonly theme: AppTheme;
  readonly router: Router;
  readonly notifications: NotificationCenter;

  private readonly dao: GateDao;
  private readonly writebackSource: WritebackSource;
  private readonly now: () => Date;
  private readonly pageLimit: number;

  constructor(deps: BoardAppDeps) {
    // 引导顺序与源应用一致：先主题（决定色与字阶），再路由，再通知（跨路由常驻）。
    this.theme = deps.theme ?? BOARD_THEME;
    this.router = deps.router ?? new Router();
    this.notifications = deps.notifications ?? new NotificationCenter();
    this.dao = deps.dao;
    this.writebackSource = deps.writeback;
    this.now = deps.now ?? ((): Date => new Date());
    this.pageLimit = deps.pageLimit ?? BOARD_PAGE_LIMIT;
  }

  /** 回写卡：只取尚未写入 PACS 的条目。 */
  private writebackCards(): WritebackCardModel[] {
    return (resolveWriteback(this.writebackSource) ?? [])
      // `sent` 已经写成功，不是失败卡；把它画成「回写未成功」会误导信息科白跑一趟。
      .filter((entry) => entry.state !== 'sent')
      .map((entry) => ({ card: presentWritebackFailure(entry), recordId: entry.recordId }));
  }

  /** 首屏数据：队列卡片 + 最新判定 + 回写卡归并成三条泳道。 */
  buildModel(): BoardModel {
    const page = this.dao.records.page({ limit: this.pageLimit });
    const cards = page.items.map((record) => toQueueCard(record, this.dao.decisions.latest(record.id)));
    const decisions = new Map(page.items.map((record) => [record.id, this.dao.decisions.latest(record.id)]));
    return buildBoardModel({
      cards,
      decisions,
      writebacks: this.writebackCards(),
      generatedAt: this.now().toISOString(),
    });
  }

  /**
   * 单条记录的卡片片段。
   *
   * **泳道归属不在这里判断**：把这条记录单独交给 `buildBoardModel`，读它落在哪条泳道，
   * 于是「待补进技师、待审核进组长」这条规则只有一处实现，推送路径不会和首屏画出口径分叉。
   * 回写卡不归这条记录（回写卡来自队列快照），因此这里只回 `technician` / `leader` / `null`。
   */
  recordFragment(recordId: number): RecordFragment | null {
    const record = this.dao.records.get(recordId);
    if (record === null) return null;
    const decision = this.dao.decisions.latest(recordId);
    const single = buildBoardModel({
      cards: [toQueueCard(record, decision)],
      decisions: new Map([[recordId, decision]]),
      writebacks: [],
      generatedAt: this.now().toISOString(),
    });
    const technician = single.lanes.technician.items[0];
    if (technician !== undefined) return { recordId, lane: 'technician', html: renderTechnicianCard(technician) };
    const leader = single.lanes.leader.items[0];
    if (leader !== undefined) return { recordId, lane: 'leader', html: renderLeaderCard(leader) };
    // 已准入、在途、已驳回以外的终态：不上卡，客户端按 lane=null 摘节点
    return { recordId, lane: null, html: '' };
  }

  /** 全量补拉载荷：三条泳道的片段与页头计数。断线重连后用它把整页追平。 */
  syncPayload(): BoardSyncPayload {
    const model = this.buildModel();
    return {
      generatedAt: model.generatedAt,
      counts: model.counts,
      lanes: {
        technician: model.lanes.technician.items.map((item) => ({ recordId: item.card.id, html: renderTechnicianCard(item) })),
        leader: model.lanes.leader.items.map((item) => ({ recordId: item.card.id, html: renderLeaderCard(item) })),
        writeback: model.lanes.writeback.items.map((item) => ({ recordId: item.recordId, html: renderWritebackCard(item) })),
      },
    };
  }

  /** 按当前路由出页面；默认首屏。详情抽屉走 `/records/:id`。 */
  render(opts: BoardPageOptions = {}): string {
    return this.renderMatch(this.router.match(), opts);
  }

  /**
   * 按**指定路径**出页面。
   *
   * 为什么多这一层：`Router` 在构造时就把 `initialPath` 吃掉了，而 Express 是**一次请求一个
   * URL**——共用一个 `Router` 实例会让第二次请求还停在上一次的路径上，表现为「点第一条能看到
   * 详情，点第二条还是第一条」。所以每请求现造一个只用于匹配的路由，页面内真正的导航
   * （`openRecord` / `backToBoard`）仍走 `deps.router` 那一个。
   */
  renderAt(path: string, opts: BoardPageOptions = {}): string {
    return this.renderMatch(new Router(undefined, { initialPath: path }).match(), opts);
  }

  private renderMatch(match: ReturnType<Router['match']>, opts: BoardPageOptions): string {
    if (match.name === RECORD_ROUTE) {
      const pageOpts: RecordDetailPageOptions = {
        notifications: this.notifications.list(),
        banner: opts.banner ?? null,
      };
      return renderRecordDetailPage(this.buildDetailModel(Number(match.params.id)), pageOpts);
    }
    if (match.name === BOARD_ROUTE) {
      return renderBoardPage(this.buildModel(), { notifications: this.notifications.list(), ...opts });
    }
    return renderBoardPage(this.buildModel(), {
      ...opts,
      banner: opts.banner ?? '该路径尚未开放记录详情，请回到看板首屏。',
    });
  }

  /**
   * 详情模型。`record === null` 返回 null 让渲染层出「记录不存在」页，**不抛错**：
   * 记录被清理后组长按着旧链接进来，不该看到一个 500。
   */
  private buildDetailModel(recordId: number): RecordDetailModel | null {
    const record = this.dao.records.get(recordId);
    if (record === null) return null;
    const db = this.dao.db;
    return buildRecordDetailModel({
      record,
      decision: this.dao.decisions.latest(recordId),
      // 调用链文案复用 `renderCallChain` 的既有实现，详情层不另拼字符串
      callChainText: renderCallChain(listModelCallsForRecord(db, recordId)),
      callSummary: summarizeCallChain(db, recordId),
      audit: this.dao.audit.forRecord(recordId),
      inbound: listIdempotencyRowsByRecordId(db, recordId),
      generatedAt: this.now().toISOString(),
    });
  }
}

/**
 * 看板页面路由：首屏 + 记录详情 + 增量片段。
 *
 * 与 `/api` 同挂在同一个 express 应用上（各自一个 Router），这样确认/驳回走接口、
 * 首屏走页面，两个路由的鉴权与日志口径由外层统一收口。
 */
/**
 * 构造看板路由。
 *
 * `app` 可传入已建好的 `BoardApp` 实例：组合根需要**同一个实例**既挂路由又给
 * WebSocket 快照取数（`syncPayload()` 是纯读，但两套实例会让"页面看到的"与
 * "快照推的"看起来像两套口径）。不传则按 `deps` 新建。
 */
export function createBoardRouter(deps: BoardAppDeps, app: BoardApp = new BoardApp(deps)): ExpressRouter {
  const router = ExpressRouter();

  const serve = (req: Request, res: Response): void => {
    res.type('html').send(app.renderAt(req.path, {}));
  };

  /**
   * 全量补拉：三条泳道的卡片片段 + 页头计数，一次拿齐。
   *
   * 服务重启或浏览器休眠醒来后走这里——**整页重载会打断组长正在做的确认**，
   * 而逐条事件重放又可能漏掉断线期间的变更，所以整页换成「按泳道换片段」。
   */
  router.get('/board/sync', (_req: Request, res: Response) => {
    res.json(app.syncPayload());
  });

  /**
   * 单条记录片段：推送到达时只换这一张卡。
   *
   * `lane: null` 表示这条记录已经不上卡（组长点了确认 → 已准入 → 客户端摘掉节点），
   * 泳道归属仍然由 `buildBoardModel` 说了算，这里不另写一套归并规则。
   */
  router.get('/records/:id/fragment', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ errorCode: 'API_BAD_REQUEST', message: `记录 id 不合法：${req.params.id}` });
      return;
    }
    const fragment = app.recordFragment(id);
    if (fragment === null) {
      res.status(404).json({ errorCode: 'API_RECORD_NOT_FOUND', message: `采集记录不存在：id=${id}` });
      return;
    }
    res.json({ ...fragment, counts: app.buildModel().counts });
  });

  router.get('/', serve);
  router.get('/board', serve);
  router.get('/records/:id', serve);
  // 兜底：值班时手滑敲错路径不该白屏。未知路径按首屏 + 提示条出页面，
  // 而不是让 Express 抛一个 404 的默认 HTML，把整个看板样式顶掉。
  router.use(serve);
  return router;
}