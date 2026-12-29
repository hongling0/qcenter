import { config } from '../config.js';
import { uuid } from '../db/memoryStore.js';
import type { Store, Tx } from '../db/store.js';
import { SCOPES, requireScope } from './permissions.js';
import { errors } from '../errors.js';
import type { ActorLabel, Assignment, Principal, Question } from '../types.js';
import { emitEvent } from './events.js';

export interface LeaseResult {
  leaseToken: string;
  fencingToken: number;
  leaseUntil: Date;
}

export function assertLeaseValid(params: {
  assignment: Assignment | null;
  principal: Principal;
  leaseToken?: string;
  fencingToken?: number;
}): void {
  const { assignment, principal, leaseToken, fencingToken } = params;
  if (!assignment || !assignment.leaseOwner || !assignment.leaseToken) {
    throw errors.leaseLost('问题当前未被租约持有');
  }
  if (assignment.leaseOwner !== principal.id) throw errors.leaseLost('租约持有者不匹配');
  if (leaseToken && assignment.leaseToken !== leaseToken) throw errors.leaseLost('租约令牌已失效');
  if (fencingToken !== undefined && assignment.fencingToken !== fencingToken) {
    throw errors.leaseLost('fencing token 已过期，存在更晚的租约');
  }
  if (!assignment.leaseUntil || assignment.leaseUntil.getTime() <= Date.now()) {
    throw errors.leaseLost('租约已超时');
  }
  if (assignment.executionStatus !== 'leased' && assignment.executionStatus !== 'in_progress') {
    throw errors.leaseLost('租约已释放');
  }
}

export async function acquireLease(tx: Tx, params: {
  assignment: Assignment;
  question: Question;
  principal: Principal;
  traceId: string | null;
  actorType?: ActorLabel;
}): Promise<LeaseResult> {
  const { assignment, question, principal, traceId, actorType = 'agent' } = params;
  requireScope(principal, SCOPES.questionsRead);
  requireScope(principal, SCOPES.agentExecute, '当前主体不具备执行权限（缺少 agent:execute）');
  if (assignment.principalId !== principal.id) throw errors.permissionDenied('该分配不属于当前执行者');
  // expired 是旧版本回收时留下的终态标记，视同已重新入队，允许再次领取（自愈）
  if (!['pending', 'released', 'expired'].includes(assignment.executionStatus)) {
    throw errors.stateConflict('分配当前不可租约');
  }
  if (question.endedAt) throw errors.stateConflict('任务已结束，请先重开');
  if (question.status !== 'assigned' && question.status !== 'needs_clarification') {
    throw errors.stateConflict('问题当前不可分配');
  }
  // 达到单轮续约上限后开启新一轮（而不是永久拒绝），避免任务卡在「进行中」无法再被处理
  const baseCount = assignment.leaseCount >= config.leaseMaxRenewals ? 0 : assignment.leaseCount;

  const leaseToken = uuid();
  const fencingToken = assignment.fencingToken + 1;
  const leaseUntil = new Date(Date.now() + config.leaseTtlSec * 1000);
  await tx.updateAssignment(assignment.id, {
    leaseOwner: principal.id,
    leaseToken,
    fencingToken,
    leaseUntil,
    leaseCount: baseCount + 1,
    executionStatus: 'leased',
    openedAt: new Date(),
  });
  await emitEvent(tx, {
    tenantId: question.tenantId,
    eventType: 'question.opened',
    aggregateId: question.id,
    version: question.version,
    principalId: principal.id,
    traceId,
    actorType,
    action: 'lease',
    payload: {
      questionId: question.id,
      assignmentId: assignment.id,
      leaseToken,
      fencingToken,
      // 不再投影为聊天系统通知（仅保留事件本身）
    },
  });
  return { leaseToken, fencingToken, leaseUntil };
}

export async function heartbeatLease(tx: Tx, params: {
  assignment: Assignment;
  principal: Principal;
  leaseToken: string;
  fencingToken: number;
}): Promise<LeaseResult> {
  const { assignment, principal, leaseToken, fencingToken } = params;
  assertLeaseValid({ assignment, principal, leaseToken, fencingToken });
  // 心跳只续期，不消耗续约次数（否则长时间正常处理会被误判为续约超限而回收/卡死）
  const leaseUntil = new Date(Date.now() + config.leaseTtlSec * 1000);
  await tx.updateAssignment(assignment.id, { leaseUntil });
  return { leaseToken, fencingToken, leaseUntil };
}

export async function releaseLease(tx: Tx, params: {
  assignment: Assignment;
  principal: Principal;
  leaseToken: string;
  fencingToken: number;
}): Promise<void> {
  const { assignment, principal, leaseToken, fencingToken } = params;
  assertLeaseValid({ assignment, principal, leaseToken, fencingToken });
  await tx.updateAssignment(assignment.id, {
    executionStatus: 'released',
    leaseOwner: null,
    leaseToken: null,
    leaseUntil: null,
    releasedAt: new Date(),
  });
}

export async function reclaimExpiredLeases(store: Store): Promise<number> {
  return store.transaction(async (tx) => {
    const expired = await tx.listAssignments({
      executionStatus: 'leased',
      leasedBefore: new Date(),
      includeInactive: true,
    });
    for (const a of expired) {
      const question = await tx.getQuestion(a.questionId);
      if (question?.endedAt) continue;
      await tx.updateAssignment(a.id, {
        // 超时一律回到 released 重新入队；达到续约上限时重置计数开启新一轮（不再永久置为 expired 卡死）
        executionStatus: 'released',
        leaseOwner: null,
        leaseToken: null,
        leaseUntil: null,
        fencingToken: a.fencingToken + 1,
        leaseCount: a.leaseCount >= config.leaseMaxRenewals ? 0 : a.leaseCount,
        releasedAt: new Date(),
      });
      await emitEvent(tx, {
        tenantId: a.tenantId,
        eventType: 'question.reassigned',
        aggregateId: a.questionId,
        version: question?.version ?? 0,
        principalId: null,
        traceId: null,
        actorType: 'system',
        action: 'reclaim_lease',
        payload: {
          assignmentId: a.id,
          reason: 'lease_expired',
          inboxFor: question?.createdBy,
          text: '租约超时，任务已重新入队',
        },
      });
    }
    return expired.length;
  });
}
