import { describe, expect, it } from 'vitest';

// 示例脚本是零依赖 ESM，直接动态导入（不参与 TS 编译）
const loadClient = async () => {
  const mod = await import('../../examples/agent-client.mjs');
  return mod.createAgentClient as (opts: Record<string, unknown>) => any;
};

interface Call { url: string; method: string; headers: Record<string, string>; body: any }

function fakeFetch(handler: (call: Call, index: number) => { status: number; body: any; headers?: Record<string, string> }) {
  const calls: Call[] = [];
  const impl = async (url: string, init: any) => {
    const call: Call = {
      url,
      method: init?.method || 'GET',
      headers: init?.headers || {},
      body: init?.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const out = handler(call, calls.length - 1);
    return {
      ok: out.status >= 200 && out.status < 300,
      status: out.status,
      headers: { get: (name: string) => out.headers?.[name.toLowerCase()] ?? null },
      text: async () => JSON.stringify(out.body),
    };
  };
  return { impl, calls };
}

describe('examples/agent-client.mjs', () => {
  it('提交遇到 LEASE_LOST 时重新领取租约并沿用同一幂等键重提', async () => {
    const createAgentClient = await loadClient();
    const { impl, calls } = fakeFetch((call, i) => {
      if (call.url.endsWith('/response') && i === 0) {
        return { status: 409, body: { error: { code: 'LEASE_LOST', message: '租约已超时' }, data: null } };
      }
      if (call.url.endsWith('/lease')) {
        return { status: 200, body: { data: { leaseToken: 'new-lease-token', fencingToken: 2, leaseUntil: new Date(Date.now() + 300000).toISOString() } } };
      }
      if (call.url.endsWith('/response')) {
        return { status: 200, body: { data: { status: 'completed', version: 7 } } };
      }
      throw new Error('unexpected ' + call.url);
    });

    const client = createAgentClient({ base: 'http://x', token: 'tkn', fetchImpl: impl });
    const result = await client.submitResponse('asg-1', {
      lease: { leaseToken: 'old-lease-token', fencingToken: 1 },
      idempotencyKey: 'resp-key-1',
      body: { note: 'ok', confidence: 0.9 },
    });
    expect(result).toEqual({ status: 'completed', version: 7 });
    expect(calls.map((c) => c.url.replace('http://x', ''))).toEqual([
      '/api/agent/assignments/asg-1/response',
      '/api/agent/assignments/asg-1/lease',
      '/api/agent/assignments/asg-1/response',
    ]);
    // 两次提交使用同一个幂等键（不产生重复回复）
    expect(calls[0].headers['Idempotency-Key']).toBe('resp-key-1');
    expect(calls[2].headers['Idempotency-Key']).toBe('resp-key-1');
    // 第二次提交换上重新领取的租约令牌
    expect(calls[0].body).toMatchObject({ lease_token: 'old-lease-token', fencing_token: 1 });
    expect(calls[2].body).toMatchObject({ lease_token: 'new-lease-token', fencing_token: 2 });
  });

  it('未传租约时先领取租约再提交', async () => {
    const createAgentClient = await loadClient();
    const { impl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/lease')) {
        return { status: 200, body: { data: { leaseToken: 'lease-a', fencingToken: 3, leaseUntil: new Date().toISOString() } } };
      }
      return { status: 200, body: { data: { status: 'completed', version: 1 } } };
    });
    const client = createAgentClient({ base: 'http://x', token: 'tkn', fetchImpl: impl });
    await client.submitResponse('asg-2', { body: { note: 'n', confidence: 0.8 } });
    expect(calls[0].url).toContain('/lease');
    expect(calls[1].body).toMatchObject({ lease_token: 'lease-a', fencing_token: 3 });
  });

  it('429 限流按 Retry-After 重试后成功', async () => {
    const createAgentClient = await loadClient();
    const { impl, calls } = fakeFetch((call, i) => {
      if (i === 0) return { status: 429, body: { error: { code: 'RATE_LIMITED' } }, headers: { 'retry-after': '0.1' } };
      return { status: 200, body: { data: { items: [] } } };
    });
    const client = createAgentClient({ base: 'http://x', token: 'tkn', fetchImpl: impl });
    const list = await client.listAssignments();
    expect(list).toEqual({ items: [] });
    expect(calls).toHaveLength(2);
  });
});
