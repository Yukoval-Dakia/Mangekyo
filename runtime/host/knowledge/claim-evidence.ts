import {
  listLiveFactRows, readAvailable, readFactOrigin, type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { recallClaimEvidence } from '@mangekyo/module-companion/views/belief';
import {
  ClaimInputError, claimType, claimValue, matchesClaimEvidence, type ClaimRef,
} from '@mangekyo/module-companion/views/claim';
import { teachingRead } from '../core/identity.ts';
import { claimTurn, collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { compareAscii } from '@mangekyo/module-activity/views/validation';
import { purposeAllows, type FactReader } from '../core/read-support.ts';

export const matchesRef = (fact: FactSnapshot | undefined, ref: { rev: number; accessEpoch: string }) =>
  Boolean(fact && fact.ref.rev === ref.rev && fact.accessEpoch === ref.accessEpoch);
export const openFactWith = (read: FactReader, id: FactId) => readAvailable(() => read.fact(id, { mode: 'following' }));

export function parseStoredClaim(value: unknown) {
  try {
    return claimValue(value);
  } catch (error) {
    if (!(error instanceof ClaimInputError)) throw error;
    return undefined;
  }
}

export async function readMemoryClaimOrigin(
  claim: NonNullable<ReturnType<typeof parseStoredClaim>>,
  open: (id: FactId) => Promise<FactSnapshot | undefined>,
) {
  const basis: FactSnapshot[] = [];
  let origin = claim;
  while (origin.version === 1 && origin.origin === 'learner' && origin.supersedes) {
    const expected = origin.supersedes;
    if (basis.length === 12 || basis.some(fact => fact.ref.id === expected.id)) return;
    const previous = await open(expected.id);
    if (!previous || !matchesRef(previous, expected) || previous.type !== claimType) return;
    const parsed = parseStoredClaim(previous.value);
    if (!parsed) return;
    basis.push(previous);
    origin = parsed;
  }
  return { origin, basis };
}

export async function openEvidenceWith(
  tx: ReadTransaction, read: FactReader, ref: ClaimRef, excerpt: string, start = 0,
) {
  const fact = await openFactWith(read, ref.id);
  if (!fact || !matchesClaimEvidence(fact, ref, excerpt, start)) return undefined;
  return (await readFactOrigin(tx, ref.id, ref.rev))?.author === 'learner' ? fact : undefined;
}

export const openClaimEvidence = (tx: ReadTransaction, ref: ClaimRef, excerpt: string, start = 0) =>
  openEvidenceWith(tx, teachingRead(tx), ref, excerpt, start);

export function claimDeadline(claim: ReturnType<typeof claimValue>) {
  if (claim.version === 0) return;
  const reopen = claim.refusal?.reopen_condition;
  return reopen?.kind === 'at' ? reopen.at : claim.valid_until;
}

export async function openClaimScope(
  claim: ReturnType<typeof claimValue>, open: (id: FactId) => Promise<FactSnapshot | undefined>,
  allowed?: (fact: FactSnapshot) => Promise<unknown>,
) {
  const basis: FactSnapshot[] = [];
  if (claim.version === 1 && claim.scope.kind === 'object') {
    for (const ref of claim.scope.basis) {
      const fact = await open(ref.id);
      if (!fact || !matchesRef(fact, ref) || (allowed && !(await allowed(fact)))) return;
      basis.push(fact);
    }
  }
  return basis;
}

// Reading the latest claim alone does not establish access to a learner's words.
export async function openClaimBasis(
  tx: ReadTransaction, claim: ReturnType<typeof claimValue>, open: (id: FactId) => Promise<FactSnapshot | undefined>,
  currentObject?: string | undefined, management = false, allRefusalObjects = false,
) {
  const lineage = await readMemoryClaimOrigin(claim, open);
  if (!lineage) return { cause: 'basis_stale' } as const;
  const { evidence, excerpt, start } = recallClaimEvidence(lineage.origin);
  if (!evidence || !excerpt) return { cause: 'revoked' } as const;
  const source = await openClaimEvidence(tx, evidence, excerpt, start);
  if (!source) return { cause: 'revoked' } as const;
  const allowObjectRefusal = allRefusalObjects && claim.version === 1 && claim.category === 'refusal';
  if (!management && !allowObjectRefusal && claim.version === 1 && claim.scope.kind === 'object' &&
      currentObject !== claim.scope.object) {
    return { cause: 'basis_stale' } as const;
  }
  const basis = await openClaimScope(claim, open);
  if (!basis) return { cause: 'basis_stale' } as const;
  basis.push(...lineage.basis);
  return { source, evidence, excerpt, start, basis } as const;
}

export async function activeClaimSupport(
  tx: ReadTransaction, fact: FactSnapshot, now: number, currentObject: string | undefined, held: ReadonlySet<string>,
  allRefusalObjects = false,
) {
  const claim = parseStoredClaim(fact.value);
  if (!claim || claim.version !== 1 || claim.action === 'forget') return;
  if (claim.category !== 'refusal' && held.has(fact.ref.id)) return;
  const deadline = claimDeadline(claim);
  if (deadline && Date.parse(deadline) <= now) return;
  const read = teachingRead(tx);
  const basis = await openClaimBasis(tx, claim, id => openFactWith(read, id), currentObject, false, allRefusalObjects);
  if (basis.cause) return;
  const support = [basis.source, ...basis.basis];
  return support.some(item => held.has(item.ref.id)) ? undefined : support;
}

export async function queryCurrentMemoryClaims(
  tx: ReadTransaction,
  options: { ownTurn?: string | undefined; management?: boolean; query?: string; before?: string; learner?: boolean; type?: string },
) {
  const { ownTurn, management, query, before, learner, type = claimType } = options;
  const live = await listLiveFactRows(tx, { types: [type], order: 'created_desc_id_desc' });
  const superseded = collectSupersededClaimIds(live, { ownTurn }).get(type);
  const needle = query?.toLowerCase();
  const filtered = live.filter(row => {
    const d = row.data as Record<string, unknown> | null;
    if (type !== claimType && (!d || typeof d !== 'object' || !('belief' in d))) return false;
    if (ownTurn !== undefined && claimTurn(d) === ownTurn) return false;
    if (superseded?.has(row.id)) return false;
    if (needle !== undefined && !String(d?.text ?? d?.quote ?? '').toLowerCase().includes(needle)) return false;
    if (before !== undefined && !(row.id < before)) return false;
    if (!learner) {
      const beliefForgotten = (d?.belief as { forgotten?: unknown } | undefined)?.forgotten;
      if (d?.action === 'forget' || beliefForgotten === true || String(beliefForgotten) === 'true') return false;
      if (!purposeAllows(row.purpose, 'teaching')) return false;
    }
    return true;
  });
  if (learner) filtered.sort((a, b) => compareAscii(b.id, a.id));
  return filtered.slice(0, learner || management ? 51 : 24).map(row => ({ id: row.id as ClaimRef['id'], tick: row.createdTick }));
}
