import {
  bindFactGrantHistory, bindFactMemoryHolds, factId, FactNotFoundError, isFactUnavailable, iterateObjectCatalog,
  isRecord, listEffectRows, readAvailable, readFactOrigin, readFactRevHistory, readSupersedingFacts,
  type FactId, type FactReadOptions, type FactSnapshot, type Json, type LiveFactRow, type ReadContext,
  type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import {
  isOwnWordsClaim, itemId as takeawayItemId, ownWordsClaimTypes,
} from '@mangekyo/module-activity/views/takeaway-values';
import { catchUnavailable, compareAscii, openFactOrNull } from '@mangekyo/module-activity/views/validation';
import { workbookGrantHistory } from '@mangekyo/module-activity/views/workbook-bank';
import { questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  sameWorkbookJson, sharedMaterialWitnesses, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
  type WorkbookQuestion,
} from '@mangekyo/module-activity/views/workbook-values';
import { workspaceEntry, workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { recallClaimEvidence } from '@mangekyo/module-companion/views/belief';
import {
  ClaimInputError, claimType, claimValue, matchesClaimEvidence, type ClaimRef, type SteerLocation,
} from '@mangekyo/module-companion/views/claim';
import { claimTurn, collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import {
  AssetBasisError, assetType, checkSharedMaterialProvenance, frozenBankQuestionBasis, parseAsset, parseTextbookBasis,
  questionAsset, type AssetBasis,
} from '@mangekyo/module-content/views/asset-contract';
import { teachingRead } from '../core/identity.ts';
import { createMemoryHoldChecker, type MemoryHoldChecker } from '../core/memory-holds.ts';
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

// Only completed polls belong to the agent transcript. The stream and pending queue are not evidence.
export async function acceptedSteers(tx: ReadTransaction, id: FactId, location?: SteerLocation) {
  const source = await openFactWith(teachingRead(tx), id);
  if (source?.type !== 'activity.studyTurn' || !isRecord(source.value) || source.value.turnOnly ||
      source.value.memoryVersion !== 1 || source.value.caseId !== 'companion' || await createMemoryHoldChecker(tx)(id)) return [];
  const rows = await listEffectRows(tx, {
    ownerKind: 'session', ownerId: id, label: 'turn:steer', state: 'done', order: 'started_asc',
    ...(location && { stepKey: location.step }),
  });
  return rows.flatMap(({ result, stepKey }) => {
    const raw = isRecord(result) ? result.reply : result;
    if (typeof raw !== 'string') return [];
    const parsed: unknown = trySync(() => JSON.parse(raw));
    const messages = Array.isArray(parsed) ? parsed : isRecord(parsed) ? parsed.steers : undefined;
    if (!Array.isArray(messages)) return [];
    return messages.flatMap((message: unknown, index) =>
      (!location || index === location.index) && isRecord(message) && message.kind === 'steer' &&
      typeof message.text === 'string' && typeof message.id === 'string'
        ? [{ text: message.text, steer: { step: stepKey, index } }] : []);
  });
}

export async function openEvidenceWith(
  tx: ReadTransaction, read: FactReader, ref: ClaimRef & { steer?: SteerLocation }, excerpt: string, start = 0,
) {
  const fact = await openFactWith(read, ref.id);
  const steer = fact && ref.steer && (await acceptedSteers(tx, ref.id, ref.steer))[0]?.text;
  if (!fact || !matchesClaimEvidence(fact, ref, excerpt, start, steer)) return undefined;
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
type GrantHistoryFn = (current: FactSnapshot, rev: Revision, epoch: string) => Promise<boolean>;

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

const witnessOf = (fact: FactSnapshot): AssetBasis => ({
  id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type,
});

function isOwnWordsLineageClaim(
  parsed: ReturnType<typeof parseStoredClaim>,
  scope: ObjectClaimScope,
): boolean {
  return Boolean(
    parsed && parsed.version === 1 && parsed.origin === 'learner' &&
    parsed.authority === 'directive' && parsed.category === 'claim' &&
    parsed.evidence_refs.length === 0 &&
    parsed.scope.kind === 'object' && 'anchor' in parsed.scope &&
    sameOwnWordsScope(scope, parsed.scope),
  );
}

async function verifyClaimLineage(
  tx: ReadTransaction,
  claimFact: FactSnapshot,
  claim: StoredV1Claim,
  scope: ObjectClaimScope,
  provenance: NonNullable<Awaited<ReturnType<typeof readMemoryClaimOrigin>>>,
  isHeld: MemoryHoldChecker,
  grantHistory: GrantHistoryFn,
) {
  const claimId = claimFact.ref.id;
  if (!isOwnWordsLineageClaim(claim, scope) || await isHeld(claimId)) return false;
  if (!await grantHistory(claimFact, 1 as Revision, '0')) return false;
  for (const hop of provenance.basis) {
    if (hop.ref.id === claimId || await isHeld(hop.ref.id)) return false;
    if (!isOwnWordsLineageClaim(parseStoredClaim(hop.value), scope)) return false;
    if (!await grantHistory(hop, 1 as Revision, '0')) return false;
  }
  const { origin } = provenance;
  if (
    origin.version !== 1 || !isOwnWordsClaim(origin) || origin.scope.kind !== 'object' ||
    !('anchor' in origin.scope) || !sameOwnWordsScope(scope, origin.scope)
  ) {
    return false;
  }
  const chainIds = [claimId, ...provenance.basis.map(fact => fact.ref.id)];
  const originId = provenance.basis.at(-1)?.ref.id ?? claimId;
  const revRows = await readFactRevHistory(tx, { factIds: chainIds });
  const revsByFact = Map.groupBy(revRows, row => row.factId);
  for (const id of chainIds) {
    const revs = revsByFact.get(id);
    if (!revs?.length || !revs.some(r => r.rev === 1)) return false;
    for (const r of revs) {
      if (r.kind !== 'value' || r.author !== 'learner') return false;
      const parsedRev = parseStoredClaim(r.data);
      if (!isOwnWordsLineageClaim(parsedRev, scope)) return false;
      if (id === originId && !isOwnWordsClaim(parsedRev)) return false;
    }
  }
  return true;
}

async function collectConceptWitnesses(
  open: (id: FactId) => Promise<FactSnapshot | undefined>,
  conceptId: FactId,
  witnesses: AssetBasis[],
) {
  const visited = new Set<FactId>();
  let cur: FactId | null = conceptId;
  for (let depth = 0; cur !== null && depth < 16; depth += 1) {
    if (visited.has(cur)) return false;
    visited.add(cur);
    const fact = await open(cur);
    if (!fact) return false;
    if (fact.type === assetType) {
      const asset = trySync(() => parseAsset(fact.value));
      if (asset?.kind !== 'concept') return false;
      witnesses.push(witnessOf(fact));
      cur = asset.merged_into;
      continue;
    }
    if (fact.type === workspaceEntryType) {
      const entry = trySync(() => workspaceEntry(fact.value));
      if (entry?.kind !== 'concept') return false;
      witnesses.push(witnessOf(fact));
      return true;
    }
    return false;
  }
  return cur === null;
}

async function verifyIntakeDiagramStorage(
  open: (id: FactId) => Promise<FactSnapshot | undefined>,
  grantHistory: GrantHistoryFn,
  materialId: string | null,
  diagram: NonNullable<Exclude<WorkbookQuestion, { kind: 'bank' }>['intakeDiagram']>,
) {
  if (materialId === null) return false;
  const docFact = await open(diagram.source.id);
  if (docFact?.type !== intakeFactType) return false;
  if (!await grantHistory(docFact, diagram.source.rev, diagram.source.epoch)) return false;
  const doc = trySync(() => intakeDocument(docFact.value));
  const ref = doc?.extraction.drafts?.questions.find(q => q.draftId === diagram.draftId)?.diagramCropRef;
  return Boolean(
    doc && doc.materialId === materialId && ref &&
    ref.sha256 === diagram.diagramCropRef.sha256 &&
    ref.rasterSha256 === diagram.diagramCropRef.rasterSha256 &&
    ref.page === diagram.diagramCropRef.page &&
    ref.bbox.every((coord, i) => coord === diagram.diagramCropRef.bbox[i]),
  );
}

async function collectQuestionWitnesses(
  read: Pick<ReadContext, 'fact'>,
  open: (id: FactId) => Promise<FactSnapshot | undefined>,
  grantHistory: GrantHistoryFn,
  paperMaterialId: string | null,
  question: WorkbookQuestion,
  witnesses: AssetBasis[],
) {
  for (const cid of question.conceptIds ?? []) {
    if (!await collectConceptWitnesses(open, cid, witnesses)) return false;
  }
  if (question.kind === 'bank') {
    const bankWitnesses = trySync(() => frozenBankQuestionBasis(question));
    if (!bankWitnesses?.length) return false;
    const bankSource = await open(bankWitnesses[0]!.id);
    if (bankSource?.type !== assetType || !trySync(() => questionAsset(bankSource.value))) return false;
    witnesses.push(...bankWitnesses);
    for (const material of question.sharedMaterials) {
      const raw = material.source;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const src = raw as Record<string, unknown>;
      if (src.epoch !== undefined) {
        const parsed = trySync(() => parseTextbookBasis([src]));
        if (!parsed?.length) return false;
        witnesses.push(parsed[0]!);
      } else {
        const id = typeof src.id === 'string' ? trySync(() => factId(src.id as string)) : undefined;
        const rev = typeof src.rev === 'number' && Number.isInteger(src.rev) && src.rev >= 1 ? src.rev : undefined;
        const type = typeof src.type === 'string' && src.type ? src.type : undefined;
        if (!id || !rev || !type) return false;
        if (!question.sourceBasis.some(w => w.id === id && w.rev === rev && w.type === type)) return false;
      }
    }
    return true;
  }
  if (question.intakeBasis?.length) witnesses.push(...question.intakeBasis);
  if (question.sharedMaterials?.length) {
    const shared = trySync(() => sharedMaterialWitnesses(question.sharedMaterials));
    if (!shared) return false;
    witnesses.push(...shared);
  }
  if (question.intakeDiagram) {
    if (!await verifyIntakeDiagramStorage(open, grantHistory, paperMaterialId, question.intakeDiagram)) return false;
  }
  if (question.sourceQuestionRef) {
    const srcId = factId(question.sourceQuestionRef.id);
    const [pinned, current] = await Promise.all([
      openFactOrNull(read, srcId, { mode: 'pinned', rev: question.sourceQuestionRef.rev }),
      open(srcId),
    ]);
    if (!pinned || !current || pinned.type !== current.type) return false;
    if (pinned.type === assetType) {
      const qAsset = trySync(() => questionAsset(pinned.value));
      if (!qAsset) return false;
      witnesses.push(...(qAsset.basis ?? []));
    } else if (pinned.type === workspaceEntryType) {
      const entry = trySync(() => workspaceEntry(pinned.value));
      if (entry?.kind !== 'question') return false;
      for (const b of entry.basis) {
        const bFact = await open(b.id);
        if (!bFact || !await grantHistory(bFact, b.rev, b.epoch)) return false;
        witnesses.push(witnessOf(bFact));
      }
    } else {
      return false;
    }
  }
  return true;
}

export type PersonalTakeawayOptions = {
  readonly claimId: FactId;
  readonly readStorage: Pick<ReadContext, 'fact'>;
  readonly held?: ReadonlySet<string>;
  readonly isHeld?: MemoryHoldChecker;
  readonly provenance?: Awaited<ReturnType<typeof readMemoryClaimOrigin>>;
};

export type PersonalTakeawayScopeResult =
  | { readonly matched: false }
  | {
      readonly matched: true;
      readonly objects: readonly FactSnapshot[] | undefined;
      readonly origin?: StoredV1Claim;
      readonly lineage?: readonly FactSnapshot[];
    };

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
  const { claimId, readStorage } = options;
  const isHeld = options.isHeld ?? createMemoryHoldChecker(tx, options.held);
  const intakeMaterialIds = new Set<FactId>();
  const guardedStorage: Pick<ReadContext, 'fact'> = bindFactMemoryHolds(
    bindFactGrantHistory({
      async fact<Value = Json>(id: FactId, opts: FactReadOptions) {
        if (await isHeld(id)) throw new FactNotFoundError(id);
        const snap = await readStorage.fact<Value>(id, opts);
        if (snap.type === intakeFactType) {
          const doc = trySync(() => intakeDocument(snap.value));
          if (!doc) throw new AssetBasisError('原卷识别记录无效。');
          intakeMaterialIds.add(doc.materialId);
        }
        return snap;
      },
    }, tx),
    tx,
  );
  const open = (id: FactId) => openFactWith(guardedStorage, id);
  const grantHistory: GrantHistoryFn = (current, rev, epoch) =>
    workbookGrantHistory(tx, guardedStorage, current, rev, epoch);

  const { scope } = claim;
  const claimFact = await open(claimId);
  if (!claimFact || !ownWordsClaimTypes.includes(claimFact.type)) return fail;
  const provenance = options.provenance ?? await readMemoryClaimOrigin(claim, open);
  if (!provenance || !await verifyClaimLineage(tx, claimFact, claim, scope, provenance, isHeld, grantHistory)) {
    return fail;
  }
  const { paperId, itemId } = scope.anchor;
  if (!trySync(() => takeawayItemId(itemId))) return fail;
  const { basis } = scope;
  if (basis.length !== 1 && basis.length !== 2) return fail;
  const conceptRef = basis.length === 2 ? basis[0] : undefined;
  const attemptRef = basis.length === 2 ? basis[1]! : basis[0]!;
  const expectedObject = conceptRef ? conceptRef.id : attemptRef.id;
  if (scope.object !== expectedObject || (conceptRef && conceptRef.id === attemptRef.id)) return fail;

  const [paperFact, attemptFact, conceptFact] = await Promise.all([
    open(paperId),
    open(attemptRef.id),
    conceptRef ? open(conceptRef.id) : Promise.resolve(undefined),
  ]);
  if (paperFact?.type !== workbookPaperType || attemptFact?.type !== workbookAttemptType) return fail;
  const paper = trySync(() => workbookPaper(paperFact.value));
  const attempt = trySync(() => workbookAttempt(attemptFact.value));
  if (!paper || !attempt || attempt.paperId !== paperId || !sameWorkbookJson(attempt.paper, paper)) return fail;
  if (paper.materialId !== null && (await open(factId(paper.materialId)))?.type !== materialType) return fail;
  const question = questionOf(attempt.paper, itemId);
  if (
    !question ||
    !attempt.feedback.some(item => item.questionId === itemId && takeawayAllowedResults.has(item.result))
  ) {
    return fail;
  }
  if (!await grantHistory(paperFact, 1 as Revision, '0')) return fail;
  if (!await grantHistory(attemptFact, attemptRef.rev as Revision, attemptRef.accessEpoch)) return fail;

  const attachments = attempt.questionAttachments?.[itemId];
  if (attachments?.length) {
    const byId = new Map((attempt.basis ?? []).map(entry => [entry.id, entry]));
    for (const att of attachments) {
      const entry = byId.get(att.originalId);
      if (!entry || entry.rev !== att.rev) return fail;
      const attFact = await open(att.originalId);
      if (!attFact || !await grantHistory(attFact, entry.rev, entry.epoch)) return fail;
    }
  }

  const witnesses: AssetBasis[] = [];
  if (!await collectQuestionWitnesses(guardedStorage, open, grantHistory, paper.materialId, question, witnesses)) {
    return fail;
  }
  if (conceptRef) {
    if (conceptFact?.type !== assetType) return fail;
    const asset = trySync(() => parseAsset(conceptFact.value));
    if (asset?.kind !== 'concept' || asset.merged_into !== null) return fail;
    if (!await grantHistory(conceptFact, conceptRef.rev as Revision, conceptRef.accessEpoch)) return fail;
    witnesses.push(...(asset.basis ?? []));
  }
  if (witnesses.length) {
    const ok = await catchUnavailable(
      () => checkSharedMaterialProvenance(guardedStorage, witnesses, grantHistory).then(() => true),
      error => isFactUnavailable(error) || error instanceof AssetBasisError,
    );
    if (!ok) return fail;
  }
  for (const matId of intakeMaterialIds) {
    if (matId === paper.materialId) continue;
    if ((await open(matId))?.type !== materialType) return fail;
  }
  return {
    matched: true,
    objects: conceptRef ? [conceptFact!, attemptFact] : [attemptFact],
    ...(provenance.origin.version === 1 ? { origin: provenance.origin } : {}),
    lineage: provenance.basis,
  };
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
  return { source, evidence: evidence as ClaimRef & { steer?: SteerLocation }, excerpt, start, basis } as const;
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
  options: {
    ownTurn?: string | undefined; management?: boolean; query?: string;
    before?: string; learner?: boolean; type?: string;
  },
) {
  const { ownTurn, management, query, before, learner, type = claimType } = options;
  const limit = learner || management ? 51 : 24;
  const needle = query?.toLowerCase();
  const kept: { id: ClaimRef['id']; tick: Tick }[] = [];
  const flush = async (batch: LiveFactRow[]) => {
    if (!batch.length) return;
    const superseding = await readSupersedingFacts(tx, { types: [type], targets: batch.map(row => row.id) });
    const superseded = collectSupersededClaimIds(superseding, { ownTurn }).get(type);
    for (const row of batch) {
      if (superseded?.has(row.id)) continue;
      kept.push({ id: row.id as ClaimRef['id'], tick: row.createdTick });
      if (kept.length >= limit) break;
    }
    batch.length = 0;
  };
  const batch: LiveFactRow[] = [];
  for await (const row of iterateObjectCatalog(tx, {
    types: [type],
    order: learner ? 'id_desc' : 'created_desc_id_desc',
    ...(before !== undefined && { beforeId: before as FactId }),
    ...(!learner && { purpose: 'teaching' }),
    pageSize: 64,
  })) {
    const d = row.data as Record<string, unknown> | null;
    if (type !== claimType && (!d || typeof d !== 'object' || !('belief' in d))) continue;
    if (ownTurn !== undefined && claimTurn(d) === ownTurn) continue;
    if (needle !== undefined && !String(d?.text ?? d?.quote ?? '').toLowerCase().includes(needle)) continue;
    if (!learner) {
      const beliefForgotten = (d?.belief as { forgotten?: unknown } | undefined)?.forgotten;
      if (d?.action === 'forget' || beliefForgotten === true || String(beliefForgotten) === 'true') continue;
      if (!purposeAllows(row.purpose, 'teaching')) continue;
    }
    batch.push(row);
    if (batch.length >= limit) {
      await flush(batch);
      if (kept.length >= limit) break;
    }
  }
  if (kept.length < limit) await flush(batch);
  return kept;
}
