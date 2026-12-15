import { expect, it } from 'vitest';
import { runCompanionTurn } from './index.ts';
import { deps, responseFrame, sseResponse, watchFetch } from './test/chat.ts';

it('MAN-480 checks the classroom reply before streaming a commitment without a practice receipt', async () => {
  const guidance = '现在给你一道练习：一辆车在3小时后到达终点，求平均速度。我已经给你安排好了这道练习题，请先读题。' +
    '在后续的计算中，我会保留这道题的符号。明天我会提供这道题的另一种解法。先看速度变化量，';
  const offer = ['明天我会给你一道 `Python` 练习题。', '明天我不会忘记给你准备一道练习题。',
    '两天后我会把一道题准备好。', '下个月我会安排：一道练习题。', '我已经把这道题加入计划了。',
    '我已经调整了明天的学习计划，', '加入了一道题。', '我会给你一道练习题，明天发给你。', '我会在明天，给你一道练习题。'];
  const example = '输出 `我明天会给你一道练习题。`\n```python\nprint("我明天会给你一道练习题。")\n```\nΔv = v₂ − v₁';
  const frames = Array.from(guidance + offer.join('') + example, content => responseFrame({ content })).join('');
  watchFetch().mockImplementation(async () => sseResponse(frames + responseFrame({}, undefined, 'stop') + 'data: [DONE]\n\n'));
  const deltas: string[] = [];
  const result = await runCompanionTurn('从哪里开始？', [], undefined, {
    ...deps, classroomChat: true, onTextDelta: async text => { deltas.push(text); },
  });
  expect(result.message.startsWith(guidance)).toBe(true);
  expect(result.message.endsWith(example)).toBe(true);
  expect(deltas.join('')).toEqual(result.message);
  for (const fragment of offer) expect(result.message).not.toContain(fragment);
});
