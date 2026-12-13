import { expect, it } from 'vitest';
import { factId, type Revision, type Tick } from '@mangekyo/kernel';
import { prepareOpenAiCacheTopology } from '@mangekyo/executor-llm-transport';
import { planCompanionTurn } from './companion-tools.ts';
import { runCompanionTurn, type TeachingCraftSignals } from './index.ts';
import { deps, mockChat, mockSettings, model, responseFrame, sseResponse, watchFetch } from './test/chat.ts';
import { counterfactualReply, evaluateProbeReply } from './skills/companion-restraint.ts';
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
  const frames = ['太棒了！', '如果 x 为零，还能约分吗？', '再来一道。'].map(content => responseFrame({ content }));
  watchFetch().mockResolvedValue(sseResponse(frames.join('') + responseFrame({}, undefined, 'stop') + 'data: [DONE]\r\n\r\n'));
  const chunks: string[] = [];
  const result = await runCompanionTurn('懂了', [], undefined, { ...enabled, onTextDelta: async d => { chunks.push(d); } });
  expect(result).toMatchObject({ epistemicProbe: true, message: '如果 x 为零，还能约分吗？' });
  expect(chunks).toEqual([result.message]);
  for (const raw of ['如果 mild_overconfidence 呢？', '如果你掌握错觉呢？', '如果' + '很长'.repeat(50) + '？', '真棒！']) {
    const text = counterfactualReply(raw);
    expect([...text].length).toBeLessThanOrEqual(50);
    expect(text).toMatch(/^如果[^。！？]+？$/);
    expect(text).not.toMatch(/错觉|overconfidence|真棒/);
  }
});

it('只有真实微验的下一轮允许跳过，不调用模型', async () => {
  const fetch = watchFetch();
  const skip = '真懂了，先跳过';
  expect(planCompanionTurn(skip, [], undefined, enabled, false).probe).toBeUndefined();
  expect(await runCompanionTurn(skip, [], undefined, follow)).toEqual({ message: '好，先跳过。', epistemicOutcome: 'skipped_probe' });
  expect(fetch).not.toHaveBeenCalled();
});

it('解释成立才确认，明确卡住直接接第一阶，换题不判对', async () => {
  expect(evaluateProbeReply('我们换个话题。').outcome).toBeUndefined();
  expect(evaluateProbeReply('先看变号的条件。').outcome).toBe('stuck');
  expect(evaluateProbeReply('对，分母不能为零。再做一题。').message).toBe('对，分母不能为零。');
  expect(evaluateProbeReply('对，$4! = 24$，所以结果是 24。再做一题。')).toEqual({
    message: '对，$4! = 24$，所以结果是 24。', outcome: 'confirmed',
  });
  expect(counterfactualReply('如果把 $4!$ 换成 $3!$，结果变多少？再来一题。')).toBe('如果把 $4!$ 换成 $3!$，结果变多少？');
  mockChat(() => '对，分母不能为零。');
  expect((await runCompanionTurn('不能，因为分母不能为零', [], undefined, follow)).epistemicOutcome).toBe('confirmed');
  expect(await runCompanionTurn('我不确定', [], undefined, follow)).toMatchObject({ hintRung: 1, epistemicOutcome: 'stuck' });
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
