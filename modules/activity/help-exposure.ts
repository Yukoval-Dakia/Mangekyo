import type { FactRef, Tick } from '@mangekyo/kernel';
import { helpAppliesTo, sameHelpRef, sameHelpTarget, type HelpExposureEvent, type HelpPresentation, type HelpTarget } from './help-exposure-values.ts';

export const HELP_SCAFFOLD_TIERS = ['socratic_nudge', 'faded_step_relay', 'full_reveal_deferred'] as const;
export type HelpScaffoldTier = (typeof HELP_SCAFFOLD_TIERS)[number];
export function isLateralIntuitionKind(kind: HelpPresentation['step']['kind']): boolean {
  return kind === 'lateral_intuition';
}
const scaffoldTierOf = (kind: HelpPresentation['step']['kind']): HelpScaffoldTier =>
  kind === 'solution' ? 'full_reveal_deferred'
    : kind === 'hint_l2' || kind === 'worked-example' || kind === 'explanation' ? 'faded_step_relay'
      : 'socratic_nudge';

/** 获授权的原始事件修订和其 fact_revs.tick。 */
export type AdmittedHelpEvent = {
  readonly ref: FactRef; readonly admittedAt: Tick; readonly value: HelpExposureEvent;
};

/** 截点取正式提交时的内核刻度，缺少可信截点时为 null。 */
export type HelpSubmissionCutoff = {
  readonly ref: FactRef; readonly target: HelpTarget; readonly cutoff: Tick | null;
};

/** 宿主确认指定作答范围在截点前的所有展示途径均有完整记录。 */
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
  | {
    readonly kind: 'unknown'; readonly reason: 'missing-cutoff' | 'incomplete-observation' | 'unconfirmed-follow-up';
    readonly evidenceRefs: readonly [];
  };

export function projectHelpExposure({ submission, events, coverage }: HelpExposureQuery): HelpExposureEvidence {
  if (submission.cutoff === null) return { kind: 'unknown', reason: 'missing-cutoff', evidenceRefs: [] };
  const cutoff = BigInt(submission.cutoff);
  const displays = new Map<FactRef['id'], FactRef>();
  let scaffoldTier: HelpScaffoldTier | undefined;
  for (const { ref, admittedAt, value } of events) {
    if (value.kind === 'displayed' && ref.learner === submission.ref.learner
      && BigInt(admittedAt) < cutoff && helpAppliesTo(value, submission.target)) {
      displays.set(ref.id, ref);
      const tier = scaffoldTierOf(value.step.kind);
      if (!scaffoldTier || HELP_SCAFFOLD_TIERS.indexOf(tier) > HELP_SCAFFOLD_TIERS.indexOf(scaffoldTier)) scaffoldTier = tier;
    }
  }
  if (displays.size > 0 && scaffoldTier) {
    const evidenceRefs = [...displays.values()].sort((first, second) => first.id.localeCompare(second.id));
    return { kind: 'exposed', evidenceRefs, scaffoldTier };
  }
  if (coverage?.through === submission.cutoff && coverage.submission.learner === submission.ref.learner
    && sameHelpRef(coverage.submission, submission.ref)
    && sameHelpTarget(coverage.target, submission.target)) {
    return { kind: 'unexposed', evidenceRefs: [] };
  }
  return { kind: 'unknown', reason: 'incomplete-observation', evidenceRefs: [] };
}

/** 完整揭示后须安排次日换参复测。 */
export function shouldScheduleDeferredTransfer(exposure: HelpExposureEvidence): boolean {
  return exposure.kind === 'exposed' && exposure.scaffoldTier === 'full_reveal_deferred';
}
