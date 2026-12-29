import type Router from '@koa/router';
import { z } from 'zod';
import type { Store } from '../db/store.js';
import { ACCOUNT_PERMISSION_CATALOG, requireSession } from '../domain/permissions.js';
import { errors } from '../errors.js';
import { ok, parseBody } from '../middleware/validate.js';
import {
  createAccountByAdmin, deleteAccountByAdmin, listAllAccountsForAdmin, resetAccountPasswordByAdmin,
  updateAccountByAdmin, updateAccountPermissionsByAdmin,
} from '../services/accountService.js';
import type { Principal } from '../types.js';

const usernameSchema = z.string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.string().min(3, '用户名至少 3 个字符').max(32, '用户名最多 32 个字符')
    .regex(/^[a-z0-9_.-]+$/, '用户名只能包含字母、数字、下划线、点和短横线'));

const passwordSchema = z.string().min(6, '密码至少 6 位').max(72, '密码最多 72 位');

/** 帐号中心：管理账号列表 / 新建 / 启停 / 重置密码 / 权限管理（仅管理员 + 登录会话） */
export function registerAccountRoutes(router: Router, store: Store) {
  router.get('/api/accounts', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const q = typeof ctx.query.q === 'string' && ctx.query.q.trim() ? ctx.query.q.trim() : undefined;
    const rawStatus = typeof ctx.query.status === 'string' ? ctx.query.status : undefined;
    if (rawStatus && rawStatus !== 'active' && rawStatus !== 'disabled') {
      throw errors.badRequest('status 仅支持 active / disabled');
    }
    const list = await listAllAccountsForAdmin(store, principal, {
      q, status: rawStatus as 'active' | 'disabled' | undefined,
    });
    // 同时下发权限清单，供前端渲染权限管理勾选项
    ok(ctx, { ...list, permissions: ACCOUNT_PERMISSION_CATALOG });
  });

  router.post('/api/accounts', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, z.object({
      username: usernameSchema,
      password: passwordSchema,
      display_name: z.string().trim().min(1).max(40).optional(),
    }));
    ctx.status = 201;
    ok(ctx, {
      account: await createAccountByAdmin(store, principal, {
        username: body.username, password: body.password, displayName: body.display_name,
      }),
    });
  });

  router.patch('/api/accounts/:id', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, z.object({
      display_name: z.string().trim().min(1).max(40).optional(),
      status: z.enum(['active', 'disabled']).optional(),
    }));
    if (!body.display_name && !body.status) throw errors.badRequest('缺少可更新字段');
    ok(ctx, {
      account: await updateAccountByAdmin(store, principal, ctx.params.id, {
        displayName: body.display_name, status: body.status,
      }),
    });
  });

  // 权限管理：完整替换账号的 scope 列表
  router.put('/api/accounts/:id/permissions', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, z.object({
      scopes: z.array(z.string().trim().min(1)).max(64),
    }));
    ok(ctx, {
      account: await updateAccountPermissionsByAdmin(store, principal, ctx.params.id, body.scopes),
    });
  });

  // 删除账号：立即失效并移出帐号中心（不可恢复），停用/启用能力保留
  router.delete('/api/accounts/:id', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    ok(ctx, {
      account: await deleteAccountByAdmin(store, principal, ctx.params.id),
      deleted: true,
    });
  });

  router.post('/api/accounts/:id/reset-password', async (ctx) => {
    requireSession(ctx);
    const principal = ctx.state.principal as Principal;
    const body = parseBody(ctx, z.object({ new_password: passwordSchema }));
    ok(ctx, {
      account: await resetAccountPasswordByAdmin(store, principal, ctx.params.id, body.new_password),
    });
  });
}
