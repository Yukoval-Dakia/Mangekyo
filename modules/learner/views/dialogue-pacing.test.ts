import { DIALOGUE_PACING } from '@mangekyo/contracts';
import { expect, it } from 'vitest';
import { deriveAutonomyReadiness, type AutonomyFadingDecision } from './autonomy-fading.ts';
import { deriveDialoguePacingMode, dialoguePacingLabel, type DialogueMicroSignals, type DialoguePacingMode } from './dialogue-pacing.ts';
import { isHypothesisBoundaryQuestion } from './curiosity-isolation.ts';

const { revisionBurst, pauseStartMs, pauseEndMs } = DIALOGUE_PACING;
const calm: Pick<AutonomyFadingDecision, 'safetyFallbackReason' | 'overriddenByLearner'> = {
  safetyFallbackReason: null,
  overriddenByLearner: false,
};
const decisionWith = (
  stats: { streak: number; accuracy: number },
  guard: { localHour: number; carePaused?: boolean; consecutiveFailures?: number },
) =>
  deriveAutonomyReadiness(
    {
      domain: '物理',
      independentSolveStreak: stats.streak,
      recentIndependentAccuracy: stats.accuracy,
      recentAttemptCount: 6,
      craftCardTactics: [],
    },
    guard,
  );
const modesOf = (signals: DialogueMicroSignals, decision = calm, boundary = false) => deriveDialoguePacingMode(decision, signals, boundary);
function expectMode(actual: DialoguePacingMode, expected: DialoguePacingMode) {
  expect(actual).toBe(expected);
}

it('gentle_probe is the measured default when nothing signals otherwise', () => {
  const d = modesOf({});
  expectMode(d.mode, 'gentle_probe');
  expect(d.muteThisTurn).toBe(false);
  expect(d.pacingDirective).toContain('最多 1 个');
  expect(d.readonlySummary).toBe('按平常的节奏，轻轻问一句。');
});

it('leave_space when the pen scratch layer is in sustained use, draft bursts, or a short thinking pause; strictly mute', () => {
  for (const signals of [
    { isScratching: true },
    { draftRevisionCount: revisionBurst },
    { draftRevisionCount: 12 },
    { thinkingPauseMs: pauseStartMs },
    { thinkingPauseMs: pauseEndMs - 1 },
    { thinkingPauseMs: 20_000 },
  ]) {
    const d = modesOf(signals);
    expectMode(d.mode, 'leave_space');
    expect(d.muteThisTurn).toBe(true);
    expect(d.readonlySummary).toBe('你正在写，我先不出声。');
    expect(d.pacingDirective).toContain('静默');
    expect(d.pacingDirective).toContain('不问');
  }
  expect(modesOf({ isScratching: false, draftRevisionCount: 2, thinkingPauseMs: 1200 }).mode).toBe('gentle_probe');
  expect(modesOf({ draftRevisionCount: revisionBurst - 1 }).mode).toBe('gentle_probe');
  expect(modesOf({ thinkingPauseMs: pauseStartMs - 1 }).mode).toBe('gentle_probe');
  expect(modesOf({ thinkingPauseMs: pauseEndMs }).mode).toBe('gentle_probe');
  expect(modesOf({ thinkingPauseMs: 120_000 }).mode).toBe('gentle_probe');
});

it('stop_grilling_anchor immediately when frustrated, stuck two rounds, or a safety fallback is active', () => {
  for (const cue of ['算了', '好烦', '看不懂', '不想猜了', '脑子转不动了', '这题算了，太绕了']) {
    const d = modesOf({ frustrationCue: cue });
    expectMode(d.mode, 'stop_grilling_anchor');
    expect(d.muteThisTurn).toBe(false);
    expect(d.pacingDirective).toContain('停追问');
    expect(d.pacingDirective).toContain('不泄题');
  }
  expect(modesOf({ sameProblemStuckRounds: 2 }).mode).toBe('stop_grilling_anchor');
  expect(modesOf({ sameProblemStuckRounds: 1 }).mode).toBe('gentle_probe');
  for (const guard of [{ localHour: 23 }, { localHour: 14, consecutiveFailures: 2 }, { localHour: 14, carePaused: true }]) {
    const decision = decisionWith({ streak: 5, accuracy: 0.9 }, guard);
    expect(decision.safetyFallbackReason).not.toBeNull();
    expect(modesOf({}, decision).mode).toBe('stop_grilling_anchor');
  }
  const exam = deriveAutonomyReadiness(
    { domain: '物理', independentSolveStreak: 5, recentIndependentAccuracy: 0.9, recentAttemptCount: 6, craftCardTactics: [] },
    { localHour: 14, hoursToExam: 20 },
  );
  expect(modesOf({}, exam).mode).toBe('stop_grilling_anchor');
});

it('stop_grilling wins over leave_space and free_coexplore; learner full-support override also stops grilling', () => {
  expect(modesOf({ isScratching: true, frustrationCue: '好烦' }).mode).toBe('stop_grilling_anchor');
  expect(modesOf({ isScratching: true, sameProblemStuckRounds: 3 }).mode).toBe('stop_grilling_anchor');
  expect(modesOf({ sameProblemStuckRounds: 2 }, calm, true).mode).toBe('stop_grilling_anchor');
  expect(modesOf({ frustrationCue: '算了' }, calm, true).mode).toBe('stop_grilling_anchor');
  expect(modesOf({}, calm, true).mode).toBe('free_coexplore');
  expect(modesOf({}, { safetyFallbackReason: null, overriddenByLearner: true }).mode).toBe('stop_grilling_anchor');
});

it('free_coexplore when the learner crosses into the curiosity boundary or asks a hypothesis question', () => {
  const d = modesOf({}, calm, true);
  expectMode(d.mode, 'free_coexplore');
  expect(d.muteThisTurn).toBe(false);
  expect(d.pacingDirective).toContain('解除追问束缚');
  expect(d.pacingDirective).toContain('不计应试掌握度');
  expect(isHypothesisBoundaryQuestion('如果摩擦力不存在，这里还会平衡吗？')).toBe(true);
  expect(isHypothesisBoundaryQuestion('假如斜面倾角趋近于 90° 会怎样？')).toBe(true);
  expect(isHypothesisBoundaryQuestion('为什么这里不能直接用动能定理？')).toBe(true);
  expect(isHypothesisBoundaryQuestion('这题第二步怎么列式？')).toBe(false);
  expect(isHypothesisBoundaryQuestion('')).toBe(false);
  expect(modesOf({ isScratching: true }).mode).toBe('leave_space');
});

it('covers all four states and never leaks draft text into any output', () => {
  const draftLike = '设斜面倾角为θ，对物块受力分析，mg sinθ - f = ma，这是未提交的草稿原文';
  const d = deriveDialoguePacingMode(calm, {
    isScratching: true,
    draftRevisionCount: 9,
    thinkingPauseMs: 8000,
    sameProblemStuckRounds: 0,
    ...(Object.fromEntries([
      ['draft', draftLike],
      ['keystrokes', draftLike],
    ]) as Record<string, string>),
  });
  const wire = JSON.stringify(d);
  for (const key of ['draft', 'keystrokes', 'mg sinθ', '未提交的草稿原文']) expect(wire).not.toContain(key);
  expect(Object.keys(d).sort()).toEqual(['mode', 'muteThisTurn', 'pacingDirective', 'readonlySummary']);
  for (const signals of [{}, { isScratching: true }, { frustrationCue: '算了' }]) {
    const decision = deriveDialoguePacingMode(calm, signals, false);
    expect(decision.pacingDirective).not.toContain('草稿');
    expect(dialoguePacingLabel(decision.mode).length).toBeLessThanOrEqual(7);
  }
});
