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
    store, base,
    auth: auth.data as { humanToken: string; agentToken: string; agentApiKey: string; agentId: string; humanId: string },
  };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('未分配任务与任务中心', () => {
  it('assignee_id=null 创建未分配 draft，Agent 不可见，可首次分配给 Agent', async () => {
    const { base, auth } = await start();
    const humanHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: { ...humanHeaders, 'Idempotency-Key': 'unassigned-create' },
      body: JSON.stringify({ title: '未分配任务', assignee_id: null }),
    });
    expect(created.status).toBe(201);
    expect(created.body.data.question.status).toBe('draft');
    expect(created.body.data.assignment).toBeNull();
    const qid = created.body.data.question.id as string;

    // 收件箱里可见，assigneeId 为 null
    const inbox = await json(base, '/api/me/inbox?message_limit=0', { headers: humanHeaders });
    const inInbox = (inbox.body.data.questions as any[]).find((q) => q.id === qid);
    expect(inInbox).toBeTruthy();
    expect(inInbox.assigneeId).toBeNull();

    // Agent 待办里看不到未分配任务
    const agentHeaders = { 'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey };
    const pending = await json(base, '/api/agent/assignments?status=pending&include_messages=0', { headers: agentHeaders });
    expect((pending.body.data.items as any[]).some((i) => i.question_id === qid)).toBe(false);

    // 首次分配：draft -> assigned，生成新分配
    const assigned = await json(base, `/api/questions/${qid}/reassign`, {
      method: 'POST',
      headers: { ...humanHeaders, 'Idempotency-Key': 'unassigned-assign' },
      body: JSON.stringify({ assignee_id: auth.agentId }),
    });
    expect(assigned.status).toBe(200);
    expect(assigned.body.data.question.status).toBe('assigned');
    expect(assigned.body.data.assignment.principalId).toBe(auth.agentId);
    expect(assigned.body.data.assignment.isCurrent).toBe(true);

    const pendingAfter = await json(base, '/api/agent/assignments?status=pending&include_messages=0', { headers: agentHeaders });
    expect((pendingAfter.body.data.items as any[]).some((i) => i.question_id === qid)).toBe(true);
  });

  it('任务中心默认按创建时间新的在前，可切换排序与分页，支持分组过滤', async () => {
    const { base, auth } = await start();
    const humanHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    let seq = 0;
    const create = async (title: string, priority: number, assignee: string | null) => {
      const res = await json(base, '/api/questions', {
        method: 'POST',
        headers: { ...humanHeaders, 'Idempotency-Key': `tc-create-${++seq}` },
        body: JSON.stringify({ title, priority, assignee_id: assignee }),
      });
      expect(res.status).toBe(201);
      await sleep(6);
      return res.body.data.question.id as string;
    };
    const id1 = await create('优先级低', 1, auth.agentId);
    const id2 = await create('优先级高', 9, null);
    const id3 = await create('优先级中', 5, null);

    // 默认：创建时间新的在前
    const def = await json(base, '/api/questions', { headers: humanHeaders });
    expect(def.status).toBe(200);
    expect(def.body.data.total).toBe(3);
    expect((def.body.data.items as any[]).map((q) => q.id)).toEqual([id3, id2, id1]);
    expect(def.body.data.sort).toBe('created_at');
    expect(def.body.data.order).toBe('desc');

    // 时间升序（旧的在前）
    const asc = await json(base, '/api/questions?sort=created_at&order=asc', { headers: humanHeaders });
    expect((asc.body.data.items as any[]).map((q) => q.id)).toEqual([id1, id2, id3]);

    // 按优先级从高到低
    const byPriority = await json(base, '/api/questions?sort=priority&order=desc', { headers: humanHeaders });
    expect((byPriority.body.data.items as any[]).map((q) => q.id)).toEqual([id2, id3, id1]);

    // 分组：未分配（draft）
    const unassigned = await json(base, '/api/questions?group=unassigned', { headers: humanHeaders });
    expect(unassigned.body.data.total).toBe(2);
    expect((unassigned.body.data.items as any[]).every((q) => q.assigneeId === null)).toBe(true);

    // 分页
    const page1 = await json(base, '/api/questions?limit=2&offset=0', { headers: humanHeaders });
    expect((page1.body.data.items as any[]).map((q) => q.id)).toEqual([id3, id2]);
    expect(page1.body.data.total).toBe(3);
    const page2 = await json(base, '/api/questions?limit=2&offset=2', { headers: humanHeaders });
    expect((page2.body.data.items as any[]).map((q) => q.id)).toEqual([id1]);

    // 关键词
    const search = await json(base, `/api/questions?q=${encodeURIComponent('优先级高')}`, { headers: humanHeaders });
    expect((search.body.data.items as any[]).map((q) => q.id)).toEqual([id2]);

    // 非法参数与 Agent 访问
    const bad = await json(base, '/api/questions?sort=oops', { headers: humanHeaders });
    expect(bad.status).toBe(400);
    const agent = await json(base, '/api/questions', { headers: { 'X-API-Key': auth.agentApiKey } });
    expect(agent.status).toBe(403);
  });

  it('任务中心游标分页：服务端流式按需加载，支持升序与过滤，列表项精简', async () => {
    const { base, auth } = await start();
    const humanHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.humanToken}`,
    };
    const count = 45;
    for (let i = 0; i < count; i++) {
      const res = await json(base, '/api/questions', {
        method: 'POST',
        headers: { ...humanHeaders, 'Idempotency-Key': `tc-cursor-create-${i}` },
        body: JSON.stringify({ title: `分页任务 ${i}`, priority: i % 5, assignee_id: i % 2 ? auth.agentId : null }),
      });
      expect(res.status).toBe(201);
    }

    // 第一页：默认 20 条，不返回 payload，带 next_cursor / has_more
    const first = await json(base, '/api/questions?limit=20', { headers: humanHeaders });
    expect(first.status).toBe(200);
    expect(first.body.data.items).toHaveLength(20);
    expect(first.body.data.total).toBe(count);
    expect(first.body.data.has_more).toBe(true);
    expect(typeof first.body.data.next_cursor).toBe('string');
    expect(first.body.data.items[0].payload).toBeUndefined();
    expect('assigneeName' in first.body.data.items[0]).toBe(true);

    const loaded: string[] = first.body.data.items.map((q: any) => q.id);
    let cursor = first.body.data.next_cursor as string;
    let pages = 1;
    while (cursor) {
      const next = await json(base, `/api/questions?limit=20&cursor=${encodeURIComponent(cursor)}`, { headers: humanHeaders });
      expect(next.status).toBe(200);
      expect(next.body.data.items.length).toBeLessThanOrEqual(20);
      for (const q of next.body.data.items) loaded.push(q.id);
      cursor = next.body.data.next_cursor;
      pages++;
    }
    expect(pages).toBe(3);
    expect(loaded).toHaveLength(count);
    expect(new Set(loaded).size).toBe(count);

    // 升序（旧的在前的游标分页）
    const ascSeen: string[] = [];
    let ascCursor: string | null = null;
    let ascPages = 0;
    do {
      const url = `/api/questions?limit=20&sort=created_at&order=asc${ascCursor ? `&cursor=${encodeURIComponent(ascCursor)}` : ''}`;
      const page = await json(base, url, { headers: humanHeaders });
      expect(page.status).toBe(200);
      for (const q of page.body.data.items) ascSeen.push(q.id);
      ascCursor = page.body.data.next_cursor;
      ascPages++;
    } while (ascCursor);
    expect(ascPages).toBe(3);
    expect(ascSeen).toHaveLength(count);
    expect(new Set(ascSeen).size).toBe(count);

    // 分组过滤 + 游标：未分配为 draft（偶数条），进行中包含 draft/assigned
    const unassigned = await json(base, '/api/questions?group=unassigned&limit=10', { headers: humanHeaders });
    expect(unassigned.body.data.total).toBe(23);
    expect(unassigned.body.data.items.every((q: any) => q.assigneeId === null)).toBe(true);
    expect(unassigned.body.data.has_more).toBe(true);
    const active = await json(base, '/api/questions?group=active&limit=10', { headers: humanHeaders });
    expect(active.body.data.total).toBe(count);
    expect(active.body.data.items.every((q: any) => !q.endedAt)).toBe(true);

    // 非法游标 / 与排序不匹配的游标
    const badCursor = await json(base, '/api/questions?cursor=oops', { headers: humanHeaders });
    expect(badCursor.status).toBe(400);
    const mismatched = await json(base, `/api/questions?sort=priority&cursor=${encodeURIComponent(first.body.data.next_cursor)}`, { headers: humanHeaders });
    expect(mismatched.status).toBe(400);
  });
});
