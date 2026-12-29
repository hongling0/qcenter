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
  return { store, base, auth: auth.data as { humanToken: string; agentApiKey: string; agentId: string; humanId: string } };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() };
}

describe('重新分配任务（T14）', () => {
  it('改派释放旧租约并生成新分配，幂等重放且事件可投影', async () => {
    const { base, auth } = await start();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'ra-create' },
      body: JSON.stringify({ title: '改派测试', assignee_id: auth.agentId }),
    });
    const qid = created.body.data.question.id as string;
    const oldAssignmentId = created.body.data.assignment.id as string;

    const agentHeaders = { 'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey };
    const leased = await json(base, `/api/agent/assignments/${oldAssignmentId}/lease`, {
      method: 'POST', headers: agentHeaders,
      body: JSON.stringify({ idempotency_key: 'ra-lease' }),
    });
    expect(leased.status).toBe(200);

    const reassign = await json(base, `/api/questions/${qid}/reassign`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'ra-1' },
      body: JSON.stringify({ assignee_id: auth.humanId, reason: '转人工处理' }),
    });
    expect(reassign.status).toBe(200);
    expect(reassign.body.data.question.version).toBe(2);
    expect(reassign.body.data.assignment.principalId).toBe(auth.humanId);
    expect(reassign.body.data.assignment.isCurrent).toBe(true);

    const replay = await json(base, `/api/questions/${qid}/reassign`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'ra-1' },
      body: JSON.stringify({ assignee_id: auth.humanId, reason: '转人工处理' }),
    });
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.assignment.id).toBe(reassign.body.data.assignment.id);

    const same = await json(base, `/api/questions/${qid}/reassign`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'ra-2' },
      body: JSON.stringify({ assignee_id: auth.humanId }),
    });
    expect(same.status).toBe(409);

    const inbox = await json(base, '/api/me/inbox', { headers });
    const q = inbox.body.data.questions.find((x: any) => x.id === qid);
    expect(q.assigneeId).toBe(auth.humanId);
    const notices = inbox.body.data.messages.filter((m: any) =>
      m.questionId === qid && m.content.eventType === 'question.reassigned');
    expect(notices).toHaveLength(1);
    expect(notices[0].content.reason).toBe('转人工处理');

    const assignments = await (await fetch(base + `/api/questions/${qid}`, { headers })).json();
    expect(assignments.data.assignment.principalId).toBe(auth.humanId);
  });

  it('终态任务不可改派', async () => {
    const { base, auth } = await start();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'ra-create-2' },
      body: JSON.stringify({ title: '终态不可改派', assignee_id: auth.humanId }),
    });
    const qid = created.body.data.question.id as string;
    const done = await json(base, `/api/questions/${qid}/reply`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'ra-reply' },
      body: JSON.stringify({ answers: [{ field: 'risk_level', value: 'low' }] }),
    });
    expect(done.body.data.status).toBe('assigned');
    // 回复后仍需单独标记完成，进入 completed 终态后才不可改派
    const completed = await json(base, `/api/questions/${qid}/complete`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'ra-complete' }, body: '{}',
    });
    expect(completed.status).toBe(200);
    expect(completed.body.data.question.status).toBe('completed');
    const reassignDone = await json(base, `/api/questions/${qid}/reassign`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'ra-done' },
      body: JSON.stringify({ assignee_id: auth.agentId }),
    });
    expect(reassignDone.status).toBe(409);
  });
});
