import type { Json } from '@mangekyo/kernel';
import { assessmentRelease, type AssessmentAnswerValue, type AssessmentRelease, type AssessmentRevisionRef } from './assessment.ts';

type Submission = {
  readonly submissionRef: AssessmentRevisionRef;
  readonly answers: readonly { readonly value: AssessmentAnswerValue }[];
};

export const sentenceBreakEvaluator = { id: 'sentence-breaks', version: '1' } as const;
const SCHEMA = 'sentence-breaks-v1';
const CRITERION = 'breaks';
const MAX_SCORE = 100;

export const sentenceBreakParameters = (release: AssessmentRelease) => release.items[0]!.criteria[0]!.parameters as {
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

export function submittedBreaks(release: AssessmentRelease, submission: Submission): string[] {
  const [answer] = submission.answers;
  if (!answer) return [];
  const value = answer.value.kind === 'structured' ? (answer.value.value as { kind?: Json; ids?: Json }) : null;
  const ids = value?.ids;
  const { breakpointIds } = sentenceBreakParameters(release);
  if (value?.kind !== 'selection' || !Array.isArray(ids) || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && breakpointIds.includes(id))) {
    throw new Error('结构化作答须引用本版不重复的断点。');
  }
  return breakpointIds.filter(id => ids.includes(id));
}

export function mixesSentenceBreakSolutions(release: AssessmentRelease, ids: readonly string[]) {
  const { alternatives } = sentenceBreakParameters(release);
  return alternatives.some((l, i) => alternatives.some((r, j) => j > i && hasCrossedBreaks(l, r, ids)));
}

export function evaluateSentenceBreaks(release: AssessmentRelease, submission: Submission) {
  const ids = submittedBreaks(release, submission);
  const item = release.items[0]!;
  const { alternatives, maxBreaks } = sentenceBreakParameters(release);
  const best = maxBreaks !== undefined && ids.length > maxBreaks ? 0 : alternatives.reduce((acc, sol) => {
    const matched = ids.filter(id => sol.includes(id)).length;
    return Math.max(acc, Math.floor((MAX_SCORE * matched) / (ids.length + sol.length - matched)));
  }, 0);
  const outcome = submission.answers.length
    ? { itemId: item.itemId, criterionId: CRITERION, state: 'scored' as const, earned: best, evidence: item.criteria[0]!.inputs }
    : { itemId: item.itemId, criterionId: CRITERION, state: 'unsubmitted' as const, reason: '未交断点。' };
  return { releaseRef: release.releaseRef, submissionRef: submission.submissionRef, outcomes: [outcome] };
}
