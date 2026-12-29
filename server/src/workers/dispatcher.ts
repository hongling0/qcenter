import { createHmac } from 'node:crypto';
import { config } from '../config.js';
import type { Store } from '../db/store.js';
import { setWorkerStat } from '../metrics.js';

export async function dispatchOnce(store: Store, workerId = 'local'): Promise<number> {
  return store.transaction(async (tx) => {
    const pending = await tx.listOutboxPending(100);
    let handled = 0;
    for (const row of pending) {
      await tx.updateOutbox(row.id, { status: 'inflight', attempts: row.attempts + 1 });
      if (row.target === 'sse') {
        // 兼容历史遗留的 sse outbox 行：直接删除，不再保留已发布记录
        await tx.deleteOutbox(row.id);
        handled++;
        continue;
      }
      if (row.target === 'webhook' && row.destination) {
        try {
          const body = JSON.stringify(row.payload);
          const timestamp = String(Date.now());
          const signature = createHmac('sha256', config.jwtSecret)
            .update(timestamp + body).digest('hex');
          const res = await fetch(row.destination, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-QC-Timestamp': timestamp,
              'X-QC-Signature': `sha256=${signature}`,
            },
            body,
            signal: AbortSignal.timeout(5000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          // 成功投递后直接删除，避免 outbox 只增不减
          await tx.deleteOutbox(row.id);
          handled++;
        } catch (err) {
          const attempts = row.attempts + 1;
          const dead = attempts >= 5;
          const backoffMs = Math.min(30000, 1000 * 2 ** attempts);
          await tx.updateOutbox(row.id, {
            status: dead ? 'dead' : 'pending',
            nextRetryAt: new Date(Date.now() + backoffMs),
            lastError: err instanceof Error ? err.message : String(err),
          });
          if (dead) console.error('[qcenter] outbox dead letter', row.id, err);
        }
      }
    }
    return handled;
  });
}

export function startDispatcher(store: Store): () => void {
  const workerId = `dispatcher-${process.pid}`;
  const run = async () => {
    const startedAt = Date.now();
    try {
      const handled = await dispatchOnce(store, workerId);
      setWorkerStat('dispatcher', {
        lastRunAt: new Date().toISOString(),
        lastDurationMs: Date.now() - startedAt,
        lastHandled: handled,
        lastError: null,
        runs: undefined,
      });
    } catch (err) {
      setWorkerStat('dispatcher', {
        lastRunAt: new Date().toISOString(),
        lastDurationMs: Date.now() - startedAt,
        lastError: err instanceof Error ? err.message : String(err),
      });
      console.error('[qcenter] dispatcher error', err);
    }
  };
  const timer = setInterval(() => { void run(); }, config.dispatchIntervalMs);
  return () => clearInterval(timer);
}
