import { expect, it } from 'vitest';
import { factId, type Revision, type Tick } from '@mangekyo/kernel';
import { buildWorkbookExamTimeValueInput } from '../views/evidence.ts';
import type { WorkbookAttempt } from '../views/workbook-values.ts';

const rev = 1 as Revision;
const paperRef = { id: factId('01KFS4AAA00000000000000001'), rev };
const attemptRef = { id: factId('01KFS4AAA00000000000000002'), rev };
const submittedAt = '2026-11-20T01:00:00.000Z';
const assessedAt = '2026-11-20T01:01:00.000Z';
const ids = ['a', 'b'];
const attempt: WorkbookAttempt = {
  paperId: paperRef.id, paperRev: rev, submittedAt, effectiveDurationMs: 1200, requestId: 'attempt-1',
  gradingVersion: 'workbook-v1', answers: {}, feedback: [],
  paper: {
    title: '试卷', materialId: null, savedAt: submittedAt,
    questions: ids.map(id => ({ id, kind: 'exact', prompt: id, answers: ['1'], selfCheck: false, explanation: null })),
    assessmentRelease: {
      releaseRef: paperRef,
      items: ids.toReversed().map(itemId => ({
        itemId, slots: [], criteria: [{
          criterionId: 'score', maximum: 1, inputs: [], evaluator: { id: 'e', version: '1' }, parameters: {},
          source: { kind: 'product-rubric', ref: paperRef }, missingEvidence: 'insufficient-evidence',
        }],
      })),
    },
  },
  pacing: {
    version: 1,
    items: ids.toReversed().map(questionId => ({ questionId, effectiveDurationMs: 500, skipped: false, returned: false })),
  },
};
const input = {
  learner: '01KFS4AAA00000000000000000', watermark: '12' as Tick, asOfAt: submittedAt, paperRef, attemptRef, attempt,
  formal: {
    state: 'complete', derivationId: 'grade', releaseRef: paperRef, assessedAt, score: { earned: 2, maximum: 2 },
    result: {
      releaseRef: paperRef, submissionRef: attemptRef,
      outcomes: ids.map(itemId => ({ itemId, criterionId: 'score', state: 'scored' as const, earned: 1, evidence: [] })),
    },
  },
};

it('作答按试卷题序、判分按发布题序，估时跳过冲突和晚到记录后只保留首个有效值', () => {
  const process = (id: string) => JSON.stringify([attemptRef.id, id]);
  const grade = (id: string) => JSON.stringify(['formal', 'grade', id]);
  const estimate = (ref: string, occurredAt = submittedAt) => ({ itemId: 'a', estimatedDurationMs: 100, rev, ref, occurredAt });
  const result = buildWorkbookExamTimeValueInput({
    ...input, estimates: [estimate(process('a')), estimate(grade('a')), estimate('late', assessedAt), estimate('first'), estimate('next')],
  });
  expect(result?.recordedDurationMs).toBe(1000);
  expect(result?.request.slice.as_of_at).toBe(assessedAt);
  expect(result?.request.slice.events.map(e => e.ref)).toEqual([attemptRef.id, process('a'), process('b'), grade('b'), grade('a'), 'first']);
  expect(result?.request.slice.events.map(e => e.exam_pacing_item?.position)).toEqual([undefined, 1, 2, 2, 1, 1]);
});

it('重复计时与超前的判分修订均使整份输入不可用', () => {
  const first = attempt.pacing!.items[0]!;
  const duplicate = { ...attempt, pacing: { version: 1 as const, items: [first, first] } };
  expect(buildWorkbookExamTimeValueInput({ ...input, attempt: duplicate })).toBeUndefined();
  const result = { ...input.formal.result, submissionRef: { ...attemptRef, rev: 2 as Revision } };
  expect(buildWorkbookExamTimeValueInput({ ...input, formal: { ...input.formal, result } })).toBeUndefined();
});
