import { expect, it } from 'vitest';
import { requestedOriginalAnswer } from '../original-answer.ts';

it('MAN-214 识别 PRD §2.2 的原答更正，只把带有新旧值的「我选的是」送去核对', () => {
  const change = { number: '3', text: 'B', previous: 'D' };
  expect(requestedOriginalAnswer('第 3 题我选的是 B，不是 D')).toEqual(change);
  expect(requestedOriginalAnswer('第３题，我选的是ｂ，不是ｄ。')).toEqual(change);
  expect(requestedOriginalAnswer('第3题我选的是B不是D')).toEqual(change);
  expect(requestedOriginalAnswer('第3题我选的是D，不是B')).toEqual({ number: '3', text: 'D', previous: 'B' });
  expect(requestedOriginalAnswer('第3题原答应是B')).toMatchObject({ number: '3', text: 'B' });
});

it.each([
  '我选的是 B',
  '我选的是 B，不是 D 吗？',
  '我选的是 B，不是 D，请不要改。',
  '我选的不是 B',
  '我选的是 B，不是 b',
  '原答是 B，不是 b',
  '我当时选的是 D，不是 D',
  '正确答案是 B，不是 D',
])('MAN-214 不把「第 3 题%s」解释成原答更正', text => {
  expect(requestedOriginalAnswer('第 3 题' + text)).toBeNull();
});
