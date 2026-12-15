import { expect, it } from 'vitest';
import { runCompanionTurn } from './index.ts';
import { deps, responseFrame, sseResponse, watchFetch } from './test/chat.ts';

it('MAN-480 checks the classroom reply before streaming a commitment without a practice receipt', async () => {
  const guidance = '从速度变化量入手。现在给你安排一道练习题，我们一起巩固刚才的方法。' +
    '我已经给你安排好了这道练习题，请先读题。你可以明天再做一道类似题。' +
    '在后续的计算中，我会保留这道题的符号。现在给你安排一道练习题，后续步骤我们一起完成。';
  const offer = ['明天我会给你', '一道换参数的同类题。', '明天我不会忘记给你准备一道练习题。',
    '两天后我会给你准备一道练习题。', '下个月我会给你准备一道练习题。'];
  const formula = 'Δv = v₂ − v₁';
  const frames = [guidance, ...offer, formula].map(content => responseFrame({ content })).join('');
  watchFetch().mockImplementation(async () => sseResponse(frames + responseFrame({}, undefined, 'stop') + 'data: [DONE]\n\n'));
  const deltas: string[] = [];
  const result = await runCompanionTurn('从哪里开始？', [], undefined, {
    ...deps, classroomChat: true, onTextDelta: async text => { deltas.push(text); },
  });
  expect(result.message.startsWith(guidance)).toBe(true);
  expect(result.message.endsWith(formula)).toBe(true);
  expect(deltas.join('')).toEqual(result.message);
  for (const fragment of offer) expect(result.message).not.toContain(fragment);
});
