import { randomBytes, randomUUID } from 'node:crypto';
import type Router from '@koa/router';
import { z } from 'zod';
import { hashCredential } from '../auth.js';
import type { Store } from '../db/store.js';
import { actorLabel, AGENT_SCOPES, hasScope, requireScope, resolveExecutor, SCOPES } from '../domain/permissions.js';
import type { Tx } from '../db/store.js';
import { errors } from '../errors.js';
import { acquireLease, heartbeatLease, releaseLease } from '../domain/lease.js';
import { ok, parseBody, requireIdempotencyKey, traceId } from '../middleware/validate.js';
import { completeAssignmentByExecutor } from '../services/questionService.js';
import { submitResponse } from '../services/submitResponse.js';
import { clampMessageLimit, pageMessages, parseSeqCursor } from '../services/messageStream.js';
import type { Principal } from '../types.js';

const agentRegisterSchema = z.object({
  name: z.string().min(1).max(100),
  // 不再有「问题模板」，capabilities 仅为兼容旧接入方保留，可省略
  capabilities: z.array(z.object({
    question_type: z.string(),
    schema_version: z.string(),
  })).optional(),
  callback_url: z.string().url().optional(),
  confidence_threshold: z.number().min(0).max(1).optional(),
  require_human_approval: z.boolean().optional(),
});

const leaseBody = z.object({ lease_ttl_sec: z.number().int().positive().optional() });
const tokenBody = z.object({
  lease_token: z.string().uuid(),
  fencing_token: z.number().int().nonnegative(),
});
const agentResponseSchema = z.object({
  answers: z.array(z.object({ field: z.string(), value: z.unknown() })).optional(),
  note: z.string().max(2000).optional(),
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.unknown()).default([]),
  lease_token: z.string().uuid(),
  fencing_token: z.number().int().nonnegative(),
  schema_version: z.string().optional(),
  needs_human: z.boolean().optional(),
  proposed_conclusion: z.string().optional(),
  reasoning_summary: z.string().optional(),
  model_version: z.string().optional(),
  prompt_version: z.string().optional(),
  tool_calls: z.array(z.unknown()).optional(),
  idempotency_key: z.string().optional(),
});

const agentCompleteSchema = z.object({
  note: z.string().trim().max(500).optional(),
});

function requireAgent(principal: Principal): void {
  requireScope(principal, SCOPES.agentExecute, '当前主体不具备执行权限（缺少 agent:execute）');
  requireScope(principal, SCOPES.questionsRead);
}

/** 账号可代理名下 Agent 的分配；独立 Agent 只能操作自己的分配 */
async function executorFor(tx: Tx, caller: Principal, assignmentId: string): Promise<Principal> {
  const assignment = await tx.getAssignment(assignmentId, caller.tenantId);
  if (!assignment) throw errors.notFound('分配不存在');
  const executor = await resolveExecutor(tx, caller, assignment);
  if (!executor) throw errors.permissionDenied('该分配不属于当前执行者或其名下 Agent');
  return executor;
}

export function registerAgentRoutes(router: Router, store: Store) {
  router.post('/api/agents/register', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    requireScope(principal, SCOPES.agentsManage);
    const body = parseBody(ctx, agentRegisterSchema);
    const apiKey = `qc_${randomBytes(24).toString('hex')}`;
    const agent: Principal = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      name: body.name,
      ownerId: principal.id,
      scopes: [...AGENT_SCOPES],
      capabilities: body.capabilities ?? [],
      callbackUrl: body.callback_url ?? null,
      confidenceThreshold: body.confidence_threshold ?? 0.85,
      requireHumanApproval: body.require_human_approval ?? true,
      status: 'active',
      credentialsHash: hashCredential(apiKey),
    };
    await store.transaction((tx) => tx.insertPrincipal(agent));
    ctx.status = 201;
    ok(ctx, { agent_id: agent.id, api_key: apiKey, capabilities: agent.capabilities });
  });

  router.get('/api/agent/assignments', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    requireAgent(principal);
    const status = String(ctx.query.status || 'pending');
    const limit = Math.min(Number(ctx.query.limit || 20), 100);
    // include_messages=0 时只返回 last_message_seq 等摘要，不内嵌消息（推荐轮询用）；
    // 完整消息通过 GET /api/agent/assignments/:id/messages 按 after_seq + limit 多步拉取
    const includeMessages = !(ctx.query.include_messages === '0' || ctx.query.include_messages === 'false');
    const messagesLimit = clampMessageLimit(ctx.query.messages_limit, 50);
    // include_owned=1：账号凭证可同时轮询自己与名下 Agent 的分配，绑定 Agent 创建即启动
    const includeOwned = (ctx.query.include_owned === '1' || ctx.query.include_owned === 'true')
      && hasScope(principal, SCOPES.agentsManage);
    // 消除 N+1：一次性取名下主体/分配/问题，并用批量查询取每个问题最后一条人类消息 seq；
    // include_messages=0（推荐轮询方式）时完全不再逐条查消息表。
    const items = await store.transaction(async (tx) => {
      const principals = await tx.listPrincipals(principal.tenantId);
      const names = new Map(principals.map((p) => [p.id, p.name] as const));
      const ownedIds = includeOwned
        ? principals.filter((p) => p.ownerId === principal.id && p.tenantId === principal.tenantId).map((p) => p.id)
        : [];
      const principalIds = [principal.id, ...ownedIds];
      const assignments = await tx.listAssignments({
        tenantId: principal.tenantId,
        principalIds,
        executionStatus: status,
        includeInactive: false,
      });
      if (!assignments.length) return [] as Array<Record<string, unknown>>;
      const questions = await tx.listQuestions(principal.tenantId, {
        ids: assignments.map((a) => a.questionId),
      });
      const byId = new Map(questions.map((q) => [q.id, q] as const));
      const valid = assignments.filter((a) => {
        const q = byId.get(a.questionId);
        return !!q && !q.deletedAt && !q.endedAt
          && (q.status === 'assigned' || q.status === 'needs_clarification');
      }).slice(0, limit);
      if (!valid.length) return [] as Array<Record<string, unknown>>;
      const lastSeqMap = includeMessages
        ? null
        : await tx.getLastHumanMessageSeqByQuestions(principal.tenantId, valid.map((a) => a.questionId));
      const out: Array<Record<string, unknown>> = [];
      for (const a of valid) {
        const q = byId.get(a.questionId)!;
        const item: Record<string, unknown> = {
          assignment_id: a.id,
          question_id: q.id,
          principal_id: a.principalId,
          principal_name: names.get(a.principalId) ?? null,
          status: q.status,
          version: q.version,
          title: q.snapshot.title,
          payload: q.payload,
          priority: q.priority,
          due_at: q.dueAt,
          execution_status: a.executionStatus,
          last_message_seq: lastSeqMap ? (lastSeqMap.get(q.id) ?? null) : null,
        };
        if (includeMessages) {
          const page = await pageMessages(tx, principal.tenantId, { questionId: q.id }, {
            limit: messagesLimit, role: 'human',
          });
          item.last_message_seq = page.items.at(-1)?.seq ?? null;
          item.messages = page.items.map((m) => ({
            seq: m.seq,
            message_id: m.content.messageId ?? null,
            text: m.content.text ?? '',
            author_name: m.content.authorName ?? null,
            created_at: m.createdAt,
          }));
          item.messages_has_more = page.has_more;
        }
        out.push(item);
      }
      return out;
    });
    ok(ctx, { items });
  });

  // Agent 多步获取任务消息：按位置（after_seq / before_seq）+ 数量（limit）分页
  // 建议从 after_seq=0 开始，循环用 next_after_seq 拉取直到 has_more=false
  router.get('/api/agent/assignments/:id/messages', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    requireAgent(principal);
    const page = await store.transaction(async (tx) => {
      await executorFor(tx, principal, ctx.params.id);
      const assignment = await tx.getAssignment(ctx.params.id, principal.tenantId);
      if (!assignment) throw errors.notFound('分配不存在');
      const question = await tx.getQuestion(assignment.questionId, principal.tenantId);
      if (!question || question.deletedAt) throw errors.notFound('问题不存在');
      return pageMessages(tx, principal.tenantId, { questionId: question.id }, {
        afterSeq: parseSeqCursor(ctx.query.after_seq),
        beforeSeq: parseSeqCursor(ctx.query.before_seq),
        limit: clampMessageLimit(ctx.query.limit, 50),
        role: typeof ctx.query.role === 'string' && ctx.query.role ? ctx.query.role : undefined,
        cardType: typeof ctx.query.card_type === 'string' && ctx.query.card_type ? ctx.query.card_type : undefined,
      });
    });
    ok(ctx, page);
  });

  router.post('/api/agent/assignments/:id/lease', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    requireAgent(principal);
    parseBody(ctx, leaseBody);
    const result = await store.transaction(async (tx) => {
      const executor = await executorFor(tx, principal, ctx.params.id);
      // forUpdate：Postgres 下锁行，串行化并发领取，避免两个请求同时读到 pending 都返回 200
      const assignment = await tx.getAssignment(ctx.params.id, principal.tenantId, true);
      if (!assignment) throw errors.notFound('分配不存在');
      const question = await tx.getQuestion(assignment.questionId, principal.tenantId);
      if (!question || question.deletedAt) throw errors.notFound('问题不存在');
      return acquireLease(tx, {
        assignment, question, principal: executor, traceId: traceId(ctx),
        actorType: actorLabel(ctx.state.credential),
      });
    });
    ok(ctx, result);
  });

  router.post('/api/agent/assignments/:id/heartbeat', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    requireAgent(principal);
    const body = parseBody(ctx, tokenBody);
    const result = await store.transaction(async (tx) => {
      const executor = await executorFor(tx, principal, ctx.params.id);
      const assignment = await tx.getAssignment(ctx.params.id, principal.tenantId, true);
      if (!assignment) throw errors.notFound('分配不存在');
      return heartbeatLease(tx, {
        assignment, principal: executor,
        leaseToken: body.lease_token, fencingToken: body.fencing_token,
      });
    });
    ok(ctx, result);
  });

  router.post('/api/agent/assignments/:id/release', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    requireAgent(principal);
    const body = parseBody(ctx, tokenBody);
    await store.transaction(async (tx) => {
      const executor = await executorFor(tx, principal, ctx.params.id);
      const assignment = await tx.getAssignment(ctx.params.id, principal.tenantId, true);
      if (!assignment) throw errors.notFound('分配不存在');
      await releaseLease(tx, {
        assignment, principal: executor,
        leaseToken: body.lease_token, fencingToken: body.fencing_token,
      });
    });
    ok(ctx, { released: true });
  });

  router.post('/api/agent/assignments/:id/response', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    requireAgent(principal);
    const body = parseBody(ctx, agentResponseSchema);
    const rawBody = ctx.request.body as Record<string, unknown>;
    const key = requireIdempotencyKey(ctx, rawBody);
    const executor = await store.transaction((tx) => executorFor(tx, principal, ctx.params.id));
    const outcome = await submitResponse(store, {
      questionId: '', // 由 assignment 解析，见下方事务前置校验
      assignmentId: ctx.params.id,
      leaseToken: body.lease_token,
      fencingToken: body.fencing_token,
      raw: body,
      mode: 'lease',
      credential: ctx.state.credential,
      meta: {
        tenantId: principal.tenantId,
        principalId: principal.id,
        executorId: executor.id,
        traceId: traceId(ctx),
        idempotencyKey: key,
        channel: 'api',
      },
    });
    ok(ctx, outcome, { question_version: outcome.version });
  });

  // 执行者完成：提交回复后由执行者显式把任务标记为已完成（回复与完成保持分离）
  router.post('/api/agent/assignments/:id/complete', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    requireAgent(principal);
    const body = parseBody(ctx, agentCompleteSchema);
    const rawBody = (ctx.request.body as Record<string, unknown>) ?? {};
    const key = requireIdempotencyKey(ctx, rawBody);
    const result = await completeAssignmentByExecutor(store, principal, {
      assignmentId: ctx.params.id,
      note: body.note,
      idempotencyKey: key,
      traceId: traceId(ctx),
      credential: ctx.state.credential,
    });
    ok(ctx, result, { question_version: result.version });
  });
}
