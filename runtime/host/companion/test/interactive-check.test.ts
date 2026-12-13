import { expect, it } from 'vitest';
import type { PendingTurn } from '@mangekyo/executor-agent-platform';
import { witnessedColdProbe } from '../interactions.ts';

it('冷测只接受服务端检查点所见的首轮唯一调用，有讲解、前置工具或压缩历史即降级', () => {
  const cold = (state: object, position = 0) => witnessedColdProbe({ position, state: {
    round: 0, toolCallCount: 1, messages: [{ role: 'user', content: '考考我' }, { role: 'assistant', content: '' }], ...state,
  } } as unknown as PendingTurn);
  expect(cold({})).toBe(true);
  expect(cold({}, 1)).toBe(false);
  for (const state of [{ round: 1 }, { toolCallCount: 2 }, { compaction: {} }, { lastText: '先看提示' },
    { messages: [{ role: 'assistant', content: '先看提示' }] },
    { messages: [{ role: 'tool', content: '答案' }, { role: 'assistant', content: '' }] }]) {
    expect(cold(state)).toBe(false);
  }
});
