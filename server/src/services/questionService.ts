import { config } from '../config.js';
import { uuid } from '../db/memoryStore.js';
import type { Store, Tx } from '../db/store.js';
import { errors } from '../errors.js';
import { emitEvent } from '../domain/events.js';
import { runIdempotent } from '../domain/idempotency.js';
import { GENERIC_TEMPLATE } from '../domain/genericTemplate.js';
import { actorLabel, assertParticipant, hasScope, isExecutable, requireScope, resolveExecutor, SCOPES } from '../domain/permissions.js';
import type { ActorLabel, Assignment, Principal, Question } from '../types.js';
import type { CredentialKind } from '../domain/permissions.js';

export interface CreateQuestionInput {
  title: string;
  payload?: Record<string, unknown>;
  priority?: number;
  dueAt?: Date | null;
  /** undefined = 自动路由到首个可用 Agent；null = 不分配（未分配，创建为 draft） */
  assigneeId?: string | null;
  channel?: string;
  idempotencyKey: string;
  traceId: string | null;
  credential?: CredentialKind;
}

export interface QuestionDetail {
  // 详情需带上当前处理人（assigneeId / assigneeName），与列表接口保持一致；
  // 否则前端任务卡片与标题栏会把已分配（甚至已完成）的任务显示成「未分配」
  question: Question & { createdByName: string | null; assigneeId: string | null; assigneeName: string | null };
  assignment: Assignment | null;
  conclusion: Awaited<ReturnType<Tx['getConclusion']>>;
  responses: Awaited<ReturnType<Tx['listResponses']>>;
}

export async function createQuestion(store: Store, principal: Principal, input: CreateQuestionInput) {
  const result = await store.transaction((tx) => runIdempotent(tx, {
    tenantId: principal.tenantId,
    principalId: principal.id,
    operation: 'createQuestion',
    key: input.idempotencyKey,
  }, input, async (tx) => {
    const actorType = actorTypeOf(input);
    requireScope(principal, SCOPES.questionsCreate);
    const title = input.title?.trim();
    if (!title) throw errors.badRequest('任务标题必填');

    // assigneeId === null 表示「未分配」：保持 draft，不建分配，后续可再分配
    const unassigned = input.assigneeId === null;
    let assignee: Principal | null = null;
    if (!unassigned) {
      if (input.assigneeId) {
        const found = await tx.getPrincipal(input.assigneeId);
        if (!found || found.tenantId !== principal.tenantId) throw errors.notFound('分配对象不存在');
        assignee = found;
      } else {
        assignee = await autoPickAssignee(tx, principal.tenantId, principal);
      }
    }

    const questionId = uuid();
    const now = new Date();
    const question: Question = {
      id: questionId,
      tenantId: principal.tenantId,
      templateId: GENERIC_TEMPLATE.templateId,
      templateVersionId: GENERIC_TEMPLATE.id,
      snapshot: { title, type: GENERIC_TEMPLATE.type },
      status: 'draft',
      payload: input.payload ?? {},
      priority: input.priority ?? 0,
      dueAt: input.dueAt ?? null,
      version: 0,
      createdBy: principal.id,
      supersededBy: null,
      endedAt: null,
      deletedAt: null,
      traceId: input.traceId,
      createdAt: now,
      updatedAt: now,
    };
    await tx.insertQuestion(question);

    if (unassigned) {
      await emitEvent(tx, {
        tenantId: principal.tenantId,
        eventType: 'question.created',
        aggregateId: questionId,
        version: 0,
        principalId: principal.id,
        traceId: input.traceId,
        actorType,
        action: 'create_question_unassigned',
        payload: {
          questionId,
          title,
          type: GENERIC_TEMPLATE.type,
          createdByName: principal.name,
          assigneeId: null,
          assigneeName: null,
          inboxFor: principal.id,
          text: `新问题：${title}（未分配）`,
        },
      });
      return { question, assignment: null };
    }

    const updated = await tx.casQuestionStatus(questionId, principal.tenantId, 'draft', 0, 'assigned');
    if (!updated) throw errors.stateConflict('创建问题状态转换失败');

    const assignment: Assignment = {
      id: uuid(),
      tenantId: principal.tenantId,
      questionId,
      principalId: assignee!.id,
      channel: input.channel || (isExecutable(assignee!) ? 'api' : 'web'),
      deliveryStatus: 'pending',
      executionStatus: 'pending',
      isCurrent: true,
      channelRef: null,
      leaseOwner: null,
      leaseToken: null,
      fencingToken: 0,
      leaseUntil: null,
      leaseCount: 0,
      attemptNo: 1,
      idempotencyKey: null,
      createdAt: now,
    };
    await tx.insertAssignment(assignment);

    await emitEvent(tx, {
      tenantId: principal.tenantId,
      eventType: 'question.assigned',
      aggregateId: questionId,
      version: updated.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'create_question',
      webhookUrl: assignee!.callbackUrl,
      payload: {
        questionId,
        title,
        type: GENERIC_TEMPLATE.type,
        createdByName: principal.name,
        assigneeId: assignee!.id,
        assigneeName: assignee!.name,
        inboxFor: principal.id,
        text: `新问题：${title}`,
      },
    });

    return { question: updated, assignment };
  }));
  return { ...result.value, replayed: result.replayed };
}

export async function getQuestionDetail(
  store: Store, principal: Principal, questionId: string,
): Promise<QuestionDetail> {
  return store.transaction(async (tx) => {
    const question = await tx.getQuestion(questionId, principal.tenantId);
    if (!question || question.deletedAt) throw errors.notFound('问题不存在');
    requireScope(principal, SCOPES.questionsRead);
    const assignment = await tx.getCurrentAssignment(questionId, principal.tenantId);
    assertParticipant(principal, question, assignment);
    const creator = await tx.getPrincipal(question.createdBy);
    const assignee = assignment ? await tx.getPrincipal(assignment.principalId) : null;
    return {
      question: {
        ...question,
        createdByName: creator?.name ?? null,
        assigneeId: assignment?.principalId ?? null,
        assigneeName: assignee?.name ?? null,
      },
      assignment,
      conclusion: await tx.getConclusion(questionId, principal.tenantId),
      responses: await tx.listResponses(questionId, principal.tenantId),
    };
  });
}

export async function getInbox(
  store: Store, principal: Principal, options: { messageLimit?: number } = {},
) {
  const messageLimit = options.messageLimit ?? 200;
  return store.transaction(async (tx) => {
    const assignments = await tx.listAssignments({
      tenantId: principal.tenantId,
      principalId: principal.id,
      includeInactive: true,
    });
    const created = await tx.listQuestions(principal.tenantId, { createdBy: principal.id });
    const relatedIds = [...new Set([...assignments.map((a) => a.questionId), ...created.map((q) => q.id)])];
    // 当前处理人需覆盖租户内全部分配（任务可能已分配给其他 Agent / 人工），不能只看当前主体的分配
    const currentAssignments = new Map<string, Assignment>();
    const tenantCurrent = await tx.listAssignments({
      tenantId: principal.tenantId,
      includeInactive: false,
    });
    for (const a of tenantCurrent) if (a.isCurrent) currentAssignments.set(a.questionId, a);
    const questions = (await tx.listQuestions(principal.tenantId, { ids: relatedIds }))
      .map((q) => ({ ...q, assigneeId: currentAssignments.get(q.id)?.principalId ?? null }));
    const visibleIds = new Set(questions.map((q) => q.id));
    // 收件箱仅返回最近 messageLimit 条消息（message_limit=0 时不带消息），
    // 完整消息流请通过 GET /api/questions/:id/messages 按 seq + limit 分页拉取
    const allMessages = messageLimit > 0
      ? (await tx.listMessages(principal.id, principal.tenantId))
        .filter((m) => !m.questionId || visibleIds.has(m.questionId))
      : [];
    const messages = messageLimit > 0 ? allMessages.slice(-messageLimit) : [];
    const lastSeq = await tx.getMaxEventSeq(principal.tenantId);
    const conclusions = new Map<string, NonNullable<Awaited<ReturnType<Tx['getConclusion']>>>>();
    for (const q of questions) {
      const c = await tx.getConclusion(q.id, principal.tenantId);
      if (c) conclusions.set(q.id, c);
    }
    return {
      messages,
      messages_has_more: allMessages.length > messages.length,
      last_seq: lastSeq,
      questions,
      conclusions: Object.fromEntries(conclusions),
    };
  });
}

export interface DeleteQuestionInput {
  questionId: string;
  idempotencyKey: string;
  traceId: string | null;
  credential?: CredentialKind;
}

/** 软删除任务：保留事件与审计链，从任务列表 / 收件箱中隐藏 */
export async function deleteQuestion(store: Store, principal: Principal, input: DeleteQuestionInput) {
  const result = await store.transaction((tx) => runIdempotent(tx, {
    tenantId: principal.tenantId,
    principalId: principal.id,
    operation: 'deleteQuestion',
    key: input.idempotencyKey,
  }, input, async (tx) => {
    const actorType = actorTypeOf(input);
    const question = await tx.getQuestion(input.questionId, principal.tenantId);
    if (!question) throw errors.notFound('问题不存在');
    if (question.createdBy !== principal.id && !hasScope(principal, SCOPES.questionsAdmin)) {
      throw errors.permissionDenied('只有创建人或管理员可以删除任务');
    }
    if (question.deletedAt) return { question, alreadyDeleted: true };
    const deleted = await tx.softDeleteQuestion(question.id, principal.tenantId, new Date());
    if (!deleted) throw errors.notFound('问题不存在');
    await emitEvent(tx, {
      tenantId: principal.tenantId,
      eventType: 'question.deleted',
      aggregateId: question.id,
      version: question.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'delete_question',
      payload: {
        questionId: question.id,
        inboxFor: principal.id,
        text: `任务已删除：${question.snapshot.title}`,
      },
    });
    return { question: deleted, alreadyDeleted: false };
  }));
  return { ...result.value, replayed: result.replayed };
}

export interface DeleteQuestionMessageInput {
  questionId: string;
  messageId: string;
  idempotencyKey: string;
  traceId: string | null;
  credential?: CredentialKind;
}

/** 删除单条消息（软删除）：仅从消息流/上下文中移除，事件与审计记录保留 */
export async function deleteQuestionMessage(
  store: Store, principal: Principal, input: DeleteQuestionMessageInput,
) {
  const result = await store.transaction((tx) => runIdempotent(tx, {
    tenantId: principal.tenantId,
    principalId: principal.id,
    operation: 'deleteQuestionMessage',
    key: input.idempotencyKey,
  }, input, async (tx) => {
    const actorType = actorTypeOf(input);
    requireScope(principal, SCOPES.messagesDelete, '仅具备 messages:delete 权限的主体可删除消息');
    const question = await tx.getQuestion(input.questionId, principal.tenantId);
    if (!question || question.deletedAt) throw errors.notFound('问题不存在');
    const current = await tx.getCurrentAssignment(question.id, principal.tenantId);
    if (question.createdBy !== principal.id && current?.principalId !== principal.id &&
      !hasScope(principal, SCOPES.questionsAdmin)) {
      throw errors.permissionDenied('无权删除该任务的消息');
    }
    const message = await tx.getMessage(input.messageId, principal.tenantId);
    if (!message || message.questionId !== question.id) throw errors.notFound('消息不存在');
    if (message.deletedAt) {
      return { questionId: question.id, messageId: message.id, deleted: true, alreadyDeleted: true };
    }
    await tx.softDeleteMessage(message.id, principal.tenantId, new Date());
    await emitEvent(tx, {
      tenantId: question.tenantId,
      eventType: 'message.deleted',
      aggregateId: question.id,
      version: question.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'delete_message',
      payload: {
        questionId: question.id,
        messageId: message.id,
        messageEventId: message.eventId,
        inboxFor: question.createdBy,
      },
    });
    return { questionId: question.id, messageId: message.id, deleted: true, alreadyDeleted: false };
  }));
  return { ...result.value, replayed: result.replayed };
}

export interface EndQuestionInput {
  questionId: string;
  idempotencyKey: string;
  traceId: string | null;
  credential?: CredentialKind;
}

/**
 * 结束任务：与流程状态正交的生命周期标记，任何状态都可结束。
 * 不改变 status，只写 ended_at；同时冻结当前分配（置 expired，Agent 不再能领取/续租）；
 * 重开时原样恢复。
 */
export interface CompleteQuestionInput {
  questionId: string;
  idempotencyKey: string;
  traceId: string | null;
  credential?: CredentialKind;
}

/**
 * 手动将进行中的任务标记为已完成：
 * - 处理人（当前分配的执行主体，或其所属账号）与管理员可操作；
 * - 仅「进行中」（assigned / needs_clarification）的任务可标记完成；
 * - 已结束（ended_at）的任务需先重开；
 * - 会同时结束当前分配上的租约（fencingToken + 1，旧令牌失效）。
 */
export async function completeQuestion(
  store: Store, principal: Principal, input: CompleteQuestionInput,
) {
  const result = await store.transaction((tx) => runIdempotent(tx, {
    tenantId: principal.tenantId,
    principalId: principal.id,
    operation: 'completeQuestion',
    key: input.idempotencyKey,
  }, input, async (tx) => {
    const actorType = actorTypeOf(input);
    const question = await tx.getQuestion(input.questionId, principal.tenantId);
    if (!question || question.deletedAt) throw errors.notFound('问题不存在');
    if (question.endedAt) throw errors.stateConflict('任务已结束，请先重开');

    const current = await tx.getCurrentAssignment(question.id, question.tenantId);
    const executor = current ? await resolveExecutor(tx, principal, current) : null;
    const isAdmin = hasScope(principal, SCOPES.questionsAdmin);
    if (!executor && !isAdmin) {
      throw errors.permissionDenied('只有当前处理人（或管理员）可以把任务标记为完成');
    }
    if (question.status === 'completed') return { question, alreadyCompleted: true };
    if (question.status !== 'assigned' && question.status !== 'needs_clarification') {
      throw errors.stateConflict('只有进行中的任务可以标记为完成');
    }

    const updated = await tx.casQuestionStatus(
      question.id, question.tenantId, question.status, question.version, 'completed',
    );
    if (!updated) throw errors.stateConflict('完成任务状态冲突，请重试');

    if (current && current.executionStatus !== 'done') {
      await tx.updateAssignment(current.id, {
        executionStatus: 'done',
        leaseOwner: null,
        leaseToken: null,
        leaseUntil: null,
        fencingToken: current.fencingToken + 1,
        releasedAt: new Date(),
      });
    }

    await emitEvent(tx, {
      tenantId: question.tenantId,
      eventType: 'question.completed',
      aggregateId: question.id,
      version: updated.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'complete_question_manual',
      payload: {
        questionId: question.id,
        completedBy: principal.id,
        completedByName: principal.name,
        inboxFor: question.createdBy,
        text: `任务已完成：${question.snapshot.title}（由 ${principal.name} 标记为完成）`,
      },
    });
    return { question: updated, alreadyCompleted: false };
  }));
  return { ...result.value, replayed: result.replayed };
}

export async function endQuestion(
  store: Store, principal: Principal, input: EndQuestionInput,
) {
  const result = await store.transaction((tx) => runIdempotent(tx, {
    tenantId: principal.tenantId,
    principalId: principal.id,
    operation: 'endQuestion',
    key: input.idempotencyKey,
  }, input, async (tx) => {
    const actorType = actorTypeOf(input);
    requireScope(principal, SCOPES.questionsManage, '仅具备 questions:manage 权限的主体可结束任务');
    const question = await tx.getQuestion(input.questionId, principal.tenantId);
    if (!question || question.deletedAt) throw errors.notFound('问题不存在');
    if (question.createdBy !== principal.id && !hasScope(principal, SCOPES.questionsAdmin)) {
      throw errors.permissionDenied('只有创建人或管理员可以结束任务');
    }
    if (question.endedAt) return { question, alreadyEnded: true };

    const updated = await tx.setQuestionEnded(
      question.id, question.tenantId, new Date(), question.version,
    );
    if (!updated) throw errors.stateConflict('结束任务状态冲突，请重试');

    const current = await tx.getCurrentAssignment(question.id, question.tenantId);
    if (current && current.executionStatus !== 'done') {
      await tx.updateAssignment(current.id, {
        executionStatus: 'expired',
        leaseOwner: null,
        leaseToken: null,
        leaseUntil: null,
        fencingToken: current.fencingToken + 1,
        releasedAt: new Date(),
      });
    }
    await emitEvent(tx, {
      tenantId: question.tenantId,
      eventType: 'question.ended',
      aggregateId: question.id,
      version: updated.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'end_question',
      payload: {
        questionId: question.id,
        inboxFor: question.createdBy,
        text: `任务已结束：${question.snapshot.title}`,
      },
    });
    return { question: updated, alreadyEnded: false };
  }));
  return { ...result.value, replayed: result.replayed };
}

export interface ReopenQuestionInput {
  questionId: string;
  idempotencyKey: string;
  traceId: string | null;
  credential?: CredentialKind;
}

/**
 * 重开任务：
 * - 已结束的任务：清除 ended_at，回到结束前的流程状态（同一实例，不新建），并恢复被冻结的分配；
 * - 已完成但未结束的任务：T13 创建后继 QuestionInstance 并记录 superseded_by（终态不可变）。
 */
export async function reopenQuestion(
  store: Store, principal: Principal, input: ReopenQuestionInput,
) {
  const result = await store.transaction((tx) => runIdempotent(tx, {
    tenantId: principal.tenantId,
    principalId: principal.id,
    operation: 'reopenQuestion',
    key: input.idempotencyKey,
  }, input, async (tx) => {
    const actorType = actorTypeOf(input);
    requireScope(principal, SCOPES.questionsCreate);
    const previous = await tx.getQuestion(input.questionId, principal.tenantId);
    if (!previous || previous.deletedAt) throw errors.notFound('问题不存在');
    if (previous.createdBy !== principal.id && !hasScope(principal, SCOPES.questionsAdmin)) {
      throw errors.permissionDenied();
    }

    if (previous.endedAt) {
      const resumed = await tx.setQuestionEnded(
        previous.id, previous.tenantId, null, previous.version,
      );
      if (!resumed) throw errors.stateConflict('重开任务状态冲突，请重试');

      let current = await tx.getCurrentAssignment(previous.id, previous.tenantId);
      if (current && current.executionStatus === 'expired' &&
        (previous.status === 'assigned' || previous.status === 'needs_clarification')) {
        current = await tx.updateAssignment(current.id, {
          executionStatus: 'pending',
          releasedAt: null,
        });
      }

      await emitEvent(tx, {
        tenantId: previous.tenantId,
        eventType: 'question.reopened',
        aggregateId: previous.id,
        version: resumed.version,
        principalId: principal.id,
        traceId: input.traceId,
        actorType,
        action: 'reopen_question',
        payload: {
          questionId: previous.id,
          inboxFor: previous.createdBy,
          text: `任务已重开：${previous.snapshot.title}`,
        },
      });
      return {
        question: resumed,
        assignment: current,
        previousQuestionId: previous.id,
        resumed: true,
      };
    }

    if (previous.status !== 'completed') throw errors.stateConflict('只有已结束或已完成的任务可以重开');
    if (previous.supersededBy) throw errors.stateConflict('该任务已重新启用，请前往后继任务');

    const currentAssignment = await tx.getCurrentAssignment(previous.id, principal.tenantId);
    const previousAssignee = currentAssignment
      ? await tx.getPrincipal(currentAssignment.principalId)
      : null;
    let assignee: Principal;
    if (previousAssignee && previousAssignee.status === 'active') {
      assignee = previousAssignee;
    } else {
      const candidates = (await tx.listPrincipals(principal.tenantId))
        .filter((p) => isExecutable(p) && p.status === 'active');
      assignee = candidates[0] ?? principal;
    }

    const now = new Date();
    const newId = uuid();
    const question: Question = {
      id: newId,
      tenantId: principal.tenantId,
      templateId: previous.templateId,
      templateVersionId: previous.templateVersionId,
      snapshot: previous.snapshot,
      status: 'draft',
      payload: { ...previous.payload },
      priority: previous.priority,
      dueAt: previous.dueAt,
      version: 0,
      createdBy: principal.id,
      supersededBy: null,
      endedAt: null,
      deletedAt: null,
      traceId: input.traceId,
      createdAt: now,
      updatedAt: now,
    };
    await tx.insertQuestion(question);
    const updated = await tx.casQuestionStatus(newId, principal.tenantId, 'draft', 0, 'assigned');
    if (!updated) throw errors.stateConflict('重新启用状态转换失败');

    const assignment: Assignment = {
      id: uuid(),
      tenantId: principal.tenantId,
      questionId: newId,
      principalId: assignee.id,
      channel: isExecutable(assignee) ? 'api' : 'web',
      deliveryStatus: 'pending',
      executionStatus: 'pending',
      isCurrent: true,
      channelRef: null,
      leaseOwner: null,
      leaseToken: null,
      fencingToken: 0,
      leaseUntil: null,
      leaseCount: 0,
      attemptNo: 1,
      idempotencyKey: null,
      createdAt: now,
    };
    await tx.insertAssignment(assignment);
    const linked = await tx.updateQuestion(previous.id, principal.tenantId, { supersededBy: newId });
    if (!linked) throw errors.stateConflict('关联原任务失败');

    await emitEvent(tx, {
      tenantId: principal.tenantId,
      eventType: 'question.reopened',
      aggregateId: previous.id,
      version: previous.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'reopen_question',
      payload: {
        questionId: previous.id,
        successorId: newId,
        inboxFor: principal.id,
        text: `该任务已重新启用，新任务：${newId.slice(0, 8)}`,
      },
    });
    await emitEvent(tx, {
      tenantId: principal.tenantId,
      eventType: 'question.assigned',
      aggregateId: newId,
      version: updated.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'reopen_question',
      webhookUrl: assignee.callbackUrl,
      payload: {
        questionId: newId,
        title: previous.snapshot.title,
        type: previous.snapshot.type,
        options: previous.snapshot.options,
        assigneeId: assignee.id,
        assigneeName: assignee.name,
        supersedesQuestionId: previous.id,
        inboxFor: principal.id,
        text: `重新启用自 ${previous.id.slice(0, 8)}`,
      },
    });

    return { question: updated, assignment, previousQuestionId: previous.id };
  }));
  return { ...result.value, replayed: result.replayed };
}

export interface ReassignQuestionInput {
  questionId: string;
  assigneeId?: string;
  reason?: string;
  idempotencyKey: string;
  traceId: string | null;
  credential?: CredentialKind;
}

/** T14：把未终态任务改派给其他处理人/ Agent，旧分配失效并释放租约 */
export async function reassignQuestion(
  store: Store, principal: Principal, input: ReassignQuestionInput,
) {
  const result = await store.transaction((tx) => runIdempotent(tx, {
    tenantId: principal.tenantId,
    principalId: principal.id,
    operation: 'reassignQuestion',
    key: input.idempotencyKey,
  }, input, async (tx) => {
    const actorType = actorTypeOf(input);
    requireScope(principal, SCOPES.questionsCreate);
    const question = await tx.getQuestion(input.questionId, principal.tenantId);
    if (!question) throw errors.notFound('问题不存在');
    if (question.createdBy !== principal.id && !hasScope(principal, SCOPES.questionsAdmin)) {
      throw errors.permissionDenied();
    }
    if (question.endedAt) throw errors.stateConflict('任务已结束，请先重开');
    const current = await tx.getCurrentAssignment(question.id, principal.tenantId);
    // 未分配的 draft 任务可以「首次分配」；已分配任务可改派
    const isUnassigned = question.status === 'draft' && !current;
    if (!isUnassigned && !['assigned', 'needs_clarification'].includes(question.status)) {
      throw errors.stateConflict('当前状态不可重新分配');
    }

    let assignee: Principal;
    if (input.assigneeId) {
      const found = await tx.getPrincipal(input.assigneeId);
      if (!found || found.tenantId !== principal.tenantId || found.status !== 'active') {
        throw errors.notFound('分配对象不存在或未启用');
      }
      assignee = found;
    } else {
      const candidates = (await tx.listPrincipals(principal.tenantId))
        .filter((p) => isExecutable(p) && p.status === 'active');
      assignee = candidates[0] ?? principal;
    }
    if (current?.principalId === assignee.id) throw errors.stateConflict('处理人未发生变化');

    const now = new Date();
    if (current) {
      await tx.updateAssignment(current.id, {
        isCurrent: false,
        executionStatus: 'released',
        leaseOwner: null,
        leaseToken: null,
        leaseUntil: null,
        fencingToken: current.fencingToken + 1,
        releasedAt: now,
      });
    }
    const assignment: Assignment = {
      id: uuid(),
      tenantId: principal.tenantId,
      questionId: question.id,
      principalId: assignee.id,
      channel: isExecutable(assignee) ? 'api' : 'web',
      deliveryStatus: 'pending',
      executionStatus: 'pending',
      isCurrent: true,
      channelRef: null,
      leaseOwner: null,
      leaseToken: null,
      fencingToken: 0,
      leaseUntil: null,
      leaseCount: 0,
      attemptNo: (current?.attemptNo ?? 0) + 1,
      idempotencyKey: null,
      createdAt: now,
    };
    await tx.insertAssignment(assignment);
    const nextStatus = isUnassigned ? 'assigned' : question.status;
    const updated = await tx.casQuestionStatus(
      question.id, principal.tenantId, question.status, question.version, nextStatus,
    );
    if (!updated) throw errors.stateConflict('重新分配状态更新失败');

    await emitEvent(tx, {
      tenantId: principal.tenantId,
      eventType: 'question.reassigned',
      aggregateId: question.id,
      version: updated.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'reassign_question',
      webhookUrl: assignee.callbackUrl,
      payload: {
        questionId: question.id,
        fromAssigneeId: current?.principalId ?? null,
        toAssigneeId: assignee.id,
        assigneeName: assignee.name,
        reason: input.reason ?? null,
        inboxFor: question.createdBy,
        text: isUnassigned
          ? `已分配给 ${assignee.name}`
          : `已重新分配给 ${assignee.name}${input.reason ? `：${input.reason}` : ''}`,
      },
    });

    return { question: updated, assignment, previousAssigneeId: current?.principalId ?? null };
  }));
  return { ...result.value, replayed: result.replayed };
}

export interface PostQuestionMessageInput {
  questionId: string;
  text: string;
  idempotencyKey: string;
  traceId: string | null;
  credential?: CredentialKind;
}

/** 人在任务聊天流中发消息：写入事件与投影，并可通过 Outbox 推送给当前 Agent */
export async function postQuestionMessage(
  store: Store, principal: Principal, input: PostQuestionMessageInput,
) {
  const result = await store.transaction((tx) => runIdempotent(tx, {
    tenantId: principal.tenantId,
    principalId: principal.id,
    operation: 'postQuestionMessage',
    key: input.idempotencyKey,
  }, input, async (tx) => {
    const actorType = actorTypeOf(input);
    requireScope(principal, SCOPES.messagesWrite, '仅具备 messages:write 权限的主体可发送消息');
    const question = await tx.getQuestion(input.questionId, principal.tenantId);
    if (!question || question.deletedAt) throw errors.notFound('问题不存在');
    const current = await tx.getCurrentAssignment(question.id, principal.tenantId);
    if (question.createdBy !== principal.id && current?.principalId !== principal.id &&
      !hasScope(principal, SCOPES.questionsAdmin)) {
      throw errors.permissionDenied('无权向该任务发送消息');
    }
    // 聊天始终可用，只有「结束」才关闭
    if (question.endedAt) throw errors.stateConflict('任务已结束，请先重开');
    const assignee = current ? await tx.getPrincipal(current.principalId) : null;
    const messageId = uuid();
    const event = await emitEvent(tx, {
      tenantId: question.tenantId,
      eventType: 'question.message',
      aggregateId: question.id,
      version: question.version,
      principalId: principal.id,
      traceId: input.traceId,
      actorType,
      action: 'post_message',
      webhookUrl: isExecutable(assignee) ? assignee?.callbackUrl ?? null : null,
      payload: {
        questionId: question.id,
        messageId,
        text: input.text,
        summary: input.text,
        actorType,
        authorId: principal.id,
        authorName: principal.name,
        assigneeId: assignee?.id ?? null,
        assigneeName: assignee?.name ?? null,
        inboxFor: question.createdBy,
      },
    });
    // 已完成的任务被指派给 Agent 时，人工追问要能让 Agent 继续接手：
    // 将状态从 completed 拉回 assigned（同一实例），并重置租约次数；
    // 另外回复后分配为 done（任务仍为进行中），新消息也要把分配放回 released 才能重新领取。
    let reactivated = false;
    if (isExecutable(assignee) && current) {
      let backVersion: number | null = null;
      if (question.status === 'completed') {
        const back = await tx.casQuestionStatus(
          question.id, question.tenantId, 'completed', question.version, 'assigned',
        );
        if (back) {
          reactivated = true;
          backVersion = back.version;
          await emitEvent(tx, {
            tenantId: question.tenantId,
            eventType: 'question.reactivated',
            aggregateId: question.id,
            version: back.version,
            principalId: null,
            traceId: input.traceId,
            actorType: 'system',
            action: 'reactivate_for_followup',
            payload: {
              questionId: question.id,
              // 不再投影为聊天系统通知（仅保留事件本身）
            },
          });
        }
      }
      if (reactivated || (question.status === 'assigned' && current.executionStatus === 'done')) {
        await tx.updateAssignment(current.id, {
          executionStatus: 'released',
          leaseOwner: null,
          leaseToken: null,
          leaseUntil: null,
          leaseCount: 0,
          fencingToken: current.fencingToken + 1,
          releasedAt: new Date(),
        });
      }
      void backVersion;
    }
    return {
      messageId,
      questionId: question.id,
      eventId: event.eventId,
      seq: event.seq,
      assigneeId: assignee?.id ?? null,
      /** 处理人是否具备 Agent 执行能力（能力标签，非主体类型） */
      assigneeType: assignee ? (isExecutable(assignee) ? 'agent' : 'human') : null,
      reactivated,
    };
  }));
  return { ...result.value, replayed: result.replayed };
}

function actorTypeOf(input: { credential?: CredentialKind }): ActorLabel {
  return actorLabel(input.credential ?? 'session');
}

/** 自动路由：排除创建人本人，优先选独立执行 Agent；没有时回退到创建人自己 */
async function autoPickAssignee(tx: Tx, tenantId: string, creator: Principal): Promise<Principal> {
  const candidates = (await tx.listPrincipals(tenantId))
    .filter((p) => p.status === 'active' && isExecutable(p) && p.id !== creator.id);
  const dedicated = candidates.filter((p) => p.ownerId !== null);
  return dedicated[0] ?? candidates[0] ?? creator;
}

export function policyVersion() { return config.policyVersion; }
