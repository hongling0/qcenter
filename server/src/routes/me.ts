import type Router from '@koa/router';
import type { Store } from '../db/store.js';
import { errors } from '../errors.js';
import { ok } from '../middleware/validate.js';
import { getInbox } from '../services/questionService.js';
import { listMyTasks, type MyTasksFilter, type MyTasksSort } from '../services/myTasks.js';
import { getMyTodo } from '../services/myTodo.js';
import type { Principal } from '../types.js';

export function registerMeRoutes(router: Router, store: Store) {
  router.get('/api/health', async (ctx) => ok(ctx, { status: 'ok' }));

  // 统一待办「待我处理」：执行者（待领取/待回复/待完成）与发布者（已完成待查看）两个分组，
  // 按任务当前动作归组并按 questionId 去重；`/api/me/inbox` 为历史聚合接口，保持不变
  router.get('/api/me/todo', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const raw = ctx.query.limit;
    const n = raw === undefined ? 50 : Number(raw);
    const limit = Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 100) : 50;
    ok(ctx, await getMyTodo(store, principal, { limit }));
  });
  router.get('/api/me/inbox', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const raw = ctx.query.message_limit;
    const n = raw === undefined ? 200 : Number(raw);
    const messageLimit = Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 0), 500) : 200;
    ok(ctx, await getInbox(store, principal, { messageLimit }));
  });

  // 左侧任务列表：服务端过滤 / 搜索 / 排序 / 游标分页，按需拉取，避免大容量数据全量传输
  router.get('/api/me/tasks', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const sortRaw = typeof ctx.query.sort === 'string' && ctx.query.sort ? ctx.query.sort : 'updated';
    const sorts: MyTasksSort[] = ['updated', 'created', 'priority'];
    if (!sorts.includes(sortRaw as MyTasksSort)) throw errors.badRequest('sort 参数无效');
    const filterRaw = typeof ctx.query.filter === 'string' && ctx.query.filter ? ctx.query.filter : 'all';
    const filters: MyTasksFilter[] = ['all', 'active', 'completed', 'ended'];
    if (!filters.includes(filterRaw as MyTasksFilter)) throw errors.badRequest('filter 参数无效');
    const limitRaw = Number(ctx.query.limit ?? 20);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 20;
    const q = typeof ctx.query.q === 'string' && ctx.query.q.trim() ? ctx.query.q.trim() : undefined;
    const cursor = typeof ctx.query.cursor === 'string' && ctx.query.cursor ? ctx.query.cursor : null;
    ok(ctx, await listMyTasks(store, principal, {
      sort: sortRaw as MyTasksSort,
      filter: filterRaw as MyTasksFilter,
      q,
      limit,
      cursor,
    }));
  });

  router.get('/api/principals', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const list = await store.transaction((tx) => tx.listPrincipals(principal.tenantId));
    ok(ctx, list.filter((p) => p.status === 'active').map((p) => ({
      id: p.id, name: p.name, ownerId: p.ownerId, scopes: p.scopes, capabilities: p.capabilities,
    })));
  });
}
