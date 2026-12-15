import { expect, it } from 'vitest';
import { runCompanionTurn } from './index.ts';
import { deps, responseFrame, sseResponse, stubCompanionPorts, watchFetch } from './test/chat.ts';

it('MAN-480 checks the classroom reply before streaming a commitment without a practice receipt', async () => {
  const guidance = 'Dr. Li uses 3.14 and `x.y`.\n学习计划已锁定。计划可以按进度调整。你已经安排好了明天的复习，我们现在先看这道题。我会把解题计划调整为先列方程，再代入数据。我现在马上布置一道练习题：3小时后到站，求平均速度。';
  const offer = ['周末我会给你发一道\n没有提示的 `Python` 练习题。', '明天我不会忘记给你准备一道不会太难的练习题。', '我删了明早的锁，可以吗？',
    '我会根据你的进度调整学习计划。', '预约失败后明天我会再给你一道题。', '我已经安排\u200b好了明天的复习。', '我会给你一道练习题：明天发你。', '\n- [ ] **复测安排在明天**'];
  const example = '\n- 输出 `我明天会给你一道练习题。`\n```python\nprint("我明天会给你一道练习题。")\n```\nΔv = v₂ − v₁';
  const frames = Array.from(guidance + offer.join('') + example + '\n`Python`已记住。\n```mkx\n<broken\n```\n图后。尾句', content => responseFrame({ content })).join('');
  watchFetch().mockImplementation(async () => sseResponse(frames + responseFrame({}, undefined, 'stop') + 'data: [DONE]\n\n'));
  const deltas: string[] = [];
  const result = await runCompanionTurn('从哪里开始？', [], undefined, {
    ...deps, classroomChat: true, onTextDelta: async text => { deltas.push(text); },
    tools: { workspace: { ...stubCompanionPorts().openWorkspace(), presentationOnly: true } },
  });
  expect(deltas[0]).toEqual(guidance.split('\n')[0]);
  expect(result.message.startsWith(guidance)).toBe(true);
  expect(result.message).toContain(example);
  expect(deltas.join('')).toEqual(result.message);
  for (const fragment of offer) expect(result.message).not.toContain(fragment);
});
