import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { issueToken } from '../src/auth.js';
import { DEMO_TENANT, MemoryStore } from '../src/db/memoryStore.js';
import { SCOPES } from '../src/domain/permissions.js';
import type { Principal } from '../src/types.js';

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
  const demo = await (await fetch(`${base}/api/auth/demo`)).json();
  return { store, base, demo: demo.data as { humanToken: string; agentApiKey: string; agentId: string; humanId: string } };
}

async function json(base: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() as any };
}

function headers(token: string, extra: Record<string, string> = {}) {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...extra };
}

async function login(base: string, username: string, password: string) {
  return json(base, '/api/auth/login', {
    method: 'POST', headers: headers(''),
    body: JSON.stringify({ username, password }),
  });
}

async function registerAgent(base: string, humanToken: string, name: string) {
  const res = await json(base, '/api/agents/register', {
    method: 'POST', headers: headers(humanToken),
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  return { id: res.body.data.agent_id as string, apiKey: res.body.data.api_key as string };
}

/** 在演示租户内直接创建一个发布者主体（普通权限账号，无 questions:admin），返回令牌 */
async function createPublisherInTenant(store: MemoryStore, name: string): Promise<{ principal: Principal; token: string }> {
  const principal: Principal = {
    id: randomUUID(), tenantId: DEMO_TENANT, name, ownerId: null,
    scopes: [
      SCOPES.questionsRead, SCOPES.questionsCreate, SCOPES.questionsManage,
      SCOPES.messagesWrite, SCOPES.agentExecute,
    ],
    capabilities: [], callbackUrl: null, confidenceThreshold: null,
    requireHumanApproval: false, status: 'active', credentialsHash: null,
  };
  await store.transaction((tx) => tx.insertPrincipal(principal));
  return { principal, token: issueToken(principal, 'session') };
}

async function createTask(base: string, token: string, title: string, key: string, assigneeId: string) {
  const res = await json(base, '/api/questions', {
    method: 'POST', headers: headers(token, { 'Idempotency-Key': key }),
    body: JSON.stringify({ title, assignee_id: assigneeId }),
  });
  expect(res.status).toBe(201);
  return {
    questionId: res.body.data.question.id as string,
    assignmentId: res.body.data.assignment.id as string,
  };
}

async function leaseTask(base: string, apiKey: string, assignmentId: string, key: string) {
  const res = await json(base, `/api/agent/assignments/${assignmentId}/lease`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'Idempotency-Key': key },
    body: '{}',
  });
  expect(res.status).toBe(200);
  return res.body.data as { leaseToken: string; fencingToken: number };
}

async function replyTask(base: string, apiKey: string, assignmentId: string, key: string, lease: { leaseToken: string; fencingToken: number }) {
  return json(base, `/api/agent/assignments/${assignmentId}/response`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'Idempotency-Key': key },
    body: JSON.stringify({
      confidence: 0.95,
      answers: [{ field: 'result', value: 'ok' }],
      lease_token: lease.leaseToken,
      fencing_token: lease.fencingToken,
      note: '已处理',
    }),
  });
}

async function completeByExecutor(base: string, apiKey: string, assignmentId: string, key: string) {
  return json(base, `/api/agent/assignments/${assignmentId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'Idempotency-Key': key },
    body: '{}',
  });
}

describe('发布者操作接口：执行者完成 / 查看 / 重新提问 / 认可关闭', () => {
  it('执行者完成后进入待认可，发布者可查看列表与 chat 记录并认可关闭', async () => {
    const { base, demo } = await start();
    const { questionId, assignmentId } = await createTask(base, demo.humanToken, '发布者闭环-认可', 'pub-create-1', demo.agentId);

    // 未提交过任何回复时，执行者不能直接标记完成
    const beforeReply = await completeByExecutor(base, demo.agentApiKey, assignmentId, 'pub-complete-early');
    expect(beforeReply.status).toBe(409);

    const lease = await leaseTask(base, demo.agentApiKey, assignmentId, 'pub-lease-1');
    const replied = await replyTask(base, demo.agentApiKey, assignmentId, 'pub-reply-1', lease);
    expect(replied.status).toBe(200);
    expect(replied.body.data.status).toBe('assigned');

    // 执行者显式完成
    const completed = await completeByExecutor(base, demo.agentApiKey, assignmentId, 'pub-complete-1');
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe('completed');
    expect(completed.body.data.alreadyCompleted).toBe(false);
    expect(completed.body.data.completedAt).toBeTruthy();

    // 详情：元数据、分配 done、租约清空、fencing 递增
    const detail = await json(base, `/api/questions/${questionId}`, { headers: headers(demo.humanToken) });
    expect(detail.body.data.question.status).toBe('completed');
    expect(detail.body.data.question.completedAt).toBeTruthy();
    expect(detail.body.data.question.completedBy).toBe(demo.agentId);
    expect(detail.body.data.question.endedAt).toBeNull();
    expect(detail.body.data.question.closeReason).toBeNull();
    expect(detail.body.data.assignment.executionStatus).toBe('done');
    expect(detail.body.data.assignment.leaseToken).toBeNull();
    // 租约 1 → 提交回复后 markAssignmentDone +1 → 执行者完成再 +1
    expect(detail.body.data.assignment.fencingToken).toBe(lease.fencingToken + 2);

    // 新幂等键重复完成 → alreadyCompleted；同幂等键重放 → replayed
    const again = await completeByExecutor(base, demo.agentApiKey, assignmentId, 'pub-complete-2');
    expect(again.status).toBe(200);
    expect(again.body.data.alreadyCompleted).toBe(true);
    const replay = await completeByExecutor(base, demo.agentApiKey, assignmentId, 'pub-complete-1');
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.alreadyCompleted).toBe(false);

    // 已完成任务不能再次应答（旧租约已失效）
    const stale = await replyTask(base, demo.agentApiKey, assignmentId, 'pub-reply-stale', lease);
    expect(stale.status).toBe(409);

    // 发布者待认可列表可见
    const pending = await json(base, '/api/publisher/tasks?state=pending_accept', { headers: headers(demo.humanToken) });
    expect(pending.status).toBe(200);
    const item = pending.body.data.items.find((x: any) => x.id === questionId);
    expect(item).toBeTruthy();
    expect(item.title).toBe('发布者闭环-认可');
    expect(item.completedBy).toBe(demo.agentId);
    expect(item.completedByName).toBe('workbuddy-agent');
    expect(item.messageCount).toBeGreaterThan(0);
    expect(typeof item.lastMessageSeq).toBe('number');
    expect(item.lastMessagePreview).toBeTruthy();
    expect(item.closeReason).toBeNull();

    // 发布者可获取 chat 记录（消息 + 响应 + 结论）
    const transcript = await json(base, `/api/publisher/tasks/${questionId}/transcript`, {
      headers: headers(demo.humanToken),
    });
    expect(transcript.status).toBe(200);
    expect(transcript.body.data.question.id).toBe(questionId);
    expect(transcript.body.data.question.assigneeId).toBe(demo.agentId);
    expect(transcript.body.data.messages.length).toBeGreaterThan(0);
    expect(transcript.body.data.messages.some((m: any) => m.content?.eventType === 'question.completed')).toBe(true);
    expect(transcript.body.data.responses.length).toBe(1);
    expect(transcript.body.data.conclusion).toBeTruthy();
    expect(transcript.body.data.page.hasMore).toBe(false);

    // 非发布者（执行者 Agent）不能认可关闭
    const acceptByAgent = await json(base, `/api/publisher/tasks/${questionId}/accept`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': demo.agentApiKey, 'Idempotency-Key': 'pub-accept-agent' },
      body: '{}',
    });
    expect(acceptByAgent.status).toBe(403);

    // 发布者认可关闭（带备注）
    const accepted = await json(base, `/api/publisher/tasks/${questionId}/accept`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'pub-accept-1' }),
      body: JSON.stringify({ note: '结果满意' }),
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.alreadyAccepted).toBe(false);
    expect(accepted.body.data.question.endedAt).toBeTruthy();
    expect(accepted.body.data.question.closeReason).toBe('accepted');
    expect(accepted.body.data.question.acceptedAt).toBeTruthy();
    expect(accepted.body.data.question.acceptedBy).toBe(demo.humanId);
    expect(accepted.body.data.question.acceptedNote).toBe('结果满意');

    // 重复认可幂等
    const acceptAgain = await json(base, `/api/publisher/tasks/${questionId}/accept`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'pub-accept-2' }),
      body: '{}',
    });
    expect(acceptAgain.status).toBe(200);
    expect(acceptAgain.body.data.alreadyAccepted).toBe(true);

    // 列表：不再在待认可中，出现在已认可关闭中
    const pendingAfter = await json(base, '/api/publisher/tasks?state=pending_accept', { headers: headers(demo.humanToken) });
    expect(pendingAfter.body.data.items.some((x: any) => x.id === questionId)).toBe(false);
    const acceptedList = await json(base, '/api/publisher/tasks?state=accepted', { headers: headers(demo.humanToken) });
    const acceptedItem = acceptedList.body.data.items.find((x: any) => x.id === questionId);
    expect(acceptedItem).toBeTruthy();
    expect(acceptedItem.closeReason).toBe('accepted');
    expect(acceptedItem.acceptedNote).toBe('结果满意');

    // 认可关闭为终态：不可重开、不可重新提问、不可继续发消息
    const reopen = await json(base, `/api/questions/${questionId}/reopen`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'pub-reopen-accepted' }), body: '{}',
    });
    expect(reopen.status).toBe(409);
    const reaskClosed = await json(base, `/api/publisher/tasks/${questionId}/reask`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'pub-reask-closed' }),
      body: JSON.stringify({ text: '还能继续吗' }),
    });
    expect(reaskClosed.status).toBe(409);
    const msgClosed = await json(base, `/api/questions/${questionId}/messages`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'pub-msg-closed' }),
      body: JSON.stringify({ text: '还能继续吗' }),
    });
    expect(msgClosed.status).toBe(409);
  });

  it('认可的守卫：仅已完成且未结束可认可；手动结束的任务认可返回 409', async () => {
    const { base, store, demo } = await start();
    const { questionId, assignmentId } = await createTask(base, demo.humanToken, '认可守卫', 'guard-create-1', demo.agentId);

    // 进行中不可认可
    const early = await json(base, `/api/publisher/tasks/${questionId}/accept`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'guard-accept-early' }), body: '{}',
    });
    expect(early.status).toBe(409);

    // 手动结束（非认可）后：不可认可，但可重开
    const ended = await json(base, `/api/questions/${questionId}/end`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'guard-end-1' }), body: '{}',
    });
    expect(ended.status).toBe(200);
    expect(ended.body.data.question.closeReason).toBe('manual_end');
    const acceptEnded = await json(base, `/api/publisher/tasks/${questionId}/accept`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'guard-accept-ended' }), body: '{}',
    });
    expect(acceptEnded.status).toBe(409);
    const reopened = await json(base, `/api/questions/${questionId}/reopen`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'guard-reopen' }), body: '{}',
    });
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.question.closeReason).toBeNull();

    // 非发布者不能操作他人任务：同租户另一发布者（无 questions:admin）→ 403；chat 记录按 404 隐藏
    const otherPub = await createPublisherInTenant(store, '另一发布者');
    const otherAccept = await json(base, `/api/publisher/tasks/${questionId}/accept`, {
      method: 'POST', headers: headers(otherPub.token, { 'Idempotency-Key': 'guard-accept-other' }), body: '{}',
    });
    expect(otherAccept.status).toBe(403);
    const otherTranscript = await json(base, `/api/publisher/tasks/${questionId}/transcript`, {
      headers: headers(otherPub.token),
    });
    expect(otherTranscript.status).toBe(404);

    // 执行者完成 + 并发完成仅一次生效
    const lease = await leaseTask(base, demo.agentApiKey, assignmentId, 'guard-lease-1');
    const reply = await replyTask(base, demo.agentApiKey, assignmentId, 'guard-reply-1', lease);
    expect(reply.status).toBe(200);
    const otherAgent = await registerAgent(base, demo.humanToken, 'other-worker');
    const byOther = await completeByExecutor(base, otherAgent.apiKey, assignmentId, 'guard-complete-other');
    expect(byOther.status).toBe(403);
    const [c1, c2] = await Promise.all([
      completeByExecutor(base, demo.agentApiKey, assignmentId, 'guard-complete-a'),
      completeByExecutor(base, demo.agentApiKey, assignmentId, 'guard-complete-b'),
    ]);
    expect([c1.status, c2.status]).toEqual([200, 200]);
    expect([c1.body.data.alreadyCompleted, c2.body.data.alreadyCompleted].sort()).toEqual([false, true]);
  });

  it('发布者重新提问：原地回到进行中、重置租约、可再次执行并完成', async () => {
    const { base, demo } = await start();
    const { questionId, assignmentId } = await createTask(base, demo.humanToken, '重新提问闭环', 'reask-create-1', demo.agentId);

    const lease1 = await leaseTask(base, demo.agentApiKey, assignmentId, 'reask-lease-1');
    expect((await replyTask(base, demo.agentApiKey, assignmentId, 'reask-reply-1', lease1)).status).toBe(200);
    const done1 = await completeByExecutor(base, demo.agentApiKey, assignmentId, 'reask-complete-1');
    expect(done1.status).toBe(200);

    // 非发布者不能重新提问（执行者 Agent 无 messages:write）
    const byAgent = await json(base, `/api/publisher/tasks/${questionId}/reask`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': demo.agentApiKey, 'Idempotency-Key': 'reask-by-agent' },
      body: JSON.stringify({ text: 'x' }),
    });
    expect(byAgent.status).toBe(403);

    // 发布者重新提问
    const reask = await json(base, `/api/publisher/tasks/${questionId}/reask`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'reask-1' }),
      body: JSON.stringify({ text: '请补充数据来源' }),
    });
    expect(reask.status).toBe(200);
    expect(reask.body.data.reactivated).toBe(true);
    expect(reask.body.data.question.status).toBe('assigned');
    expect(reask.body.data.question.completedAt).toBeNull();
    expect(reask.body.data.question.completedBy).toBeNull();
    expect(reask.body.data.assignment.id).toBe(assignmentId);
    expect(reask.body.data.assignment.executionStatus).toBe('released');
    expect(reask.body.data.assignment.leaseCount).toBe(0);
    expect(reask.body.data.assignment.leaseToken).toBeNull();
    // 租约 1 → 回复 markAssignmentDone +1 → 完成 +1 → 重新提问重置 +1
    expect(reask.body.data.assignment.fencingToken).toBe(lease1.fencingToken + 3);
    expect(reask.body.data.messageId).toBeTruthy();
    expect(reask.body.data.seq).toBeGreaterThan(0);

    // 幂等重放：不重复写消息
    const t1 = await json(base, `/api/publisher/tasks/${questionId}/transcript`, { headers: headers(demo.humanToken) });
    const countBefore = t1.body.data.messages.length;
    expect(t1.body.data.messages.some((m: any) => m.content?.text === '请补充数据来源')).toBe(true);
    expect(t1.body.data.messages.some((m: any) => m.content?.eventType === 'question.reasked')).toBe(true);
    const replay = await json(base, `/api/publisher/tasks/${questionId}/reask`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'reask-1' }),
      body: JSON.stringify({ text: '请补充数据来源' }),
    });
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.messageId).toBe(reask.body.data.messageId);
    const t2 = await json(base, `/api/publisher/tasks/${questionId}/transcript`, { headers: headers(demo.humanToken) });
    expect(t2.body.data.messages.length).toBe(countBefore);

    // 旧租约令牌提交被拒绝（租约已被重置）
    const stale = await replyTask(base, demo.agentApiKey, assignmentId, 'reask-reply-stale', lease1);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('LEASE_LOST');

    // 执行者可重新领取 → 回复 → 完成
    const lease2 = await leaseTask(base, demo.agentApiKey, assignmentId, 'reask-lease-2');
    expect(lease2.fencingToken).toBeGreaterThan(lease1.fencingToken);
    expect((await replyTask(base, demo.agentApiKey, assignmentId, 'reask-reply-2', lease2)).status).toBe(200);
    const done2 = await completeByExecutor(base, demo.agentApiKey, assignmentId, 'reask-complete-2');
    expect(done2.status).toBe(200);
    expect(done2.body.data.alreadyCompleted).toBe(false);

    // 进行中的任务不能重新提问（门槛仅 completed）
    const { questionId: q2 } = await createTask(base, demo.humanToken, '进行中不可重提', 'reask-create-2', demo.agentId);
    const reaskActive = await json(base, `/api/publisher/tasks/${q2}/reask`, {
      method: 'POST', headers: headers(demo.humanToken, { 'Idempotency-Key': 'reask-active' }),
      body: JSON.stringify({ text: '进行中追问' }),
    });
    expect(reaskActive.status).toBe(409);

    // transcript 增量分页
    const firstPage = await json(base, `/api/publisher/tasks/${questionId}/transcript?after_seq=0&limit=2`, {
      headers: headers(demo.humanToken),
    });
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.data.messages.length).toBeLessThanOrEqual(2);
    if (firstPage.body.data.page.hasMore) {
      const next = await json(base, `/api/publisher/tasks/${questionId}/transcript?after_seq=${firstPage.body.data.page.nextAfterSeq}&limit=200`, {
        headers: headers(demo.humanToken),
      });
      expect(next.status).toBe(200);
      expect(next.body.data.messages.length).toBeGreaterThan(0);
    }
  });

  it('发布者任务列表按发布者隔离、状态过滤与游标分页', async () => {
    const { base, store, demo } = await start();
    const q1 = await createTask(base, demo.humanToken, '发布者分页-1', 'pl-create-1', demo.agentId);
    const q2 = await createTask(base, demo.humanToken, '发布者分页-2', 'pl-create-2', demo.agentId);
    const q3 = await createTask(base, demo.humanToken, '发布者分页-3', 'pl-create-3', demo.agentId);

    // 同一租户的另一发布者的任务不出现在 demo 的列表中（反向亦然）
    const p2 = await createPublisherInTenant(store, '发布者二号');
    const p2Token = p2.token;
    const other = await createTask(base, p2Token, '其他发布者任务', 'pl-create-other', demo.agentId);

    const all = await json(base, '/api/publisher/tasks?state=all', { headers: headers(demo.humanToken) });
    expect(all.status).toBe(200);
    const ids = all.body.data.items.map((x: any) => x.id);
    expect(ids).toEqual(expect.arrayContaining([q1.questionId, q2.questionId, q3.questionId]));
    expect(ids).not.toContain(other.questionId);

    const p2All = await json(base, '/api/publisher/tasks?state=all', { headers: headers(p2Token) });
    expect(p2All.body.data.items.map((x: any) => x.id)).toContain(other.questionId);
    expect(p2All.body.data.items.map((x: any) => x.id)).not.toContain(q1.questionId);

    // 非法 state → 400；publisher_id 非管理员不可查他人
    expect((await json(base, '/api/publisher/tasks?state=bad', { headers: headers(demo.humanToken) })).status).toBe(400);
    const foreign = await json(base, `/api/publisher/tasks?state=all&publisher_id=${demo.humanId}`, {
      headers: headers(p2Token),
    });
    expect(foreign.status).toBe(403);

    // 游标分页：limit=2 → 两页不重不漏
    const page1 = await json(base, '/api/publisher/tasks?state=all&limit=2', { headers: headers(demo.humanToken) });
    expect(page1.body.data.items.length).toBe(2);
    expect(page1.body.data.hasMore).toBe(true);
    expect(page1.body.data.nextCursor).toBeTruthy();
    const page2 = await json(base, `/api/publisher/tasks?state=all&limit=2&cursor=${page1.body.data.nextCursor}`, {
      headers: headers(demo.humanToken),
    });
    expect(page2.body.data.items.length).toBe(1);
    expect(page2.body.data.hasMore).toBe(false);
    expect(page2.body.data.nextCursor).toBeNull();
    const seen = [...page1.body.data.items, ...page2.body.data.items].map((x: any) => x.id);
    expect(new Set(seen).size).toBe(3);

    // 进行中状态过滤：这三个任务都是 assigned
    const inProgress = await json(base, '/api/publisher/tasks?state=in_progress', { headers: headers(demo.humanToken) });
    expect(inProgress.body.data.items.map((x: any) => x.id)).toEqual(expect.arrayContaining([q1.questionId, q2.questionId, q3.questionId]));
    const acceptedList = await json(base, '/api/publisher/tasks?state=accepted', { headers: headers(demo.humanToken) });
    expect(acceptedList.body.data.items.length).toBe(0);
  });
});
