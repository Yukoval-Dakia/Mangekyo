import { expect, it } from 'vitest';
import { factId, type Revision, type Tick } from '@mangekyo/kernel';
import { prepareOpenAiCacheTopology } from '@mangekyo/executor-llm-transport';
import { planCompanionTurn } from './companion-tools.ts';
import { runCompanionTurn, type TeachingCraftSignals } from './index.ts';
import { deps, mockChat, mockSettings, model, responseFrame, sseResponse, watchFetch } from './test/chat.ts';
import { counterfactualReply, evaluateProbeReply, guardCompanionStream } from './skills/companion-restraint.ts';
import { walkCompanionHistory, type GuardableTurn } from './turn-context.ts';

const teachingCraft = { epistemicCheckNeeded: true };
const enabled = { ...deps, teachingCraft };
const follow = { ...enabled, prevEpistemicProbe: true };

it('微验只改变动态层，静态前缀和实际缓存键逐字保持一致', () => {
  const plans = [deps, enabled].map(options => {
    const { messages } = planCompanionTurn('懂了', [], undefined, options, false);
    const prefix = JSON.stringify(messages.filter(m => m.role === 'system' && m.cache === 'static'));
    const dynamic = messages.filter(m => m.role === 'system' && m.cache === 'dynamic').map(m => m.content).join('');
    const key = JSON.parse(prepareOpenAiCacheTopology(JSON.stringify({ messages, model }), deps.provider)).prompt_cache_key;
    return { prefix, dynamic, key };
  });
  const [normal, probe] = plans;
  expect(normal!.dynamic).not.toContain('反事实微验');
  expect(probe!.dynamic).toMatch(/1 句.*50 字.*反事实微验/);
  expect(probe!.prefix).toEqual(normal!.prefix);
  expect(probe!.key).toMatch(/^mgy:/);
  expect(probe!.key).toBe(normal!.key);
});

it('静默、安全回退、备课、费曼、主动追问和已问过的回合均不追加微验', () => {
  const guards: TeachingCraftSignals[] = [
    { carePaused: true }, { hasActiveRefusal: true }, { sealedAssessment: true }, { prefersBrief: true },
    { dialoguePacing: 'stop_grilling_anchor' }, { dialoguePacing: 'free_coexplore' },
  ];
  for (const guard of guards) {
    const options = { ...deps, teachingCraft: { ...teachingCraft, ...guard } };
    expect(planCompanionTurn('懂了', [], undefined, options, false).probe).toBeUndefined();
  }
  expect(planCompanionTurn('懂了', [], undefined, enabled, true).probe).toBeUndefined();
  expect(planCompanionTurn('懂了', [], undefined, { ...enabled, teachCompanion: true }, false).probe).toBeUndefined();
  expect(planCompanionTurn('懂了，为何？', [], undefined, enabled, false).probe).toBeUndefined();
  expect(planCompanionTurn('懂了', [], undefined, follow, false).probe).toBeUndefined();
  for (const answer of ['不会，因为速度减半时所需的时间会加倍', '不会', '不会变，因为比例不变', '我没卡住，时间会加倍']) {
    expect(planCompanionTurn(answer, [], undefined, follow, false).probe).toBe('evaluate');
  }
  for (const blocked of ['我不会', '还是不会', '不会做', '卡住了', '我不确定']) {
    expect(planCompanionTurn(blocked, [], undefined, follow, false).probe).toBe('stuck');
  }
});

it('流式和落库同时拦截欢呼、内部诊断、多句或超长文本', async () => {
  const frames = ['[[pro', 'be:ask]]太棒了！', '如果 x 为零，还能约分吗？', '再来一道。'].map(content => responseFrame({ content }));
  watchFetch().mockResolvedValue(sseResponse(frames.join('') + responseFrame({}, undefined, 'stop') + 'data: [DONE]\r\n\r\n'));
  const chunks: string[] = [];
  const result = await runCompanionTurn('懂了', [], undefined, { ...enabled, onTextDelta: async d => { chunks.push(d); } });
  expect(result).toMatchObject({ epistemicProbe: true, message: '如果 x 为零，还能约分吗？' });
  expect(chunks).toEqual([result.message]);
});

it('反事实问句只检查可见首句、节制与安全边界', () => {
  for (const question of [
    '质量变成两倍时，动量还守恒吗？', '只改摩擦系数，受力方向会变吗？', '把 $4!$ 换成 $3!$，结果变多少?',
    '加油站再远一公里，剩下的油够吗？',
    '𠮷'.repeat(49) + '？', '只改质量[[cite:01ARZ3NDEKTSV4RRFFQ69G5FAV]]，动量还守恒吗？',
  ]) {
    expect(counterfactualReply(' [[PROBE:ask]] 太棒了！[[probe:unknown]]' + question + '再来一题。')).toBe(question);
  }
  for (const raw of [
    '如果 mild_overconfidence 呢？', '如果你掌握错觉呢？', '长'.repeat(50) + '？', '真棒！', '？', '', '质量变了。还守恒吗？',
    '你真棒吗？', '你必须再想一下吗？', '可以打分吗？', '能完成测验吗？', '[[probe:ask]]你能自评吗？',
  ]) {
    expect(counterfactualReply(raw)).toBe('如果把刚才的条件反过来，那一步还成立吗？');
  }
});

it('只有真实微验的下一轮允许跳过，不调用模型', async () => {
  const fetch = watchFetch();
  const skip = '真懂了，先跳过';
  expect(planCompanionTurn(skip, [], undefined, enabled, false).probe).toBeUndefined();
  expect(await runCompanionTurn(skip, [], undefined, follow)).toEqual({ message: '好，先跳过。', epistemicOutcome: 'skipped_probe' });
  expect(fetch).not.toHaveBeenCalled();
});

it('仅受控头决定判定，缺失、错位或无效时保留安全正文', () => {
  for (const message of ['对，分母不能为零。', '先看变号的条件。', '我们换个话题。']) {
    expect(evaluateProbeReply(message)).toEqual({ message });
    expect(evaluateProbeReply('[[probe:other]]太棒了！' + message + '[[probe:confirmed]]')).toEqual({ message });
  }
  for (const raw of ['[[probe:stuck]]', '[[probe:confirmed]]过度自信。[[probe:secret]]', '[[probe:stuck]]元[[probe:x]]认知']) {
    expect(evaluateProbeReply(raw)).toEqual({ message: '我们可以先把刚才的条件和结论放在一起看。' });
  }
  expect(evaluateProbeReply('[[probe:confirmed]]对，$4! = 24$，所以结果是 24。再做一题。')).toEqual({
    message: '对，$4! = 24$，所以结果是 24。', outcome: 'confirmed',
  });
  expect(evaluateProbeReply('[[probe:confirmed]]' + '长'.repeat(50))).toEqual({ message: '对，这一步成立。', outcome: 'confirmed' });
  expect(evaluateProbeReply('[[probe:stuck]]' + '长'.repeat(81)).message).toBe('先找出题目里和目标直接相关的一个条件。');
});

it.each([
  ['confirmed', '没错，分母不能为零。'], ['confirmed', '是的，两边同号。'], ['confirmed', '这一步抓住关键了。'],
  ['stuck', '我们可以先回到条件看看。分母能为零吗？'],
])('评估 %s 的流式正文与终态一致，忽略重复标记和多余句子：%s', async (outcome, message) => {
  const frames = [' [[PrO', 'bE: ' + outcome.toUpperCase() + ' ]]\n', '太棒了！[[probe:', outcome + ']]', message, '再试一次。'];
  watchFetch().mockResolvedValue(sseResponse(
    responseFrame({ reasoning_content: '[[probe:stuck]]' }) + frames.map(content => responseFrame({ content })).join('') +
    responseFrame({}, undefined, 'stop') + 'data: [DONE]\r\n\r\n',
  ));
  const chunks: string[] = [], progress: string[] = [], activity: unknown[] = [];
  const result = await runCompanionTurn('不能，因为分母不能为零', [], undefined, {
    ...follow, onTextDelta: d => { chunks.push(d); }, onActivity: a => { activity.push(a); },
    onProgress: async p => { if (p.phase === 'replying') progress.push(p.message); },
  });
  expect(result).toMatchObject({ message, epistemicOutcome: outcome });
  expect(result.hintRung).toBe(outcome === 'stuck' ? 1 : undefined);
  expect(chunks).toEqual([message]);
  expect(progress).toEqual([message]);
  expect(activity).toEqual([]);
});

it('明确卡住直接接第一阶，模型附带标记不能改写结果', async () => {
  mockChat(() => '[[probe:confirmed]]先回到条件。[[probe:other]]');
  const result = await runCompanionTurn('我不确定', [], undefined, follow);
  expect(result).toMatchObject({ message: '先回到条件。', hintRung: 1, epistemicOutcome: 'stuck' });
});

it('耐久回执只存安全正文与独立结果，恢复时无需再调用模型', async () => {
  const fetch = mockChat(() => '[[probe:confirmed]]太棒了！是的，方向不变。[[probe:other]]再试一题。');
  let saved: string | undefined;
  const chunks: string[] = [];
  const run = () => runCompanionTurn('方向不变，因为比例不变', [], undefined, {
    ...follow, onTextDelta: delta => { chunks.push(delta); },
    runEffect: async (step, invoke) => saved ??= await invoke(String(step.index)),
  });
  const result = await run();
  expect(result).toMatchObject({ message: '是的，方向不变。', epistemicOutcome: 'confirmed' });
  expect(saved).not.toMatch(/probe|太棒|再试/i);
  expect(JSON.parse(saved!)).toMatchObject({ content: result.message, epistemicOutcome: 'confirmed' });
  expect(await run()).toEqual(result);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(chunks).toEqual([result.message, result.message]);
});

it('普通轮误带探针标记时逐字流也不泄露，保留图解和引文', async () => {
  const anchors = '[[artifact:mass]][[cite:01ARZ3NDEKTSV4RRFFQ69G5FAV]]';
  const raw = '[[probe:ask]]先看[[probe:unknown]]条件。' + anchors + '[[probe:stu';
  const chunks: string[] = [], progress: string[] = [];
  const stream = guardCompanionStream({
    onTextDelta: d => { chunks.push(d); },
    onProgress: async p => { if (p.phase === 'replying') progress.push(p.message); },
  });
  for (const [index, char] of [...raw].entries()) {
    await stream.onTextDelta(char);
    await stream.onProgress({ phase: 'replying', message: raw.slice(0, index + 1) });
  }
  const { message } = await stream.finish(raw);
  expect(message).toBe('先看条件。' + anchors);
  expect(chunks.join('')).toBe(message);
  expect(progress.every(part => message.startsWith(part))).toBe(true);
});

it('历史微验因检索摘要变化被省略时，保留直接跳过但不启用回答判定', async () => {
  const omitted = { ...follow, prevEpistemicProbeInContext: false };
  expect(planCompanionTurn('真懂了，先跳过', [], undefined, omitted, false).probe).toBe('skip');
  expect(planCompanionTurn('懂了', [], undefined, omitted, false).probe).toBeUndefined();
  expect(planCompanionTurn('会加倍', [], undefined, omitted, false).probe).toBeUndefined();
  expect(planCompanionTurn('我不确定', [], undefined, omitted, false).probe).toBeUndefined();
  const settings = mockSettings({ baseUrl: 'u', model: 'm', activeProviderId: 'default' });
  const base: GuardableTurn = { caseId: 'companion', sessionId: 's1', answer: '懂了', baseUrl: 'u', model: 'm' };
  const submission: GuardableTurn = { ...base, parentId: 't1', answer: '会加倍' };
  const walk = (digest: string) => walkCompanionHistory(
    { submission, settings, grants: [], learningMemoryDigest: digest, slotType: 'teaching.feedback' },
    {
      readPriorTurn: async () => ({
        ref: { learner: 'l' as never, id: factId('01J00000000000000000000001'), rev: 1 as Revision },
        accessEpoch: '1' as Tick, data: { ...base, parentId: null },
      }),
      readReply: async () => ({
        id: 'd1', manifest: { inputs: [] }, memoryBasis: { ids: new Set<string>(), objects: [] },
        value: {
          action: 'companion_reply', message: '如果分母变零呢？', epistemicProbe: true as const,
          learningMemoryDigest: 'digest-old', reads: [],
        },
      }),
      savedExternalWitnesses: async () => [],
      isAssessmentSlot: () => false, isRetentionSlot: () => false,
      readAssessmentBasis: async () => undefined, readRetentionBasis: async () => undefined,
      confirmExternalSend: async () => {}, proofKey: () => '', trackFact: () => {},
      trackAssessment: () => {}, trackRetention: () => {}, trackExternal: () => {}, trackFeedback: () => {},
    },
  );
  const changed = await walk('digest-new');
  expect(changed.messages).toHaveLength(0);
  expect(changed.probeHistory.parentProbe).toBe(true);
  expect(changed.probeHistory.parentProbeInContext).toBeUndefined();
  const same = await walk('digest-old');
  expect(same.messages).toHaveLength(2);
  expect(same.probeHistory.parentProbe).toBe(true);
  expect(same.probeHistory.parentProbeInContext).toBe(true);
});

it('长讲解或薄弱、未测概念可独立触发一句轻验，无需历史自评', async () => {
  const history = [{ role: 'assistant' as const, content: '速度变为原来的一半，走同样的路程所需时间就会加倍。'.repeat(4) }];
  const question = '哦原来如此，我懂了，换下一个吧';
  for (const targetConceptState of ['fragile', 'untested'] as const) {
    const options = { ...deps, teachingCraft: { targetConceptState } };
    expect(planCompanionTurn(question, [], undefined, options, false).probe).toBe('ask');
    expect(planCompanionTurn('我懂了，为什么时间加倍？', history, undefined, options, false).probe).toBeUndefined();
  }
  expect(planCompanionTurn(question, history, undefined, deps, false).probe).toBe('ask');
  for (const guard of [{ carePaused: true }, { dialoguePacing: 'stop_grilling_anchor' as const }, { independentTransferSolved: true }]) {
    const options = { ...deps, teachingCraft: { ...guard, targetConceptState: 'fragile' as const } };
    expect(planCompanionTurn(question, history, undefined, options, false).probe).toBeUndefined();
  }
  mockChat(() => '如果路程也减半呢？再来一题。');
  const result = await runCompanionTurn(question, history, undefined, deps);
  expect(result).toMatchObject({ epistemicProbe: true, message: '如果路程也减半呢？' });
  const skipped = await runCompanionTurn('真懂了，先跳过', history, undefined, { ...deps, prevEpistemicProbe: true });
  expect(skipped.epistemicOutcome).toBe('skipped_probe');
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
