import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { errors } from '../errors.js';
import { hashPassword } from '../password.js';
import type {
  Account, Assignment, AuditRecord, Conclusion, DomainEvent, IdempotencyRecord,
  MessageProjection, OutboxRecord, Principal, Question, ResponseRecord,
  ReviewTask, TemplateVersion,
} from '../types.js';
import { GENERIC_TEMPLATE } from '../domain/genericTemplate.js';
import { ACCOUNT_SCOPES, ADMIN_SCOPES, AGENT_SCOPES, backfillScopes, SCOPES } from '../domain/permissions.js';
import type { Store, StoreStats, Tx } from './store.js';

export const DEMO_TENANT = '11111111-1111-4111-8111-111111111111';
export const DEMO_HUMAN = '22222222-2222-4222-8222-222222222222';
export const DEMO_AGENT = '33333333-3333-4333-8333-333333333333';
export const DEMO_ACCOUNT = '44444444-4444-4444-8444-444444444444';
/** 内置演示账号（仅 memory 模式），首次注册前可直接用它登录体验历史数据 */
export const DEMO_USERNAME = 'demo';
export const DEMO_PASSWORD = 'demo1234';

interface Data {
  accounts: Map<string, Account>;
  principals: Map<string, Principal>;
  templates: Map<string, { id: string; tenantId: string; currentVersion: number }>;
  templateVersions: Map<string, TemplateVersion>;
  questions: Map<string, Question>;
  assignments: Map<string, Assignment>;
  responses: Map<string, ResponseRecord>;
  conclusions: Map<string, Conclusion>;
  reviewTasks: Map<string, ReviewTask>;
  idempotency: Map<string, IdempotencyRecord>;
  events: DomainEvent[];
  outbox: Map<string, OutboxRecord>;
  messages: Map<string, MessageProjection>;
  audits: AuditRecord[];
}

function emptyData(): Data {
  return {
    accounts: new Map(),
    principals: new Map(), templates: new Map(), templateVersions: new Map(), questions: new Map(),
    assignments: new Map(), responses: new Map(), conclusions: new Map(),
    reviewTasks: new Map(), idempotency: new Map(), events: [],
    outbox: new Map(), messages: new Map(), audits: [],
  };
}

function seededData(): Data {
  const d = emptyData();
  const principals: Principal[] = [
    {
      id: DEMO_HUMAN, tenantId: DEMO_TENANT, name: 'demo-user',
      ownerId: null, scopes: [...ADMIN_SCOPES],
      capabilities: [], callbackUrl: null, confidenceThreshold: null,
      requireHumanApproval: false, status: 'active', credentialsHash: null,
    },
    {
      id: DEMO_AGENT, tenantId: DEMO_TENANT, name: 'workbuddy-agent',
      ownerId: DEMO_HUMAN, scopes: [...AGENT_SCOPES],
      capabilities: [],
      callbackUrl: null, confidenceThreshold: 0.85, requireHumanApproval: true,
      status: 'active', credentialsHash: null,
    },
  ];
  principals.forEach((p) => d.principals.set(p.id, p));

  // 内置演示账号：对应既有 demo-user 主体与演示租户，登录后可直接看到历史任务
  d.accounts.set(DEMO_ACCOUNT, {
    id: DEMO_ACCOUNT, tenantId: DEMO_TENANT, principalId: DEMO_HUMAN,
    username: DEMO_USERNAME, displayName: 'demo-user',
    passwordHash: hashPassword(DEMO_PASSWORD),
    status: 'active', tokenVersion: 0, deletedAt: null,
    createdAt: new Date(), lastLoginAt: null,
  });

  // 不再有「问题模板」：只保留一条内置通用定义，供既有 DDL 字段引用
  d.templates.set(GENERIC_TEMPLATE.templateId, {
    id: GENERIC_TEMPLATE.templateId, tenantId: DEMO_TENANT, currentVersion: GENERIC_TEMPLATE.version,
  });
  d.templateVersions.set(GENERIC_TEMPLATE.id, GENERIC_TEMPLATE);
  return d;
}

function idemKey(tenantId: string, principalId: string, operation: string, key: string) {
  return `${tenantId}|${principalId}|${operation}|${key}`;
}

/** 落盘快照：把 Map / 数组统一转成可 JSON 化的结构；日期按 ISO 字符串存储，读回时还原为 Date */
interface Snapshot {
  version: 1;
  seq: number;
  data: {
    accounts: Account[];
    principals: Array<Principal & { type?: string }>;
    templates: Array<{ id: string; tenantId: string; currentVersion: number }>;
    templateVersions: TemplateVersion[];
    questions: Question[];
    assignments: Assignment[];
    responses: ResponseRecord[];
    conclusions: Conclusion[];
    reviewTasks: ReviewTask[];
    idempotency: IdempotencyRecord[];
    events: DomainEvent[];
    outbox: OutboxRecord[];
    messages: MessageProjection[];
    audits: AuditRecord[];
  };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function reviveDates<T>(value: T): T {
  if (typeof value === 'string') return (ISO_DATE.test(value) ? new Date(value) : value) as T;
  if (Array.isArray(value)) return value.map((v) => reviveDates(v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = reviveDates(v);
    return out as T;
  }
  return value;
}

function dataToSnapshot(d: Data, seq: number): Snapshot {
  return {
    version: 1,
    seq,
    data: {
      accounts: [...d.accounts.values()],
      principals: [...d.principals.values()],
      templates: [...d.templates.values()],
      templateVersions: [...d.templateVersions.values()],
      questions: [...d.questions.values()],
      assignments: [...d.assignments.values()],
      responses: [...d.responses.values()],
      conclusions: [...d.conclusions.values()],
      reviewTasks: [...d.reviewTasks.values()],
      idempotency: [...d.idempotency.values()],
      events: d.events,
      outbox: [...d.outbox.values()],
      messages: [...d.messages.values()],
      audits: d.audits,
    },
  };
}

function snapshotToData(s: Snapshot['data']): Data {
  const d = emptyData();
  for (const a of s.accounts ?? []) d.accounts.set(a.id, { ...a, deletedAt: a.deletedAt ?? null });
  // 兼容旧快照：忽略 type 字段，并按历史主体类型回填 scope
  for (const raw of s.principals ?? []) {
    const { type: legacyType, ...p } = raw;
    const scopes = backfillScopes(p.scopes ?? [], legacyType);
    // 兼容旧快照：内置演示账号默认具备帐号中心管理权限
    if (p.id === DEMO_HUMAN && !scopes.includes(SCOPES.accountsManage)) scopes.push(SCOPES.accountsManage);
    d.principals.set(p.id, { ...p, scopes });
  }
  // 兼容旧快照（无 accounts 字段）：补内置演示账号，历史数据可直接用 demo 登录查看
  if (!d.accounts.has(DEMO_ACCOUNT) && d.principals.has(DEMO_HUMAN)) {
    d.accounts.set(DEMO_ACCOUNT, {
      id: DEMO_ACCOUNT, tenantId: DEMO_TENANT, principalId: DEMO_HUMAN,
      username: DEMO_USERNAME, displayName: d.principals.get(DEMO_HUMAN)?.name ?? 'demo-user',
      passwordHash: hashPassword(DEMO_PASSWORD),
      status: 'active', tokenVersion: 0, deletedAt: null, createdAt: new Date(), lastLoginAt: null,
    });
  }
  for (const t of s.templates ?? []) d.templates.set(t.id, t);
  for (const t of s.templateVersions ?? []) d.templateVersions.set(t.id, t);
  for (const q of s.questions ?? []) {
    // 兼容旧快照：补齐发布者操作新增字段；历史已结束但未标原因的视为手动结束
    const endedAt = q.endedAt ?? null;
    d.questions.set(q.id, {
      ...q,
      completedAt: q.completedAt ?? null,
      completedBy: q.completedBy ?? null,
      acceptedAt: q.acceptedAt ?? null,
      acceptedBy: q.acceptedBy ?? null,
      acceptedNote: q.acceptedNote ?? null,
      closeReason: q.closeReason ?? (endedAt ? 'manual_end' : null),
    });
  }
  for (const a of s.assignments ?? []) d.assignments.set(a.id, a);
  for (const r of s.responses ?? []) d.responses.set(r.id, r);
  for (const c of s.conclusions ?? []) d.conclusions.set(c.id, c);
  for (const t of s.reviewTasks ?? []) d.reviewTasks.set(t.id, t);
  for (const r of s.idempotency ?? []) d.idempotency.set(idemKey(r.tenantId, r.principalId, r.operation, r.key), r);
  d.events = s.events ?? [];
  // 兼容旧快照：sse 目标的 outbox 行已由进程内事件总线取代，加载时直接丢弃（避免历史膨胀）
  for (const o of s.outbox ?? []) if (o.target !== 'sse') d.outbox.set(o.id, o);
  for (const m of s.messages ?? []) {
    d.messages.set(m.id, { ...m, deletedAt: m.deletedAt ? new Date(m.deletedAt) : null });
  }
  d.audits = s.audits ?? [];
  return d;
}

export interface MemoryStoreOptions {
  /** 落盘文件路径；不传则纯内存（测试用） */
  persistPath?: string | null;
}

/** 会修改内存数据的事务方法；读方法（列表/查询/SSE 轮询）不触发落盘 */
const MUTATING_TX_METHODS = new Set<string>([
  'insertPrincipal', 'updatePrincipal',
  'insertAccount', 'updateAccount',
  'insertTemplateVersion',
  'insertQuestion', 'softDeleteQuestion', 'updateQuestion', 'setQuestionEnded', 'acceptQuestion', 'casQuestionStatus',
  'insertAssignment', 'updateAssignment',
  'insertResponse', 'insertConclusion',
  'insertReviewTask', 'updateReviewTask',
  'insertIdempotency', 'updateIdempotency',
  'appendEvent', 'insertOutbox', 'updateOutbox', 'deleteOutbox', 'deleteOutboxBefore',
  'deleteEventsBefore', 'deleteAuditsBefore', 'deleteIdempotencyBefore',
  'insertMessage', 'softDeleteMessage',
  'insertAudit',
]);

export class MemoryStore implements Store {
  private data: Data = seededData();
  private seq = 0;
  private readonly persistPath: string | null;
  private writing: Promise<void> = Promise.resolve();
  /** 是否有尚未落盘的新数据（读事务不置脏，避免 SSE 轮询等高频读把整库反复序列化写盘） */
  private dirty = false;
  private persisting = false;
  /** 落盘观测指标（/api/admin/metrics） */
  private persistCount = 0;
  private lastPersistMs: number | null = null;
  private lastPersistAt: Date | null = null;
  /** 事务互斥队列尾：并发事务排队串行执行，避免「各读快照→后写覆盖前写」丢更新 */
  private txTail: Promise<void> = Promise.resolve();
  /** 当前异步上下文所处的事务（嵌套 transaction 复用同一工作副本，提交由最外层完成） */
  private readonly txContext = new AsyncLocalStorage<Tx>();

  constructor(options: MemoryStoreOptions = {}) {
    this.persistPath = options.persistPath ?? null;
    if (this.persistPath) this.loadFromDisk(this.persistPath);
  }

  /** 等待已排队的落盘写完（进程退出前调用） */
  async flush(): Promise<void> {
    await this.writing;
  }

  /** 运行指标：各表规模、快照大小、写盘队列/耗时（观测与压测对比用） */
  stats(): StoreStats {
    const d = this.data;
    let snapshotBytes: number | null = null;
    if (this.persistPath) {
      try { snapshotBytes = fs.statSync(this.persistPath).size; } catch { snapshotBytes = 0; }
    }
    return {
      driver: 'memory',
      seq: this.seq,
      accounts: d.accounts.size,
      principals: d.principals.size,
      questions: d.questions.size,
      assignments: d.assignments.size,
      responses: d.responses.size,
      conclusions: d.conclusions.size,
      events: d.events.length,
      messages: d.messages.size,
      audits: d.audits.length,
      outbox: d.outbox.size,
      idempotency: d.idempotency.size,
      snapshotBytes,
      persist: {
        dirty: this.dirty,
        persisting: this.persisting,
        count: this.persistCount,
        lastMs: this.lastPersistMs,
        lastAt: this.lastPersistAt ? this.lastPersistAt.toISOString() : null,
      },
    };
  }

  private loadFromDisk(file: string): void {
    if (!fs.existsSync(file)) return;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const snap = reviveDates(JSON.parse(raw)) as Snapshot;
      if (!snap || snap.version !== 1 || !snap.data) throw new Error('快照格式不匹配');
      this.data = snapshotToData(snap.data);
      this.seq = Number(snap.seq) || 0;
      console.log(`[qcenter] 已从 ${file} 恢复数据（questions=${this.data.questions.size}, events=${this.data.events.length}, seq=${this.seq}）`);
    } catch (e) {
      // 数据文件损坏时不覆盖：改名备份后以种子数据启动
      const backup = `${file}.corrupt-${Date.now()}`;
      try { fs.renameSync(file, backup); } catch { /* ignore */ }
      console.error(`[qcenter] 读取持久化数据失败，已备份到 ${backup}：${(e as Error).message}`);
      this.data = seededData();
      this.seq = 0;
    }
  }

  /**
   * 事务提交后触发落盘：合并写（coalesce）。
   * 任一时刻最多只有 1 张快照在写、最多再排队 1 份「最新状态」，写完后若又有新提交则补写一次。
   * 这样高频写入（SSE 转发、dispatcher、Agent 轮询）不会把整库 JSON 快照堆积在内存里导致 heap OOM。
   */
  private persist(): void {
    if (!this.persistPath) return;
    this.dirty = true;
    if (this.persisting) return;
    this.persisting = true;
    const file = this.persistPath;
    this.writing = (async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          let snapshot: string;
          try {
            snapshot = JSON.stringify(dataToSnapshot(this.data, this.seq));
          } catch (e) {
            console.error(`[qcenter] 持久化序列化失败：${(e as Error).message}`);
            continue;
          }
          try {
            const startedAt = Date.now();
            await fs.promises.mkdir(path.dirname(file), { recursive: true });
            const tmp = `${file}.${process.pid}.tmp`;
            await fs.promises.writeFile(tmp, snapshot, 'utf8');
            await fs.promises.rename(tmp, file);
            this.persistCount++;
            this.lastPersistMs = Date.now() - startedAt;
            this.lastPersistAt = new Date();
          } catch (e) {
            console.error(`[qcenter] 持久化写盘失败：${(e as Error).message}`);
          }
        }
      } finally {
        this.persisting = false;
      }
    })();
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    // 嵌套事务：直接复用外层的工作副本，不可再入队（否则自锁）
    const active = this.txContext.getStore();
    if (active) return fn(active);

    // 串行化：并发事务排队，确保后一个事务读到前一个事务已提交的结果
    // （修复两个请求同时 /lease 都可能读到 pending 并各自返回 200 的竞态）
    const prev = this.txTail;
    let release!: () => void;
    this.txTail = new Promise<void>((resolve) => { release = resolve; });
    await prev;
    try {
      const working: Data = {
        ...this.data,
        accounts: new Map(this.data.accounts),
        principals: new Map(this.data.principals),
        templates: new Map(this.data.templates),
        templateVersions: new Map(this.data.templateVersions),
        questions: new Map(this.data.questions),
        assignments: new Map(this.data.assignments),
        responses: new Map(this.data.responses),
        conclusions: new Map(this.data.conclusions),
        reviewTasks: new Map(this.data.reviewTasks),
        idempotency: new Map(this.data.idempotency),
        events: [...this.data.events],
        outbox: new Map(this.data.outbox),
        messages: new Map(this.data.messages),
        audits: [...this.data.audits],
      };
      let seq = this.seq;
      let mutated = false;
      const tx = this.makeTx(working, () => ++seq, () => { mutated = true; });
      const result = await this.txContext.run(tx, () => fn(tx));
      this.data = working;
      this.seq = seq;
      // 只读事务（SSE 轮询、列表查询、dispatcher 空转等）不落盘
      if (mutated) this.persist();
      return result;
    } finally {
      release();
    }
  }

  private makeTx(d: Data, nextSeq: () => number, markDirty: () => void): Tx {
    const tx = {
      async getPrincipal(id) { return d.principals.get(id) ?? null; },
      async getPrincipalByCredential(hash) {
        for (const p of d.principals.values()) if (p.credentialsHash === hash) return p;
        return null;
      },
      async insertPrincipal(p) { d.principals.set(p.id, p); },
      async updatePrincipal(id, tenantId, patch) {
        const p = d.principals.get(id);
        if (!p || p.tenantId !== tenantId) return null;
        const updated = { ...p, ...patch };
        d.principals.set(id, updated);
        return updated;
      },
      async listPrincipals(tenantId) {
        return [...d.principals.values()].filter((p) => p.tenantId === tenantId);
      },

      async getAccount(id) { return d.accounts.get(id) ?? null; },
      async getAccountByUsername(username) {
        for (const a of d.accounts.values()) {
          if (a.username === username && !a.deletedAt) return a;
        }
        return null;
      },
      async insertAccount(a) { d.accounts.set(a.id, a); },
      async updateAccount(id, patch) {
        const a = d.accounts.get(id);
        if (!a) return null;
        const updated = { ...a, ...patch };
        d.accounts.set(id, updated);
        return updated;
      },
      async listAccounts(tenantId) {
        return [...d.accounts.values()].filter((a) => a.tenantId === tenantId);
      },
      async listAllAccounts() {
        return [...d.accounts.values()].filter((a) => !a.deletedAt);
      },
      async ensureTenant() { /* memory 模式租户由数据隐式表达 */ },

      async getTemplateVersion(id) { return d.templateVersions.get(id) ?? null; },
      async insertTemplateVersion(t) { d.templateVersions.set(t.id, t); },
      async listTemplateVersions(tenantId) {
        const ids = new Set([...d.templates.values()].filter((t) => t.tenantId === tenantId).map((t) => t.id));
        return [...d.templateVersions.values()].filter((t) => ids.has(t.templateId));
      },

      async getQuestion(id, tenantId) {
        const q = d.questions.get(id) ?? null;
        return q && (!tenantId || q.tenantId === tenantId) ? q : null;
      },
      async listQuestions(tenantId, filter) {
        const ids = filter?.ids ? new Set(filter.ids) : null;
        return [...d.questions.values()].filter((q) =>
          q.tenantId === tenantId &&
          !q.deletedAt &&
          (!filter?.status || q.status === filter.status) &&
          (!filter?.createdBy || q.createdBy === filter.createdBy) &&
          (!ids || ids.has(q.id)),
        ).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
      },
      async insertQuestion(q) { d.questions.set(q.id, q); },
      async softDeleteQuestion(id, tenantId, at) {
        const q = d.questions.get(id);
        if (!q || q.tenantId !== tenantId) return null;
        if (q.deletedAt) return q;
        const updated: Question = { ...q, deletedAt: at, updatedAt: new Date() };
        d.questions.set(id, updated);
        return updated;
      },
      async updateQuestion(id, tenantId, patch) {
        const q = d.questions.get(id);
        if (!q || q.tenantId !== tenantId) return null;
        const updated = { ...q, ...patch, updatedAt: new Date() };
        d.questions.set(id, updated);
        return updated;
      },
      async setQuestionEnded(id, tenantId, endedAt, expectedVersion) {
        const q = d.questions.get(id);
        if (!q || q.tenantId !== tenantId || q.version !== expectedVersion) return null;
        const updated: Question = {
          ...q, endedAt, version: q.version + 1, updatedAt: new Date(),
        };
        d.questions.set(id, updated);
        return updated;
      },
      async acceptQuestion(id, tenantId, meta, expectedVersion) {
        const q = d.questions.get(id);
        if (!q || q.tenantId !== tenantId || q.version !== expectedVersion) return null;
        if (q.status !== 'completed' || q.endedAt) return null;
        const updated: Question = {
          ...q,
          endedAt: meta.endedAt,
          acceptedAt: meta.acceptedAt,
          acceptedBy: meta.acceptedBy,
          acceptedNote: meta.acceptedNote,
          closeReason: meta.closeReason,
          version: q.version + 1,
          updatedAt: new Date(),
        };
        d.questions.set(id, updated);
        return updated;
      },
      async casQuestionStatus(id, tenantId, from, expectedVersion, to) {
        const q = d.questions.get(id);
        if (!q || q.tenantId !== tenantId || q.status !== from || q.version !== expectedVersion) {
          return null;
        }
        const updated: Question = { ...q, status: to, version: q.version + 1, updatedAt: new Date() };
        d.questions.set(id, updated);
        return updated;
      },

      async getAssignment(id, tenantId) {
        const a = d.assignments.get(id) ?? null;
        return a && (!tenantId || a.tenantId === tenantId) ? a : null;
      },
      async getCurrentAssignment(questionId, tenantId) {
        for (const a of d.assignments.values()) {
          if (a.questionId === questionId && a.isCurrent && (!tenantId || a.tenantId === tenantId)) return a;
        }
        return null;
      },
      async insertAssignment(a) {
        if (a.idempotencyKey) {
          for (const existing of d.assignments.values()) {
            if (existing.idempotencyKey === a.idempotencyKey) {
              throw errors.badRequest('assignment idempotency_key 重复');
            }
          }
        }
        d.assignments.set(a.id, a);
      },
      async updateAssignment(id, patch) {
        const a = d.assignments.get(id);
        if (!a) return null;
        const updated = { ...a, ...patch };
        d.assignments.set(id, updated);
        return updated;
      },
      async listAssignments(filter) {
        return [...d.assignments.values()].filter((a) =>
          (!filter.tenantId || a.tenantId === filter.tenantId) &&
          (!filter.principalId || a.principalId === filter.principalId) &&
          (!filter.principalIds || filter.principalIds.length === 0 || filter.principalIds.includes(a.principalId)) &&
          (!filter.executionStatus || a.executionStatus === filter.executionStatus) &&
          (!filter.questionId || a.questionId === filter.questionId) &&
          (filter.includeInactive || a.isCurrent) &&
          (!filter.leasedBefore || (a.leaseUntil != null && a.leaseUntil <= filter.leasedBefore)),
        );
      },

      async insertResponse(r) { d.responses.set(r.id, r); },
      async listResponses(questionId, tenantId) {
        return [...d.responses.values()]
          .filter((r) => r.questionId === questionId && r.tenantId === tenantId)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      },
      async insertConclusion(c) { d.conclusions.set(c.id, c); },
      async getConclusion(questionId, tenantId) {
        for (const c of d.conclusions.values()) {
          if (c.questionId === questionId && c.isCurrent && (!tenantId || c.tenantId === tenantId)) return c;
        }
        return null;
      },

      async insertReviewTask(t) { d.reviewTasks.set(t.id, t); },
      async getReviewTask(id, tenantId) {
        const t = d.reviewTasks.get(id) ?? null;
        return t && (!tenantId || t.tenantId === tenantId) ? t : null;
      },
      async listReviewTasks(tenantId, status) {
        return [...d.reviewTasks.values()]
          .filter((t) => t.tenantId === tenantId && (!status || t.status === status))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      },
      async updateReviewTask(id, patch) {
        const t = d.reviewTasks.get(id);
        if (t) d.reviewTasks.set(id, { ...t, ...patch });
      },

      async getIdempotency(tenantId, principalId, operation, key) {
        return d.idempotency.get(idemKey(tenantId, principalId, operation, key)) ?? null;
      },
      async insertIdempotency(r) {
        d.idempotency.set(idemKey(r.tenantId, r.principalId, r.operation, r.key), r);
      },
      async updateIdempotency(tenantId, principalId, operation, key, status, responseCode, responseBody) {
        const k = idemKey(tenantId, principalId, operation, key);
        const r = d.idempotency.get(k);
        if (r) d.idempotency.set(k, { ...r, status, responseCode, responseBody });
      },

      async appendEvent(e) {
        const event: DomainEvent = { ...e, seq: nextSeq(), occurredAt: new Date() };
        d.events.push(event);
        return event;
      },
      async listEventsAfter(tenantId, afterSeq, principalId) {
        return d.events.filter((e) =>
          e.tenantId === tenantId && e.seq > afterSeq &&
          (!principalId || e.principalId === principalId || e.payload.inboxFor === principalId),
        );
      },
      async insertOutbox(o) { d.outbox.set(o.id, o); },
      async listOutboxPending(limit) {
        const now = Date.now();
        return [...d.outbox.values()]
          .filter((o) => o.status === 'pending' && o.nextRetryAt.getTime() <= now)
          .sort((a, b) => a.nextRetryAt.getTime() - b.nextRetryAt.getTime())
          .slice(0, limit);
      },
      async updateOutbox(id, patch) {
        const o = d.outbox.get(id);
        if (o) d.outbox.set(id, { ...o, ...patch });
      },
      async deleteOutbox(id) { d.outbox.delete(id); },
      async deleteOutboxBefore(cutoff) {
        let removed = 0;
        for (const [id, o] of d.outbox) {
          if (o.status !== 'published' && o.status !== 'dead') continue;
          const at = o.publishedAt ?? o.nextRetryAt;
          if (at && at.getTime() < cutoff.getTime()) { d.outbox.delete(id); removed++; }
        }
        return removed;
      },

      async insertMessage(m) { d.messages.set(m.id, { ...m, deletedAt: m.deletedAt ?? null }); },
      async getMessage(id, tenantId) {
        const m = d.messages.get(id);
        if (!m) return null;
        if (tenantId !== undefined && m.tenantId !== tenantId) return null;
        return m;
      },
      async softDeleteMessage(id, tenantId, at) {
        const m = d.messages.get(id);
        if (!m || m.tenantId !== tenantId) return false;
        if (!m.deletedAt) d.messages.set(id, { ...m, deletedAt: at });
        return true;
      },
      async listMessages(principalId, tenantId) {
        return [...d.messages.values()]
          .filter((m) => !m.deletedAt && m.principalId === principalId && m.tenantId === tenantId)
          .sort((a, b) => a.seq - b.seq);
      },
      async listMessagesPage(tenantId, query) {
        let list = [...d.messages.values()].filter((m) =>
          !m.deletedAt && m.tenantId === tenantId &&
          (query.principalId === undefined || m.principalId === query.principalId) &&
          (query.questionId === undefined || m.questionId === query.questionId) &&
          (query.role === undefined || m.role === query.role) &&
          (query.cardType === undefined || m.cardType === query.cardType) &&
          (query.afterSeq === undefined || m.seq > query.afterSeq) &&
          (query.beforeSeq === undefined || m.seq < query.beforeSeq),
        );
        list.sort((a, b) => (query.order === 'asc' ? a.seq - b.seq : b.seq - a.seq));
        const page = list.slice(0, query.limit + 1);
        const hasMore = page.length > query.limit;
        const items = page.slice(0, query.limit);
        if (query.order === 'desc') items.reverse();
        return { items, hasMore };
      },
      async getMaxEventSeq(tenantId) {
        let max = 0;
        for (const e of d.events) if (e.tenantId === tenantId && e.seq > max) max = e.seq;
        return max;
      },
      async getLastHumanMessageSeqByQuestions(tenantId, questionIds) {
        const out = new Map<string, number>();
        if (!questionIds.length) return out;
        const ids = new Set(questionIds);
        for (const m of d.messages.values()) {
          if (m.deletedAt || m.tenantId !== tenantId || m.role !== 'human' || !m.questionId) continue;
          if (!ids.has(m.questionId)) continue;
          const prev = out.get(m.questionId);
          if (prev === undefined || m.seq > prev) out.set(m.questionId, m.seq);
        }
        return out;
      },
      async getQuestionMessageStats(tenantId, questionIds) {
        const out = new Map<string, {
          messageCount: number; lastMessageSeq: number | null;
          lastMessageAt: Date | null; lastMessagePreview: string | null;
        }>();
        if (!questionIds.length) return out;
        const ids = new Set(questionIds);
        for (const m of d.messages.values()) {
          if (m.deletedAt || m.tenantId !== tenantId || !m.questionId || !ids.has(m.questionId)) continue;
          const prev = out.get(m.questionId);
          const content = (m.content || {}) as Record<string, unknown>;
          const rawText = typeof content.summary === 'string' && content.summary
            ? content.summary
            : typeof content.text === 'string' ? content.text : '';
          if (!prev) {
            out.set(m.questionId, {
              messageCount: 1,
              lastMessageSeq: m.seq,
              lastMessageAt: m.createdAt,
              lastMessagePreview: rawText ? rawText.replace(/\s+/g, ' ').slice(0, 120) : null,
            });
          } else {
            prev.messageCount += 1;
            if (prev.lastMessageSeq === null || m.seq > prev.lastMessageSeq) {
              prev.lastMessageSeq = m.seq;
              prev.lastMessageAt = m.createdAt;
              prev.lastMessagePreview = rawText ? rawText.replace(/\s+/g, ' ').slice(0, 120) : null;
            }
          }
        }
        return out;
      },
      async deleteEventsBefore(cutoff) {
        const before = d.events.length;
        d.events = d.events.filter((e) => e.occurredAt.getTime() >= cutoff.getTime());
        return before - d.events.length;
      },
      async deleteAuditsBefore(cutoff) {
        const before = d.audits.length;
        d.audits = d.audits.filter((a) => (a.createdAt?.getTime?.() ?? 0) >= cutoff.getTime());
        return before - d.audits.length;
      },
      async deleteIdempotencyBefore(cutoff) {
        let removed = 0;
        for (const [k, r] of d.idempotency) {
          if (r.expiresAt.getTime() < cutoff.getTime()) { d.idempotency.delete(k); removed++; }
        }
        return removed;
      },
      async getLastAuditHash() { return d.audits.at(-1)?.rowHash ?? null; },
      async insertAudit(a) { d.audits.push(a); },
    } as Tx;
    // 只有写方法才把事务标记为脏（读方法不触发落盘）；Proxy 仅包一层转发，开销可忽略
    return new Proxy(tx, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value === 'function' && MUTATING_TX_METHODS.has(String(prop))) {
          const fn = value as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            markDirty();
            return fn.apply(target, args);
          };
        }
        return value;
      },
    });
  }
}

export function uuid(): string {
  return randomUUID();
}
