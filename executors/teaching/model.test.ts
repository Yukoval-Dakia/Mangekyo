import { expect, it, vi } from 'vitest';
import { runCompanionTurn, runTeachingTurn, type TeachingProgress } from './index.ts';
import { formatCurrentDatePrompt } from './teaching-skills.ts';
import { bodyOf, deps, model, mockChat, toolCall, providerModel, responseFrame, sseResponse, watchFetch } from './test/chat.ts';

it('首轮用真实工具核对授权证据，不把正文 JSON 当工具调用', async () => {
  const input = { question: '平均速度？', answer: '45', evidenceCatalog: [{ id: 'work', title: '行程' }] };
  const readEvidence = vi.fn(async () => '独立列式');
  mockChat((body, round) => {
    expect(body.model).toBe(model);
    expect(body.messages[0]?.content).toContain('当前日期：');
    if (!round) return [toolCall('denied', 'read_evidence', { id: 'unknown' })];
    if (round === 1) return [toolCall('allowed', 'read_evidence', { id: 'work' })];
    expect(body.messages.at(-1)?.content).toContain('独立列式');
    return '换一个条件推导一下。';
  });
  expect(await runTeachingTurn(input, { ...deps, readEvidence })).toMatchObject({
    evidenceIds: ['work'], nextStep: '换一个条件推导一下。', reads: input.evidenceCatalog,
  });
  expect(readEvidence.mock.calls).toEqual([['work']]);
  mockChat(() => JSON.stringify({ type: 'read_evidence', id: 'work' }));
  await expect(runTeachingTurn(input, { ...deps, readEvidence })).rejects.toMatchObject({ code: 'invalid_decision' });
  expect(readEvidence).toHaveBeenCalledTimes(1);
  expect(formatCurrentDatePrompt(new Date('2026-12-03T10:00:00Z'), 'Asia/Shanghai')).toContain('2026-12-03（星期四）');
});

it('streams only public companion content before completion and forbids claiming memory writes without tools', async () => {
  const visible: TeachingProgress[] = [], encoder = new TextEncoder(), firstVisible = Promise.withResolvers<void>();
  let write!: ReadableStreamDefaultController<Uint8Array>;
  const requests = watchFetch().mockResolvedValue(sseResponse(new ReadableStream({ start(c) { write = c; } })));
  const finished = runCompanionTurn('为什么？', [{ role: 'user', content: '昨天的问题' }], '公开题面。', {
    ...deps, onProgress: async p => { visible.push(p); firstVisible.resolve(); },
  });
  const first = encoder.encode(
    responseFrame({ role: 'assistant', reasoning_content: '秘密推理' }) + responseFrame({ content: '<analy' }) + responseFrame({ content: 'sis source=">' }) +
    responseFrame({ content: '"><thi' }) + responseFrame({ content: 'nk><think>秘密嵌套</think>仍私有</think>也私有</ana' }) + responseFrame({ content: 'lysis>公开字' }),
  );
  for (const slice of [first.slice(0, first.length - 7), first.slice(first.length - 7, first.length - 1), first.slice(first.length - 1)]) write.enqueue(slice);
  await firstVisible.promise;
  expect(write.desiredSize).not.toBeNull();
  expect(visible).toEqual([{ phase: 'replying', message: '公开字' }]);
  write.enqueue(encoder.encode(responseFrame({ content: '逐步到达。' }, providerModel, 'stop') + 'data: [DONE]\r\n\r\n'));
  write.close();
  expect(await finished).toEqual({ message: '公开字逐步到达。', reportedModel: providerModel });
  expect(bodyOf(requests.mock.calls[0]?.[1])).toMatchObject({ stream: true, model, reasoning_effort: 'high', messages: [
    { role: 'system', content: expect.stringContaining('学习同伴') },
    { role: 'system', content: expect.stringMatching(/未挂载任何长期记忆或教材写入工具[\s\S]*绝不能声称/) },
    { role: 'user', content: expect.stringContaining('公开题面。') }, { role: 'user', content: '昨天的问题' }, { role: 'user', content: '为什么？' },
    { role: 'user', content: expect.stringMatching(/四拍[\s\S]*当前日期/) },
  ] });
});

it.each([
  ['a different model', responseFrame({ content: '不能显示的正文' }, 'another-model')],
  ['a tool channel', responseFrame({ tool_calls: [{ function: { arguments: '{"secret":true}' } }], content: '不能显示的正文' })],
  ['a truncated reply', responseFrame({ content: '不能显示的截断正文' }, providerModel, 'length'), 'provider_incomplete'],
])('rejects %s before relaying its chunk', async (_name, chunk, code = 'provider_response') => {
  const fetch = watchFetch().mockResolvedValue(sseResponse(chunk)), onProgress = vi.fn(async () => {});
  await expect(runCompanionTurn('为什么？', [], undefined, { ...deps, onProgress })).rejects.toMatchObject({ code });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onProgress).not.toHaveBeenCalled();
});
