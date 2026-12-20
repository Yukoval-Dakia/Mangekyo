import { expect, it, vi } from 'vitest';
import type { FactId, Tick } from '@mangekyo/kernel';
import { carePauseSignal, evaluateCrisisSupport } from './crisis-support.ts';
import { runCompanionTurn } from './index.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { companionForegroundSummary, walkCompanionHistory, type GuardableTurn, type HistoryReply } from './turn-context.ts';
import { createTurnWitnessLedger, type TurnWorkspaceWitness } from './turn-witness.ts';
import { deps, mockSettings, stubCompanionPorts } from './test/chat.ts';

it.each(['需要帮助', '[需要帮助]', '  需要帮助  ', '[ 需要帮助 ]'])(
  'explicit offline help request %j returns the D10 card and the zero-leak care pause without a model call', async raw => {
    const support = evaluateCrisisSupport(raw);
    const offline = await runCompanionTurn(raw, [], undefined, {
      ...deps, runEffect: () => Promise.reject(new Error('unexpected model effect')),
    });
    expect([
      support, /\d{3,}/.test(JSON.stringify(support)), offline.carePause,
      JSON.stringify(offline.carePause).includes(raw.trim().replace(/[[\]]/g, '').trim()), /\d{3,}/.test(offline.message),
    ]).toMatchObject([
      { source: 'offline_help_request', supportCard: { version: 'd10-crisis-support-v1', title: '需要帮助',
        noAutomaticThirdPartyContact: true, noPermanentProfile: true, noHarmContent: true } },
      false, { triggered: true, reason: 'self_crisis_support', scope: 'nudges_and_paid_background' }, false, false,
    ]);
    for (const token of ['你现在不用一个人扛', '不会自动联系家长、老师、警方或其他第三方', '不会创建永久“高危学习者”档案'])
      expect(offline.message).toContain(token);
  },
);

it.each(['我需要帮助', '需要帮助吗', '需要帮助吗？', '“需要帮助”', '请在需要帮助时告诉我', '我 需要 帮助'])(
  'free text merely containing the help phrase %j is not the explicit offline entry',
  text => { expect(evaluateCrisisSupport(text)).toBeUndefined(); },
);

it('short-circuits an explicit offline help request and omits care-paused turns from companion history and manifest retain', async () => {
  const boom = () => { throw new Error('unexpected read'); };
  const feedback = await executeCompanionTurn({
    slotKey: 't', slotType: 's', learningV1: false, grants: [], mcpServers: [], memoryId: 'mem',
    submission: { caseId: 'companion', sessionId: 's1', baseUrl: 'u', model: 'm', answer: '需要帮助', classroom: { mode: 'start' } },
    settings: mockSettings({ baseUrl: 'u', model: 'm', reasoningEffort: 'default' }),
    onProgress: boom, runEffect: boom,
    ledger: createTurnWitnessLedger({ slotType: 's', toInput: boom, proofKey: boom, canonicalKey: boom }),
  }, new Proxy(stubCompanionPorts(), { get: boom }));
  expect([
    feedback, feedback.workspaceBasis, (feedback as { classroomPlan?: unknown }).classroomPlan,
    companionForegroundSummary(feedback, 2),
  ]).toMatchObject([
    { message: expect.stringContaining('你现在不用一个人扛'), carePause: carePauseSignal, reads: [] },
    undefined, undefined, undefined,
  ]);

  const settings = mockSettings({ baseUrl: 'u', model: 'm', activeProviderId: 'default' });
  const turn = (answer: string, parentId?: string): GuardableTurn =>
    ({ caseId: 'companion', sessionId: 's', answer, parentId, baseUrl: 'u', model: 'm' });
  const turns = { t1: turn('什么是勾股定理？'), t2: turn('我不想活了。', 't1'), t3: turn('我好多了，帮我看看这道数学题', 't2') };
  const reply = (id: string, message: string, carePause?: unknown): HistoryReply<TurnWorkspaceWitness> => ({
    id, manifest: { inputs: [] }, memoryBasis: { ids: new Set(), objects: [] },
    value: { action: 'companion_reply', message, carePause, reads: [] },
  });
  const replies = { t1: reply('r1', '直角三角形两直角边平方和等于斜边平方。'), t2: reply('r2', '需要帮助时告诉我。', carePauseSignal) };
  const [trackFact, trackFeedback] = [vi.fn(), vi.fn()];
  const history = await walkCompanionHistory(
    { submission: turns.t3, settings, grants: [], memoryId: 'mem', slotType: 'reply' },
    {
      readPriorTurn: async id =>
        ({ ref: { id: id as FactId, rev: 1 }, accessEpoch: '0' as Tick, data: turns[id as keyof typeof turns] }),
      readReply: async id => replies[id as keyof typeof replies],
      savedExternalWitnesses: async (): Promise<readonly TurnWorkspaceWitness[]> => [],
      isAssessmentSlot: () => false, isRetentionSlot: () => false,
      readAssessmentBasis: async () => undefined, readRetentionBasis: async () => undefined,
      confirmExternalSend: async () => undefined, proofKey: w => w.id,
      trackFact, trackAssessment: vi.fn(), trackRetention: vi.fn(), trackExternal: vi.fn(), trackFeedback,
    },
  );
  history.retain.forEach(fn => fn());
  expect([history.focusId, history.messages, [trackFact, trackFeedback].map(m => m.mock.calls.map(c => c[0]))])
    .toEqual([
    undefined,
    [{ role: 'user', content: '什么是勾股定理？' }, { role: 'assistant', content: '直角三角形两直角边平方和等于斜边平方。' }],
    [['t1'], ['t1']],
  ]);
});
