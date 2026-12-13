import type { FactSnapshot } from '@mangekyo/kernel';
import type { ClaimRef } from '../../views/claim.ts';
import { memoryAssertionType } from '../../views/memory-assertion.ts';
import type { ExtractedUnderstanding } from '../../views/understanding.ts';

export const matchesAssertionVersion = (fact: FactSnapshot, expected: ClaimRef) =>
  fact.type === memoryAssertionType && fact.ref.rev === expected.rev && fact.accessEpoch === expected.accessEpoch;
export const preservesEvidence = (previous: ExtractedUnderstanding, next: ExtractedUnderstanding) =>
  previous.evidence_refs.every((ref, i) => JSON.stringify(ref) === JSON.stringify(next.evidence_refs[i]));
