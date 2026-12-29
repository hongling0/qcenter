import type { Store } from '../db/store.js';
import { requireScope, SCOPES } from '../domain/permissions.js';
import { errors } from '../errors.js';
import type { Principal, Question } from '../types.js';

export type TaskCenterGroup = 'all' | 'unassigned' | 'active' | 'completed' | 'ended';
export type TaskCenterSort = 'created_at' | 'updated_at' | 'priority';

export interface TaskCenterQuery {
  group?: TaskCenterGroup;
  /** 精确状态过滤（逗号分隔多个） */
  statuses?: string[];
  /** 处理人 uuid 或 'unassigned' */
  assigneeId?: string;
  /** 关键词：标题 / ID / 处理人 / 附加字段 */
  q?: string;
  sort?: TaskCenterSort;
  order?: 'asc' | 'desc';
  limit: number;
  /** 传统页码分页（保留兼容）；与 cursor 二选一，优先 cursor */
  offset: number;
  /** 游标分页（无限滚动按需加载用） */
  cursor?: string | null;
}

/** 任务中心列表条目：只带列表渲染所需字段，不传 payload，避免大容量时传输与渲染开销 */
export interface TaskCenterItem {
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

const ACTIVE_STATUSES = ['draft', 'assigned', 'validating', 'needs_clarification'];
// 已结束：明确执行了「结束」（endedAt）或终态 expired/cancelled；已完成但未结束的归「已完成」分组
const ENDED_STATUSES = ['expired', 'cancelled'];

const ts = (v: Date | string | null | undefined) => {
  if (!v) return 0;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? 0 : t;
};

function sortValue(sort: TaskCenterSort, item: TaskCenterItem): number | string {
  if (sort === 'priority') return item.priority ?? 0;
  if (sort === 'updated_at') return ts(item.updatedAt);
  return ts(item.createdAt);
}

/**
 * 排序键：主排序值 + 「新任务在前」的创建时间兜底 + id 兜底（保证游标分页全序稳定）。
 * 排序方向 order 只作用于主排序值；并列时始终按创建时间倒序、id 倒序。
 */
function sortKeys(sort: TaskCenterSort, item: TaskCenterItem): Array<string | number> {
  return [sortValue(sort, item), ts(item.createdAt), item.id];
}

function compareKeys(a: Array<string | number>, b: Array<string | number>, order: 'asc' | 'desc'): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    const descending = i > 0 || order === 'desc';
    if (descending) return x > y ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function encodeCursor(sort: TaskCenterSort, order: 'asc' | 'desc', keys: Array<string | number>): string {
  return Buffer.from(JSON.stringify({ s: sort, o: order, k: keys })).toString('base64url');
}

function decodeCursor(sort: TaskCenterSort, order: 'asc' | 'desc', cursor: string): Array<string | number> {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!parsed || parsed.s !== sort || parsed.o !== order || !Array.isArray(parsed.k) || parsed.k.length !== 3) {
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
 * 任务中心：面向人工用户的租户内全量任务列表。
 * 支持分组/状态/处理人/关键词过滤，按时间或优先级排序（默认创建时间新的在前），
 * 支持游标分页（服务端流式按需加载，无限滚动）与传统 offset 分页兼容。
 */
export async function listTaskCenter(store: Store, principal: Principal, query: TaskCenterQuery) {
  requireScope(principal, SCOPES.questionsAdmin, '仅具备 questions:admin 权限的主体可访问任务中心');
  requireScope(principal, SCOPES.questionsRead);

  const group = query.group ?? 'all';
  const sort = query.sort ?? 'created_at';
  const order = query.order ?? 'desc';
  const cursorKeys = query.cursor ? decodeCursor(sort, order, query.cursor) : null;

  const all = await store.transaction(async (tx) => {
    const questions = await tx.listQuestions(principal.tenantId);
    const currentAssignments = await tx.listAssignments({
      tenantId: principal.tenantId,
      includeInactive: false,
    });
    const assigneeByQuestion = new Map<string, string>();
    for (const a of currentAssignments) {
      if (a.isCurrent) assigneeByQuestion.set(a.questionId, a.principalId);
    }
    const principals = new Map(
      (await tx.listPrincipals(principal.tenantId)).map((p) => [p.id, p]),
    );
    const payloadById = new Map<string, Record<string, unknown>>();
    const items = questions.map<TaskCenterItem>((q) => {
      const assigneeId = assigneeByQuestion.get(q.id) ?? null;
      payloadById.set(q.id, q.payload || {});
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
    return { items, payloadById };
  });

  const keyword = query.q?.trim().toLowerCase();
  const filtered = all.items.filter((q) => {
    if (group === 'unassigned' && q.assigneeId) return false;
    if (group === 'active' && (q.endedAt || !ACTIVE_STATUSES.includes(q.status))) return false;
    if (group === 'completed' && (q.endedAt || q.status !== 'completed')) return false;
    if (group === 'ended' && !(q.endedAt || ENDED_STATUSES.includes(q.status))) return false;
    if (query.statuses?.length && !query.statuses.includes(q.status)) return false;
    if (query.assigneeId === 'unassigned') {
      if (q.assigneeId) return false;
    } else if (query.assigneeId && q.assigneeId !== query.assigneeId) {
      return false;
    }
    if (keyword) {
      const haystack = [
        q.snapshot?.title || '',
        q.id,
        q.status,
        q.createdByName || '',
        q.assigneeName || '',
        JSON.stringify(all.payloadById.get(q.id) || {}),
      ].join(' ').toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) =>
    compareKeys(sortKeys(sort, a), sortKeys(sort, b), order),
  );

  let page: TaskCenterItem[];
  let hasMore: boolean;
  if (cursorKeys) {
    const remaining = sorted.filter((item) =>
      compareKeys(sortKeys(sort, item), cursorKeys, order) > 0,
    );
    page = remaining.slice(0, query.limit);
    hasMore = remaining.length > page.length;
  } else {
    const offset = Math.max(0, query.offset);
    page = sorted.slice(offset, offset + query.limit);
    hasMore = offset + page.length < sorted.length;
  }
  const last = page[page.length - 1];

  return {
    items: page,
    total: sorted.length,
    limit: query.limit,
    offset: query.offset,
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor(sort, order, sortKeys(sort, last)) : null,
    sort,
    order,
    group,
  };
}
