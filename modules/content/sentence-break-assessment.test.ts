import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import type { AssessmentAnswerValue } from './views/assessment.ts';
import { evaluateSentenceBreaks, sentenceBreakRelease } from './views/sentence-break-assessment.ts';

const releaseRef = { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F10'), rev: 1 as Revision };
const submissionRef = { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F11'), rev: 1 as Revision };

const submitOne = (value: AssessmentAnswerValue) => ({ submissionRef, answers: [{ value }] });

describe('断句判分', () => {
  it('scores a single complete sentence break and zeros any submission over the cap', () => {
    const release=sentenceBreakRelease(releaseRef,'prose','breaks',['a','b','c','d'],'definition',[['a','b','c']],{maxBreaks:3});
    const score = (ids: string[]) => evaluateSentenceBreaks(release,
      submitOne({ kind: 'structured', value: { kind: 'selection', ids } })).outcomes[0];
    expect(score(['c', 'a', 'b'])).toMatchObject({ state: 'scored', earned: 100 });
    expect(score(['a', 'b', 'c', 'd'])).toMatchObject({ state: 'scored', earned: 0 });
    expect(score([])).toMatchObject({ state: 'scored', earned: 0 });
  });

  it('chooses a complete answer from a sentence-break rule with three alternatives', () => {
    const release=sentenceBreakRelease(releaseRef,'prose','breaks',['a','b','c','d'],'definition',[['a','b'],['a','b','c'],['c','d']]);
    const submission = submitOne({ kind: 'structured', value: { kind: 'selection', ids: ['d', 'c'] } });
    expect(evaluateSentenceBreaks(release, submission).outcomes[0]).toMatchObject({ state: 'scored', earned: 100 });
  });
});
