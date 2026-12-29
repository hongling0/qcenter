import { describe, expect, it } from 'vitest';
import { canTransition, isTerminal, TRANSITIONS } from '../src/domain/stateMachine.js';

describe('状态机转移表', () => {
  it('覆盖 T1–T12 的可用转移（无驳回、无人工复核转移）', () => {
    expect(TRANSITIONS.map((t) => t.id)).toEqual(
      expect.arrayContaining(['T1', 'T4', 'T5', 'T6', 'T11', 'T12']),
    );
    expect(TRANSITIONS.map((t) => t.id)).not.toContain('T10');
    expect(TRANSITIONS.map((t) => t.id)).not.toContain('T8');
    expect(TRANSITIONS.map((t) => t.id)).not.toContain('T9');
  });

  it('允许主链路与分支，拒绝非法跳跃', () => {
    expect(canTransition('draft', 'assigned')).toBe(true);
    expect(canTransition('assigned', 'validating')).toBe(true);
    expect(canTransition('validating', 'completed')).toBe(true);
    expect(canTransition('validating', 'needs_clarification')).toBe(true);
    expect(canTransition('draft', 'completed')).toBe(false);
    // 发布者重新提问：已完成未结束任务原地回到进行中（T14）
    expect(canTransition('completed', 'assigned')).toBe(true);
    // 不存在 completed→completed 的自转移（认可关闭能力未提供）
    expect(canTransition('completed', 'completed')).toBe(false);
  });

  it('终态不可变', () => {
    expect(isTerminal('completed')).toBe(true);
    expect(isTerminal('expired')).toBe(true);
    expect(isTerminal('cancelled')).toBe(true);
    expect(isTerminal('needs_clarification')).toBe(false);
  });
});
