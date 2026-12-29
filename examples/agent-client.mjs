/**
 * 问题中心 Agent 客户端（Node 18+，零依赖）
 *
 * 封装执行端最容易踩坑的三件事：
 *  1. 限流：遇到 429 按 Retry-After 自动退避重试；
 *  2. 长任务续约：heartbeat() 续租，配合 examples/lease-keeper.mjs 可在后台自动续约；
 *  3. 提交容错：submitResponse() 遇到 409 LEASE_LOST（租约超时被回收/被重新分配）时，
 *     自动重新领取租约（拿到新的 lease_token / fencing_token），并**沿用同一个 Idempotency-Key** 重新提交，
 *     避免「跑完了却白干」；同一幂等键重试不会产生重复回复。
 *
 * 用法：
 *   import { createAgentClient } from './agent-client.mjs';
 *   const client = createAgentClient({ token: process.env.QC_AGENT_TOKEN });
 *   const lease = await client.leaseAssignment(assignmentId);
 *   await client.submitResponse(assignmentId, {
 *     lease,
 *     body: { note: '结论', confidence: 0.9, answers: [] },
 *   });
 */
import { randomUUID } from 'node:crypto';

const DEFAULT_BASE = process.env.QC_BASE || 'http://127.0.0.1:3100';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createAgentClient({
  base = DEFAULT_BASE,
  token,
  fetchImpl = fetch,
  maxRateLimitRetries = 6,
  log = () => {},
} = {}) {
  if (!token) throw new Error('createAgentClient 需要 token（agent token 或 API Key）');

  /** 发请求：429 自动重试；非 2xx 抛带 status/code 的错误 */
  async function raw(path, { method = 'GET', body, idempotencyKey, retryOn429 = true } = {}) {
    for (let attempt = 0; ; attempt++) {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
      const res = await fetchImpl(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let payload;
      try { payload = JSON.parse(text); } catch { payload = text; }
      if (res.status === 429 && retryOn429 && attempt < maxRateLimitRetries) {
        const retryAfter = Number(res.headers.get('retry-after')) || Math.min(2 ** attempt, 10);
        log(`[client] 429 限流，${retryAfter}s 后重试 ${method} ${path}`);
        await sleep(Math.max(0.2, retryAfter + 0.1) * 1000);
        continue;
      }
      if (!res.ok) {
        const err = new Error(
          `${method} ${path} -> ${res.status} ${payload?.error?.code || ''} ${payload?.error?.message || text}`.trim(),
        );
        err.status = res.status;
        err.code = payload?.error?.code;
        err.details = payload?.error?.details;
        throw err;
      }
      return payload?.data ?? payload;
    }
  }

  /** 领取租约：返回 { leaseToken, fencingToken, leaseUntil } */
  function leaseAssignment(assignmentId) {
    return raw(`/api/agent/assignments/${assignmentId}/lease`, {
      method: 'POST',
      body: {},
      idempotencyKey: randomUUID(),
    });
  }

  /** 续约（每次续 LEASE_TTL_SEC 秒，受 LEASE_MAX_RENEWALS 上限约束） */
  function heartbeat(assignmentId, lease) {
    return raw(`/api/agent/assignments/${assignmentId}/heartbeat`, {
      method: 'POST',
      body: { lease_token: lease.leaseToken, fencing_token: lease.fencingToken },
      idempotencyKey: randomUUID(),
    });
  }

  /** 主动释放租约，任务立即回到待领取队列 */
  function releaseAssignment(assignmentId, lease) {
    return raw(`/api/agent/assignments/${assignmentId}/release`, {
      method: 'POST',
      body: { lease_token: lease.leaseToken, fencing_token: lease.fencingToken },
      idempotencyKey: randomUUID(),
    });
  }

  /**
   * 重新领取租约（租约失效后调用）。
   * 若分配刚被回收、回收器尚未巡查到，会短暂等待重试（最长 waitMs）。
   */
  async function reacquireLease(assignmentId, { waitMs = 15000, intervalMs = 1000 } = {}) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        return await leaseAssignment(assignmentId);
      } catch (e) {
        const retryable = e.code === 'STATE_CONFLICT' || e.code === 'LEASE_LOST' || e.status === 429 || e.status >= 500;
        if (!retryable || Date.now() >= deadline) throw e;
        log(`[client] 重新领取租约暂不可用（${e.code || e.status}），${intervalMs}ms 后重试`);
        await sleep(intervalMs);
      }
    }
  }

  /**
   * 提交回复。遇到 LEASE_LOST 自动重新领取租约并沿用同一幂等键重提。
   * @param {string} assignmentId
   * @param {object} opts
   * @param {object} opts.body 除 lease_token/fencing_token 外的提交字段（note/confidence/answers/...）
   * @param {object} [opts.lease] 当前租约；不传则先领取
   * @param {string} [opts.idempotencyKey] 幂等键；不传则生成一个并在重试间复用
   * @param {number} [opts.maxReacquire=3] 最多重新领租约次数
   */
  async function submitResponse(assignmentId, {
    body = {},
    lease = null,
    idempotencyKey = randomUUID(),
    maxReacquire = 3,
  } = {}) {
    let current = lease;
    if (!current) {
      log(`[client] 未提供租约，先领取 ${assignmentId}`);
      current = await leaseAssignment(assignmentId);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await raw(`/api/agent/assignments/${assignmentId}/response`, {
          method: 'POST',
          idempotencyKey,
          body: {
            ...body,
            lease_token: current.leaseToken,
            fencing_token: current.fencingToken,
            idempotency_key: idempotencyKey,
          },
        });
      } catch (e) {
        const lost = e.status === 409 && e.code === 'LEASE_LOST';
        if (lost && attempt < maxReacquire) {
          log(`[client] 提交遇到 LEASE_LOST（${e.message}），重新领取租约后用同一幂等键重提（第 ${attempt + 1} 次）`);
          current = await reacquireLease(assignmentId);
          continue;
        }
        throw e;
      }
    }
  }

  /** 以当前主体发一条任务消息（长回答走消息，结论走 submitResponse 的 note） */
  function postMessage(questionId, text, idempotencyKey = randomUUID()) {
    return raw(`/api/questions/${questionId}/messages`, {
      method: 'POST',
      idempotencyKey,
      body: { text },
    });
  }

  /** 查询分配列表 */
  function listAssignments({ status = 'leased', includeMessages = false, includeOwned = true } = {}) {
    return raw(
      `/api/agent/assignments?status=${status}&include_messages=${includeMessages ? 1 : 0}${includeOwned ? '&include_owned=1' : ''}`,
    );
  }

  return {
    raw,
    leaseAssignment,
    heartbeat,
    releaseAssignment,
    reacquireLease,
    submitResponse,
    postMessage,
    listAssignments,
  };
}

export { sleep as sleepMs };
