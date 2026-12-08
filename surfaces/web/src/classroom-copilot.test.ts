import { describe, expect, it } from 'vitest';
import {
  parseCopilotSessionEvent,
  processCopilotActivityEvent,
  stripClassroomPromptPrefixes,
} from './ClassroomCopilotPane';

describe('ClassroomCopilotPane SSE protocol helpers', () => {
  it('strips stacked system context and spoiler-guard prefixes from learner chat messages', () => {
    const raw =
      '[当前聚焦讲义块 q1（question/unpresented）《临界角》]\n' +
      '[防剧透护栏：未作答题目块（q1:临界角）提交前严禁给出最终答案]\n' +
      '[可原地改写的未呈现块：e2:例题]\n' +
      '为什么入射角大于临界角就没有折射光了？';
    expect(stripClassroomPromptPrefixes(raw)).toBe('为什么入射角大于临界角就没有折射光了？');
  });

  it('parses complete and progress session events only for matching sessionId', () => {
    const valid = JSON.stringify({
      session: { id: 'sess-1', caseId: 'companion', status: 'ready', currentTurnId: 'turn-2' },
      message: '已更新后续讲义。',
    });
    expect(parseCopilotSessionEvent(valid, 'sess-1')?.session.currentTurnId).toBe('turn-2');
    expect(parseCopilotSessionEvent(valid, 'sess-other')).toBeUndefined();
    expect(parseCopilotSessionEvent('not-json', 'sess-1')).toBeUndefined();
  });

  it('parses stream-delta tool activity payloads and triggers handout refresh on edit_handout_blocks completion', () => {
    const runningPayload = JSON.stringify({
      turnId: 'turn-1',
      kind: 'tool',
      step: { id: 'call-1', name: 'edit_handout_blocks', label: '调整后续活讲义', status: 'running' },
    });
    const r1 = processCopilotActivityEvent(runningPayload, 'turn-1', []);
    expect(r1.handled).toBe(true);
    expect(r1.handoutMutated).toBe(false);
    expect(r1.notice).toContain('原地调整');
    expect(r1.steps).toHaveLength(1);

    const donePayload = JSON.stringify({
      turnId: 'turn-1',
      kind: 'tool',
      step: { id: 'call-1', name: 'edit_handout_blocks', label: '调整后续活讲义', summary: '已补入反例块', status: 'done' },
    });
    const r2 = processCopilotActivityEvent(donePayload, 'turn-1', r1.steps);
    expect(r2.handled).toBe(true);
    expect(r2.handoutMutated).toBe(true);
    expect(r2.notice).toBe('已补入反例块');
    expect(r2.steps[0]?.status).toBe('done');

    const thinkingPayload = JSON.stringify({ turnId: 'turn-1', kind: 'thinking', delta: '思考中' });
    const r3 = processCopilotActivityEvent(thinkingPayload, 'turn-1', r2.steps);
    expect(r3.handled).toBe(true);
    expect(r3.handoutMutated).toBe(false);
    expect(r3.notice).toContain('正在思考');

    // Ignores events from stale/other turns
    const wrongTurn = processCopilotActivityEvent(donePayload, 'turn-other', []);
    expect(wrongTurn.handled).toBe(false);
    expect(wrongTurn.handoutMutated).toBe(false);
  });
});
