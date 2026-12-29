-- 011: 性能优化（P1）索引与历史 sse outbox 清理
-- 对应 docs/性能优化计划.md 第 6 项；不改变业务语义，可重复执行。

-- 事件流：按租户 + 序号增量拉取（SSE / 投影重建）
CREATE INDEX IF NOT EXISTS idx_events_tenant_seq ON event_log (tenant_id, seq);
-- 消息流：按问题 + 序号分页，以及按租户 + 角色 + 问题取最后一条人类消息
CREATE INDEX IF NOT EXISTS idx_messages_tenant_question_seq ON messages (tenant_id, question_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_last_human ON messages (tenant_id, question_id, seq DESC)
  WHERE deleted_at IS NULL AND role = 'human';
-- 分配：回收过期租约 / 按主体轮询
CREATE INDEX IF NOT EXISTS idx_assignments_exec_lease ON assignments (execution_status, lease_until);
CREATE INDEX IF NOT EXISTS idx_assignments_principal_exec ON assignments (principal_id, execution_status);
-- outbox：重试调度 + 终态清理
CREATE INDEX IF NOT EXISTS idx_outbox_status_retry ON outbox (status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_outbox_published ON outbox (published_at) WHERE status IN ('published','dead');
-- 幂等键：过期清理
CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys (expires_at);
-- 任务列表：租户 + 创建/更新时间/优先级（配合游标分页）
CREATE INDEX IF NOT EXISTS idx_questions_tenant_created ON questions (tenant_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_questions_tenant_updated ON questions (tenant_id, updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_questions_tenant_priority ON questions (tenant_id, priority DESC, updated_at DESC) WHERE deleted_at IS NULL;

-- sse 目标已改为进程内事件总线，清理历史遗留的 outbox 行
DELETE FROM outbox WHERE target = 'sse';
