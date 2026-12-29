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

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() as any };
}

function headers(token?: string, extra: Record<string, string> = {}) {
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

describe('帐号系统：注册 / 登录 / 会话', () => {
  it('注册后可用令牌访问，重复用户名与弱密码被拒绝', async () => {
    const { base } = await start();
    const reg = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'Alice', password: 'secret123', display_name: '爱丽丝' }),
    });
    expect(reg.status).toBe(201);
    expect(reg.body.data.account.username).toBe('alice');
    expect(reg.body.data.account.displayName).toBe('爱丽丝');
    expect(reg.body.data.principal.name).toBe('爱丽丝');
    expect(reg.body.data.account.passwordHash).toBeUndefined();
    const token = reg.body.data.token as string;

    const me = await json(base, '/api/auth/me', { headers: headers(token) });
    expect(me.status).toBe(200);
    expect(me.body.data.account.username).toBe('alice');

    const dup = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'alice', password: 'other123' }),
    });
    expect(dup.status).toBe(409);

    const weak = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'bob', password: '123' }),
    });
    expect(weak.status).toBe(422);

    const badName = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'a b', password: 'secret123' }),
    });
    expect(badName.status).toBe(422);
  });

  it('登录 / 退出登录 / 修改密码：旧令牌立即失效', async () => {
    const { base } = await start();
    await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'carol', password: 'secret123' }),
    });
    const wrong = await json(base, '/api/auth/login', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'carol', password: 'wrong-pass' }),
    });
    expect(wrong.status).toBe(401);

    const login = await json(base, '/api/auth/login', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'Carol', password: 'secret123' }),
    });
    expect(login.status).toBe(200);
    const token = login.body.data.token as string;
    expect((await json(base, '/api/auth/me', { headers: headers(token) })).status).toBe(200);

    // 退出登录：同一令牌再访问返回 401
    const out = await json(base, '/api/auth/logout', { method: 'POST', headers: headers(token) });
    expect(out.status).toBe(200);
    expect((await json(base, '/api/auth/me', { headers: headers(token) })).status).toBe(401);

    // 重新登录后改密：旧令牌失效、新令牌有效、旧密码不可再登录
    const login2 = await json(base, '/api/auth/login', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'carol', password: 'secret123' }),
    });
    const token2 = login2.body.data.token as string;
    const badCurrent = await json(base, '/api/auth/change-password', {
      method: 'POST', headers: headers(token2),
      body: JSON.stringify({ current_password: 'nope', new_password: 'newsecret456' }),
    });
    expect(badCurrent.status).toBe(401);

    const changed = await json(base, '/api/auth/change-password', {
      method: 'POST', headers: headers(token2),
      body: JSON.stringify({ current_password: 'secret123', new_password: 'newsecret456' }),
    });
    expect(changed.status).toBe(200);
    const token3 = changed.body.data.token as string;
    expect((await json(base, '/api/auth/me', { headers: headers(token2) })).status).toBe(401);
    expect((await json(base, '/api/auth/me', { headers: headers(token3) })).status).toBe(200);

    const oldLogin = await json(base, '/api/auth/login', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'carol', password: 'secret123' }),
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await json(base, '/api/auth/login', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'carol', password: 'newsecret456' }),
    });
    expect(newLogin.status).toBe(200);
  });

  it('内置演示账号 demo / demo1234 可登录，返回 7 天会话令牌', async () => {
    const { base } = await start();
    const login = await json(base, '/api/auth/login', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'demo', password: 'demo1234' }),
    });
    expect(login.status).toBe(200);
    expect(login.body.data.account.username).toBe('demo');
    expect(login.body.data.principal.id).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('账号数据按租户隔离：A 的任务 B 看不到', async () => {
    const { base } = await start();
    const a = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'usera', password: 'secret123' }),
    });
    const b = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'userb', password: 'secret123' }),
    });
    const tokenA = a.body.data.token as string;
    const tokenB = b.body.data.token as string;
    expect(a.body.data.principal.id).not.toBe(b.body.data.principal.id);

    const created = await json(base, '/api/questions', {
      method: 'POST', headers: headers(tokenA, { 'Idempotency-Key': 'auth-iso-create-1' }),
      body: JSON.stringify({ title: 'A 的私有任务', assignee_id: null }),
    });
    expect(created.status).toBe(201);
    const qid = created.body.data.question.id as string;

    const inboxB = await json(base, '/api/me/inbox?message_limit=0', { headers: headers(tokenB) });
    expect(inboxB.body.data.questions).toHaveLength(0);
    const centerB = await json(base, '/api/questions', { headers: headers(tokenB) });
    expect(centerB.body.data.total).toBe(0);
    const detailB = await json(base, `/api/questions/${qid}`, { headers: headers(tokenB) });
    expect(detailB.status).toBe(404);
    const msgB = await json(base, `/api/questions/${qid}/messages`, { headers: headers(tokenB) });
    expect([403, 404]).toContain(msgB.status);

    // demo 账号也看不到（不同租户）
    const demoLogin = await json(base, '/api/auth/login', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'demo', password: 'demo1234' }),
    });
    const demoToken = demoLogin.body.data.token as string;
    const detailDemo = await json(base, `/api/questions/${qid}`, { headers: headers(demoToken) });
    expect(detailDemo.status).toBe(404);
  });
});

describe('帐号下的 Agent 管理', () => {
  it('创建 Agent 返回一次性 API Key，可调用 Agent 接口；轮换与停用后旧 Key 失效', async () => {
    const { base } = await start();
    const reg = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'owner1', password: 'secret123' }),
    });
    const token = reg.body.data.token as string;

    const created = await json(base, '/api/account/agents', {
      method: 'POST', headers: headers(token),
      body: JSON.stringify({ name: 'my-agent' }),
    });
    expect(created.status).toBe(201);
    const agentId = created.body.data.agent.id as string;
    const apiKey = created.body.data.apiKey as string;
    expect(apiKey.startsWith('qca_')).toBe(true);

    const dup = await json(base, '/api/account/agents', {
      method: 'POST', headers: headers(token),
      body: JSON.stringify({ name: 'my-agent' }),
    });
    expect(dup.status).toBe(409);

    const list = await json(base, '/api/account/agents', { headers: headers(token) });
    expect(list.body.data.map((x: any) => x.name)).toEqual(['my-agent']);
    // 列表不泄露 key / hash
    expect(JSON.stringify(list.body.data)).not.toContain('qca_');

    const agentCall = await json(base, '/api/agent/assignments?include_messages=0', {
      headers: { 'X-API-Key': apiKey },
    });
    expect(agentCall.status).toBe(200);

    const rotated = await json(base, `/api/account/agents/${agentId}/rotate-key`, {
      method: 'POST', headers: headers(token), body: '{}',
    });
    expect(rotated.status).toBe(200);
    const newKey = rotated.body.data.apiKey as string;
    expect(newKey).not.toBe(apiKey);
    expect((await json(base, '/api/agent/assignments?include_messages=0', {
      headers: { 'X-API-Key': apiKey },
    })).status).toBe(401);
    expect((await json(base, '/api/agent/assignments?include_messages=0', {
      headers: { 'X-API-Key': newKey },
    })).status).toBe(200);

    const disabled = await json(base, `/api/account/agents/${agentId}`, {
      method: 'PATCH', headers: headers(token),
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body.data.status).toBe('disabled');
    expect((await json(base, '/api/agent/assignments?include_messages=0', {
      headers: { 'X-API-Key': newKey },
    })).status).toBe(401);
  });

  it('其他账号不能管理别人的 Agent', async () => {
    const { base } = await start();
    const a = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'ownerx', password: 'secret123' }),
    });
    const b = await json(base, '/api/auth/register', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ username: 'otherx', password: 'secret123' }),
    });
    const created = await json(base, '/api/account/agents', {
      method: 'POST', headers: headers(a.body.data.token),
      body: JSON.stringify({ name: 'x-agent' }),
    });
    const agentId = created.body.data.agent.id as string;
    const denied = await json(base, `/api/account/agents/${agentId}/rotate-key`, {
      method: 'POST', headers: headers(b.body.data.token), body: '{}',
    });
    expect(denied.status).toBe(404);
  });
});
