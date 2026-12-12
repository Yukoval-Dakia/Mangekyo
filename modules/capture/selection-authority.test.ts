import { factId, FactNotFoundError, learnerId, type FactSnapshot } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import { externalSelectionFactId, externalSelectionType, readExternalSelectionRecord } from './views/external-selection.ts';
import { ExternalSelectionUnavailable, openSelectedExternalSource } from './views/external-source.ts';
import { planExternalBlockRetirements, planExternalBlockWork } from './views/external-blocks.ts';
import { captureSourceType } from './views/source.ts';

const learner = learnerId('A'.repeat(26));
const id = factId('B'.repeat(26));
const root = { kind: 'page', id: 'page-a' };
const grant = { id: 'reader', purpose: 'teaching' };
const selection = {
  id: 'library', root, active: true, preset: 'learning', recipients: [grant], continuity: [{ ...grant, sinceEpoch: '2' }],
};
const snapshot = (key: typeof id, rev: number, type: string, value: unknown, purpose = ['teaching']) => ({
  ref: { id: key, rev, learner }, type, value, purpose, accessEpoch: '0',
}) as unknown as FactSnapshot;

it('tries the canonical selection first and only falls back on a missing record', async () => {
  const canonical = await externalSelectionFactId(learner, selection.id);
  const legacyType = 'capture.librarySelection';
  const legacy = await externalSelectionFactId(learner, selection.id, legacyType);
  const read = { fact: vi.fn(async (key: typeof id) => {
    if (key !== legacy) throw new FactNotFoundError(key);
    return snapshot(legacy, 2, legacyType, selection);
  }) };
  await expect(readExternalSelectionRecord(read, learner, selection.id, 'library')).resolves.toMatchObject({ id: legacy });
  expect(read.fact.mock.calls.map(([key]) => key)).toEqual([canonical, legacy]);
  read.fact.mockClear();
  const missing = await externalSelectionFactId(learner, selection.id, 'capture.missingSelection');
  await expect(readExternalSelectionRecord(read, learner, selection.id, ['missing', 'missing', 'library']))
    .resolves.toMatchObject({ id: legacy });
  expect(read.fact.mock.calls.map(([key]) => key)).toEqual([canonical, missing, legacy]);
  read.fact.mockClear().mockRejectedValueOnce(new Error('denied'));
  await expect(readExternalSelectionRecord(read, learner, selection.id, 'library')).rejects.toThrow('denied');
  expect(read.fact).toHaveBeenCalledTimes(1);
});

it('checks both revisions against the current purpose, root, continuous grant and final denial check', async () => {
  const canonical = await externalSelectionFactId(learner, selection.id);
  const at = '2026-12-01T00:00:00.000Z';
  const envelope = {
    kind: 'external', externalId: root.id, sourceRoot: root, sourceSelectionId: selection.id, sourceSelectionEpoch: '2',
    retentionPolicy: 'retained', originals: [], unit: { kind: 'capture', title: '笔记', blocks: [] }, recordedAt: at, occurredAt: at,
  };
  const current = snapshot(id, 4, captureSourceType, envelope);
  const pinned = snapshot(id, 3, captureSourceType, envelope);
  const checkSelection = vi.fn(async () => {});
  const sourceRead = { fact: vi.fn(async () => current) };
  const access = {
    learner, sourceRead, purpose: grant.purpose, recipientId: grant.id, checkSelection,
    selectionRead: { fact: async () => snapshot(canonical, 3, externalSelectionType, selection) },
  };
  const open = () => openSelectedExternalSource(access, id, { mode: 'pinned', rev: pinned.ref.rev });
  sourceRead.fact.mockResolvedValueOnce(pinned);
  await expect(open()).resolves.toBe(pinned);
  for (const denied of [
    snapshot(id, 3, captureSourceType, { ...envelope, sourceSelectionEpoch: '1' }),
    snapshot(id, 3, captureSourceType, { ...envelope, sourceSelectionEpoch: '4' }),
    snapshot(id, 3, captureSourceType, { ...envelope, externalId: 'page-b' }),
    snapshot(id, 3, captureSourceType, envelope, ['storage']),
    current,
  ]) {
    sourceRead.fact.mockResolvedValueOnce(denied);
    await expect(open()).rejects.toBeInstanceOf(ExternalSelectionUnavailable);
  }
  sourceRead.fact.mockResolvedValueOnce(pinned).mockResolvedValueOnce(snapshot(id, 4, captureSourceType, envelope, ['storage']));
  await expect(open()).rejects.toBeInstanceOf(ExternalSelectionUnavailable);
  expect(checkSelection).toHaveBeenCalledTimes(1);
  checkSelection.mockRejectedValueOnce(new Error('revoked'));
  sourceRead.fact.mockResolvedValueOnce(pinned);
  await expect(open()).rejects.toThrow('revoked');
});

it('keeps block order and separate purposes when a single revision edits content and changes grants', () => {
  const block = (id: string, hash: string) => ({
    id, parentId: null,
    body: { kind: 'capture', layer: 'source', status: 'known', text: id, externalBody: {}, contentHash: hash.repeat(64) },
  });
  const at = '2026-12-01T00:00:00.000Z';
  const revision = (rev: number, purposes: string[], hash: string) => snapshot(id, rev, captureSourceType, {
    kind: 'external', externalId: root.id, sourceRoot: root, sourceSelectionId: selection.id, sourceSelectionEpoch: '2',
    retentionPolicy: 'retained', originals: [], recordedAt: at, occurredAt: at,
    unit: { kind: 'capture', title: '笔记', blocks: [block('same', 'a'), block('edited', hash)] },
  }, purposes);
  const old = revision(1, ['learning', 'teaching'], 'b');
  const next = revision(2, ['learning', 'background-research'], 'c');
  const plan = planExternalBlockRetirements(old, next);
  expect(plan.retire).toMatchObject([
    { witness: { rev: 1, blockId: 'edited' }, purposes: ['learning', 'teaching'] },
    { witness: { rev: 1, blockId: 'same' }, purposes: ['teaching'] },
  ]);
  expect(plan.rebuild.map(item => item.blockId)).toEqual(['edited', 'same']);
  expect(planExternalBlockWork(old, next, 'learning').rebuild).toEqual([plan.rebuild[0]]);
  const retracted = planExternalBlockRetirements(old, { ...next, value: null });
  expect(retracted.rebuild).toEqual([]);
  expect(retracted.retire.map(item => item.purposes)).toEqual([['learning', 'teaching'], ['learning', 'teaching']]);
});
