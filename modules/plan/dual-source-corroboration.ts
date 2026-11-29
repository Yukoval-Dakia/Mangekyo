/**
 * Wave E · A5 双源原件鉴证（Dual-Source Corroboration, N4.2 + N2.6 lean）.
 *
 * Iron laws:
 * - Both frozen sources must pass revocation, `purpose`, and numeric `accessEpoch` checks
 *   before the task is built (fail-closed -> returns `null`).
 * - Verifiable anchor localization + relation check separates `not_read` (没读到) vs
 *   `over_inferred` (推过头).
 * - Open interpretive / subjective judgments (`verifiable: false`) always stay `unknown`
 *   and never write `observed` mastery.
 */

export type CorroborationRelation = 'supports' | 'contradicts' | 'scope_mismatch' | 'insufficient';

export type SourceSpan = {
  readonly spanId: string;
  readonly label: string;
  readonly quote: string;
};

export type FrozenSourceInput = {
  readonly sourceId: string;
  readonly title: string;
  readonly rev: number;
  readonly accessEpoch?: string;
  readonly purpose?: readonly string[];
  readonly revoked?: boolean;
  readonly spans: readonly SourceSpan[];
};

export type DualSourceCorroborationInput = {
  readonly taskId: string;
  readonly claim: string;
  readonly sourceA: FrozenSourceInput;
  readonly sourceB: FrozenSourceInput;
  readonly expectedAnchorAId: string;
  readonly expectedAnchorBId: string;
  readonly expectedRelation: CorroborationRelation;
  /** False for open historical/literary interpretations that cannot be objectively graded. */
  readonly verifiable?: boolean;
  readonly requiredPurpose?: string;
  readonly minAccessEpoch?: string;
  readonly revokedIds?: ReadonlySet<string>;
  readonly explanation: string;
};

export type PreparedDualSourceTask = {
  readonly taskId: string;
  readonly claim: string;
  readonly sourceA: { readonly sourceId: string; readonly title: string; readonly rev: number; readonly spans: readonly SourceSpan[] };
  readonly sourceB: { readonly sourceId: string; readonly title: string; readonly rev: number; readonly spans: readonly SourceSpan[] };
  readonly internalKey: {
    readonly expectedAnchorAId: string;
    readonly expectedAnchorBId: string;
    readonly expectedRelation: CorroborationRelation;
    readonly verifiable: boolean;
    readonly explanation: string;
  };
};

export type DualSourceEvaluation = {
  readonly taskId: string;
  readonly verdict: 'correct' | 'incorrect' | 'unknown';
  readonly diagnosis: 'verified_corroboration' | 'not_read' | 'over_inferred' | 'open_interpretation';
  readonly anchorAHit: boolean;
  readonly anchorBHit: boolean;
  readonly relationHit: boolean;
  readonly writesObserved: boolean;
  readonly evidenceEligibility: 'corroboration_observed' | 'unknown_open_interpretation';
  readonly explanation: string;
};

const NUMERIC_EPOCH = /^(?:0|[1-9]\d*)$/;

function epochMeetsMinimum(actual: string | undefined, minimum: string): boolean {
  if (!actual || !NUMERIC_EPOCH.test(minimum) || !NUMERIC_EPOCH.test(actual)) return false;
  return BigInt(actual) >= BigInt(minimum);
}

function sourceAuthorized(
  src: FrozenSourceInput,
  requiredPurpose: string | undefined,
  minAccessEpoch: string | undefined,
  revokedIds: ReadonlySet<string> | undefined,
): boolean {
  if (src.revoked === true || revokedIds?.has(src.sourceId)) return false;
  if (requiredPurpose) {
    if (!src.purpose?.length) return false;
    if (!src.purpose.includes(requiredPurpose) && !src.purpose.includes('all')) return false;
  }
  if (minAccessEpoch !== undefined && !epochMeetsMinimum(src.accessEpoch, minAccessEpoch)) return false;
  return true;
}

export function buildDualSourceCorroboration(input: DualSourceCorroborationInput): PreparedDualSourceTask | null {
  const reqPurpose = input.requiredPurpose?.trim() || undefined;
  if (
    !sourceAuthorized(input.sourceA, reqPurpose, input.minAccessEpoch, input.revokedIds) ||
    !sourceAuthorized(input.sourceB, reqPurpose, input.minAccessEpoch, input.revokedIds)
  ) {
    return null;
  }
  const hasA = input.sourceA.spans.some((s) => s.spanId === input.expectedAnchorAId);
  const hasB = input.sourceB.spans.some((s) => s.spanId === input.expectedAnchorBId);
  if (!hasA || !hasB) return null;

  return {
    taskId: input.taskId,
    claim: input.claim.trim(),
    sourceA: { sourceId: input.sourceA.sourceId, title: input.sourceA.title, rev: input.sourceA.rev, spans: input.sourceA.spans },
    sourceB: { sourceId: input.sourceB.sourceId, title: input.sourceB.title, rev: input.sourceB.rev, spans: input.sourceB.spans },
    internalKey: {
      expectedAnchorAId: input.expectedAnchorAId,
      expectedAnchorBId: input.expectedAnchorBId,
      expectedRelation: input.expectedRelation,
      verifiable: input.verifiable !== false,
      explanation: input.explanation,
    },
  };
}

export function evaluateDualSourceCorroboration(
  prepared: PreparedDualSourceTask,
  submission: {
    readonly selectedAnchorAId: string;
    readonly selectedAnchorBId: string;
    readonly selectedRelation: CorroborationRelation;
  },
): DualSourceEvaluation {
  const anchorAHit = submission.selectedAnchorAId === prepared.internalKey.expectedAnchorAId;
  const anchorBHit = submission.selectedAnchorBId === prepared.internalKey.expectedAnchorBId;
  const relationHit = submission.selectedRelation === prepared.internalKey.expectedRelation;

  if (!prepared.internalKey.verifiable) {
    return {
      taskId: prepared.taskId,
      verdict: 'unknown',
      diagnosis: 'open_interpretation',
      anchorAHit,
      anchorBHit,
      relationHit,
      writesObserved: false,
      evidenceEligibility: 'unknown_open_interpretation',
      explanation: prepared.internalKey.explanation,
    };
  }

  if (anchorAHit && anchorBHit && relationHit) {
    return {
      taskId: prepared.taskId,
      verdict: 'correct',
      diagnosis: 'verified_corroboration',
      anchorAHit,
      anchorBHit,
      relationHit,
      writesObserved: true,
      evidenceEligibility: 'corroboration_observed',
      explanation: prepared.internalKey.explanation,
    };
  }

  const diagnosis = !anchorAHit || !anchorBHit ? 'not_read' : 'over_inferred';
  return {
    taskId: prepared.taskId,
    verdict: 'incorrect',
    diagnosis,
    anchorAHit,
    anchorBHit,
    relationHit,
    writesObserved: true,
    evidenceEligibility: 'corroboration_observed',
    explanation: prepared.internalKey.explanation,
  };
}
