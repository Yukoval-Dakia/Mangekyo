import {
  assessmentResult, assessmentSubmission, type AssessmentRelease, type AssessmentResult, type AssessmentRevisionRef,
} from './assessment-values.ts';
import {
  checkAssessmentPublication, type AssessmentPublicationRun, type AssessmentPublicationTarget,
  type AssessmentPublicationWitness, type TrustedAssessmentPublicationSample,
} from './assessment-publication.ts';
import {
  evaluateSentenceBreaks, mixesSentenceBreakSolutions, sentenceBreakEvaluator, sentenceBreakParameters, submittedBreaks,
} from '@mangekyo/module-content/views/sentence-break-assessment';

export type SentenceBreakPublicationEvidence = {
  witness: AssessmentPublicationWitness;
  samples: readonly TrustedAssessmentPublicationSample[];
};

export function sentenceBreakWitness(
  release: AssessmentRelease, partial: { readonly ids: readonly string[]; readonly earned: number } | null,
  makeRef: (tag: string) => AssessmentRevisionRef,
): SentenceBreakPublicationEvidence {
  const item = release.items[0]!;
  const { slotId, schemaVersion } = item.slots[0]!;
  const criterion = item.criteria[0]!;
  const { alternatives, breakpointIds, maxBreaks } = sentenceBreakParameters(release);
  const specs = [
    ...alternatives.map((ids, i) => ({ tag: `solution-${i}`, ids, earned: criterion.maximum })),
    { tag: 'empty', ids: [] as readonly string[], earned: 0 },
    ...(partial === null ? [] : [{ tag: 'partial', ids: partial.ids, earned: partial.earned }]),
    ...(maxBreaks !== undefined && maxBreaks < breakpointIds.length
      ? [{ tag: 'over-limit', ids: breakpointIds.slice(0, maxBreaks + 1), earned: 0 }] : []),
  ];
  const samples = specs.map(spec => {
    const sampleRef = makeRef(spec.tag);
    const submission = assessmentSubmission({
      releaseRef: release.releaseRef, submissionRef: sampleRef,
      answers: [{ itemId: item.itemId, slotId, schemaVersion, path: '',
        value: { kind: 'structured', value: { kind: 'selection', ids: spec.ids } } }],
    }, release);
    return {
      sampleRef, submission,
      expected: { releaseRef: release.releaseRef, submissionRef: sampleRef, outcomes: [{
        itemId: item.itemId, criterionId: criterion.criterionId, state: 'scored', earned: spec.earned, evidence: criterion.inputs,
      }] },
    };
  });
  return {
    witness: {
      ref: makeRef('witness'), origin: 'trusted-gold', releaseRef: release.releaseRef, frozenItem: item,
      requiredSampleRefs: samples.map(s => s.sampleRef),
      requiredCoverage: [
        { kind: 'normal', criterionId: criterion.criterionId, sampleRef: makeRef('solution-0') },
        ...(alternatives.length > 1
          ? [{ kind: 'alternative' as const, criterionId: criterion.criterionId, sampleRef: makeRef('solution-1') }] : []),
        { kind: 'negative', criterionId: criterion.criterionId, sampleRef: makeRef('empty') },
        { kind: 'partial', criterionId: criterion.criterionId,
          sampleRef: makeRef(partial === null ? 'empty' : 'partial'), applies: partial !== null },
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
  const { alternatives, breakpointIds, maxBreaks } = sentenceBreakParameters(release);
  const requireMixed = maxBreaks === undefined && alternatives.length === 2 && mixesSentenceBreakSolutions(release, breakpointIds);
  const runs: (Extract<AssessmentPublicationRun, { state: 'completed' }> & { actual: AssessmentResult })[] = [];
  const decision = checkAssessmentPublication(release, [sentenceBreakEvaluator], target => {
    const trusted = readWitness(target);
    if (!trusted) return null;
    const { witness } = trusted;
    const required = requireMixed ? ['negative', 'partial'] : ['negative'];
    if (!required.every(k => witness.requiredCoverage.some(e => e.kind === k && e.applies !== false))) return null;
    return {
      witness,
      samples: trusted.samples.map(sample => {
        try {
          const submission = assessmentSubmission(sample.submission, release);
          const ids = submittedBreaks(release, submission);
          for (const entry of witness.requiredCoverage) {
            if (entry.applies === false || entry.sampleRef.id !== sample.sampleRef.id ||
                entry.sampleRef.rev !== sample.sampleRef.rev) continue;
            if ((entry.kind === 'negative' && ids.length) ||
                (requireMixed && entry.kind === 'partial' && !mixesSentenceBreakSolutions(release, ids))) {
              return { sample, run: { state: 'failed', reason: '样例须分别演示互斥拼接与缺交。' } };
            }
          }
          const run = {
            state: 'completed' as const, witnessRef: witness.ref, sampleRef: sample.sampleRef,
            receiptRef: receiptRef(witness.ref, sample.sampleRef),
            evaluators: [{ criterionId: release.items[0]!.criteria[0]!.criterionId, evaluator: sentenceBreakEvaluator }],
            actual: assessmentResult(evaluateSentenceBreaks(release, submission), release, submission),
          };
          runs.push(run);
          return {
            sample: { ...sample, submission: {
              ...submission, answers: submission.answers.map(a => ({ ...a, value: { kind: 'structured', value: { kind: 'selection', ids } } })),
            } },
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
