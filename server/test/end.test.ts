import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/db/memoryStore.js';

let closeServer: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (closeServer) { await closeServer(); closeServer = null; }
});

async function start() {
  const store = new MemoryStore();
  const server = createApp(store).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const auth = await (await fetch(`${base}/api/auth/demo`)).json();
  return {
    store,
    base,
    auth: auth.data as { humanToken: string; agentApiKey: string; agentId: string; humanId: string },
  };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() };
}

describe('结束与重开：与流程状态正交', () => {
  it('任意状态可结束；结束后冻结分配、拒绝写入；重开恢复原状态与租约能力', async () => {
    const { base, auth } = await start();
    const humanHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const agentHeaders = { 'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey };

    const created = await json(base, '/api/questions', {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'end-create-1' },
      body: JSON.stringify({
        title: '结束重开测试',
        assignee_id: auth.agentId,
        payload: { incident_id: 'INC-END-1' },
      }),
    });
    const questionId = created.body.data.question.id as string;
    const assignmentId = created.body.data.assignment.id as string;

    const lease = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'end-lease-1' }, body: '{}',
    });
    expect(lease.status).toBe(200);

    // 结束：状态保持 assigned，只写 endedAt
    const ended = await json(base, `/api/questions/${questionId}/end`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'end-1' }, body: '{}',
    });
    expect(ended.status).toBe(200);
    expect(ended.body.data.question.status).toBe('assigned');
    expect(ended.body.data.question.endedAt).toBeTruthy();
    expect(ended.body.data.alreadyEnded).toBe(false);

    // 结束后 Agent 待办不再可见，租约提交被拒绝
    for (const status of ['pending', 'released']) {
      const list = await json(base, `/api/agent/assignments?status=${status}`, {
        headers: { 'X-API-Key': auth.agentApiKey },
      });
      expect(list.body.data.items.some((x: any) => x.question_id === questionId)).toBe(false);
    }
    const rejected = await json(base, `/api/agent/assignments/${assignmentId}/response`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'end-resp-1' },
      body: JSON.stringify({
        answers: [{ field: 'risk_level', value: 'low' }],
        confidence: 0.99,
        evidence: [],
        lease_token: lease.body.data.leaseToken,
        fencing_token: lease.body.data.fencingToken,
      }),
    });
    expect(rejected.status).toBe(409);
    const messageBlocked = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'end-msg-1' },
      body: JSON.stringify({ text: '结束后还能发消息吗' }),
    });
    expect(messageBlocked.status).toBe(409);

    // 重复结束幂等
    const endAgain = await json(base, `/api/questions/${questionId}/end`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'end-2' }, body: '{}',
    });
    expect(endAgain.body.data.alreadyEnded).toBe(true);

    // 重开：清空 endedAt，回到 assigned，并恢复可领取状态
    const reopened = await json(base, `/api/questions/${questionId}/reopen`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'end-reopen-1' }, body: '{}',
    });
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.question.id).toBe(questionId);
    expect(reopened.body.data.question.endedAt).toBeNull();
    expect(reopened.body.data.question.status).toBe('assigned');
    expect(reopened.body.data.resumed).toBe(true);

    const pendingAfter = await json(base, '/api/agent/assignments?status=pending', {
      headers: { 'X-API-Key': auth.agentApiKey },
    });
    const item = pendingAfter.body.data.items.find((x: any) => x.question_id === questionId);
    expect(item).toBeTruthy();

    const lease2 = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'end-lease-2' }, body: '{}',
    });
    expect(lease2.status).toBe(200);
    const responded = await json(base, `/api/agent/assignments/${assignmentId}/response`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'end-resp-2' },
      body: JSON.stringify({
        answers: [{ field: 'risk_level', value: 'low' }],
        confidence: 0.99,
        evidence: [],
        lease_token: lease2.body.data.leaseToken,
        fencing_token: lease2.body.data.fencingToken,
        idempotency_key: 'end-resp-2',
      }),
    });
    expect(responded.status).toBe(200);
    // 回复只记录结论，任务回到进行中（不再自动完成）
    expect(responded.body.data.status).toBe('assigned');
  });

  it('完成后仍可继续聊天，结束后拒绝；没有复核通过接口', async () => {
    const { base, auth } = await start();
    const humanHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const agentHeaders = { 'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey };

    const created = await json(base, '/api/questions', {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'rev-create-1' },
      body: JSON.stringify({
        title: '完成后继续聊天',
        assignee_id: auth.agentId,
      }),
    });
    const questionId = created.body.data.question.id as string;
    const assignmentId = created.body.data.assignment.id as string;
    const lease = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'rev-lease-1' }, body: '{}',
    });
    // 高风险 + 证据齐全 + requireHumanApproval=true → 仍然直接完成
    const responded = await json(base, `/api/agent/assignments/${assignmentId}/response`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'rev-resp-1' },
      body: JSON.stringify({
        answers: [{ field: 'risk_level', value: 'high' }],
        confidence: 0.95,
        evidence: [{ type: 'citation', ref: 'doc#p1' }],
        lease_token: lease.body.data.leaseToken,
        fencing_token: lease.body.data.fencingToken,
      }),
    });
    expect(responded.body.data.status).toBe('assigned');
    expect(responded.body.data.policyHits).toContain('agent_require_human_approval');

    // 单独调用完成接口，进入已完成
    const completed = await json(base, `/api/questions/${questionId}/complete`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'rev-complete-1' }, body: '{}',
    });
    expect(completed.status).toBe(200);
    expect(completed.body.data.question.status).toBe('completed');

    // 复核接口已移除
    const reviewTasksRes = await fetch(`${base}/api/review/tasks`, { headers: humanHeaders });
    expect(reviewTasksRes.status).toBe(404);

    // 完成后仍可聊天
    const chatAfterDone = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'rev-msg-1' },
      body: JSON.stringify({ text: '完成后继续聊' }),
    });
    expect(chatAfterDone.status).toBe(201);

    // 结束 → 聊天关闭
    const ended = await json(base, `/api/questions/${questionId}/end`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'rev-end-1' }, body: '{}',
    });
    expect(ended.status).toBe(200);
    const chatAfterEnd = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'rev-msg-2' },
      body: JSON.stringify({ text: '结束后不能聊' }),
    });
    expect(chatAfterEnd.status).toBe(409);

    // 重开 → 聊天恢复
    const reopened = await json(base, `/api/questions/${questionId}/reopen`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'rev-reopen-1' }, body: '{}',
    });
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.question.status).toBe('assigned');
    const chatAfterReopen = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'rev-msg-3' },
      body: JSON.stringify({ text: '重开后继续聊' }),
    });
    expect(chatAfterReopen.status).toBe(201);
  });
});
