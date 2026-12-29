import type { Principal } from '../types.js';

export interface ValidationOutcome {
  passed: boolean;
  normalized: Record<string, unknown>;
  errors: string[];
  needsClarification: boolean;
  needsReview: boolean;
  confidence: number;
  evidence: unknown[];
  policyHits: string[];
}

/**
 * 归一化回复：把 answers 数组展开为字段，同时保留 note / proposed_conclusion 等文本。
 * 不再有模板 schema，因此不做必填字段或枚举校验。
 */
export function normalizeAnswers(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.answers)) {
    const out: Record<string, unknown> = {};
    for (const item of obj.answers) {
      if (item && typeof item === 'object' && 'field' in item) {
        const { field, value } = item as { field: string; value: unknown };
        out[field] = value;
      }
    }
    if (typeof obj.note === 'string' && obj.note.length) out.note = obj.note;
    if (typeof obj.proposed_conclusion === 'string' && obj.proposed_conclusion.length) {
      out.proposed_conclusion = obj.proposed_conclusion;
    }
    return out;
  }
  const { answers, note, confidence, evidence, needs_human, proposed_conclusion, reasoning_summary,
    assignment_id, lease_token, fencing_token, schema_version, idempotency_key, model_version,
    prompt_version, tool_calls, ...fields } = obj;
  if (typeof note === 'string' && note.length) fields.note = note;
  if (typeof proposed_conclusion === 'string' && proposed_conclusion.length) {
    fields.proposed_conclusion = proposed_conclusion;
  }
  return fields;
}

export function validateResponse(params: {
  raw: Record<string, unknown>;
  principal: Principal;
  /** lease = 通过 Agent 执行接口提交；direct = 通过任务聊天/回复接口提交 */
  mode?: 'lease' | 'direct';
}): ValidationOutcome {
  const { raw, principal, mode = 'direct' } = params;
  const strict = mode === 'lease';
  const normalized = normalizeAnswers(raw);
  const errors: string[] = [];
  const policyHits: string[] = [];

  const evidence = Array.isArray(raw.evidence) ? raw.evidence : [];
  const confidence = strict
    ? typeof raw.confidence === 'number' ? raw.confidence : -1
    : 1;

  if (strict && (confidence < 0 || confidence > 1 || Number.isNaN(confidence))) {
    errors.push('Agent 响应必须包含 0..1 范围内的 confidence');
  }
  if (strict && Object.keys(normalized).length === 0) {
    errors.push('Agent 响应需要包含结论内容（note / proposed_conclusion / answers 至少一项）');
  }

  let needsReview = false;
  const agentThreshold = principal.confidenceThreshold ?? 1;
  const effectiveThreshold = Math.min(0.85, agentThreshold);
  if (strict && confidence >= 0 && confidence < effectiveThreshold) {
    needsReview = true;
    policyHits.push('low_confidence');
  }
  if (raw.needs_human === true) {
    needsReview = true;
    policyHits.push('agent_needs_human');
  }
  if (strict && principal.requireHumanApproval) {
    needsReview = true;
    policyHits.push('agent_require_human_approval');
  }

  const passed = errors.length === 0;
  return {
    passed,
    normalized,
    errors,
    needsClarification: !passed,
    needsReview: passed && needsReview,
    confidence: confidence < 0 ? 0 : confidence,
    evidence,
    policyHits,
  };
}
