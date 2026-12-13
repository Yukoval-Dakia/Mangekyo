import type { FactId, Outcome, Revision } from '@mangekyo/kernel';
import { measureInterventionLift } from '../../../../modules/learner/test/intervention-lift-v1.ts';
import {
  type InterventionLift,
  type LiftInput,
  type VerificationRef,
} from '../../../../modules/learner/views/intervention-lift.ts';

type EntryInput = {
  readonly playbookId: FactId;
  readonly version: Revision;
  readonly strategyId: string;
  readonly title: string;
  readonly liftInput?: LiftInput;
  readonly usage: {
    readonly deliveredCount: number;
    readonly openedCount: number;
    readonly posttestCompletedCount: number;
  };
};

type EffectivenessItem = {
  readonly playbookId: FactId;
  readonly version: Revision;
  readonly strategyId: string;
  readonly title: string;
  readonly lift: Outcome<InterventionLift>;
  readonly verificationRefs: readonly VerificationRef[];
  readonly understandingProjection?: {
    readonly kind: 'verified_playbook';
    readonly strategyId: string;
    readonly evidenceRefs: readonly VerificationRef[];
  };
};

// Test helper for executors/teaching/test/golden/scout.ts.
export function evaluatePlaybookEffectiveness(entries: readonly EntryInput[]) {
  const verifiedPlaybooks: EffectivenessItem[] = [];
  const inconclusive: EffectivenessItem[] = [];
  for (const entry of entries) {
    let lift: Outcome<InterventionLift> = { kind: 'unknown', reason: 'insufficient_evidence' };
    if (entry.liftInput) {
      try {
        lift = measureInterventionLift(entry.liftInput);
      } catch {
        /* degrade to unknown */
      }
    }
    const verificationRefs = lift.kind === 'value' ? lift.value.verificationRefs : [];
    const verified =
      lift.kind === 'value' &&
      lift.value.verdict === 'positive' &&
      verificationRefs.length > 0 &&
      lift.value.eligible >= 8 &&
      entry.usage.posttestCompletedCount > 0;
    const item: EffectivenessItem = {
      playbookId: entry.playbookId,
      version: entry.version,
      strategyId: entry.strategyId,
      title: entry.title,
      lift,
      verificationRefs,
      ...(verified
        ? {
            understandingProjection: {
              kind: 'verified_playbook',
              strategyId: entry.strategyId,
              evidenceRefs: verificationRefs,
            },
          }
        : {}),
    };
    (verified ? verifiedPlaybooks : inconclusive).push(item);
  }
  return { verifiedPlaybooks, inconclusive };
}
