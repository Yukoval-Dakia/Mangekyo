import type { FactId, FactSnapshot, Revision } from '@mangekyo/kernel';
import {
  AssetBasisError, assetBodyReference, assetType, isPurposeWidenedContinuation, mergeTextbookBasis, parseAsset,
  sameJsonValue, strictlyWidens, type Asset, type AssetBasis, type AssetReadContext, type QuestionAsset,
} from '../../views/asset-contract.ts';
import { materialType } from '../../views/text-material.ts';

type IntakeRead = AssetReadContext['read'];
export const changedSource = () => new AssetBasisError('题目来源未授权教学用途或依据已变化。', 'basis_stale');

export async function openWidenedSource(read: IntakeRead, source: AssetBasis, expectedType: string, requireSameCurrentType = true) {
  const [pinned, current] = await Promise.all([read.fact(source.id, { mode: 'pinned', rev: source.rev }), read.fact(source.id, { mode: 'following' })]);
  if (pinned.type !== expectedType || (requireSameCurrentType && current.type !== expectedType)) throw changedSource();
  const changed = current.accessEpoch !== source.epoch || (requireSameCurrentType && current.ref.rev !== source.rev);
  if (changed && !(await isPurposeWidenedContinuation(read, pinned, source.epoch))) throw changedSource();
  return current;
}

export const openIntakeMaterial = (read: IntakeRead, source: AssetBasis) => openWidenedSource(read, source, materialType, true);

export function rebindIntakeSources<A extends Pick<QuestionAsset, 'basis' | 'blocks'>>(
  asset: A, sources: ReadonlyMap<FactId, FactSnapshot>,
): A {
  const basis = (asset.basis ?? []).map(w => {
    const next = sources.get(w.id);
    return next ? { ...w, rev: next.ref.rev, epoch: next.accessEpoch } : w;
  });
  const blocks = asset.blocks.map(block => {
    const reference = assetBodyReference(block.body);
    const next = reference && sources.get(reference.fact.id);
    if (!next || reference.type !== next.type || reference.fact.learner !== next.ref.learner ||
        !asset.basis?.some(w => w.id === reference.fact.id && w.rev === reference.fact.rev && w.type === reference.type)) return block;
    const ref = { ...reference, fact: next.ref };
    return block.body.kind === 'reference' ? { ...block, body: { ...block.body, target: ref } }
      : block.body.kind === 'sharedMaterial' || block.body.kind === 'image' ? { ...block, body: { ...block.body, source: ref } } : block;
  });
  return { ...asset, basis, blocks };
}

const continuationStepLimit = 16;
const canonicalAsset = (asset: Asset) => ({ ...asset, basis: mergeTextbookBasis(asset.basis ?? [], []) });

async function verifyBasisWidening(read: IntakeRead, oldSource: AssetBasis, newSource: AssetBasis) {
  if (oldSource.id !== newSource.id || oldSource.type !== newSource.type || newSource.rev <= oldSource.rev) return false;
  const steps = newSource.rev - oldSource.rev;
  if (steps > continuationStepLimit ||
      BigInt(newSource.epoch) - BigInt(oldSource.epoch) !== BigInt(steps)) return false;
  let previous = await read.fact(oldSource.id, { mode: 'pinned', rev: oldSource.rev });
  if (previous.type !== oldSource.type) return false;
  for (let hop = 1; hop <= steps; hop += 1) {
    const rev = hop === steps ? newSource.rev : oldSource.rev + hop;
    const next = await read.fact(oldSource.id, { mode: 'pinned', rev: rev as Revision });
    if (next.type !== oldSource.type || !sameJsonValue(next.value, previous.value) ||
        !strictlyWidens(previous.purpose, next.purpose)) return false;
    previous = next;
  }
  return true;
}

function sourceByTarget(learner: FactSnapshot['ref']['learner'], target: AssetBasis): FactSnapshot {
  return {
    ref: { learner, id: target.id, rev: target.rev }, type: target.type, accessEpoch: target.epoch,
  } as unknown as FactSnapshot;
}

async function verifyMonotonicRebind(
  read: IntakeRead, previous: Asset, next: Asset, learner: FactSnapshot['ref']['learner'],
) {
  const previousGroups = new Map<FactId, AssetBasis[]>();
  const nextGroups = new Map<FactId, AssetBasis[]>();
  for (const entry of previous.basis ?? []) previousGroups.set(entry.id, [...(previousGroups.get(entry.id) ?? []), entry]);
  for (const entry of next.basis ?? []) nextGroups.set(entry.id, [...(nextGroups.get(entry.id) ?? []), entry]);
  if (previousGroups.size !== nextGroups.size) return false;
  const updates = new Map<FactId, FactSnapshot>();
  for (const [id, oldEntries] of previousGroups) {
    const newEntries = nextGroups.get(id);
    if (!newEntries?.length) return false;
    if (newEntries.length > 1) {
      if (!sameJsonValue(newEntries, oldEntries)) return false;
      continue;
    }
    const target = newEntries[0]!;
    if (oldEntries.length === 1 && sameJsonValue(oldEntries[0], target)) continue;
    for (const oldEntry of oldEntries) {
      if (oldEntry.type !== target.type) return false;
      if (!sameJsonValue(oldEntry, target) && !await verifyBasisWidening(read, oldEntry, target)) return false;
    }
    updates.set(id, sourceByTarget(learner, target));
  }
  if (!updates.size) return false;
  const expected = rebindIntakeSources(previous, updates);
  return sameJsonValue(canonicalAsset(next), canonicalAsset(expected));
}

export async function checkIntakeAssetContinuation(
  read: IntakeRead, expectedEpoch: string, pinned: FactSnapshot, current: FactSnapshot, rebound: unknown,
) {
  let epoch = BigInt(expectedEpoch);
  let previous = pinned;
  let changedValue = false;
  if (pinned.type !== assetType || current.type !== assetType ||
      pinned.ref.id !== current.ref.id || current.ref.rev - pinned.ref.rev > continuationStepLimit) throw changedSource();
  for (let rev = pinned.ref.rev + 1; rev <= current.ref.rev; rev += 1) {
    const next = rev === current.ref.rev ? current : await read.fact(pinned.ref.id, { mode: 'pinned', rev: rev as Revision });
    const unchanged = sameJsonValue(previous.value, next.value);
    if (unchanged && strictlyWidens(previous.purpose, next.purpose)) {
      epoch += 1n;
    } else if (!unchanged && sameJsonValue(previous.purpose, next.purpose)) {
      if (!await verifyMonotonicRebind(read, parseAsset(previous.value), parseAsset(next.value), current.ref.learner)) {
        throw changedSource();
      }
      changedValue = true;
    } else {
      throw changedSource();
    }
    previous = next;
  }
  if (epoch !== BigInt(current.accessEpoch)) throw changedSource();
  if (changedValue) {
    if (rebound === undefined) throw changedSource();
    const finalAsset = parseAsset(current.value), target = parseAsset(rebound);
    if (!sameJsonValue(canonicalAsset(finalAsset), canonicalAsset(target)) &&
        !await verifyMonotonicRebind(read, finalAsset, target, current.ref.learner)) throw changedSource();
  }
}
