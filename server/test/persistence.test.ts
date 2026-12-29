import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { DEMO_TENANT, MemoryStore } from '../src/db/memoryStore.js';

let closeServer: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (closeServer) { await closeServer(); closeServer = null; }
});

async function start(store: MemoryStore) {
  const server = createApp(store).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const auth = await (await fetch(`${base}/api/auth/demo`)).json();
  return {
    base,
    auth: auth.data as { humanToken: string; agentApiKey: string; agentId: string; humanId: string },
  };
}

async function json(base: string, p: string, opts: RequestInit = {}) {
  const res = await fetch(base + p, opts);
  return { status: res.status, body: await res.json() };
}

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-persist-'));
  return path.join(dir, 'memory-store.json');
}

describe('MemoryStore 持久化：重启保留数据', () => {
  it('事务提交后落盘，重启后任务、消息、结论都还在', async () => {
    const file = tmpFile();

    // 第一次启动：创建任务并让 Agent 回复
    const store1 = new MemoryStore({ persistPath: file });
    const first = await start(store1);
    const created = await json(first.base, '/api/questions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${first.auth.humanToken}`,
        'Idempotency-Key': 'persist-create-1',
      },
      body: JSON.stringify({ title: '重启保留测试', assignee_id: first.auth.agentId }),
    });
    expect(created.status).toBe(201);
    const questionId = created.body.data.question.id as string;
    const sent = await json(first.base, `/api/questions/${questionId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${first.auth.humanToken}`,
        'Idempotency-Key': 'persist-msg-1',
      },
      body: JSON.stringify({ text: '重启后这条消息也要在' }),
    });
    expect(sent.status).toBe(201);
    await store1.flush();
    await closeServer!();
    closeServer = null;

    // 第二次启动：同一数据文件重新加载
    const store2 = new MemoryStore({ persistPath: file });
    const second = await start(store2);
    const detail = await json(second.base, `/api/questions/${questionId}`, {
      headers: { Authorization: `Bearer ${second.auth.humanToken}` },
    });
    expect(detail.status).toBe(200);
    expect(detail.body.data.question.snapshot.title).toBe('重启保留测试');

    const inbox = await json(second.base, '/api/me/inbox', {
      headers: { Authorization: `Bearer ${second.auth.humanToken}` },
    });
    const texts = inbox.body.data.messages.map((m: any) => m.content?.text || m.content?.summary || '');
    expect(texts.some((t: string) => t.includes('重启后这条消息也要在'))).toBe(true);

    // 新任务的事件序号在旧序号之后继续递增（seq 不归零）
    const before = inbox.body.data.messages.reduce((m: number, x: any) => Math.max(m, x.seq), 0);
    const created2 = await json(second.base, '/api/questions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${second.auth.humanToken}`,
        'Idempotency-Key': 'persist-create-2',
      },
      body: JSON.stringify({ title: '重启后的新任务', assignee_id: second.auth.agentId }),
    });
    expect(created2.status).toBe(201);
    const inbox2 = await json(second.base, '/api/me/inbox', {
      headers: { Authorization: `Bearer ${second.auth.humanToken}` },
    });
    const after = inbox2.body.data.messages.reduce((m: number, x: any) => Math.max(m, x.seq), 0);
    expect(after).toBeGreaterThan(before);
  });

  it('数据文件损坏时备份原文件并降级为种子数据，不静默覆盖', async () => {
    const file = tmpFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not valid json', 'utf8');

    const store = new MemoryStore({ persistPath: file });
    const { base } = await start(store);
    const health = await json(base, '/api/health');
    expect(health.status).toBe(200);

    const backups = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-'));
    expect(backups.length).toBe(1);
    expect(fs.readFileSync(path.join(path.dirname(file), backups[0]), 'utf8')).toBe('{not valid json');
  });

  it('只读事务不落盘；高频写入合并落盘且不丢最后一次状态', async () => {
    const file = tmpFile();
    const store = new MemoryStore({ persistPath: file });

    // 纯读事务（模拟 SSE 轮询 / 列表查询）不应该触发整库序列化写盘
    for (let i = 0; i < 20; i++) {
      await store.transaction((tx) => tx.listPrincipals(DEMO_TENANT));
    }
    await store.flush();
    expect(fs.existsSync(file)).toBe(false);

    // 连续 30 次写事务：写盘次数应远少于事务数（合并写），且最终文件包含全部 30 条
    const renameSpy = vi.spyOn(fs.promises, 'rename');
    try {
      for (let i = 0; i < 30; i++) {
        await store.transaction(async (tx) => {
          await tx.insertAudit({
            tenantId: DEMO_TENANT,
            actorType: 'system',
            actorId: null,
            action: `coalesce-${i}`,
            aggregateId: null,
            traceId: 't',
            requestHash: null,
            prevHash: null,
            rowHash: `h-${i}`,
            createdAt: new Date(),
          });
        });
      }
      await store.flush();
      const writes = renameSpy.mock.calls.length;
      expect(writes).toBeGreaterThan(0);
      expect(writes).toBeLessThan(30);
      const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
      const actions = (persisted.data.audits as Array<{ action: string }>).map((a) => a.action);
      expect(actions.filter((a) => a.startsWith('coalesce-'))).toHaveLength(30);
    } finally {
      renameSpy.mockRestore();
    }
  });
});
