import { DIALOGUE_PACING } from '@mangekyo/contracts';
import {
  deleteSessionEffects, isRecord, listEffectRows, recordCompletedEffect, stableId, type CommandHooks, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { isUlid, optionalRecord } from '@mangekyo/module-activity/views/validation';
import { resolveHintRungSafetyFallback } from '@mangekyo/module-learner/views/autonomy-fading';
import {
  deriveDialoguePacingMode, type DialogueExplorationEntry, type DialogueFrustrationSignal, type DialogueQuestionType,
} from '@mangekyo/module-learner/views/dialogue-pacing';

export type EphemeralScratchDraft = {
  readonly cropMode: 'lasso' | 'ink'; readonly title: string; readonly strokeCount: number;
  readonly questionId?: string; readonly paperId?: string; readonly blockId?: string; readonly expiresAt: number;
};
const lifetime = 15 * 60_000;
const boundedStr = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

export function parseEphemeralScratchDraft(input: unknown, now = Date.now()): EphemeralScratchDraft | undefined {
  const o = optionalRecord(input);
  if (!o) return undefined;
  const title = boundedStr(o.title, 160);
  const strokeCount = typeof o.strokeCount === 'number' && Number.isSafeInteger(o.strokeCount) && o.strokeCount > 0
    ? Math.min(o.strokeCount, 10_000) : 0;
  if (!title || !strokeCount) return undefined;
  const questionId = boundedStr(o.questionId, 80), blockId = boundedStr(o.blockId, 80);
  const paperId = isUlid(o.paperId) ? o.paperId : undefined;
  return {
    cropMode: o.cropMode === 'lasso' ? 'lasso' : 'ink', title, strokeCount, expiresAt: now + lifetime,
    ...(questionId ? { questionId } : {}), ...(paperId ? { paperId } : {}), ...(blockId ? { blockId } : {}),
  };
}

const scratchLabel = 'local:turn-scratch-v1';
const burstLabel = 'local:turn-burst-v1';
const cueLabel = 'local:turn-pacing-cue-v1';

// Client pacing hints may only request safe de-escalation; never unlock free_coexplore from untrusted client fields.
export function parseTurnPacingCue(raw: unknown, now = Date.now()) {
  const o = optionalRecord(raw);
  if (!o) return undefined;
  const questionType = o.questionType === 'not_understood' ? 'not_understood' as const : undefined;
  const frustrationSignal = o.frustrationSignal === 'explicit' ? 'explicit' as const : undefined;
  if (!questionType && !frustrationSignal) return undefined;
  return {
    ...(questionType ? { questionType } : {}),
    ...(frustrationSignal ? { frustrationSignal } : {}),
    expiresAt: now + lifetime,
  };
}

export function revisionBurst(raw: unknown, focus: readonly unknown[], now = Date.now()) {
  const count = optionalRecord(raw)?.draftRevisionCount;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) ||
      count < DIALOGUE_PACING.revisionBurst || count > DIALOGUE_PACING.maxDraftRevisions) return;
  return { focus: stableId('turn-focus', JSON.stringify(focus)), expiresAt: now + lifetime };
}

export function withTurnHints(
  hooks: CommandHooks, turnId: string, raw: unknown, focus: readonly unknown[], scratch?: EphemeralScratchDraft,
): CommandHooks {
  const burst = revisionBurst(raw, focus);
  const cue = parseTurnPacingCue(raw);
  const summary = scratch && { ...scratch };
  if (summary) delete summary.paperId;
  if (!scratch && !burst && !cue) return hooks;
  return {
    ...hooks,
    async onFactsChanged(tx, tick, changes) {
      await hooks.onFactsChanged(tx, tick, changes);
      if (!changes.some(c => c.kind === 'create' && c.factType === 'activity.studyTurn' && c.ref.id === turnId)) return;
      for (const [label, value, limit] of [
        [scratchLabel, summary, 32], [burstLabel, burst, 64], [cueLabel, cue, 64],
      ] as const) {
        const scope = { ownerKind: 'session' as const, label, stepKey: 'submitted' };
        if (value) await recordCompletedEffect(tx, tick, { ...scope, ownerId: turnId, input: null, result: value });
        const rows = await listEffectRows(tx, scope);
        for (const [i, { ownerId, result }] of rows.entries()) {
          if (i >= limit || !isRecord(result) || Number(result.expiresAt) <= Date.now())
            await deleteSessionEffects(tx, { ownerId, label });
        }
      }
    },
  };
}

export const clearTurnScratch = (tx: ReadTransaction, ownerId: string) =>
  deleteSessionEffects(tx, { ownerId, label: scratchLabel });

type Burst = ReturnType<typeof revisionBurst>;
export function sameProblemStuckRounds(current: Burst, prior: Burst, now = Date.now()) {
  if (!current || current.expiresAt <= now) return 0;
  return prior && prior.expiresAt > now && prior.focus === current.focus ? 2 : 1;
}

export async function readTurnHints(tx: ReadTransaction, turnId: string, parent: string | null, now = Date.now()) {
  const rows = await listEffectRows(tx, {
    ownerKind: 'session', ownerIds: parent ? [turnId, parent] : [turnId], labels: [scratchLabel, burstLabel, cueLabel],
    state: 'done',
  });
  const burst = (id: string | null) => {
    const value = rows.find(row => row.ownerId === id && row.label === burstLabel)?.result;
    return isRecord(value) && typeof value.focus === 'string' && typeof value.expiresAt === 'number'
      ? { focus: value.focus, expiresAt: value.expiresAt } : undefined;
  };
  const value = rows.find(row => row.ownerId === turnId && row.label === scratchLabel)?.result;
  const scratch = isRecord(value) && typeof value.expiresAt === 'number' && value.expiresAt > now
    ? parseEphemeralScratchDraft(value, value.expiresAt - lifetime) : undefined;
  const rawCue = rows.find(row => row.ownerId === turnId && row.label === cueLabel)?.result;
  const cue = isRecord(rawCue) && typeof rawCue.expiresAt === 'number' && rawCue.expiresAt > now
    ? parseTurnPacingCue(rawCue, rawCue.expiresAt - lifetime) : undefined;
  return {
    scratch, rounds: sameProblemStuckRounds(burst(turnId), burst(parent), now),
    ...(cue?.questionType ? { questionType: cue.questionType } : {}),
    ...(cue?.frustrationSignal ? { frustrationSignal: cue.frustrationSignal } : {}),
  };
}

export function localHourAt(nowMs: number, timeZone: string) {
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const [hour, minute] = localTime.format(nowMs).split(':').map(Number);
  return hour! + minute! / 60;
}

export type TurnPacingInput = Readonly<{
  nowMs: number;
  timeZone: string;
  hoursToExam: number | null;
  consecutiveFailures: number;
  carePaused: boolean;
  sameProblemStuckRounds: number;
  overriddenByLearner: boolean;
  explorationEntry?: DialogueExplorationEntry;
  questionType?: DialogueQuestionType;
  frustrationSignal?: DialogueFrustrationSignal;
}>;

export function resolveTurnPacing(input: TurnPacingInput) {
  const {
    sameProblemStuckRounds, overriddenByLearner, hoursToExam, consecutiveFailures, carePaused,
    explorationEntry, questionType, frustrationSignal,
  } = input;
  const guard = {
    localHour: localHourAt(input.nowMs, input.timeZone), hoursToExam, consecutiveFailures, carePaused,
    frictionSignalActive: sameProblemStuckRounds >= DIALOGUE_PACING.stuckRounds,
  };
  const safetyFallbackReason = resolveHintRungSafetyFallback(guard);
  const decision = deriveDialoguePacingMode(
    { safetyFallbackReason, overriddenByLearner },
    {
      sameProblemStuckRounds,
      ...(explorationEntry ? { explorationEntry } : {}),
      ...(questionType ? { questionType } : {}),
      ...(frustrationSignal ? { frustrationSignal } : {}),
    },
  );
  return { ...decision, guard };
}
