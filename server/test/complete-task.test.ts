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
  const demo = await (await fetch(`${base}/api/auth/demo`)).json();
  return { store, base, demo: demo.data as { humanToken: string; agentApiKey: string; agentId: string; humanId: string } };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() as any };
}

function headers(token: string, extra: Record<string, string> = {}) {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...extra };
}

function agentHeaders(apiKey: string, extra: Record<string, string> = {}) {
  return { 'Content-Type': 'application/json', 'X-API-Key': apiKey, ...extra };
}

/** 用账号令牌注册一个独立的纯执行 Agent，返回 { id, apiKey } */
async function registerAgent(base: string, humanToken: string, name: string) {
  const res = await json(base, '/api/agents/register', {
    method: 'POST', headers: headers(humanToken),
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  return { id: res.body.data.agent_id as string, apiKey: res.body.data.api_key as string };
}

describe('任务状态：进行中 / 完成 / 结束', () => {
  it('分配者（处理人）可把进行中的任务标记为完成，非处理人不可', async () => {
    const { base, demo } = await start();
    const other = await registerAgent(base, demo.humanToken, 'other-agent');

    const created = await json(base, '/api/questions', {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'cp-create-1' }),
      body: JSON.stringify({ title: '手动完成任务', assignee_id: demo.agentId }),
    });
    expect(created.status).toBe(201);
    const questionId = created.body.data.question.id as string;
    expect(created.body.data.question.status).toBe('assigned');

    // 非处理人（另一个 Agent）不能标记完成
    const byOther = await json(base, `/api/questions/${questionId}/complete`, {
      method: 'POST', headers: agentHeaders(other.apiKey, { 'Idempotency-Key': 'cp-complete-other' }), body: '{}',
    });
    expect(byOther.status).toBe(403);

    // 处理人（本次分配的 Agent）可以标记完成
    const done = await json(base, `/api/questions/${questionId}/complete`, {
      method: 'POST', headers: agentHeaders(demo.agentApiKey, { 'Idempotency-Key': 'cp-complete-agent' }), body: '{}',
    });
    expect(done.status).toBe(200);
    expect(done.body.data.question.status).toBe('completed');
    expect(done.body.data.alreadyCompleted).toBe(false);

    const detail = await json(base, `/api/questions/${questionId}`, {
      headers: { Authorization: `Bearer ${demo.humanToken}` },
    });
    expect(detail.body.data.question.status).toBe('completed');
    expect(detail.body.data.assignment.executionStatus).toBe('done');

    // 重复标记幂等
    const again = await json(base, `/api/questions/${questionId}/complete`, {
      method: 'POST', headers: agentHeaders(demo.agentApiKey, { 'Idempotency-Key': 'cp-complete-agent-2' }), body: '{}',
    });
    expect(again.status).toBe(200);
    expect(again.body.data.alreadyCompleted).toBe(true);
  });

  it('发布者（创建人）可将任务改为已结束；已结束的任务不能标记完成，重开后可继续', async () => {
    const { base, demo } = await start();
    const agent = await registerAgent(base, demo.humanToken, 'worker-a');
    const created = await json(base, '/api/questions', {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'cp-create-2' }),
      body: JSON.stringify({ title: '发布者结束任务', assignee_id: agent.id }),
    });
    const questionId = created.body.data.question.id as string;

    // 非发布者（处理人 Agent）不能结束任务
    const endByAgent = await json(base, `/api/questions/${questionId}/end`, {
      method: 'POST', headers: agentHeaders(agent.apiKey, { 'Idempotency-Key': 'cp-end-agent' }), body: '{}',
    });
    expect(endByAgent.status).toBe(403);

    // 发布者可以改为已结束
    const ended = await json(base, `/api/questions/${questionId}/end`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'cp-end-owner' }), body: '{}',
    });
    expect(ended.status).toBe(200);
    expect(ended.body.data.question.endedAt).toBeTruthy();

    // 已结束 -> 不能标记完成
    const completeEnded = await json(base, `/api/questions/${questionId}/complete`, {
      method: 'POST', headers: agentHeaders(agent.apiKey, { 'Idempotency-Key': 'cp-complete-ended' }), body: '{}',
    });
    expect(completeEnded.status).toBe(409);

    // 发布者重开后，处理人可继续标记完成
    const reopened = await json(base, `/api/questions/${questionId}/reopen`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'cp-reopen' }), body: '{}',
    });
    expect(reopened.status).toBe(200);
    const done = await json(base, `/api/questions/${questionId}/complete`, {
      method: 'POST', headers: agentHeaders(agent.apiKey, { 'Idempotency-Key': 'cp-complete-after-reopen' }), body: '{}',
    });
    expect(done.status).toBe(200);
    expect(done.body.data.question.status).toBe('completed');
  });

  it('处理人标记完成会作废已领取的租约（旧令牌提交返回 409）', async () => {
    const { base, demo } = await start();
    const created = await json(base, '/api/questions', {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'cp-create-3' }),
      body: JSON.stringify({ title: '完成即释放租约', assignee_id: demo.agentId }),
    });
    const questionId = created.body.data.question.id as string;
    const assignmentId = created.body.data.assignment.id as string;

    const lease = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST', headers: agentHeaders(demo.agentApiKey, { 'Idempotency-Key': 'cp-lease-1' }), body: '{}',
    });
    expect(lease.status).toBe(200);

    // 派发者的账号（管理员 / 处理人的所有者）可代其标记完成
    const done = await json(base, `/api/questions/${questionId}/complete`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'cp-complete-owner' }), body: '{}',
    });
    expect(done.status).toBe(200);
    expect(done.body.data.question.status).toBe('completed');

    const stale = await json(base, `/api/agent/assignments/${assignmentId}/response`, {
      method: 'POST', headers: agentHeaders(demo.agentApiKey, { 'Idempotency-Key': 'cp-resp-stale' }),
      body: JSON.stringify({
        answers: [{ field: 'risk_level', value: 'low' }],
        confidence: 0.9,
        evidence: [],
        lease_token: lease.body.data.leaseToken,
        fencing_token: lease.body.data.fencingToken,
      }),
    });
    expect(stale.status).toBe(409);
  });
});
