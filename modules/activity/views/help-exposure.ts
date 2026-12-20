import type { FactRef, Tick } from '@mangekyo/kernel';
import { helpAppliesTo, sameHelpRef, sameHelpTarget, type HelpExposureEvent, type HelpPresentation, type HelpTarget } from './help-exposure-values.ts';

export const HELP_SCAFFOLD_TIERS = ['socratic_nudge', 'faded_step_relay', 'full_reveal_deferred'] as const;
export type HelpScaffoldTier = (typeof HELP_SCAFFOLD_TIERS)[number];

export const isLateralIntuitionKind = (kind: HelpPresentation['step']['kind']): boolean =>
  kind === 'lateral_intuition';

const scaffoldTierOf = (kind: HelpPresentation['step']['kind']): HelpScaffoldTier =>
  kind === 'solution' ? 'full_reveal_deferred'
    : kind === 'hint_l2' || kind === 'worked-example' || kind === 'explanation' ? 'faded_step_relay'
      : 'socratic_nudge';

export type AdmittedHelpEvent = {
  readonly ref: FactRef; readonly admittedAt: Tick; readonly value: HelpExposureEvent;
};
export type HelpSubmissionCutoff = {
  readonly ref: FactRef; readonly target: HelpTarget; readonly cutoff: Tick | null;
};
export type CompleteHelpObservation = {
  readonly submission: FactRef; readonly target: HelpTarget; readonly through: Tick;
};
export type HelpExposureQuery = {
  readonly submission: HelpSubmissionCutoff; readonly events: readonly AdmittedHelpEvent[];
  readonly coverage: CompleteHelpObservation | null;
};
export type HelpExposureEvidence =
  | { readonly kind: 'exposed'; readonly evidenceRefs: readonly FactRef[]; readonly scaffoldTier?: HelpScaffoldTier }
  | { readonly kind: 'unexposed'; readonly evidenceRefs: readonly [] }
  | { readonly kind: 'unknown'; readonly reason: 'missing-cutoff' | 'incomplete-observation' | 'unconfirmed-follow-up'; readonly evidenceRefs: readonly [] };

export function projectHelpExposure({ submission, events, coverage }: HelpExposureQuery): HelpExposureEvidence {
  if (submission.cutoff === null) return { kind: 'unknown', reason: 'missing-cutoff', evidenceRefs: [] };
  const cutoff = BigInt(submission.cutoff);
  const displays = new Map<FactRef['id'], FactRef>();
  let scaffoldTier: HelpScaffoldTier | undefined;
  let hasOpen = false;
  for (const { ref, admittedAt, value } of events) {
    if ((value.kind !== 'displayed' && value.kind !== 'opened') || ref.learner !== submission.ref.learner ||
        BigInt(admittedAt) >= cutoff || !helpAppliesTo(value, submission.target)) continue;
    if (value.kind === 'opened') {
      hasOpen = true;
      continue;
    }
    displays.set(ref.id, ref);
    const tier = scaffoldTierOf(value.step.kind);
    if (!scaffoldTier || HELP_SCAFFOLD_TIERS.indexOf(tier) > HELP_SCAFFOLD_TIERS.indexOf(scaffoldTier)) {
      scaffoldTier = tier;
    }
  }
  if (displays.size > 0 && scaffoldTier) {
    return {
      kind: 'exposed',
      evidenceRefs: [...displays.values()].sort((a, b) => a.id.localeCompare(b.id)),
      scaffoldTier,
    };
  }
  if (!hasOpen && coverage?.through === submission.cutoff && coverage.submission.learner === submission.ref.learner &&
      sameHelpRef(coverage.submission, submission.ref) && sameHelpTarget(coverage.target, submission.target)) {
    return { kind: 'unexposed', evidenceRefs: [] };
  }
  return { kind: 'unknown', reason: 'incomplete-observation', evidenceRefs: [] };
}

export const shouldScheduleDeferredTransfer = (exposure: HelpExposureEvidence): boolean =>
  exposure.kind === 'exposed' && exposure.scaffoldTier === 'full_reveal_deferred';
