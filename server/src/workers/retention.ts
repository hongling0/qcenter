import { config } from '../config.js';
import type { Store } from '../db/store.js';
import { setWorkerStat } from '../metrics.js';

export interface RetentionResult {
  events: number;
  audits: number;
  idempotency: number;
  outbox: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * 保留策略：清理过期数据，避免内存快照/表随历史线性膨胀。
 * - events / audits 保留 N 天（见 config.eventRetentionDays / auditRetentionDays）
 * - idempotency 保留 N 小时（默认 24h）
 * - 已发布/死信的 outbox 保留 N 天（webhook 成功的行 dispatcher 会直接删除）
 */
export async function pruneOnce(store: Store, now: Date = new Date()): Promise<RetentionResult> {
  const eventCutoff = new Date(now.getTime() - config.eventRetentionDays * DAY_MS);
  const auditCutoff = new Date(now.getTime() - config.auditRetentionDays * DAY_MS);
  const idemCutoff = new Date(now.getTime() - config.idempotencyRetentionHours * HOUR_MS);
  const outboxCutoff = new Date(now.getTime() - config.outboxRetentionDays * DAY_MS);
  return store.transaction(async (tx) => {
    const events = await tx.deleteEventsBefore(eventCutoff);
    const audits = await tx.deleteAuditsBefore(auditCutoff);
    const idempotency = await tx.deleteIdempotencyBefore(idemCutoff);
    const outbox = await tx.deleteOutboxBefore(outboxCutoff);
    return { events, audits, idempotency, outbox };
  });
}

export function startRetention(store: Store): () => void {
  const run = async () => {
    const startedAt = Date.now();
    try {
      const removed = await pruneOnce(store);
      const total = removed.events + removed.audits + removed.idempotency + removed.outbox;
      setWorkerStat('retention', {
        lastRunAt: new Date().toISOString(),
        lastDurationMs: Date.now() - startedAt,
        lastError: null,
        removed: {
          events: removed.events,
          audits: removed.audits,
          idempotency: removed.idempotency,
          outbox: removed.outbox,
        },
      });
      if (total > 0) {
        console.log(`[qcenter] retention removed events=${removed.events} audits=${removed.audits} idempotency=${removed.idempotency} outbox=${removed.outbox}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setWorkerStat('retention', {
        lastRunAt: new Date().toISOString(),
        lastDurationMs: Date.now() - startedAt,
        lastError: message,
      });
      console.error('[qcenter] retention error', err);
    }
  };
  // 启动后稍等再跑第一次，避免和启动恢复抢 IO
  const kickoff = setTimeout(() => { void run(); }, 5000);
  const timer = setInterval(() => { void run(); }, config.retentionIntervalMs);
  return () => { clearTimeout(kickoff); clearInterval(timer); };
}
