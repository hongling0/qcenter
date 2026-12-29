/** 审计与事件中的行为标签：由凭证类型派生（会话 / API Key / 系统），不代表主体类型 */
export type ActorLabel = 'human' | 'agent' | 'system';

export type QuestionStatus =
  | 'draft'
  | 'assigned'
  | 'validating'
  | 'needs_clarification'
  | 'completed'
  | 'expired'
  | 'cancelled';

export type DeliveryStatus = 'pending' | 'delivered' | 'failed';
export type ExecutionStatus = 'pending' | 'leased' | 'in_progress' | 'released' | 'expired' | 'done';
export type CardType = 'question_card' | 'clarify_card' | 'conclusion_card' | 'system_notice' | 'reply_bubble';
export type EventType =
  | 'question.created'
  | 'question.assigned'
  | 'question.reopened'
  | 'question.reactivated'
  | 'question.reassigned'
  | 'question.deleted'
  | 'question.ended'
  | 'question.delivered'
  | 'question.opened'
  | 'question.clarify'
  | 'question.message'
  | 'message.deleted'
  | 'response.submitted'
  | 'conclusion.generated'
  | 'conclusion.validated'
  | 'question.completed'
  | 'question.reasked'
  | 'question.accepted'
  | 'question.expired'
  | 'question.cancelled';

/** 结束原因：发布者认可关闭 / 手动结束 / 取消 */
export type QuestionCloseReason = 'accepted' | 'manual_end' | 'cancelled';

export interface Principal {
  id: string;
  tenantId: string;
  name: string;
  ownerId: string | null;
  scopes: string[];
  capabilities: Array<{ question_type: string; schema_version: string }>;
  callbackUrl: string | null;
  confidenceThreshold: number | null;
  requireHumanApproval: boolean;
  status: string;
  credentialsHash: string | null;
}

/** 登录账号：凭证与资料；权限与任务归属仍走 Principal（account.principalId） */
export interface Account {
  id: string;
  tenantId: string;
  principalId: string;
  username: string;
  displayName: string;
  /** scrypt 哈希：scrypt$salt$hash */
  passwordHash: string;
  status: 'active' | 'disabled';
  /** 会话版本：退出登录 / 修改密码时 +1，使旧 JWT 立即失效 */
  tokenVersion: number;
  createdAt: Date;
  lastLoginAt: Date | null;
  /** 删除标记：被管理员删除后不可登录、不再出现在帐号中心，用户名可重新注册 */
  deletedAt?: Date | null;
}

export interface TemplateVersion {
  id: string;
  templateId: string;
  version: number;
  type: 'choice' | 'text' | 'structured_json';
  title: string;
  schema: Record<string, unknown>;
  options: Record<string, unknown> | null;
  validation: Record<string, unknown>;
}

export interface Question {
  id: string;
  tenantId: string;
  templateId: string;
  templateVersionId: string;
  snapshot: { title: string; type: string; options?: unknown; rules?: unknown };
  status: QuestionStatus;
  payload: Record<string, unknown>;
  priority: number;
  dueAt: Date | null;
  version: number;
  createdBy: string;
  supersededBy: string | null;
  /** 执行者/人工标记完成的时间与操作者（发布者操作接口） */
  completedAt: Date | null;
  completedBy: string | null;
  /** 发布者认可关闭的时间、操作者与备注 */
  acceptedAt: Date | null;
  acceptedBy: string | null;
  acceptedNote: string | null;
  /** 正交于流程状态的“结束”标记：任何状态都可结束，重开时清空并回到原流程状态 */
  endedAt: Date | null;
  /** 结束原因；endedAt 非空时用于区分「认可关闭」与「手动结束/取消」 */
  closeReason: QuestionCloseReason | null;
  deletedAt: Date | null;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Assignment {
  id: string;
  tenantId: string;
  questionId: string;
  principalId: string;
  channel: string;
  deliveryStatus: DeliveryStatus;
  executionStatus: ExecutionStatus;
  isCurrent: boolean;
  channelRef: string | null;
  leaseOwner: string | null;
  leaseToken: string | null;
  fencingToken: number;
  leaseUntil: Date | null;
  leaseCount: number;
  attemptNo: number;
  idempotencyKey: string | null;
  deliveredAt?: Date | null;
  openedAt?: Date | null;
  releasedAt?: Date | null;
  createdAt: Date;
}

export interface ResponseRecord {
  id: string;
  tenantId: string;
  questionId: string;
  assignmentId: string | null;
  principalId: string;
  schemaVersion: string | null;
  raw: unknown;
  normalized: Record<string, unknown> | null;
  rawHash: string;
  normalizedHash: string | null;
  confidence: number | null;
  evidence: unknown[];
  validation: Record<string, unknown> | null;
  modelVersion: string | null;
  promptVersion: string | null;
  toolCalls: unknown[] | null;
  traceId: string;
  idempotencyKey: string;
  createdAt: Date;
}

export interface Conclusion {
  id: string;
  tenantId: string;
  questionId: string;
  responseId: string | null;
  answer: Record<string, unknown>;
  verdict: 'pass' | 'fail' | 'needs_clarification';
  summary: string | null;
  evidence: unknown[];
  confidence: number;
  reviewStatus: 'auto_validated' | 'human_review';
  reviewerId: string | null;
  modelVersion: string | null;
  policyVersion: string;
  isCurrent: boolean;
  createdAt: Date;
}

export interface ReviewTask {
  id: string;
  tenantId: string;
  questionId: string;
  responseId: string | null;
  reason: string;
  status: 'pending' | 'approved' | 'ended';
  assigneeId: string | null;
  createdAt: Date;
}

export interface DomainEvent {
  seq: number;
  eventId: string;
  tenantId: string;
  eventType: EventType;
  aggregateId: string;
  version: number;
  principalId: string | null;
  traceId: string | null;
  payload: Record<string, unknown>;
  occurredAt: Date;
}

export interface MessageProjection {
  id: string;
  tenantId: string;
  principalId: string;
  questionId: string | null;
  eventId: string;
  seq: number;
  cardType: CardType;
  role: string;
  content: Record<string, unknown>;
  /** 软删除：单条消息从消息流/上下文中移除，事件与审计记录仍保留 */
  deletedAt: Date | null;
  createdAt: Date;
}

export interface IdempotencyRecord {
  tenantId: string;
  principalId: string;
  operation: string;
  key: string;
  requestHash: string;
  status: 'in_progress' | 'completed' | 'failed';
  responseCode: number | null;
  responseBody: unknown;
  expiresAt: Date;
}

export interface OutboxRecord {
  id: string;
  eventId: string;
  tenantId: string;
  target: string;
  destination: string | null;
  payload: Record<string, unknown>;
  status: 'pending' | 'inflight' | 'published' | 'dead';
  attempts: number;
  nextRetryAt: Date;
  publishedAt?: Date | null;
  lastError: string | null;
}

export interface AuditRecord {
  tenantId: string;
  actorType: ActorLabel;
  actorId: string | null;
  action: string;
  aggregateId: string | null;
  traceId: string;
  requestHash: string | null;
  prevHash: string | null;
  rowHash: string;
  createdAt: Date;
}
