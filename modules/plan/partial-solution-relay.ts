/**
 * A3 · 半成品接力（Partial-Solution Relay / Fading Scaffold, N5.4 + N7.1 lean fading).
 *
 * Iron laws:
 * - `givenSteps` are explicitly marked as pre-supplied scaffold (`knowledge_form`) and NEVER
 *   grant mastery credit.
 * - Only the single target slot yields `scaffolded_local_observed` when solved independently
 *   without the scaffold hinting the target; if `scaffoldHintsTarget` is true, record
 *   `helpExposure: true` and block independent `observed` eligibility.
 * - Ambiguous target responses remain `unknown`.
 * - A clean hit triggers `fade_scaffold_reverify` so a fresh unscaffolded variant verifies
 *   full independent transfer.
 */

export type RelayGivenStep = {
  readonly stepId: string;
  readonly label: string;
  readonly body: string;
};

export type RelayTargetOption = {
  readonly id: string;
  readonly label: string;
  readonly status: 'valid' | 'distractor' | 'ambiguous';
  readonly explanation: string;
};

export type PartialSolutionRelaySpec = {
  readonly taskId: string;
  readonly targetConceptId: string;
  readonly targetFacet: string;
  readonly prompt: string;
  readonly givenSteps: readonly RelayGivenStep[];
  readonly targetSlotPrompt: string;
  readonly options: readonly RelayTargetOption[];
  /** True when the given steps already expose or heavily cue the target slot answer. */
  readonly scaffoldHintsTarget?: boolean;
};

export type PartialSolutionRelayEvaluation = {
  readonly taskId: string;
  readonly targetConceptId: string;
  readonly targetFacet: string;
  readonly verdict: 'correct' | 'incorrect' | 'unknown';
  readonly givenStepsCredited: false;
  readonly helpExposure: boolean;
  readonly evidenceEligibility: 'scaffolded_local_observed' | 'assisted_help_exposure' | 'unknown_ambiguous';
  readonly nextAction: 'fade_scaffold_reverify' | 'retry_target_step' | 'clarify_target';
  readonly explanation: string;
};

export function evaluatePartialSolutionRelay(
  spec: PartialSolutionRelaySpec,
  submission: { readonly selectedOptionId: string },
): PartialSolutionRelayEvaluation {
  const chosen = spec.options.find(opt => opt.id === submission.selectedOptionId);
  const hinted = spec.scaffoldHintsTarget === true;

  if (!chosen || chosen.status === 'ambiguous') {
    return {
      taskId: spec.taskId,
      targetConceptId: spec.targetConceptId,
      targetFacet: spec.targetFacet,
      verdict: 'unknown',
      givenStepsCredited: false,
      helpExposure: hinted,
      evidenceEligibility: hinted ? 'assisted_help_exposure' : 'unknown_ambiguous',
      nextAction: 'clarify_target',
      explanation: chosen?.explanation ?? '该步存在合理歧义，保守记为 unknown。',
    };
  }

  if (chosen.status === 'valid') {
    return {
      taskId: spec.taskId,
      targetConceptId: spec.targetConceptId,
      targetFacet: spec.targetFacet,
      verdict: 'correct',
      givenStepsCredited: false,
      helpExposure: hinted,
      evidenceEligibility: hinted ? 'assisted_help_exposure' : 'scaffolded_local_observed',
      nextAction: hinted ? 'retry_target_step' : 'fade_scaffold_reverify',
      explanation: hinted
        ? `${chosen.explanation}（因前置支架已提示目标分项，本次记为曝光辅助，不计独立掌握。）`
        : `${chosen.explanation}（已给支架不计分；建议用一道撤支架新变式复验独立迁移。）`,
    };
  }

  return {
    taskId: spec.taskId,
    targetConceptId: spec.targetConceptId,
    targetFacet: spec.targetFacet,
    verdict: 'incorrect',
    givenStepsCredited: false,
    helpExposure: hinted,
    evidenceEligibility: hinted ? 'assisted_help_exposure' : 'scaffolded_local_observed',
    nextAction: 'retry_target_step',
    explanation: chosen.explanation,
  };
}
