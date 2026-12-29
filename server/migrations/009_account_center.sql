-- 009：帐号中心管理权限
-- 内置演示账号（demo-user）追加 accounts:manage，可进入「帐号中心」管理账号；普通注册账号不授予
UPDATE principals
SET scopes = scopes || '["accounts:manage"]'::jsonb
WHERE id = '22222222-2222-4222-8222-222222222222'::uuid
  AND NOT (scopes @> '["accounts:manage"]'::jsonb);
