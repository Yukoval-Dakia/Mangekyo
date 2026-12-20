import {
  factId, listLiveFactRows, readAvailable, readFactOrigin,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { isOwnWordsClaim, itemId as takeawayItemId } from '@mangekyo/module-activity/views/takeaway-values';
import { compareAscii, openFactOrNull } from '@mangekyo/module-activity/views/validation';
import { workbookGrantHistory } from '@mangekyo/module-activity/views/workbook-bank';
import { questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { recallClaimEvidence } from '@mangekyo/module-companion/views/belief';
import {
  ClaimInputError, claimType, claimValue, matchesClaimEvidence, type ClaimRef,
} from '@mangekyo/module-companion/views/claim';
import { claimTurn, collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { teachingRead } from '../core/identity.ts';
import { purposeAllows, trySync, type FactReader } from '../core/read-support.ts';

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

const takeawayAllowedResults = new Set(['incorrect', 'partial', 'pending', 'self-check']);
type StoredV1Claim = Extract<ReturnType<typeof claimValue>, { readonly version: 1 }>;
type ObjectClaimScope = Extract<StoredV1Claim['scope'], { readonly kind: 'object' }>;

function sameOwnWordsScope(a: ObjectClaimScope, b: ObjectClaimScope) {
  return a.object === b.object &&
    'anchor' in a && 'anchor' in b &&
    a.anchor.paperId === b.anchor.paperId && a.anchor.itemId === b.anchor.itemId &&
    a.basis.length === b.basis.length &&
    a.basis.every((ref, i) => {
      const other = b.basis[i];
      return other !== undefined &&
        ref.id === other.id && ref.rev === other.rev && ref.accessEpoch === other.accessEpoch;
    });
}

async function openExternalRefs(readStorage: Pick<ReadContext, 'fact'>, refs: readonly unknown[]) {
  for (const raw of refs) {
    const ref = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
    if (ref?.type !== captureSourceType) continue;
    const id = typeof ref.id === 'string' ? trySync(() => factId(ref.id as string)) : undefined;
    const rev = typeof ref.rev === 'number' && Number.isInteger(ref.rev) && ref.rev >= 1 ? ref.rev : undefined;
    if (!id || !rev) return false;
    const opened = await openFactOrNull(readStorage, id, { mode: 'pinned', rev: rev as Revision });
    if (opened?.type !== captureSourceType) return false;
  }
  return true;
}

export type PersonalTakeawayOptions = {
  readonly claimId: FactId;
  readonly readStorage: Pick<ReadContext, 'fact'>;
  readonly held: ReadonlySet<string>;
  readonly provenance?: Awaited<ReturnType<typeof readMemoryClaimOrigin>>;
};

export type PersonalTakeawayScopeResult =
  | { readonly matched: false }
  | { readonly matched: true; readonly objects: readonly FactSnapshot[] | undefined };

export async function openPersonalTakeawayScope(
  tx: ReadTransaction,
  claim: ReturnType<typeof claimValue>,
  options: PersonalTakeawayOptions,
): Promise<PersonalTakeawayScopeResult> {
  if (
    claim.version !== 1 || claim.origin !== 'learner' || claim.evidence_refs.length !== 0 ||
    claim.scope.kind !== 'object' || !('anchor' in claim.scope)
  ) {
    return { matched: false };
  }
  const fail = { matched: true as const, objects: undefined };
  const { claimId, readStorage, held } = options;
  if (held.has(claimId)) return fail;
  if ((await readFactOrigin(tx, claimId, 1 as Revision))?.author !== 'learner') return fail;
  const open = (id: FactId) => openFactWith(readStorage, id);
  const provenance = options.provenance ?? await readMemoryClaimOrigin(claim, open);
  if (!provenance || provenance.basis.some(fact => held.has(fact.ref.id))) return fail;
  const originId = provenance.basis.at(-1)?.ref.id;
  if (originId && (await readFactOrigin(tx, originId, 1 as Revision))?.author !== 'learner') return fail;
  const { origin } = provenance;
  if (
    origin.version !== 1 || !isOwnWordsClaim(origin) || origin.scope.kind !== 'object' ||
    !('anchor' in origin.scope) || !sameOwnWordsScope(claim.scope, origin.scope)
  ) {
    return fail;
  }
  const { scope } = origin;
  const { paperId, itemId } = scope.anchor;
  if (!trySync(() => takeawayItemId(itemId))) return fail;
  const { basis } = scope;
  if (basis.length !== 1 && basis.length !== 2) return fail;
  const conceptRef = basis.length === 2 ? basis[0] : undefined;
  const attemptRef = basis.length === 2 ? basis[1]! : basis[0]!;
  const expectedObject = conceptRef ? conceptRef.id : attemptRef.id;
  if (scope.object !== expectedObject || (conceptRef && conceptRef.id === attemptRef.id)) return fail;
  if (held.has(paperId) || held.has(attemptRef.id) || (conceptRef && held.has(conceptRef.id))) return fail;

  const [paperFact, attemptFact, conceptFact] = await Promise.all([
    open(paperId),
    open(attemptRef.id),
    conceptRef ? open(conceptRef.id) : Promise.resolve(undefined),
  ]);
  if (paperFact?.type !== workbookPaperType || attemptFact?.type !== workbookAttemptType) return fail;
  const paper = trySync(() => workbookPaper(paperFact.value));
  const attempt = trySync(() => workbookAttempt(attemptFact.value));
  if (!paper || !attempt || attempt.paperId !== paperId || !sameWorkbookJson(attempt.paper, paper)) return fail;
  if (paper.materialId !== null && held.has(paper.materialId)) return fail;
  const question = questionOf(attempt.paper, itemId);
  if (
    !question ||
    question.conceptIds?.some(cid => held.has(cid)) ||
    !attempt.feedback.some(item => item.questionId === itemId && takeawayAllowedResults.has(item.result))
  ) {
    return fail;
  }
  if (!await workbookGrantHistory(tx, readStorage, paperFact, 1, '0')) return fail;
  if (!await workbookGrantHistory(tx, readStorage, attemptFact, attemptRef.rev, attemptRef.accessEpoch)) return fail;
  const questionExternal: unknown[] = [
    ...(question.sharedMaterials ?? []).map(material => material.source),
    ...(question.kind === 'bank' ? question.sourceBasis : []),
  ];
  if (!await openExternalRefs(readStorage, questionExternal)) return fail;

  if (conceptRef) {
    if (conceptFact?.type !== assetType) return fail;
    const asset = trySync(() => parseAsset(conceptFact.value));
    if (asset?.kind !== 'concept' || asset.merged_into !== null) return fail;
    if (!await workbookGrantHistory(tx, readStorage, conceptFact, conceptRef.rev, conceptRef.accessEpoch)) return fail;
    if (!await openExternalRefs(readStorage, asset.basis ?? [])) return fail;
    return { matched: true, objects: [conceptFact, attemptFact] };
  }
  return { matched: true, objects: [attemptFact] };
}

// Reading the latest claim alone does not establish access to a learner's words.
export async function openClaimBasis(
  tx: ReadTransaction, claim: ReturnType<typeof claimValue>, open: (id: FactId) => Promise<FactSnapshot | undefined>,
  currentObject?: string | undefined, management = false,
) {
  const lineage = await readMemoryClaimOrigin(claim, open);
  if (!lineage) return { cause: 'basis_stale' } as const;
  const { evidence, excerpt, start } = recallClaimEvidence(lineage.origin);
  if (!evidence || !excerpt) return { cause: 'revoked' } as const;
  const source = await openClaimEvidence(tx, evidence, excerpt, start);
  if (!source) return { cause: 'revoked' } as const;
  if (!management && claim.version === 1 && claim.scope.kind === 'object' && currentObject !== claim.scope.object)
    return { cause: 'basis_stale' } as const;
  const basis = await openClaimScope(claim, open);
  if (!basis) return { cause: 'basis_stale' } as const;
  basis.push(...lineage.basis);
  return { source, evidence, excerpt, start, basis } as const;
}

export async function activeClaimSupport(
  tx: ReadTransaction, fact: FactSnapshot, now: number, currentObject: string | undefined, held: ReadonlySet<string>,
) {
  const claim = parseStoredClaim(fact.value);
  if (!claim || claim.version !== 1 || claim.action === 'forget') return;
  const deadline = claimDeadline(claim);
  if (deadline && Date.parse(deadline) <= now) return;
  const read = teachingRead(tx);
  const basis = await openClaimBasis(tx, claim, id => openFactWith(read, id), currentObject);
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
