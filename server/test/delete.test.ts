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

describe('删除任务', () => {
  it('支持自定义标题创建，删除后从列表与收件箱隐藏且幂等', async () => {
    const { base, auth } = await start();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'del-create-1' },
      body: JSON.stringify({
        title: '全局任务中心权限查询',
        payload: { description: '有全局任务中心吗？' },
      }),
    });
    expect(created.status).toBe(201);
    expect(created.body.data.question.snapshot.title).toBe('全局任务中心权限查询');
    const id = created.body.data.question.id as string;

    const deleted = await json(base, `/api/questions/${id}`, {
      method: 'DELETE', headers: { ...headers, 'Idempotency-Key': 'del-1' },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.alreadyDeleted).toBe(false);
    expect(deleted.body.data.question.deletedAt).toBeTruthy();

    // 幂等重放
    const replay = await json(base, `/api/questions/${id}`, {
      method: 'DELETE', headers: { ...headers, 'Idempotency-Key': 'del-1' },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);

    // 列表 / 收件箱不再出现，详情返回 404
    const inbox = await json(base, '/api/me/inbox', { headers });
    expect(inbox.body.data.questions.some((q: any) => q.id === id)).toBe(false);
    expect(inbox.body.data.messages.some((m: any) => m.questionId === id)).toBe(false);
    const detail = await json(base, `/api/questions/${id}`, { headers });
    expect(detail.status).toBe(404);
  });

  it('缺少幂等键返回 400，未创建人删除返回 403', async () => {
    const { base, auth } = await start();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'del-create-2' },
      body: JSON.stringify({ title: '未创建人删除测试' }),
    });
    const id = created.body.data.question.id as string;

    const noKey = await json(base, `/api/questions/${id}`, { method: 'DELETE', headers });
    expect(noKey.status).toBe(400);

    // 用 Agent 的 API Key 删除（非创建人）→ 403
    const asAgent = await json(base, `/api/questions/${id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey, 'Idempotency-Key': 'del-agent-1' },
    });
    expect(asAgent.status).toBe(403);
  });
});
