import { FactNotFoundError, learnerId, type FactId, type CommandContext, type FactSnapshot } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import {
  externalSelectionFactId, externalSelectionFromSnapshot, externalSelectionType,
} from './views/external-selection.ts';
import {
  ExternalSelectionUnavailable, openSelectedExternalSource, prepareExternalIngest, prepareExternalRefreshInput,
} from './views/external-source.ts';
import { captureSourceType, sourceEnvelope } from './views/source.ts';
import grantSelection from './commands/external-grant-selection.ts';
import revokeSelection from './commands/external-revoke-selection.ts';
import refresh from './commands/external-refresh.ts';

const learner = learnerId('A'.repeat(26)), at = '2026-12-01T00:00:00.000Z';
const root = { kind: 'page', id: 'page-a' }, grant = { id: 'reader', purpose: 'teaching' };
const selection = {
  id: 'library', root, active: true, preset: 'learning',
  recipients: [grant], continuity: [{ ...grant, sinceEpoch: '2' }],
};
const snapshot = (key: FactId, rev: number, type: string, value: unknown, purpose = ['teaching']) =>
  ({ ref: { id: key, rev, learner }, type, value, purpose, accessEpoch: '0' }) as unknown as FactSnapshot;
const ingestNote = (sel: FactSnapshot) => prepareExternalIngest(externalSelectionFromSnapshot(sel), {
  resourceId: root.id, lastEditedTime: at, title: '笔记', blocks: [],
}, at);

async function selectedNote() {
  const key = await externalSelectionFactId(learner, selection.id);
  const selected = snapshot(key, 2, externalSelectionType, selection);
  const { id, envelope } = await ingestNote(selected);
  const source = sourceEnvelope(envelope);
  const revision = (rev: number, patch = {}, purpose?: string[]) =>
    snapshot(id, rev, captureSourceType, { ...source, ...patch }, purpose);
  return { key, selected, id, source, revision };
}

it('checks both revisions against the current purpose, root, continuous grant and final denial check', async () => {
  const { key, id, revision } = await selectedNote();
  const current = revision(4), pinned = revision(3);
  const checkSelection = vi.fn(async () => {}), sourceRead = { fact: vi.fn(async () => current) };
  const access = {
    learner, sourceRead, purpose: grant.purpose, recipientId: grant.id, checkSelection,
    selectionRead: { fact: async () => snapshot(key, 3, externalSelectionType, selection) },
  };
  const open = () => openSelectedExternalSource(access, id, { mode: 'pinned', rev: pinned.ref.rev });
  sourceRead.fact.mockResolvedValueOnce(pinned);
  await expect(open()).resolves.toBe(pinned);
  for (const [label, past, live] of [
    ['pre-grant', revision(3, { sourceSelectionEpoch: '1' })],
    ['future', revision(3, { sourceSelectionEpoch: '4' })],
    ['other page', revision(3, { externalId: 'page-b' })],
    ['private past', revision(3, {}, ['storage'])], ['revision drift', current],
    ['private now', pinned, revision(4, {}, ['storage'])],
  ] as const) {
    sourceRead.fact.mockResolvedValueOnce(past).mockResolvedValueOnce(live ?? current);
    await expect(open(), label).rejects.toBeInstanceOf(ExternalSelectionUnavailable);
  }
  expect(checkSelection).toHaveBeenCalledTimes(1);
  checkSelection.mockRejectedValueOnce(new Error('revoked'));
  sourceRead.fact.mockResolvedValueOnce(pinned);
  await expect(open()).rejects.toThrow('revoked');
});

it('部分撤权只打断对应接收方的连续授权，重新授权不能重开旧来源', async () => {
  const key = await externalSelectionFactId(learner, selection.id);
  const other = { id: 'reader2', purpose: 'teaching' };
  const settings = { selectionId: selection.id, root, preset: 'learning', recipients: [grant, other] };
  const authorize = (expectedEpoch: string) =>
    grantSelection.write(ctx, grantSelection.schema.parse({ ...settings, expectedEpoch }), undefined);
  let stored: FactSnapshot | undefined;
  const read = { fact: async () => stored ?? Promise.reject(new FactNotFoundError(key)) };
  const ctx = { learner, read } as unknown as CommandContext;
  const [created] = await authorize('0');
  if (created?.kind !== 'create') throw new Error('没有建立选源');
  expect(created.id).toBe(key);
  stored = snapshot(key, 1, externalSelectionType, created.data);
  const original = await ingestNote(stored);
  const sourceRead = { fact: async () => snapshot(original.id, 1, captureSourceType, original.envelope) };
  const open = (recipientId: string) => openSelectedExternalSource(
    { learner, sourceRead, selectionRead: read, purpose: 'teaching', recipientId }, original.id, { mode: 'following' },
  );
  const revoke = revokeSelection.schema.parse({ selectionId: selection.id, expectedEpoch: '1', recipient: grant });
  const [revoked] = await revokeSelection.write(ctx, revoke, undefined);
  if (revoked?.kind !== 'correct') throw new Error('没有撤回授权');
  stored = snapshot(key, 2, externalSelectionType, revoked.data);
  await expect(open(grant.id)).rejects.toThrow(ExternalSelectionUnavailable);
  await expect(revokeSelection.write(ctx, revoke, undefined)).rejects.toThrow('选源代次已变更');
  const [restored] = await authorize('2');
  if (restored?.kind !== 'correct') throw new Error('没有重新授权');
  stored = snapshot(key, 3, externalSelectionType, restored.data);
  expect(externalSelectionFromSnapshot(stored).continuity).toEqual([
    { id: learner, purpose: 'storage', sinceEpoch: '1' }, { ...grant, sinceEpoch: '3' }, { ...other, sinceEpoch: '1' },
  ]);
  await expect(open(grant.id)).rejects.toThrow(ExternalSelectionUnavailable);
  await expect(open(other.id)).resolves.toMatchObject({ ref: { id: original.id } });
});

it('无正文变化时只推进观测记录，拒绝过时正文和错误代次', async () => {
  const { key, id, selected, source, revision } = await selectedNote();
  const second = '2026-12-03T00:00:00.000Z';
  const target = { id, expectedRev: 1, accessEpoch: '0', selectionId: selection.id };
  const facts = new Map([[key, selected], [id, revision(1)]]);
  const ctx = {
    learner, read: { fact: async (k: typeof key) => facts.get(k) ?? Promise.reject(new FactNotFoundError(k)) },
  } as unknown as CommandContext;
  const unchanged = { ...source, occurredAt: second, recordedAt: second };
  const input = await prepareExternalRefreshInput(target, source, unchanged);
  expect(input).not.toHaveProperty('envelope');
  const observation = refresh.schema.parse(input);
  const [write] = await refresh.write(ctx, observation, undefined);
  if (write?.kind !== 'create' || !write.id) throw new Error('没有建立观测记录');
  expect(write).toMatchObject({
    factType: 'capture.externalObservation', purpose: ['storage'], data: { lastEditedTime: second },
  });
  expect(write.data).not.toHaveProperty('unit');
  facts.set(write.id, snapshot(write.id, 1, write.factType, write.data));
  expect(await refresh.write(ctx, observation, undefined)).toEqual([]);
  for (const [raw, message] of [
    [{ ...target, envelope: { ...source, unit: { ...source.unit, title: '旧标题' } } }, '过时或同一版本不一致'],
    [{ ...input, selectionEpoch: '3' }, '外部观测代次已变更'],
  ] as const) await expect(refresh.write(ctx, refresh.schema.parse(raw), undefined)).rejects.toThrow(message);
});
