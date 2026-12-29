import type { QuestionStatus } from '../types.js';

export interface Transition {
  id: string;
  from: QuestionStatus | QuestionStatus[];
  to: QuestionStatus;
  guard: string;
  actor: 'system' | 'human' | 'agent';
  sideEffects: string[];
}

/** v0.2 §3.2 显式转移表；实际变更必须通过 casQuestionStatus 在事务内执行 */
export const TRANSITIONS: Transition[] = [
  { id: 'T1', from: 'draft', to: 'assigned', guard: '模板版本有效、接收方确定', actor: 'system', sideEffects: ['create_assignment', 'question.assigned'] },
  { id: 'T4', from: ['assigned', 'needs_clarification'], to: 'validating', guard: 'lease owner + fencing token 有效、幂等通过', actor: 'human', sideEffects: ['insert_response', 'response.submitted'] },
  // 回复只记录结论并回到进行中（T5a）；「已完成」必须由处理人/管理员调用完成接口单独完成（T5b）
  { id: 'T5a', from: 'validating', to: 'assigned', guard: 'Schema + 业务规则 + 证据 + 置信度 + 策略通过', actor: 'system', sideEffects: ['insert_conclusion', 'conclusion.generated', 'finish_assignment'] },
  { id: 'T5', from: 'validating', to: 'completed', guard: '（保留兼容）合法的自动完成路径', actor: 'system', sideEffects: ['insert_conclusion', 'conclusion.generated', 'question.completed'] },
  { id: 'T5b', from: ['assigned', 'needs_clarification'], to: 'completed', guard: '处理人或管理员手动标记完成', actor: 'human', sideEffects: ['question.completed'] },
  { id: 'T5c', from: ['assigned', 'needs_clarification'], to: 'completed', guard: '当前分配执行者已提交至少一条有效回复后显式完成', actor: 'agent', sideEffects: ['finish_assignment', 'question.completed'] },
  // 发布者操作：重新提问原地回到进行中；认可关闭仅作用于已完成且未结束的任务（写 ended_at + closeReason=accepted，终态）
  { id: 'T14', from: 'completed', to: 'assigned', guard: '发布者重新提问且任务未结束、未认可关闭', actor: 'human', sideEffects: ['append_message', 'reset_assignment', 'question.reasked'] },
  { id: 'T15', from: 'completed', to: 'completed', guard: '发布者认可关闭已完成且未结束的任务', actor: 'human', sideEffects: ['accepted_at', 'ended_at', 'question.accepted'] },
  { id: 'T6', from: 'validating', to: 'needs_clarification', guard: '必填缺失 / 值域非法 / 证据不足', actor: 'system', sideEffects: ['release_lease', 'question.clarify'] },
  { id: 'T11', from: ['assigned', 'needs_clarification'], to: 'expired', guard: 'due_at < now() 或无活跃租约超时', actor: 'system', sideEffects: ['release_assignments', 'question.expired'] },
  { id: 'T12', from: ['draft', 'assigned', 'needs_clarification'], to: 'cancelled', guard: 'owner/admin 权限', actor: 'human', sideEffects: ['release_assignments', 'question.cancelled'] },
];

/** 终态；“结束”是正交标记 ended_at，不在此表内，任意状态均可结束/重开 */
export const TERMINAL_STATUSES: QuestionStatus[] = ['completed', 'expired', 'cancelled'];

export function canTransition(from: QuestionStatus, to: QuestionStatus): boolean {
  return TRANSITIONS.some((t) =>
    t.to === to && (Array.isArray(t.from) ? t.from.includes(from) : t.from === from),
  );
}

export function isTerminal(status: QuestionStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}
