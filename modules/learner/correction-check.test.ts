import { factWriter } from '../../kernel/test/fact-writer.ts';
import { type Revision, type Tick } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { readable } from '../../kernel/src/commands/fact-collection.ts';
import { createAuthorizedFactReader } from '../../kernel/src/commands/reads.ts';
import type { ReadTransaction } from '../../kernel/src/db/types.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import {
  correctionRetestDue,
  planCorrectionCheck,
  type CorrectionReopen,
  type CorrectionVariant,
} from './correction-check.ts';
import { learner, seed, snapshot, use as ref } from './test/facts.ts';

const day = 86_400_000;
const now = Date.parse('2026-11-21T05:00:00.000Z');
const at = (ms: number) => new Date(now + ms).toISOString();
const correction = {
  source: ref(2, 'test.recordedCorrection'),
  originalQuestion: ref(3, 'activity.workspaceEntry'),
  admittedAt: '10' as Tick,
  correctedAt: at(0),
};
const proof = ref(6, 'content.knowledgeEdgeEvidence');
const question = ref(4, 'activity.workspaceEntry');
const variant: CorrectionVariant = {
  question,
  edge: ref(5, 'content.knowledgeEdge'),
  kind: 'variant_of',
  from: correction.originalQuestion,
  to: question,
  verification: proof,
  basis: [proof],
  variant: { relation: 'numbers_only', spoilsNext: 'none' },
  history: 'unseen',
};

it('offers a fresh numbers_only variant when authorized', async () => {
  const reopen: CorrectionReopen = async (target, purpose) => snapshot(target, {}, [purpose]);
  expect(await planCorrectionCheck(reopen, correction, [variant], 1, now)).toMatchObject({
    kind: 'offer',
    variant,
    suggestedDurationMs: 30_000,
  });
});

it('rechecks the 24h reservation against the pinned question and current authorization', { timeout: 20_000 }, () =>
  withLearnerDatabase(learner, async db => {
    const { source, originalQuestion } = correction;
    const apply = factWriter(db, { learner, purpose: 'storage' });
    await apply([seed(source, ['storage', 'background-research']), seed(originalQuestion, ['storage', 'teaching'])], 20);
    const reopen = (tx: ReadTransaction): CorrectionReopen => (target, purpose) =>
      readable(() => createAuthorizedFactReader(tx, purpose, () => true).reopen(target));
    const recorded = { ...correction, originalQuestion: { ...originalQuestion, mode: 'pinned' as const } };
    const plan = await db.snapshot({ learner }, tx => planCorrectionCheck(reopen(tx), recorded, [], 1, now));
    if (plan?.kind !== 'scheduled') throw new Error('Missing scheduled Work');
    const dueAt = now + day;
    expect(plan.todo.trigger.fireAtMs).toBe(dueAt);
    const due = (ms: number, revision = 1, subject: typeof correction = recorded) =>
      db.snapshot({ learner }, tx => correctionRetestDue(reopen(tx), subject, plan.todo, revision, ms));
    expect(await due(dueAt - 1)).toBe(false);
    await apply([{ kind: 'correct', id: originalQuestion.id, expectedRev: originalQuestion.rev, data: { title: '更正标题' } }], 21);
    expect(await due(dueAt)).toBe(true);
    expect(await due(dueAt, 1, correction)).toBe(false);
    expect(await due(dueAt, 2)).toBe(false);
    for (const [rev, purpose] of [[2, ['storage']], [3, ['storage', 'teaching']]] as const) {
      await apply([{ kind: 'set_purpose', id: originalQuestion.id, expectedRev: rev as Revision, purpose }], 20 + rev);
      expect(await due(dueAt), 'authorization loss or an old epoch').toBe(false);
    }
  }, { postgres: Boolean(testDatabaseUrl) }));
