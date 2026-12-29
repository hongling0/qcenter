import type Router from '@koa/router';
import { z } from 'zod';
import { demoAuth } from '../auth.js';
import type { Store } from '../db/store.js';
import { requireSession } from '../domain/permissions.js';
import { errors } from '../errors.js';
import { ok, parseBody } from '../middleware/validate.js';
import {
  changePassword, createAgent, deleteAgent, getMe, issueOwnApiKey, listAgents, loginAccount, logoutAccount,
  registerAccount, revokeOwnApiKey, rotateAgentKey, updateAgent, updateDisplayName,
} from '../services/accountService.js';
import type { Principal } from '../types.js';

const usernameSchema = z.string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.string().min(3, '用户名至少 3 个字符').max(32, '用户名最多 32 个字符')
    .regex(/^[a-z0-9_.-]+$/, '用户名只能包含字母、数字、下划线、点和短横线'));

const passwordSchema = z.string().min(6, '密码至少 6 位').max(72, '密码最多 72 位');

const registerSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  display_name: z.string().trim().min(1).max(40).optional(),
});

const loginSchema = z.object({
  username: usernameSchema,
  password: z.string().min(1).max(72),
});

export function registerAuthRoutes(router: Router, store: Store) {
  // 公开接口：鉴权中间件已对 /api/auth/register、/api/auth/login、/api/auth/demo 放行
  router.post('/api/auth/register', async (ctx) => {
    const body = parseBody(ctx, registerSchema);
    const result = await registerAccount(store, {
      username: body.username, password: body.password, displayName: body.display_name,
    });
    ctx.status = 201;
    ok(ctx, result);
  });

  router.post('/api/auth/login', async (ctx) => {
    const body = parseBody(ctx, loginSchema);
    ok(ctx, await loginAccount(store, { username: body.username, password: body.password }));
  });

  router.get('/api/auth/demo', async (ctx) => ok(ctx, await demoAuth(store)));

  router.get('/api/auth/me', async (ctx) => {
    const principal = ctx.state.principal as Principal;
    ok(ctx, await getMe(store, principal));
  });

  router.post('/api/auth/logout', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    await logoutAccount(store, principal);
    ok(ctx, { loggedOut: true });
  });

  router.patch('/api/auth/profile', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, z.object({ display_name: z.string().trim().min(1).max(40) }));
    ok(ctx, await updateDisplayName(store, principal, body.display_name));
  });

  router.post('/api/auth/change-password', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, z.object({
      current_password: z.string().min(1).max(72),
      new_password: passwordSchema,
    }));
    ok(ctx, await changePassword(store, principal, {
      currentPassword: body.current_password, newPassword: body.new_password,
    }));
  });

  // ---- 当前账号自身的 API Key：与登录用户同一身份，可直接执行 /api/agent/* ----
  router.post('/api/account/api-key', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    ok(ctx, await issueOwnApiKey(store, principal));
  });

  router.delete('/api/account/api-key', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    ok(ctx, await revokeOwnApiKey(store, principal));
  });

  // ---- 账号下的 Agent 管理（API Key 只在创建 / 轮换时返回一次） ----
  router.get('/api/account/agents', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    ok(ctx, await listAgents(store, principal));
  });

  router.post('/api/account/agents', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, z.object({
      name: z.string().trim().min(1).max(50),
      callback_url: z.string().url().optional(),
    }));
    ctx.status = 201;
    ok(ctx, await createAgent(store, principal, {
      name: body.name, callbackUrl: body.callback_url,
    }));
  });

  router.post('/api/account/agents/:id/rotate-key', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    ok(ctx, await rotateAgentKey(store, principal, ctx.params.id));
  });

  router.patch('/api/account/agents/:id', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, z.object({
      name: z.string().trim().min(1).max(50).optional(),
      status: z.enum(['active', 'disabled']).optional(),
    }));
    if (!body.name && !body.status) throw errors.badRequest('缺少可更新字段');
    ok(ctx, await updateAgent(store, principal, ctx.params.id, {
      name: body.name, status: body.status,
    }));
  });

  router.delete('/api/account/agents/:id', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    ok(ctx, await deleteAgent(store, principal, ctx.params.id));
  });
}
