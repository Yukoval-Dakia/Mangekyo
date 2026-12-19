import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { transitionClassroom } from '../commands/classroom/transition.ts';
import { buildHandoutFromDrafts } from '../views/classroom-handout.ts';
import { seedClassroom } from '../views/classroom.ts';
import { classroomFact } from '../views/classroom-values.ts';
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

it('MAN-672 · 讲义推进、跳过和结束均由块投影，旧课堂保留原进度', () => {
  const turn = factId('01KFS4AAA00000000000000010');
  const doc = buildHandoutFromDrafts(['a', 'b', 'c', 'd'].map(id => ({
    id, kind: 'explanation', title: id, markdown: id,
  })), { presentFirst: true });
  const start = seedClassroom({ topic: 't', minutes: 15 }, turn, undefined, doc);
  const next = transitionClassroom(start, 'advance', turn);
  expect(next.handout?.blocks[1]).toMatchObject({ status: 'presented', frozenAtRev: 2 });
  const skipped = transitionClassroom(classroomFact(next), 'skip', turn);
  expect(skipped.steps.map(s => s.status)).toEqual(['presented', 'skipped', 'active', 'pending']);
  const end = transitionClassroom(skipped, 'finish', turn);
  expect(end.handout?.blocks.map(b => b.status)).toEqual(['presented', 'skipped', 'presented', 'skipped']);
  expect(classroomFact({ ...next, handout: doc }).steps).toEqual(next.steps);
  expect(classroomFact({ ...next, handout: undefined }).steps).toEqual(next.steps);
});
