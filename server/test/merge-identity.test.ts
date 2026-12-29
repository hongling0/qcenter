import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/db/memoryStore.js';
import { ACCOUNT_SCOPES, AGENT_SCOPES } from '../src/domain/permissions.js';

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
  return {
    token: res.body.data.token as string,
    principalId: res.body.data.principal.id as string,
    tenantId: res.body.data.account.id as string,
  };
}

/** 用同一身份完成 lease → response 全流程 */
async function executeAssigned(base: string, authHeader: Record<string, string>, idempotencyPrefix: string) {
  const hdrs = { 'Content-Type': 'application/json', ...authHeader };
  const list = await json(base, '/api/agent/assignments?status=pending&include_messages=0', { headers: hdrs });
  expect(list.status).toBe(200);
  const item = list.body.data.items[0];
  expect(item).toBeTruthy();
  const lease = await json(base, `/api/agent/assignments/${item.assignment_id}/lease`, {
    method: 'POST', headers: { ...hdrs, 'Idempotency-Key': `${idempotencyPrefix}-lease` }, body: '{}',
  });
  expect(lease.status).toBe(200);
  const resp = await json(base, `/api/agent/assignments/${item.assignment_id}/response`, {
    method: 'POST',
    headers: { ...hdrs, 'Idempotency-Key': `${idempotencyPrefix}-resp` },
    body: JSON.stringify({
      lease_token: lease.body.data.leaseToken,
      fencing_token: lease.body.data.fencingToken,
      confidence: 0.95,
      note: '同一身份已完成处理',
      idempotency_key: `${idempotencyPrefix}-resp`,
    }),
  });
  expect(resp.status).toBe(200);
  expect(resp.body.data.status).toBe('assigned');
  return { questionId: item.question_id as string };
}

describe('合并身份：登录用户与 Agent 共用同一主体', () => {
  it('登录令牌即可把任务分配给自己，并走 /api/agent/* 领取租约、提交回复', async () => {
    const { base, store } = await start();
    const { token, principalId } = await register(base, 'merged_self');
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: headers(token, { 'Idempotency-Key': 'merge-self-create' }),
      body: JSON.stringify({ title: '分配给自己执行', assignee_id: principalId }),
    });
    expect(created.status).toBe(201);
    expect(created.body.data.assignment.principalId).toBe(principalId);

    const { questionId } = await executeAssigned(base, headers(token), 'merge-self');
    const events = await store.transaction((tx) => tx.listEventsAfter(created.body.data.question.tenantId, 0, principalId));
    const responded = events.find((e) => e.eventType === 'response.submitted');
    expect(responded?.principalId).toBe(principalId);
    expect(responded?.payload.actorType).toBe('human');
    // 回复不再自动发出 question.completed；结论已生成即可
    expect(events.some((e) => e.eventType === 'conclusion.generated' && e.aggregateId === questionId)).toBe(true);
  });

  it('自身 API Key 与登录令牌共用 principalId，审计凭证标签区分会话与 Key', async () => {
    const { base, store } = await start();
    const { token, principalId } = await register(base, 'merged_key');
    const issued = await json(base, '/api/account/api-key', {
      method: 'POST', headers: headers(token, { 'Idempotency-Key': 'merge-issue-key' }), body: '{}',
    });
    expect(issued.status).toBe(200);
    const apiKey = issued.body.data.apiKey as string;
    expect(apiKey.startsWith('qca_')).toBe(true);
    const me = await json(base, '/api/auth/me', { headers: headers(token) });
    expect(me.body.data.hasApiKey).toBe(true);

    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: headers(token, { 'Idempotency-Key': 'merge-key-create' }),
      body: JSON.stringify({ title: '用自身 Key 执行', assignee_id: principalId }),
    });
    expect(created.status).toBe(201);
    await executeAssigned(base, { 'X-API-Key': apiKey }, 'merge-key');
    const events = await store.transaction((tx) => tx.listEventsAfter(created.body.data.question.tenantId, 0, principalId));
    const responded = events.find((e) => e.eventType === 'response.submitted');
    expect(responded?.principalId).toBe(principalId);
    expect(responded?.payload.actorType).toBe('agent');

    // 轮换使旧 Key 失效；吊销使新 Key 失效，但登录会话不受影响
    const rotated = await json(base, '/api/account/api-key', {
      method: 'POST', headers: headers(token), body: '{}',
    });
    expect(rotated.body.data.apiKey).not.toBe(apiKey);
    expect((await json(base, '/api/agent/assignments?include_messages=0', { headers: { 'X-API-Key': apiKey } })).status).toBe(401);
    const revoked = await json(base, '/api/account/api-key', {
      method: 'DELETE', headers: headers(token), body: '{}',
    });
    expect(revoked.status).toBe(200);
    expect((await json(base, '/api/agent/assignments?include_messages=0', {
      headers: { 'X-API-Key': rotated.body.data.apiKey },
    })).status).toBe(401);
    expect((await json(base, '/api/auth/me', { headers: headers(token) })).status).toBe(200);
  });

  it('API Key 不能执行账号级操作；独立 Agent 仅具备执行权限', async () => {
    const { base } = await start();
    const { token } = await register(base, 'merged_scope');
    const issued = await json(base, '/api/account/api-key', {
      method: 'POST', headers: headers(token), body: '{}',
    });
    const keyHeaders = { 'X-API-Key': issued.body.data.apiKey as string };
    expect((await json(base, '/api/auth/change-password', {
      method: 'POST', headers: headers(undefined, keyHeaders),
      body: JSON.stringify({ current_password: 'secret123', new_password: 'other1234' }),
    })).status).toBe(403);
    expect((await json(base, '/api/auth/logout', {
      method: 'POST', headers: headers(undefined, keyHeaders), body: '{}',
    })).status).toBe(403);
    expect((await json(base, '/api/account/agents', {
      method: 'POST', headers: headers(undefined, keyHeaders),
      body: JSON.stringify({ name: 'should-fail' }),
    })).status).toBe(403);
    // 同一身份的 API Key 具备与登录会话相同的业务 scope（包括任务中心），仅账号级操作受限
    expect((await json(base, '/api/questions', { headers: headers(undefined, keyHeaders) })).status).toBe(200);

    const created = await json(base, '/api/questions', {
      method: 'POST', headers: headers(token, { 'Idempotency-Key': 'merge-scope-create' }),
      body: JSON.stringify({ title: '仅账号主体可见' }),
    });
    const agentRes = await json(base, '/api/account/agents', {
      method: 'POST', headers: headers(token),
      body: JSON.stringify({ name: 'executor-only' }),
    });
    expect(agentRes.status).toBe(201);
    const agentKey = agentRes.body.data.apiKey as string;
    expect((await json(base, '/api/questions', { headers: { 'X-API-Key': agentKey } })).status).toBe(403);
    expect((await json(base, `/api/questions/${created.body.data.question.id}`, {
      headers: { 'X-API-Key': agentKey },
    })).status).toBe(403);
    expect((await json(base, `/api/questions/${created.body.data.question.id}`, {
      headers: headers(token),
    })).status).toBe(200);
  });

  it('自动路由排除创建人本人，优先独立执行 Agent；无独立 Agent 时回退到自己', async () => {
    const { base } = await start();
    const { token, principalId } = await register(base, 'merged_route');
    const first = await json(base, '/api/questions', {
      method: 'POST', headers: headers(token, { 'Idempotency-Key': 'merge-route-1' }),
      body: JSON.stringify({ title: '自动路由回退到自己' }),
    });
    expect(first.status).toBe(201);
    expect(first.body.data.assignment.principalId).toBe(principalId);

    const agent = await json(base, '/api/account/agents', {
      method: 'POST', headers: headers(token),
      body: JSON.stringify({ name: 'dedicated-agent' }),
    });
    expect(agent.status).toBe(201);
    const second = await json(base, '/api/questions', {
      method: 'POST', headers: headers(token, { 'Idempotency-Key': 'merge-route-2' }),
      body: JSON.stringify({ title: '自动路由到独立 Agent' }),
    });
    expect(second.status).toBe(201);
    expect(second.body.data.assignment.principalId).toBe(agent.body.data.agent.id);
  });

  it('旧持久化快照中的 type 字段被忽略并回填 scope', async () => {
    const file = path.join(os.tmpdir(), `qc-merge-snapshot-${Date.now()}.json`);
    const humanId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const agentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const tenantId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    fs.writeFileSync(file, JSON.stringify({
      version: 1, seq: 0,
      data: {
        accounts: [], templates: [], templateVersions: [], questions: [], assignments: [],
        responses: [], conclusions: [], reviewTasks: [], idempotency: [], events: [],
        outbox: [], messages: [], audits: [],
        principals: [
          {
            id: humanId, tenantId, type: 'human', name: '旧人工主体', ownerId: null,
            scopes: ['questions:read'], capabilities: [], callbackUrl: null,
            confidenceThreshold: null, requireHumanApproval: false, status: 'active', credentialsHash: null,
          },
          {
            id: agentId, tenantId, type: 'agent', name: '旧 Agent 主体', ownerId: humanId,
            scopes: ['questions:read', 'responses:write'], capabilities: [], callbackUrl: null,
            confidenceThreshold: 0.85, requireHumanApproval: true, status: 'active', credentialsHash: null,
          },
        ],
      },
    }), 'utf8');
    try {
      const store = new MemoryStore({ persistPath: file });
      const human = (await store.transaction((tx) => tx.getPrincipal(humanId)))!;
      const agent = (await store.transaction((tx) => tx.getPrincipal(agentId)))!;
      expect('type' in human).toBe(false);
      expect(human.scopes).toEqual(expect.arrayContaining(ACCOUNT_SCOPES));
      expect(agent.scopes).toEqual(expect.arrayContaining(AGENT_SCOPES));
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
