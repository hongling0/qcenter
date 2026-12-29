-- 帐号系统：登录账号与 human principal 一一对应；agent principal 通过 owner_id 归属于账号主体
-- 每个注册账号拥有独立租户（个人工作区），任务/消息/Agent 按 tenant_id 天然隔离
CREATE TABLE IF NOT EXISTS accounts (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  principal_id   UUID NOT NULL UNIQUE REFERENCES principals(id),
  username       TEXT NOT NULL UNIQUE,
  display_name   TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  token_version  INT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_accounts_tenant ON accounts (tenant_id);
