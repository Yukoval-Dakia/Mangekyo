import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { openClassrooms } from '../classroom.ts';

const choices = ['first', 'second', 'third'];
const reference = '速度非负时，图线下的面积等于路程。';
it.each([
  [choices, 'B', 'second', 'correct'],
  [choices, 'B', 'third', 'incorrect'],
  [choices, 'C', 'third', 'correct'],
  [['A. first', 'B. second'], 'B', 'B. second', 'correct'],
  [choices, 'second', '2', 'correct'],
  [['0.5', '1/2'], '1/2', '0.5', 'incorrect'],
  [['same', 'same'], 'B', 'same', 'unknown'],
  [['B. first', 'second'], 'B', 'second', 'unknown'],
  [['B', 'second'], 'B', 'second', 'unknown'],
  [['2', 'second'], '2', 'second', 'unknown'],
  [choices, 'D', 'second', 'unknown'],
  [choices, undefined, 'second', 'unknown'],
  [choices, 'B', 'sec', 'unknown'],
  ['short-answer', reference, reference, 'unknown'],
  ['short-answer', reference, reference.slice(0, -1), 'unknown'],
  ['short-answer', reference, '速度始终不小于零，所以路程就是图下的面积。', 'unknown'],
  ['short-answer', reference, '面积是路程。', 'unknown'],
  ['short-answer', '24 m 是制动距离。', '24', 'unknown'],
  ['short-answer', '0.5', '1/2', 'correct'],
  ['short-answer', '0.5', '0.4', 'incorrect'],
] as const)('grades frozen classroom questions %#', async (options, expected, answer, outcome) => {
  await withLearnerDatabase(studioLearner, async db => {
    const rooms = openClassrooms(db, await studioModule('activity'), createStudioCommandHooks());
    const snapshot = options === 'short-answer'
      ? { kind: options, prompt: 'Answer' }
      : { kind: 'choice', prompt: 'Pick one', choices: options };
    const explanation = 'private explanation';
    const room = await rooms.prepInBackground({ requestId: 'question-prep', topic: 'Check', minutes: 10,
      blocks: [{ id: 'q', kind: 'question', title: 'Q', snapshot, gradingKey: { expected, explanation } }],
    });
    const kind = options === 'short-answer' && outcome === 'unknown' ? 'rubric' : snapshot.kind;
    expect(room.handout?.blocks[0]).toMatchObject({ snapshot: { kind }, status: 'presented' });
    expect(room.handout?.blocks[0]).not.toHaveProperty('gradingKey');
    const id = factId(room.id);
    const { classroom, checkId } = await rooms.submitBlock(id, 'q', { requestId: 'question-submit', answer });
    const result = outcome === 'unknown' ? 'self-check' : outcome;
    const block = classroom.handout?.blocks[0];
    expect(block).toMatchObject({ status: 'answered', answerState: { answer, result, explanation, ...(expected && { expected }) } });
    expect((await rooms.get(id)).handout?.blocks[0]).toEqual(block);
    const check = await db.query('SELECT data FROM fact_revs WHERE fact_id=$1', [checkId]);
    expect(check.rows).toMatchObject([{ data: { outcome, evidenceTier: 'assisted' } }]);
  });
});
