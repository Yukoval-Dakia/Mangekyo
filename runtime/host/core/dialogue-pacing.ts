import { DIALOGUE_PACING } from '@mangekyo/contracts';
import {
  deleteSessionEffects, isRecord, listEffectRows, recordCompletedEffect, stableId, type CommandHooks, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { isUlid, optionalRecord } from '@mangekyo/module-activity/views/validation';
import { resolveHintRungSafetyFallback } from '@mangekyo/module-learner/views/autonomy-fading';
import { isHypothesisBoundaryQuestion } from '@mangekyo/module-learner/views/curiosity-isolation';
import { deriveDialoguePacingMode } from '@mangekyo/module-learner/views/dialogue-pacing';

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
  const summary = scratch && { ...scratch };
  if (summary) delete summary.paperId;
  if (!scratch && !burst) return hooks;
  return {
    ...hooks,
    async onFactsChanged(tx, tick, changes) {
      await hooks.onFactsChanged(tx, tick, changes);
      if (!changes.some(c => c.kind === 'create' && c.factType === 'activity.studyTurn' && c.ref.id === turnId)) return;
      for (const [label, value, limit] of [[scratchLabel, summary, 32], [burstLabel, burst, 64]] as const) {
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
    ownerKind: 'session', ownerIds: parent ? [turnId, parent] : [turnId], labels: [scratchLabel, burstLabel], state: 'done',
  });
  const burst = (id: string | null) => {
    const value = rows.find(row => row.ownerId === id && row.label === burstLabel)?.result;
    return isRecord(value) && typeof value.focus === 'string' && typeof value.expiresAt === 'number'
      ? { focus: value.focus, expiresAt: value.expiresAt } : undefined;
  };
  const value = rows.find(row => row.ownerId === turnId && row.label === scratchLabel)?.result;
  const scratch = isRecord(value) && typeof value.expiresAt === 'number' && value.expiresAt > now
    ? parseEphemeralScratchDraft(value, value.expiresAt - lifetime) : undefined;
  return { scratch, rounds: sameProblemStuckRounds(burst(turnId), burst(parent), now) };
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
  exploration?: boolean;
}, question: string) {
  const { sameProblemStuckRounds, overriddenByLearner, hoursToExam, consecutiveFailures, carePaused } = input;
  const guard = {
    localHour: localHourAt(input.nowMs, input.timeZone), hoursToExam, consecutiveFailures, carePaused,
    frictionSignalActive: sameProblemStuckRounds >= DIALOGUE_PACING.stuckRounds,
  };
  const safetyFallbackReason = resolveHintRungSafetyFallback(guard);
  const decision = deriveDialoguePacingMode(
    { safetyFallbackReason, overriddenByLearner },
    { frustrationCue: question, sameProblemStuckRounds },
    input.exploration === true || question.startsWith('【好奇心旷野】') || isHypothesisBoundaryQuestion(question),
  );
  return { ...decision, guard };
}
