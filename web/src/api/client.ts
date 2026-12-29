export interface ApiEnvelope<T> {
  data: T;
  error: { code: string; message: string; retryable: boolean; details?: unknown } | null;
  meta: Record<string, unknown>;
}

export class ApiError extends Error {
  constructor(public code: string, message: string, public status: number) {
    super(message);
  }
}

const TOKEN_KEY = 'qcenter_token';

function readStoredToken(): string {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}

let currentToken = readStoredToken();
let onUnauthorized: (() => void) | null = null;

export function setToken(token: string) {
  currentToken = token;
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* 隐私模式等场景忽略存储失败 */ }
}
export function getToken() { return currentToken; }

/** 注册 401 回调：令牌失效时由 store 清理状态并回到登录页 */
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn;
}

const AUTH_PATHS = ['/api/auth/login', '/api/auth/register', '/api/auth/demo'];

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; token?: string; idempotencyKey?: string } = {},
): Promise<T> {
  const token = options.token ?? currentToken;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  const res = await fetch(path, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const envelope = (await res.json()) as ApiEnvelope<T>;
  if (envelope.error) {
    if (res.status === 401 && token && !AUTH_PATHS.some((p) => path.startsWith(p))) {
      onUnauthorized?.();
    }
    throw new ApiError(envelope.error.code, envelope.error.message, res.status);
  }
  return envelope.data;
}
