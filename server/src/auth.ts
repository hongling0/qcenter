import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Context, Middleware } from 'koa';
import { config } from './config.js';
import type { Store } from './db/store.js';
import { DEMO_AGENT, DEMO_HUMAN } from './db/memoryStore.js';
import type { CredentialKind } from './domain/permissions.js';
import { errors } from './errors.js';
import type { Account, Principal } from './types.js';

/** 无需登录即可访问的接口 */
const PUBLIC_PATHS = new Set([
  '/api/health',
  '/api/auth/demo',
  '/api/auth/register',
  '/api/auth/login',
]);

export function hashCredential(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 演示令牌（无状态、无账号）；cred 标明本令牌对应的凭证类型 */
export function issueToken(principal: Principal, credential: CredentialKind = 'session'): string {
  return jwt.sign(
    { sub: principal.id, tid: principal.tenantId, cred: credential, scopes: principal.scopes },
    config.jwtSecret,
    { expiresIn: '12h' },
  );
}

/** 账号令牌：带 aid + tv（会话版本），退出登录或改密后旧令牌立即失效 */
export function issueAccountToken(account: Account, principal: Principal): string {
  return jwt.sign(
    {
      sub: principal.id, tid: principal.tenantId, cred: 'session',
      scopes: principal.scopes, aid: account.id, tv: account.tokenVersion,
    },
    config.jwtSecret,
    { expiresIn: '7d' },
  );
}

export async function resolvePrincipal(
  ctx: Context, store: Store,
): Promise<{ principal: Principal; credential: CredentialKind }> {
  const header = ctx.get('Authorization');
  const queryToken = typeof ctx.query.token === 'string' ? ctx.query.token : undefined;
  const apiKey = ctx.get('X-API-Key');
  let principal: Principal | null = null;
  let accountId: string | undefined;
  let tokenVersion: number | undefined;
  let credential: CredentialKind = 'session';

  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
  const token = bearer || queryToken;
  if (token) {
    try {
      const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
      if (typeof payload.sub === 'string') principal = await store.transaction((tx) => tx.getPrincipal(payload.sub!));
      if (typeof payload.aid === 'string') accountId = payload.aid;
      if (typeof payload.tv === 'number') tokenVersion = payload.tv;
      if (payload.cred === 'api_key' || payload.cred === 'session') credential = payload.cred;
    } catch {
      // 兼容把 API Key 放在 Authorization: Bearer 中的调用方
      if (bearer) {
        principal = await store.transaction((tx) => tx.getPrincipalByCredential(hashCredential(bearer)));
        credential = 'api_key';
      }
    }
  } else if (apiKey) {
    principal = await store.transaction((tx) => tx.getPrincipalByCredential(hashCredential(apiKey)));
    credential = 'api_key';
  }

  if (!principal || principal.status !== 'active') throw errors.unauthorized();

  // 账号令牌：校验账号仍启用、归属一致且未被“退出登录/改密”失效
  if (accountId) {
    const account = await store.transaction((tx) => tx.getAccount(accountId));
    if (!account || account.status !== 'active' || account.principalId !== principal.id) {
      throw errors.unauthorized('会话已失效，请重新登录');
    }
    if (tokenVersion === undefined || tokenVersion !== account.tokenVersion) {
      throw errors.unauthorized('会话已失效，请重新登录');
    }
  }
  return { principal, credential };
}

export function authMiddleware(store: Store): Middleware {
  return async (ctx, next) => {
    if (!ctx.path.startsWith('/api/') || PUBLIC_PATHS.has(ctx.path)) {
      await next();
      return;
    }
    const resolved = await resolvePrincipal(ctx, store);
    ctx.state.principal = resolved.principal;
    ctx.state.credential = resolved.credential;
    await next();
  };
}

export async function demoAuth(store: Store) {
  if (config.dbDriver !== 'memory') throw errors.notFound('演示鉴权仅在 memory 模式可用');
  return store.transaction(async (tx) => {
    const human = await tx.getPrincipal(DEMO_HUMAN);
    if (!human || human.status !== 'active') throw errors.notFound('演示主体不存在');
    // 演示 Agent 可被用户在页面删除：删除/停用后不再自动恢复，演示入口降级为只签发 humanToken
    const agent = await tx.getPrincipal(DEMO_AGENT);
    let agentToken: string | null = null;
    let agentApiKey: string | null = null;
    let agentId: string | null = null;
    if (agent && agent.status === 'active') {
      const key = 'demo-agent-key-001';
      const hash = hashCredential(key);
      // 种子 Agent 的凭证哈希为空，首次签发时补齐；不改动启用状态，保证“删除后不复活”
      if (agent.credentialsHash !== hash) {
        await tx.updatePrincipal(agent.id, agent.tenantId, { credentialsHash: hash });
      }
      agentToken = issueToken(agent, 'api_key');
      agentApiKey = key;
      agentId = agent.id;
    }
    return {
      humanToken: issueToken(human, 'session'),
      agentToken,
      agentApiKey,
      humanId: human.id,
      agentId,
    };
  });
}
