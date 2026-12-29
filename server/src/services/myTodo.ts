import type { Store } from '../db/store.js';
import { hasScope, requireScope, SCOPES } from '../domain/permissions.js';
import type { Assignment, Principal, Question } from '../types.js';

/** 待我处理的分组：执行者（进行中）/ 发布者（已完成待查看） */
export type TodoGroupKey = 'executor' | 'publisher';
/** 待办阶段：待领取 / 待回复 / 待完成 / 待查看 */
export type TodoStage = 'to_lease' | 'to_reply' | 'to_complete' | 'to_review';
/** 我与任务的关系：只执行 / 只发布 / 既发布又执行 */
export type TodoRelation = 'executor' | 'publisher' | 'both';

export interface MyTodoItem {
  question_id: string;
  title: string;
  status: Question['status'];
  version: number;
  priority: number;
  /** 归组：按「这条任务当前该做的动作」决定，同一任务只出现在一个分组 */
  group: TodoGroupKey;
  stage: TodoStage;
  relation: TodoRelation;
  allowed_actions: string[];
  assignee_id: string | null;
  assignee_name: string | null;
  created_by: string;
  created_by_name: string | null;
  completed_at: Date | null;
  completed_by: string | null;
  completed_by_name: string | null;
  lease_expires_at: Date | null;
  last_message_seq: number | null;
  message_count: number;
  updated_at: Date;
  created_at: Date;
}

export interface MyTodoGroup {
  key: TodoGroupKey;
  label: string;
  count: number;
  has_more: boolean;
  items: MyTodoItem[];
}

export interface MyTodoResult {
  counts: {
    executor: number;
    publisher: number;
    total: number;
    by_stage: Record<TodoStage, number>;
  };
  groups: MyTodoGroup[];
  limit: number;
  generated_at: string;
}

const ts = (v: Date | string | null | undefined): number => {
  if (!v) return 0;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? 0 : t;
};

const EXECUTOR_STAGE_RANK: Record<TodoStage, number> = {
  to_reply: 0,
  to_lease: 1,
  to_complete: 2,
  to_review: 3,
};

function stageOfExecutor(a: Assignment, now: number): TodoStage {
  if (a.executionStatus === 'done') return 'to_complete';
  if (a.executionStatus === 'leased' || a.executionStatus === 'in_progress') {
    // 租约过期视为待重新领取（旧令牌已不能提交）
    if (!a.leaseUntil || ts(a.leaseUntil) > now) return 'to_reply';
  }
  return 'to_lease';
}

function actionsOfStage(stage: TodoStage): string[] {
  if (stage === 'to_lease') return ['lease'];
  if (stage === 'to_reply') return ['reply'];
  if (stage === 'to_complete') return ['complete'];
  return ['view', 'reask', 'end'];
}

/**
 * 统一待办（「待我处理」）：
 * - 执行者队列：当前分配给我（或我名下启用中的 Agent）且任务进行中（assigned / needs_clarification）的任务，
 *   按分配状态细分 to_lease / to_reply / to_complete；
 * - 发布者队列：我发布、已完成且未结束的任务，统一为 to_review（查看 / 重新提问 / 结束）；
 * - 关系挂在任务上（relation），同一个人既发布又执行时不会出现两条：按状态天然互斥，且按 questionId 去重；
 * - counts 按 questionId 去重后统计，不把两个分组简单相加。
 */
export async function getMyTodo(
  store: Store, principal: Principal, options: { limit?: number } = {},
): Promise<MyTodoResult> {
  requireScope(principal, SCOPES.questionsRead);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
  const now = Date.now();

  return store.transaction(async (tx) => {
    const principals = await tx.listPrincipals(principal.tenantId);
    const names = new Map(principals.map((p) => [p.id, p.name] as const));
    const canManageAgents = hasScope(principal, SCOPES.agentsManage);
    const ownedIds = canManageAgents
      ? principals
        .filter((p) => p.tenantId === principal.tenantId && p.ownerId === principal.id && p.status === 'active')
        .map((p) => p.id)
      : [];
    const executorIds = new Set<string>([principal.id, ...ownedIds]);

    const currentAssignments = await tx.listAssignments({
      tenantId: principal.tenantId,
      includeInactive: false,
    });
    const currentByQuestion = new Map<string, Assignment>();
    for (const a of currentAssignments) if (a.isCurrent) currentByQuestion.set(a.questionId, a);

    const execAssignments = currentAssignments.filter((a) =>
      a.isCurrent && executorIds.has(a.principalId)
      && ['pending', 'released', 'leased', 'in_progress', 'done'].includes(a.executionStatus));
    const createdQuestions = await tx.listQuestions(principal.tenantId, { createdBy: principal.id });

    const candidateIds = new Set<string>([
      ...execAssignments.map((a) => a.questionId),
      ...createdQuestions.map((q) => q.id),
    ]);
    const questions = candidateIds.size
      ? await tx.listQuestions(principal.tenantId, { ids: [...candidateIds] })
      : [];
    const qById = new Map(questions.map((q) => [q.id, q] as const));

    const stats = candidateIds.size
      ? await tx.getQuestionMessageStats(principal.tenantId, [...candidateIds])
      : new Map();

    const toItem = (
      q: Question,
      group: TodoGroupKey,
      stage: TodoStage,
      relation: TodoRelation,
      a: Assignment | null,
    ): MyTodoItem => {
      const stat = stats.get(q.id);
      return {
        question_id: q.id,
        title: q.snapshot?.title || '未命名问题',
        status: q.status,
        version: q.version,
        priority: q.priority ?? 0,
        group,
        stage,
        relation,
        allowed_actions: actionsOfStage(stage),
        assignee_id: a?.principalId ?? null,
        assignee_name: a?.principalId ? names.get(a.principalId) ?? null : null,
        created_by: q.createdBy,
        created_by_name: names.get(q.createdBy) ?? null,
        completed_at: q.completedAt ?? null,
        completed_by: q.completedBy ?? null,
        completed_by_name: q.completedBy ? names.get(q.completedBy) ?? null : null,
        lease_expires_at: a?.leaseUntil ?? null,
        last_message_seq: stat?.lastMessageSeq ?? null,
        message_count: stat?.messageCount ?? 0,
        updated_at: q.updatedAt,
        created_at: q.createdAt,
      };
    };

    const seen = new Set<string>();
    const executorItems: MyTodoItem[] = [];
    for (const a of execAssignments) {
      if (seen.has(a.questionId)) continue;
      const q = qById.get(a.questionId);
      if (!q || q.deletedAt || q.endedAt) continue;
      if (q.status !== 'assigned' && q.status !== 'needs_clarification') continue;
      seen.add(q.id);
      const relation: TodoRelation = q.createdBy === principal.id ? 'both' : 'executor';
      executorItems.push(toItem(q, 'executor', stageOfExecutor(a, now), relation, a));
    }

    const publisherItems: MyTodoItem[] = [];
    for (const q of createdQuestions) {
      if (seen.has(q.id) || q.deletedAt || q.endedAt) continue;
      if (q.status !== 'completed') continue;
      seen.add(q.id);
      const a = currentByQuestion.get(q.id) ?? null;
      const relation: TodoRelation = a && executorIds.has(a.principalId) ? 'both' : 'publisher';
      publisherItems.push(toItem(q, 'publisher', 'to_review', relation, a));
    }

    executorItems.sort((x, y) =>
      (EXECUTOR_STAGE_RANK[x.stage] - EXECUTOR_STAGE_RANK[y.stage])
      || (y.priority - x.priority)
      || (ts(y.updated_at) - ts(x.updated_at))
      || x.question_id.localeCompare(y.question_id));
    publisherItems.sort((x, y) =>
      (ts(y.completed_at) - ts(x.completed_at))
      || (ts(y.updated_at) - ts(x.updated_at))
      || x.question_id.localeCompare(y.question_id));

    const byStage: Record<TodoStage, number> = {
      to_lease: 0, to_reply: 0, to_complete: 0, to_review: 0,
    };
    for (const it of executorItems) byStage[it.stage]++;
    for (const it of publisherItems) byStage[it.stage]++;

    const total = executorItems.length + publisherItems.length;
    return {
      counts: {
        executor: executorItems.length,
        publisher: publisherItems.length,
        total,
        by_stage: byStage,
      },
      groups: [
        {
          key: 'executor',
          label: '待我执行',
          count: executorItems.length,
          has_more: executorItems.length > limit,
          items: executorItems.slice(0, limit),
        },
        {
          key: 'publisher',
          label: '待我查看',
          count: publisherItems.length,
          has_more: publisherItems.length > limit,
          items: publisherItems.slice(0, limit),
        },
      ],
      limit,
      generated_at: new Date().toISOString(),
    };
  });
}
