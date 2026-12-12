import { expect, it, vi } from 'vitest';
import { factId, learnerId, stableId, type ReadTransaction, type Revision } from '@mangekyo/kernel/host-api';
import * as knowledge from '@mangekyo/module-content/views/knowledge-edge';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { loadExposedQuestionIds, workbookPartEdges } from '../iqdb.ts';

const learner = learnerId(stableId('iqdb-learner'));
const idFor = (name: string) => factId(stableId('iqdb', name));

it('parses only edges from the requested question among 1000 part_of rows', async () => {
  const parent = { id: idFor('parent'), rev: 1, accessEpoch: '0' };
  const rows = Array.from({ length: 1000 }, (_, i) => {
    const child = { id: idFor('child-' + i), rev: 2, accessEpoch: '0' };
    return {
      id: idFor('edge-' + i), currentRev: 1,
      data: {
        kind: 'part_of', from: { kind: 'question', sourceUse: child }, to: { kind: 'question', sourceUse: parent },
        sourceUses: [child, parent], scope: 'question-part:1',
      },
    };
  });
  const tx = { learner, async query() { return { rows }; } } as unknown as ReadTransaction;
  const parse = vi.spyOn(knowledge, 'parseKnowledgeEdge');
  try {
    const child = idFor('child-900');
    expect(await workbookPartEdges(tx, [child])).toEqual({ [child + ':2']: idFor('edge-900') });
    expect(parse).toHaveBeenCalledTimes(1);
  } finally {
    parse.mockRestore();
  }
});

it('does not lock prepared or offered help and drops displayed help after teaching is revoked', async () => {
  await withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'storage' });
    const activityId = idFor('activity');
    const help = (kind: string) => ({
      kind: 'create' as const, id: idFor(kind), factType: 'activity.helpExposure', purpose: ['storage', 'teaching'],
      data: {
        kind, content: { id: idFor(kind + '-content'), rev: 1 }, step: { kind: 'hint', order: 1 }, alsoAppliesTo: [],
        mount: { activityId, issuance: { id: activityId, rev: 1 }, item: { itemId: idFor(kind + '-item') } },
      },
    });
    const recall = idFor('recall');
    await write([
      help('prepared'), help('offered'), help('released'), help('displayed'),
      { ...help('permit'), data: { phase: 'permit', itemId: idFor('permit-item') } },
      { kind: 'create', id: idFor('submission'), factType: 'activity.recallSubmission', purpose: ['storage', 'teaching'],
        data: { issuance: { id: activityId, rev: 1 }, itemId: recall, responseId: 'answer', answer: 'A', observation: 'complete' } },
    ], 1);
    expect(await db.snapshot({ learner }, loadExposedQuestionIds)).toEqual(
      new Set([recall, idFor('displayed-content'), idFor('displayed-item')]),
    );
    await write([{ kind: 'set_purpose', id: idFor('displayed'), expectedRev: 1 as Revision, purpose: ['storage'] }], 2);
    expect(await db.snapshot({ learner }, loadExposedQuestionIds)).toEqual(new Set([recall]));
  }, { postgres: false });
});
