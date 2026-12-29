/**
 * 租约保活进程（Node 18+，零依赖）
 *
 * 由 agent-watch.mjs 领取租约后自动以后台分离进程拉起（--no-keepalive 可关闭），
 * 也可手动运行。默认每 40 秒调用一次 /heartbeat 续约，避免上层（模型思考/写长回答）
 * 超过 LEASE_TTL_SEC 时租约被回收、任务被重新入队。
 *
 * 退出条件（任一满足）：
 *  - 服务端返回 LEASE_LOST / STATE_CONFLICT / 404（任务已提交、被改派、被其他执行者领走、或续约次数到上限）；
 *  - 达到保活时长上限（默认 15 分钟，QC_KEEPALIVE_MAX_MINUTES 可调）；
 *  - 收到 SIGINT/SIGTERM。
 *
 * 用法：
 *   QC_AGENT_TOKEN=<token> node examples/lease-keeper.mjs \
 *     --assignment=<assignmentId> --lease-token=<uuid> --fencing-token=<n> [--interval=40000] [--max-minutes=15]
 */
const BASE = process.env.QC_BASE || 'http://127.0.0.1:3100';
const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : undefined;
};
const ASSIGNMENT = arg('assignment') || process.env.QC_ASSIGNMENT_ID;
const LEASE_TOKEN = arg('lease-token') || process.env.QC_LEASE_TOKEN;
const FENCING_TOKEN = Number(arg('fencing-token') || process.env.QC_FENCING_TOKEN);
const INTERVAL = Number(arg('interval') || process.env.QC_HEARTBEAT_MS || 40000);
const MAX_MINUTES = Number(arg('max-minutes') || process.env.QC_KEEPALIVE_MAX_MINUTES || 15);
const TOKEN = process.env.QC_AGENT_TOKEN;

if (!TOKEN) { console.error('[keeper] 缺少 QC_AGENT_TOKEN'); process.exit(1); }
if (!ASSIGNMENT || !LEASE_TOKEN || !Number.isFinite(FENCING_TOKEN)) {
  console.error('[keeper] 缺少 --assignment / --lease-token / --fencing-token'); process.exit(1);
}

const startedAt = Date.now();
const deadline = startedAt + MAX_MINUTES * 60 * 1000;
let stopping = false;
const stop = (reason, code = 0) => {
  if (stopping) return;
  stopping = true;
  console.log(`[keeper] ${new Date().toISOString()} 退出：${reason}`);
  process.exit(code);
};
process.on('SIGINT', () => stop('收到 SIGINT'));
process.on('SIGTERM', () => stop('收到 SIGTERM'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function heartbeatOnce() {
  const res = await fetch(`${BASE}/api/agent/assignments/${ASSIGNMENT}/heartbeat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
      'Idempotency-Key': `keepalive-${ASSIGNMENT}-${Date.now()}`,
    },
    body: JSON.stringify({ lease_token: LEASE_TOKEN, fencing_token: FENCING_TOKEN }),
  });
  const text = await res.text();
  let payload; try { payload = JSON.parse(text); } catch { payload = text; }
  return {
    status: res.status,
    code: payload?.error?.code,
    message: payload?.error?.message,
    data: payload?.data,
    retryAfter: Number(res.headers.get('retry-after')) || 5,
  };
}

console.log(`[keeper] 启动，保活 assignment=${ASSIGNMENT} fencing=${FENCING_TOKEN}，间隔 ${INTERVAL}ms，最长 ${MAX_MINUTES} 分钟`);
let networkErrors = 0;
while (!stopping) {
  if (Date.now() >= deadline) stop(`达到保活时长上限（${MAX_MINUTES} 分钟）`);
  let r;
  try {
    r = await heartbeatOnce();
    networkErrors = 0;
  } catch (e) {
    networkErrors++;
    console.warn(`[keeper] 心跳网络异常（连续 ${networkErrors} 次）：${e.message}`);
    await sleep(Math.min(INTERVAL, 5000 * networkErrors));
    continue;
  }
  if (r.status === 200) {
    const until = r.data?.leaseUntil ? new Date(r.data.leaseUntil).toISOString() : '?';
    console.log(`[keeper] ${new Date().toISOString()} 续约成功，leaseUntil=${until}`);
  } else if (r.status === 429) {
    await sleep(Math.min(INTERVAL, r.retryAfter * 1000));
    continue;
  } else if (r.code === 'LEASE_LOST' || r.code === 'STATE_CONFLICT' || r.code === 'NOT_FOUND' || r.status === 404) {
    stop(`租约已失效（${r.status} ${r.code || ''} ${r.message || ''}），任务已提交/被回收/被改派，停止续约`);
  } else {
    console.warn(`[keeper] 心跳返回 ${r.status} ${r.code || ''} ${r.message || ''}，${INTERVAL}ms 后重试`);
  }
  await sleep(INTERVAL);
}
