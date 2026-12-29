import type Router from '@koa/router';
import { z } from 'zod';
import type { Store } from '../db/store.js';
import { errors } from '../errors.js';
import { ok, parseBody, requireIdempotencyKey, traceId } from '../middleware/validate.js';
import { parseSeqCursor } from '../services/messageStream.js';
import {
  acceptQuestion,
  getPublisherTranscript,
  listPublisherTasks,
  reaskQuestion,
  type PublisherTaskSort,
  type PublisherTaskState,
} from '../services/questionService.js';
import type { Principal } from '../types.js';

const reaskSchema = z.object({
  text: z.string().trim().min(1).max(4000),
  assignee_id: z.string().uuid().optional(),
});

const acceptSchema = z.object({
  note: z.string().trim().max(500).optional(),
});

export function registerPublisherRoutes(router: Router, store: Store) {
  // 发布者任务列表：只返回当前账号发布的任务（管理员可通过 publisher_id 查看他人）
  router.get('/api/publisher/tasks', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const stateRaw = typeof ctx.query.state === 'string' && ctx.query.state ? ctx.query.state : 'pending_accept';
    const states: PublisherTaskState[] = ['pending_accept', 'accepted', 'in_progress', 'closed', 'all'];
    if (!states.includes(stateRaw as PublisherTaskState)) throw errors.badRequest('state 参数无效');
    const sortRaw = typeof ctx.query.sort === 'string' && ctx.query.sort ? ctx.query.sort : 'updated';
    const sorts: PublisherTaskSort[] = ['updated', 'created'];
    if (!sorts.includes(sortRaw as PublisherTaskSort)) throw errors.badRequest('sort 参数无效');
    const orderRaw = typeof ctx.query.order === 'string' && ctx.query.order ? ctx.query.order : 'desc';
    if (!['asc', 'desc'].includes(orderRaw)) throw errors.badRequest('order 参数无效');
    const limitRaw = Number(ctx.query.limit ?? 20);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 100) : 20;
    const q = typeof ctx.query.q === 'string' && ctx.query.q.trim() ? ctx.query.q.trim() : undefined;
    const cursor = typeof ctx.query.cursor === 'string' && ctx.query.cursor ? ctx.query.cursor : null;
    const publisherId = typeof ctx.query.publisher_id === 'string' && ctx.query.publisher_id
      ? ctx.query.publisher_id : undefined;
    ok(ctx, await listPublisherTasks(store, principal, {
      state: stateRaw as PublisherTaskState,
      sort: sortRaw as PublisherTaskSort,
      order: orderRaw as 'asc' | 'desc',
      q,
      limit,
      cursor,
      publisherId,
    }));
  });

  // 发布者查看任务 chat 记录：消息流 + 响应摘要 + 结论（支持 after_seq 增量）
  router.get('/api/publisher/tasks/:id/transcript', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const afterSeq = parseSeqCursor(ctx.query.after_seq) ?? 0;
    const limitRaw = Number(ctx.query.limit ?? 200);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 500) : 200;
    ok(ctx, await getPublisherTranscript(store, principal, {
      questionId: ctx.params.id,
      afterSeq,
      limit,
    }));
  });

  // 发布者重新提问：已完成任务原地回到进行中，追加消息并重置分配
  router.post('/api/publisher/tasks/:id/reask', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, reaskSchema);
    const rawBody = (ctx.request.body as Record<string, unknown>) ?? {};
    const key = requireIdempotencyKey(ctx, rawBody);
    const result = await reaskQuestion(store, principal, {
      questionId: ctx.params.id,
      text: body.text,
      assigneeId: body.assignee_id,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ok(ctx, result, { question_version: result.question.version });
  });

  // 发布者认可关闭：仅已完成且未结束的任务，写 ended_at + accepted 元数据（终态）
  router.post('/api/publisher/tasks/:id/accept', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, acceptSchema);
    const rawBody = (ctx.request.body as Record<string, unknown>) ?? {};
    const key = requireIdempotencyKey(ctx, rawBody);
    const result = await acceptQuestion(store, principal, {
      questionId: ctx.params.id,
      note: body.note,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ok(ctx, result, { question_version: result.question.version });
  });
}
