import { type ExternalSourceCheck, type FactId, type ReadContext, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { readMisconceptions, type LearnerMisconceptions } from './misconceptions.ts';
import { openObjectiveCitations } from '@mangekyo/module-companion/views/objective-evidence';
import { type ExtractedUnderstanding } from '@mangekyo/module-companion/views/understanding';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { hasRemoteExternalSource } from '../core/external-source-host.ts';
import { purpose as teachingPurpose } from '../core/identity.ts';
import { openFactWith } from './claim-evidence.ts';
import { openHypothesisObject } from './current-learning-object.ts';
import { openUnderstandingCitations } from './understanding-read.ts';

export const overviewSourceCheck = (check: ExternalSourceCheck): ExternalSourceCheck => async fact => {
  if (fact.type === captureSourceType && hasRemoteExternalSource()) await check(fact);
};

export async function openUnderstandingEvidence(tx: ReadTransaction, data: ExtractedUnderstanding, check: ExternalSourceCheck) {
  const objectBasis = data.belief ? await openHypothesisObject(tx, data, () => true, check) : [];
  if (!objectBasis) return null;
  const sources = data.belief
    ? await openObjectiveCitations(tx, data.evidence_refs, teachingPurpose, () => true)
    : await openUnderstandingCitations(tx, data.evidence_refs, 'storage');
  return sources.length === data.evidence_refs.length ? { objectBasis, sources } : null;
}

export type OverviewReader = Pick<ReadContext, 'fact'> & { preloadFollowing?: (ids: readonly FactId[]) => Promise<void> };

// Preloading only fills the snapshot reader. Each fact must still pass its purpose and external source checks.
export async function* openOverviewFacts<T extends { id: FactId }>(read: OverviewReader, rows: readonly T[]) {
  if (rows.length) await read.preloadFollowing?.(rows.map(row => row.id));
  for (const row of rows) {
    const fact = await openFactWith(read, row.id);
    if (fact) yield { row, fact };
  }
}

export async function readActiveMisconceptionConceptIds(
  tx: ReadTransaction, readStorage: OverviewReader, check: ExternalSourceCheck, causes?: LearnerMisconceptions,
): Promise<ReadonlySet<string>> {
  const verify = overviewSourceCheck(check);
  const { items } = await readMisconceptions(tx, causes ?? (() => true), undefined, {
    ...(readStorage.preloadFollowing && { preloadFollowing: readStorage.preloadFollowing }),
    check: async fact => {
      const current = await openFactWith(readStorage, fact.ref.id);
      if (!current || current.ref.rev !== fact.ref.rev || current.accessEpoch !== fact.accessEpoch) return false;
      await verify(fact);
      return true;
    },
  });
  return new Set(items.map(item => item.value.conceptId));
}
