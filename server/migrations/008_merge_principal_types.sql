-- 008：彻底合并 human / agent 主体类型，授权统一由 scopes 决定
-- 1) 先按旧 type 回填 scope（幂等）
UPDATE principals
SET scopes = (
  SELECT COALESCE(jsonb_agg(DISTINCT s), '[]'::jsonb)
  FROM jsonb_array_elements_text(
    scopes || CASE WHEN type = 'agent'
      THEN '["questions:read","responses:write","agent:execute"]'::jsonb
      ELSE '["questions:read","questions:create","questions:manage","questions:admin","responses:write","messages:write","messages:delete","agent:execute","agents:manage","conclusions:approve"]'::jsonb
    END
  ) AS s
)
WHERE scopes IS NOT NULL;

-- 2) 删除类型字段及其 CHECK 约束
ALTER TABLE principals DROP CONSTRAINT IF EXISTS principals_type_check;
ALTER TABLE principals DROP COLUMN IF EXISTS type;

-- 说明：audit_logs.actor_type 与 messages.role 仍保留 human/agent/system，
-- 语义改为「凭证标签」（登录会话 / API Key / 系统），CHECK 约束无需改动。
