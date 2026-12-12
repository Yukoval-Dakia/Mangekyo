import { factId, learnerId, stableId, type FactId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import { readThoughtPinsByConcept, type ThoughtPinConceptQuery } from './thought-pin.ts';

const learner = learnerId(stableId('pins', 'learner'));
const use = (name: string) => ({ id: factId(stableId('pins', name)), rev: 1 as Revision, accessEpoch: '3' as Tick });
const concept = use('concept');
const canonical = use('canonical');
const note = use('note');
const edgeIds = ['first', 'second', 'third'].map(name => use(name).id);
const query: ThoughtPinConceptQuery = {
  concept, conceptId: concept.id, edgeIds, gate: { kind: 'post-submit', authorization: 'receipt' },
};

function pinAccess() {
  const fact = vi.fn(async (id: FactId): Promise<FactSnapshot> => {
    const ref = { learner, id, rev: concept.rev };
    const base = { ref, purpose: ['storage'], accessEpoch: concept.accessEpoch };
    if (id === concept.id || id === canonical.id) {
      const merged_into = id === concept.id ? canonical.id : null;
      return { ...base, type: 'content.asset', value: { kind: 'concept', title: '惯性', aliases: [], merged_into, blocks: [] } };
    }
    if (id === note.id) return { ...base, type: 'activity.organizerNote', value: {} };
    if (!edgeIds.includes(id)) throw new Error('unexpected fact');
    return { ...base, type: 'content.knowledgeEdge', value: {
      kind: 'explains', scope: '力学', sourceUses: [note, concept],
      from: { kind: 'note', sourceUse: note }, to: { kind: 'concept', sourceUse: concept },
    } };
  });
  return { learner, purpose: 'storage', recipient: 'learner', read: { fact }, isUnavailable: () => false };
}

it('opens nothing for blind recall and authorizes a redirected concept before following edges', async () => {
  const access = pinAccess();
  const readNote = vi.fn(async () => undefined);
  const authorize = vi.fn(async ({ conceptId }: { conceptId: FactId }) => conceptId === concept.id);
  expect(await readThoughtPinsByConcept(access, { ...query, gate: { kind: 'blind' } }, readNote, authorize)).toEqual([]);
  expect(access.read.fact).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
  expect(await readThoughtPinsByConcept(access, query, readNote, authorize)).toEqual([]);
  expect(authorize.mock.calls.map(([call]) => call.conceptId)).toEqual([concept.id, canonical.id]);
  expect(access.read.fact.mock.calls.map(([id]) => id)).toEqual([concept.id, concept.id, canonical.id]);
  expect(readNote).not.toHaveBeenCalled();
});

it('deduplicates only authorized notes and keeps failed edge witnesses out of the accepted proof', async () => {
  const snapshot = {
    ref: { learner, id: note.id, rev: note.rev }, text: ' 先看外力 ', sticky: true, source: null,
    purpose: ['storage'], accessEpoch: note.accessEpoch, createdAt: '2026-01-01T00:00:00Z',
  };
  const readNote = vi.fn(async () => snapshot).mockResolvedValueOnce({ ...snapshot, accessEpoch: '2' as Tick });
  const pins = await readThoughtPinsByConcept(pinAccess(), query, readNote);
  expect(readNote).toHaveBeenCalledTimes(2);
  expect(pins).toHaveLength(1);
  expect(pins[0]).toMatchObject({ text: '先看外力', proof: { note: { id: note.id }, edge: { id: edgeIds[1] } } });
  expect(pins[0]?.proof.basis.map(w => w.id)).toEqual([concept.id, concept.id, canonical.id, edgeIds[1], note.id]);
});
