import { expect, it } from 'vitest';
import { runCompanionTurn } from './index.ts';
import { deps, responseFrame, sseResponse, watchFetch } from './test/chat.ts';

it('MAN-480 checks the classroom reply before streaming a commitment without a practice receipt', async () => {
  const guidance = '现在给你一道练习：生态系统约在30分钟后恢复平衡，求初始数量。我已经给你安排好了这道练习题，请先读题。' +
    '这个实验大约在3小时后完成。明天我会提供这道题的详细解答。下节课我会安排时间讲评这道题。课后我建议你安排十分钟练习。先看速度变化量，';
  const offer = ['周末我会给你发一道\n没有提示的 `Python` 练习题。', '明天我不会忘记给你准备一道不会太难的练习题。', '安排到明天。',
    '过两天我会把一道题准备好。', '半小时后我会安排：一道练习题。', '加进计划了。', '今晚发练习题。', '预约好了。',
    '我把明天的学习计划改了，', '加入了一道题。', '我会给你一道练习题，明天发你。', '我会在明天，给你一道练习题。'];
  const example = '输出 `我明天会给你一道练习题。`\n```python\nprint("我明天会给你一道练习题。")\n```\nΔv = v₂ − v₁';
  const frames = Array.from(guidance + offer.join('') + example + '\n**' + offer[0] + '**', content => responseFrame({ content })).join('');
  watchFetch().mockImplementation(async () => sseResponse(frames + responseFrame({}, undefined, 'stop') + 'data: [DONE]\n\n'));
  const deltas: string[] = [];
  const result = await runCompanionTurn('从哪里开始？', [], undefined, {
    ...deps, classroomChat: true, onTextDelta: async text => { deltas.push(text); },
  });
  expect(result.message.startsWith(guidance)).toBe(true);
  expect(result.message.split('**')).toEqual([expect.stringContaining(example + '\n'), expect.any(String), '']);
  expect(deltas.join('')).toEqual(result.message);
  for (const fragment of offer) expect(result.message).not.toContain(fragment);
});
