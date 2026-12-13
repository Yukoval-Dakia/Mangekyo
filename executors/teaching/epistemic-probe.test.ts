import { expect, it } from 'vitest';
import { runCompanionTurn, DEFAULT_TEACHING_SKILL_REGISTRY } from './index.ts';
import { deps, responseFrame, sseResponse, watchFetch } from './test/chat.ts';
import { composeCompanionDynamicPrompt } from './teaching-skills.ts';

it.each(['为什么热量不会自发从低温传向高温？', '讨论 v_max、sin_x、max_value 的含义。'])(
  '保留学术问题的完整流和正文 %s', async question => {
    const text = '先看 v_max、sin_x 和 max_value。' + '对，具体的边界条件需要逐一核对。'.repeat(8);
    const chunks: string[] = [];
    const frames = Array.from(text, content => responseFrame({ content })).join('');
    watchFetch().mockResolvedValue(sseResponse(frames + responseFrame({}, undefined, 'stop') + 'data: [DONE]\n\n'));
    const result = await runCompanionTurn(question, [], undefined, { ...deps, onTextDelta: delta => { chunks.push(delta); } });
    expect(result.message).toBe(text);
    expect(chunks.join('')).toBe(text);
    expect(result).not.toHaveProperty('hintRung');
  },
);

it('微验技能支持跳过和安全回退，封卷与关怀暂停优先', () => {
  const skill = DEFAULT_TEACHING_SKILL_REGISTRY.get('boundary-probe')!;
  expect(skill.document.body).toMatch(/ask_learner.*probe.*跳过/);
  const signals = { epistemicCheckNeeded: true };
  expect(composeCompanionDynamicPrompt({ signals })).toContain('ask_learner');
  for (const safety of [{ sealedAssessment: true }, { carePaused: true }, { hasActiveRefusal: true }]) {
    expect(composeCompanionDynamicPrompt({ signals: { ...signals, ...safety } })).not.toContain('ask_learner');
  }
});

it('图解标记跨流式分片时，未挂载的引用不会闪现', async () => {
  const frames = ['看这里。', '[', '[arti', 'fact:double-rail', ']', ']', '继续。'];
  watchFetch().mockResolvedValue(sseResponse(
    frames.map(content => responseFrame({ content })).join('') + responseFrame({}, undefined, 'stop') + 'data: [DONE]\r\n\r\n',
  ));
  const chunks: string[] = [];
  const result = await runCompanionTurn('解释一下守恒。', [], undefined, {
    ...deps, onTextDelta: delta => { chunks.push(delta); },
  });
  expect(chunks.join('')).toBe('看这里。继续。');
  expect(result.message).toBe(chunks.join(''));
});
