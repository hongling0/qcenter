import { createHash } from 'node:crypto';
import { uuid } from '../db/memoryStore.js';
import type { Tx } from '../db/store.js';
import type { AuditRecord, DomainEvent, EventType, OutboxRecord } from '../types.js';
import { projectEvent } from './projection.js';
import { realtimeHub } from '../realtime/hub.js';

export interface EmitEventInput {
  tenantId: string;
  eventType: EventType;
  aggregateId: string;
  version: number;
  principalId: string | null;
  traceId: string | null;
  payload: Record<string, unknown>;
  actorType: AuditRecord['actorType'];
  action: string;
  webhookUrl?: string | null;
}

export async function emitEvent(tx: Tx, input: EmitEventInput): Promise<DomainEvent> {
  const event = await tx.appendEvent({
    eventId: uuid(),
    tenantId: input.tenantId,
    eventType: input.eventType,
    aggregateId: input.aggregateId,
    version: input.version,
    principalId: input.principalId,
    traceId: input.traceId,
    payload: input.payload,
  });

  const outboxBase: Omit<OutboxRecord, 'id' | 'target' | 'destination'> = {
    eventId: event.eventId,
    tenantId: event.tenantId,
    payload: event as unknown as Record<string, unknown>,
    status: 'pending',
    attempts: 0,
    nextRetryAt: new Date(),
    lastError: null,
  };
  // SSE 不再落 outbox（旧实现在 outbox 里堆积已发布的 sse 行，占快照 20%+）：
  // 直接经进程内事件总线唤醒订阅的连接（O(1)），webhook 才需要持久化重试。
  if (input.webhookUrl) {
    await tx.insertOutbox({ ...outboxBase, id: uuid(), target: 'webhook', destination: input.webhookUrl });
  }
  realtimeHub.publish(event);

  const projection = projectEvent(event);
  if (projection) await tx.insertMessage(projection);

  const prevHash = await tx.getLastAuditHash();
  const body = {
    tenantId: input.tenantId,
    actorType: input.actorType,
    actorId: input.principalId,
    action: input.action,
    aggregateId: input.aggregateId,
    traceId: input.traceId || '',
    requestHash: null,
    prevHash,
  };
  const rowHash = createHash('sha256').update(prevHash + JSON.stringify(body)).digest('hex');
  await tx.insertAudit({ ...body, rowHash, createdAt: new Date() });

  return event;
}
