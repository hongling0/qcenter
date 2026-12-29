-- 消息流按任务分页查询（seq 游标 + limit）的索引
CREATE INDEX IF NOT EXISTS idx_messages_question_seq ON messages (tenant_id, question_id, seq);
