import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/db/memoryStore.js';

let closeServer: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (closeServer) { await closeServer(); closeServer = null; }
});

async function start() {
  const store = new MemoryStore();
  const server = createApp(store).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { store, base };
}

async function json(base: string, pathname: string, opts: RequestInit = {}) {
  const res = await fetch(base + pathname, opts);
  return { status: res.status, body: await res.json() as any };
}

function headers(token?: string, extra: Record<string, string> = {}) {
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

async function login(base: string, username: string, password: string) {
  return json(base, '/api/auth/login', {
    method: 'POST', headers: headers(), body: JSON.stringify({ username, password }),
  });
}

describe('帐号中心：管理员管理账号', () => {
  it('管理员可查看全部账号、创建账号并搜索过滤；普通账号无权进入', async () => {
    const { base } = await start();
    const admin = await login(base, 'demo', 'demo1234');
    expect(admin.status).toBe(200);
    const adminToken = admin.body.data.token as string;

    const created = await json(base, '/api/accounts', {
      method: 'POST', headers: headers(adminToken),
      body: JSON.stringify({ username: 'alice', password: 'secret123', display_name: '爱丽丝' }),
    });
    expect(created.status).toBe(201);
    expect(created.body.data.account.username).toBe('alice');
    expect(created.body.data.account.displayName).toBe('爱丽丝');

    // 新账号自行登录后不可访问帐号中心
    const aliceLogin = await login(base, 'alice', 'secret123');
    expect(aliceLogin.status).toBe(200);
    const aliceToken = aliceLogin.body.data.token as string;
    const denied = await json(base, '/api/accounts', { headers: headers(aliceToken) });
    expect(denied.status).toBe(403);
    const deniedCreate = await json(base, '/api/accounts', {
      method: 'POST', headers: headers(aliceToken),
      body: JSON.stringify({ username: 'bob', password: 'secret123' }),
    });
    expect(deniedCreate.status).toBe(403);

    // 管理员列表包含 demo 与 alice，并带 agentCount
    const all = await json(base, '/api/accounts', { headers: headers(adminToken) });
    expect(all.status).toBe(200);
    expect(all.body.data.total).toBeGreaterThanOrEqual(2);
    const usernames = all.body.data.items.map((a: any) => a.username);
    expect(usernames).toContain('demo');
    expect(usernames).toContain('alice');
    expect(all.body.data.items.every((a: any) => typeof a.agentCount === 'number')).toBe(true);
    // 不返回密码哈希
    expect(JSON.stringify(all.body.data.items)).not.toContain('scrypt$');

    const searched = await json(base, '/api/accounts?q=alice', { headers: headers(adminToken) });
    expect(searched.body.data.items).toHaveLength(1);
    expect(searched.body.data.items[0].displayName).toBe('爱丽丝');

    // 重复用户名 409
    const dup = await json(base, '/api/accounts', {
      method: 'POST', headers: headers(adminToken),
      body: JSON.stringify({ username: 'alice', password: 'secret123' }),
    });
    expect(dup.status).toBe(409);
  });

  it('停用账号立即失效登录与会话，启用后恢复；不能停用自己', async () => {
    const { base } = await start();
    const admin = await login(base, 'demo', 'demo1234');
    const adminToken = admin.body.data.token as string;

    const created = await json(base, '/api/accounts', {
      method: 'POST', headers: headers(adminToken),
      body: JSON.stringify({ username: 'carol', password: 'secret123' }),
    });
    const carolId = created.body.data.account.id as string;
    const carol = await login(base, 'carol', 'secret123');
    const carolToken = carol.body.data.token as string;

    const disabled = await json(base, `/api/accounts/${carolId}`, {
      method: 'PATCH', headers: headers(adminToken), body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body.data.account.status).toBe('disabled');

    // 旧会话立即失效、无法再登录
    const me = await json(base, '/api/auth/me', { headers: headers(carolToken) });
    expect(me.status).toBe(401);
    const relogin = await login(base, 'carol', 'secret123');
    expect(relogin.status).toBe(401);

    // 状态过滤
    const disabledList = await json(base, '/api/accounts?status=disabled', { headers: headers(adminToken) });
    expect(disabledList.body.data.items.map((a: any) => a.username)).toEqual(['carol']);

    // 重新启用后可登录
    const enabled = await json(base, `/api/accounts/${carolId}`, {
      method: 'PATCH', headers: headers(adminToken), body: JSON.stringify({ status: 'active' }),
    });
    expect(enabled.status).toBe(200);
    expect((await login(base, 'carol', 'secret123')).status).toBe(200);

    // 管理员不能停用自己
    const self = await json(base, `/api/accounts/${admin.body.data.account.id}`, {
      method: 'PATCH', headers: headers(adminToken), body: JSON.stringify({ status: 'disabled' }),
    });
    expect(self.status).toBe(400);
  });

  it('管理员重置密码后旧密码与旧会话失效；不允许重置自己密码', async () => {
    const { base } = await start();
    const admin = await login(base, 'demo', 'demo1234');
    const adminToken = admin.body.data.token as string;
    const created = await json(base, '/api/accounts', {
      method: 'POST', headers: headers(adminToken),
      body: JSON.stringify({ username: 'dave', password: 'secret123' }),
    });
    const daveId = created.body.data.account.id as string;
    const dave = await login(base, 'dave', 'secret123');
    const daveToken = dave.body.data.token as string;

    const reset = await json(base, `/api/accounts/${daveId}/reset-password`, {
      method: 'POST', headers: headers(adminToken), body: JSON.stringify({ new_password: 'newpass456' }),
    });
    expect(reset.status).toBe(200);

    expect((await json(base, '/api/auth/me', { headers: headers(daveToken) })).status).toBe(401);
    expect((await login(base, 'dave', 'secret123')).status).toBe(401);
    expect((await login(base, 'dave', 'newpass456')).status).toBe(200);

    const selfReset = await json(base, `/api/accounts/${admin.body.data.account.id}/reset-password`, {
      method: 'POST', headers: headers(adminToken), body: JSON.stringify({ new_password: 'whatever1' }),
    });
    expect(selfReset.status).toBe(400);
  });

  it('API Key 不能访问帐号中心（必须使用登录会话）', async () => {
    const { base } = await start();
    const admin = await login(base, 'demo', 'demo1234');
    const adminToken = admin.body.data.token as string;
    const issued = await json(base, '/api/account/api-key', {
      method: 'POST', headers: headers(adminToken), body: '{}',
    });
    expect(issued.status).toBe(200);
    const apiKey = issued.body.data.apiKey as string;
    const res = await json(base, '/api/accounts', { headers: { 'X-API-Key': apiKey } });
    expect(res.status).toBe(403);
  });
});

describe('帐号权限管理与删除', () => {
  it('管理员可查看并修改账号权限，变更立即生效且不能移除自己的管理权限', async () => {
    const { base } = await start();
    const admin = await login(base, 'demo', 'demo1234');
    const adminToken = admin.body.data.token as string;
    const created = await json(base, '/api/accounts', {
      method: 'POST', headers: headers(adminToken),
      body: JSON.stringify({ username: 'erin', password: 'secret123' }),
    });
    const erinId = created.body.data.account.id as string;
    const erin = await login(base, 'erin', 'secret123');
    const erinToken = erin.body.data.token as string;

    // 列表带权限与权限清单
    const listed = await json(base, '/api/accounts', { headers: headers(adminToken) });
    expect(listed.status).toBe(200);
    const erinItem = listed.body.data.items.find((a: any) => a.username === 'erin');
    expect(Array.isArray(erinItem.scopes)).toBe(true);
    expect(erinItem.scopes).not.toContain('accounts:manage');
    expect(Array.isArray(listed.body.data.permissions)).toBe(true);
    expect(listed.body.data.permissions.map((p: any) => p.key)).toContain('accounts:manage');

    // 普通账号无权修改权限
    const denied = await json(base, `/api/accounts/${erinId}/permissions`, {
      method: 'PUT', headers: headers(erinToken),
      body: JSON.stringify({ scopes: ['questions:read', 'accounts:manage'] }),
    });
    expect(denied.status).toBe(403);

    // 收紧为只读：变更立即生效
    const tightened = await json(base, `/api/accounts/${erinId}/permissions`, {
      method: 'PUT', headers: headers(adminToken),
      body: JSON.stringify({ scopes: ['questions:read'] }),
    });
    expect(tightened.status).toBe(200);
    expect(tightened.body.data.account.scopes).toEqual(['questions:read']);

    const me = await json(base, '/api/auth/me', { headers: headers(erinToken) });
    expect(me.status).toBe(200);
    expect(me.body.data.principal.scopes).toEqual(['questions:read']);
    // 缺少 questions:create / agent:execute 时相应接口被拒
    const createQ = await json(base, '/api/questions', {
      method: 'POST', headers: headers(erinToken, { 'Idempotency-Key': 'perm-check-1' }),
      body: JSON.stringify({ title: '无权限创建' }),
    });
    expect(createQ.status).toBe(403);
    const agentList = await json(base, '/api/agent/assignments', { headers: headers(erinToken) });
    expect(agentList.status).toBe(403);

    // 授予帐号管理权限后可进入帐号中心
    const granted = await json(base, `/api/accounts/${erinId}/permissions`, {
      method: 'PUT', headers: headers(adminToken),
      body: JSON.stringify({ scopes: ['questions:read', 'accounts:manage'] }),
    });
    expect(granted.status).toBe(200);
    expect((await json(base, '/api/accounts', { headers: headers(erinToken) })).status).toBe(200);

    // 不能移除当前登录账号自己的帐号管理权限（避免把自己锁在门外）
    const selfLockout = await json(base, `/api/accounts/${erinId}/permissions`, {
      method: 'PUT', headers: headers(erinToken),
      body: JSON.stringify({ scopes: ['questions:read'] }),
    });
    expect(selfLockout.status).toBe(400);

    // 未知权限 / 空权限被拒
    const unknown = await json(base, `/api/accounts/${erinId}/permissions`, {
      method: 'PUT', headers: headers(adminToken),
      body: JSON.stringify({ scopes: ['questions:read', 'root:all'] }),
    });
    expect(unknown.status).toBe(400);
    const empty = await json(base, `/api/accounts/${erinId}/permissions`, {
      method: 'PUT', headers: headers(adminToken),
      body: JSON.stringify({ scopes: [] }),
    });
    expect(empty.status).toBe(400);
  });

  it('管理员可删除账号：立即失效并从帐号中心移除，用户名可重新注册；保留停用/启用；不暴露 API Key 或哈希', async () => {
    const { base } = await start();
    const admin = await login(base, 'demo', 'demo1234');
    const adminToken = admin.body.data.token as string;
    const created = await json(base, '/api/accounts', {
      method: 'POST', headers: headers(adminToken),
      body: JSON.stringify({ username: 'frank', password: 'secret123' }),
    });
    const frankId = created.body.data.account.id as string;
    const frank = await login(base, 'frank', 'secret123');
    const frankToken = frank.body.data.token as string;
    // 给 frank 签发自身 API Key 并创建一个名下的 Agent
    const ownKeyRes = await json(base, '/api/account/api-key', {
      method: 'POST', headers: headers(frankToken), body: '{}',
    });
    const ownKey = ownKeyRes.body.data.apiKey as string;
    const agent = await json(base, '/api/account/agents', {
      method: 'POST', headers: headers(frankToken),
      body: JSON.stringify({ name: 'frank-agent' }),
    });
    expect(agent.status).toBe(201);
    const agentKey = agent.body.data.apiKey as string;

    // 普通账号不能删除账号（403）
    const forbidden = await json(base, `/api/accounts/${frankId}`, {
      method: 'DELETE', headers: headers(frankToken),
    });
    expect(forbidden.status).toBe(403);

    // 管理员删除 → 200，从列表移除
    const del = await json(base, `/api/accounts/${frankId}`, {
      method: 'DELETE', headers: headers(adminToken),
    });
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(true);
    expect(del.body.data.account.username).toBe('frank');
    const after = await json(base, '/api/accounts', { headers: headers(adminToken) });
    expect(after.body.data.items.map((a: any) => a.username)).not.toContain('frank');

    // 旧登录会话、密码、自身 API Key、名下 Agent Key 全部立即失效
    expect((await json(base, '/api/auth/me', { headers: headers(frankToken) })).status).toBe(401);
    expect((await login(base, 'frank', 'secret123')).status).toBe(401);
    expect((await json(base, '/api/auth/me', { headers: { 'X-API-Key': ownKey } })).status).toBe(401);
    expect((await json(base, '/api/agent/assignments', { headers: { 'X-API-Key': agentKey } })).status).toBe(401);
    // 重复删除返回 404
    expect((await json(base, `/api/accounts/${frankId}`, {
      method: 'DELETE', headers: headers(adminToken),
    })).status).toBe(404);

    // 不能删除当前登录账号
    const self = await json(base, `/api/accounts/${admin.body.data.account.id}`, {
      method: 'DELETE', headers: headers(adminToken),
    });
    expect(self.status).toBe(400);

    // 删除后用户名释放，可重新注册同名账号（全新独立账号）
    const again = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'frank', password: 'newpass456' }),
    });
    expect(again.status).toBe(201);
    expect(again.body.data.account.id).not.toBe(frankId);
    expect((await login(base, 'frank', 'newpass456')).status).toBe(200);

    // 停用/启用能力保留
    const carol = await json(base, '/api/accounts', {
      method: 'POST', headers: headers(adminToken),
      body: JSON.stringify({ username: 'carol', password: 'secret123' }),
    });
    const carolId = carol.body.data.account.id as string;
    expect((await json(base, `/api/accounts/${carolId}`, {
      method: 'PATCH', headers: headers(adminToken), body: JSON.stringify({ status: 'disabled' }),
    })).status).toBe(200);
    expect((await json(base, `/api/accounts/${carolId}`, {
      method: 'PATCH', headers: headers(adminToken), body: JSON.stringify({ status: 'active' }),
    })).status).toBe(200);

    // 管理员为自己的账号签发 API Key 后，列表仍不返回 Key 明文或任何哈希
    const issued = await json(base, '/api/account/api-key', {
      method: 'POST', headers: headers(adminToken), body: '{}',
    });
    expect(issued.status).toBe(200);
    const apiKey = issued.body.data.apiKey as string;
    expect(apiKey.startsWith('qca_')).toBe(true);

    const listText = JSON.stringify((await json(base, '/api/accounts', { headers: headers(adminToken) })).body.data);
    expect(listText).not.toContain(apiKey);
    expect(listText).not.toContain('qca_');
    expect(listText).not.toContain('scrypt$');
    expect(listText).not.toContain('credentialsHash');
    expect(listText).not.toContain('passwordHash');
    expect(listText).not.toContain('apiKey');
  });
});
