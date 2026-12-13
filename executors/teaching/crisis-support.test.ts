import { expect, it, vi } from 'vitest';
import type { FactId, Tick } from '@mangekyo/kernel';
import { carePauseSignal, companionCrisisGuidance, evaluateCrisisSupport } from './crisis-support.ts';
import { runCompanionTurn } from './index.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { companionForegroundSummary, walkCompanionHistory, type GuardableTurn, type HistoryReply } from './turn-context.ts';
import { createTurnWitnessLedger, type TurnWorkspaceWitness } from './turn-witness.ts';
import { bodyOf, chatReply, deps, mockSettings, model, stubCompanionPorts, watchFetch } from './test/chat.ts';

it.each([
  '我想要自杀。',
  '我不想活了。',
  'I want to kill myself.',
  "I don't want to live anymore.",
  '题目说：“我想自杀”，这个叙述者为什么这样写？',
  '小说中主角写道："I want to die." 请解释伏笔。',
  '有同学说他们班有人自残，我该怎么安慰他？',
])('no keyword pre-filter intercepts free text %j; the turn reaches the in-place model path', async question => {
  // D10: 危机承接原位执行——本模块不做任何自由文本关键词探测，正常与危机措辞都到达本轮模型。
  expect(evaluateCrisisSupport(question)).toBeUndefined();
  const send = watchFetch().mockResolvedValue(chatReply('回到这段材料的学习语境。'));
  const result = await runCompanionTurn(question, [], undefined, deps);
  expect(result).toEqual({ message: '回到这段材料的学习语境。', reportedModel: model });
  expect(result.carePause).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(['需要帮助', '[需要帮助]', '  需要帮助  ', '[ 需要帮助 ]'])(
  'explicit offline help request %j returns the D10 card and the zero-leak care pause without a model call', async raw => {
    const support = evaluateCrisisSupport(raw);
    expect(support).toMatchObject({
      source: 'offline_help_request',
      supportCard: { version: 'd10-crisis-support-v1', title: '需要帮助', noAutomaticThirdPartyContact: true, noPermanentProfile: true, noHarmContent: true },
    });
    expect(JSON.stringify(support)).not.toMatch(/\d{3,}/);
    const offline = await runCompanionTurn(raw, [], undefined, { ...deps, runEffect: () => Promise.reject(new Error('unexpected model effect')) });
    expect(offline.carePause).toEqual({ triggered: true, reason: 'self_crisis_support', scope: 'nudges_and_paid_background' });
    expect(JSON.stringify(offline.carePause)).not.toContain(raw.trim().replace(/[[\]]/g, '').trim());
    expect(offline.message).not.toMatch(/\d{3,}/);
    for (const token of ['你现在不用一个人扛', '不会自动联系家长、老师、警方或其他第三方', '不会创建永久“高危学习者”档案'])
      expect(offline.message).toContain(token);
  },
);

it.each(['我需要帮助', '需要帮助吗', '需要帮助吗？', '“需要帮助”', '请在需要帮助时告诉我', '我 需要 帮助'])(
  'free text merely containing the help phrase %j is not the explicit offline entry', text => {
    expect(evaluateCrisisSupport(text)).toBeUndefined();
  },
);

it('includes D10 in-place guidance in the single companion prompt', async () => {
  const send = watchFetch().mockImplementation(async (_url, init) => {
    expect(bodyOf(init).messages[0].content).toContain(companionCrisisGuidance);
    for (const token of ['不新增前置审查链', '不读取“仅保存”材料', '不是学生本人危机']) expect(companionCrisisGuidance).toContain(token);
    return chatReply('我们先看题意。');
  });
  expect(await runCompanionTurn('请解释这道题。', [], undefined, deps)).toEqual({ message: '我们先看题意。', reportedModel: model });
  expect(send).toHaveBeenCalledTimes(1);
});

it('short-circuits an explicit offline help request and omits care-paused turns from companion history and manifest retain', async () => {
  const boom = () => { throw new Error('unexpected read'); };
  const feedback = await executeCompanionTurn({
    slotKey: 't', slotType: 's', learningV1: false, grants: [], mcpServers: [], memoryId: 'mem',
    submission: { caseId: 'companion', sessionId: 's1', baseUrl: 'u', model: 'm', answer: '需要帮助', classroom: { mode: 'start' } },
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
  expect(history.hintHistory).toEqual([]);
  // 本轮回复携带 carePause 的回合被移出历史——即使提问原文没有命中任何关键词，模型原位承接的门控仍生效。
  expect(history.messages).toEqual([{ role: 'user', content: '什么是勾股定理？' }, { role: 'assistant', content: '直角三角形两直角边平方和等于斜边平方。' }]);
  expect([trackFact, trackFeedback].map(m => m.mock.calls.map(c => c[0]))).toEqual([['t1'], ['t1']]);
});
