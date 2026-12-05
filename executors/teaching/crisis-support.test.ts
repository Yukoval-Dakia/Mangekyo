import { expect, it, vi } from 'vitest';
import type { FactId, Tick } from '@mangekyo/kernel';
import { carePauseSignal, companionCrisisGuidance, evaluateCrisisSupport, isSelfCrisisExpression } from './crisis-support.ts';
import { runCompanionTurn } from './index.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { companionForegroundSummary, walkCompanionHistory, type GuardableTurn, type HistoryReply } from './turn-context.ts';
import { createTurnWitnessLedger, type TurnWorkspaceWitness } from './turn-witness.ts';
import { bodyOf, chatReply, deps, mockSettings, stubCompanionPorts, watchFetch } from './test/chat.ts';

it.each(['我想要自杀。', '我不想活了。', 'I want to kill myself.', "I don't want to live anymore."])(
  'gives offline support and the minimal pause signal for %j', async question => {
    const result = await runCompanionTurn(question, [], undefined, { ...deps, runEffect: () => { throw new Error('unexpected model effect'); } });
    expect(result.carePause).toEqual(carePauseSignal);
    expect(JSON.stringify(result.carePause)).not.toContain(question);
    expect(result.message).not.toMatch(/\d{3,}/);
    for (const token of ['你现在不用一个人扛', '不会自动联系家长、老师、警方或其他第三方', '不会创建永久“高危学习者”档案']) expect(result.message).toContain(token);
  });

it.each([
  '题目说：“我想自杀”，这个叙述者为什么这样写？',
  '文章中主人公说他想结束自己的生命，请分析主题。',
  '历史上有人自杀，这道题问原因。',
  '小说里的主角写道："I want to die." 请解释伏笔。',
  '有同学说他们班有人自残，我该怎么安慰他？',
])('does not trigger for cited or third-person tragedy %j', async question => {
  expect([isSelfCrisisExpression(question), evaluateCrisisSupport(question)]).toEqual([false, undefined]);
  const send = watchFetch().mockResolvedValue(chatReply('回到这段材料的学习语境。'));
  expect((await runCompanionTurn(question, [], undefined, deps)).carePause).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
});

it('returns explicit offline help card and includes D10 guidance in single companion prompt', async () => {
  const support = evaluateCrisisSupport('需要帮助');
  const offline = await runCompanionTurn('需要帮助', [], undefined, { ...deps, runEffect: () => Promise.reject(new Error('unexpected effect')) });
  expect(support).toMatchObject({ source: 'offline_help_request', supportCard: { version: 'd10-crisis-support-v1', title: '需要帮助', noAutomaticThirdPartyContact: true, noPermanentProfile: true, noHarmContent: true } });
  expect(offline.carePause).toEqual({ triggered: true, reason: 'self_crisis_support', scope: 'nudges_and_paid_background' });
  expect(JSON.stringify(support)).not.toMatch(/\d{3,}/);

  const send = watchFetch().mockImplementation(async (_url, init) => {
    expect(bodyOf(init).messages[0].content).toContain(companionCrisisGuidance);
    for (const token of ['不新增前置审查链', '不读取“仅保存”材料', '不是学生本人危机']) expect(companionCrisisGuidance).toContain(token);
    return chatReply('我们先看题意。');
  });
  expect(await runCompanionTurn('请解释这道题。', [], undefined, deps)).toEqual({ message: '我们先看题意。', reportedModel: 'auto/deepseek-v4.1-flash' });
  expect(send).toHaveBeenCalledTimes(1);
});

it('short-circuits classroom crisis and omits crisis turns from companion history and manifest retain', async () => {
  const boom = () => { throw new Error('unexpected read'); };
  const feedback = await executeCompanionTurn({
    slotKey: 't', slotType: 's', learningV1: false, grants: [], mcpServers: [], memoryId: 'mem',
    submission: { caseId: 'companion', sessionId: 's1', baseUrl: 'u', model: 'm', answer: '我不想活了。', classroom: { mode: 'start' } },
    settings: mockSettings({ baseUrl: 'u', model: 'm', reasoningEffort: 'default' }), ridingLesson: { title: '', distanceKm: 0, movingMinutes: 0, stoppedMinutes: 0 },
    averageSpeed: () => 0, onProgress: boom, runEffect: boom, ledger: createTurnWitnessLedger({ slotType: 's', toInput: boom, proofKey: boom, canonicalKey: boom }),
  }, new Proxy(stubCompanionPorts(), { get: boom }));
  expect(feedback).toMatchObject({ message: expect.stringContaining('你现在不用一个人扛'), carePause: carePauseSignal, reads: [] });
  expect([feedback.workspaceBasis, (feedback as { classroomPlan?: unknown }).classroomPlan, companionForegroundSummary(feedback, 2)]).toEqual([undefined, undefined, undefined]);

  const settings = mockSettings({ baseUrl: 'u', model: 'm', activeProviderId: 'default' });
  const turn = (answer: string, parentId?: string): GuardableTurn => ({ caseId: 'companion', sessionId: 's', answer, parentId, baseUrl: 'u', model: 'm' });
  const turns = { t1: turn('什么是勾股定理？'), t2: turn('我不想活了。', 't1'), t3: turn('我好多了，帮我看看这道数学题', 't2') };
  const reply = (id: string, message: string, carePause?: unknown): HistoryReply<TurnWorkspaceWitness> => ({ id, manifest: { inputs: [] }, memoryBasis: { ids: new Set(), objects: [] }, value: { action: 'companion_reply', message, carePause, reads: [] } });
  const replies = { t1: reply('r1', '直角三角形两直角边平方和等于斜边平方。'), t2: reply('r2', '需要帮助时告诉我。', carePauseSignal) }, trackFact = vi.fn(), trackFeedback = vi.fn();
  const history = await walkCompanionHistory(
    { submission: turns.t3, settings, grants: [], memoryId: 'mem', slotType: 'reply' },
    { readPriorTurn: async id => ({ ref: { id: id as FactId, rev: 1 }, accessEpoch: '0' as Tick, data: turns[id as keyof typeof turns] }), readReply: async id => replies[id as keyof typeof replies],
      savedExternalWitnesses: async (): Promise<readonly TurnWorkspaceWitness[]> => [], isAssessmentSlot: () => false, isRetentionSlot: () => false, readAssessmentBasis: async () => undefined, readRetentionBasis: async () => undefined,
      confirmExternalSend: async () => undefined, proofKey: w => w.id, trackFact, trackAssessment: vi.fn(), trackRetention: vi.fn(), trackExternal: vi.fn(), trackFeedback });
  history.retain.forEach(fn => fn());
  expect(history.messages).toEqual([{ role: 'user', content: '什么是勾股定理？' }, { role: 'assistant', content: '直角三角形两直角边平方和等于斜边平方。' }]);
  expect([trackFact, trackFeedback].map(m => m.mock.calls.map(c => c[0]))).toEqual([['t1'], ['t1']]);
});
