import { expect, it, vi } from 'vitest';
import { carePauseSignal, evaluateCrisisSupport } from './crisis-support.ts';
import { runCompanionTurn } from './index.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { companionForegroundSummary, walkCompanionHistory } from './turn-context.ts';
import { createTurnWitnessLedger } from './turn-witness.ts';
import { conversation, deps, mockSettings, stubCompanionPorts } from './test/chat.ts';

it.each(['需要帮助', '[需要帮助]', '  需要帮助  ', '[ 需要帮助 ]'])(
  'offline request %j returns the D10 card and private care pause without a model call', async raw => {
    const support = evaluateCrisisSupport(raw);
    const offline = await runCompanionTurn(raw, [], undefined, {
      ...deps, runEffect: () => Promise.reject(new Error('unexpected model effect')),
    });
    expect([
      support, /\d{3,}/.test(JSON.stringify(support)), offline.carePause,
      JSON.stringify(offline.carePause).includes('需要帮助'), /\d{3,}/.test(offline.message),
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

it('short-circuits offline help before reads, progress, or model effects', async () => {
  const boom = () => { throw new Error('unexpected read'); };
  const feedback = await executeCompanionTurn({
    slotKey: 't', slotType: 's', learningV1: false, grants: [], mcpServers: [], memoryId: 'mem',
    submission: {
      caseId: 'companion', sessionId: 's1', baseUrl: 'u', model: 'm', answer: '需要帮助', classroom: { mode: 'start' },
    },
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
});

it('omits care-paused turns from companion history and manifest retain', async () => {
  const settings = mockSettings({ baseUrl: 'u', model: 'm', activeProviderId: 'default' });
  const { ask, reply, reader } = conversation('s', settings);
  const question = '什么是勾股定理？', answer = '直角三角形两直角边平方和等于斜边平方。';
  ask('t1', question);
  reply('t1', 'r1', answer);
  ask('t2', '我不想活了。');
  reply('t2', 'r2', '需要帮助时告诉我。', { carePause: carePauseSignal });
  const submission = ask('t3', '我好多了，帮我看看这道数学题');
  const history = await walkCompanionHistory({ submission, settings, grants: [], memoryId: 'mem', slotType: 'reply' },
    reader);
  history.retain.forEach(fn => fn());
  expect(history.focusId).toBeUndefined();
  expect(history.messages).toEqual([{ role: 'user', content: question }, { role: 'assistant', content: answer }]);
  for (const track of [reader.trackFact, reader.trackFeedback]) {
    expect(track.mock.calls.map(([id]) => id)).toEqual(['t1']);
  }
});
