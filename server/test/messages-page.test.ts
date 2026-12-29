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

describe('消息流分页：按 seq 位置 + limit 数量拉取', () => {
  it('Web 先取最新一页再向前翻历史，Agent 可从 after_seq=0 多步拉取全量', async () => {
    const { base, auth } = await start();
    const humanHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: { ...humanHeaders, 'Idempotency-Key': 'page-create-1' },
      body: JSON.stringify({ title: '分页消息流测试', assignee_id: auth.agentId, payload: { source: 'test' } }),
    });
    expect(created.status).toBe(201);
    const questionId = created.body.data.question.id as string;

    for (let i = 1; i <= 6; i++) {
      const sent = await json(base, `/api/questions/${questionId}/messages`, {
        method: 'POST',
        headers: { ...humanHeaders, 'Idempotency-Key': `page-msg-${i}` },
        body: JSON.stringify({ text: `消息 ${i}` }),
      });
      expect(sent.status).toBe(201);
    }

    // 收件箱只带元数据（message_limit=0 不返回消息），但给出 SSE 断点基线 last_seq
    const inboxMeta = await json(base, '/api/me/inbox?message_limit=0', { headers: humanHeaders });
    expect(inboxMeta.body.data.messages).toEqual([]);
    expect(inboxMeta.body.data.last_seq).toBeGreaterThan(0);

    // 默认取最新 limit 条（升序返回），has_more 表示还有更早历史
    const latest = await json(base, `/api/questions/${questionId}/messages?limit=3`, { headers: humanHeaders });
    expect(latest.status).toBe(200);
    expect(latest.body.data.direction).toBe('backward');
    expect(latest.body.data.has_more).toBe(true);
    const latestItems = latest.body.data.items as any[];
    expect(latestItems).toHaveLength(3);
    expect(latestItems.map((m) => m.content.text)).toEqual(['消息 4', '消息 5', '消息 6']);
    const latestSeqs = latestItems.map((m) => m.seq);
    expect(latestSeqs).toEqual([...latestSeqs].sort((a, b) => a - b));

    // before_seq 继续向前翻，直到 has_more=false
    const olderTexts: string[] = [];
    let before = latest.body.data.next_before_seq as number;
    for (let guard = 0; guard < 10; guard++) {
      const page = await json(base, `/api/questions/${questionId}/messages?before_seq=${before}&limit=3`, { headers: humanHeaders });
      expect(page.body.data.direction).toBe('backward');
      const items = page.body.data.items as any[];
      olderTexts.unshift(...items.filter((m) => m.cardType === 'reply_bubble').map((m) => m.content.text));
      if (!page.body.data.has_more) break;
      before = page.body.data.next_before_seq;
    }
    expect(olderTexts).toEqual(['消息 1', '消息 2', '消息 3']);

    // after_seq 从 0 正向多步拉取全量
    const forward: any[] = [];
    let cursor = 0;
    let pages = 0;
    for (;;) {
      const page = await json(base, `/api/questions/${questionId}/messages?after_seq=${cursor}&limit=2`, { headers: humanHeaders });
      expect(page.body.data.direction).toBe('forward');
      forward.push(...page.body.data.items);
      pages++;
      if (page.body.data.items.length) {
        expect(page.body.data.next_after_seq).toBeGreaterThan(cursor);
        cursor = page.body.data.next_after_seq;
      }
      if (!page.body.data.has_more) break;
      if (pages > 20) throw new Error('分页未收敛');
    }
    expect(pages).toBeGreaterThan(1);
    expect(new Set(forward.map((m) => m.eventId)).size).toBe(forward.length);
    expect(forward.filter((m) => m.cardType === 'reply_bubble').map((m) => m.content.text)).toEqual([
      '消息 1', '消息 2', '消息 3', '消息 4', '消息 5', '消息 6',
    ]);
    const total = forward.length;

    // 已追平后再次增量拉取：空页、has_more=false、游标不回退
    const tail = await json(base, `/api/questions/${questionId}/messages?after_seq=${cursor}&limit=50`, { headers: humanHeaders });
    expect(tail.body.data.items).toEqual([]);
    expect(tail.body.data.has_more).toBe(false);
    expect(tail.body.data.next_after_seq).toBe(cursor);
    expect(total).toBeGreaterThanOrEqual(6);

    // Agent 待办列表：include_messages=0 只给 last_message_seq，不内嵌消息
    const agentHeaders = { 'X-API-Key': auth.agentApiKey };
    const pending = await json(base, '/api/agent/assignments?status=pending&include_messages=0', { headers: agentHeaders });
    const item = pending.body.data.items.find((x: any) => x.question_id === questionId);
    expect(item).toBeTruthy();
    expect(item.messages).toBeUndefined();
    expect(item.last_message_seq).toBe(latestSeqs[latestSeqs.length - 1]);

    // Agent 多步获取人工消息：after_seq + limit 循环
    const agentMessages: any[] = [];
    let agentCursor = 0;
    let agentPages = 0;
    for (;;) {
      const page = await json(
        base,
        `/api/agent/assignments/${item.assignment_id}/messages?after_seq=${agentCursor}&limit=2&role=human`,
        { headers: agentHeaders },
      );
      expect(page.status).toBe(200);
      expect(page.body.data.direction).toBe('forward');
      agentMessages.push(...page.body.data.items);
      agentPages++;
      if (page.body.data.items.length) agentCursor = page.body.data.next_after_seq;
      if (!page.body.data.has_more) break;
      if (agentPages > 20) throw new Error('Agent 分页未收敛');
    }
    expect(agentPages).toBeGreaterThan(1);
    expect(agentMessages.map((m) => m.content.text)).toEqual([
      '消息 1', '消息 2', '消息 3', '消息 4', '消息 5', '消息 6',
    ]);
  });
});
