import type { Context } from 'koa';
import { z } from 'zod';
import { errors } from '../errors.js';

export function parseBody<T extends z.ZodTypeAny>(ctx: Context, schema: T): z.infer<T> {
  return schema.parse(ctx.request.body ?? {});
}

export function requireIdempotencyKey(ctx: Context, body?: Record<string, unknown>): string {
  const header = ctx.get('Idempotency-Key');
  const fromBody = typeof body?.idempotency_key === 'string' ? body.idempotency_key : '';
  const key = header || fromBody;
  if (!key) throw errors.badRequest('写操作必须提供 Idempotency-Key 请求头或 idempotency_key 字段');
  if (header && fromBody && header !== fromBody) throw errors.badRequest('幂等键在请求头与请求体中不一致');
  return key;
}

export function traceId(ctx: Context): string | null {
  return ctx.get('X-Trace-Id') || null;
}

export function ok(ctx: Context, data: unknown, extraMeta: Record<string, unknown> = {}) {
  ctx.body = {
    data,
    error: null,
    meta: { trace_id: traceId(ctx), ...extraMeta },
  };
}
