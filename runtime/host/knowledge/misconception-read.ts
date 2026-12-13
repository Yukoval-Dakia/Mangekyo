import { listLiveFactRows, type ExternalSourceCheck, type FactId, type ReadContext, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { hypothesisStatus } from '@mangekyo/module-companion/views/belief';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { openObjectiveCitations } from '@mangekyo/module-companion/views/objective-evidence';
import { extractedUnderstanding, reviewUnderstanding, type ExtractedUnderstanding } from '@mangekyo/module-companion/views/understanding';
import { hasRemoteExternalSource } from '../core/external-source-host.ts';
import { purpose as teachingPurpose } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { openFactWith } from './claim-evidence.ts';
import { openHypothesisObject } from './current-learning-object.ts';
import { openUnderstandingCitations } from './understanding-read.ts';

export const overviewSourceCheck = (check: ExternalSourceCheck): ExternalSourceCheck => async fact => {
  if (hasRemoteExternalSource()) await check(fact);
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
  tx: ReadTransaction, readStorage: OverviewReader, check: ExternalSourceCheck,
): Promise<ReadonlySet<string>> {
  const active = new Set<string>();
  const live = await listLiveFactRows(tx, { types: [memoryAssertionType], order: 'changed_desc' });
  const superseded = collectSupersededClaimIds(live).get(memoryAssertionType);
  const rows = live.filter(r => {
    const d = r.data;
    return d !== null && typeof d === 'object' && 'version' in d && 'kind' in d &&
      String(d.version) === '2' && d.kind === 'misconception' && 'belief' in d;
  });
  const current = rows.slice(0, 64).filter(row => !superseded?.has(row.id));
  const verify = overviewSourceCheck(check);
  for await (const { fact } of openOverviewFacts(readStorage, current)) {
    const data = trySync(() => extractedUnderstanding(fact.value));
    if (!data?.belief || data.belief.forgotten || data.scope.kind !== 'object') continue;
    if (hypothesisStatus(data) === 'disputed') continue;
    const evidence = await openUnderstandingEvidence(tx, data, verify);
    if (!evidence) continue;
    const reviewed = reviewUnderstanding(fact.ref.id, data, evidence.sources);
    if (reviewed.kind === 'value' && reviewed.value.outcome.kind === 'supported') active.add(data.scope.object);
  }
  return active;
}
