-- 单条消息软删除（整理上下文）：从消息流/Agent 可见消息中移除，事件与审计保留
ALTER TABLE messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
