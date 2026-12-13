import { expect, it, vi } from 'vitest';
import { factId, type FactSnapshot, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { stableId, studioLearner } from '../../core/identity.ts';
import { undoTextbookCommand } from '../../core/decisions.ts';
import { openUnderstandingActivity } from '../understanding-read.ts';

const id = factId(stableId('understanding-page'));
const tx = { learner: studioLearner } as ReadTransaction;
const material = factId(stableId('understanding-basis'));
const page = {
  title: '课本', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '独立作答' } }],
  basis: [{ id: material, rev: 1, epoch: '8', type: materialType }],
};
const root: FactSnapshot = {
  ref: { learner: studioLearner, id, rev: 4 as Revision }, type: textbookPageType, value: page,
  purpose: [researchPurpose], accessEpoch: '8' as Tick,
};
const dependency = { ...root, ref: { ...root.ref, id: material, rev: 1 }, type: materialType, value: { title: '材料', text: '说明' } };
const history = (author: string) => [
  { rev: 4, commandId: 'undo', kind: 'value', author: 'learner', data: page },
  { rev: 3, commandId: 'edit', kind: 'value', author: 'learner', data: { ...page, title: '修订' } },
  { rev: 2, commandId: 'grant', kind: 'value', author: 'companion', data: page },
  { rev: 1, commandId: 'write', kind: 'value', author, data: page },
];
const revisions = vi.fn(() => history('learner'));
const live = vi.fn(() => [{ id: dependency.ref.id, purpose: [researchPurpose] }]);
vi.mock('@mangekyo/kernel', async original => ({
  ...await original<typeof import('@mangekyo/kernel')>(),
  createAuthorizedFactReader: () => ({ fact: async () => root }),
  readFactsWithRevs: async () => [{ type: textbookPageType, currentRev: 4, createdTick: '1' }],
  readFactRevHistory: async () => revisions(),
  readCommandsLog: async () => [{ id: 'undo', type: undoTextbookCommand, input: JSON.stringify({ input: { priorRev: 2 } }) }],
  listLiveFactRows: async () => live(),
}));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  snapshotFactReaders: () => () => ({ fact: async (key: string) => key === id ? root : dependency }),
}));

it('撤销跳回相同内容，再越过授权修订追溯原作者，引用仍使用当前修订和代次', async () => {
  expect(await openUnderstandingActivity(tx, id)).toMatchObject({
    author: 'learner', born: '1', fragments: [{ anchor: 'b', text: '独立作答' }],
    basis: [{ id, rev: 4, epoch: '8', mode: 'following' }, { id: dependency.ref.id, mode: 'pinned' }],
  });
  revisions.mockReturnValueOnce(history('companion'));
  expect(await openUnderstandingActivity(tx, id)).toBeNull();
  live.mockReturnValueOnce([]);
  expect(await openUnderstandingActivity(tx, id)).toBeNull();
});
