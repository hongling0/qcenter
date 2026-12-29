import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { uuid } from '../db/memoryStore.js';
import type { Store, Tx } from '../db/store.js';
import { errors } from '../errors.js';
import { emitEvent } from '../domain/events.js';
import { runIdempotent } from '../domain/idempotency.js';
import { assertLeaseValid, releaseLease } from '../domain/lease.js';
import { actorLabel, assertParticipant, requireScope, SCOPES } from '../domain/permissions.js';
import { validateResponse } from '../domain/validator.js';
import type { Assignment, Conclusion, Principal, Question, ResponseRecord } from '../types.js';
import type { CredentialKind } from '../domain/permissions.js';

export interface SubmitResponseMeta {
  tenantId: string;
  /** 凭证所属主体（幂等键作用域） */
  principalId: string;
  /** 实际执行者：账号代理名下 Agent 时为 Agent 主体，缺省同 principalId */
  executorId?: string;
  traceId: string | null;
  idempotencyKey: string;
  channel: string;
}

export interface SubmitResponseInput {
  questionId: string;
  assignmentId?: string;
  leaseToken?: string;
  fencingToken?: number;
  raw: Record<string, unknown>;
  /** lease = 通过 /api/agent/* 租约流程提交；direct = 通过 /api/questions/:id/reply 提交 */
  mode: 'lease' | 'direct';
  credential: CredentialKind;
  meta: SubmitResponseMeta;
}

export interface SubmitResponseOutcome {
  /** 回复已提交后的任务状态：回到 assigned（进行中），需处理人/管理员调用完成接口才进入 completed */
  status: 'assigned' | 'needs_clarification';
  questionId: string;
  version: number;
  responseId: string;
  conclusionId?: string;
  errors?: string[];
  policyHits?: string[];
  replayed?: boolean;
}

export async function submitResponse(
  store: Store,
  input: SubmitResponseInput,
): Promise<SubmitResponseOutcome> {
  const result = await store.transaction((tx) => runIdempotent<SubmitResponseOutcome>(tx, {
    tenantId: input.meta.tenantId,
    principalId: input.meta.principalId,
    operation: 'submitResponse',
    key: input.meta.idempotencyKey,
  }, input, async (tx) => {
    const principal = await tx.getPrincipal(input.meta.executorId ?? input.meta.principalId);
    if (!principal || principal.tenantId !== input.meta.tenantId) throw errors.unauthorized();
    requireScope(principal, SCOPES.responsesWrite);
    const actorType = actorLabel(input.credential);

    let questionId = input.questionId;
    if (!questionId) {
      if (!input.assignmentId) throw errors.badRequest('question_id 或 assignment_id 必填');
      const a = await tx.getAssignment(input.assignmentId, input.meta.tenantId);
      if (!a) throw errors.notFound('分配不存在');
      questionId = a.questionId;
    }
    const question = await tx.getQuestion(questionId, input.meta.tenantId);
    if (!question || question.deletedAt) throw errors.notFound('问题不存在');
    if (question.endedAt) throw errors.stateConflict('任务已结束，请先重开');
    if (question.status !== 'assigned' && question.status !== 'needs_clarification') {
      throw errors.stateConflict(`当前状态 ${question.status} 不接受响应`);
    }

    const current = await tx.getCurrentAssignment(question.id, question.tenantId);
    const assignment = input.assignmentId
      ? await tx.getAssignment(input.assignmentId, question.tenantId, input.mode === 'lease')
      : current;
    if (!assignment) throw errors.notFound('分配不存在');

    if (input.mode === 'lease') {
      assertLeaseValid({ assignment, principal, leaseToken: input.leaseToken, fencingToken: input.fencingToken });
    } else {
      assertParticipant(principal, question, current, '无权回答该问题');
    }

    const validating = await tx.casQuestionStatus(
      question.id, question.tenantId, question.status, question.version, 'validating',
    );
    if (!validating) throw errors.stateConflict('并发状态冲突，请重试');

    const outcome = validateResponse({ raw: input.raw, principal, mode: input.mode });
    const normalizedHash = createHash('sha256').update(JSON.stringify(outcome.normalized)).digest('hex');
    const response: ResponseRecord = {
      id: uuid(),
      tenantId: question.tenantId,
      questionId: question.id,
      assignmentId: assignment.id,
      principalId: principal.id,
      schemaVersion: null,
      raw: input.raw,
      normalized: outcome.normalized,
      rawHash: createHash('sha256').update(JSON.stringify(input.raw)).digest('hex'),
      normalizedHash,
      confidence: outcome.confidence,
      evidence: outcome.evidence,
      validation: {
        passed: outcome.passed,
        errors: outcome.errors,
        policyHits: outcome.policyHits,
        needsReview: outcome.needsReview,
      },
      modelVersion: input.mode === 'lease' ? (input.raw.model_version as string | null ?? null) : null,
      promptVersion: input.mode === 'lease' ? (input.raw.prompt_version as string | null ?? null) : null,
      toolCalls: Array.isArray(input.raw.tool_calls) ? input.raw.tool_calls : null,
      traceId: input.meta.traceId || uuid(),
      idempotencyKey: input.meta.idempotencyKey,
      createdAt: new Date(),
    };
    await tx.insertResponse(response);

    await emitEvent(tx, {
      tenantId: question.tenantId,
      eventType: 'response.submitted',
      aggregateId: question.id,
      version: validating.version,
      principalId: principal.id,
      traceId: input.meta.traceId,
      actorType,
      action: 'submit_response',
      payload: {
        questionId: question.id,
        responseId: response.id,
        actorType,
        actorName: principal.name,
        inboxFor: question.createdBy,
        summary: String(
          outcome.normalized.note || input.raw.reasoning_summary || JSON.stringify(outcome.normalized),
        ).slice(0, 200),
      },
    });

    if (outcome.needsClarification) {
      await advance(tx, validating, 'needs_clarification');
      await releaseIfLeased(tx, assignment, principal, input);
      await emitEvent(tx, {
        tenantId: question.tenantId,
        eventType: 'question.clarify',
        aggregateId: question.id,
        version: validating.version + 1,
        principalId: principal.id,
        traceId: input.meta.traceId,
        actorType: 'system',
        action: 'request_clarification',
        payload: {
          questionId: question.id,
          errors: outcome.errors,
          inboxFor: question.createdBy,
          text: '回复未通过校验，请补充：' + outcome.errors.join('；'),
        },
      });
      return {
        status: 'needs_clarification', questionId: question.id, version: validating.version + 1,
        responseId: response.id, errors: outcome.errors, policyHits: outcome.policyHits,
      };
    }

    // 结论由系统在收到合法回复后自动生成（不是人工复核产出），并标注生成者
    const summaryText = [input.raw.reasoning_summary, input.raw.proposed_conclusion, input.raw.note]
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const conclusion: Conclusion = {
      id: uuid(),
      tenantId: question.tenantId,
      questionId: question.id,
      responseId: response.id,
      answer: outcome.normalized,
      verdict: 'pass',
      summary: summaryText ?? '自动校验通过',
      evidence: outcome.evidence,
      confidence: outcome.confidence,
      reviewStatus: 'auto_validated',
      reviewerId: null,
      modelVersion: response.modelVersion,
      policyVersion: config.policyVersion,
      isCurrent: true,
      createdAt: new Date(),
    };
    await tx.insertConclusion(conclusion);
    // 回复与完成拆成两个接口：提交回复只记录答复与结论，任务回到「进行中」，
    // 由处理人/管理员再调用 POST /api/questions/:id/complete 才进入「已完成」。
    await advance(tx, validating, 'assigned');
    await markAssignmentDone(tx, assignment);

    await emitEvent(tx, {
      tenantId: question.tenantId,
      eventType: 'conclusion.generated',
      aggregateId: question.id,
      version: validating.version + 1,
      principalId: principal.id,
      traceId: input.meta.traceId,
      actorType: 'system',
      action: 'generate_conclusion',
      payload: {
        questionId: question.id,
        conclusionId: conclusion.id,
        verdict: conclusion.verdict,
        confidence: conclusion.confidence,
        reviewStatus: conclusion.reviewStatus,
        policyHits: outcome.policyHits,
        generatedBy: principal.id,
        generatedByName: principal.name,
        generatedByType: actorType,
        // 不写 inboxFor：结论不再投影为聊天消息卡片，仅作为领域记录与事件保留
      },
    });
    return {
      status: 'assigned', questionId: question.id, version: validating.version + 1,
      responseId: response.id, conclusionId: conclusion.id,
      ...(outcome.policyHits.length ? { policyHits: outcome.policyHits } : {}),
    };
  }));
  return { ...result.value, replayed: result.replayed };
}

async function advance(tx: Tx, question: Question, to: Question['status']): Promise<void> {
  const updated = await tx.casQuestionStatus(
    question.id, question.tenantId, 'validating', question.version, to,
  );
  if (!updated) throw errors.stateConflict('校验完成后状态转换失败');
}

/** 回复提交后结束本轮执行：分配置为 done、清空租约并推进 fencing，等待处理人/管理员确认完成 */
async function markAssignmentDone(tx: Tx, assignment: Assignment): Promise<void> {
  if (assignment.executionStatus === 'done') return;
  await tx.updateAssignment(assignment.id, {
    executionStatus: 'done',
    leaseOwner: null,
    leaseToken: null,
    leaseUntil: null,
    fencingToken: assignment.fencingToken + 1,
    releasedAt: new Date(),
  });
}

async function releaseIfLeased(
  tx: Tx, assignment: Assignment, principal: Principal, input: SubmitResponseInput,
): Promise<void> {
  if (input.mode !== 'lease' || !assignment.leaseToken) return;
  await releaseLease(tx, {
    assignment, principal,
    leaseToken: input.leaseToken || assignment.leaseToken,
    fencingToken: input.fencingToken ?? assignment.fencingToken,
  });
}
