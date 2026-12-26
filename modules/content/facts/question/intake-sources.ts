import type { FactId, FactSnapshot, Revision } from '@mangekyo/kernel';
import {
  AssetBasisError, assetBodyReference, assetType, isPurposeWidenedContinuation, mergeTextbookBasis, parseAsset,
  sameJsonValue, strictlyWidens, type Asset, type AssetBasis, type AssetReadContext, type QuestionAsset,
} from '../../views/asset-contract.ts';
import { materialType } from '../../views/text-material.ts';
import { intakeDiagramSourceType } from '../../views/question-public-capture.ts';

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

// 共享题还会因父题重新绑定同一份材料而升版。只允许这一层，父题的依据必须直接落在原材料和采集文档上。
function sharedParent(child: Asset, witness: AssetBasis, pinned: FactSnapshot) {
  if (child.kind !== 'question' || witness.type !== assetType) return false;
  const refs = child.blocks.flatMap(({ body }) =>
    body.kind === 'sharedMaterial' && body.source.type === assetType ? [body.source] : []);
  const [ref] = refs;
  if (refs.length !== 1 || ref?.anchor.kind !== 'block' || ref.fact.id !== witness.id ||
      ref.fact.rev !== witness.rev || ref.fact.learner !== pinned.ref.learner) return false;
  const parent = parseAsset(pinned.value);
  if (parent.kind !== 'question' || parent.promptBlockId !== ref.anchor.blockId) return false;
  const [material, document, ...extra] = parent.basis ?? [];
  if (material?.type !== materialType || extra.length || (document && document.type !== intakeDiagramSourceType)) return false;
  if (!parent.basis?.every(source => child.basis?.some(entry => sameJsonValue(source, entry)))) return false;
  return parent.blocks.some(({ body }) => body.kind === 'reference' && body.role === 'citation' &&
    body.target.anchor.kind === 'whole' && body.target.type === materialType &&
    body.target.fact.learner === pinned.ref.learner && body.target.fact.id === material.id && body.target.fact.rev === material.rev);
}

async function verifyBasisWidening(read: IntakeRead, child: Asset, oldSource: AssetBasis, newSource: AssetBasis) {
  if (oldSource.id !== newSource.id || oldSource.type !== newSource.type || newSource.rev <= oldSource.rev) return false;
  const steps = newSource.rev - oldSource.rev;
  const grants = BigInt(newSource.epoch) - BigInt(oldSource.epoch);
  if (steps > continuationStepLimit || grants < 0n || grants > BigInt(steps)) return false;
  let previous = await read.fact(oldSource.id, { mode: 'pinned', rev: oldSource.rev });
  if (previous.type !== oldSource.type) return false;
  const rebind = grants < BigInt(steps);
  if (rebind && !sharedParent(child, oldSource, previous)) return false;
  let widened = 0n;
  for (let hop = 1; hop <= steps; hop += 1) {
    const rev = hop === steps ? newSource.rev : oldSource.rev + hop;
    const next = await read.fact(oldSource.id, { mode: 'pinned', rev: rev as Revision });
    if (next.type !== oldSource.type) return false;
    if (sameJsonValue(next.value, previous.value)) {
      if (!strictlyWidens(previous.purpose, next.purpose)) return false;
      widened += 1n;
    } else {
      if (!rebind || !sameJsonValue(previous.purpose, next.purpose)) return false;
      if (!await verifyMonotonicRebind(read, parseAsset(previous.value), parseAsset(next.value), next.ref.learner)) return false;
    }
    previous = next;
  }
  return widened === grants;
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
      if (!sameJsonValue(oldEntry, target) && !await verifyBasisWidening(read, previous, oldEntry, target)) return false;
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
