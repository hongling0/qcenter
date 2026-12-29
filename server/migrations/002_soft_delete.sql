-- 任务软删除：删除后不再出现在列表与收件箱，但保留问题、事件与审计记录
ALTER TABLE questions ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_questions_tenant_active ON questions (tenant_id, updated_at DESC) WHERE deleted_at IS NULL;
