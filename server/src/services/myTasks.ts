import type { Store } from '../db/store.js';
import { requireScope, SCOPES } from '../domain/permissions.js';
import { errors } from '../errors.js';
import type { Assignment, Principal, Question } from '../types.js';

export type MyTasksSort = 'updated' | 'created' | 'priority';
export type MyTasksFilter = 'all' | 'active' | 'completed' | 'ended';

export interface MyTasksQuery {
  sort: MyTasksSort;
  filter: MyTasksFilter;
  q?: string;
  limit: number;
  cursor?: string | null;
}

/** 左侧任务列表的条目：只带列表渲染所需字段，不传 payload / 消息 / 结论，避免大容量时传输与渲染开销 */
export interface MyTaskItem {
  id: string;
  status: string;
  version: number;
  snapshot: Question['snapshot'];
  priority: number;
  dueAt: Date | null;
  createdBy: string;
  /** 发布者（任务创建人）显示名 */
  createdByName: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  endedAt: Date | null;
  /** 结束原因：accepted 表示发布者已认可关闭 */
  closeReason: Question['closeReason'];
  acceptedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// 进行中：已派发、校验中、需澄清；未分配（draft）仅在「全部」中出现
const ACTIVE_STATUSES = ['assigned', 'validating', 'needs_clarification'];
// 已结束：明确执行了「结束」（endedAt）或历史终态 expired/cancelled；已完成后又被结束的归这里
const ENDED_STATUSES = ['expired', 'cancelled'];
const STATUS_LABEL: Record<string, string> = {
  draft: '未分配',
  assigned: '进行中',
  validating: '校验中',
  needs_clarification: '需澄清',
  completed: '已完成',
  expired: '已超时',
  cancelled: '已取消',
};

const ts = (v: Date | string | null | undefined) => {
  if (!v) return 0;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? 0 : t;
};

function sortKeys(sort: MyTasksSort, item: { priority?: number; createdAt: Date; updatedAt: Date; id: string }) {
  if (sort === 'created') return [ts(item.createdAt), ts(item.updatedAt), item.id];
  if (sort === 'priority') return [item.priority ?? 0, ts(item.updatedAt), item.id];
  return [ts(item.updatedAt), item.id];
}

/** 降序比较：返回负数表示 a 应排在 b 前面 */
function compareKeys(a: Array<string | number>, b: Array<string | number>): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    return x > y ? -1 : 1;
  }
  return 0;
}

function encodeCursor(sort: MyTasksSort, keys: Array<string | number>): string {
  return Buffer.from(JSON.stringify({ s: sort, k: keys })).toString('base64url');
}

function decodeCursor(sort: MyTasksSort, cursor: string): Array<string | number> {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const expected = sort === 'updated' ? 2 : 3;
    if (!parsed || parsed.s !== sort || !Array.isArray(parsed.k) || parsed.k.length !== expected) {
      throw new Error('bad cursor');
    }
    for (const v of parsed.k) {
      if (typeof v !== 'string' && typeof v !== 'number') throw new Error('bad cursor');
    }
    return parsed.k as Array<string | number>;
  } catch {
    throw errors.badRequest('cursor 参数无效');
  }
}

/**
 * 左侧任务列表（服务端分页流式加载）：
 * 只返回当前主体参与的任务（自己创建 / 曾分配给自己的），
 * 过滤、搜索、排序、游标分页全部在服务端完成，前端每次只取一页（默认 20 条），
 * 避免大容量任务时一次性返回全量数据 + N+1 结论查询导致卡顿。
 */
export async function listMyTasks(store: Store, principal: Principal, query: MyTasksQuery) {
  requireScope(principal, SCOPES.questionsRead);

  const sort = query.sort;
  const filter = query.filter;
  const limit = Math.min(Math.max(Math.trunc(query.limit), 1), 200);
  const keyword = query.q?.trim().toLowerCase();
  const cursorKeys = query.cursor ? decodeCursor(sort, query.cursor) : null;

  return store.transaction(async (tx) => {
    const assignments = await tx.listAssignments({
      tenantId: principal.tenantId,
      principalId: principal.id,
      includeInactive: true,
    });
    const created = await tx.listQuestions(principal.tenantId, { createdBy: principal.id });
    const relatedIds = [...new Set([...assignments.map((a) => a.questionId), ...created.map((q) => q.id)])];

    // 当前处理人覆盖租户内全部分配（任务可能已分配给其他 Agent / 人工）
    const currentAssignments = new Map<string, Assignment>();
    const tenantCurrent = await tx.listAssignments({
      tenantId: principal.tenantId,
      includeInactive: false,
    });
    for (const a of tenantCurrent) if (a.isCurrent) currentAssignments.set(a.questionId, a);

    const principals = new Map(
      (await tx.listPrincipals(principal.tenantId)).map((p) => [p.id, p]),
    );

    const questions = relatedIds.length
      ? await tx.listQuestions(principal.tenantId, { ids: relatedIds })
      : [];

    const payloadById = new Map(questions.map((q) => [q.id, q.payload]));
    const all: MyTaskItem[] = questions.map((q) => {
      const assigneeId = currentAssignments.get(q.id)?.principalId ?? null;
      return {
        id: q.id,
        status: q.status,
        version: q.version,
        snapshot: q.snapshot,
        priority: q.priority,
        dueAt: q.dueAt,
        createdBy: q.createdBy,
        createdByName: principals.get(q.createdBy)?.name ?? null,
        assigneeId,
        assigneeName: assigneeId ? principals.get(assigneeId)?.name ?? null : null,
        endedAt: q.endedAt,
        closeReason: q.closeReason,
        acceptedAt: q.acceptedAt,
        createdAt: q.createdAt,
        updatedAt: q.updatedAt,
      };
    });

    const filtered = all.filter((item) => {
      if (filter === 'active' && (item.endedAt || !ACTIVE_STATUSES.includes(item.status))) return false;
      // 已完成：已完成且未结束（完成后又被发布者结束的归「已结束」）
      if (filter === 'completed' && (item.endedAt || item.status !== 'completed')) return false;
      if (filter === 'ended' && !(item.endedAt || ENDED_STATUSES.includes(item.status))) return false;
      if (!keyword) return true;
      const haystack = [
        item.snapshot?.title || '',
        item.id,
        item.status,
        item.createdByName || '',
        STATUS_LABEL[item.status] || '',
        item.endedAt ? '已结束' : '',
        item.snapshot?.type || '',
        item.assigneeName || '',
        // 关键词兼容历史行为：也搜索附加字段（列表项不返回 payload，仅服务端检索用）
        JSON.stringify(payloadById.get(item.id) || {}),
      ].join(' ').toLowerCase();
      return haystack.includes(keyword);
    });

    const sorted = [...filtered].sort((a, b) =>
      compareKeys(sortKeys(sort, a), sortKeys(sort, b)),
    );

    const remaining = cursorKeys
      ? sorted.filter((item) => compareKeys(sortKeys(sort, item), cursorKeys) > 0)
      : sorted;
    const page = remaining.slice(0, limit);
    const hasMore = remaining.length > page.length;
    const last = page[page.length - 1];

    return {
      items: page,
      total: sorted.length,
      limit,
      has_more: hasMore,
      next_cursor: hasMore && last ? encodeCursor(sort, sortKeys(sort, last)) : null,
      sort,
      filter,
      last_seq: await tx.getMaxEventSeq(principal.tenantId),
    };
  });
}
