import type { FactId, FactSnapshot } from '@mangekyo/kernel';
import { openIntakeMaterial, openWidenedSource, rebindIntakeSources } from '../../facts/question/intake-sources.ts';
import { mergeTextbookBasis, questionAsset, sameJsonValue, type AssetReadContext } from '../../views/asset-contract.ts';
import { intakeSharedParentSources, materialType } from '../../views/intake-question-bank.ts';

export async function refreshIntakeQuestionSources(read: AssetReadContext['read'], question: FactSnapshot) {
  const asset = questionAsset(question.value);
  const shared = await intakeSharedParentSources(read, question);
  const sources = new Map<FactId, FactSnapshot>();
  if (shared) {
    sources.set(shared.parent.ref.id, shared.parent);
    sources.set(shared.material.ref.id, shared.material);
  }
  for (const witness of asset.basis ?? []) {
    if (shared && (sameJsonValue(witness, shared.parentWitness) || sameJsonValue(witness, shared.materialWitness))) {
      continue;
    }
    // Ordinary pinned revisions stay fixed unless their access epoch changed.
    const current = witness.type === materialType
      ? await openIntakeMaterial(read, witness)
      : await openWidenedSource(read, witness, witness.type, false);
    if (current.accessEpoch !== witness.epoch) sources.set(witness.id, current);
  }
  if (!sources.size) return undefined;
  const next = rebindIntakeSources(asset, sources);
  // Different verified revisions of one source can converge on the same grant.
  return sameJsonValue(asset, next) ? undefined : { ...next, basis: mergeTextbookBasis(next.basis, []) };
}
