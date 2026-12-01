import { createCommandReadContext, readAvailable, readFactOrigin, type ReadTransaction } from '@mangekyo/kernel';
import { matchesClaimEvidence, type ClaimRef } from './claim.ts';
import { parseStoredClaim } from './memory-overview.ts';

export function createMemoryClaimReads(callerPurpose: string) {
  const openClaimFact = (tx: ReadTransaction, id: ClaimRef['id'], purpose = callerPurpose) =>
    readAvailable(() => createCommandReadContext(tx, purpose).fact(id, { mode: 'following' }));
  async function openClaimEvidence(tx: ReadTransaction, ref: ClaimRef, excerpt: string, start = 0, legacy = false) {
    const fact = await openClaimFact(tx, ref.id);
    if (!fact || !matchesClaimEvidence(fact, ref, excerpt, start, legacy)) return;
    return (await readFactOrigin(tx, ref.id, ref.rev))?.author === 'learner' ? fact : undefined;
  }
  async function managedClaimEvidence(tx: ReadTransaction, claim: ReturnType<typeof parseStoredClaim>) {
    if (!claim) return 'unknown';
    if (claim.version === 0) return claim.source ? (await openClaimEvidence(tx, claim.source, claim.quote, 0, true) ? 'current' : 'unavailable') : 'unknown';
    if (claim.scope.kind === 'object') {
      for (const ref of claim.scope.basis) {
        const object = await openClaimFact(tx, ref.id);
        if (object?.ref.rev !== ref.rev || object.accessEpoch !== ref.accessEpoch) return 'unavailable';
      }
    }
    for (const ref of claim.evidence_refs) if (!await openClaimEvidence(tx, ref, ref.excerpt, ref.start)) return 'unavailable';
    return claim.evidence_refs.length ? 'current' : 'unknown';
  }
  return { openClaimFact, openClaimEvidence, managedClaimEvidence };
}
