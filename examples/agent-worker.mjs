/**
 * 问题中心 Agent 接入示例（Node 18+，零依赖）
 *
 * 拉取模式：
 *   QC_BOOTSTRAP_TOKEN=<humanToken> node examples/agent-worker.mjs --mode=poll
 * 推送模式（注册 callback_url 并本地起 HTTP 接收服务）：
 *   QC_BOOTSTRAP_TOKEN=<humanToken> node examples/agent-worker.mjs --mode=webhook --port=3200
 *
 * humanToken 可在 memory 演示模式从 GET /api/auth/demo 获取；生产环境替换为管理端签发的 token。
 * 已注册过的 Agent 可用 QC_API_KEY=<api_key> 跳过注册。
 */
import http from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const BASE = process.env.QC_BASE || 'http://127.0.0.1:3100';
const MODE = process.argv.includes('--webhook') || process.argv.includes('--mode=webhook') ? 'webhook' : 'poll';
// assignment：有新分配即处理；message：等待人在 Web 发消息后再执行并回复
const TRIGGER = process.env.QC_TRIGGER || 'assignment';
const PORT = Number(process.env.QC_WEBHOOK_PORT || 3200);
const POLL_MS = Number(process.env.QC_POLL_MS || 1500);
const MAX_LOOPS = Number(process.env.QC_MAX_LOOPS || 0); // 0 = 持续运行
const AGENT_NAME = process.env.QC_AGENT_NAME || 'example-worker-01';
const JWT_SECRET = process.env.QC_JWT_SECRET || 'change-me-in-production';

let apiKey = process.env.QC_API_KEY || '';

async function call(path, { method = 'GET', body, key, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { 'X-API-Key': apiKey } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = text; }
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> ${res.status} ${payload?.error?.code || ''} ${payload?.error?.message || text}`);
    err.status = res.status;
    err.code = payload?.error?.code;
    throw err;
  }
  return payload?.data ?? payload;
}

async function bootstrapToken() {
  if (process.env.QC_BOOTSTRAP_TOKEN) return process.env.QC_BOOTSTRAP_TOKEN;
  const data = await call('/api/auth/demo');
  return data.humanToken;
}

async function register() {
  if (apiKey) {
    console.log('[agent] 复用已有 API Key');
    return;
  }
  const token = await bootstrapToken();
  const callback = MODE === 'webhook' ? `http://127.0.0.1:${PORT}/hook` : undefined;
  const data = await call('/api/agents/register', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: {
      name: AGENT_NAME,
      callback_url: callback,
      confidence_threshold: 0.85,
      require_human_approval: false,
    },
  });
  apiKey = data.api_key;
  console.log(`[agent] 注册成功 agent_id=${data.agent_id} api_key=${apiKey.slice(0, 12)}… mode=${MODE}`);
}

/** 示例「模型」：用规则从 payload 推导结论，真实场景替换为 LLM 调用 */
function analyze(item, messageText) {
  const p = item.payload || {};
  const rate = parseFloat(String(p.error_rate || '0').replace('%', '')) || 0;
  const risk = rate >= 1 ? 'high' : rate >= 0.3 ? 'medium' : 'low';
  const confident = Boolean(p.deploy_id || p.window);
  const base = `错误率 ${rate}% -> 风险 ${risk}${confident ? '，上下文完整' : '，上下文不足需复核'}`;
  const note = messageText
    ? `已收到消息「${String(messageText).slice(0, 80)}」；执行结果：${base}`
    : base;
  return {
    note,
    confidence: confident ? 0.93 : 0.78,
    evidence: [{ type: 'citation', ref: `${p.incident_id || 'incident'}#metrics` }],
    model_version: 'example-agent-rules-v1',
    reasoning_summary: note,
  };
}

const seenMessages = new Set();

async function pendingAssignments() {
  const statuses = TRIGGER === 'message' ? ['pending', 'released'] : ['pending'];
  const lists = await Promise.all(
    statuses.map((s) => call(`/api/agent/assignments?status=${s}&include_messages=0`)),
  );
  return lists.flatMap((d) => d.items || []);
}

/** 多步获取人工消息：按 after_seq + limit 分页，循环用 next_after_seq 直到 has_more=false */
async function fetchAllHumanMessages(assignmentId, { afterSeq = 0, limit = 50 } = {}) {
  const out = [];
  let cursor = afterSeq;
  for (;;) {
    const page = await call(
      `/api/agent/assignments/${assignmentId}/messages?after_seq=${cursor}&limit=${limit}&role=human`,
    );
    out.push(...(page.items || []));
    if (!page.has_more) break;
    const next = page.next_after_seq;
    if (next === null || next === undefined || next === cursor) break;
    cursor = next;
  }
  return out;
}

async function handleAssignment(assignmentId, item, messageText) {
  const lease = await call(`/api/agent/assignments/${assignmentId}/lease`, {
    method: 'POST', key: randomUUID(), body: {},
  });
  await call(`/api/agent/assignments/${assignmentId}/heartbeat`, {
    method: 'POST', key: randomUUID(),
    body: { lease_token: lease.leaseToken, fencing_token: lease.fencingToken },
  });
  const verdict = analyze(item || {}, messageText);
  const responseKey = randomUUID();
  try {
    const outcome = await call(`/api/agent/assignments/${assignmentId}/response`, {
      method: 'POST', key: responseKey,
      body: {
        ...verdict,
        lease_token: lease.leaseToken,
        fencing_token: lease.fencingToken,
        idempotency_key: responseKey, // 头与体必须使用同一个键
      },
    });
    console.log(`[agent] ${assignmentId.slice(0, 8)} ${item?.title || ''} -> ${outcome.status} (v${outcome.version}) ${outcome.errors?.join('; ') || ''}`);
    return outcome;
  } catch (e) {
    // 提交失败立即释放租约，避免分配卡在 leased 状态等待超时回收
    try {
      await call(`/api/agent/assignments/${assignmentId}/release`, {
        method: 'POST', key: randomUUID(),
        body: { lease_token: lease.leaseToken, fencing_token: lease.fencingToken },
      });
    } catch { /* 租约可能已被回收 */ }
    throw e;
  }
}

async function pollOnce() {
  const items = await pendingAssignments();
  if (TRIGGER === 'message') {
    let handled = 0;
    for (const item of items) {
      const messages = await fetchAllHumanMessages(item.assignment_id);
      for (const m of messages) {
        if (seenMessages.has(m.seq)) continue;
        seenMessages.add(m.seq);
        const text = m.content?.text ?? '';
        console.log(`[agent] 收到消息 seq=${m.seq} 「${String(text).slice(0, 60)}」`);
        try {
          const outcome = await handleAssignment(item.assignment_id, item, text);
          console.log(`[agent] 已回复 ${item.question_id.slice(0, 8)} -> ${outcome.status}`);
          handled++;
        } catch (e) {
          if (!['LEASE_LOST', 'STATE_CONFLICT', 'IDEMPOTENCY_CONFLICT'].includes(e.code)) {
            console.warn('[agent] 处理消息失败', e.message);
          }
        }
      }
    }
    return handled;
  }
  for (const item of items) {
    try { await handleAssignment(item.assignment_id, item); }
    catch (e) { if (!['LEASE_LOST', 'STATE_CONFLICT', 'IDEMPOTENCY_CONFLICT'].includes(e.code)) console.warn('[agent] 处理失败', e.message); }
  }
  return items.length;
}

function verifySignature(timestamp, body, signature) {
  const expected = createHmac('sha256', JWT_SECRET).update(timestamp + body).digest('hex');
  const got = String(signature || '').replace(/^sha256=/, '');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(got, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function startWebhookServer() {
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/hook' || req.method !== 'POST') { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const ts = req.headers['x-qc-timestamp'];
    const sig = req.headers['x-qc-signature'];
    if (!verifySignature(ts, body, sig)) {
      console.warn('[agent] webhook 签名校验失败');
      res.writeHead(401).end('bad signature');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    let event;
    try { event = JSON.parse(body); } catch { return; }
    const type = event.eventType || event.event_type;
    if (!['question.assigned', 'question.message'].includes(type)) return;
    const qid = event.aggregateId || event.payload?.questionId;
    console.log(`[agent] webhook 收到 ${type} ${String(qid).slice(0, 8)}`);
    try {
      const item = (await pendingAssignments()).find((x) => x.question_id === qid);
      if (!item) { console.warn('[agent] 未找到对应待处理分配'); return; }
      if (type === 'question.message') {
        const seq = event.seq ?? event.payload?.seq ?? null;
        if (seq !== null && seenMessages.has(seq)) return;
        if (seq !== null) seenMessages.add(seq);
        console.log(`[agent] 收到消息 「${String(event.payload?.text || '').slice(0, 60)}」`);
        await handleAssignment(item.assignment_id, item, event.payload?.text || '');
      } else if (TRIGGER !== 'message') {
        await handleAssignment(item.assignment_id, item);
      }
    } catch (e) { console.warn('[agent] webhook 处理失败', e.message); }
  });
  server.listen(PORT, '127.0.0.1', () => console.log(`[agent] webhook 监听 http://127.0.0.1:${PORT}/hook`));
  return server;
}

async function main() {
  await register();
  if (MODE === 'webhook') {
    startWebhookServer();
    // 兜底轮询：Webhook 丢失或 Agent 重启时仍可补处理
    setInterval(() => pollOnce().catch((e) => console.warn('[agent] 兜底轮询失败', e.message)), 5000);
    return;
  }
  let loops = 0;
  do {
    await pollOnce().catch((e) => console.warn('[agent] 轮询失败', e.message));
    loops++;
    if (MAX_LOOPS && loops >= MAX_LOOPS) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  } while (true);
  console.log('[agent] 拉取模式结束');
}

main().catch((e) => { console.error('[agent] 启动失败', e); process.exitCode = 1; });
