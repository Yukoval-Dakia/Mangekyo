import { describe, expect, it } from 'vitest';
import { factId, type Revision, type Tick } from '@mangekyo/kernel';
import saveTakeawayCmd from './commands/own-words-takeaway-save.ts';
import { claimType, claimValue } from './views/claim.ts';
import { isOwnWordsClaim, ownWordsClaim } from '@mangekyo/module-activity/views/takeaway-values';
import { workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';

const PAPER_ID = factId('01J00000000000000000000010');
const ATTEMPT_ID = factId('01J00000000000000000000011');
const CLAIM_ID = factId('01J00000000000000000000012');
const T0 = '2026-12-01T10:00:00.000Z';

function makePaperAndAttempt() {
  const paper = {
    title: '综合练习卷',
    materialId: null,
    savedAt: T0,
    questions: [
      { id: 'q1', kind: 'exact' as const, prompt: '1+1=?', answers: ['2'], selfCheck: false, explanation: null },
      { id: 'q2', kind: 'rubric' as const, prompt: '推导能量守恒', rubric: '步骤完整', rubricVersion: 'rubric-v1', explanation: null },
      { id: 'q3', kind: 'exact' as const, prompt: '简述概念', answers: ['参考'], selfCheck: true, explanation: null },
    ],
  };
  const attempt = {
    paperId: PAPER_ID,
    requestId: 'req-sub-1',
    submittedAt: T0,
    gradingVersion: 'workbook-v2',
    paper,
    answers: { q1: '2', q2: '我的推导', q3: '我的简述' },
    feedback: [
      { questionId: 'q1', result: 'correct', answer: '2', expected: { kind: 'exact', values: ['2'] }, explanation: null },
      {
        questionId: 'q2', result: 'pending', answer: '我的推导',
        expected: { kind: 'rubric', rubric: '步骤完整', rubricVersion: 'rubric-v1' }, explanation: null,
      },
      { questionId: 'q3', result: 'self-check', answer: '我的简述', expected: { kind: 'exact', values: ['参考'] }, explanation: null },
    ],
  };
  return { paper, attempt };
}

describe('own-words takeaway command & schema (MAN-54)', () => {
  it('allows saving takeaways for subjective (pending) and self-check items while rejecting objective correct items', async () => {
    const { paper, attempt } = makePaperAndAttempt();
    const ctx = {
      learner: PAPER_ID as unknown as Parameters<typeof saveTakeawayCmd.write>[0]['learner'],
      read: {
        fact: async (id: string) =>
          id === PAPER_ID
            ? {
                ref: { learner: PAPER_ID, id: PAPER_ID, rev: 1 as Revision },
                type: workbookPaperType, value: paper, purpose: ['storage'], accessEpoch: '0' as Tick,
              }
            : {
                ref: { learner: PAPER_ID, id: ATTEMPT_ID, rev: 1 as Revision },
                type: workbookAttemptType, value: attempt, purpose: ['storage'], accessEpoch: '0' as Tick,
              },
      },
    } as unknown as Parameters<typeof saveTakeawayCmd.write>[0];

    const runSave = (itemId: string) =>
      saveTakeawayCmd.write(
        ctx,
        saveTakeawayCmd.schema.parse({
          id: CLAIM_ID,
          binding: { paperId: PAPER_ID, attempt: { id: ATTEMPT_ID, rev: 1 }, itemId, requestId: 'tk-req-1', text: '先画受力图', savedAt: T0 },
        }),
        undefined,
      );

    await expect(runSave('q1')).rejects.toThrow('口诀题位与实际作答不匹配');
    const rubricWrites = await runSave('q2');
    expect(rubricWrites[0]).toMatchObject({ kind: 'create', factType: claimType, sticky: true, data: { text: '先画受力图', savedAt: T0 } });
    const rubricClaim = rubricWrites[0]!.kind === 'create' ? rubricWrites[0]!.data : null;
    expect(claimValue(rubricClaim)).toEqual(rubricClaim);
    expect(rubricClaim).toMatchObject({ sticky: true, scope: { object: ATTEMPT_ID } });
    expect(isOwnWordsClaim(rubricClaim, undefined, ATTEMPT_ID, PAPER_ID, 'q2')).toBe(true);

    const selfCheckWrites = await runSave('q3');
    expect(selfCheckWrites[0]).toMatchObject({ kind: 'create', factType: claimType });
  });

  it('validates optional savedAt on ownWordsClaim while remaining backward compatible with legacy claims', () => {
    const legacy = ownWordsClaim(
      { paperId: PAPER_ID, attempt: { id: ATTEMPT_ID, rev: 1 as Revision }, itemId: 'q2', requestId: 'tk-legacy', text: '注意单位' },
      undefined,
      '0' as Tick,
    );
    const { object: _object, ...scope } = legacy.scope;
    expect(isOwnWordsClaim({ ...legacy, scope }, undefined, ATTEMPT_ID, PAPER_ID, 'q2')).toBe(true);
    expect(isOwnWordsClaim(legacy, undefined, ATTEMPT_ID, PAPER_ID, 'q2')).toBe(true);
    expect(isOwnWordsClaim({ ...legacy, savedAt: T0 }, undefined, ATTEMPT_ID, PAPER_ID, 'q2')).toBe(true);
    expect(isOwnWordsClaim({ ...legacy, savedAt: 'not-a-timestamp' }, undefined, ATTEMPT_ID, PAPER_ID, 'q2')).toBe(false);
  });
});
