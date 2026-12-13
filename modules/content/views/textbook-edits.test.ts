import { expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { applyTextbookRevision } from '../facts/textbook/revision.ts';
import { filterRebasedPreviewItems, parseTextbookRevision, previewTextbookRevision } from './textbook-edits.ts';
import { textbookPageType } from './textbook-page.ts';

const id = factId('01KFS4AAA00000000000000001');
const learner = learnerId('01KFS4AAA00000000000000002');
const body = { kind: 'text', text: '正文' } as const;
const page = { title: '教材', blocks: [{ id: 'first', parentId: null, body }] };
const snapshot: FactSnapshot = {
  ref: { id, learner, rev: 1 as Revision }, accessEpoch: '0' as Tick, purpose: ['teaching'], type: textbookPageType, value: page,
};
const ctx = { learner, read: { fact: async () => snapshot } };
const insert = { kind: 'insert', blockId: 'second', parentId: null, beforeId: 'first', body };
const move = { kind: 'move', blockId: 'first', parentId: 'second', beforeId: null };
const request = { id, expectedRev: 1, clientEditSeq: 2, edits: [insert, move] };

it('uses the inserted anchor for the subsequent move in both preview and application', async () => {
  const preview = await previewTextbookRevision(ctx, request);
  expect(preview.items.map(i => i.state === 'ready' && i.after?.block.parentId)).toEqual([null, 'second']);
  const result = await applyTextbookRevision(ctx, page, parseTextbookRevision(request), true);
  expect(result.blocks).toEqual([{ id: 'second', parentId: null, body }, { id: 'first', parentId: 'second', body }]);
});

it('rejects a move with content and an insertion without content', () => {
  expect(() => parseTextbookRevision({ ...request, edits: [{ ...move, body }] })).toThrow('教材数据含有未声明字段');
  expect(() => parseTextbookRevision({ ...request, edits: [{ ...insert, body: undefined }] })).toThrow('教材数据必须是对象');
});

it('keeps independent edits ordered and never promotes a rejected insertion to a valid anchor', async () => {
  const unrelated = { ...insert, blockId: 'other', beforeId: null };
  const { items } = await previewTextbookRevision(ctx, { ...request, edits: [insert, unrelated, move] });
  expect(filterRebasedPreviewItems(page, page, items)).toEqual({ items, rebaseable: true });
  const result = filterRebasedPreviewItems(page, { ...page, retiredBlockIds: ['second'] }, items);
  expect(result.items).toMatchObject([
    { state: 'invalid', reason: '教材差异的目标已变更：second' },
    { state: 'ready', edit: { blockId: 'other' } },
    { state: 'invalid', reason: '教材差异的位置已变更：second' },
  ]);
  expect(result.rebaseable).toBe(true);
  expect(filterRebasedPreviewItems(page, { ...page, archived: true }, items).rebaseable).toBe(false);
});
