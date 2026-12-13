import type { FactId, FactSnapshot } from '@mangekyo/kernel';
import { openIntakeMaterial, openWidenedSource, rebindIntakeSources } from '../../facts/question/intake-sources.ts';
import { questionAsset, sameJsonValue, type AssetReadContext } from '../../views/asset-contract.ts';
import { intakeSharedParentSources, materialType } from '../../views/intake-question-bank.ts';
import { intakeDiagramSourceType } from '../../views/question-public-capture.ts';

export async function refreshIntakeQuestionSources(read: AssetReadContext['read'], question: FactSnapshot) {
  const asset = questionAsset(question.value);
  const shared = await intakeSharedParentSources(read, question);
  const sources = new Map<FactId, FactSnapshot>();
  if (shared) {
    sources.set(shared.parent.ref.id, shared.parent);
    sources.set(shared.material.ref.id, shared.material);
  } else {
    for (const witness of asset.basis ?? []) {
      if (witness.type === materialType) sources.set(witness.id, await openIntakeMaterial(read, witness));
    }
  }
  for (const witness of asset.basis ?? []) {
    if (witness.type !== intakeDiagramSourceType) continue;
    const current = await openWidenedSource(read, witness, witness.type, false);
    if (current.accessEpoch !== witness.epoch) sources.set(witness.id, current);
  }
  const next = rebindIntakeSources(asset, sources);
  return sources.size && !sameJsonValue(asset, next) ? next : undefined;
}
