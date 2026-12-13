import { expect, it } from 'vitest';
import { deriveAutonomyReadiness, resolveHintRungSafetyFallback, type AutonomyGuardState } from './autonomy-fading.ts';
import { deriveDialoguePacingMode } from './dialogue-pacing.ts';

const solo = {
  domain: '数学', independentSolveStreak: 6, recentIndependentAccuracy: 1, recentAttemptCount: 6, craftCardTactics: [],
};
const cases: [AutonomyGuardState, string | null][] = [
  [{ localHour: 21.5 }, 'tired_night'],
  [{ localHour: 4.99 }, 'tired_night'],
  [{ localHour: 10, hoursToExam: 48 }, 'pre_exam_48h'],
  [{ localHour: 23, carePaused: true }, 'care_paused'],
  [{ localHour: 12, frictionSignalActive: true }, 'friction_signal'],
  [{ localHour: 12, consecutiveFailures: 2 }, 'failure_slope'],
  [{ localHour: 5, consecutiveFailures: 1, hoursToExam: 48.01 }, null],
];
it.each(cases)('提示与脱拐共用安全判定 %j → %s', (guard, expected) => {
  const decision = deriveAutonomyReadiness(solo, guard);
  expect(resolveHintRungSafetyFallback(guard)).toBe(expected);
  expect(decision.safetyFallbackReason).toBe(expected);
  expect(deriveDialoguePacingMode(decision, {}, true).mode).toBe(expected ? 'stop_grilling_anchor' : 'free_coexplore');
});

it('未提交的书写保留留白，提交后回到微问，主动止损优先于共探', () => {
  const ready = deriveAutonomyReadiness(solo, { localHour: 12 });
  expect(deriveDialoguePacingMode(ready, { isScratching: true })).toMatchObject({ mode: 'leave_space', muteThisTurn: true });
  expect(deriveDialoguePacingMode(ready).mode).toBe('gentle_probe');
  expect(deriveDialoguePacingMode(ready, {}, true).mode).toBe('free_coexplore');
  expect(deriveDialoguePacingMode(ready, { frustrationCue: '不想猜了' }, true).mode).toBe('stop_grilling_anchor');
});
