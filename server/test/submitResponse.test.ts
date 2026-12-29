import { describe, expect, it } from 'vitest';
import { DEMO_AGENT, DEMO_HUMAN, DEMO_TENANT, MemoryStore } from '../src/db/memoryStore.js';
import { AppError } from '../src/errors.js';
import { completeQuestion, createQuestion, getQuestionDetail } from '../src/services/questionService.js';
import { submitResponse } from '../src/services/submitResponse.js';

async function setup() {
  const store = new MemoryStore();
  const principal = (await store.transaction((tx) => tx.getPrincipal(DEMO_HUMAN)))!;
  const created = await createQuestion(store, principal, {
    title: '通用任务',
    assigneeId: DEMO_HUMAN,
    idempotencyKey: 'create-1',
    traceId: 'trace-1',
  });
  return { store, principal, questionId: created.question.id };
}

describe('submitResponse 统一领域入口', () => {
  it('人侧有效回复只记录结论并回到进行中，不自动完成；需单独调用完成接口', async () => {
    const { store, questionId } = await setup();
    const outcome = await submitResponse(store, {
      questionId,
      raw: { answers: [{ field: 'risk_level', value: 'medium' }], note: '本周风险可控' },
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_HUMAN, traceId: 't2', idempotencyKey: 'reply-1', channel: 'web' },
    });
    expect(outcome.status).toBe('assigned');

    const detail = await store.transaction(async (tx) => ({
      question: await tx.getQuestion(questionId),
      conclusion: await tx.getConclusion(questionId),
      responses: await tx.listResponses(questionId, DEMO_TENANT),
      messages: await tx.listMessages(DEMO_HUMAN, DEMO_TENANT),
      outbox: await tx.listOutboxPending(100),
    }));
    expect(detail.question?.status).toBe('assigned');
    expect(detail.question?.version).toBe(3);
    expect(detail.conclusion?.reviewStatus).toBe('auto_validated');
    expect(detail.responses).toHaveLength(1);
    expect(detail.messages.map((m) => m.cardType)).toEqual(
      expect.arrayContaining(['question_card', 'reply_bubble']),
    );
    // 结论不再作为聊天卡片投递
    expect(detail.messages.some((m) => m.cardType === 'conclusion_card')).toBe(false);
    // sse 目标改走进程内事件总线，不再写入 outbox（只有 webhook 才落库）
    expect(detail.outbox.filter((o) => o.target === 'sse')).toHaveLength(0);

    // 回复与完成是两个接口：再调完成接口才进入 completed
    const { store: s2, principal, questionId: qid } = { store, principal: (await store.transaction((tx) => tx.getPrincipal(DEMO_HUMAN)))!, questionId };
    const done = await completeQuestion(s2, principal, { questionId: qid, idempotencyKey: 'complete-1', traceId: 't2c' });
    expect(done.question.status).toBe('completed');
  });

  it('不再有模板字段校验：纯文本答复只回到进行中，note 进入结论与摘要', async () => {
    const { store, questionId } = await setup();
    const outcome = await submitResponse(store, {
      questionId,
      raw: { note: '已确认，无风险' },
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_HUMAN, traceId: 't3', idempotencyKey: 'reply-text-1', channel: 'web' },
    });
    expect(outcome.status).toBe('assigned');
    const conclusion = await store.transaction((tx) => tx.getConclusion(questionId));
    expect(conclusion?.answer).toMatchObject({ note: '已确认，无风险' });
    expect(conclusion?.summary).toContain('已确认');
  });

  it('幂等键重放不重复写入；同键不同内容返回 409', async () => {
    const { store, questionId } = await setup();
    const input = {
      questionId,
      raw: { answers: [{ field: 'risk_level', value: 'low' }] },
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_HUMAN, traceId: 't5', idempotencyKey: 'reply-idem', channel: 'web' },
    };
    const a = await submitResponse(store, input);
    const b = await submitResponse(store, input);
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(true);
    expect(b.responseId).toBe(a.responseId);

    const responses = await store.transaction((tx) => tx.listResponses(questionId, DEMO_TENANT));
    expect(responses).toHaveLength(1);

    await expect(submitResponse(store, {
      ...input,
      raw: { answers: [{ field: 'risk_level', value: 'high' }], evidence: [{ ref: 'x' }] },
    })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('终态问题拒绝再次提交（STATE_CONFLICT）', async () => {
    const { store, principal, questionId } = await setup();
    await submitResponse(store, {
      questionId,
      raw: { answers: [{ field: 'risk_level', value: 'low' }] },
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_HUMAN, traceId: 't6', idempotencyKey: 'r1', channel: 'web' },
    });
    // 回复后仍为进行中，单独调用完成接口进入终态 completed
    await completeQuestion(store, principal, { questionId, idempotencyKey: 'complete-2', traceId: 't6c' });
    await expect(submitResponse(store, {
      questionId,
      raw: { answers: [{ field: 'risk_level', value: 'low' }] },
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_HUMAN, traceId: 't7', idempotencyKey: 'r2', channel: 'web' },
    })).rejects.toBeInstanceOf(AppError);
    await expect(submitResponse(store, {
      questionId,
      raw: { answers: [{ field: 'risk_level', value: 'low' }] },
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_HUMAN, traceId: 't7', idempotencyKey: 'r2', channel: 'web' },
    })).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  });

  it('按 event_log 重建投影保持幂等', async () => {
    const { store, questionId } = await setup();
    await submitResponse(store, {
      questionId,
      raw: { answers: [{ field: 'risk_level', value: 'low' }] },
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_HUMAN, traceId: 't8', idempotencyKey: 'r3', channel: 'web' },
    });
    const { rebuildProjections } = await import('../src/services/projector.js');
    const added = await rebuildProjections(store, DEMO_TENANT);
    expect(added).toBe(0);
  });

  it('任务详情返回当前处理人 assigneeId / assigneeName（含已完成任务），不再显示未分配', async () => {
    const { store, principal, questionId } = await setup();
    await submitResponse(store, {
      questionId,
      raw: { note: '完成了' },
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_HUMAN, traceId: 't9', idempotencyKey: 'r9', channel: 'web' },
    });
    await completeQuestion(store, principal, { questionId, idempotencyKey: 'complete-detail-1', traceId: 't9c' });
    const detail = await getQuestionDetail(store, principal, questionId);
    expect(detail.question.status).toBe('completed');
    expect(detail.question.assigneeId).toBe(DEMO_HUMAN);
    expect(detail.question.assigneeName).toBe('demo-user');
    expect(detail.assignment?.principalId).toBe(DEMO_HUMAN);
  });
});
