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
  return { store, base };
}

async function json(base: string, pathname: string, opts: RequestInit = {}) {
  const res = await fetch(base + pathname, opts);
  return { status: res.status, body: await res.json() as any };
}

function headers(token?: string, extra: Record<string, string> = {}) {
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

async function register(base: string, username: string) {
  const res = await json(base, '/api/auth/register', {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ username, password: 'secret123', display_name: username }),
  });
  expect(res.status).toBe(201);
  return { token: res.body.data.token as string, principalId: res.body.data.principal.id as string };
}

describe('账号代理名下 Agent：创建任务后无需先发消息即可自动开始', () => {
  it('账号自身 API Key 可发现名下 Agent 的分配并自动领取租约、提交回复', async () => {
    const { base, store } = await start();
    const { token, principalId } = await register(base, 'owner_auto');
    const createdAgent = await json(base, '/api/account/agents', {
      method: 'POST',
      headers: headers(token, { 'Idempotency-Key': 'owned-create-agent' }),
      body: JSON.stringify({ name: 'bound-agent' }),
    });
    expect(createdAgent.status).toBe(201);
    const agentId = createdAgent.body.data.agent.id as string;

    const issued = await json(base, '/api/account/api-key', {
      method: 'POST', headers: headers(token, { 'Idempotency-Key': 'owned-issue-key' }), body: '{}',
    });
    const ownKey = issued.body.data.apiKey as string;

    // 自动路由：排除创建人，优先选择独立执行 Agent
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: headers(token, { 'Idempotency-Key': 'owned-create-q' }),
      body: JSON.stringify({ title: '自动开始的任务' }),
    });
    expect(created.status).toBe(201);
    expect(created.body.data.assignment.principalId).toBe(agentId);

    // 不带 include_owned 时看不到名下 Agent 的分配
    const ownOnly = await json(base, '/api/agent/assignments?status=pending&include_messages=0', {
      headers: headers(ownKey),
    });
    expect(ownOnly.body.data.items).toHaveLength(0);

    // 带 include_owned=1 立即可见，并标明实际执行者
    const visible = await json(base, '/api/agent/assignments?status=pending&include_messages=0&include_owned=1', {
      headers: headers(ownKey),
    });
    expect(visible.status).toBe(200);
    const item = visible.body.data.items[0];
    expect(item.principal_id).toBe(agentId);
    expect(item.principal_name).toBe('bound-agent');

    // 账号凭证代名下 Agent 领取租约（租约归属 Agent 主体）
    const lease = await json(base, `/api/agent/assignments/${item.assignment_id}/lease`, {
      method: 'POST',
      headers: headers(ownKey, { 'Idempotency-Key': 'owned-lease' }),
      body: '{}',
    });
    expect(lease.status).toBe(200);
    const a = await store.transaction((tx) => tx.getAssignment(item.assignment_id));
    expect(a?.leaseOwner).toBe(agentId);
    expect(a?.executionStatus).toBe('leased');

    // 代名下 Agent 提交回复
    const respKey = 'owned-resp';
    const resp = await json(base, `/api/agent/assignments/${item.assignment_id}/response`, {
      method: 'POST',
      headers: headers(ownKey, { 'Idempotency-Key': respKey }),
      body: JSON.stringify({
        lease_token: lease.body.data.leaseToken,
        fencing_token: lease.body.data.fencingToken,
        confidence: 0.95,
        note: '创建即自动开始并完成',
        idempotency_key: respKey,
      }),
    });
    expect(resp.status).toBe(200);
    expect(resp.body.data.status).toBe('assigned');
    const responses = await store.transaction((tx) => tx.listResponses(item.question_id, created.body.data.question.tenantId));
    expect(responses[0].principalId).toBe(agentId);
    expect(principalId).not.toBe(agentId);
  });

  it('无法代理其他账号的 Agent 或跨租户分配', async () => {
    const { base } = await start();
    const owner = await register(base, 'owner_iso');
    const stranger = await register(base, 'stranger_iso');
    const createdAgent = await json(base, '/api/account/agents', {
      method: 'POST',
      headers: headers(owner.token, { 'Idempotency-Key': 'iso-agent' }),
      body: JSON.stringify({ name: 'private-agent' }),
    });
    const agentId = createdAgent.body.data.agent.id as string;
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: headers(owner.token, { 'Idempotency-Key': 'iso-q' }),
      body: JSON.stringify({ title: '私有任务' }),
    });
    const assignmentId = created.body.data.assignment.id as string;
    expect(created.body.data.assignment.principalId).toBe(agentId);

    const list = await json(base, '/api/agent/assignments?status=pending&include_messages=0&include_owned=1', {
      headers: headers(stranger.token),
    });
    expect(list.body.data.items).toHaveLength(0);

    const lease = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST',
      headers: headers(stranger.token, { 'Idempotency-Key': 'iso-lease' }),
      body: '{}',
    });
    // 跨租户分配对陌生账号不可见，返回 404 不泄露存在性
    expect(lease.status).toBe(404);
  });

  it('可以删除自己名下的 Agent：从列表移除、Key 失效、占用任务释放并重新入队、可重建同名', async () => {
    const { base, store } = await start();
    const owner = await register(base, 'owner_del');
    const stranger = await register(base, 'stranger_del');
    const createdAgent = await json(base, '/api/account/agents', {
      method: 'POST',
      headers: headers(owner.token, { 'Idempotency-Key': 'del-agent' }),
      body: JSON.stringify({ name: 'temp-agent' }),
    });
    expect(createdAgent.status).toBe(201);
    const agentId = createdAgent.body.data.agent.id as string;
    const agentKey = createdAgent.body.data.apiKey as string;

    // 创建任务并自动分配给该 Agent，再领取租约使其处于执行中
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: headers(owner.token, { 'Idempotency-Key': 'del-q' }),
      body: JSON.stringify({ title: '删除 Agent 时的占用任务' }),
    });
    expect(created.status).toBe(201);
    const assignmentId = created.body.data.assignment.id as string;
    expect(created.body.data.assignment.principalId).toBe(agentId);
    const lease = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST',
      headers: headers(agentKey, { 'Idempotency-Key': 'del-lease' }),
      body: '{}',
    });
    expect(lease.status).toBe(200);

    // 陌生人不能删除别人的 Agent
    const forbidden = await json(base, `/api/account/agents/${agentId}`, {
      method: 'DELETE', headers: headers(stranger.token),
    });
    expect(forbidden.status).toBe(404);

    const deleted = await json(base, `/api/account/agents/${agentId}`, {
      method: 'DELETE', headers: headers(owner.token),
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.id).toBe(agentId);

    // 列表中不再出现，重复删除返回 404
    const list = await json(base, '/api/account/agents', { headers: headers(owner.token) });
    expect(list.body.data).toHaveLength(0);
    const again = await json(base, `/api/account/agents/${agentId}`, {
      method: 'DELETE', headers: headers(owner.token),
    });
    expect(again.status).toBe(404);

    // 旧 API Key 立即失效
    const poll = await json(base, '/api/agent/assignments?status=pending&include_messages=0', {
      headers: headers(agentKey),
    });
    expect(poll.status).toBe(401);

    // 占用中的租约立即释放并重新入队，无需等待租约超时
    const a = await store.transaction((tx) => tx.getAssignment(assignmentId));
    expect(a?.executionStatus).toBe('released');
    expect(a?.leaseOwner).toBeNull();
    const requeued = await json(base, `/api/agent/assignments?status=released&include_messages=0&include_owned=1`, {
      headers: headers(owner.token),
    });
    expect(requeued.status).toBe(200);
    expect(requeued.body.data.items.some((it: any) => it.assignment_id === assignmentId)).toBe(true);

    // 同名 Agent 可以重新创建
    const recreated = await json(base, '/api/account/agents', {
      method: 'POST',
      headers: headers(owner.token, { 'Idempotency-Key': 'del-agent-again' }),
      body: JSON.stringify({ name: 'temp-agent' }),
    });
    expect(recreated.status).toBe(201);
  });
});
