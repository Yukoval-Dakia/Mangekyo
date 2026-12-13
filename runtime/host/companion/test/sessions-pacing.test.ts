import { expect, it } from 'vitest';
import { rememberRevisionBurst, sameProblemStuckRounds } from '../../core/dialogue-pacing.ts';
import { parseEphemeralScratchDraft } from '../sessions.ts';

it('只承认同题相邻两轮删改，换题、无删改和超时均中断', () => {
  const meta = { draftRevisionCount: 3, isScratching: true, thinkingPauseMs: 3000 };
  rememberRevisionBurst('a', meta, 'q1', 10);
  expect(sameProblemStuckRounds('a', null, 11)).toBe(1);
  rememberRevisionBurst('b', meta, 'q1', 20);
  expect(sameProblemStuckRounds('b', 'a', 21)).toBe(2);
  rememberRevisionBurst('c', meta, 'q2', 30);
  expect(sameProblemStuckRounds('c', 'b', 31)).toBe(1);
  expect(sameProblemStuckRounds('b', 'a', 900_010)).toBe(1);
  expect(sameProblemStuckRounds('b', 'a', 900_020)).toBe(0);
});

it('草稿原文、按键流和伪造的连续轮次不进入节拍或临时手写上下文', () => {
  const extra = { draftText: '未提交原文', keystrokes: ['x'], sameProblemStuckRounds: 2 };
  for (const draftRevisionCount of [undefined, '3', 2, NaN, 3.2, 10001]) {
    rememberRevisionBurst('invalid', { ...extra, draftRevisionCount }, 'q');
    expect(sameProblemStuckRounds('invalid', null)).toBe(0);
  }
  const parsed = parseEphemeralScratchDraft({ ...extra, route: '/paper', title: '纸面', strokeCount: 2 });
  expect(parsed).toBeDefined();
  expect(JSON.stringify(parsed)).not.toMatch(/未提交原文|keystrokes|sameProblemStuckRounds/);
});
