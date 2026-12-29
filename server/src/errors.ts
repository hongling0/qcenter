export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'STATE_CONFLICT'
  | 'LEASE_LOST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'PERMISSION_DENIED'
  | 'RATE_LIMITED'
  | 'CAPABILITY_MISMATCH'
  | 'NOT_FOUND'
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'METHOD_NOT_ALLOWED';

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly retryable: boolean = false,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const errors = {
  validation: (message: string, details?: unknown) =>
    new AppError('VALIDATION_FAILED', message, 422, false, details),
  stateConflict: (message = '非法或过期的状态转换') =>
    new AppError('STATE_CONFLICT', message, 409, false),
  leaseLost: (message = '租约已失效或被回收') =>
    new AppError('LEASE_LOST', message, 409, false),
  idempotencyConflict: () =>
    new AppError('IDEMPOTENCY_CONFLICT', '相同幂等键对应不同请求内容', 409, false),
  idempotencyInProgress: () =>
    new AppError('IDEMPOTENCY_IN_PROGRESS', '相同幂等键请求正在处理中', 409, true),
  permissionDenied: (message = '无权限执行该操作') =>
    new AppError('PERMISSION_DENIED', message, 403, false),
  capabilityMismatch: () =>
    new AppError('CAPABILITY_MISMATCH', 'Agent 不具备回答该问题类型的能力', 403, false),
  notFound: (message = '资源不存在') =>
    new AppError('NOT_FOUND', message, 404, false),
  badRequest: (message: string) =>
    new AppError('BAD_REQUEST', message, 400, false),
  /** 资源冲突（如用户名已存在） */
  conflict: (message: string) =>
    new AppError('STATE_CONFLICT', message, 409, false),
  unauthorized: (message = '未认证') =>
    new AppError('UNAUTHORIZED', message, 401, false),
  methodNotAllowed: (message = '不支持该操作') =>
    new AppError('METHOD_NOT_ALLOWED', message, 405, false),
  rateLimited: (message = '请求过于频繁，请稍后重试', details?: unknown) =>
    new AppError('RATE_LIMITED', message, 429, true, details),
};
