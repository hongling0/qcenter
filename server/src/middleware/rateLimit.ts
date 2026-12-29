import type { Middleware } from 'koa';
import { config } from '../config.js';
import { errors } from '../errors.js';
import type { Principal } from '../types.js';

export interface RateLimitOptions {
  enabled: boolean;
  readPerSec: number;
  writePerSec: number;
  ssePerMin: number;
  now?: () => number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
  capacity: number;
  refillPerMs: number;
}

export interface ConsumeResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
  limit: number;
}

/** 内存令牌桶：按 key 维护，容量即突发上限，按固定速率回填 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  consume(key: string, capacity: number, refillPerMs: number, cost = 1): ConsumeResult {
    const t = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: capacity, updatedAt: t, capacity, refillPerMs };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, t - bucket.updatedAt);
      bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.refillPerMs);
      bucket.updatedAt = t;
      bucket.capacity = capacity;
      bucket.refillPerMs = refillPerMs;
    }
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterSec: 0, limit: capacity };
    }
    const deficit = cost - bucket.tokens;
    const waitMs = refillPerMs > 0 ? deficit / refillPerMs : 1000;
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)),
      limit: capacity,
    };
  }

  /** 清理长时间未活跃的桶，避免按 IP 攻击时 Map 无限增长 */
  sweep(idleMs = 5 * 60 * 1000): void {
    const t = this.now();
    for (const [key, bucket] of this.buckets) {
      if (t - bucket.updatedAt > idleMs) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}

export function createRateLimitMiddleware(options: RateLimitOptions): Middleware {
  const limiter = new TokenBucketLimiter(options.now);
  return async (ctx, next) => {
    if (!options.enabled) {
      await next();
      return;
    }
    const principal = ctx.state.principal as Principal | undefined;
    const who = principal ? `p:${principal.id}` : `ip:${ctx.ip}`;
    const isSse = ctx.path === '/api/stream';
    const isRead = ctx.method === 'GET' || ctx.method === 'HEAD' || ctx.method === 'OPTIONS';

    let key: string;
    let capacity: number;
    let refillPerMs: number;
    if (isSse) {
      key = `sse:${who}`;
      capacity = options.ssePerMin;
      refillPerMs = options.ssePerMin / 60000;
    } else if (isRead) {
      key = `read:${who}`;
      capacity = options.readPerSec;
      refillPerMs = options.readPerSec / 1000;
    } else {
      key = `write:${who}`;
      capacity = options.writePerSec;
      refillPerMs = options.writePerSec / 1000;
    }

    if (limiter.size > 4096) limiter.sweep();
    const result = limiter.consume(key, capacity, refillPerMs);
    ctx.set('X-RateLimit-Limit', String(result.limit));
    ctx.set('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      ctx.set('Retry-After', String(result.retryAfterSec));
      throw errors.rateLimited('请求过于频繁，请稍后重试', { retry_after_sec: result.retryAfterSec });
    }
    await next();
  };
}

export function rateLimitMiddleware(): Middleware {
  return createRateLimitMiddleware({
    enabled: config.rateLimitEnabled,
    readPerSec: config.rateLimitReadPerSec,
    writePerSec: config.rateLimitWritePerSec,
    ssePerMin: config.rateLimitSsePerMin,
  });
}
