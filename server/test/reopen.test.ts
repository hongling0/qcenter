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
  return { store, base, auth: auth.data as { humanToken: string; agentApiKey: string; agentId: string } };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() };
}

describe('重新启用已完成任务（T13）', () => {
  it('生成后继实例并保留原终态与审计链，且幂等重放', async () => {
    const { base, auth } = await start();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'reopen-create-1' },
      body: JSON.stringify({
        title: '重新启用测试',
        payload: { incident_id: 'INC-REOPEN-1' },
        priority: 6,
      }),
    });
    const oldId = created.body.data.question.id as string;
    const reply = await json(base, `/api/questions/${oldId}/reply`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'reopen-reply-1' },
      body: JSON.stringify({ answers: [{ field: 'risk_level', value: 'low' }] }),
    });
    expect(reply.body.data.status).toBe('assigned');

    // 回复不自动完成：需单独调用完成接口，之后才能重新启用
    const completed = await json(base, `/api/questions/${oldId}/complete`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'reopen-complete-1' }, body: '{}',
    });
    expect(completed.status).toBe(200);
    expect(completed.body.data.question.status).toBe('completed');

    const reopen = await json(base, `/api/questions/${oldId}/reopen`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'reopen-1' },
      body: '{}',
    });
    expect(reopen.status).toBe(201);
    const newId = reopen.body.data.question.id as string;
    expect(newId).not.toBe(oldId);
    expect(reopen.body.data.question.status).toBe('assigned');
    expect(reopen.body.data.question.version).toBe(1);
    expect(reopen.body.data.question.priority).toBe(6);
    expect(reopen.body.data.question.payload).toEqual({ incident_id: 'INC-REOPEN-1' });
    expect(reopen.body.data.previousQuestionId).toBe(oldId);

    const oldDetail = await json(base, `/api/questions/${oldId}`, { headers });
    expect(oldDetail.body.data.question.status).toBe('completed');
    expect(oldDetail.body.data.question.supersededBy).toBe(newId);

    // 幂等重放返回同一后继实例，且重复重开被拒绝
    const replay = await json(base, `/api/questions/${oldId}/reopen`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'reopen-1' },
      body: '{}',
    });
    expect(replay.body.data.question.id).toBe(newId);
    expect(replay.body.data.replayed).toBe(true);
    const duplicate = await json(base, `/api/questions/${oldId}/reopen`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'reopen-2' },
      body: '{}',
    });
    expect(duplicate.status).toBe(409);

    const inbox = await json(base, '/api/me/inbox', { headers });
    const msgs = inbox.body.data.messages as Array<{ questionId: string; cardType: string }>;
    expect(msgs.some((m) => m.questionId === oldId && m.cardType === 'system_notice')).toBe(true);
    expect(msgs.some((m) => m.questionId === newId && m.cardType === 'question_card')).toBe(true);
  });

  it('未完成任务不可重新启用', async () => {
    const { base, auth } = await start();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'reopen-create-2' },
      body: JSON.stringify({ title: '未完成任务不可重开', assignee_id: auth.agentId }),
    });
    const id = created.body.data.question.id as string;
    const reopen = await json(base, `/api/questions/${id}/reopen`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'reopen-invalid' },
      body: '{}',
    });
    expect(reopen.status).toBe(409);
    expect(reopen.body.error.code).toBe('STATE_CONFLICT');
  });
});
