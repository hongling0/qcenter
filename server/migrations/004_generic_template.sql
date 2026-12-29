-- 移除「问题模板」功能后，所有任务统一引用内置通用定义。
-- 保留 question_templates / question_template_versions 表与 questions 外键以兼容既有 DDL。

INSERT INTO question_templates (id, tenant_id, current_version)
SELECT '00000000-0000-4000-8000-000000000010', id, 1
FROM tenants
ON CONFLICT (id) DO NOTHING;

INSERT INTO question_template_versions (id, template_id, version, type, title, schema, options, validation)
VALUES (
  '00000000-0000-4000-8000-000000000011',
  '00000000-0000-4000-8000-000000000010',
  1,
  'text',
  '通用任务',
  '{}'::jsonb,
  NULL,
  '{"minConfidence":0.85}'::jsonb
)
ON CONFLICT (id) DO NOTHING;
