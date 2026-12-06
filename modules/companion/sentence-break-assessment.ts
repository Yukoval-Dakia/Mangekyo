import type { Json } from '@mangekyo/kernel';
import {
  assessmentRelease, assessmentResult, assessmentSubmission,
  type AssessmentRelease, type AssessmentResult, type AssessmentRevisionRef, type AssessmentSubmission,
} from '@mangekyo/module-activity/views/assessment-values';
import {
  checkAssessmentPublication, type AssessmentPublicationRun, type AssessmentPublicationTarget,
  type AssessmentPublicationWitness, type TrustedAssessmentPublicationSample,
} from '@mangekyo/module-activity/views/assessment-publication';

export const sentenceBreakEvaluator = { id: 'sentence-breaks', version: '1' } as const;
const SCHEMA = 'sentence-breaks-v1';
const CRITERION = 'breaks';
const MAX_SCORE = 100;

export type SentenceBreakPublicationEvidence = {
  witness: AssessmentPublicationWitness;
  samples: readonly TrustedAssessmentPublicationSample[];
};

const paramsOf = (release: AssessmentRelease) => release.items[0]!.criteria[0]!.parameters as {
  readonly breakpointIds: readonly string[];
  readonly alternatives: readonly (readonly string[])[];
  readonly maxBreaks?: number;
};

const hasCrossedBreaks = (l: readonly string[], r: readonly string[], ids: readonly string[]) =>
  ids.some(id => l.includes(id) && !r.includes(id)) && ids.some(id => r.includes(id) && !l.includes(id));

export function sentenceBreakRelease(
  releaseRef: AssessmentRevisionRef, itemId: string, slotId: string, breakpointIds: string[],
  definitionDigest: string, alternatives: unknown, { maxBreaks }: { readonly maxBreaks?: number } = {},
) {
  if (!Array.isArray(alternatives) || !alternatives.length) throw new Error('断句规则须至少提供一套完整断法。');
  if (maxBreaks !== undefined && (!Number.isSafeInteger(maxBreaks) || maxBreaks < 1)) throw new Error('断点上限须为正整数。');
  const distinct = new Set<string>();
  const solutions = alternatives.map(sol => {
    if (!Array.isArray(sol) || !sol.length || new Set(sol).size !== sol.length || !sol.every(id => breakpointIds.includes(id))) {
      throw new Error('完整断法须引用本版不重复的断点。');
    }
    if (maxBreaks !== undefined && sol.length > maxBreaks) throw new Error('完整断法超出断点上限。');
    const ordered = breakpointIds.filter(id => sol.includes(id));
    const key = JSON.stringify(ordered);
    if (distinct.has(key)) throw new Error('完整断法不可重复。');
    distinct.add(key);
    return ordered;
  });
  return assessmentRelease({
    releaseRef,
    items: [{
      itemId, promptRef: releaseRef, workRef: releaseRef,
      slots: [{ slotId, schemaVersion: SCHEMA, fields: [{ path: '', kind: 'structured' }] }],
      criteria: [{
        criterionId: CRITERION, evaluator: sentenceBreakEvaluator, maximum: MAX_SCORE, inputs: [{ slotId, path: '' }],
        source: { kind: 'product-rubric', ref: releaseRef, path: '/assessment/release/items/0/criteria/0/parameters' },
        parameters: { breakpointIds, alternatives: solutions, definitionDigest, ...(maxBreaks === undefined ? {} : { maxBreaks }) },
        missingEvidence: 'insufficient-evidence',
      }],
    }],
  });
}

export function submittedBreaks(release: AssessmentRelease, submission: AssessmentSubmission): string[] {
  const [answer] = submission.answers;
  if (!answer) return [];
  const value = answer.value.kind === 'structured' ? (answer.value.value as { kind?: Json; ids?: Json }) : null;
  const ids = value?.ids;
  const { breakpointIds } = paramsOf(release);
  if (value?.kind !== 'selection' || !Array.isArray(ids) || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && breakpointIds.includes(id))) {
    throw new Error('结构化作答须引用本版不重复的断点。');
  }
  return breakpointIds.filter(id => ids.includes(id));
}

export function mixesSentenceBreakSolutions(release: AssessmentRelease, ids: readonly string[]) {
  const { alternatives } = paramsOf(release);
  return alternatives.some((l, i) => alternatives.some((r, j) => j > i && hasCrossedBreaks(l, r, ids)));
}

export function evaluateSentenceBreaks(release: AssessmentRelease, submission: AssessmentSubmission) {
  const ids = submittedBreaks(release, submission);
  const item = release.items[0]!;
  const { alternatives, maxBreaks } = paramsOf(release);
  const best = maxBreaks !== undefined && ids.length > maxBreaks ? 0 : alternatives.reduce((acc, sol) => {
    const matched = ids.filter(id => sol.includes(id)).length;
    return Math.max(acc, Math.floor((MAX_SCORE * matched) / (ids.length + sol.length - matched)));
  }, 0);
  const outcome = submission.answers.length
    ? { itemId: item.itemId, criterionId: CRITERION, state: 'scored' as const, earned: best, evidence: item.criteria[0]!.inputs }
    : { itemId: item.itemId, criterionId: CRITERION, state: 'unsubmitted' as const, reason: '未交断点。' };
  return assessmentResult({ releaseRef: release.releaseRef, submissionRef: submission.submissionRef, outcomes: [outcome] }, release, submission);
}

export function sentenceBreakWitness(
  release: AssessmentRelease, partial: { readonly ids: readonly string[]; readonly earned: number } | null,
  makeRef: (tag: string) => AssessmentRevisionRef,
): SentenceBreakPublicationEvidence {
  const item = release.items[0]!;
  const { slotId, schemaVersion } = item.slots[0]!;
  const criterion = item.criteria[0]!;
  const { alternatives, breakpointIds, maxBreaks } = paramsOf(release);
  const specs = [
    ...alternatives.map((ids, i) => ({ tag: `solution-${i}`, ids, earned: MAX_SCORE })),
    { tag: 'empty', ids: [] as readonly string[], earned: 0 },
    ...(partial === null ? [] : [{ tag: 'partial', ids: partial.ids, earned: partial.earned }]),
    ...(maxBreaks !== undefined && maxBreaks < breakpointIds.length ? [{ tag: 'over-limit', ids: breakpointIds.slice(0, maxBreaks + 1), earned: 0 }] : []),
  ];
  const samples = specs.map(spec => {
    const sampleRef = makeRef(spec.tag);
    const submission = assessmentSubmission({
      releaseRef: release.releaseRef, submissionRef: sampleRef,
      answers: [{ itemId: item.itemId, slotId, schemaVersion, path: '', value: { kind: 'structured', value: { kind: 'selection', ids: spec.ids } } }],
    }, release);
    return {
      sampleRef, submission,
      expected: { releaseRef: release.releaseRef, submissionRef: sampleRef, outcomes: [{ itemId: item.itemId, criterionId: criterion.criterionId, state: 'scored', earned: spec.earned, evidence: criterion.inputs }] },
    };
  });
  return {
    witness: {
      ref: makeRef('witness'), origin: 'trusted-gold', releaseRef: release.releaseRef, frozenItem: item,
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
  const { alternatives, breakpointIds, maxBreaks } = paramsOf(release);
  const requireMixed = maxBreaks === undefined && alternatives.length === 2 && Boolean(alternatives[0] && alternatives[1] && hasCrossedBreaks(alternatives[0], alternatives[1], breakpointIds));
  const runs: (Extract<AssessmentPublicationRun, { state: 'completed' }> & { actual: AssessmentResult })[] = [];
  const decision = checkAssessmentPublication(release, [sentenceBreakEvaluator], target => {
    const trusted = readWitness(target);
    if (!trusted) return null;
    const { witness } = trusted;
    if (!(requireMixed ? ['negative', 'partial'] : ['negative']).every(k => witness.requiredCoverage.some(e => e.kind === k && e.applies !== false))) return null;
    return {
      witness,
      samples: trusted.samples.map(sample => {
        try {
          const submission = assessmentSubmission(sample.submission, release);
          const ids = submittedBreaks(release, submission);
          for (const entry of witness.requiredCoverage) {
            if (entry.applies === false || entry.sampleRef.id !== sample.sampleRef.id || entry.sampleRef.rev !== sample.sampleRef.rev) continue;
            if ((entry.kind === 'negative' && ids.length) || (requireMixed && entry.kind === 'partial' && !mixesSentenceBreakSolutions(release, ids))) {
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
          return {
            sample: { ...sample, submission: { ...submission, answers: submission.answers.map(a => ({ ...a, value: { kind: 'structured', value: { kind: 'selection', ids } } })) } },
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
