import type { Middleware } from 'koa';
import { ZodError } from 'zod';
import { AppError, errors } from '../errors.js';

export const errorMiddleware: Middleware = async (ctx, next) => {
  try {
    await next();
  } catch (err) {
    let appError: AppError;
    if (err instanceof AppError) {
      appError = err;
    } else if (err instanceof ZodError) {
      appError = errors.validation('请求参数校验失败', err.issues);
    } else {
      console.error('[qcenter] unhandled error', err);
      appError = new AppError('BAD_REQUEST', err instanceof Error ? err.message : '内部错误', 500, false);
    }
    ctx.status = appError.status;
    ctx.body = {
      data: null,
      error: {
        code: appError.code,
        message: appError.message,
        retryable: appError.retryable,
        details: appError.details,
      },
      meta: { trace_id: ctx.get('X-Trace-Id') || null },
    };
  }
};
