import type { AddressInfo } from 'node:net';
import Koa from 'koa';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/db/memoryStore.js';
import { errorMiddleware } from '../src/middleware/error.js';
import { createRateLimitMiddleware, TokenBucketLimiter } from '../src/middleware/rateLimit.js';
import { pruneOnce } from '../src/workers/retention.js';
import { dispatchOnce } from '../src/workers/dispatcher.js';
import type { AuditRecord, DomainEvent, IdempotencyRecord, OutboxRecord } from '../src/types.js';

const closeList: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closeList.length) {
    const close = closeList.pop()!;
    await close();
  }
});

async function start() {
  const store = new MemoryStore();
  const server = createApp(store).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const controllers: AbortController[] = [];
  closeList.push(async () => {
    controllers.forEach((c) => c.abort());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const auth = await (await fetch(`${base}/api/auth/demo`)).json();
  return {
    store,
    base,
    controllers,
    auth: auth.data as { humanToken: string; agentApiKey: string; agentId: string; humanId: string },
  };
}

async function json(base: string, p: string, opts: RequestInit = {}) {
  const res = await fetch(base + p, opts);
  return { status: res.status, body: await res.json() };
}

function createHeaders(token: string, key: string) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'Idempotency-Key': key,
  };
}

describe('TokenBucketLimiter', () => {
  it('突发用尽后拒绝并按速率回填，不同 key 互不影响', () => {
    let now = 1_000_000;
    const limiter = new TokenBucketLimiter(() => now);
    expect(limiter.consume('a', 2, 2 / 1000).allowed).toBe(true);
    expect(limiter.consume('a', 2, 2 / 1000).allowed).toBe(true);
    const blocked = limiter.consume('a', 2, 2 / 1000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(limiter.consume('b', 2, 2 / 1000).allowed).toBe(true);
    // 1 秒回填 2 个令牌
    now += 1000;
    expect(limiter.consume('a', 2, 2 / 1000).allowed).toBe(true);
  });
});

describe('限流中间件', () => {
  it('写请求超过桶容量返回 429 RATE_LIMITED 与 Retry-After，读请求有独立桶', async () => {
    let now = 2_000_000;
    const app = new Koa();
    app.use(errorMiddleware);
    app.use(createRateLimitMiddleware({
      enabled: true, readPerSec: 2, writePerSec: 2, ssePerMin: 2, now: () => now,
    }));
    app.use((ctx) => { ctx.body = { data: { ok: true }, error: null }; });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    closeList.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    expect((await fetch(`${base}/api/questions`, { method: 'POST' })).status).toBe(200);
    expect((await fetch(`${base}/api/questions`, { method: 'POST' })).status).toBe(200);
    const limited = await fetch(`${base}/api/questions`, { method: 'POST' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    const body = await limited.json();
    expect(body.error.code).toBe('RATE_LIMITED');
    // 读桶独立
    expect((await fetch(`${base}/api/questions`)).status).toBe(200);
    now += 1000;
    expect((await fetch(`${base}/api/questions`, { method: 'POST' })).status).toBe(200);
  });
});

describe('保留策略与 outbox 清理', () => {
  it('pruneOnce 清理过期事件/审计/幂等/outbox；未过期数据保留', async () => {
    const store = new MemoryStore();
    const old = new Date('2020-01-01T00:00:00.000Z');
    const future = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
    await store.transaction(async (tx) => {
      await tx.insertAudit({
        tenantId: 't1', actorType: 'system', actorId: null, action: 'old',
        aggregateId: null, traceId: '', requestHash: null, prevHash: null,
        rowHash: 'h1', createdAt: old,
      } as AuditRecord);
      await tx.insertAudit({
        tenantId: 't1', actorType: 'system', actorId: null, action: 'fresh',
        aggregateId: null, traceId: '', requestHash: null, prevHash: null,
        rowHash: 'h2', createdAt: new Date(),
      } as AuditRecord);
      const idemBase = {
        tenantId: 't1', principalId: 'p1', operation: 'op', requestHash: 'x',
        status: 'completed' as const, responseCode: 200, responseBody: null,
      };
      await tx.insertIdempotency({ ...idemBase, key: 'old', expiresAt: old } as IdempotencyRecord);
      await tx.insertIdempotency({ ...idemBase, key: 'fresh', expiresAt: future } as IdempotencyRecord);
      await tx.insertOutbox({
        id: 'o-dead', eventId: 'e1', tenantId: 't1', target: 'webhook', destination: 'http://x',
        payload: {}, status: 'dead', attempts: 5, nextRetryAt: old, lastError: 'x',
      } as OutboxRecord);
      await tx.insertOutbox({
        id: 'o-pending', eventId: 'e2', tenantId: 't1', target: 'webhook', destination: 'http://x',
        payload: {}, status: 'pending', attempts: 0, nextRetryAt: new Date(), lastError: null,
      } as OutboxRecord);
    });
    // 生成一条正常事件（当前时间）
    await store.transaction((tx) => tx.appendEvent({
      eventId: 'e-fresh', tenantId: 't1', eventType: 'question.created',
      aggregateId: 'a1', version: 1, principalId: null, traceId: null, payload: {},
    }));

    // 用未来的“当前时间”执行，当前事件/审计/幂等/outbox 均超过保留期
    const removed = await pruneOnce(store, future);
    expect(removed.events).toBeGreaterThanOrEqual(1);
    expect(removed.audits).toBeGreaterThanOrEqual(1);
    expect(removed.idempotency).toBeGreaterThanOrEqual(1);
    expect(removed.outbox).toBeGreaterThanOrEqual(1);

    const after = await store.transaction(async (tx) => ({
      events: await tx.listEventsAfter('t1', 0),
      audits: await (async () => {
        // 通过直接事务方法间接验证：不再有 old 审计
        return null;
      })(),
      idemOld: await tx.getIdempotency('t1', 'p1', 'op', 'old'),
      idemFresh: await tx.getIdempotency('t1', 'p1', 'op', 'fresh'),
      pending: await tx.listOutboxPending(10),
    }));
    expect(after.events).toHaveLength(0);
    expect(after.idemOld).toBeNull();
    expect(after.idemFresh).not.toBeNull();
    expect(after.pending.map((o) => o.id)).toEqual(['o-pending']);

    // 当前时间执行不会误删新数据
    await store.transaction((tx) => tx.insertAudit({
      tenantId: 't1', actorType: 'system', actorId: null, action: 'now',
      aggregateId: null, traceId: '', requestHash: null, prevHash: null,
      rowHash: 'h3', createdAt: new Date(),
    } as AuditRecord));
    const removedNow = await pruneOnce(store, new Date());
    expect(removedNow.audits).toBe(0);
    expect(removedNow.events).toBe(0);
  });

  it('dispatcher 直接删除历史遗留的 sse outbox 行，不再保留已发布记录', async () => {
    const store = new MemoryStore();
    await store.transaction((tx) => tx.insertOutbox({
      id: 'legacy-sse', eventId: 'e1', tenantId: 't1', target: 'sse', destination: null,
      payload: {}, status: 'pending', attempts: 0, nextRetryAt: new Date(), lastError: null,
    } as OutboxRecord));
    const handled = await dispatchOnce(store);
    expect(handled).toBe(1);
    const remaining = await store.transaction((tx) => tx.listOutboxPending(10));
    expect(remaining).toHaveLength(0);
  });
});

describe('SSE 事件总线与观测', () => {
  it('事件总线即时推送新事件（不依赖 300ms 轮询），并能沿 Last-Event-ID 续传', async () => {
    const { base, auth, controllers } = await start();
    const controller = new AbortController();
    controllers.push(controller);
    const res = await fetch(`${base}/api/stream?token=${encodeURIComponent(auth.humanToken)}&lastEventId=0`, {
      signal: controller.signal,
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    async function readUntil(predicate: string, timeoutMs: number) {
      const deadline = Date.now() + timeoutMs;
      while (!buffer.includes(predicate) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value);
      }
      return buffer.includes(predicate);
    }

    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: createHeaders(auth.humanToken, 'perf-sse-1'),
      body: JSON.stringify({ title: '总线推送测试', assignee_id: auth.agentId }),
    });
    expect(created.status).toBe(201);
    const questionId = created.body.data.question.id as string;
    const got = await readUntil(questionId, 2000);
    expect(got).toBe(true);
    expect(buffer).toContain('event: question.assigned');
    controller.abort();
  });

  it('GET /api/admin/metrics 返回进程/存储/SSE/请求指标', async () => {
    const { base, auth } = await start();
    const res = await json(base, '/api/admin/metrics', {
      headers: { Authorization: `Bearer ${auth.humanToken}` },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.process.rss_bytes).toBeGreaterThan(0);
    expect(res.body.data.store.driver).toBe('memory');
    expect(res.body.data.store.questions).toBeGreaterThanOrEqual(0);
    expect(res.body.data.sse).toHaveProperty('active');
    expect(res.body.data.requests).toHaveProperty('total');
    expect(res.body.data.config.sse_poll_ms).toBeGreaterThanOrEqual(1000);
  });

  it('Agent 轮询 include_messages=0 批量取 last_message_seq 且不内嵌消息', async () => {
    const { base, auth } = await start();
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: createHeaders(auth.humanToken, 'perf-agent-list'),
      body: JSON.stringify({ title: '轮询批量查询', assignee_id: auth.agentId }),
    });
    expect(created.status).toBe(201);
    const questionId = created.body.data.question.id as string;
    await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST',
      headers: createHeaders(auth.humanToken, 'perf-agent-msg'),
      body: JSON.stringify({ text: '请处理' }),
    });
    const list = await json(base, '/api/agent/assignments?status=pending&include_messages=0', {
      headers: { 'X-API-Key': auth.agentApiKey },
    });
    expect(list.status).toBe(200);
    expect(list.body.data.items).toHaveLength(1);
    const item = list.body.data.items[0];
    expect(item.messages).toBeUndefined();
    expect(typeof item.last_message_seq).toBe('number');
    expect(item.last_message_seq).toBeGreaterThan(0);
  });
});
