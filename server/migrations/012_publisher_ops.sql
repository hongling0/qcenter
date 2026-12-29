-- 发布者操作接口：完成/认可元数据与发布者查询索引
ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS completed_by uuid,
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS accepted_by uuid,
  ADD COLUMN IF NOT EXISTS accepted_note text,
  ADD COLUMN IF NOT EXISTS close_reason text;

-- 回填：历史已结束任务视为手动结束；历史已完成未结束任务补完成时间
UPDATE questions
  SET close_reason = 'manual_end'
  WHERE ended_at IS NOT NULL AND close_reason IS NULL;

UPDATE questions
  SET completed_at = updated_at
  WHERE status = 'completed' AND completed_at IS NULL AND ended_at IS NULL;

-- 发布者任务列表查询索引（按发布者 + 状态/结束态 + 更新时间）
CREATE INDEX IF NOT EXISTS idx_questions_publisher_status
  ON questions (tenant_id, created_by, status, ended_at, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_questions_publisher_updated
  ON questions (tenant_id, created_by, updated_at DESC, id);
