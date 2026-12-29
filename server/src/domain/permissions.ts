import type { Context } from 'koa';
import type { Tx } from '../db/store.js';
import { errors } from '../errors.js';
import type { ActorLabel, Assignment, Principal, Question } from '../types.js';

/** 权限范围：主体类型不再参与授权，所有接口按 scope 判断 */
export const SCOPES = {
  questionsRead: 'questions:read',
  questionsCreate: 'questions:create',
  questionsManage: 'questions:manage',
  questionsAdmin: 'questions:admin',
  responsesWrite: 'responses:write',
  messagesWrite: 'messages:write',
  messagesDelete: 'messages:delete',
  agentExecute: 'agent:execute',
  agentsManage: 'agents:manage',
  conclusionsApprove: 'conclusions:approve',
  accountsManage: 'accounts:manage',
} as const;

/** 登录账号主体默认权限：本人可提问、发消息、管理任务，也可作为执行者领取租约 */
export const ACCOUNT_SCOPES: string[] = [
  SCOPES.questionsRead,
  SCOPES.questionsCreate,
  SCOPES.questionsManage,
  SCOPES.questionsAdmin,
  SCOPES.responsesWrite,
  SCOPES.messagesWrite,
  SCOPES.messagesDelete,
  SCOPES.agentExecute,
  SCOPES.agentsManage,
  SCOPES.conclusionsApprove,
];

/** 内置演示账号：普通账号权限 + 帐号中心管理权限（accounts:manage） */
export const ADMIN_SCOPES: string[] = [...ACCOUNT_SCOPES, SCOPES.accountsManage];

/** 独立 Agent 主体默认权限：仅执行，不能管理账号或任务中心 */
export const AGENT_SCOPES: string[] = [
  SCOPES.questionsRead,
  SCOPES.responsesWrite,
  SCOPES.agentExecute,
];

export interface PermissionDef {
  key: string;
  label: string;
  description: string;
  group: 'account' | 'task' | 'agent';
}

/**
 * 帐号中心可分配的权限清单（原子 scope）。
 * 管理员可通过 PUT /api/accounts/:id/permissions 为账号授予/撤销其中任意项。
 */
export const ACCOUNT_PERMISSION_CATALOG: PermissionDef[] = [
  { key: SCOPES.accountsManage, label: '帐号管理', description: '进入帐号中心，管理账号、权限与 Agent', group: 'account' },
  { key: SCOPES.questionsRead, label: '查看任务', description: '查看本人参与的任务与消息', group: 'task' },
  { key: SCOPES.questionsCreate, label: '创建任务', description: '新建任务', group: 'task' },
  { key: SCOPES.questionsManage, label: '管理任务', description: '结束、重开自己的任务', group: 'task' },
  { key: SCOPES.questionsAdmin, label: '任务中心', description: '访问任务中心，管理全部任务', group: 'task' },
  { key: SCOPES.responsesWrite, label: '提交回复', description: '领取租约并提交回复/结论', group: 'task' },
  { key: SCOPES.messagesWrite, label: '发送消息', description: '在任务中发送聊天消息', group: 'task' },
  { key: SCOPES.messagesDelete, label: '删除消息', description: '删除任务中的消息', group: 'task' },
  { key: SCOPES.conclusionsApprove, label: '结论审批', description: '审批结论（保留能力）', group: 'task' },
  { key: SCOPES.agentExecute, label: '执行任务', description: '作为执行者领取租约、处理任务，并可签发自己的 API Key', group: 'agent' },
  { key: SCOPES.agentsManage, label: '管理 Agent', description: '创建、轮换、启停、删除自己名下的 Agent', group: 'agent' },
];

export const ACCOUNT_PERMISSION_KEYS = new Set(ACCOUNT_PERMISSION_CATALOG.map((p) => p.key));

export type CredentialKind = 'session' | 'api_key';

export function hasScope(principal: Principal | null | undefined, scope: string): boolean {
  return !!principal && principal.scopes.includes(scope);
}

export function requireScope(principal: Principal, scope: string, message?: string): void {
  if (!hasScope(principal, scope)) {
    throw errors.permissionDenied(message ?? `缺少权限：${scope}`);
  }
}

/** 是否具备通过 /api/agent/* 领取租约并执行的能力 */
export function isExecutable(principal: Principal | null | undefined): boolean {
  return hasScope(principal, SCOPES.agentExecute);
}

/** 审计与事件中的 actorType：按凭证类型标注，而非主体类型 */
export function actorLabel(credential: CredentialKind | 'system'): ActorLabel {
  return credential === 'system' ? 'system' : credential === 'api_key' ? 'agent' : 'human';
}

/** 账号级操作必须使用登录会话，API Key 不得改密码 / 退出登录 / 管理 Agent 凭证 */
export function requireSession(ctx: Context): void {
  if (ctx.state.credential !== 'session') {
    throw errors.permissionDenied('该操作需要登录会话，不能使用 API Key');
  }
}

/** 校验主体是否为任务参与者（创建人或当前处理人），或具备管理员权限 */
export function assertParticipant(
  principal: Principal,
  question: Question,
  assignment: Assignment | null,
  message = '无权操作该任务',
): void {
  if (question.createdBy === principal.id || assignment?.principalId === principal.id) return;
  if (hasScope(principal, SCOPES.questionsAdmin)) return;
  throw errors.permissionDenied(message);
}

/**
 * 解析某条分配的实际执行者：
 * - 分配直接属于当前凭证主体：返回本人；
 * - 账号凭 agents:manage 代理其名下独立 Agent：返回该 Agent 主体（用于租约归属与响应记录）。
 * 授权仍以同租户 + 归属关系为准，独立 Agent 不能反向代理账号。
 */
export async function resolveExecutor(
  tx: Tx, caller: Principal, assignment: Assignment,
): Promise<Principal | null> {
  if (assignment.principalId === caller.id) return caller;
  if (!hasScope(caller, SCOPES.agentsManage)) return null;
  const target = await tx.getPrincipal(assignment.principalId);
  if (!target || target.tenantId !== caller.tenantId || target.ownerId !== caller.id) return null;
  if (target.status === 'deleted') return null;
  if (!hasScope(target, SCOPES.agentExecute)) return null;
  return target;
}

/** 兼容旧快照 / 旧主体的 scope 回填 */
export function backfillScopes(scopes: string[], legacyType?: string): string[] {
  const set = new Set(scopes);
  if (legacyType === 'agent') {
    for (const s of AGENT_SCOPES) set.add(s);
  } else if (legacyType === 'human') {
    for (const s of ACCOUNT_SCOPES) set.add(s);
  }
  return [...set];
}
