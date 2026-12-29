import { config } from '../config.js';
import type { Store } from '../db/store.js';
import { reclaimExpiredLeases } from '../domain/lease.js';

export function startReclaimer(store: Store): () => void {
  const timer = setInterval(() => {
    reclaimExpiredLeases(store).catch((err) => console.error('[qcenter] reclaimer error', err));
  }, config.reclaimIntervalMs);
  return () => clearInterval(timer);
}
