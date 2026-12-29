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
  const auth = await (await fetch(`${base}/api/auth/demo`)).json();
  return {
    base,
    auth: auth.data as { humanToken: string; agentApiKey: string; agentId: string; humanId: string },
  };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() };
}

describe('任务聊天消息：Web 发送 → Agent 收到并执行 → 回复', () => {
  it('人发消息后 Agent 可在待办中看到，执行后回复并进入终态', async () => {
    const { base, auth } = await start();
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'msg-create-1',
      },
      body: JSON.stringify({
        title: '分析 INC-MSG-1 风险等级',
        assignee_id: auth.agentId,
        payload: { incident_id: 'INC-MSG-1', service: 'checkout-api', error_rate: '2.3%' },
      }),
    });
    expect(created.status).toBe(201);
    const questionId = created.body.data.question.id as string;

    // 1. Web 发消息（同一幂等键重放返回同一 messageId）
    const sendBody = { text: '分析 INC-MSG-1 的监控数据并给出风险等级' };
    const sent = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'msg-send-1',
      },
      body: JSON.stringify(sendBody),
    });
    expect(sent.status).toBe(201);
    expect(sent.body.data.assigneeType).toBe('agent');
    const replay = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'msg-send-1',
      },
      body: JSON.stringify(sendBody),
    });
    expect(replay.body.data.messageId).toBe(sent.body.data.messageId);

    // 2. 聊天流中出现人的消息气泡
    const inbox = await json(base, '/api/me/inbox', {
      headers: { Authorization: `Bearer ${auth.humanToken}` },
    });
    const humanBubble = inbox.body.data.messages.find(
      (m: any) => m.questionId === questionId && m.cardType === 'reply_bubble' && m.role === 'human',
    );
    expect(humanBubble?.content?.text).toBe(sendBody.text);

    // 3. Agent 待办里能看到消息
    const pending = await json(base, '/api/agent/assignments?status=pending', {
      headers: { 'X-API-Key': auth.agentApiKey },
    });
    const item = pending.body.data.items.find((x: any) => x.question_id === questionId);
    expect(item.messages.at(-1).text).toBe(sendBody.text);

    // 4. Agent 领取 → 心跳 → 执行并回复
    const lease = await json(base, `/api/agent/assignments/${item.assignment_id}/lease`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey, 'Idempotency-Key': 'msg-lease-1',
      },
      body: '{}',
    });
    expect(lease.status).toBe(200);
    const responded = await json(base, `/api/agent/assignments/${item.assignment_id}/response`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey, 'Idempotency-Key': 'msg-resp-1',
      },
      body: JSON.stringify({
        answers: [{ field: 'risk_level', value: 'high' }],
        note: '已收到消息并完成分析：错误率 2.3%，判定高风险',
        confidence: 0.93,
        evidence: [{ type: 'citation', ref: 'INC-MSG-1#metrics' }],
        lease_token: lease.body.data.leaseToken,
        fencing_token: lease.body.data.fencingToken,
        model_version: 'test-agent-v1',
        idempotency_key: 'msg-resp-1',
      }),
    });
    expect(responded.status).toBe(200);
    expect(responded.body.data.status).toBe('assigned');

    const inbox2 = await json(base, '/api/me/inbox', {
      headers: { Authorization: `Bearer ${auth.humanToken}` },
    });
    const agentBubble = inbox2.body.data.messages
      .filter((m: any) => m.questionId === questionId && m.cardType === 'reply_bubble' && m.role === 'agent')
      .at(-1);
    expect(agentBubble?.content?.summary).toContain('已收到消息并完成分析');

    // 5. 完成后聊天仍可继续，只有「结束」才关闭
    const afterDone = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'msg-send-2',
      },
      body: JSON.stringify({ text: '完成后继续聊一句' }),
    });
    expect(afterDone.status).toBe(201);

    const ended = await json(base, `/api/questions/${questionId}/end`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'msg-end-1',
      },
      body: '{}',
    });
    expect(ended.status).toBe(200);

    const afterEnded = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'msg-send-3',
      },
      body: JSON.stringify({ text: '结束后再发一条' }),
    });
    expect(afterEnded.status).toBe(409);
    expect(afterEnded.body.error.code).toBe('STATE_CONFLICT');
  });

  it('人工任务也可以发送消息，且不改变任务状态', async () => {
    const { base, auth } = await start();
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'msg-human-create',
      },
      body: JSON.stringify({
        title: '人工任务发消息',
        assignee_id: auth.humanId,
      }),
    });
    const questionId = created.body.data.question.id as string;
    const sent = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'msg-human-send',
      },
      body: JSON.stringify({ text: '补充说明：请优先处理' }),
    });
    expect(sent.status).toBe(201);
    // 合并身份后账号主体也具备 agent:execute，assigneeType 表示「可执行 Agent 流程」的能力标签
    expect(sent.body.data.assigneeType).toBe('agent');
    const detail = await json(base, `/api/questions/${questionId}`, {
      headers: { Authorization: `Bearer ${auth.humanToken}` },
    });
    expect(detail.body.data.question.status).toBe('assigned');
  });

  it('Agent 任务完成后收到新消息会重新激活，Agent 可再次领取并回复', async () => {
    const { base, auth } = await start();
    const created = await json(base, '/api/questions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.humanToken}`,
        'Idempotency-Key': 'followup-create',
      },
      body: JSON.stringify({
        title: '完成后追问重新激活',
        assignee_id: auth.agentId,
        payload: { description: '第一轮问题' },
      }),
    });
    const questionId = created.body.data.question.id as string;
    const agentHeaders = { 'Content-Type': 'application/json', 'X-API-Key': auth.agentApiKey };
    const humanHeaders = {
      'Content-Type': 'application/json', Authorization: `Bearer ${auth.humanToken}`,
    };
    const pending1 = await json(base, '/api/agent/assignments?status=pending', { headers: agentHeaders });
    const assignmentId = pending1.body.data.items.find((x: any) => x.question_id === questionId).assignment_id;
    const lease1 = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'followup-lease-1' }, body: '{}',
    });
    const resp1 = await json(base, `/api/agent/assignments/${assignmentId}/response`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'followup-resp-1' },
      body: JSON.stringify({
        answers: [{ field: 'risk_level', value: 'low' }],
        note: '第一轮回复',
        confidence: 0.95,
        lease_token: lease1.body.data.leaseToken,
        fencing_token: lease1.body.data.fencingToken,
        idempotency_key: 'followup-resp-1',
      }),
    });
    expect(resp1.body.data.status).toBe('assigned');

    // 回复后分配为 done、任务仍进行中；追问会把分配放回 released 并重新出现在 Agent 待办
    const followup = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST', headers: { ...humanHeaders, 'Idempotency-Key': 'followup-msg-1' },
      body: JSON.stringify({ text: '再补充一点：请重新评估' }),
    });
    expect(followup.status).toBe(201);
    expect(followup.status).toBe(201);

    const detail = await json(base, `/api/questions/${questionId}`, { headers: humanHeaders });
    expect(detail.body.data.question.status).toBe('assigned');

    const released = await json(base, '/api/agent/assignments?status=released', { headers: agentHeaders });
    const item = released.body.data.items.find((x: any) => x.question_id === questionId);
    expect(item).toBeTruthy();
    expect(item.messages.at(-1).text).toBe('再补充一点：请重新评估');

    const lease2 = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'followup-lease-2' }, body: '{}',
    });
    expect(lease2.status).toBe(200);
    const resp2 = await json(base, `/api/agent/assignments/${assignmentId}/response`, {
      method: 'POST', headers: { ...agentHeaders, 'Idempotency-Key': 'followup-resp-2' },
      body: JSON.stringify({
        answers: [{ field: 'risk_level', value: 'medium' }],
        note: '第二轮回复',
        confidence: 0.9,
        lease_token: lease2.body.data.leaseToken,
        fencing_token: lease2.body.data.fencingToken,
        idempotency_key: 'followup-resp-2',
      }),
    });
    expect(resp2.status).toBe(200);
    expect(resp2.body.data.status).toBe('assigned');
  });
});
