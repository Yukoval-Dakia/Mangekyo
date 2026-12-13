import { expect, it } from 'vitest';
import { requestedOriginalAnswer } from '../original-answer.ts';

it('只接受显式更正原答指令，不劫持题号开头的对话', () => {
  expect(requestedOriginalAnswer('[更正原答] 3 D -> B')).toEqual({ number: '3', text: 'B', previous: 'D' });
  expect(requestedOriginalAnswer('[更正原答] 3 -0.5')).toMatchObject({ number: '3', text: '-0.5' });
  expect(requestedOriginalAnswer('[更正原答] 3 B -> B')).toBeNull();
  expect(requestedOriginalAnswer('第3题我选的是B不是D')).toBeNull();
  expect(requestedOriginalAnswer('第3题原答应是B')).toBeNull();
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
