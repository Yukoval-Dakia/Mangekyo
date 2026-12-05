import type { Json } from '@mangekyo/kernel';
import {
  assessmentRelease, assessmentResult, assessmentSubmission,
  type AssessmentRelease, type AssessmentResult, type AssessmentRevisionRef, type AssessmentSubmission,
} from '@mangekyo/module-activity/facts/assessment-values';

import {
  checkAssessmentPublication, type AssessmentPublicationRun, type AssessmentPublicationTarget, type AssessmentPublicationWitness,
  type TrustedAssessmentPublicationSample,
} from '@mangekyo/module-activity/facts/assessment-publication';

export const sentenceBreakEvaluator = { id: 'sentence-breaks', version: '1' } as const;
const sentenceBreakSchema = 'sentence-breaks-v1';
const criterionId = 'breaks';
const maximum = 100;

export function sentenceBreakRelease(
  releaseRef: AssessmentRevisionRef, itemId: string, slotId: string, breakpointIds: string[],
  definitionDigest: string, alternatives: unknown, { maxBreaks }: { readonly maxBreaks?: number } = {},
) {
  if (!Array.isArray(alternatives) || alternatives.length === 0)
    throw new Error('断句规则须至少提供一套完整断法。');
  if (maxBreaks !== undefined && (!Number.isSafeInteger(maxBreaks) || maxBreaks < 1))
    throw new Error('断点上限须为正整数。');
  const distinct = new Set<string>();
  const solutions = alternatives.map(solution => {
    if (!Array.isArray(solution) || !solution.length || new Set(solution).size !== solution.length ||
        !solution.every(id => breakpointIds.includes(id))) throw new Error('完整断法须引用本版不重复的断点。');
    if (maxBreaks !== undefined && solution.length > maxBreaks) throw new Error('完整断法超出断点上限。');
    const ordered = breakpointIds.filter(id => solution.includes(id));
    const key = JSON.stringify(ordered);
    if (distinct.has(key)) throw new Error('完整断法不可重复。');
    distinct.add(key);
    return ordered;
  });

  return assessmentRelease({ releaseRef, items: [{
    itemId, promptRef: releaseRef, workRef: releaseRef,
    slots: [{ slotId, schemaVersion: sentenceBreakSchema, fields: [{ path: '', kind: 'structured' }] }],
    criteria: [{
      criterionId, evaluator: sentenceBreakEvaluator, maximum, inputs: [{ slotId, path: '' }],
      source: { kind: 'product-rubric', ref: releaseRef, path: '/assessment/release/items/0/criteria/0/parameters' },
      parameters: { breakpointIds, alternatives: solutions, definitionDigest, ...(maxBreaks === undefined ? {} : { maxBreaks }) },
      missingEvidence: 'insufficient-evidence',
    }],
  }] });
}

function parameters(release: AssessmentRelease) {
  // This evaluator only receives releases built by sentenceBreakRelease and frozen by publication.
  return release.items[0]!.criteria[0]!.parameters as {
    readonly breakpointIds: readonly string[];
    readonly alternatives: readonly (readonly string[])[];
    readonly maxBreaks?: number;
  };
}

export function submittedBreaks(release: AssessmentRelease, submission: AssessmentSubmission): string[] {
  const [answer] = submission.answers;
  if (!answer) return [];
  const value = answer.value.kind === 'structured' ? answer.value.value as { kind?: Json; ids?: Json } : null;
  const ids = value?.ids;
  if (value?.kind !== 'selection' || !Array.isArray(ids) || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && parameters(release).breakpointIds.includes(id)))
    throw new Error('结构化作答须引用本版不重复的断点。');
  return parameters(release).breakpointIds.filter(id => ids.includes(id));
}

function hasCrossedBreaks(left: readonly string[], right: readonly string[], ids: readonly string[]) {
  return ids.some(id => left.includes(id) && !right.includes(id)) &&
    ids.some(id => right.includes(id) && !left.includes(id));
}

export function mixesSentenceBreakSolutions(release: AssessmentRelease, ids: readonly string[]) {
  const { alternatives } = parameters(release);
  return alternatives.some((left, index) => alternatives.some((right, other) =>
    other > index && hasCrossedBreaks(left, right, ids)));
}

export function evaluateSentenceBreaks(release: AssessmentRelease, submission: AssessmentSubmission) {
  const ids = submittedBreaks(release, submission);
  const item = release.items[0]!;
  const key = { itemId: item.itemId, criterionId };
  // Compare the selected set with each complete solution independently. Extra breaks increase the
  // denominator, so even a union containing a complete solution earns less than full credit.
  const { alternatives, maxBreaks } = parameters(release);
  const best = maxBreaks !== undefined && ids.length > maxBreaks ? 0 : alternatives.reduce((best, solution) => {
    const matched = ids.filter(id => solution.includes(id)).length;
    return Math.max(best, Math.floor(maximum * matched / (ids.length + solution.length - matched)));
  }, 0);
  const outcome = submission.answers.length
    ? { ...key, state: 'scored', earned: best, evidence: item.criteria[0]!.inputs }
    : { ...key, state: 'unsubmitted', reason: '未交断点。' };
  return assessmentResult({ releaseRef: release.releaseRef, submissionRef: submission.submissionRef, outcomes: [outcome] },
    release, submission);
}

export type SentenceBreakPublicationEvidence = {
  witness: AssessmentPublicationWitness; samples: readonly TrustedAssessmentPublicationSample[];
};

export function sentenceBreakWitness(
  release: AssessmentRelease, partial: { readonly ids: readonly string[]; readonly earned: number } | null,
  makeRef: (tag: string) => AssessmentRevisionRef,
): SentenceBreakPublicationEvidence {
  const item = release.items[0]!;
  const { itemId } = item, { slotId } = item.slots[0]!;
  const criterion = item.criteria[0]!;
  const { alternatives, breakpointIds, maxBreaks } = parameters(release);
  const witnessRef = makeRef('witness');
  const sampleSpecs = [
    ...alternatives.map((ids, i) => ({ tag: `solution-${i}`, ids, earned: maximum })),
    { tag: 'empty', ids: [], earned: 0 },
    ...(partial === null ? [] : [{ tag: 'partial', ids: partial.ids, earned: partial.earned }]),
    ...(maxBreaks !== undefined && maxBreaks < breakpointIds.length
      ? [{ tag: 'over-limit', ids: breakpointIds.slice(0, maxBreaks + 1), earned: 0 }] : []),
  ];
  const samples = sampleSpecs.map(spec => {
    const sampleRef = makeRef(spec.tag);
    const submission = assessmentSubmission({
      releaseRef: release.releaseRef,
      submissionRef: sampleRef,
      answers: [{ itemId, slotId, schemaVersion: item.slots[0]!.schemaVersion, path: '', value: { kind: 'structured', value: { kind: 'selection', ids: spec.ids } } }],
    }, release);
    return { sampleRef, submission, expected: { releaseRef: release.releaseRef, submissionRef: sampleRef,
      outcomes: [{ itemId, criterionId: criterion.criterionId, state: 'scored', earned: spec.earned, evidence: criterion.inputs }] } };
  });
  return {
    witness: {
      ref: witnessRef,
      origin: 'trusted-gold',
      releaseRef: release.releaseRef,
      frozenItem: item,
      requiredSampleRefs: samples.map(s => s.sampleRef),
      requiredCoverage: [
        { kind: 'normal', criterionId: criterion.criterionId, sampleRef: makeRef('solution-0') },
        ...(alternatives.length > 1 ? [{ kind: 'alternative' as const, criterionId: criterion.criterionId, sampleRef: makeRef('solution-1') }] : []),
        { kind: 'negative', criterionId: criterion.criterionId, sampleRef: makeRef('empty') },
        { kind: 'partial', criterionId: criterion.criterionId, sampleRef: makeRef(partial === null ? 'empty' : 'partial'), applies: partial !== null },
      ],
    },
    samples,
  };
}

export function qualifySentenceBreakAssessment(
  release: AssessmentRelease,
  readWitness: (target: AssessmentPublicationTarget) => SentenceBreakPublicationEvidence | null | undefined,
  receiptRef: (witness: AssessmentRevisionRef, sample: AssessmentRevisionRef) => AssessmentRevisionRef,
) {
  const { alternatives, breakpointIds, maxBreaks } = parameters(release);
  const [left, right] = alternatives;
  const requireMixed = maxBreaks === undefined && alternatives.length === 2 && left && right &&
    hasCrossedBreaks(left, right, breakpointIds);
  const runs: (Extract<AssessmentPublicationRun, { state: 'completed' }> & { actual: AssessmentResult })[] = [];
  const decision = checkAssessmentPublication(release, [sentenceBreakEvaluator], target => {
    const trusted = readWitness(target);
    if (!trusted) return null;
    const { witness } = trusted;
    const required = requireMixed ? ['negative', 'partial'] : ['negative'];
    if (!required.every(kind => witness.requiredCoverage.some(entry => entry.kind === kind && entry.applies !== false))) return null;
    return {
      witness,
      samples: trusted.samples.map(sample => {
        try {
          const submission = assessmentSubmission(sample.submission, release);
          const ids = submittedBreaks(release, submission);
          for (const entry of witness.requiredCoverage) {
            if (entry.applies === false || entry.sampleRef.id !== sample.sampleRef.id || entry.sampleRef.rev !== sample.sampleRef.rev) continue;
            if ((entry.kind === 'negative' && ids.length) ||
                (requireMixed && entry.kind === 'partial' && !mixesSentenceBreakSolutions(release, ids))) {
              return { sample, run: { state: 'failed', reason: '样例须分别演示互斥拼接与缺交。' } };
            }
          }
          const run = {
            state: 'completed' as const, witnessRef: witness.ref, sampleRef: sample.sampleRef,
            receiptRef: receiptRef(witness.ref, sample.sampleRef),
            evaluators: [{ criterionId: release.items[0]!.criteria[0]!.criterionId, evaluator: sentenceBreakEvaluator }],
            actual: evaluateSentenceBreaks(release, submission),
          };
          runs.push(run);
          // Canonical order keeps permutations of one answer from counting as distinct solutions.
          return {
            sample: { ...sample, submission: { ...submission, answers: submission.answers.map(answer => ({
              ...answer, value: { kind: 'structured', value: { kind: 'selection', ids } },
            })) } },
            run,
          };
        } catch {
          return { sample, run: { state: 'failed', reason: '冻结样例无法执行。' } };
        }
      }),
    };
  });
  const qualification = decision.state === 'eligible' ? decision.items[0] : undefined;
  if (!qualification) throw new Error('正式断句需要宿主独立核验。');
  return { release, qualification, runs };
}
