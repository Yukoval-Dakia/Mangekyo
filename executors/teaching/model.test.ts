import { expect, it, vi } from 'vitest';
import { runCompanionTurn, runTeachingTurn, type TeachingProgress } from './index.ts';
import { formatCurrentDatePrompt } from './teaching-skills.ts';
import { bodyOf, deps, model, providerModel, responseFrame, sseResponse, watchFetch } from './test/chat.ts';

it('requests DeepSeek Flash at high effort for reading, repair, pre-read, and evidence limits', async () => {
  const usage = { prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 }, effects: object[] = [];
  const decisions: unknown[] = [null, { type: 'teach', action: 'transfer_question', rationale: '已独立完成', nextStep: '换个条件试试。', evidenceIds: ['work'] }];
  const send = watchFetch().mockImplementation(async (_url, init) => {
    const body = bodyOf(init);
    expect(body).toMatchObject({ model, reasoning_effort: 'high', stream: true, stream_options: { include_usage: true } });
    expect(body.messages[0].content).toContain('当前日期：');
    expect(formatCurrentDatePrompt(new Date('2026-12-03T10:00:00Z'), 'Asia/Shanghai')).toContain('2026-12-03（星期四）');
    return Response.json({ model: providerModel, usage, choices: [{ message: { content: JSON.stringify(decisions.shift()) } }] });
  });
  const readEvidence = vi.fn(async () => '独立列式');
  const result = await runTeachingTurn({ question: '平均速度？', answer: '45', evidenceCatalog: [{ id: 'work', title: '行程' }] }, {
    ...deps, readEvidence, runEffect: async (step, invoke) => { const raw = await invoke(String(step.index)); effects.push(JSON.parse(raw)); return raw; },
  });
  expect(result).toMatchObject({ action: 'transfer_question', reads: [{ id: 'work', title: '行程' }], usage });
  expect([send.mock.calls.length, readEvidence.mock.calls]).toEqual([2, [['work']]]);
  expect(effects.map((e: { usage?: unknown }) => e.usage)).toEqual([usage, usage]);

  send.mockClear();
  const preReadSend = watchFetch().mockImplementation(async (_url, init) => {
    expect(JSON.parse(bodyOf(init).messages[1].content)).toMatchObject({ evidenceRead: [{ id: 'work', title: '行程', body: '独立列式' }], readsRemaining: 0 });
    return Response.json({ model: providerModel, usage, choices: [{ message: { content: JSON.stringify({ type: 'teach', action: 'clarifying_question', rationale: '有歧义', nextStep: '先确认条件。', evidenceIds: ['work'] }) } }] });
  });
  const preReadEv = vi.fn(async () => '独立列式');
  expect((await runTeachingTurn({ question: '平均速度？', answer: '45', evidenceCatalog: [{ id: 'work', title: '行程' }] }, { ...deps, readEvidence: preReadEv })).action).toBe('clarifying_question');
  expect([preReadSend.mock.calls.length, preReadEv.mock.calls.length]).toEqual([1, 1]);

  const multiDecisions = [{ type: 'teach', action: 'clarifying_question', rationale: '有歧义', nextStep: '先确认。', evidenceIds: [] }];
  watchFetch().mockImplementation(async () => Response.json({ model: providerModel, choices: [{ message: { content: JSON.stringify(multiDecisions.shift()) } }] }));
  const multiEv = vi.fn(async () => '正文');
  await expect(runTeachingTurn({ question: '平均速度？', answer: '45', evidenceCatalog: [{ id: 'a', title: '甲' }, { id: 'b', title: '乙' }] }, { ...deps, readEvidence: multiEv })).rejects.toMatchObject({ code: 'invalid_decision' });
  expect(multiEv).not.toHaveBeenCalled();

  const dupDecisions = [{ type: 'read_evidence', id: 'work' }, { type: 'read_evidence', id: 'work' }];
  watchFetch().mockImplementation(async () => Response.json({ model: providerModel, choices: [{ message: { content: JSON.stringify(dupDecisions.shift()) } }] }));
  const dupEv = vi.fn(async () => '独立列式');
  await expect(runTeachingTurn({ question: '平均速度？', answer: '45', evidenceCatalog: [{ id: 'work', title: '行程' }] }, { ...deps, readEvidence: dupEv })).rejects.toMatchObject({ code: 'evidence_limit' });
  expect(dupEv).toHaveBeenCalledTimes(1);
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
