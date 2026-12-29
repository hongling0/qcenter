import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { DEMO_AGENT, DEMO_HUMAN, DEMO_TENANT, MemoryStore } from '../src/db/memoryStore.js';
import { acquireLease, heartbeatLease, reclaimExpiredLeases } from '../src/domain/lease.js';
import { completeQuestion, createQuestion } from '../src/services/questionService.js';
import { submitResponse } from '../src/services/submitResponse.js';

afterEach(() => vi.useRealTimers());

async function setup() {
  const store = new MemoryStore();
  const human = (await store.transaction((tx) => tx.getPrincipal(DEMO_HUMAN)))!;
  const agent = (await store.transaction((tx) => tx.getPrincipal(DEMO_AGENT)))!;
  const created = await createQuestion(store, human, {
    title: 'Agent 租约测试',
    assigneeId: DEMO_AGENT,
    idempotencyKey: 'create-agent-1',
    traceId: 'ta-1',
  });
  return { store, human, agent, assignment: created.assignment, questionId: created.question.id };
}

describe('Agent 租约', () => {
  it('lease → heartbeat → response 直接完成，策略命中只做记录', async () => {
    const { store, agent, assignment, questionId } = await setup();
    const lease = await store.transaction(async (tx) => {
      const q = (await tx.getQuestion(questionId))!;
      const a = (await tx.getCurrentAssignment(questionId))!;
      return acquireLease(tx, { assignment: a, question: q, principal: agent, traceId: 'ta-2' });
    });
    expect(lease.fencingToken).toBe(1);

    const renewed = await store.transaction(async (tx) =>
      heartbeatLease(tx, { assignment: (await tx.getAssignment(assignment.id))!, principal: agent, ...lease }));
    expect(renewed.leaseUntil.getTime()).toBeGreaterThanOrEqual(lease.leaseUntil.getTime());

    const outcome = await submitResponse(store, {
      questionId,
      assignmentId: assignment.id,
      leaseToken: lease.leaseToken,
      fencingToken: lease.fencingToken,
      raw: {
        answers: [{ field: 'risk_level', value: 'high' }],
        confidence: 0.91,
        evidence: [{ type: 'citation', ref: 'doc#p3' }],
        model_version: 'demo-agent-v1',
        reasoning_summary: '高风险，建议人工复核',
      },
      mode: 'lease',
      credential: 'api_key',
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_AGENT, traceId: 'ta-3', idempotencyKey: 'agent-reply-1', channel: 'api' },
    });
    // DEMO_AGENT 注册时 requireHumanApproval=true，但没有人工复核门槛；回复只记录结论并回到进行中
    expect(outcome.status).toBe('assigned');
    expect(outcome.policyHits).toContain('agent_require_human_approval');
    const detail = await store.transaction(async (tx) => ({
      question: (await tx.getQuestion(questionId))!,
      conclusion: (await tx.getConclusion(questionId))!,
    }));
    expect(detail.question.status).toBe('assigned');
    expect(detail.conclusion.reviewStatus).toBe('auto_validated');
    expect(detail.conclusion.answer).toMatchObject({ risk_level: 'high' });

    // 完成需单独调用完成接口
    const done = await completeQuestion(store, agent, { questionId, idempotencyKey: 'agent-complete-1', traceId: 'ta-3c' });
    expect(done.question.status).toBe('completed');
  });

  it('租约超时回收后旧 token 提交返回 LEASE_LOST（防 ABA）', async () => {
    vi.useFakeTimers();
    const { store, agent, assignment, questionId } = await setup();
    const lease = await store.transaction(async (tx) => {
      const q = (await tx.getQuestion(questionId))!;
      const a = (await tx.getCurrentAssignment(questionId))!;
      return acquireLease(tx, { assignment: a, question: q, principal: agent, traceId: 'ta-5' });
    });

    vi.setSystemTime(Date.now() + config.leaseTtlSec * 1000 + 5000);
    const reclaimed = await reclaimExpiredLeases(store);
    expect(reclaimed).toBe(1);

    await expect(submitResponse(store, {
      questionId,
      assignmentId: assignment.id,
      leaseToken: lease.leaseToken,
      fencingToken: lease.fencingToken,
      raw: {
        answers: [{ field: 'risk_level', value: 'low' }],
        confidence: 0.99,
        evidence: [],
      },
      mode: 'lease',
      credential: 'api_key',
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_AGENT, traceId: 'ta-6', idempotencyKey: 'agent-stale', channel: 'api' },
    })).rejects.toMatchObject({ code: 'LEASE_LOST' });
  });

  it('无租约或错误 token 的 Agent 提交被拒绝', async () => {
    const { store, assignment, questionId } = await setup();
    await expect(submitResponse(store, {
      questionId,
      assignmentId: assignment.id,
      raw: { answers: [{ field: 'risk_level', value: 'low' }], confidence: 0.95 },
      mode: 'lease',
      credential: 'api_key',
      meta: { tenantId: DEMO_TENANT, principalId: DEMO_AGENT, traceId: 'ta-7', idempotencyKey: 'agent-no-lease', channel: 'api' },
    })).rejects.toMatchObject({ code: 'LEASE_LOST' });
  });

  it('并发领取租约只有一个成功（事务串行化，不再出现两个 200）', async () => {
    const { store, agent, assignment, questionId } = await setup();
    const tryLease = () => store.transaction(async (tx) => {
      const q = (await tx.getQuestion(questionId))!;
      const a = (await tx.getAssignment(assignment.id))!;
      return acquireLease(tx, { assignment: a, question: q, principal: agent, traceId: 'ta-race' });
    });
    const results = await Promise.allSettled([tryLease(), tryLease(), tryLease()]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    for (const r of rejected) expect((r.reason as { code?: string }).code).toBe('STATE_CONFLICT');
    const saved = await store.transaction((tx) => tx.getAssignment(assignment.id));
    expect(saved!.executionStatus).toBe('leased');
    expect(saved!.fencingToken).toBe(1);
  });

  it('事务内嵌套调用 store.transaction 复用外层工作副本，不死锁也不丢写', async () => {
    const { store, assignment } = await setup();
    const started = Date.now();
    await store.transaction(async (tx) => {
      await tx.updateAssignment(assignment.id, { executionStatus: 'released' });
      // 嵌套事务应直接复用外层 tx，看到未提交的改动
      const nested = await store.transaction(async (inner) => {
        const seen = await inner.getAssignment(assignment.id);
        expect(seen!.executionStatus).toBe('released');
        await inner.updateAssignment(assignment.id, { fencingToken: 99 });
        return 'nested-ok';
      });
      expect(nested).toBe('nested-ok');
    });
    const saved = await store.transaction((tx) => tx.getAssignment(assignment.id));
    expect(saved!.executionStatus).toBe('released');
    expect(saved!.fencingToken).toBe(99);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('心跳不消耗续约次数；达到续约上限回收后回到 released 并可再次领取（任务不会卡死）', async () => {
    vi.useFakeTimers();
    const { store, agent, assignment, questionId } = await setup();
    const lease = await store.transaction(async (tx) => {
      const q = (await tx.getQuestion(questionId))!;
      const a = (await tx.getCurrentAssignment(questionId))!;
      return acquireLease(tx, { assignment: a, question: q, principal: agent, traceId: 'ta-hb' });
    });

    // 连续心跳多次，不应累加 leaseCount
    for (let i = 0; i < config.leaseMaxRenewals + 3; i++) {
      await store.transaction(async (tx) => heartbeatLease(tx, {
        assignment: (await tx.getAssignment(assignment.id))!, principal: agent, ...lease,
      }));
    }
    const afterHb = await store.transaction((tx) => tx.getAssignment(assignment.id));
    expect(afterHb!.leaseCount).toBe(1);

    // 模拟已达到续约上限且租约超时：回收后应回到 released 并重置计数，而不是永久 expired
    await store.transaction((tx) => tx.updateAssignment(assignment.id, { leaseCount: config.leaseMaxRenewals }));
    vi.setSystemTime(Date.now() + config.leaseTtlSec * 1000 + 5000);
    expect(await reclaimExpiredLeases(store)).toBe(1);
    const reclaimed = await store.transaction((tx) => tx.getAssignment(assignment.id));
    expect(reclaimed!.executionStatus).toBe('released');
    expect(reclaimed!.leaseCount).toBe(0);

    const next = await store.transaction(async (tx) => {
      const q = (await tx.getQuestion(questionId))!;
      const a = (await tx.getCurrentAssignment(questionId))!;
      return acquireLease(tx, { assignment: a, question: q, principal: agent, traceId: 'ta-hb-2' });
    });
    expect(next.fencingToken).toBe(reclaimed!.fencingToken + 1);
  });
});
