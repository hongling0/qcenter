import pg from 'pg';
import { config } from '../config.js';
import { errors } from '../errors.js';
import type {
  Account, Assignment, AuditRecord, Conclusion, DomainEvent, IdempotencyRecord,
  MessageProjection, OutboxRecord, Principal, Question, ResponseRecord,
  ReviewTask, TemplateVersion,
} from '../types.js';
import type { Store, StoreStats, Tx } from './store.js';

const { Pool } = pg;

type Row = Record<string, any>;
const num = (v: unknown): number => Number(v);
const date = (v: unknown): Date => v instanceof Date ? v : new Date(String(v));
const json = (v: unknown): any => typeof v === 'string' ? JSON.parse(v) : v;

function mapPrincipal(r: Row): Principal {
  return {
    id: r.id, tenantId: r.tenant_id, name: r.name,
    ownerId: r.owner_id, scopes: json(r.scopes), capabilities: json(r.capabilities),
    callbackUrl: r.callback_url, confidenceThreshold: r.confidence_threshold == null ? null : num(r.confidence_threshold),
    requireHumanApproval: r.require_human_approval, status: r.status, credentialsHash: r.credentials_hash,
  };
}
function mapAccount(r: Row): Account {
  return {
    id: r.id, tenantId: r.tenant_id, principalId: r.principal_id,
    username: r.username, displayName: r.display_name, passwordHash: r.password_hash,
    status: r.status, tokenVersion: num(r.token_version),
    createdAt: date(r.created_at), lastLoginAt: r.last_login_at ? date(r.last_login_at) : null,
    deletedAt: r.deleted_at ? date(r.deleted_at) : null,
  };
}
function mapTemplate(r: Row): TemplateVersion {
  return {
    id: r.id, templateId: r.template_id, version: num(r.version), type: r.type,
    title: r.title, schema: json(r.schema), options: r.options ? json(r.options) : null,
    validation: json(r.validation),
  };
}
function mapQuestion(r: Row): Question {
  return {
    id: r.id, tenantId: r.tenant_id, templateId: r.template_id, templateVersionId: r.template_version_id,
    snapshot: json(r.snapshot), status: r.status, payload: json(r.payload), priority: num(r.priority),
    dueAt: r.due_at ? date(r.due_at) : null, version: num(r.version), createdBy: r.created_by,
    supersededBy: r.superseded_by,
    completedAt: r.completed_at ? date(r.completed_at) : null,
    completedBy: r.completed_by ?? null,
    acceptedAt: r.accepted_at ? date(r.accepted_at) : null,
    acceptedBy: r.accepted_by ?? null,
    acceptedNote: r.accepted_note ?? null,
    endedAt: r.ended_at ? date(r.ended_at) : null,
    closeReason: r.close_reason ?? null,
    deletedAt: r.deleted_at ? date(r.deleted_at) : null,
    traceId: r.trace_id, createdAt: date(r.created_at), updatedAt: date(r.updated_at),
  };
}
function mapAssignment(r: Row): Assignment {
  return {
    id: r.id, tenantId: r.tenant_id, questionId: r.question_id, principalId: r.principal_id,
    channel: r.channel, deliveryStatus: r.delivery_status, executionStatus: r.execution_status,
    isCurrent: r.is_current, channelRef: r.channel_ref, leaseOwner: r.lease_owner,
    leaseToken: r.lease_token, fencingToken: num(r.fencing_token),
    leaseUntil: r.lease_until ? date(r.lease_until) : null, leaseCount: num(r.lease_count),
    attemptNo: num(r.attempt_no), idempotencyKey: r.idempotency_key,
    deliveredAt: r.delivered_at ? date(r.delivered_at) : null,
    openedAt: r.opened_at ? date(r.opened_at) : null,
    releasedAt: r.released_at ? date(r.released_at) : null,
    createdAt: date(r.created_at),
  };
}
function mapResponse(r: Row): ResponseRecord {
  return {
    id: r.id, tenantId: r.tenant_id, questionId: r.question_id, assignmentId: r.assignment_id,
    principalId: r.principal_id, schemaVersion: r.schema_version, raw: json(r.raw),
    normalized: r.normalized ? json(r.normalized) : null, rawHash: r.raw_hash,
    normalizedHash: r.normalized_hash, confidence: r.confidence == null ? null : num(r.confidence),
    evidence: json(r.evidence), validation: r.validation ? json(r.validation) : null,
    modelVersion: r.model_version, promptVersion: r.prompt_version,
    toolCalls: r.tool_calls ? json(r.tool_calls) : null, traceId: r.trace_id,
    idempotencyKey: r.idempotency_key, createdAt: date(r.created_at),
  };
}
function mapConclusion(r: Row): Conclusion {
  return {
    id: r.id, tenantId: r.tenant_id, questionId: r.question_id, responseId: r.response_id,
    answer: json(r.answer), verdict: r.verdict, summary: r.summary, evidence: json(r.evidence),
    confidence: num(r.confidence), reviewStatus: r.review_status, reviewerId: r.reviewer_id,
    modelVersion: r.model_version, policyVersion: r.policy_version, isCurrent: r.is_current,
    createdAt: date(r.created_at),
  };
}
function mapReviewTask(r: Row): ReviewTask {
  return {
    id: r.id, tenantId: r.tenant_id, questionId: r.question_id, responseId: r.response_id,
    reason: r.reason, status: r.status, assigneeId: r.assignee_id, createdAt: date(r.created_at),
  };
}
function mapEvent(r: Row): DomainEvent {
  return {
    seq: num(r.seq), eventId: r.event_id, tenantId: r.tenant_id, eventType: r.event_type,
    aggregateId: r.aggregate_id, version: num(r.version), principalId: r.principal_id,
    traceId: r.trace_id, payload: json(r.payload), occurredAt: date(r.occurred_at),
  };
}
function mapMessage(r: Row): MessageProjection {
  return {
    id: r.id, tenantId: r.tenant_id, principalId: r.principal_id, questionId: r.question_id,
    eventId: r.event_id, seq: num(r.seq), cardType: r.card_type, role: r.role,
    content: json(r.content), deletedAt: r.deleted_at ? date(r.deleted_at) : null,
    createdAt: date(r.created_at),
  };
}
function mapOutbox(r: Row): OutboxRecord {
  return {
    id: r.id, eventId: r.event_id, tenantId: r.tenant_id, target: r.target,
    destination: r.destination, payload: json(r.payload), status: r.status,
    attempts: num(r.attempts), nextRetryAt: date(r.next_retry_at),
    publishedAt: r.published_at ? date(r.published_at) : null,
    lastError: r.last_error,
  };
}

export class PostgresStore implements Store {
  readonly pool: pg.Pool;

  constructor(connectionString = config.databaseUrl) {
    this.pool = new Pool({ connectionString });
  }

  async close() { await this.pool.end(); }

  async stats(): Promise<StoreStats> {
    const r = (await this.pool.query(`SELECT
      (SELECT count(*) FROM accounts WHERE deleted_at IS NULL) AS accounts,
      (SELECT count(*) FROM principals) AS principals,
      (SELECT count(*) FROM questions) AS questions,
      (SELECT count(*) FROM assignments) AS assignments,
      (SELECT count(*) FROM events) AS events,
      (SELECT count(*) FROM messages) AS messages,
      (SELECT count(*) FROM outbox) AS outbox,
      (SELECT count(*) FROM idempotency_keys) AS idempotency`)).rows[0] ?? {};
    return {
      driver: 'postgres',
      accounts: Number(r.accounts ?? 0),
      principals: Number(r.principals ?? 0),
      questions: Number(r.questions ?? 0),
      assignments: Number(r.assignments ?? 0),
      events: Number(r.events ?? 0),
      messages: Number(r.messages ?? 0),
      outbox: Number(r.outbox ?? 0),
      idempotency: Number(r.idempotency ?? 0),
      pool: {
        total: this.pool.totalCount,
        idle: this.pool.idleCount,
        waiting: this.pool.waitingCount,
      },
    };
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(this.makeTx(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private makeTx(c: pg.PoolClient): Tx {
    const q = async (sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows;
    const one = async (sql: string, params: unknown[] = []) => (await q(sql, params))[0] ?? null;

    return {
      async getPrincipal(id) {
        const r = await one('SELECT * FROM principals WHERE id=$1', [id]);
        return r ? mapPrincipal(r) : null;
      },
      async getPrincipalByCredential(hash) {
        const r = await one('SELECT * FROM principals WHERE credentials_hash=$1 LIMIT 1', [hash]);
        return r ? mapPrincipal(r) : null;
      },
      async insertPrincipal(p) {
        await q(`INSERT INTO principals (id,tenant_id,name,owner_id,scopes,capabilities,callback_url,
          confidence_threshold,require_human_approval,status,credentials_hash)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [
          p.id, p.tenantId, p.name, p.ownerId, JSON.stringify(p.scopes),
          JSON.stringify(p.capabilities), p.callbackUrl, p.confidenceThreshold,
          p.requireHumanApproval, p.status, p.credentialsHash,
        ]);
      },
      async listPrincipals(tenantId) {
        return (await q('SELECT * FROM principals WHERE tenant_id=$1', [tenantId])).map(mapPrincipal);
      },
      async updatePrincipal(id, tenantId, patch) {
        const sets: string[] = [];
        const params: unknown[] = [id, tenantId];
        const set = (col: string, value: unknown) => { params.push(value); sets.push(`${col}=$${params.length}`); };
        if (patch.name !== undefined) set('name', patch.name);
        if (patch.status !== undefined) set('status', patch.status);
        if (patch.credentialsHash !== undefined) set('credentials_hash', patch.credentialsHash);
        if (patch.callbackUrl !== undefined) set('callback_url', patch.callbackUrl);
        if (patch.scopes !== undefined) set('scopes', JSON.stringify(patch.scopes));
        if (patch.capabilities !== undefined) set('capabilities', JSON.stringify(patch.capabilities));
        if (!sets.length) {
          const r = await one('SELECT * FROM principals WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
          return r ? mapPrincipal(r) : null;
        }
        const r = await one(`UPDATE principals SET ${sets.join(',')} WHERE id=$1 AND tenant_id=$2 RETURNING *`, params);
        return r ? mapPrincipal(r) : null;
      },

      async getAccount(id) {
        const r = await one('SELECT * FROM accounts WHERE id=$1', [id]);
        return r ? mapAccount(r) : null;
      },
      async getAccountByUsername(username) {
        const r = await one('SELECT * FROM accounts WHERE username=$1 AND deleted_at IS NULL', [username]);
        return r ? mapAccount(r) : null;
      },
      async insertAccount(a) {
        await q(`INSERT INTO accounts (id,tenant_id,principal_id,username,display_name,password_hash,status,token_version,created_at,last_login_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
          a.id, a.tenantId, a.principalId, a.username, a.displayName, a.passwordHash,
          a.status, a.tokenVersion, a.createdAt, a.lastLoginAt,
        ]);
      },
      async updateAccount(id, patch) {
        const sets: string[] = [];
        const params: unknown[] = [id];
        const set = (col: string, value: unknown) => { params.push(value); sets.push(`${col}=$${params.length}`); };
        if (patch.displayName !== undefined) set('display_name', patch.displayName);
        if (patch.passwordHash !== undefined) set('password_hash', patch.passwordHash);
        if (patch.status !== undefined) set('status', patch.status);
        if (patch.tokenVersion !== undefined) set('token_version', patch.tokenVersion);
        if (patch.lastLoginAt !== undefined) set('last_login_at', patch.lastLoginAt);
        if (patch.deletedAt !== undefined) set('deleted_at', patch.deletedAt);
        if (!sets.length) {
          const r = await one('SELECT * FROM accounts WHERE id=$1', [id]);
          return r ? mapAccount(r) : null;
        }
        const r = await one(`UPDATE accounts SET ${sets.join(',')} WHERE id=$1 RETURNING *`, params);
        return r ? mapAccount(r) : null;
      },
      async listAccounts(tenantId) {
        return (await q('SELECT * FROM accounts WHERE tenant_id=$1', [tenantId])).map(mapAccount);
      },
      async listAllAccounts() {
        return (await q('SELECT * FROM accounts WHERE deleted_at IS NULL ORDER BY created_at DESC')).map(mapAccount);
      },
      async ensureTenant(id, name) {
        await q(`INSERT INTO tenants (id,name,status) VALUES ($1,$2,'active') ON CONFLICT (id) DO NOTHING`, [id, name]);
      },

      async getTemplateVersion(id) {
        const r = await one('SELECT * FROM question_template_versions WHERE id=$1', [id]);
        return r ? mapTemplate(r) : null;
      },
      async insertTemplateVersion(t) {
        await q(`INSERT INTO question_template_versions
          (id,template_id,version,type,title,schema,options,validation)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
          t.id, t.templateId, t.version, t.type, t.title, JSON.stringify(t.schema),
          t.options ? JSON.stringify(t.options) : null, JSON.stringify(t.validation),
        ]);
      },
      async listTemplateVersions(tenantId) {
        return (await q(`SELECT tv.* FROM question_template_versions tv
          JOIN question_templates t ON t.id = tv.template_id WHERE t.tenant_id=$1`, [tenantId])).map(mapTemplate);
      },

      async getQuestion(id, tenantId) {
        const r = tenantId
          ? await one('SELECT * FROM questions WHERE id=$1 AND tenant_id=$2', [id, tenantId])
          : await one('SELECT * FROM questions WHERE id=$1', [id]);
        return r ? mapQuestion(r) : null;
      },
      async listQuestions(tenantId, filter) {
        const where = ['tenant_id=$1', 'deleted_at IS NULL'];
        const params: unknown[] = [tenantId];
        if (filter?.status) { params.push(filter.status); where.push(`status=$${params.length}`); }
        if (filter?.createdBy) { params.push(filter.createdBy); where.push(`created_by=$${params.length}`); }
        if (filter?.ids) { params.push(filter.ids); where.push(`id=ANY($${params.length}::uuid[])`); }
        return (await q(`SELECT * FROM questions WHERE ${where.join(' AND ')} ORDER BY updated_at DESC`, params)).map(mapQuestion);
      },
      async insertQuestion(x) {
        await q(`INSERT INTO questions (id,tenant_id,template_id,template_version_id,snapshot,status,payload,
          priority,due_at,version,created_by,superseded_by,completed_at,completed_by,accepted_at,accepted_by,
          accepted_note,ended_at,close_reason,trace_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`, [
          x.id, x.tenantId, x.templateId, x.templateVersionId, JSON.stringify(x.snapshot), x.status,
          JSON.stringify(x.payload), x.priority, x.dueAt, x.version, x.createdBy, x.supersededBy,
          x.completedAt, x.completedBy, x.acceptedAt, x.acceptedBy, x.acceptedNote,
          x.endedAt, x.closeReason, x.traceId,
        ]);
      },
      async updateQuestion(id, tenantId, patch) {
        const cols: Record<string, string> = {
          supersededBy: 'superseded_by',
          completedAt: 'completed_at', completedBy: 'completed_by',
          acceptedAt: 'accepted_at', acceptedBy: 'accepted_by', acceptedNote: 'accepted_note',
          closeReason: 'close_reason',
        };
        const sets: string[] = [];
        const params: unknown[] = [id, tenantId];
        for (const [k, v] of Object.entries(patch)) {
          if (cols[k]) {
            params.push(v);
            sets.push(`${cols[k]}=$${params.length}`);
          }
        }
        if (!sets.length) {
          const r = await one('SELECT * FROM questions WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
          return r ? mapQuestion(r) : null;
        }
        const r = await one(`UPDATE questions SET ${sets.join(',')}, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`, params);
        return r ? mapQuestion(r) : null;
      },
      async setQuestionEnded(id, tenantId, endedAt, expectedVersion) {
        const r = await one(`UPDATE questions SET ended_at=$3, version=version+1, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 AND version=$4 RETURNING *`,
          [id, tenantId, endedAt, expectedVersion]);
        return r ? mapQuestion(r) : null;
      },
      async acceptQuestion(id, tenantId, meta, expectedVersion) {
        const r = await one(`UPDATE questions SET ended_at=$3, accepted_at=$4, accepted_by=$5,
          accepted_note=$6, close_reason=$7, version=version+1, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 AND version=$8 AND status='completed' AND ended_at IS NULL
          RETURNING *`,
          [id, tenantId, meta.endedAt, meta.acceptedAt, meta.acceptedBy,
            meta.acceptedNote, meta.closeReason, expectedVersion]);
        return r ? mapQuestion(r) : null;
      },
      async softDeleteQuestion(id, tenantId, at) {
        const r = await one(`UPDATE questions SET deleted_at=COALESCE(deleted_at, $3), updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`, [id, tenantId, at]);
        return r ? mapQuestion(r) : null;
      },
      async casQuestionStatus(id, tenantId, from, expectedVersion, to) {
        const r = await one(`UPDATE questions SET status=$3, version=version+1, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 AND status=$4 AND version=$5 RETURNING *`,
          [id, tenantId, to, from, expectedVersion]);
        return r ? mapQuestion(r) : null;
      },

      async getAssignment(id, tenantId, forUpdate = false) {
        const lock = forUpdate ? ' FOR UPDATE' : '';
        const r = tenantId
          ? await one(`SELECT * FROM assignments WHERE id=$1 AND tenant_id=$2${lock}`, [id, tenantId])
          : await one(`SELECT * FROM assignments WHERE id=$1${lock}`, [id]);
        return r ? mapAssignment(r) : null;
      },
      async getCurrentAssignment(questionId, tenantId) {
        const r = tenantId
          ? await one('SELECT * FROM assignments WHERE question_id=$1 AND is_current=true AND tenant_id=$2', [questionId, tenantId])
          : await one('SELECT * FROM assignments WHERE question_id=$1 AND is_current=true', [questionId]);
        return r ? mapAssignment(r) : null;
      },
      async insertAssignment(a) {
        await q(`INSERT INTO assignments (id,tenant_id,question_id,principal_id,channel,delivery_status,
          execution_status,is_current,lease_owner,lease_token,fencing_token,lease_until,lease_count,
          attempt_no,idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [
          a.id, a.tenantId, a.questionId, a.principalId, a.channel, a.deliveryStatus,
          a.executionStatus, a.isCurrent, a.leaseOwner, a.leaseToken, a.fencingToken,
          a.leaseUntil, a.leaseCount, a.attemptNo, a.idempotencyKey,
        ]);
      },
      async updateAssignment(id, patch) {
        const cols: Record<string, string> = {
          deliveryStatus: 'delivery_status', executionStatus: 'execution_status', isCurrent: 'is_current',
          channelRef: 'channel_ref', leaseOwner: 'lease_owner', leaseToken: 'lease_token',
          fencingToken: 'fencing_token', leaseUntil: 'lease_until', leaseCount: 'lease_count',
          deliveredAt: 'delivered_at', openedAt: 'opened_at', releasedAt: 'released_at',
        };
        const sets: string[] = [];
        const params: unknown[] = [id];
        for (const [k, v] of Object.entries(patch)) {
          if (cols[k]) {
            params.push(v);
            sets.push(`${cols[k]}=$${params.length}`);
          }
        }
        if (!sets.length) return this.getAssignment(id);
        const r = await one(`UPDATE assignments SET ${sets.join(',')} WHERE id=$1 RETURNING *`, params);
        return r ? mapAssignment(r) : null;
      },
      async listAssignments(f) {
        const where: string[] = [];
        const params: unknown[] = [];
        const add = (col: string, v: unknown) => { params.push(v); where.push(`${col}=$${params.length}`); };
        if (f.tenantId) add('tenant_id', f.tenantId);
        if (f.principalId) add('principal_id', f.principalId);
        if (f.principalIds?.length) {
          params.push(f.principalIds);
          where.push(`principal_id = ANY($${params.length})`);
        }
        if (f.executionStatus) add('execution_status', f.executionStatus);
        if (f.questionId) add('question_id', f.questionId);
        if (!f.includeInactive) where.push('is_current=true');
        if (f.leasedBefore) {
          params.push(f.leasedBefore);
          where.push(`lease_until <= $${params.length}`);
        }
        return (await q(`SELECT * FROM assignments ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`, params)).map(mapAssignment);
      },

      async insertResponse(r) {
        await q(`INSERT INTO responses (id,tenant_id,question_id,assignment_id,principal_id,schema_version,raw,
          normalized,raw_hash,normalized_hash,confidence,evidence,validation,model_version,prompt_version,
          tool_calls,trace_id,idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`, [
          r.id, r.tenantId, r.questionId, r.assignmentId, r.principalId, r.schemaVersion,
          JSON.stringify(r.raw), r.normalized ? JSON.stringify(r.normalized) : null,
          r.rawHash, r.normalizedHash, r.confidence, JSON.stringify(r.evidence),
          r.validation ? JSON.stringify(r.validation) : null, r.modelVersion, r.promptVersion,
          r.toolCalls ? JSON.stringify(r.toolCalls) : null, r.traceId, r.idempotencyKey,
        ]);
      },
      async listResponses(questionId, tenantId) {
        return (await q('SELECT * FROM responses WHERE question_id=$1 AND tenant_id=$2 ORDER BY created_at',
          [questionId, tenantId])).map(mapResponse);
      },

      async insertConclusion(x) {
        await q('UPDATE conclusions SET is_current=false WHERE question_id=$1 AND is_current=true', [x.questionId]);
        await q(`INSERT INTO conclusions (id,tenant_id,question_id,response_id,answer,verdict,summary,evidence,
          confidence,review_status,reviewer_id,model_version,policy_version,is_current)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [
          x.id, x.tenantId, x.questionId, x.responseId, JSON.stringify(x.answer), x.verdict, x.summary,
          JSON.stringify(x.evidence), x.confidence, x.reviewStatus, x.reviewerId,
          x.modelVersion, x.policyVersion, x.isCurrent,
        ]);
      },
      async getConclusion(questionId, tenantId) {
        const r = tenantId
          ? await one('SELECT * FROM conclusions WHERE question_id=$1 AND is_current=true AND tenant_id=$2', [questionId, tenantId])
          : await one('SELECT * FROM conclusions WHERE question_id=$1 AND is_current=true', [questionId]);
        return r ? mapConclusion(r) : null;
      },

      async insertReviewTask(t) {
        await q(`INSERT INTO review_tasks (id,tenant_id,question_id,response_id,reason,status,assignee_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
          t.id, t.tenantId, t.questionId, t.responseId, t.reason, t.status, t.assigneeId,
        ]);
      },
      async getReviewTask(id, tenantId) {
        const r = tenantId
          ? await one('SELECT * FROM review_tasks WHERE id=$1 AND tenant_id=$2', [id, tenantId])
          : await one('SELECT * FROM review_tasks WHERE id=$1', [id]);
        return r ? mapReviewTask(r) : null;
      },
      async listReviewTasks(tenantId, status) {
        return (await q(status
          ? 'SELECT * FROM review_tasks WHERE tenant_id=$1 AND status=$2 ORDER BY created_at'
          : 'SELECT * FROM review_tasks WHERE tenant_id=$1 ORDER BY created_at',
          status ? [tenantId, status] : [tenantId])).map(mapReviewTask);
      },
      async updateReviewTask(id, patch) {
        const cols: Record<string, string> = { status: 'status', assigneeId: 'assignee_id', decisionNote: 'decision_note' };
        const sets: string[] = [];
        const params: unknown[] = [id];
        for (const [k, v] of Object.entries(patch)) {
          if (cols[k]) { params.push(v); sets.push(`${cols[k]}=$${params.length}`); }
        }
        if (sets.length) {
          params.push(new Date());
          sets.push(`decided_at=$${params.length}`);
          await q(`UPDATE review_tasks SET ${sets.join(',')} WHERE id=$1`, params);
        }
      },

      async getIdempotency(tenantId, principalId, operation, key) {
        const r = await one(`SELECT * FROM idempotency_keys
          WHERE tenant_id=$1 AND principal_id=$2 AND operation=$3 AND key=$4`,
          [tenantId, principalId, operation, key]);
        if (!r) return null;
        return {
          tenantId: r.tenant_id, principalId: r.principal_id, operation: r.operation, key: r.key,
          requestHash: r.request_hash, status: r.status, responseCode: r.response_code,
          responseBody: json(r.response_body), expiresAt: date(r.expires_at),
        };
      },
      async insertIdempotency(r) {
        await q(`INSERT INTO idempotency_keys (tenant_id,principal_id,operation,key,request_hash,status,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
          r.tenantId, r.principalId, r.operation, r.key, r.requestHash, r.status, r.expiresAt,
        ]);
      },
      async updateIdempotency(tenantId, principalId, operation, key, status, responseCode, responseBody) {
        await q(`UPDATE idempotency_keys SET status=$5, response_code=$6, response_body=$7
          WHERE tenant_id=$1 AND principal_id=$2 AND operation=$3 AND key=$4`, [
          tenantId, principalId, operation, key, status, responseCode,
          responseBody == null ? null : JSON.stringify(responseBody),
        ]);
      },

      async appendEvent(e) {
        const r = await one(`INSERT INTO event_log
          (event_id,tenant_id,event_type,aggregate_id,version,principal_id,trace_id,payload)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [
          e.eventId, e.tenantId, e.eventType, e.aggregateId, e.version,
          e.principalId, e.traceId, JSON.stringify(e.payload),
        ]);
        return mapEvent(r);
      },
      async listEventsAfter(tenantId, afterSeq, principalId) {
        const rows = principalId
          ? await q(`SELECT * FROM event_log WHERE tenant_id=$1 AND seq>$2
              AND (principal_id=$3 OR payload->>'inboxFor'=$3) ORDER BY seq`, [tenantId, afterSeq, principalId])
          : await q('SELECT * FROM event_log WHERE tenant_id=$1 AND seq>$2 ORDER BY seq', [tenantId, afterSeq]);
        return rows.map(mapEvent);
      },
      async insertOutbox(o) {
        await q(`INSERT INTO outbox (id,event_id,tenant_id,target,destination,payload,status,attempts,next_retry_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
          o.id, o.eventId, o.tenantId, o.target, o.destination, JSON.stringify(o.payload),
          o.status, o.attempts, o.nextRetryAt,
        ]);
      },
      async listOutboxPending(limit) {
        return (await q(`SELECT * FROM outbox WHERE status='pending' AND next_retry_at<=now()
          ORDER BY next_retry_at LIMIT $1`, [limit])).map(mapOutbox);
      },
      async updateOutbox(id, patch) {
        const cols: Record<string, string> = {
          status: 'status', attempts: 'attempts', nextRetryAt: 'next_retry_at',
          lastError: 'last_error', publishedAt: 'published_at',
        };
        const sets: string[] = [];
        const params: unknown[] = [id];
        for (const [k, v] of Object.entries(patch)) {
          if (cols[k]) { params.push(v); sets.push(`${cols[k]}=$${params.length}`); }
        }
        if (sets.length) await q(`UPDATE outbox SET ${sets.join(',')} WHERE id=$1`, params);
      },
      async deleteOutbox(id) {
        await q('DELETE FROM outbox WHERE id=$1', [id]);
      },
      async deleteOutboxBefore(cutoff) {
        const rows = await q(`DELETE FROM outbox
          WHERE status IN ('published','dead') AND COALESCE(published_at, next_retry_at) < $1 RETURNING id`, [cutoff]);
        return rows.length;
      },

      async insertMessage(m) {
        await q(`INSERT INTO messages (id,tenant_id,principal_id,question_id,event_id,seq,card_type,role,content)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
          m.id, m.tenantId, m.principalId, m.questionId, m.eventId, m.seq,
          m.cardType, m.role, JSON.stringify(m.content),
        ]);
      },
      async getMessage(id, tenantId) {
        const r = tenantId
          ? await one('SELECT * FROM messages WHERE id=$1 AND tenant_id=$2', [id, tenantId])
          : await one('SELECT * FROM messages WHERE id=$1', [id]);
        return r ? mapMessage(r) : null;
      },
      async softDeleteMessage(id, tenantId, at) {
        const rows = await q(`UPDATE messages SET deleted_at=COALESCE(deleted_at, $3)
          WHERE id=$1 AND tenant_id=$2 RETURNING id`, [id, tenantId, at]);
        return rows.length > 0;
      },
      async listMessages(principalId, tenantId) {
        return (await q(`SELECT * FROM messages WHERE principal_id=$1 AND tenant_id=$2
          AND deleted_at IS NULL ORDER BY seq`, [principalId, tenantId])).map(mapMessage);
      },
      async listMessagesPage(tenantId, query) {
        const where: string[] = ['tenant_id=$1', 'deleted_at IS NULL'];
        const params: unknown[] = [tenantId];
        const add = (clause: string, value: unknown) => {
          params.push(value);
          where.push(clause.replace('?', `$${params.length}`));
        };
        if (query.principalId !== undefined) add('principal_id=?', query.principalId);
        if (query.questionId !== undefined) add('question_id=?', query.questionId);
        if (query.role !== undefined) add('role=?', query.role);
        if (query.cardType !== undefined) add('card_type=?', query.cardType);
        if (query.afterSeq !== undefined) add('seq>?', query.afterSeq);
        if (query.beforeSeq !== undefined) add('seq<?', query.beforeSeq);
        params.push(query.limit + 1);
        const sql = `SELECT * FROM messages WHERE ${where.join(' AND ')}
          ORDER BY seq ${query.order === 'asc' ? 'ASC' : 'DESC'} LIMIT $${params.length}`;
        const rows = (await q(sql, params)).map(mapMessage);
        const hasMore = rows.length > query.limit;
        const items = rows.slice(0, query.limit);
        if (query.order === 'desc') items.reverse();
        return { items, hasMore };
      },
      async getMaxEventSeq(tenantId) {
        const r = await one('SELECT COALESCE(MAX(seq),0) AS max_seq FROM event_log WHERE tenant_id=$1', [tenantId]);
        return Number(r?.max_seq ?? 0);
      },
      async getLastHumanMessageSeqByQuestions(tenantId, questionIds) {
        const out = new Map<string, number>();
        if (!questionIds.length) return out;
        const rows = await q(`SELECT question_id, MAX(seq) AS max_seq FROM messages
          WHERE tenant_id=$1 AND deleted_at IS NULL AND role='human' AND question_id = ANY($2)
          GROUP BY question_id`, [tenantId, questionIds]);
        for (const r of rows) out.set(r.question_id, Number(r.max_seq));
        return out;
      },
      async getQuestionMessageStats(tenantId, questionIds) {
        const out = new Map<string, {
          messageCount: number; lastMessageSeq: number | null;
          lastMessageAt: Date | null; lastMessagePreview: string | null;
        }>();
        if (!questionIds.length) return out;
        const rows = await q(`SELECT s.question_id, c.cnt, s.seq, s.created_at, s.content
          FROM (
            SELECT DISTINCT ON (question_id) question_id, seq, created_at, content
            FROM messages
            WHERE tenant_id=$1 AND deleted_at IS NULL AND question_id = ANY($2::uuid[])
            ORDER BY question_id, seq DESC
          ) s
          JOIN (
            SELECT question_id, COUNT(*)::int AS cnt FROM messages
            WHERE tenant_id=$1 AND deleted_at IS NULL AND question_id = ANY($2::uuid[])
            GROUP BY question_id
          ) c USING (question_id)`, [tenantId, questionIds]);
        for (const r of rows) {
          const content = json(r.content) as Record<string, unknown> | null;
          const rawText = typeof content?.summary === 'string' && content.summary
            ? content.summary
            : typeof content?.text === 'string' ? content.text : '';
          out.set(r.question_id, {
            messageCount: Number(r.cnt ?? 0),
            lastMessageSeq: Number(r.seq),
            lastMessageAt: r.created_at ? date(r.created_at) : null,
            lastMessagePreview: rawText ? rawText.replace(/\s+/g, ' ').slice(0, 120) : null,
          });
        }
        return out;
      },
      async deleteEventsBefore(cutoff) {
        const rows = await q('DELETE FROM event_log WHERE occurred_at < $1 RETURNING seq', [cutoff]);
        return rows.length;
      },
      async deleteAuditsBefore(cutoff) {
        const rows = await q('DELETE FROM audit_logs WHERE created_at < $1 RETURNING id', [cutoff]);
        return rows.length;
      },
      async deleteIdempotencyBefore(cutoff) {
        const rows = await q('DELETE FROM idempotency_keys WHERE expires_at < $1 RETURNING key', [cutoff]);
        return rows.length;
      },
      async getLastAuditHash() {
        const r = await one('SELECT row_hash FROM audit_logs ORDER BY id DESC LIMIT 1');
        return r ? String(r.row_hash) : null;
      },
      async insertAudit(a) {
        await q(`INSERT INTO audit_logs (tenant_id,actor_type,actor_id,action,aggregate_id,trace_id,
          request_hash,prev_hash,row_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
          a.tenantId, a.actorType, a.actorId, a.action, a.aggregateId, a.traceId,
          a.requestHash, a.prevHash, a.rowHash,
        ]);
      },
    };
  }
}

export function createStore(): Store {
  if (config.dbDriver === 'postgres') return new PostgresStore();
  throw errors.badRequest('请使用 MemoryStore 实例');
}
