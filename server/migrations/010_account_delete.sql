-- 账号删除：软删除账号记录并释放用户名（删除后不可登录、不再出现在帐号中心，历史任务/消息仍保留归属）
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- 用户名唯一约束只作用于未删除账号，允许删除后重新注册同名账号
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_username_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_username_active
  ON accounts (username) WHERE deleted_at IS NULL;
