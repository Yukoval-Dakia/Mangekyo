import type { FactId, FactSnapshot } from '@mangekyo/kernel';
import {
  AssetBasisError, assetBodyReference, assetType, isPurposeWidenedContinuation, parseAsset, sameJsonValue, strictlyWidens,
  type AssetBasis, type AssetReadContext, type QuestionAsset,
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

export function rebindIntakeSources(asset: QuestionAsset, sources: ReadonlyMap<FactId, FactSnapshot>): QuestionAsset {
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

export async function checkIntakeAssetContinuation(
  read: IntakeRead, expectedEpoch: string, pinned: FactSnapshot, current: FactSnapshot, rebound: unknown,
) {
  let previous = pinned;
  let epoch = BigInt(expectedEpoch);
  let refreshed = false;
  if (pinned.type !== assetType || current.type !== assetType || current.ref.rev - pinned.ref.rev > 16) throw changedSource();
  for (let rev = pinned.ref.rev + 1; rev <= current.ref.rev; rev++) {
    const next = rev === current.ref.rev ? current : await read.fact(pinned.ref.id, { mode: 'pinned', rev: rev as AssetBasis['rev'] });
    const unchanged = sameJsonValue(previous.value, next.value);
    if (unchanged && strictlyWidens(previous.purpose, next.purpose)) epoch += 1n;
    else if (!refreshed && !unchanged && sameJsonValue(previous.purpose, next.purpose) && sameJsonValue(parseAsset(next.value), rebound)) {
      refreshed = true;
    } else throw changedSource();
    previous = next;
  }
  if (epoch !== BigInt(current.accessEpoch)) throw changedSource();
}
