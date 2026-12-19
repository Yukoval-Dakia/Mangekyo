import { isFactMemoryHeld, listLiveFactRows, type FactId, type FactSnapshot } from '@mangekyo/kernel';
import { checkIntakeAssetContinuation, openWidenedSource } from '../facts/question/intake-sources.ts';
import {
  AssetBasisError, checkQuestionTeachingSources, mergeTextbookBasis, parseAsset, sameJsonValue, type Asset,
  type AssetBasis, type AssetReadContext,
} from './asset-contract.ts';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import type { ContentReadScope } from './knowledge-graph-overview.ts';
import { hasPurpose } from './parse.ts';

export const syncIntakeQuestionGraphCommand = 'content.syncIntakeQuestionGraph';
export const intakeGraphSteps = ['rebind_concepts', 'teach_concepts', 'rebind_edges', 'teach_edges'] as const;
export type IntakeGraphStep = (typeof intakeGraphSteps)[number];

type SourceRead = AssetReadContext['read'];

// The hold applies to every hop, including pinned revisions and nested question sources.
export function unheldSourceRead(read: SourceRead): SourceRead {
  const held = new Map<FactId, Promise<boolean>>();
  return Object.assign({}, read, {
    async fact(id: FactId, options: Parameters<SourceRead['fact']>[1]) {
      if (!held.has(id)) held.set(id, isFactMemoryHeld(read, id));
      if (await held.get(id)) throw new AssetBasisError('来源已暂缓。', 'basis_stale');
      return read.fact(id, options);
    },
  });
}

async function refreshedBasis(read: SourceRead, asset: Asset) {
  const basis: AssetBasis[] = [];
  for (const source of asset.basis ?? []) {
    const origin = await openWidenedSource(read, source, source.type, false);
    if (!hasPurpose(origin.purpose, 'teaching')) return undefined;
    basis.push(origin.accessEpoch !== source.epoch
      ? { ...source, rev: origin.ref.rev, epoch: origin.accessEpoch } : source);
  }
  return mergeTextbookBasis(basis, []);
}

export async function resolveTeachingConcept(
  read: SourceRead, epoch: string, pinned: FactSnapshot, current: FactSnapshot, concept: Asset,
) {
  if (concept.kind !== 'concept' || concept.merged_into) return;
  const basis = await refreshedBasis(read, concept);
  if (!basis) return;
  const rebound = { ...concept, basis };
  const currentAsset = parseAsset(current.value);
  if (hasPurpose(current.purpose, 'teaching') && currentAsset.kind === 'concept' && !currentAsset.merged_into) {
    const currentBasis = await refreshedBasis(read, currentAsset);
    if (currentBasis) {
      await checkQuestionTeachingSources(read, { ...currentAsset, basis: currentBasis });
      await checkIntakeAssetContinuation(read, epoch, pinned, current, currentAsset);
      return { current, rebound, bound: true };
    }
  }
  await checkQuestionTeachingSources(read, rebound);
  await checkIntakeAssetContinuation(read, epoch, pinned, current, rebound);
  const bound = sameJsonValue(mergeTextbookBasis(parseAsset(current.value).basis ?? [], []), basis);
  if (!bound && (hasPurpose(current.purpose, 'teaching') || concept.blocks.some(b => b.body.kind !== 'text'))) {
    return;
  }
  return { current, rebound, bound };
}

export async function listIntakeQuestionEdgeIds(tx: ContentReadScope, questionIds: readonly FactId[]) {
  const ids: FactId[] = [];
  for (const id of new Set(questionIds)) {
    const rows = await listLiveFactRows(tx, {
      types: [knowledgeEdgeType], purpose: 'storage', order: 'id', jsonField: [['from', 'sourceUse', 'id'], id],
    }, true);
    ids.push(...rows.map(row => row.id));
  }
  return ids;
}
