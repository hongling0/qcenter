-- 与流程状态正交的“结束”标记：任何状态都可结束（写入 ended_at），重开时清空并回到原流程状态
ALTER TABLE questions ADD COLUMN IF NOT EXISTS ended_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_questions_ended ON questions (tenant_id, ended_at) WHERE ended_at IS NOT NULL;
