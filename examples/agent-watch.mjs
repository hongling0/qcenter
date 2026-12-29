/**
 * 值守脚本：以已注册 Agent 或账号自身 API Key 轮询待处理分配。
 * 默认同时监听「自己」与「账号名下 Agent」的分配（include_owned=1），
 * 发现新任务时自动领取租约（auto-lease），使创建任务后无需先发消息即可启动；
 * 打印摘要并退出，由上层（AI/人）接管处理；处理后重新启动即可继续值守。零依赖，Node 18+。
 *
 * 自动领取租约后会拉起后台保活进程（examples/lease-keeper.mjs），
 * 每 40 秒自动 /heartbeat 续约，上层（模型思考/写长回答）超时也不会丢租约（--no-keepalive 可关闭）。
 *
 * 用法：
 *   node examples/agent-watch.mjs [--interval=1500] [--baseline] [--no-auto-lease] [--own-only] [--no-keepalive]
 * 环境变量：
 *   QC_BASE=http://127.0.0.1:3100
 *   QC_AGENT_TOKEN=<tokenOrApiKey>   不传则从 /api/auth/demo 取；可填账号自身 API Key
 *   QC_HEARTBEAT_MS=40000           保活进程续约间隔
 *   QC_KEEPALIVE_MAX_MINUTES=15     保活进程最长运行时长
 * --baseline：以当前状态为基线，只播报之后的新消息（适合重启值守时避免重复处理存量消息）
 * --no-auto-lease：只播报不自动领取租约
 * --own-only：只看当前凭证主体的分配，不代理名下 Agent
 * --no-keepalive：领取租约后不拉起后台续约进程
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const BASE = process.env.QC_BASE || 'http://127.0.0.1:3100';
const INTERVAL = Number((process.argv.find((a) => a.startsWith('--interval=')) || '').split('=')[1] || 1500);
const USE_BASELINE = process.argv.includes('--baseline');
const AUTO_LEASE = !process.argv.includes('--no-auto-lease');
const INCLUDE_OWNED = !process.argv.includes('--own-only');
const KEEPALIVE = !process.argv.includes('--no-keepalive');

/** 领取租约后拉起分离的后台保活进程（父进程退出后仍持续心跳，提交/失效后自行退出） */
function spawnLeaseKeeper(token, assignmentId, lease) {
  if (!KEEPALIVE) return null;
  try {
    const keeper = fileURLToPath(new URL('./lease-keeper.mjs', import.meta.url));
    const child = spawn(
      process.execPath,
      [keeper, `--assignment=${assignmentId}`, `--lease-token=${lease.leaseToken}`, `--fencing-token=${lease.fencingToken}`],
      {
        env: { ...process.env, QC_BASE: BASE, QC_AGENT_TOKEN: token, QC_KEEPALIVE_MAX_MINUTES: process.env.QC_KEEPALIVE_MAX_MINUTES || '15' },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();
    return child.pid ?? null;
  } catch (e) {
    console.warn('[watch] 拉起租约保活进程失败（不影响本次处理）:', e.message);
    return null;
  }
}

async function getToken() {
  if (process.env.QC_AGENT_TOKEN) return process.env.QC_AGENT_TOKEN;
  const res = await fetch(`${BASE}/api/auth/demo`);
  const body = await res.json();
  // 演示环境任务通常直接分配给 demo-user 本人（而非其名下 Agent）：
  // humanToken 在有 agents:manage 权限时可经 include_owned=1 同时轮询「本人 + 名下 Agent」的分配，
  // agentToken 只能看到分配给 Agent 自身的任务，会漏掉分配给本人的任务。
  return body?.data?.humanToken || body?.data?.agentToken;
}

async function api(token, path, { method = 'GET', body, idempotencyKey } = {}) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${path} -> ${res.status} ${text}`);
  }
  const payload = await res.json();
  return payload?.data;
}

async function fetchItems(token) {
  const owned = INCLUDE_OWNED ? '&include_owned=1' : '';
  const statuses = ['pending', 'released', 'leased'];
  const lists = await Promise.all(
    statuses.map((s) => api(token, `/api/agent/assignments?status=${s}&include_messages=0${owned}`)),
  );
  const all = lists.flatMap((d) => d.items || []);
  // 同一问题只保留一条（released 用于澄清/驳回后重新领取）
  const map = new Map();
  for (const it of all) if (!map.has(it.question_id)) map.set(it.question_id, it);
  return [...map.values()];
}

/** 多步获取消息：按 after_seq + limit 分页，循环用 next_after_seq 直到 has_more=false */
async function fetchAllMessages(token, assignmentId, afterSeq = 0, { role = 'human', limit = 50 } = {}) {
  const out = [];
  let cursor = afterSeq;
  for (;;) {
    const page = await api(
      token,
      `/api/agent/assignments/${assignmentId}/messages?after_seq=${cursor}&limit=${limit}&role=${encodeURIComponent(role)}`,
    );
    out.push(...(page.items || []));
    if (!page.has_more) break;
    const next = page.next_after_seq;
    if (next === null || next === undefined || next === cursor) break;
    cursor = next;
  }
  return out;
}

function toMessageView(m) {
  return {
    seq: m.seq,
    text: m.content?.text ?? m.content?.summary ?? '',
    author: m.content?.authorName ?? m.role,
    at: m.createdAt,
  };
}

function summarize(item, messages, lease, keeperPid = null) {
  const last = messages.length ? messages[messages.length - 1] : null;
  return {
    assignment_id: item.assignment_id,
    question_id: item.question_id,
    principal_id: item.principal_id,
    principal_name: item.principal_name,
    title: item.title,
    status: item.status,
    execution_status: lease ? 'leased' : item.execution_status,
    version: item.version,
    payload: item.payload ?? {},
    lease: lease ?? null,
    keeper_pid: keeperPid,
    messages,
    last_message: last ?? null,
  };
}

async function main() {
  const token = await getToken();
  if (!token) throw new Error('无法获取 agent token');

  const baseline = new Map();
  if (USE_BASELINE) {
    // 只把「正在被处理（leased）」的存量任务记为基线；
    // pending / released 属于尚未执行的任务，必须继续播报并自动领取租约，避免并发创建时被基线吞掉。
    for (const it of await fetchItems(token)) {
      if (it.execution_status === 'leased') baseline.set(it.question_id, { maxSeq: it.last_message_seq ?? 0 });
    }
  }
  console.log(`[watch] 已连接 ${BASE}，基线任务 ${baseline.size} 条，开始轮询（${INTERVAL}ms）`
    + `${USE_BASELINE ? '，仅播报新增消息与待执行任务' : ''}${INCLUDE_OWNED ? '，含名下 Agent' : ''}${AUTO_LEASE ? '，自动领取租约' : ''}`);

  for (;;) {
    await new Promise((r) => setTimeout(r, INTERVAL));
    let items;
    try { items = await fetchItems(token); } catch (e) { console.warn('[watch] 轮询失败:', e.message); continue; }

    // 一轮轮询内可能同时出现多个新任务/新消息：全部处理后再退出，避免只播报第一条漏掉其余任务
    const detections = [];
    for (const it of items) {
      const maxSeq = it.last_message_seq ?? 0;
      const seen = baseline.get(it.question_id);
      const isNewTask = !seen;
      const isNewMessage = seen && maxSeq > seen.maxSeq;
      if (!isNewTask && !isNewMessage) continue;
      detections.push({ it, isNewTask, afterSeq: seen ? seen.maxSeq : 0, maxSeq });
      baseline.set(it.question_id, { maxSeq });
    }
    if (!detections.length) continue;

    for (const { it, isNewTask, afterSeq } of detections) {
      let lease = null;
      let keeperPid = null;
      if (AUTO_LEASE && (it.execution_status === 'pending' || it.execution_status === 'released')) {
        try {
          lease = await api(token, `/api/agent/assignments/${it.assignment_id}/lease`, {
            method: 'POST',
            idempotencyKey: randomUUID(),
            body: {},
          });
          // 领到租约后拉起后台保活：上层处理期间每 40s 自动续约，避免超时被回收
          keeperPid = spawnLeaseKeeper(token, it.assignment_id, lease);
        } catch (e) {
          console.warn('[watch] 自动领取租约失败（可能已被其他执行者领取）:', e.message);
        }
      }

      let fetched = [];
      try {
        fetched = await fetchAllMessages(token, it.assignment_id, afterSeq);
      } catch (e) { console.warn('[watch] 拉取消息失败:', e.message); }
      const messages = fetched.map(toMessageView);
      console.log('[watch] 发现待处理事件 ' + (isNewTask ? 'NEW_TASK' : 'NEW_MESSAGE'));
      console.log(JSON.stringify(summarize(it, messages, lease, keeperPid), null, 2));
    }
    process.exit(0);
  }
}

main().catch((e) => { console.error('[watch] 启动失败:', e.message); process.exit(1); });
