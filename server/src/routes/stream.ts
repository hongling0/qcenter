import { PassThrough } from 'node:stream';
import type Router from '@koa/router';
import { config } from '../config.js';
import type { Store } from '../db/store.js';
import { realtimeHub } from '../realtime/hub.js';
import type { Principal } from '../types.js';

const KEEPALIVE_MS = 15000;

export function registerStreamRoutes(router: Router, store: Store) {
  router.get('/api/stream', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    ctx.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const stream = new PassThrough();
    ctx.body = stream;
    // 立即写一条注释，确保响应头立刻发出（空历史时也让客户端尽快进入 open 状态）
    stream.write(': connected\n\n');

    const headerId = Number(ctx.get('Last-Event-ID'));
    const queryId = Number(ctx.query.lastEventId);
    let cursor = Number.isFinite(headerId) && headerId > 0
      ? headerId : Number.isFinite(queryId) && queryId > 0 ? queryId : 0;

    let closed = false;
    let flushing = false;
    let pendingFlush = false;

    const writeEvent = (event: Record<string, unknown>) => {
      stream.write(`id: ${event.seq}\n`);
      stream.write(`event: ${event.eventType}\n`);
      stream.write(`data: ${JSON.stringify(event)}\n\n`);
      cursor = Number(event.seq);
    };

    const flush = async () => {
      if (closed) return;
      if (flushing) { pendingFlush = true; return; }
      flushing = true;
      try {
        do {
          pendingFlush = false;
          const events = await store.transaction((tx) =>
            tx.listEventsAfter(principal.tenantId, cursor, principal.id));
          if (closed) return;
          events.forEach((e) => writeEvent(e as unknown as Record<string, unknown>));
        } while (pendingFlush && !closed);
      } catch (err) {
        console.error('[qcenter] sse flush error', err);
      } finally {
        flushing = false;
      }
    };

    let wakeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleFlush = () => {
      if (closed || wakeTimer) return;
      // 事件在事务提交前发布：延迟到下一个事件循环再读，确保读到已提交数据（PG 提交也已完成）
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        void flush();
      }, 10);
    };

    let connId = 0;
    let unsubscribe: () => void = () => {};
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      if (pollTimer) clearInterval(pollTimer);
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
      realtimeHub.removeConnection(principal.id, connId);
      stream.end();
    };

    // 单账号连接上限：超出时踢掉最早的一条
    connId = realtimeHub.addConnection(principal.id, config.sseMaxConnections, (reason) => {
      if (closed) return;
      try {
        stream.write(`event: replaced\ndata: ${JSON.stringify({ reason })}\n\n`);
      } catch { /* ignore */ }
      cleanup();
    });

    // 进程内事件总线：有事件时立即唤醒，不再每连接 300ms 轮询数据库
    unsubscribe = realtimeHub.subscribeTenant(principal.tenantId, scheduleFlush);
    // 兜底回查（默认 15s），覆盖多实例/PG 提交延迟等极端情况
    pollTimer = setInterval(() => { void flush(); }, config.ssePollMs);
    keepaliveTimer = setInterval(() => {
      if (!closed) stream.write(': keepalive\n\n');
    }, KEEPALIVE_MS);

    ctx.res.on('close', cleanup);

    await flush();
  });
}
