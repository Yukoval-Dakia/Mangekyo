import {
  projectFaultMicrocardDrips,
  type FaultMicrocardDripProposal,
  type FaultWitnessInput,
} from '../asymmetric-recipe.ts';

type BacktraceDripSource = {
  readonly target?: {
    readonly conceptIds?: readonly string[];
    readonly errorStage?: string | null;
  };
  readonly similarMistakes: readonly {
    readonly evidence: {
      readonly attemptId: string;
      readonly questionId: string;
      readonly chapterTitle?: string;
      readonly questionTitle?: string;
      readonly submittedAt?: string;
    };
    readonly inference: {
      readonly errorStage: string | null;
      readonly matchBasis?: readonly string[];
      readonly matchStrength?: string;
    };
  }[];
};

const VALID_STAGES = new Set<FaultWitnessInput['errorStage']>([
  'reading',
  'modeling',
  'strategy',
  'execution',
  'expression',
]);

function asErrorStage(raw: string | null | undefined): FaultWitnessInput['errorStage'] | null {
  if (!raw || !VALID_STAGES.has(raw as FaultWitnessInput['errorStage'])) return null;
  return raw as FaultWitnessInput['errorStage'];
}

/**
 * Projects revocable N6.2 fault-to-microcard drips from a dual-backtrace payload.
 * Strictly requires single-KC localization (`target.conceptIds.length === 1`) so unlocalized
 * multi-concept joint failures never auto-drip noisy flashcards.
 */
export function projectBacktraceFaultDrips(
  backtrace: BacktraceDripSource,
  options: {
    readonly maxDrips?: number;
    readonly conceptLabelById?: ReadonlyMap<string, string>;
    readonly revokedIds?: ReadonlySet<string>;
  } = {},
): readonly FaultMicrocardDripProposal[] {
  const concepts = (backtrace.target?.conceptIds ?? []).filter(id => typeof id === 'string' && id.trim().length > 0);
  const singleConceptId = concepts.length === 1 ? concepts[0]! : null;
  const faults: FaultWitnessInput[] = [];

  for (const mistake of backtrace.similarMistakes) {
    const stage = asErrorStage(mistake.inference.errorStage ?? backtrace.target?.errorStage);
    if (!stage) continue;
    const basis = mistake.inference.matchBasis ?? [];
    const conceptAnchored =
      mistake.inference.matchStrength !== 'similar_clue' &&
      (basis.includes('concept') || basis.includes('same_question'));
    const localizedSingleKc = singleConceptId !== null && conceptAnchored;
    const conceptId = singleConceptId ?? concepts[0] ?? 'unlocalized';
    const conceptTitle =
      (singleConceptId ? options.conceptLabelById?.get(singleConceptId) : undefined) ??
      mistake.evidence.chapterTitle?.trim() ??
      mistake.evidence.questionTitle?.trim() ??
      conceptId;
    faults.push({
      attemptId: mistake.evidence.attemptId,
      questionId: mistake.evidence.questionId,
      conceptId,
      conceptTitle,
      errorStage: stage,
      witnessKind: localizedSingleKc ? 'single_kc' : 'unlocalized_joint',
      occurredAt: mistake.evidence.submittedAt ?? '1970-01-01T00:00:00.000Z',
    });
  }

  return projectFaultMicrocardDrips(faults, {
    maxDrips: options.maxDrips ?? 2,
    ...(options.revokedIds ? { revokedIds: options.revokedIds } : {}),
  });
}
