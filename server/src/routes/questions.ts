import type Router from '@koa/router';
import { z } from 'zod';
import type { Store } from '../db/store.js';
import { hasScope, requireScope, SCOPES } from '../domain/permissions.js';
import { errors } from '../errors.js';
import { ok, parseBody, requireIdempotencyKey, traceId } from '../middleware/validate.js';
import { completeQuestion, createQuestion, deleteQuestion, deleteQuestionMessage, endQuestion, getQuestionDetail, reassignQuestion, reopenQuestion, postQuestionMessage } from '../services/questionService.js';
import { clampMessageLimit, listQuestionMessages, parseSeqCursor } from '../services/messageStream.js';
import { listTaskCenter, type TaskCenterGroup, type TaskCenterSort } from '../services/taskCenter.js';
import { submitResponse } from '../services/submitResponse.js';
import type { Principal } from '../types.js';

const createSchema = z.object({
  title: z.string().trim().min(1).max(200),
  payload: z.record(z.unknown()).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  due_at: z.string().datetime({ offset: true }).optional(),
  // 省略 = 自动路由；null = 不分配（未分配 draft）
  assignee_id: z.string().uuid().nullable().optional(),
  channel: z.string().optional(),
});

const replySchema = z.object({
  answers: z.array(z.object({ field: z.string(), value: z.unknown() })).optional(),
  note: z.string().max(2000).optional(),
  evidence: z.array(z.unknown()).optional(),
  confidence: z.number().min(0).max(1).optional(),
  needs_human: z.boolean().optional(),
  proposed_conclusion: z.string().optional(),
  reasoning_summary: z.string().optional(),
  model_version: z.string().optional(),
  prompt_version: z.string().optional(),
  tool_calls: z.array(z.unknown()).optional(),
});

export function registerQuestionRoutes(router: Router, store: Store) {
  // 任务中心：租户内全量任务列表，支持过滤 / 排序（默认创建时间新的在前）/ 分页
  router.get('/api/questions', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const groupRaw = typeof ctx.query.group === 'string' && ctx.query.group ? ctx.query.group : 'all';
    const groups: TaskCenterGroup[] = ['all', 'unassigned', 'active', 'completed', 'ended'];
    if (!groups.includes(groupRaw as TaskCenterGroup)) throw errors.badRequest('group 参数无效');
    const sortRaw = typeof ctx.query.sort === 'string' && ctx.query.sort ? ctx.query.sort : 'created_at';
    const sorts: TaskCenterSort[] = ['created_at', 'updated_at', 'priority'];
    if (!sorts.includes(sortRaw as TaskCenterSort)) throw errors.badRequest('sort 参数无效');
    const orderRaw = typeof ctx.query.order === 'string' && ctx.query.order ? ctx.query.order : 'desc';
    if (!['asc', 'desc'].includes(orderRaw)) throw errors.badRequest('order 参数无效');
    const limitRaw = Number(ctx.query.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
    const offsetRaw = Number(ctx.query.offset ?? 0);
    const offset = Number.isFinite(offsetRaw) ? Math.max(Math.trunc(offsetRaw), 0) : 0;
    const statuses = typeof ctx.query.status === 'string' && ctx.query.status
      ? ctx.query.status.split(',').map((v) => v.trim()).filter(Boolean)
      : undefined;
    const assigneeId = typeof ctx.query.assignee_id === 'string' && ctx.query.assignee_id
      ? ctx.query.assignee_id : undefined;
    const q = typeof ctx.query.q === 'string' && ctx.query.q.trim() ? ctx.query.q.trim() : undefined;
    const cursor = typeof ctx.query.cursor === 'string' && ctx.query.cursor ? ctx.query.cursor : null;
    ok(ctx, await listTaskCenter(store, principal, {
      group: groupRaw as TaskCenterGroup,
      statuses,
      assigneeId,
      q,
      sort: sortRaw as TaskCenterSort,
      order: orderRaw as 'asc' | 'desc',
      limit,
      offset,
      cursor,
    }));
  });

  router.post('/api/questions', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, createSchema);
    const key = requireIdempotencyKey(ctx, ctx.request.body as Record<string, unknown>);
    const result = await createQuestion(store, principal, {
      title: body.title,
      payload: body.payload,
      priority: body.priority,
      dueAt: body.due_at ? new Date(body.due_at) : null,
      assigneeId: body.assignee_id,
      channel: body.channel,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ctx.status = 201;
    ok(ctx, result, { question_version: result.question.version });
  });

  router.get('/api/questions/:id', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const detail = await getQuestionDetail(store, principal, ctx.params.id);
    ok(ctx, detail, { question_version: detail.question.version });
  });

  // 消息流分页：按位置（after_seq / before_seq）+ 数量（limit）拉取，默认取最新 limit 条
  router.get('/api/questions/:id/messages', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const page = await listQuestionMessages(store, principal, ctx.params.id, {
      afterSeq: parseSeqCursor(ctx.query.after_seq),
      beforeSeq: parseSeqCursor(ctx.query.before_seq),
      limit: clampMessageLimit(ctx.query.limit),
      role: typeof ctx.query.role === 'string' && ctx.query.role ? ctx.query.role : undefined,
      cardType: typeof ctx.query.card_type === 'string' && ctx.query.card_type ? ctx.query.card_type : undefined,
    });
    ok(ctx, page);
  });

  router.get('/api/questions/:id/conclusion', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const detail = await getQuestionDetail(store, principal, ctx.params.id);
    ok(ctx, detail.conclusion);
  });

  router.get('/api/questions/:id/responses', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const detail = await getQuestionDetail(store, principal, ctx.params.id);
    ok(ctx, detail.responses);
  });

  const humanReply = async (ctx: any) => {
    const principal = ctx.state.principal as Principal;
    requireScope(principal, SCOPES.responsesWrite);
    const body = parseBody(ctx, replySchema);
    const key = requireIdempotencyKey(ctx, ctx.request.body as Record<string, unknown>);
    const outcome = await submitResponse(store, {
      questionId: ctx.params.id,
      raw: body,
      mode: 'direct',
      credential: ctx.state.credential,
      meta: {
        tenantId: principal.tenantId,
        principalId: principal.id,
        traceId: traceId(ctx),
        idempotencyKey: key,
        channel: 'web',
      },
    });
    ok(ctx, outcome, { question_version: outcome.version });
  };

  router.post('/api/questions/:id/reply', humanReply);
  router.post('/api/questions/:id/clarify', humanReply);

  const messageSchema = z.object({ text: z.string().trim().min(1).max(2000) });
  router.post('/api/questions/:id/messages', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, messageSchema);
    const key = requireIdempotencyKey(ctx, ctx.request.body as Record<string, unknown>);
    const result = await postQuestionMessage(store, principal, {
      questionId: ctx.params.id,
      text: body.text,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ctx.status = 201;
    ok(ctx, result);
  });

  router.delete('/api/questions/:id/messages/:messageId', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const key = requireIdempotencyKey(ctx, (ctx.request.body as Record<string, unknown>) ?? {});
    const result = await deleteQuestionMessage(store, principal, {
      questionId: ctx.params.id,
      messageId: ctx.params.messageId,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ok(ctx, result);
  });

  router.post('/api/questions/:id/complete', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const key = requireIdempotencyKey(ctx, (ctx.request.body as Record<string, unknown>) ?? {});
    const result = await completeQuestion(store, principal, {
      questionId: ctx.params.id,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ok(ctx, result, { question_version: result.question.version });
  });

  router.post('/api/questions/:id/end', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const key = requireIdempotencyKey(ctx, (ctx.request.body as Record<string, unknown>) ?? {});
    const result = await endQuestion(store, principal, {
      questionId: ctx.params.id,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ok(ctx, result, { question_version: result.question.version });
  });

  router.post('/api/questions/:id/reassign', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const body = z.object({
      assignee_id: z.string().uuid().optional(),
      reason: z.string().max(300).optional(),
    }).parse(ctx.request.body ?? {});
    const key = requireIdempotencyKey(ctx, ctx.request.body as Record<string, unknown>);
    const result = await reassignQuestion(store, principal, {
      questionId: ctx.params.id,
      assigneeId: body.assignee_id,
      reason: body.reason,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ok(ctx, result, { question_version: result.question.version });
  });

  router.post('/api/questions/:id/reopen', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const key = requireIdempotencyKey(ctx, ctx.request.body as Record<string, unknown>);
    const result = await reopenQuestion(store, principal, {
      questionId: ctx.params.id,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ctx.status = result.resumed ? 200 : 201;
    ok(ctx, result, { question_version: result.question.version });
  });

  router.delete('/api/questions/:id', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const key = requireIdempotencyKey(ctx, (ctx.request.body as Record<string, unknown>) ?? {});
    const result = await deleteQuestion(store, principal, {
      questionId: ctx.params.id,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ok(ctx, result);
  });

  router.post('/api/questions/:id/cancel', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    const key = requireIdempotencyKey(ctx, ctx.request.body as Record<string, unknown>);
    const result = await store.transaction(async (tx) => {
      const question = await tx.getQuestion(ctx.params.id, principal.tenantId);
      if (!question) throw errors.notFound('问题不存在');
      if (question.createdBy !== principal.id && !hasScope(principal, SCOPES.questionsAdmin)) {
        throw errors.permissionDenied();
      }
      if (question.endedAt) throw errors.stateConflict('任务已结束，请先重开');
      if (!['draft', 'assigned', 'needs_clarification'].includes(question.status)) {
        throw errors.stateConflict('当前状态不可取消');
      }
      const updated = await tx.casQuestionStatus(
        question.id, question.tenantId, question.status, question.version, 'cancelled',
      );
      if (!updated) throw errors.stateConflict();
      return { id: updated.id, status: updated.status, version: updated.version, key };
    });
    ok(ctx, result);
  });
}
