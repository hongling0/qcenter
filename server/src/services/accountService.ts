import { randomBytes, randomUUID } from 'node:crypto';
import { hashCredential, issueAccountToken } from '../auth.js';
import type { Store, Tx } from '../db/store.js';
import { errors } from '../errors.js';
import { hashPassword, verifyPassword } from '../password.js';
import { emitEvent } from '../domain/events.js';
import {
  ACCOUNT_PERMISSION_CATALOG, ACCOUNT_PERMISSION_KEYS, ACCOUNT_SCOPES, AGENT_SCOPES,
  hasScope, requireScope, SCOPES,
} from '../domain/permissions.js';
import type { Account, Principal } from '../types.js';

export { ACCOUNT_SCOPES, AGENT_SCOPES };

// 用户不存在时也跑一次校验，避免通过响应时间枚举用户名
const DUMMY_HASH = hashPassword('timing-mitigation-only');

export interface PublicAccount {
  id: string;
  username: string;
  displayName: string;
  status: Account['status'];
  createdAt: Date;
  lastLoginAt: Date | null;
}

export interface PublicAgent {
  id: string;
  name: string;
  status: string;
  ownerId: string | null;
  callbackUrl: string | null;
  scopes: string[];
}

export function toPublicAccount(a: Account): PublicAccount {
  return {
    id: a.id, username: a.username, displayName: a.displayName, status: a.status,
    createdAt: a.createdAt, lastLoginAt: a.lastLoginAt,
  };
}

function isOwnedAgent(p: Principal, ownerId: string): boolean {
  return hasScope(p, SCOPES.agentExecute) && p.ownerId === ownerId && p.status !== 'deleted';
}

function toPublicAgent(p: Principal): PublicAgent {
  return {
    id: p.id, name: p.name, status: p.status, ownerId: p.ownerId,
    callbackUrl: p.callbackUrl, scopes: p.scopes,
  };
}

function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

/** 在当前事务内创建账号 + 独立租户 + 对应主体（注册与管理员新建共用） */
async function createAccountCore(
  tx: Tx,
  input: { username: string; password: string; displayName?: string },
): Promise<{ account: Account; principal: Principal }> {
  const username = normalizeUsername(input.username);
  const displayName = (input.displayName || username).trim();
  if (await tx.getAccountByUsername(username)) {
    throw errors.conflict('用户名已被注册');
  }
  const now = new Date();
  const tenantId = randomUUID();
  const principalId = randomUUID();
  const accountId = randomUUID();
  await tx.ensureTenant(tenantId, `${displayName} 的工作区`);

  const principal: Principal = {
    id: principalId, tenantId, name: displayName,
    ownerId: null, scopes: [...ACCOUNT_SCOPES], capabilities: [],
    callbackUrl: null, confidenceThreshold: null, requireHumanApproval: false,
    status: 'active', credentialsHash: null,
  };
  await tx.insertPrincipal(principal);

  const account: Account = {
    id: accountId, tenantId, principalId, username, displayName,
    passwordHash: hashPassword(input.password),
    status: 'active', tokenVersion: 0, createdAt: now, lastLoginAt: now,
  };
  await tx.insertAccount(account);
  return { account, principal };
}

export async function registerAccount(
  store: Store,
  input: { username: string; password: string; displayName?: string },
) {
  return store.transaction(async (tx) => {
    const { account, principal } = await createAccountCore(tx, input);
    return {
      token: issueAccountToken(account, principal),
      account: toPublicAccount(account),
      principal: { id: principal.id, name: principal.name, scopes: principal.scopes },
    };
  });
}

export async function loginAccount(
  store: Store,
  input: { username: string; password: string },
) {
  const username = normalizeUsername(input.username);
  const found = await store.transaction(async (tx) => {
    const account = await tx.getAccountByUsername(username);
    if (!account) {
      verifyPassword(input.password, DUMMY_HASH);
      return null;
    }
    if (!verifyPassword(input.password, account.passwordHash)) return null;
    if (account.status !== 'active') throw errors.unauthorized('账号已停用，请联系管理员');
    const principal = await tx.getPrincipal(account.principalId);
    if (!principal || principal.status !== 'active') throw errors.unauthorized('账号主体不可用');
    const updated = await tx.updateAccount(account.id, { lastLoginAt: new Date() }) ?? account;
    return { account: updated, principal };
  });
  if (!found) throw errors.unauthorized('用户名或密码错误');
  return {
    token: issueAccountToken(found.account, found.principal),
    account: toPublicAccount(found.account),
    principal: { id: found.principal.id, name: found.principal.name, scopes: found.principal.scopes },
  };
}

/** 退出登录：会话版本 +1，使该账号已签发的所有令牌立即失效 */
export async function logoutAccount(store: Store, principal: Principal): Promise<void> {
  await store.transaction(async (tx) => {
    const account = (await tx.listAccounts(principal.tenantId))
      .find((a) => a.principalId === principal.id);
    if (account) await tx.updateAccount(account.id, { tokenVersion: account.tokenVersion + 1 });
  });
}

export async function getMe(store: Store, principal: Principal) {
  return store.transaction(async (tx) => {
    const account = (await tx.listAccounts(principal.tenantId))
      .find((a) => a.principalId === principal.id) ?? null;
    const agentCount = (await tx.listPrincipals(principal.tenantId))
      .filter((p) => isOwnedAgent(p, principal.id)).length;
    return {
      account: account ? toPublicAccount(account) : null,
      principal: { id: principal.id, name: principal.name, scopes: principal.scopes },
      agentCount,
      hasApiKey: !!principal.credentialsHash,
    };
  });
}

export async function updateDisplayName(store: Store, principal: Principal, displayName: string) {
  const name = displayName.trim();
  if (!name) throw errors.badRequest('显示名不能为空');
  return store.transaction(async (tx) => {
    const account = (await tx.listAccounts(principal.tenantId))
      .find((a) => a.principalId === principal.id);
    if (!account) throw errors.notFound('账号不存在');
    await tx.updateAccount(account.id, { displayName: name });
    await tx.updatePrincipal(principal.id, principal.tenantId, { name });
    return {
      account: { id: account.id, username: account.username, displayName: name },
      principal: { id: principal.id, name, scopes: principal.scopes },
    };
  });
}

export async function changePassword(
  store: Store,
  principal: Principal,
  input: { currentPassword: string; newPassword: string },
) {
  if (input.currentPassword === input.newPassword) throw errors.badRequest('新密码不能与当前密码相同');
  return store.transaction(async (tx) => {
    const account = (await tx.listAccounts(principal.tenantId))
      .find((a) => a.principalId === principal.id);
    if (!account) throw errors.notFound('账号不存在');
    if (!verifyPassword(input.currentPassword, account.passwordHash)) {
      throw errors.unauthorized('当前密码不正确');
    }
    const updated = await tx.updateAccount(account.id, {
      passwordHash: hashPassword(input.newPassword),
      tokenVersion: account.tokenVersion + 1,
    });
    if (!updated) throw errors.notFound('账号不存在');
    // 旧令牌全部失效，同时返回新令牌保持当前会话
    return { token: issueAccountToken(updated, principal) };
  });
}

// ---------- Agent 管理（归属当前账号） ----------

export async function listAgents(store: Store, principal: Principal): Promise<PublicAgent[]> {
  return store.transaction(async (tx) => {
    const all = await tx.listPrincipals(principal.tenantId);
    return all
      .filter((p) => isOwnedAgent(p, principal.id))
      .map(toPublicAgent);
  });
}

export async function createAgent(
  store: Store,
  principal: Principal,
  input: { name: string; callbackUrl?: string },
) {
  requireScope(principal, SCOPES.agentsManage, '仅具备 agents:manage 权限的主体可创建 Agent');
  const name = input.name.trim();
  if (!name) throw errors.badRequest('Agent 名称必填');
  const apiKey = `qca_${randomBytes(24).toString('hex')}`;
  const agent = await store.transaction(async (tx) => {
    const exists = (await tx.listPrincipals(principal.tenantId))
      .some((p) => isOwnedAgent(p, principal.id) && p.name === name);
    if (exists) throw errors.conflict('已存在同名 Agent');
    const record: Principal = {
      id: randomUUID(), tenantId: principal.tenantId, name,
      ownerId: principal.id, scopes: [...AGENT_SCOPES], capabilities: [],
      callbackUrl: input.callbackUrl?.trim() || null, confidenceThreshold: 0.85,
      requireHumanApproval: true, status: 'active', credentialsHash: hashCredential(apiKey),
    };
    await tx.insertPrincipal(record);
    return record;
  });
  return { agent: toPublicAgent(agent), apiKey };
}

async function ownedAgent(store: Store, principal: Principal, agentId: string): Promise<Principal> {
  const agent = await store.transaction((tx) => tx.getPrincipal(agentId));
  if (!agent || agent.status === 'deleted' || agent.tenantId !== principal.tenantId) {
    throw errors.notFound('Agent 不存在');
  }
  if (!hasScope(agent, SCOPES.agentExecute)) throw errors.notFound('Agent 不存在');
  if (agent.ownerId !== principal.id) throw errors.permissionDenied('只能管理自己创建的 Agent');
  return agent;
}

export async function rotateAgentKey(store: Store, principal: Principal, agentId: string) {
  const agent = await ownedAgent(store, principal, agentId);
  const apiKey = `qca_${randomBytes(24).toString('hex')}`;
  const updated = await store.transaction((tx) =>
    tx.updatePrincipal(agent.id, agent.tenantId, { credentialsHash: hashCredential(apiKey) }),
  );
  if (!updated) throw errors.notFound('Agent 不存在');
  return { agent: toPublicAgent(updated), apiKey };
}

export async function updateAgent(
  store: Store,
  principal: Principal,
  agentId: string,
  patch: { name?: string; status?: 'active' | 'disabled' },
) {
  const agent = await ownedAgent(store, principal, agentId);
  const next: Partial<Pick<Principal, 'name' | 'status'>> = {};
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) throw errors.badRequest('Agent 名称不能为空');
    next.name = name;
  }
  if (patch.status !== undefined) next.status = patch.status;
  const updated = await store.transaction((tx) =>
    tx.updatePrincipal(agent.id, agent.tenantId, next),
  );
  if (!updated) throw errors.notFound('Agent 不存在');
  return toPublicAgent(updated);
}

/**
 * 删除自己名下的 Agent（不可恢复）：
 * - 从「我的 Agent」列表移除，API Key 立即失效，不再允许认证与执行任务；
 * - 仍被其持有/待其执行的分配立即释放并重新入队，避免任务卡到租约超时；
 * - 历史任务与消息保留原归属，保证可追溯；同一名称之后可重新创建。
 */
export async function deleteAgent(
  store: Store,
  principal: Principal,
  agentId: string,
) {
  requireScope(principal, SCOPES.agentsManage, '仅具备 agents:manage 权限的主体可删除 Agent');
  const agent = await ownedAgent(store, principal, agentId);
  const now = new Date();
  await store.transaction(async (tx) => {
    for (const executionStatus of ['pending', 'leased', 'in_progress']) {
      const rows = await tx.listAssignments({
        tenantId: agent.tenantId,
        principalId: agent.id,
        executionStatus,
        includeInactive: true,
      });
      for (const a of rows) {
        await tx.updateAssignment(a.id, {
          executionStatus: 'released',
          leaseOwner: null,
          leaseToken: null,
          leaseUntil: null,
          fencingToken: a.fencingToken + 1,
          releasedAt: now,
        });
        const question = await tx.getQuestion(a.questionId, agent.tenantId);
        if (!question || question.endedAt) continue;
        await emitEvent(tx, {
          tenantId: a.tenantId,
          eventType: 'question.reassigned',
          aggregateId: a.questionId,
          version: question.version,
          principalId: null,
          traceId: null,
          actorType: 'system',
          action: 'agent_deleted',
          payload: {
            assignmentId: a.id,
            reason: 'agent_deleted',
            inboxFor: question.createdBy,
            text: '执行 Agent 已删除，任务已重新入队',
          },
        });
      }
    }
    await tx.updatePrincipal(agent.id, agent.tenantId, {
      status: 'deleted',
      credentialsHash: null,
    });
  });
  return { id: agent.id, name: agent.name, deletedAt: now };
}

// ---------- 帐号中心（管理员跨租户管理账号） ----------

export interface AdminAccountView extends PublicAccount {
  principalId: string;
  agentCount: number;
  /** 账号主体当前的权限 scope 列表 */
  scopes: string[];
}

/** 跨租户列出全部账号，附带名下 Agent 数量与权限；支持按用户名/显示名搜索与状态过滤 */
export async function listAllAccountsForAdmin(
  store: Store,
  principal: Principal,
  opts: { q?: string; status?: 'active' | 'disabled' } = {},
): Promise<{ items: AdminAccountView[]; total: number }> {
  requireScope(principal, SCOPES.accountsManage, '仅管理员可访问帐号中心');
  const kw = (opts.q || '').trim().toLowerCase();
  return store.transaction(async (tx) => {
    const accounts = await tx.listAllAccounts();
    const principalsCache = new Map<string, Principal[]>();
    const principalsOf = async (tenantId: string) => {
      let list = principalsCache.get(tenantId);
      if (!list) {
        list = await tx.listPrincipals(tenantId);
        principalsCache.set(tenantId, list);
      }
      return list;
    };
    const items: AdminAccountView[] = [];
    for (const a of accounts) {
      if (a.deletedAt) continue;
      if (opts.status && a.status !== opts.status) continue;
      if (kw && !`${a.username} ${a.displayName}`.toLowerCase().includes(kw)) continue;
      const principals = await principalsOf(a.tenantId);
      const owner = principals.find((p) => p.id === a.principalId);
      const agentCount = principals
        .filter((p) => isOwnedAgent(p, a.principalId)).length;
      items.push({
        ...toPublicAccount(a),
        principalId: a.principalId,
        agentCount,
        scopes: owner ? [...owner.scopes] : [],
      });
    }
    items.sort((x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime()
      || x.username.localeCompare(y.username));
    return { items, total: items.length };
  });
}

/** 管理员创建账号（同样生成独立租户与主体，不带管理员权限） */
export async function createAccountByAdmin(
  store: Store,
  principal: Principal,
  input: { username: string; password: string; displayName?: string },
): Promise<PublicAccount> {
  requireScope(principal, SCOPES.accountsManage, '仅管理员可创建账号');
  return store.transaction(async (tx) => {
    const { account } = await createAccountCore(tx, input);
    return toPublicAccount(account);
  });
}

/** 管理员修改账号资料 / 启用停用；停用同时禁用其主体并递增会话版本，立即失效所有会话与 API Key */
export async function updateAccountByAdmin(
  store: Store,
  principal: Principal,
  accountId: string,
  patch: { displayName?: string; status?: 'active' | 'disabled' },
): Promise<PublicAccount> {
  requireScope(principal, SCOPES.accountsManage, '仅管理员可管理账号');
  return store.transaction(async (tx) => {
    const account = await tx.getAccount(accountId);
    if (!account || account.deletedAt) throw errors.notFound('账号不存在');
    if (account.principalId === principal.id && patch.status === 'disabled') {
      throw errors.badRequest('不能停用当前登录账号');
    }
    const next: Partial<Pick<Account, 'displayName' | 'status' | 'tokenVersion'>> = {};
    const principalPatch: Partial<Pick<Principal, 'name' | 'status'>> = {};
    if (patch.displayName !== undefined) {
      const name = patch.displayName.trim();
      if (!name) throw errors.badRequest('显示名不能为空');
      next.displayName = name;
      principalPatch.name = name;
    }
    if (patch.status !== undefined) {
      next.status = patch.status;
      principalPatch.status = patch.status === 'active' ? 'active' : 'disabled';
      // 停用后旧会话立即失效，重新启用后需重新登录
      if (patch.status === 'disabled') next.tokenVersion = account.tokenVersion + 1;
    }
    const updated = await tx.updateAccount(account.id, next);
    if (!updated) throw errors.notFound('账号不存在');
    await tx.updatePrincipal(account.principalId, account.tenantId, principalPatch);
    return toPublicAccount(updated);
  });
}

/**
 * 管理员修改账号权限（完整替换 scope 列表）。
 * - 只能授予权限清单内的 scope；
 * - 不能移除当前登录账号自己的 accounts:manage，避免把唯一管理员锁在门外；
 * - 权限变更立即生效（鉴权每次请求都读取主体最新 scopes），无需使会话失效。
 */
export async function updateAccountPermissionsByAdmin(
  store: Store,
  principal: Principal,
  accountId: string,
  scopes: string[],
): Promise<AdminAccountView> {
  requireScope(principal, SCOPES.accountsManage, '仅管理员可管理账号权限');
  const requested = new Set(scopes);
  const unknown = [...requested].filter((s) => !ACCOUNT_PERMISSION_KEYS.has(s));
  if (unknown.length) throw errors.badRequest(`未知权限：${unknown.join(', ')}`);
  if (!requested.size) throw errors.badRequest('至少保留一项权限');
  const ordered = ACCOUNT_PERMISSION_CATALOG
    .filter((p) => requested.has(p.key))
    .map((p) => p.key);
  return store.transaction(async (tx) => {
    const account = await tx.getAccount(accountId);
    if (!account || account.deletedAt) throw errors.notFound('账号不存在');
    if (account.principalId === principal.id && !requested.has(SCOPES.accountsManage)) {
      throw errors.badRequest('不能移除当前登录账号的帐号管理权限');
    }
    const target = await tx.getPrincipal(account.principalId);
    if (!target) throw errors.notFound('账号主体不存在');
    const updated = await tx.updatePrincipal(account.principalId, account.tenantId, { scopes: ordered });
    if (!updated) throw errors.notFound('账号主体不存在');
    const principals = await tx.listPrincipals(account.tenantId);
    return {
      ...toPublicAccount(account),
      principalId: account.principalId,
      agentCount: principals
        .filter((p) => isOwnedAgent(p, account.principalId)).length,
      scopes: [...updated.scopes],
    };
  });
}

/** 管理员重置他人密码：更新哈希并递增会话版本，旧会话与旧密码立即失效 */
export async function resetAccountPasswordByAdmin(
  store: Store,
  principal: Principal,
  accountId: string,
  newPassword: string,
): Promise<PublicAccount> {
  requireScope(principal, SCOPES.accountsManage, '仅管理员可重置账号密码');
  return store.transaction(async (tx) => {
    const account = await tx.getAccount(accountId);
    if (!account || account.deletedAt) throw errors.notFound('账号不存在');
    if (account.principalId === principal.id) {
      throw errors.badRequest('请使用「修改密码」修改当前账号密码');
    }
    const updated = await tx.updateAccount(account.id, {
      passwordHash: hashPassword(newPassword),
      tokenVersion: account.tokenVersion + 1,
    });
    if (!updated) throw errors.notFound('账号不存在');
    return toPublicAccount(updated);
  });
}

/**
 * 管理员删除账号（不可恢复）：
 * - 账号立即停用并标记删除，不再出现在帐号中心，用户名可重新注册；
 * - 主体与名下 Agent 一并禁用并清空 API Key/凭据，所有登录会话立即失效；
 * - 历史任务、消息与审计记录保留原归属，保证可追溯；停用/启用功能保持不变。
 */
export async function deleteAccountByAdmin(
  store: Store,
  principal: Principal,
  accountId: string,
): Promise<{ id: string; username: string; displayName: string; deletedAt: Date }> {
  requireScope(principal, SCOPES.accountsManage, '仅管理员可删除账号');
  return store.transaction(async (tx) => {
    const account = await tx.getAccount(accountId);
    if (!account || account.deletedAt) throw errors.notFound('账号不存在');
    if (account.principalId === principal.id) {
      throw errors.badRequest('不能删除当前登录账号');
    }
    const now = new Date();
    const updated = await tx.updateAccount(account.id, {
      status: 'disabled',
      deletedAt: now,
      tokenVersion: account.tokenVersion + 1,
      // 覆盖密码哈希，确保旧密码永久不可用
      passwordHash: hashPassword(`deleted-${randomUUID()}`),
    });
    if (!updated) throw errors.notFound('账号不存在');
    await tx.updatePrincipal(account.principalId, account.tenantId, {
      status: 'disabled', credentialsHash: null,
    });
    // 名下 Agent 一并失效并吊销 API Key
    const principals = await tx.listPrincipals(account.tenantId);
    for (const p of principals) {
      if (p.ownerId !== account.principalId || p.status === 'deleted') continue;
      await tx.updatePrincipal(p.id, account.tenantId, { status: 'disabled', credentialsHash: null });
    }
    return {
      id: account.id, username: account.username, displayName: account.displayName, deletedAt: now,
    };
  });
}

// ---------- 当前账号自身的 API Key（与登录用户同一身份） ----------

/** 为新主体签发 API Key；已存在时轮换 */
export async function issueOwnApiKey(store: Store, principal: Principal) {
  requireScope(principal, SCOPES.agentExecute);
  const apiKey = `qca_${randomBytes(24).toString('hex')}`;
  const updated = await store.transaction((tx) =>
    tx.updatePrincipal(principal.id, principal.tenantId, { credentialsHash: hashCredential(apiKey) }),
  );
  if (!updated) throw errors.notFound('主体不存在');
  return { apiKey, hasApiKey: true };
}

/** 吊销当前主体自身的 API Key（不影响登录会话） */
export async function revokeOwnApiKey(store: Store, principal: Principal) {
  await store.transaction((tx) =>
    tx.updatePrincipal(principal.id, principal.tenantId, { credentialsHash: null }),
  );
  return { hasApiKey: false };
}
