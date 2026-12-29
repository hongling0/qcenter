-- 问题中心 v0.2 核心表结构（PostgreSQL 14+）
-- 对应《问题中心技术设计方案-评审与补全-v0.2.md》§七

CREATE TABLE IF NOT EXISTS tenants (
  id            UUID PRIMARY KEY,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS principals (
  id                    UUID PRIMARY KEY,
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  type                  TEXT NOT NULL CHECK (type IN ('human','agent')),
  name                  TEXT NOT NULL,
  owner_id              UUID REFERENCES principals(id),
  scopes                JSONB NOT NULL DEFAULT '[]',
  capabilities          JSONB NOT NULL DEFAULT '[]',
  callback_url          TEXT,
  confidence_threshold  NUMERIC(4,3) CHECK (confidence_threshold IS NULL OR confidence_threshold BETWEEN 0 AND 1),
  require_human_approval BOOLEAN NOT NULL DEFAULT true,
  status                TEXT NOT NULL DEFAULT 'active',
  credentials_hash      TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS question_templates (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  current_version INT NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS question_template_versions (
  id            UUID PRIMARY KEY,
  template_id   UUID NOT NULL REFERENCES question_templates(id),
  version       INT NOT NULL,
  type          TEXT NOT NULL,
  title         TEXT NOT NULL,
  schema        JSONB NOT NULL,
  options       JSONB,
  validation    JSONB NOT NULL DEFAULT '{}',
  immutable     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (template_id, version)
);

CREATE TABLE IF NOT EXISTS questions (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  template_id         UUID NOT NULL,
  template_version_id UUID NOT NULL REFERENCES question_template_versions(id),
  snapshot            JSONB NOT NULL,
  status              TEXT NOT NULL CHECK (status IN
    ('draft','assigned','validating','needs_clarification','needs_review',
     'completed','rejected','expired','cancelled')),
  payload             JSONB NOT NULL DEFAULT '{}',
  priority            INT NOT NULL DEFAULT 0,
  due_at              TIMESTAMPTZ,
  version             INT NOT NULL DEFAULT 0,
  created_by          UUID NOT NULL REFERENCES principals(id),
  superseded_by       UUID REFERENCES questions(id),
  trace_id            TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_questions_inbox ON questions (tenant_id, status, priority DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS assignments (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  question_id      UUID NOT NULL REFERENCES questions(id),
  principal_id     UUID NOT NULL REFERENCES principals(id),
  channel          TEXT NOT NULL,
  delivery_status  TEXT NOT NULL DEFAULT 'pending',
  execution_status TEXT NOT NULL DEFAULT 'pending',
  is_current       BOOLEAN NOT NULL DEFAULT true,
  channel_ref      TEXT,
  lease_owner      UUID REFERENCES principals(id),
  lease_token      UUID,
  fencing_token    BIGINT NOT NULL DEFAULT 0,
  lease_until      TIMESTAMPTZ,
  lease_count      INT NOT NULL DEFAULT 0,
  attempt_no       INT NOT NULL DEFAULT 1,
  idempotency_key  TEXT,
  delivered_at     TIMESTAMPTZ,
  opened_at        TIMESTAMPTZ,
  released_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_assignment_current ON assignments (question_id) WHERE is_current;
CREATE INDEX IF NOT EXISTS idx_assignment_poll ON assignments (tenant_id, principal_id, execution_status, lease_until);

CREATE TABLE IF NOT EXISTS responses (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  question_id      UUID NOT NULL REFERENCES questions(id),
  assignment_id    UUID REFERENCES assignments(id),
  principal_id     UUID NOT NULL REFERENCES principals(id),
  schema_version   TEXT,
  raw              JSONB NOT NULL,
  normalized       JSONB,
  raw_hash         TEXT NOT NULL,
  normalized_hash  TEXT,
  confidence       NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  evidence         JSONB NOT NULL DEFAULT '[]',
  validation       JSONB,
  model_version    TEXT,
  prompt_version   TEXT,
  tool_calls       JSONB,
  trace_id         TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS conclusions (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  question_id   UUID NOT NULL REFERENCES questions(id),
  response_id   UUID REFERENCES responses(id),
  answer        JSONB NOT NULL,
  verdict       TEXT NOT NULL CHECK (verdict IN ('pass','fail','needs_clarification','rejected')),
  summary       TEXT,
  evidence      JSONB NOT NULL DEFAULT '[]',
  confidence    NUMERIC(4,3) CHECK (confidence BETWEEN 0 AND 1),
  review_status TEXT NOT NULL CHECK (review_status IN ('auto_validated','human_review','rejected')),
  reviewer_id   UUID REFERENCES principals(id),
  reviewed_at   TIMESTAMPTZ,
  model_version TEXT,
  policy_version TEXT NOT NULL,
  is_current    BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_conclusion_current ON conclusions (question_id) WHERE is_current;

CREATE TABLE IF NOT EXISTS review_tasks (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  question_id   UUID NOT NULL REFERENCES questions(id),
  response_id   UUID REFERENCES responses(id),
  reason        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  assignee_id   UUID REFERENCES principals(id),
  due_at        TIMESTAMPTZ,
  decided_at    TIMESTAMPTZ,
  decision_note TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_log (
  seq           BIGSERIAL PRIMARY KEY,
  event_id      UUID NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  event_type    TEXT NOT NULL,
  aggregate_id  UUID NOT NULL,
  version       INT NOT NULL,
  principal_id  UUID,
  trace_id      TEXT,
  payload       JSONB NOT NULL,
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_event_log_tenant_seq ON event_log (tenant_id, seq);

CREATE OR REPLACE FUNCTION notify_event_log() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('qcenter_events', json_build_object(
    'seq', NEW.seq, 'tenant_id', NEW.tenant_id
  )::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_notify_event_log ON event_log;
CREATE TRIGGER trg_notify_event_log AFTER INSERT ON event_log
FOR EACH ROW EXECUTE FUNCTION notify_event_log();

CREATE TABLE IF NOT EXISTS messages (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  principal_id  UUID NOT NULL REFERENCES principals(id),
  question_id   UUID REFERENCES questions(id),
  event_id      UUID NOT NULL UNIQUE REFERENCES event_log(event_id),
  seq           BIGINT NOT NULL,
  card_type     TEXT NOT NULL CHECK (card_type IN
    ('question_card','clarify_card','conclusion_card','system_notice','reply_bubble')),
  role          TEXT NOT NULL,
  content       JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages (tenant_id, principal_id, seq);

CREATE TABLE IF NOT EXISTS outbox (
  id            UUID PRIMARY KEY,
  event_id      UUID NOT NULL UNIQUE REFERENCES event_log(event_id),
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  target        TEXT NOT NULL,
  destination   TEXT,
  payload       JSONB NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  attempts      INT NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by     TEXT,
  locked_at     TIMESTAMPTZ,
  published_at  TIMESTAMPTZ,
  last_error    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outbox_dispatch ON outbox (status, next_retry_at) WHERE status IN ('pending','inflight');

CREATE TABLE IF NOT EXISTS idempotency_keys (
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  principal_id   UUID NOT NULL REFERENCES principals(id),
  operation      TEXT NOT NULL,
  key            TEXT NOT NULL,
  request_hash   TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'in_progress',
  response_code  INT,
  response_body  JSONB,
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id, operation, key)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id            BIGSERIAL PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  actor_type    TEXT NOT NULL CHECK (actor_type IN ('human','agent','system')),
  actor_id      UUID,
  action        TEXT NOT NULL,
  aggregate_id  UUID,
  before_hash   TEXT,
  after_hash    TEXT,
  trace_id      TEXT NOT NULL,
  request_hash  TEXT,
  ip            TEXT,
  user_agent    TEXT,
  prev_hash     TEXT,
  row_hash      TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
