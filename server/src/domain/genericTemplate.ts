import type { TemplateVersion } from '../types.js';

/**
 * 内置的通用任务定义（不再向用户暴露「问题模板」概念）。
 * Question 表仍保留 template_id / template_version_id 字段以兼容既有 DDL，
 * 所有新建任务统一引用这一条内置记录，不参与任何选择、匹配或校验规则。
 */
export const GENERIC_TEMPLATE_ID = '00000000-0000-4000-8000-000000000010';
export const GENERIC_TEMPLATE_VERSION_ID = '00000000-0000-4000-8000-000000000011';

export const GENERIC_TEMPLATE: TemplateVersion = {
  id: GENERIC_TEMPLATE_VERSION_ID,
  templateId: GENERIC_TEMPLATE_ID,
  version: 1,
  type: 'text',
  title: '通用任务',
  schema: {},
  options: null,
  validation: { minConfidence: 0.85 },
};
