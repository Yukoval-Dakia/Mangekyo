import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { recordHandoutQuestionAnswer } from '../commands/classroom/handout.ts';
import { parseHandoutDocument } from '../views/classroom-handout.ts';

it('keeps a presented legacy question intact and treats its text key as a reference', () => {
  const expected = '24 m 是制动距离。';
  const snapshot = { kind: 'short-answer', prompt: '说明结果的含义。' };
  const doc = parseHandoutDocument({ version: 2, rev: 1, blocks: [{
    id: 'q', kind: 'question', title: 'Q', status: 'presented', frozenAtRev: 1, snapshot, gradingKey: { expected },
  }] });
  for (const answer of [expected, '24']) {
    const { block } = recordHandoutQuestionAnswer(doc, 'q', {
      answer, submittedAt: new Date().toISOString(),
      submissionRef: { id: factId('01KFS4AAA00000000000000010'), rev: 1 as Revision },
    });
    expect(block).toMatchObject({ snapshot, answerState: { answer, expected, result: 'self-check' } });
  }
});
