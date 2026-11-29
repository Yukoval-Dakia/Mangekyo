/**
 * Wave E · A6 先锁预测、按契约验收工件（Predict-First & Contract-Verified Artifact, N4.3 + N1.1 + N4.5 lean）.
 *
 * Iron laws:
 * - Learner locks a prediction BEFORE hidden contract checks reveal (`phase: 'initial_locked_commit'`).
 * - Post-reveal exploration / revision (`phase: 'post_reveal_exploration'`) always sets
 *   `helpExposure: true`, `writesObserved: false`, and never pollutes independent `observed` mastery.
 * - If an upstream prerequisite/environment check fails (`upstreamFailed: true`), downstream
 *   attribution is unidentifiable -> `verdict: 'unknown'`, `writesObserved: false`.
 */

export type ContractCheckRule = {
  readonly checkId: string;
  readonly label: string;
  readonly expectedValue: string;
  readonly hidden?: boolean;
};

export type PredictAndVerifySpec = {
  readonly taskId: string;
  readonly targetConceptId: string;
  readonly kliTarget: 'principle_intuition' | 'open_construction';
  readonly prompt: string;
  readonly expectedPredictionId: string;
  readonly checks: readonly ContractCheckRule[];
  readonly explanation: string;
};

export type PredictAndVerifySubmission = {
  readonly phase: 'initial_locked_commit' | 'post_reveal_exploration';
  readonly lockedPredictionId: string;
  readonly observedOutputs: Readonly<Record<string, string>>;
  /** True when an upstream premise/environment failure makes downstream check attribution unidentifiable. */
  readonly upstreamFailed?: boolean;
};

export type ContractCheckResult = {
  readonly checkId: string;
  readonly label: string;
  readonly passed: boolean;
  readonly expectedValue: string;
  readonly actualValue: string;
};

export type PredictAndVerifyEvaluation = {
  readonly taskId: string;
  readonly targetConceptId: string;
  readonly kliTarget: 'principle_intuition' | 'open_construction';
  readonly verdict: 'correct' | 'incorrect' | 'unknown';
  readonly predictionHit: boolean;
  readonly allChecksPassed: boolean;
  readonly scoreNorm: number;
  readonly helpExposure: boolean;
  readonly writesObserved: boolean;
  readonly evidenceEligibility:
    | 'principle_or_construction_observed'
    | 'assisted_help_exposure'
    | 'unknown_upstream_failure';
  readonly checkResults: readonly ContractCheckResult[];
  readonly explanation: string;
};

function normalizeToken(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function evaluatePredictAndVerifyContract(
  spec: PredictAndVerifySpec,
  submission: PredictAndVerifySubmission,
): PredictAndVerifyEvaluation {
  const predictionHit = submission.lockedPredictionId === spec.expectedPredictionId;
  const checkResults: ContractCheckResult[] = spec.checks.map((rule) => {
    const hasOutput = Object.prototype.hasOwnProperty.call(submission.observedOutputs, rule.checkId);
    const actual = hasOutput ? (submission.observedOutputs[rule.checkId] ?? '') : '';
    return {
      checkId: rule.checkId,
      label: rule.label,
      passed: hasOutput && normalizeToken(actual) === normalizeToken(rule.expectedValue),
      expectedValue: rule.expectedValue,
      actualValue: actual,
    };
  });
  const passedCount = checkResults.filter((r) => r.passed).length;
  const allChecksPassed = checkResults.length > 0 && passedCount === checkResults.length;
  const totalSlots = checkResults.length + 1;
  const scoreNorm = Number(((passedCount + (predictionHit ? 1 : 0)) / totalSlots).toFixed(4));

  if (submission.upstreamFailed === true) {
    const explored = submission.phase === 'post_reveal_exploration';
    return {
      taskId: spec.taskId,
      targetConceptId: spec.targetConceptId,
      kliTarget: spec.kliTarget,
      verdict: 'unknown',
      predictionHit,
      allChecksPassed,
      scoreNorm,
      helpExposure: explored,
      writesObserved: false,
      evidenceEligibility: explored ? 'assisted_help_exposure' : 'unknown_upstream_failure',
      checkResults,
      explanation: '上游条件或环境检查失灵导致下游归因不可辨识，保守保留为 unknown。',
    };
  }

  if (submission.phase === 'post_reveal_exploration') {
    return {
      taskId: spec.taskId,
      targetConceptId: spec.targetConceptId,
      kliTarget: spec.kliTarget,
      verdict: predictionHit && allChecksPassed ? 'correct' : 'incorrect',
      predictionHit,
      allChecksPassed,
      scoreNorm,
      helpExposure: true,
      writesObserved: false,
      evidenceEligibility: 'assisted_help_exposure',
      checkResults,
      explanation: `${spec.explanation}（揭示后探索/返修记入曝光，不计独立掌握证据。）`,
    };
  }

  return {
    taskId: spec.taskId,
    targetConceptId: spec.targetConceptId,
    kliTarget: spec.kliTarget,
    verdict: predictionHit && allChecksPassed ? 'correct' : 'incorrect',
    predictionHit,
    allChecksPassed,
    scoreNorm,
    helpExposure: false,
    writesObserved: true,
    evidenceEligibility: 'principle_or_construction_observed',
    checkResults,
    explanation: spec.explanation,
  };
}
