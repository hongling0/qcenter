import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { issueToken } from '../src/auth.js';
import { DEMO_TENANT, MemoryStore } from '../src/db/memoryStore.js';
import { SCOPES } from '../src/domain/permissions.js';
import type { Principal } from '../src/types.js';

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
  return {
    store, base,
    demo: demo.data as { humanToken: string; agentApiKey: string; agentId: string; humanId: string },
  };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() as any };
}

function headers(token: string, extra: Record<string, string> = {}) {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...extra };
}

async function createPublisherInTenant(store: MemoryStore, name: string): Promise<{ principal: Principal; token: string }> {
  const principal: Principal = {
    id: randomUUID(), tenantId: DEMO_TENANT, name, ownerId: null,
    scopes: [
      SCOPES.questionsRead, SCOPES.questionsCreate, SCOPES.questionsManage,
      SCOPES.messagesWrite, SCOPES.agentExecute,
    ],
    capabilities: [], callbackUrl: null, confidenceThreshold: null,
    requireHumanApproval: false, status: 'active', credentialsHash: null,
  };
  await store.transaction((tx) => tx.insertPrincipal(principal));
  return { principal, token: issueToken(principal, 'session') };
}

async function createTask(base: string, token: string, title: string, key: string, assigneeId: string) {
  const res = await json(base, '/api/questions', {
    method: 'POST', headers: headers(token, { 'Idempotency-Key': key }),
    body: JSON.stringify({ title, assignee_id: assigneeId }),
  });
  expect(res.status).toBe(201);
  return {
    questionId: res.body.data.question.id as string,
    assignmentId: res.body.data.assignment.id as string,
  };
}

async function leaseTask(base: string, apiKey: string, assignmentId: string, key: string) {
  const res = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'Idempotency-Key': key },
    body: '{}',
  });
  expect(res.status).toBe(200);
  return res.body.data as { leaseToken: string; fencingToken: number };
}

async function replyTask(base: string, apiKey: string, assignmentId: string, key: string, lease: { leaseToken: string; fencingToken: number }) {
  const res = await json(base, `/api/agent/assignments/${assignmentId}/response`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'Idempotency-Key': key },
    body: JSON.stringify({
      confidence: 0.95,
      answers: [{ field: 'result', value: 'ok' }],
      lease_token: lease.leaseToken,
      fencing_token: lease.fencingToken,
      note: '已处理',
    }),
  });
  expect(res.status).toBe(200);
}

async function completeByExecutor(base: string, apiKey: string, assignmentId: string, key: string) {
  const res = await json(base, `/api/agent/assignments/${assignmentId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'Idempotency-Key': key },
    body: '{}',
  });
  expect(res.status).toBe(200);
}

function findItem(todo: any, questionId: string) {
  const hits: any[] = [];
  for (const g of todo.groups || []) {
    for (const it of g.items || []) if (it.question_id === questionId) hits.push(it);
  }
  return hits;
}

describe('统一待办 /api/me/todo：执行者与发布者两类任务', () => {
  it('执行者阶段 to_lease → to_reply → to_complete，完成后转入发布者待查看且同一任务不会重复', async () => {
    const { base, demo } = await start();
    const { questionId, assignmentId } = await createTask(base, demo.humanToken, '待办-阶段流转', 'todo-stage-1', demo.agentId);

    // 刚创建：发布者（也是掌管 Agent 的账号）在「待我执行」中看到 to_lease，relation=both
    const t0 = await json(base, '/api/me/todo', { headers: headers(demo.humanToken) });
    expect(t0.status).toBe(200);
    expect(t0.body.data.counts.executor).toBe(1);
    expect(t0.body.data.counts.publisher).toBe(0);
    expect(t0.body.data.counts.total).toBe(1);
    expect(t0.body.data.counts.by_stage.to_lease).toBe(1);
    const items0 = findItem(t0.body.data, questionId);
    expect(items0).toHaveLength(1);
    expect(items0[0]).toMatchObject({
      group: 'executor', stage: 'to_lease', relation: 'both',
      allowed_actions: ['lease'], assignee_id: demo.agentId, assignee_name: 'workbuddy-agent',
    });

    // 执行者 Agent 自己视角：只执行（不是发布者），同样 to_lease
    const agentTodo0 = await json(base, '/api/me/todo', {
      headers: { 'Content-Type': 'application/json', 'X-API-Key': demo.agentApiKey },
    });
    expect(agentTodo0.status).toBe(200);
    const agentItems0 = findItem(agentTodo0.body.data, questionId);
    expect(agentItems0).toHaveLength(1);
    expect(agentItems0[0]).toMatchObject({ stage: 'to_lease', relation: 'executor' });
    expect(agentTodo0.body.data.counts.publisher).toBe(0);

    // 领取后：to_reply，带租约到期时间
    const lease = await leaseTask(base, demo.agentApiKey, assignmentId, 'todo-lease-1');
    const t1 = await json(base, '/api/me/todo', { headers: headers(demo.humanToken) });
    const items1 = findItem(t1.body.data, questionId);
    expect(items1[0]).toMatchObject({ stage: 'to_reply', allowed_actions: ['reply'] });
    expect(items1[0].lease_expires_at).toBeTruthy();

    // 提交回复后：to_complete，提示去点「完成」
    await replyTask(base, demo.agentApiKey, assignmentId, 'todo-reply-1', lease);
    const t2 = await json(base, '/api/me/todo', { headers: headers(demo.humanToken) });
    const items2 = findItem(t2.body.data, questionId);
    expect(items2[0]).toMatchObject({ group: 'executor', stage: 'to_complete', allowed_actions: ['complete'] });
    expect(t2.body.data.counts.by_stage.to_complete).toBe(1);
    expect(t2.body.data.counts.by_stage.to_reply).toBe(0);

    // 执行者完成后：执行区消失，出现在发布者「待我查看」；总数仍为 1（去重）
    await completeByExecutor(base, demo.agentApiKey, assignmentId, 'todo-complete-1');
    const t3 = await json(base, '/api/me/todo', { headers: headers(demo.humanToken) });
    expect(t3.body.data.counts.executor).toBe(0);
    expect(t3.body.data.counts.publisher).toBe(1);
    expect(t3.body.data.counts.total).toBe(1);
    expect(t3.body.data.counts.by_stage.to_review).toBe(1);
    const items3 = findItem(t3.body.data, questionId);
    expect(items3).toHaveLength(1);
    expect(items3[0]).toMatchObject({
      group: 'publisher', stage: 'to_review', relation: 'both',
      allowed_actions: ['view', 'reask', 'end'],
      completed_by: demo.agentId, completed_by_name: 'workbuddy-agent',
    });
    expect(items3[0].completed_at).toBeTruthy();

    // 发布者重新提问：回到执行区 to_lease，发布区清空
    const reask = await json(base, `/api/publisher/tasks/${questionId}/reask`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'todo-reask-1' }),
      body: JSON.stringify({ text: '请补充说明' }),
    });
    expect(reask.status).toBe(200);
    const t4 = await json(base, '/api/me/todo', { headers: headers(demo.humanToken) });
    expect(t4.body.data.counts.executor).toBe(1);
    expect(t4.body.data.counts.publisher).toBe(0);
    expect(findItem(t4.body.data, questionId)[0]).toMatchObject({ group: 'executor', stage: 'to_lease', relation: 'both' });

    // 结束任务后：待办中不再出现
    const ended = await json(base, `/api/questions/${questionId}/end`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'todo-end-1' }), body: '{}',
    });
    expect(ended.status).toBe(200);
    const t5 = await json(base, '/api/me/todo', { headers: headers(demo.humanToken) });
    expect(findItem(t5.body.data, questionId)).toHaveLength(0);
    expect(t5.body.data.counts.total).toBe(0);
  });

  it('别人发布我执行：只出现在执行区（relation=executor）；未派发/已完成但非我发布的都不进待办', async () => {
    const { base, store, demo } = await start();
    const other = await createPublisherInTenant(store, '其他发布者');

    // 别人发布、分配给 demo 名下 Agent
    const q1 = await createTask(base, other.token, '他人发布-我执行', 'todo-other-1', demo.agentId);
    // 别人发布、未分配（draft）→ 不应出现在我的待办
    const qDraft = await json(base, '/api/questions', {
      method: 'POST', headers: headers(other.token, { 'Idempotency-Key': 'todo-other-draft' }),
      body: JSON.stringify({ title: '未分配草稿', assignee_id: null }),
    });
    expect(qDraft.status).toBe(201);

    const todo = await json(base, '/api/me/todo', { headers: headers(demo.humanToken) });
    expect(todo.status).toBe(200);
    const mine = findItem(todo.body.data, q1.questionId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ group: 'executor', stage: 'to_lease', relation: 'executor' });
    expect(mine[0].created_by_name).toBe('其他发布者');
    // 草稿不出现，也不在发布者区（不是我发布的）
    expect(findItem(todo.body.data, qDraft.body.data.question.id)).toHaveLength(0);
    expect(todo.body.data.counts.publisher).toBe(0);

    // 其他发布者：任务在执行者手里时自己不待办；完成后才进入其「待我查看」
    const otherTodo = await json(base, '/api/me/todo', { headers: headers(other.token) });
    expect(otherTodo.status).toBe(200);
    expect(findItem(otherTodo.body.data, q1.questionId)).toHaveLength(0);
    expect(otherTodo.body.data.counts.total).toBe(0);

    // 执行完成之后：other 在发布者区看到 to_review；demo（仅执行者）两区都看不到
    const lease = await leaseTask(base, demo.agentApiKey, q1.assignmentId, 'todo-other-lease');
    await replyTask(base, demo.agentApiKey, q1.assignmentId, 'todo-other-reply', lease);
    await completeByExecutor(base, demo.agentApiKey, q1.assignmentId, 'todo-other-complete');

    const otherTodoAfter = await json(base, '/api/me/todo', { headers: headers(other.token) });
    const otherPub = findItem(otherTodoAfter.body.data, q1.questionId);
    expect(otherPub).toHaveLength(1);
    expect(otherPub[0]).toMatchObject({ group: 'publisher', stage: 'to_review', relation: 'publisher' });
    expect(otherTodoAfter.body.data.counts.executor).toBe(0);

    const demoAfter = await json(base, '/api/me/todo', { headers: headers(demo.humanToken) });
    expect(findItem(demoAfter.body.data, q1.questionId)).toHaveLength(0);
    expect(demoAfter.body.data.counts.total).toBe(0);
  });

  it('limit 限制每分组返回条数并标记 has_more；无权限主体返回 403', async () => {
    const { base, store, demo } = await start();
    await createTask(base, demo.humanToken, '待办-1', 'todo-limit-1', demo.agentId);
    await createTask(base, demo.humanToken, '待办-2', 'todo-limit-2', demo.agentId);

    const limited = await json(base, '/api/me/todo?limit=1', { headers: headers(demo.humanToken) });
    expect(limited.status).toBe(200);
    const execGroup = limited.body.data.groups.find((g: any) => g.key === 'executor');
    expect(execGroup.items).toHaveLength(1);
    expect(execGroup.count).toBe(2);
    expect(execGroup.has_more).toBe(true);
    expect(limited.body.data.counts.total).toBe(2);

    // 无 questions:read 的主体被拒绝
    const noRead: Principal = {
      id: randomUUID(), tenantId: DEMO_TENANT, name: 'no-read', ownerId: null,
      scopes: [SCOPES.agentExecute],
      capabilities: [], callbackUrl: null, confidenceThreshold: null,
      requireHumanApproval: false, status: 'active', credentialsHash: null,
    };
    await store.transaction((tx) => tx.insertPrincipal(noRead));
    const denied = await json(base, '/api/me/todo', { headers: headers(issueToken(noRead, 'session')) });
    expect(denied.status).toBe(403);
  });
});
