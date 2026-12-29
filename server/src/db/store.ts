import type {
  Account, Assignment, AuditRecord, Conclusion, DomainEvent, IdempotencyRecord,
  MessageProjection, OutboxRecord, Principal, Question, ResponseRecord,
  ReviewTask, TemplateVersion,
} from '../types.js';

export interface Tx {
  getPrincipal(id: string): Promise<Principal | null>;
  getPrincipalByCredential(hash: string): Promise<Principal | null>;
  insertPrincipal(p: Principal): Promise<void>;
  updatePrincipal(
    id: string,
    tenantId: string,
    patch: Partial<Pick<Principal, 'name' | 'status' | 'credentialsHash' | 'callbackUrl' | 'scopes' | 'capabilities'>>,
  ): Promise<Principal | null>;
  listPrincipals(tenantId: string): Promise<Principal[]>;

  getAccount(id: string): Promise<Account | null>;
  getAccountByUsername(username: string): Promise<Account | null>;
  insertAccount(a: Account): Promise<void>;
  updateAccount(
    id: string,
    patch: Partial<Pick<Account, 'displayName' | 'passwordHash' | 'status' | 'tokenVersion' | 'lastLoginAt' | 'deletedAt'>>,
  ): Promise<Account | null>;
  listAccounts(tenantId: string): Promise<Account[]>;
  /** 跨租户列出全部账号（帐号中心管理用） */
  listAllAccounts(): Promise<Account[]>;
  /** 确保租户存在（Postgres 需要满足外键；memory 为空操作） */
  ensureTenant(id: string, name: string): Promise<void>;

  getTemplateVersion(id: string): Promise<TemplateVersion | null>;
  insertTemplateVersion(t: TemplateVersion): Promise<void>;
  listTemplateVersions(tenantId: string): Promise<TemplateVersion[]>;

  getQuestion(id: string, tenantId?: string): Promise<Question | null>;
  listQuestions(tenantId: string, filter?: { status?: string; createdBy?: string; ids?: string[] }): Promise<Question[]>;
  insertQuestion(q: Question): Promise<void>;
  updateQuestion(
    id: string,
    tenantId: string,
    patch: Partial<Pick<Question,
      'supersededBy' | 'completedAt' | 'completedBy' |
      'acceptedAt' | 'acceptedBy' | 'acceptedNote' | 'closeReason'>>,
  ): Promise<Question | null>;
  /** 以版本号 CAS 设置/清除“结束”标记，返回新版本的问题 */
  setQuestionEnded(id: string, tenantId: string, endedAt: Date | null, expectedVersion: number): Promise<Question | null>;
  /** 发布者认可关闭：仅当 status=completed 且 ended_at IS NULL 时按版本号 CAS 写入结束与认可信息 */
  acceptQuestion(
    id: string,
    tenantId: string,
    meta: {
      endedAt: Date;
      acceptedAt: Date;
      acceptedBy: string;
      acceptedNote: string | null;
      closeReason: Question['closeReason'];
    },
    expectedVersion: number,
  ): Promise<Question | null>;
  softDeleteQuestion(id: string, tenantId: string, at: Date): Promise<Question | null>;
  casQuestionStatus(
    id: string, tenantId: string, from: Question['status'],
    expectedVersion: number, to: Question['status'],
  ): Promise<Question | null>;

  /** forUpdate=true 时在 Postgres 上加行锁（SELECT ... FOR UPDATE）；memory 事务本身串行无需加锁 */
  getAssignment(id: string, tenantId?: string, forUpdate?: boolean): Promise<Assignment | null>;
  getCurrentAssignment(questionId: string, tenantId?: string): Promise<Assignment | null>;
  insertAssignment(a: Assignment): Promise<void>;
  updateAssignment(id: string, patch: Partial<Assignment>): Promise<Assignment | null>;
  listAssignments(filter: {
    tenantId?: string; principalId?: string; principalIds?: string[]; executionStatus?: string;
    questionId?: string; includeInactive?: boolean; leasedBefore?: Date;
  }): Promise<Assignment[]>;

  insertResponse(r: ResponseRecord): Promise<void>;
  listResponses(questionId: string, tenantId: string): Promise<ResponseRecord[]>;

  insertConclusion(c: Conclusion): Promise<void>;
  getConclusion(questionId: string, tenantId?: string): Promise<Conclusion | null>;

  insertReviewTask(t: ReviewTask): Promise<void>;
  getReviewTask(id: string, tenantId?: string): Promise<ReviewTask | null>;
  listReviewTasks(tenantId: string, status?: string): Promise<ReviewTask[]>;
  updateReviewTask(id: string, patch: Partial<ReviewTask>): Promise<void>;

  getIdempotency(
    tenantId: string, principalId: string, operation: string, key: string,
  ): Promise<IdempotencyRecord | null>;
  insertIdempotency(r: IdempotencyRecord): Promise<void>;
  updateIdempotency(
    tenantId: string, principalId: string, operation: string, key: string,
    status: IdempotencyRecord['status'], responseCode: number | null, responseBody: unknown,
  ): Promise<void>;

  appendEvent(e: Omit<DomainEvent, 'seq' | 'occurredAt'>): Promise<DomainEvent>;
  listEventsAfter(tenantId: string, afterSeq: number, principalId?: string): Promise<DomainEvent[]>;
  insertOutbox(o: OutboxRecord): Promise<void>;
  listOutboxPending(limit: number): Promise<OutboxRecord[]>;
  updateOutbox(id: string, patch: Partial<OutboxRecord>): Promise<void>;
  /** 直接删除 outbox 行（sse 目标不落库 / 已完成的 webhook 行即时清理） */
  deleteOutbox(id: string): Promise<void>;
  /** 清理已发布/死信且早于 cutoff 的 outbox 行 */
  deleteOutboxBefore(cutoff: Date): Promise<number>;

  insertMessage(m: MessageProjection): Promise<void>;
  getMessage(id: string, tenantId?: string): Promise<MessageProjection | null>;
  softDeleteMessage(id: string, tenantId: string, at: Date): Promise<boolean>;
  listMessages(principalId: string, tenantId: string): Promise<MessageProjection[]>;
  /**
   * 消息流分页查询：按位置（seq 游标）+ 数量（limit）取数，避免一次性加载全量消息。
   * order='asc' 取 seq > after_seq 的最早 limit 条；order='desc' 取 seq < before_seq 的最新 limit 条。
   * 返回 items 始终按 seq 升序（聊天展示顺序），hasMore 表示该方向上是否还有更多。
   */
  listMessagesPage(
    tenantId: string,
    query: {
      principalId?: string;
      questionId?: string;
      afterSeq?: number;
      beforeSeq?: number;
      role?: string;
      cardType?: string;
      limit: number;
      order: 'asc' | 'desc';
    },
  ): Promise<{ items: MessageProjection[]; hasMore: boolean }>;
  /** 租户当前最大事件序号（用于 SSE 断点续传基线） */
  getMaxEventSeq(tenantId: string): Promise<number>;
  /** 批量取每个问题最后一条人类消息的 seq（Agent 轮询列表用，避免逐条 N+1 查询） */
  getLastHumanMessageSeqByQuestions(tenantId: string, questionIds: string[]): Promise<Map<string, number>>;
  /** 批量取每个任务的消息统计（发布者任务列表用：条数、最后一条 seq/时间/摘要） */
  getQuestionMessageStats(tenantId: string, questionIds: string[]): Promise<Map<string, QuestionMessageStats>>;
  /** 保留策略：清理早于 cutoff 的过期数据，返回删除条数 */
  deleteEventsBefore(cutoff: Date): Promise<number>;
  deleteAuditsBefore(cutoff: Date): Promise<number>;
  deleteIdempotencyBefore(cutoff: Date): Promise<number>;
  getLastAuditHash(): Promise<string | null>;
  insertAudit(a: AuditRecord): Promise<void>;
}

export interface QuestionMessageStats {
  messageCount: number;
  lastMessageSeq: number | null;
  lastMessageAt: Date | null;
  lastMessagePreview: string | null;
}

export interface StoreStats {
  driver: string;
  [key: string]: unknown;
}

export interface Store {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** 等待挂起的落盘（有持久化的实现提供；进程退出前调用） */
  flush?(): Promise<void>;
  /** 运行观测指标（/api/admin/metrics 使用） */
  stats?(): Promise<StoreStats> | StoreStats;
}

export interface IdempotencyScope {
  tenantId: string;
  principalId: string;
  operation: string;
  key: string;
}
