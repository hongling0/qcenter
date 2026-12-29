import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/db/memoryStore.js';
import { dispatchOnce } from '../src/workers/dispatcher.js';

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

describe('HTTP API 与 SSE 续传', () => {
  it('缺幂等键返回 400，鉴权失败返回 401', async () => {
    const { base, auth } = await start();
    const noKey = await json(base, '/api/questions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.humanToken}` },
      body: JSON.stringify({ title: '缺幂等键' }),
    });
    expect(noKey.status).toBe(400);
    expect(noKey.body.error.code).toBe('BAD_REQUEST');

    const noAuth = await json(base, '/api/me/inbox');
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error.code).toBe('UNAUTHORIZED');

    // 模板功能已移除
    const templates = await fetch(`${base}/api/templates`, {
      headers: { Authorization: `Bearer ${auth.humanToken}` },
    });
    expect(templates.status).toBe(404);
  });

  it('人侧创建并回复，SSE 按 Last-Event-ID 补齐事件', async () => {
    const { base, auth } = await start();
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'http-create-1',
      },
      body: JSON.stringify({ title: '人侧创建并回复', assignee_id: auth.agentId }),
    });
    expect(created.status).toBe(201);
    const questionId = created.body.data.question.id as string;

    const replied = await json(base, `/api/questions/${questionId}/reply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'http-reply-1',
      },
      body: JSON.stringify({ answers: [{ field: 'risk_level', value: 'low' }] }),
    });
    expect(replied.status).toBe(200);
    expect(replied.body.data.status).toBe('assigned');

    const controller = new AbortController();
    const res = await fetch(`${base}/api/stream?token=${encodeURIComponent(auth.humanToken)}&lastEventId=0`, {
      signal: controller.signal,
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    let buffer = '';
    const deadline = Date.now() + 3000;
    while (!buffer.includes('event: conclusion.generated') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += new TextDecoder().decode(value);
    }
    controller.abort();
    expect(buffer).toContain('event: question.assigned');
    expect(buffer).toContain('event: conclusion.generated');
    // 回复只产生结论，不自动发出 question.completed（需单独调用完成接口）
    expect(buffer).not.toContain('event: question.completed');
    const ids = [...buffer.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(Math.max(...ids)).toBeGreaterThan(0);

    const dispatched = await dispatchOnce(new MemoryStore());
    expect(dispatched).toBe(0);
  });

  it('Agent 使用 API Key 完成 lease → heartbeat → response', async () => {
    const { base, auth } = await start();
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'http-agent-create',
      },
      body: JSON.stringify({ title: 'Agent 完成租约流程', assignee_id: auth.agentId }),
    });
    const agentHeaders = { 'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey };

    const list = await json(base, '/api/agent/assignments?status=pending', { headers: agentHeaders });
    expect(list.status).toBe(200);
    expect(list.body.data.items).toHaveLength(1);
    const assignmentId = list.body.data.items[0].assignment_id as string;

    const leased = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST', headers: agentHeaders,
      body: JSON.stringify({ idempotency_key: 'http-lease-1' }),
    });
    expect(leased.status).toBe(200);
    const { leaseToken, fencingToken } = leased.body.data;

    const heartbeat = await json(base, `/api/agent/assignments/${assignmentId}/heartbeat`, {
      method: 'POST', headers: agentHeaders,
      body: JSON.stringify({ lease_token: leaseToken, fencing_token: fencingToken }),
    });
    expect(heartbeat.status).toBe(200);

    const response = await json(base, `/api/agent/assignments/${assignmentId}/response`, {
      method: 'POST', headers: agentHeaders,
      body: JSON.stringify({
        answers: [{ field: 'risk_level', value: 'medium' }],
        confidence: 0.93,
        evidence: [{ type: 'citation', ref: 'doc#p1' }],
        lease_token: leaseToken,
        fencing_token: fencingToken,
        idempotency_key: 'http-agent-reply-1',
      }),
    });
    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe('assigned');
    expect(created.body.data.question.id).toBe(list.body.data.items[0].question_id);
  });
});
