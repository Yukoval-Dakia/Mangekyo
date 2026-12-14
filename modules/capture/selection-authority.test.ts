import { factId, FactNotFoundError, learnerId, type CommandContext, type FactSnapshot } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import { externalSelectionFactId, externalSelectionFromSnapshot, externalSelectionType } from './views/external-selection.ts';
import {
  ExternalSelectionUnavailable,
  openSelectedExternalSource,
  prepareExternalIngest,
  prepareExternalRefreshInput,
} from './views/external-source.ts';
import { captureSourceType, sourceEnvelope } from './views/source.ts';
import grantSelection from './commands/external-grant-selection.ts';
import revokeSelection from './commands/external-revoke-selection.ts';
import refresh from './commands/external-refresh.ts';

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

it('部分撤权只打断对应接收方的连续授权，重新授权不能重开旧来源', async () => {
  const key = await externalSelectionFactId(learner, selection.id);
  const other = { id: 'reader2', purpose: 'teaching' };
  const settings = { selectionId: selection.id, expectedEpoch: '0', root, preset: 'learning', recipients: [grant, other] };
  let stored: FactSnapshot | undefined;
  const read = { fact: async () => {
    if (!stored) throw new FactNotFoundError(key);
    return stored;
  } };
  const ctx = { learner, read } as unknown as CommandContext;
  const [created] = await grantSelection.write(ctx, grantSelection.schema.parse(settings), undefined);
  if (created?.kind !== 'create') throw new Error('没有建立选源');
  expect(created.id).toBe(key);
  stored = snapshot(key, 1, externalSelectionType, created.data);
  const at = '2026-12-01T00:00:00.000Z';
  const original = await prepareExternalIngest(externalSelectionFromSnapshot(stored), {
    resourceId: root.id, lastEditedTime: at, title: '笔记', blocks: [],
  }, at);
  const sourceRead = { fact: async () => snapshot(original.id, 1, captureSourceType, original.envelope) };
  const open = (recipientId: string) => openSelectedExternalSource({
    learner, sourceRead, selectionRead: read, purpose: 'teaching', recipientId,
  }, original.id, { mode: 'following' });
  const revoke = revokeSelection.schema.parse({ selectionId: selection.id, expectedEpoch: '1', recipient: grant });
  const [revoked] = await revokeSelection.write(ctx, revoke, undefined);
  if (revoked?.kind !== 'correct') throw new Error('没有撤回授权');
  stored = snapshot(key, 2, externalSelectionType, revoked.data);
  await expect(open(grant.id)).rejects.toThrow(ExternalSelectionUnavailable);
  await expect(revokeSelection.write(ctx, revoke, undefined)).rejects.toThrow('选源代次已变更');
  const restore = grantSelection.schema.parse({ ...settings, expectedEpoch: '2' });
  const [restored] = await grantSelection.write(ctx, restore, undefined);
  if (restored?.kind !== 'correct') throw new Error('没有重新授权');
  stored = snapshot(key, 3, externalSelectionType, restored.data);
  expect(externalSelectionFromSnapshot(stored).continuity).toEqual([
    { id: learner, purpose: 'storage', sinceEpoch: '1' }, { ...grant, sinceEpoch: '3' }, { ...other, sinceEpoch: '1' },
  ]);
  await expect(open(grant.id)).rejects.toThrow(ExternalSelectionUnavailable);
  await expect(open(other.id)).resolves.toMatchObject({ ref: { id: original.id } });
});

it('无正文变化时只推进观测记录，拒绝过时正文和错误代次', async () => {
  const key = await externalSelectionFactId(learner, selection.id);
  const selected = snapshot(key, 2, externalSelectionType, selection);
  const first = '2026-12-01T00:00:00.000Z';
  const second = '2026-12-03T00:00:00.000Z';
  const original = await prepareExternalIngest(externalSelectionFromSnapshot(selected), {
    resourceId: root.id, lastEditedTime: first, title: '笔记', blocks: [],
  }, first);
  const source = sourceEnvelope(original.envelope);
  const target = { id: original.id, expectedRev: 1, accessEpoch: '0', selectionId: selection.id };
  const facts = new Map([[key, selected], [original.id, snapshot(original.id, 1, captureSourceType, source)]]);
  const ctx = { learner, read: { fact: async (id: typeof key) => {
    const fact = facts.get(id);
    if (!fact) throw new FactNotFoundError(id);
    return fact;
  } } } as unknown as CommandContext;
  const input = await prepareExternalRefreshInput(target, source, { ...source, occurredAt: second, recordedAt: second });
  expect(input).not.toHaveProperty('envelope');
  const observation = refresh.schema.parse(input);
  const [write] = await refresh.write(ctx, observation, undefined);
  if (write?.kind !== 'create' || !write.id) throw new Error('没有建立观测记录');
  expect(write).toMatchObject({ factType: 'capture.externalObservation', purpose: ['storage'], data: { lastEditedTime: second } });
  expect(write.data).not.toHaveProperty('unit');
  facts.set(write.id, snapshot(write.id, 1, write.factType, write.data));
  expect(await refresh.write(ctx, observation, undefined)).toEqual([]);
  const stale = refresh.schema.parse({ ...target, envelope: { ...source, unit: { ...source.unit, title: '旧标题' } } });
  await expect(refresh.write(ctx, stale, undefined)).rejects.toThrow('过时或同一版本不一致');
  const wrongEpoch = refresh.schema.parse({ ...input, selectionEpoch: '3' });
  await expect(refresh.write(ctx, wrongEpoch, undefined)).rejects.toThrow('外部观测代次已变更');
});
