import type { CardType, DomainEvent, MessageProjection } from '../types.js';
import { uuid } from '../db/memoryStore.js';

const CARD_BY_EVENT: Record<string, CardType> = {
  'question.created': 'question_card',
  'question.assigned': 'question_card',
  'question.reopened': 'system_notice',
  'question.reassigned': 'system_notice',
  'question.deleted': 'system_notice',
  'question.ended': 'system_notice',
  // 仅手动「标记完成」会带 inboxFor（自动校验完成不带），届时投影为系统提示
  'question.completed': 'system_notice',
  'question.reasked': 'system_notice',
  'question.accepted': 'system_notice',
  'question.clarify': 'clarify_card',
  'question.message': 'reply_bubble',
  'response.submitted': 'reply_bubble',
  // 结论记录仍由系统生成并可通过 /api/questions/:id/conclusion 读取，
  // 但不再作为聊天消息卡片投递到收件箱（避免回复后多出一张重复的「结论卡片」）。
  'question.delivered': 'system_notice',
  'question.expired': 'system_notice',
  'question.cancelled': 'system_notice',
};

export function projectEvent(event: DomainEvent): MessageProjection | null {
  const inboxFor = event.payload.inboxFor as string | undefined;
  if (!inboxFor) return null;
  const cardType = CARD_BY_EVENT[event.eventType];
  if (!cardType) return null;
  const { inboxFor: _ignored, source: _source, ...content } = event.payload;
  return {
    id: uuid(),
    tenantId: event.tenantId,
    principalId: inboxFor,
    questionId: event.aggregateId,
    eventId: event.eventId,
    seq: event.seq,
    cardType,
    role: cardType === 'reply_bubble' ? String(event.payload.actorType || 'system') : 'system',
    content: { ...content, eventType: event.eventType },
    deletedAt: null,
    createdAt: event.occurredAt,
  };
}
