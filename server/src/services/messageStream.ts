import type { Store, Tx } from '../db/store.js';
import { assertParticipant, requireScope, SCOPES } from '../domain/permissions.js';
import { errors } from '../errors.js';
import type { MessageProjection, Principal } from '../types.js';

export const MESSAGE_PAGE_DEFAULT = 30;
export const MESSAGE_PAGE_MAX = 200;

/** 解析 limit：限制在 [1, MESSAGE_PAGE_MAX] */
export function clampMessageLimit(raw: unknown, fallback = MESSAGE_PAGE_DEFAULT): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), MESSAGE_PAGE_MAX);
}

/** 解析 seq 位置游标：非负整数，非法/缺省返回 undefined */
export function parseSeqCursor(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw errors.badRequest('seq 游标必须是非负整数');
  return Math.trunc(n);
}

export interface MessagePageInput {
  afterSeq?: number;
  beforeSeq?: number;
  limit: number;
  role?: string;
  cardType?: string;
}

export interface MessagePageResult {
  items: MessageProjection[];
  direction: 'forward' | 'backward';
  limit: number;
  has_more: boolean;
  /** 传回 before_seq 可继续向前加载更早的消息（items 中最老的 seq） */
  next_before_seq: number | null;
  /** 传回 after_seq 可继续向后拉取更新的消息（items 中最新的 seq） */
  next_after_seq: number | null;
}

export interface MessageFilter {
  principalId?: string;
  questionId?: string;
}

/**
 * 消息流分页：按位置（seq 游标）+ 数量（limit）拉取。
 * - 传 after_seq：向后增量拉取（seq > after_seq，返回升序，has_more 表示还有更新）
 * - 传 before_seq 或不传：向前翻历史（取最新 limit 条或 seq < before_seq 的 limit 条，返回升序，has_more 表示还有更早）
 */
export async function pageMessages(
  tx: Tx,
  tenantId: string,
  filter: MessageFilter,
  input: MessagePageInput,
): Promise<MessagePageResult> {
  const direction: 'forward' | 'backward' = input.afterSeq !== undefined ? 'forward' : 'backward';
  const order = direction === 'forward' ? 'asc' : 'desc';
  const { items, hasMore } = await tx.listMessagesPage(tenantId, {
    ...filter,
    afterSeq: input.afterSeq,
    beforeSeq: input.beforeSeq,
    role: input.role,
    cardType: input.cardType,
    limit: input.limit,
    order,
  });
  const oldest = items.length ? items[0].seq : null;
  const newest = items.length ? items[items.length - 1].seq : null;
  return {
    items,
    direction,
    limit: input.limit,
    has_more: hasMore,
    next_before_seq: oldest,
    next_after_seq: newest ?? (direction === 'forward' ? (input.afterSeq ?? 0) : null),
  };
}

/** 校验当前主体可读该任务（创建人或当前处理人；均需 questions:read） */
export async function assertQuestionReadable(
  tx: Tx, principal: Principal, questionId: string,
): Promise<void> {
  const question = await tx.getQuestion(questionId, principal.tenantId);
  if (!question || question.deletedAt) throw errors.notFound('问题不存在');
  requireScope(principal, SCOPES.questionsRead);
  const assignment = await tx.getCurrentAssignment(questionId, principal.tenantId);
  assertParticipant(principal, question, assignment);
}

/** 拉取某个任务的消息流（Web 聊天 / Agent 多步获取共用） */
export async function listQuestionMessages(
  store: Store,
  principal: Principal,
  questionId: string,
  input: MessagePageInput,
): Promise<MessagePageResult> {
  return store.transaction(async (tx) => {
    await assertQuestionReadable(tx, principal, questionId);
    return pageMessages(tx, principal.tenantId, { questionId }, input);
  });
}
