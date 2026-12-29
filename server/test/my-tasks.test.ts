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

describe('左侧任务列表服务端分页（/api/me/tasks）', () => {
  it('游标分页、排序、过滤、搜索均走服务端，列表项不返回 payload', async () => {
    const { base, auth } = await start();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.humanToken}` };
    let seq = 0;
    const create = async (title: string, priority: number, assignee: string | null) => {
      const res = await json(base, '/api/questions', {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': `mytasks-create-${++seq}` },
        body: JSON.stringify({ title, priority, assignee_id: assignee, payload: { secretField: 'x' } }),
      });
      expect(res.status).toBe(201);
      await sleep(4);
      return res.body.data.question.id as string;
    };
    const ids: string[] = [];
    ids.push(await create('低优先任务', 1, auth.agentId));
    ids.push(await create('高优先任务', 9, null));
    ids.push(await create('中优先任务', 5, null));
    ids.push(await create('另一个任务', 3, auth.agentId));
    ids.push(await create('结束任务', 2, auth.agentId));

    // 结束最后一条，用于 filter=completed
    const ended = await json(base, `/api/questions/${ids[4]}/end`, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': 'mytasks-end-1' }, body: JSON.stringify({}),
    });
    expect(ended.status).toBe(200);

    // 服务端分页：每页 2 条，按游标遍历全部
    const page1 = await json(base, '/api/me/tasks?limit=2', { headers });
    expect(page1.status).toBe(200);
    expect(page1.body.data.items).toHaveLength(2);
    expect(page1.body.data.total).toBe(5);
    expect(page1.body.data.has_more).toBe(true);
    expect(typeof page1.body.data.next_cursor).toBe('string');
    expect(page1.body.data.last_seq).toBeGreaterThan(0);
    // 列表项精简：不返回 payload
    expect(page1.body.data.items[0].payload).toBeUndefined();
    expect('assigneeName' in page1.body.data.items[0]).toBe(true);

    const seen: string[] = page1.body.data.items.map((q: any) => q.id);
    let cursor = page1.body.data.next_cursor as string;
    while (cursor) {
      const next = await json(base, `/api/me/tasks?limit=2&cursor=${encodeURIComponent(cursor)}`, { headers });
      expect(next.status).toBe(200);
      for (const q of next.body.data.items) seen.push(q.id);
      cursor = next.body.data.next_cursor;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect([...seen].sort()).toEqual([...ids].sort());

    // 优先级排序（从高到低）
    const byPriority = await json(base, '/api/me/tasks?sort=priority&limit=10', { headers });
    const priorities = byPriority.body.data.items.map((q: any) => q.priority);
    expect(priorities).toEqual([...priorities].sort((a, b) => b - a));
    expect(priorities.slice(0, 3)).toEqual([9, 5, 3]);

    // 过滤：进行中 / 已完成 / 已结束（draft 未分配不算进行中）
    const active = await json(base, '/api/me/tasks?filter=active&limit=10', { headers });
    expect(active.body.data.items.some((q: any) => q.id === ids[4])).toBe(false);
    expect(active.body.data.items.some((q: any) => q.id === ids[1])).toBe(false);
    expect(active.body.data.items.some((q: any) => q.id === ids[0])).toBe(true);
    // 已结束只包含 endedAt / 终态的，不包含仅 completed 未结束的
    const endedFilter = await json(base, '/api/me/tasks?filter=ended&limit=10', { headers });
    expect(endedFilter.body.data.items.map((q: any) => q.id)).toContain(ids[4]);
    const completed = await json(base, '/api/me/tasks?filter=completed&limit=10', { headers });
    expect(completed.body.data.items.map((q: any) => q.id)).not.toContain(ids[4]);

    // 搜索
    const search = await json(base, `/api/me/tasks?limit=10&q=${encodeURIComponent('高优先')}`, { headers });
    expect(search.body.data.total).toBe(1);
    expect(search.body.data.items[0].id).toBe(ids[1]);

    // 非法参数
    const badSort = await json(base, '/api/me/tasks?sort=oops', { headers });
    expect(badSort.status).toBe(400);
    const badFilter = await json(base, '/api/me/tasks?filter=oops', { headers });
    expect(badFilter.status).toBe(400);
    const badCursor = await json(base, '/api/me/tasks?cursor=not-a-cursor', { headers });
    expect(badCursor.status).toBe(400);
  });

  it('大容量任务分批按需加载，不一次性返回全量', async () => {
    const { base, auth } = await start();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.humanToken}` };
    const count = 45;
    for (let i = 0; i < count; i++) {
      const res = await json(base, '/api/questions', {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': `mytasks-bulk-${i}` },
        body: JSON.stringify({ title: `批量任务 ${i}`, priority: i % 5, assignee_id: auth.agentId }),
      });
      expect(res.status).toBe(201);
    }

    const first = await json(base, '/api/me/tasks?limit=20&sort=created', { headers });
    expect(first.status).toBe(200);
    expect(first.body.data.items).toHaveLength(20);
    expect(first.body.data.total).toBe(count);
    expect(first.body.data.has_more).toBe(true);

    const loaded: string[] = first.body.data.items.map((q: any) => q.id);
    let cursor = first.body.data.next_cursor as string | null;
    let pages = 1;
    while (cursor) {
      const next = await json(base, `/api/me/tasks?limit=20&sort=created&cursor=${encodeURIComponent(cursor)}`, { headers });
      expect(next.status).toBe(200);
      expect(next.body.data.items.length).toBeLessThanOrEqual(20);
      for (const q of next.body.data.items) loaded.push(q.id);
      cursor = next.body.data.next_cursor;
      pages++;
    }
    expect(pages).toBe(3);
    expect(loaded).toHaveLength(count);
    expect(new Set(loaded).size).toBe(count);
    // 默认每页 20 条，不传 limit 不会返回全量
    const def = await json(base, '/api/me/tasks', { headers });
    expect(def.body.data.items).toHaveLength(20);
    expect(def.body.data.total).toBe(count);
  });
});
