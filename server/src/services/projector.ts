import { uuid } from '../db/memoryStore.js';
import type { Store } from '../db/store.js';
import { projectEvent } from '../domain/projection.js';

/** 基于 event_log 全量重建 messages 投影（幂等，按 event_id 去重） */
export async function rebuildProjections(store: Store, tenantId: string): Promise<number> {
  return store.transaction(async (tx) => {
    const events = await tx.listEventsAfter(tenantId, 0);
    let count = 0;
    for (const event of events) {
      const projection = projectEvent(event);
      if (!projection) continue;
      const existing = await tx.listMessages(projection.principalId, tenantId);
      if (existing.some((m) => m.eventId === event.eventId)) continue;
      await tx.insertMessage({ ...projection, id: uuid() });
      count++;
    }
    return count;
  });
}
