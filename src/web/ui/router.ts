/**
 * 极简路由器：**不依赖任何前端框架**，够看板首屏用即可。
 *
 * 源应用引导用 `createBrowserRouter([{path:'*',element:<App/>}])` + `navigate()`，
 * 本项目只领养「路由在 Provider 栈里、导航是一个函数」这个形状：**看板首屏是默认路由**，
 * `/records/:id` 是任务 43 的详情抽屉预留。之所以自己写而不引第三方路由库：
 * 科室这台工位机往往只有内网，装不上的依赖等于不存在。
 *
 * 只实现三件事：按当前路径匹配路由、导航时写回地址栏（可注入 history，便于测试）、
 * 订阅变化供重绘。匹配不上落到 404 路由而不是抛错——值班时手滑敲错路径不该白屏。
 */

export interface RouteMatch {
  readonly name: string;
  readonly params: Readonly<Record<string, string>>;
}

export interface RouteDef {
  readonly name: string;
  /** 形如 `/records/:id`；`*` 兜底 */
  readonly path: string;
}

export interface RouterDeps {
  readonly initialPath?: string;
  /** 注入 history 便于测试与 SSR；缺省用内存栈 */
  readonly history?: { push(path: string): void };
}

/** 看板默认路由：`/` 即三泳道首屏。 */
export const BOARD_ROUTE = 'board';
/** 记录详情抽屉：`/records/:id`。 */
export const RECORD_ROUTE = 'record';
export const NOT_FOUND_ROUTE = 'not-found';

export const BOARD_ROUTES: readonly RouteDef[] = [
  { name: BOARD_ROUTE, path: '/' },
  { name: RECORD_ROUTE, path: '/records/:id' },
  { name: NOT_FOUND_ROUTE, path: '*' },
];

function matchPath(def: RouteDef, path: string): Record<string, string> | null {
  if (def.path === '*') return {};
  if (def.path === path) return {};
  const defParts = def.path.split('/').filter(Boolean);
  const pathParts = path.split('/').filter(Boolean);
  if (defParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < defParts.length; i += 1) {
    const d = defParts[i] as string;
    const p = pathParts[i] as string;
    if (d.startsWith(':')) {
      params[d.slice(1)] = decodeURIComponent(p);
      continue;
    }
    if (d !== p) return null;
  }
  return params;
}

export class Router {
  private path: string;
  private readonly stack: string[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly routes: readonly RouteDef[] = BOARD_ROUTES,
    private readonly deps: RouterDeps = {},
  ) {
    this.path = deps.initialPath ?? '/';
  }

  /** 当前路径。 */
  currentPath(): string {
    return this.path;
  }

  /** 当前命中的路由。 */
  match(): RouteMatch {
    for (const def of this.routes) {
      const params = matchPath(def, this.path);
      if (params !== null) return { name: def.name, params };
    }
    return { name: NOT_FOUND_ROUTE, params: {} };
  }

  navigate(path: string): RouteMatch {
    this.path = path;
    this.stack.push(path);
    this.deps.history?.push(path);
    for (const listener of this.listeners) listener();
    return this.match();
  }

  /** 取队列记录 id 并打开详情路由；任务 43 的抽屉从这里接。 */
  openRecord(id: number): RouteMatch {
    return this.navigate(`/records/${id}`);
  }

  /** 回到看板首屏。 */
  backToBoard(): RouteMatch {
    return this.navigate('/');
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}