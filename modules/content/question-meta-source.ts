import {
  AssetBasisError, assetType, parseAsset, parseTextbookReference, questionPrompt,
  type AssetBasis, type AssetReadContext,
} from './views/asset-contract.ts';
import { hasPurpose, parseWireRef } from './views/parse.ts';
import { projectPublicCaptureMaterial } from './question-public-capture.ts';

function sourceReference(learner: AssetReadContext['learner'], ref: string, basis: readonly AssetBasis[]) {
  const bare = basis.filter(source => source.id === ref && source.type === assetType);
  if (bare.length === 1) return { witness: bare[0]! };
  const wire = parseWireRef(ref);
  if (!wire) return undefined;
  let reference;
  try { reference = parseTextbookReference({ fact: { learner, id: wire.fact.id, rev: wire.fact.rev }, type: wire.fact.type, anchor: wire.anchor }); } catch { return undefined; }
  const { fact, type, anchor } = reference;
  if (anchor.kind !== 'block') return undefined;
  const witness = basis.find(source => source.id === fact.id && source.rev === fact.rev && source.type === type);
  return witness && { witness, anchor };
}

/** Reopen the authorized source and return the fixed public block reference. */
export async function pinQuestionHintSource({ learner, read }: AssetReadContext, ref: string, basis: readonly AssetBasis[]) {
  const unavailable = () => new AssetBasisError('微提示来源缺少获准的固定公开锚点。');
  const source = sourceReference(learner, ref, basis);
  if (!source) throw unavailable();
  const { witness: { id, rev, type, epoch }, anchor } = source;
  const fact = await read.fact(id, { mode: 'pinned', rev, requirePurpose: 'teaching' });
  if (fact.ref.learner !== learner || fact.ref.id !== id || fact.ref.rev !== rev ||
      fact.type !== type || fact.accessEpoch !== epoch || !hasPurpose(fact.purpose, 'teaching')) throw unavailable();
  let blockId: string | undefined;
  if (fact.type === assetType) {
    const asset = parseAsset(fact.value);
    if (asset.kind === 'question' && (!anchor || anchor.blockId === asset.promptBlockId) && questionPrompt(asset).trim()) blockId = asset.promptBlockId;
  } else if (fact.type === 'capture.source' && anchor && projectPublicCaptureMaterial(fact.value, anchor)) blockId = anchor.blockId;
  if (!blockId) throw unavailable();
  return JSON.stringify({ v: 1, fact: { id, rev, type }, anchor: { kind: 'block', blockId } });
}
