#!/usr/bin/env node
/**
 * 轻量压测脚本：模拟 20 人 + 20 Agent 同时使用（见 docs/性能优化计划.md P1 第 10 项）。
 *
 * 用法：
 *   node scripts/loadtest.mjs --base=http://127.0.0.1:3100 --username=demo --password=demo1234
 *   或传现成令牌：--token=<jwt>[,<jwt2>...]
 *   可选：--duration=30 --sse=20 --agents=10 --users=20 --messages=10 --create=30 --read=3
 *
 * 行为：
 *  - 打开 N 条 SSE 长连接（持续读取、统计收到的事件块数量）；
 *  - M 个 Agent 轮询者每 1.5s 拉取 /api/agent/assignments?include_messages=0；
 *  - U 个用户每隔 --read 秒读一次列表，每隔 --messages 秒发一条消息，每隔 --create 秒新建一个任务；
 *  - 输出请求数、错误率、p50/p95/p99 延迟；若令牌有 admin 权限，额外打印压测前后的 /api/admin/metrics 摘要。
 *
 * 注意：会在目标环境产生测试任务与消息，请只在测试/预发环境运行。
 */
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)=?(.*)$/.exec(a);
    return m ? [m[1], m[2] === '' ? '1' : m[2]] : [a, '1'];
  }),
);

const BASE = (args.base || 'http://127.0.0.1:3100').replace(/\/$/, '');
const DURATION_SEC = Number(args.duration || 30);
const SSE_COUNT = Number(args.sse ?? 20);
const AGENT_COUNT = Number(args.agents ?? 10);
const USER_COUNT = Number(args.users ?? 20);
const AGENT_INTERVAL_MS = Number(args['agent-interval'] || 1500);
const MESSAGE_INTERVAL_SEC = Number(args.messages ?? 10);
const CREATE_INTERVAL_SEC = Number(args.create ?? 30);
const READ_INTERVAL_SEC = Number(args.read ?? 3);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => Math.floor(Math.random() * ms);

const stats = { latencies: [], requests: 0, errors: 0, networkErrors: 0 };
function recordLatency(ms, isError) {
  stats.latencies.push(ms);
  stats.requests++;
  if (isError) stats.errors++;
}
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

let tokens = [];
async function login() {
  if (args.token) {
    tokens = String(args.token).split(',').map((s) => s.trim()).filter(Boolean);
    return;
  }
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: args.username || 'demo', password: args.password || 'demo1234' }),
  });
  const body = await res.json();
  if (!res.ok || !body?.data?.token) {
    throw new Error(`登录失败：${res.status} ${JSON.stringify(body?.error ?? body)}`);
  }
  tokens = [body.data.token];
}

/** 普通 JSON 请求（计入延迟统计） */
async function request(path, { method = 'GET', token, body, idem } = {}) {
  const t0 = performance.now();
  try {
    const headers = { Authorization: `Bearer ${token ?? tokens[0]}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idem) headers['Idempotency-Key'] = idem;
    const res = await fetch(BASE + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }
    recordLatency(performance.now() - t0, res.status >= 400);
    return { status: res.status, body: parsed };
  } catch (e) {
    recordLatency(performance.now() - t0, true);
    stats.networkErrors++;
    return { status: 0, body: null, error: e };
  }
}

/** 打开一条 SSE 长连接并持续读取（断线后指数退避重连） */
async function openSse(token, state) {
  let closed = false;
  let current = null;
  const loop = (async () => {
    let delay = 1000;
    while (!closed) {
      const ctl = new AbortController();
      current = ctl;
      try {
        const res = await fetch(`${BASE}/api/stream?lastEventId=0`, {
          signal: ctl.signal,
          headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        state.connects++;
        delay = 1000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let carry = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          carry += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = carry.indexOf('\n\n')) >= 0) {
            const block = carry.slice(0, idx);
            carry = carry.slice(idx + 2);
            if (block.startsWith(':')) continue;
            if (block.includes('event: replaced')) state.replaced++;
            else state.events++;
            state.chunks++;
          }
        }
      } catch {
        if (closed) break;
        state.disconnects++;
      }
      if (closed) break;
      await sleep(delay + jitter(250));
      delay = Math.min(30000, delay * 2);
    }
  })();
  return {
    close() { closed = true; current?.abort(); return loop.catch(() => {}); },
    state,
  };
}

async function fetchMetrics() {
  const res = await request('/api/admin/metrics', { token: tokens[0] });
  if (res.status !== 200) return null;
  const d = res.body?.data;
  return {
    rss_mb: d.process ? Number((d.process.rss_bytes / 1024 / 1024).toFixed(1)) : null,
    heap_used_mb: d.process ? Number((d.process.heap_used_bytes / 1024 / 1024).toFixed(1)) : null,
    sse_active: d.sse?.active ?? null,
    store: d.store ?? null,
    requests: d.requests ?? null,
    workers: d.workers ?? null,
  };
}

async function main() {
  await login();
  console.log(`[loadtest] base=${BASE} duration=${DURATION_SEC}s sse=${SSE_COUNT} agents=${AGENT_COUNT} users=${USER_COUNT} tokens=${tokens.length}`);
  const before = await fetchMetrics();
  if (before) console.log('[loadtest] before:', JSON.stringify(before));

  const deadline = Date.now() + DURATION_SEC * 1000;
  const sseStates = [];
  const sseConns = [];
  for (let i = 0; i < SSE_COUNT; i++) {
    const state = { connects: 0, disconnects: 0, replaced: 0, events: 0, chunks: 0 };
    sseStates.push(state);
    sseConns.push(await openSse(tokens[i % tokens.length], state));
  }

  const agentLatencies = [];
  const agentLoops = Array.from({ length: AGENT_COUNT }, async (_, i) => {
    while (Date.now() < deadline) {
      await sleep(AGENT_INTERVAL_MS / 2 + jitter(AGENT_INTERVAL_MS) + i * 7);
      if (Date.now() >= deadline) break;
      const t0 = performance.now();
      const res = await request('/api/agent/assignments?status=pending&include_messages=0&include_owned=1&limit=5', {
        token: tokens[i % tokens.length],
      });
      agentLatencies.push(performance.now() - t0);
      if (res.status >= 400) await sleep(1000);
    }
  });

  // 找一个可用于发消息的已有任务；没有就新建（不分配）
  let questionId = null;
  {
    const res = await request('/api/me/tasks?limit=1&filter=all', { token: tokens[0] });
    const items = res.body?.data?.items ?? [];
    if (items.length) questionId = items[0].id;
  }
  let msgCounter = 0;
  let taskCounter = 0;

  const userLoops = Array.from({ length: USER_COUNT }, async (_, i) => {
    const token = tokens[i % tokens.length];
    let nextRead = Date.now() + jitter(READ_INTERVAL_SEC * 1000);
    let nextMsg = Date.now() + MESSAGE_INTERVAL_SEC * 1000 + jitter(MESSAGE_INTERVAL_SEC * 1000);
    let nextCreate = Date.now() + CREATE_INTERVAL_SEC * 1000 + jitter(CREATE_INTERVAL_SEC * 1000);
    while (Date.now() < deadline) {
      const now = Date.now();
      await sleep(200 + jitter(400));
      if (Date.now() >= deadline) break;
      if (now >= nextRead) {
        nextRead = Date.now() + READ_INTERVAL_SEC * 1000 + jitter(500);
        await request('/api/me/tasks?limit=20&filter=all&sort=updated', { token });
      }
      if (now >= nextMsg) {
        nextMsg = Date.now() + MESSAGE_INTERVAL_SEC * 1000 + jitter(2000);
        if (!questionId) {
          const created = await request('/api/questions', {
            method: 'POST', token,
            idem: `loadtest-task-${Date.now()}-${i}-${taskCounter++}`,
            body: { title: `压测任务 ${new Date().toISOString()}`, assignee_id: null },
          });
          if (created.status === 201) questionId = created.body?.data?.question?.id ?? null;
        }
        if (questionId) {
          await request(`/api/questions/${questionId}/messages`, {
            method: 'POST', token,
            idem: `loadtest-msg-${Date.now()}-${i}-${msgCounter++}`,
            body: { text: `压测消息 ${msgCounter} from user#${i}` },
          });
        }
      }
      if (now >= nextCreate) {
        nextCreate = Date.now() + CREATE_INTERVAL_SEC * 1000 + jitter(3000);
        await request('/api/questions', {
          method: 'POST', token,
          idem: `loadtest-create-${Date.now()}-${i}-${taskCounter++}`,
          body: { title: `压测任务 ${new Date().toISOString()}`, assignee_id: null },
        });
      }
    }
  });

  await sleep(Math.max(0, deadline - Date.now()));
  await Promise.all(userLoops);
  await Promise.all(agentLoops);
  await Promise.all(sseConns.map((c) => c.close()));

  const latencies = [...stats.latencies].sort((a, b) => a - b);
  const sseTotal = sseStates.reduce((acc, s) => ({
    connects: acc.connects + s.connects,
    disconnects: acc.disconnects + s.disconnects,
    replaced: acc.replaced + s.replaced,
    events: acc.events + s.events,
    chunks: acc.chunks + s.chunks,
  }), { connects: 0, disconnects: 0, replaced: 0, events: 0, chunks: 0 });

  console.log('\n[loadtest] summary');
  console.log(JSON.stringify({
    duration_sec: DURATION_SEC,
    http_requests: stats.requests,
    errors: stats.errors,
    error_rate: stats.requests ? Number((stats.errors / stats.requests).toFixed(4)) : 0,
    network_errors: stats.networkErrors,
    latency_ms: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: latencies.length ? Number(latencies.at(-1).toFixed(1)) : 0,
    },
    agent_polls: agentLatencies.length,
    agent_poll_p95_ms: percentile(agentLatencies.sort((a, b) => a - b), 95),
    sse: sseTotal,
  }, null, 2));

  const after = await fetchMetrics();
  if (after) console.log('[loadtest] after:', JSON.stringify(after));

  const failed = stats.errors > 0 && stats.errors / stats.requests > 0.005;
  if (failed) {
    console.error('[loadtest] 错误率超过 0.5%，未达 SLO');
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[loadtest] fatal', err);
  process.exit(1);
});
