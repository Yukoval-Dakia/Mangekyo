import { expect, it } from 'vitest';
import { buildStudioCritiquePrompt, studioCritiqueSkillSpec } from './studio-critique-skill.ts';

const selectedSpan = '所有请求都会严格按照发送次序返回';
const input = {
  action: 'pressure_test', projectKind: 'code', title: '缓存', briefGoal: '并发读写',
  selectedSpan, draftBody: '假设' + selectedSpan + '，可以直接覆盖。',
} as const;
const parse = (counterexampleQuestion: unknown, extra = {}) =>
  studioCritiqueSkillSpec.parse({ counterexampleQuestion, ...extra }, '', input);

it('MAN-121 只给一句追问，选段必须来自上下文', () => {
  const counterexampleQuestion = '如果较早的写入超时后重试，谁会覆盖谁？';
  expect(parse(counterexampleQuestion)).toEqual({ action: 'pressure_test', counterexampleQuestion });
  expect(JSON.stringify(buildStudioCritiquePrompt(input))).toContain('counterexampleQuestion');
  expect(() => buildStudioCritiquePrompt({ ...input, draftBody: '另一篇文章' })).toThrow();
  expect(() => parse(counterexampleQuestion, { score: 8 })).toThrow();
});

it.each([
  ['为什么？谁先返回？'], [['一问？', '二问？']], ['先看网络。谁先返回？'], ['修改后的完整版本是否更清楚？'],
  ['可以改成：请求可能乱序吗？'], ['建议改为先比较版本号如何？'], ['所有请求都会严格按照发送次序到达吗？'],
  ['所有请求都会严格按照发送次序返回？'], ['你觉得这段能得9分吗？'], ['为何' + '再'.repeat(99) + '？'],
])('MAN-121 拦截代写、评分、多问和长讲评 %j', question => {
  expect(() => parse(question)).toThrow();
});
