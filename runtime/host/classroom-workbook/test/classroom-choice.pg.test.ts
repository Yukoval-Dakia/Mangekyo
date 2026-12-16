import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { openClassrooms } from '../classroom.ts';

const choices = ['first', 'second', 'third'];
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
] as const)('grades frozen classroom options %#', async (options, expected, answer, outcome) => {
  await withLearnerDatabase(studioLearner, async db => {
    const rooms = openClassrooms(db, await studioModule('activity'), createStudioCommandHooks());
    const snapshot = { kind: 'choice', prompt: 'Pick one', choices: options };
    const room = await rooms.prepInBackground({ requestId: 'choice-prep', topic: 'Choice', minutes: 10,
      blocks: [{ id: 'q', kind: 'question', title: 'Q', snapshot, gradingKey: { expected } }],
    });
    const { classroom, checkId } = await rooms.submitBlock(factId(room.id), 'q', { requestId: 'choice-submit', answer });
    const result = outcome === 'unknown' ? 'self-check' : outcome;
    expect(classroom.handout?.blocks[0]).toMatchObject({ status: 'answered', answerState: { answer, result } });
    const check = await db.query('SELECT data FROM fact_revs WHERE fact_id=$1', [checkId]);
    expect(check.rows).toMatchObject([{ data: { outcome, evidenceTier: 'assisted' } }]);
  });
});
