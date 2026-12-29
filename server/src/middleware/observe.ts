import type { Middleware } from 'koa';
import { recordRequest } from '../metrics.js';

/** 记录每个请求的耗时/状态，供 /api/admin/metrics 输出慢请求 topN 与错误率 */
export const observeMiddleware: Middleware = async (ctx, next) => {
  const start = process.hrtime.bigint();
  try {
    await next();
  } finally {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    recordRequest({
      method: ctx.method,
      path: ctx.path,
      status: ctx.status,
      ms,
      at: Date.now(),
    });
  }
};
