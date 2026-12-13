import { resolveHintRungSafetyFallback } from '@mangekyo/module-learner/views/autonomy-fading';
import { isHypothesisBoundaryQuestion } from '@mangekyo/module-learner/views/curiosity-isolation';
import { deriveDialoguePacingMode } from '@mangekyo/module-learner/views/dialogue-pacing';

// A submitted turn ends local silence. Keep only the revision burst and focus for its direct successor.
const bursts = new Map<string, { focus: string; expiresAt: number }>();
const lifetime = 15 * 60_000;

export function rememberRevisionBurst(turnId: string, raw: unknown, focus: string, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || !('draftRevisionCount' in raw)) return;
  const count = raw.draftRevisionCount;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 3 || count > 10_000) return;
  for (const [id, entry] of bursts) if (entry.expiresAt <= now) bursts.delete(id);
  if (bursts.has(turnId)) return;
  if (bursts.size >= 64) bursts.delete(bursts.keys().next().value!);
  bursts.set(turnId, { focus, expiresAt: now + lifetime });
}

export function sameProblemStuckRounds(turnId: string, parentId: string | null, now = Date.now()) {
  const current = bursts.get(turnId);
  if (!current || current.expiresAt <= now) return 0;
  const prior = parentId && bursts.get(parentId);
  return prior && prior.expiresAt > now && prior.focus === current.focus ? 2 : 1;
}

export function localHourAt(nowMs: number, timeZone: string) {
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const [hour, minute] = localTime.format(nowMs).split(':').map(Number);
  return hour! + minute! / 60;
}

export function resolveTurnPacing(input: {
  nowMs: number; timeZone: string; hoursToExam: number | null; consecutiveFailures: number;
  carePaused: boolean; sameProblemStuckRounds: number; overriddenByLearner: boolean;
}, question: string) {
  const { sameProblemStuckRounds, overriddenByLearner, hoursToExam, consecutiveFailures, carePaused } = input;
  const guard = {
    localHour: localHourAt(input.nowMs, input.timeZone), hoursToExam, consecutiveFailures, carePaused,
    frictionSignalActive: sameProblemStuckRounds >= 2,
  };
  const safetyFallbackReason = resolveHintRungSafetyFallback(guard);
  const decision = deriveDialoguePacingMode(
    { safetyFallbackReason, overriddenByLearner },
    { frustrationCue: question, sameProblemStuckRounds },
    question.startsWith('【好奇心旷野】') || isHypothesisBoundaryQuestion(question),
  );
  return { ...decision, guard };
}
