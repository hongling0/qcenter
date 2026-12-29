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
    base,
    auth: auth.data as { humanToken: string; agentToken: string; agentApiKey: string; agentId: string; humanId: string },
  };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() };
}

describe('单条消息删除：从消息流与 Agent 上下文中移除', () => {
  it('人能删除单条消息，对话历史仍分页可读，Agent 不再看到被删消息', async () => {
    const { base, auth } = await start();
    const humanHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: { ...humanHeaders, 'Idempotency-Key': 'delmsg-create-1' },
      body: JSON.stringify({ title: '消息删除测试', assignee_id: auth.agentId }),
    });
    expect(created.status).toBe(201);
    const questionId = created.body.data.question.id as string;

    const textsToSend = ['第一条', '第二条', '第三条'];
    for (let i = 0; i < textsToSend.length; i++) {
      const sent = await json(base, `/api/questions/${questionId}/messages`, {
        method: 'POST',
        headers: { ...humanHeaders, 'Idempotency-Key': `delmsg-send-${i}` },
        body: JSON.stringify({ text: textsToSend[i] }),
      });
      expect(sent.status).toBe(201);
    }

    const before = await json(base, `/api/questions/${questionId}/messages?limit=50`, { headers: humanHeaders });
    const bubbles = (before.body.data.items as any[]).filter((m) => m.cardType === 'reply_bubble');
    expect(bubbles.map((m) => m.content.text)).toEqual(['第一条', '第二条', '第三条']);
    const target = bubbles[1];

    // 未带幂等键：拒绝
    const noKey = await fetch(`${base}/api/questions/${questionId}/messages/${target.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${auth.humanToken}` },
    });
    expect(noKey.status).toBe(400);

    // Agent 不能删除聊天消息
    const byAgent = await json(base, `/api/questions/${questionId}/messages/${target.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${auth.agentToken}`, 'Idempotency-Key': 'delmsg-by-agent' },
    });
    expect(byAgent.status).toBe(403);

    // 创建人删除成功
    const deleted = await json(base, `/api/questions/${questionId}/messages/${target.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${auth.humanToken}`, 'Idempotency-Key': 'delmsg-del-1' },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toMatchObject({ messageId: target.id, deleted: true, alreadyDeleted: false });

    // 分页消息流中不再出现
    const after = await json(base, `/api/questions/${questionId}/messages?limit=50`, { headers: humanHeaders });
    const texts = (after.body.data.items as any[])
      .filter((m) => m.cardType === 'reply_bubble').map((m) => m.content.text);
    expect(texts).toEqual(['第一条', '第三条']);
    expect((after.body.data.items as any[]).some((m) => m.id === target.id)).toBe(false);

    // 收件箱消息中同样不再出现
    const inbox = await json(base, '/api/me/inbox', { headers: humanHeaders });
    expect((inbox.body.data.messages as any[]).some((m) => m.id === target.id)).toBe(false);

    // Agent 待办内嵌消息与分页接口都看不到被删消息
    const agentHeaders = { 'X-API-Key': auth.agentApiKey };
    const pending = await json(base, '/api/agent/assignments?status=pending', { headers: agentHeaders });
    const item = pending.body.data.items.find((x: any) => x.question_id === questionId);
    expect(item.messages.map((m: any) => m.text)).toEqual(['第一条', '第三条']);
    const agentPage = await json(
      base,
      `/api/agent/assignments/${item.assignment_id}/messages?after_seq=0&limit=50&role=human`,
      { headers: agentHeaders },
    );
    expect(agentPage.body.data.items.map((m: any) => m.content.text)).toEqual(['第一条', '第三条']);

    // 重复删除保持幂等：仍返回成功，不重复报错
    const again = await json(base, `/api/questions/${questionId}/messages/${target.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${auth.humanToken}`, 'Idempotency-Key': 'delmsg-del-2' },
    });
    expect(again.status).toBe(200);
    expect(again.body.data.alreadyDeleted).toBe(true);
  });
});
