import {
  createAuthorizedFactReader, factId, listEffectRows, listPendingProposals, readAvailable,
  type ExternalSourceRecipient, type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { Classroom } from '@mangekyo/module-activity/views/classroom-values';
import { blackboardEntry, blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { assetType, type TextbookPage } from '@mangekyo/module-content/views/asset-contract';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { isRecord, trySync } from './research-shared.ts';

export type OfferingArtifactClass =
  | 'approved_new_textbook'
  | 'emergency_card'
  | 'prepared_classroom'
  | 'conceptual_surgery_plan'
  | 'standard';

const BLIND_REVIEW_EFFECT_LABEL = 'faculty-blind-review-v1';
const DRAFT_TAGS = new Set([
  'draft', 'status:draft', 'pending_approval', 'needs_review', 'unverified', 'blind_review_failed',
]);
const EMERGENCY_CARD_TAGS = new Set([
  'kb-gardening-emergency-card', 'emergency_card', 'cheatsheet', 'decision_tree',
]);
const APPROVED_NEW_TEXTBOOK_TAGS = new Set([
  'studio:companion-generated', 'faculty:approved-textbook', 'faculty-authored', 'approved-new-textbook',
]);
const REQUIRE_BLIND_REVIEW_TAGS = new Set([
  'requires_blind_review', 'faculty-blind-review-required',
]);

function stringTags(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string').map(t => t.trim().toLowerCase());
}

/** Reject draft-only, pending-review, or unverified textbook pages from becoming offerings. */
export function isDraftTextbookValue(value: unknown): boolean {
  const raw = asRecord(value);
  if (raw.draft === true) return true;
  if (typeof raw.status === 'string' && raw.status.trim().toLowerCase() === 'draft') return true;
  const review = typeof raw.blindReviewVerdict === 'string'
    ? raw.blindReviewVerdict.trim().toLowerCase()
    : typeof raw.blindReviewStatus === 'string' ? raw.blindReviewStatus.trim().toLowerCase() : '';
  if (review && review !== 'pass' && review !== 'passed') return true;
  return stringTags(raw.tags).some(tag => DRAFT_TAGS.has(tag));
}

/** Reject in-progress or degraded-fallback classrooms from becoming offerings. */
export function isIneligibleClassroomValue(value: unknown): boolean {
  const raw = asRecord(value);
  if (raw.pending !== undefined && raw.pending !== null) return true;
  const status = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
  if (status && status !== 'active') return true;
  const handout = asRecord(raw.handout);
  if (handout.source === 'fallback') return true;
  return false;
}

/** Reject draft-only (`kind: 'question'` / `draft`) or `dismissal` blackboard entries. */
export function isRestrictedBlackboardValue(value: unknown): boolean {
  const raw = asRecord(value);
  if (raw.kind !== 'finding') return true;
  if (raw.draft !== undefined && raw.draft !== null) return true;
  if (!trimmedStr(raw.detail) || !Array.isArray(raw.refs) || raw.refs.length === 0) return true;
  const review = typeof raw.blindReviewVerdict === 'string'
    ? raw.blindReviewVerdict.trim().toLowerCase()
    : typeof raw.blindReviewStatus === 'string' ? raw.blindReviewStatus.trim().toLowerCase() : '';
  return Boolean(review && review !== 'pass' && review !== 'passed');
}

export function classifyTextbookArtifact(
  page: TextbookPage,
  rawValue: unknown,
): 'emergency_card' | 'approved_new_textbook' | 'standard' {
  const raw = asRecord(rawValue);
  const tags = stringTags(page.tags ?? raw.tags);
  if (
    raw.cardKind === 'chapter_emergency_card' ||
    raw.mode === 'cheatsheet' ||
    tags.some(tag => EMERGENCY_CARD_TAGS.has(tag))
  ) return 'emergency_card';
  if (tags.some(tag => APPROVED_NEW_TEXTBOOK_TAGS.has(tag))) return 'approved_new_textbook';
  return 'standard';
}

function extractBlindReviewMeta(
  row: Readonly<{ readonly stepKey: string; readonly input: unknown; readonly result: unknown }>,
): { readonly targetId?: string; readonly targetRev?: number; readonly verdict?: string } {
  const res = isRecord(row.result) ? row.result : undefined;
  const val = res && isRecord(res.value) ? res.value : undefined;
  const out = val && isRecord(val.output) ? val.output
    : res && isRecord(res.output) ? res.output : undefined;
  const inp = isRecord(row.input) ? row.input : undefined;
  const verdict = typeof out?.verdict === 'string' ? out.verdict.trim().toLowerCase()
    : typeof res?.verdict === 'string' ? res.verdict.trim().toLowerCase() : undefined;
  const targetId = [
    inp?.targetArtifactId, inp?.pageId, inp?.targetId,
    val?.targetArtifactId, res?.targetArtifactId, out?.targetArtifactId,
  ].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim();
  const rawRev = inp?.targetRev ?? res?.targetRev ?? val?.targetRev;
  const targetRev = typeof rawRev === 'number' && Number.isSafeInteger(rawRev) ? rawRev : undefined;
  return {
    ...(targetId ? { targetId } : {}),
    ...(targetRev !== undefined ? { targetRev } : {}),
    ...(verdict ? { verdict } : {}),
  };
}

/** Verify blind review has not failed, and passed whenever explicitly required. */
export async function verifyBlindReviewCleared(
  tx: ReadTransaction,
  targetId: FactId,
  targetRev: number,
  rawValue: unknown,
): Promise<boolean> {
  const raw = asRecord(rawValue);
  const inline = typeof raw.blindReviewVerdict === 'string'
    ? raw.blindReviewVerdict.trim().toLowerCase()
    : typeof raw.blindReviewStatus === 'string' ? raw.blindReviewStatus.trim().toLowerCase() : '';
  if (inline && inline !== 'pass' && inline !== 'passed') return false;
  const tags = stringTags(raw.tags);
  const requiresPass = raw.needsBlindReview === true || tags.some(t => REQUIRE_BLIND_REVIEW_TAGS.has(t));
  const effects = await listEffectRows(tx, {
    label: BLIND_REVIEW_EFFECT_LABEL, state: 'done', order: 'started_desc', limit: 32,
  });
  let sawPass = inline === 'pass' || inline === 'passed';
  for (const row of effects) {
    const meta = extractBlindReviewMeta(row);
    if (meta.targetId !== targetId) continue;
    if (meta.targetRev !== undefined && meta.targetRev !== targetRev) continue;
    if (!meta.verdict) continue;
    if (meta.verdict !== 'pass') return false;
    sawPass = true;
    break;
  }
  return !requiresPass || sawPass;
}

function proposalTouchesTarget(input: unknown, targetId: string): boolean {
  if (!isRecord(input)) return false;
  const direct = [input.id, input.pageId, input.targetId, input.targetArtifactId, input.into];
  if (direct.some(v => v === targetId)) return true;
  const inner = isRecord(input.input) ? input.input : undefined;
  if (inner && proposalTouchesTarget(inner, targetId)) return true;
  const edge = isRecord(input.edge) ? input.edge : undefined;
  if (edge) {
    const fromId = asRecord(asRecord(edge.from).sourceUse).id;
    const toId = asRecord(asRecord(edge.to).sourceUse).id;
    if (fromId === targetId || toId === targetId) return true;
  }
  return false;
}

/** Never substitute offering exposure for an unresolved pending approval proposal. */
export async function hasPendingApprovalProposal(tx: ReadTransaction, targetId: FactId): Promise<boolean> {
  const { rows } = await listPendingProposals(tx, 64);
  return rows.some(row => proposalTouchesTarget(row.input, targetId));
}

export async function verifyTextbookEligibility(
  tx: ReadTransaction,
  fact: FactSnapshot,
  page: TextbookPage,
  purpose: string,
  guardedSend: ExternalSourceRecipient,
  isRestricted: (snap: FactSnapshot) => boolean,
  track?: (witness: FactSnapshot) => void,
  held?: ReadonlySet<string>,
): Promise<'emergency_card' | 'approved_new_textbook' | 'standard' | undefined> {
  if (isDraftTextbookValue(fact.value)) return undefined;
  if (!(await verifyBlindReviewCleared(tx, fact.ref.id, fact.ref.rev, fact.value))) return undefined;
  if (await hasPendingApprovalProposal(tx, fact.ref.id)) return undefined;
  const reader = createAuthorizedFactReader(tx, purpose, guardedSend);
  const teachingReader = purpose === 'teaching' ? reader : createAuthorizedFactReader(tx, 'teaching', guardedSend);
  for (const basis of page.basis ?? []) {
    if (held?.has(basis.id)) return undefined;
    const snap = await readAvailable(() => reader.fact(basis.id, { mode: 'following' }));
    if (
      !snap || snap.type !== basis.type || snap.ref.rev !== basis.rev ||
      snap.accessEpoch !== basis.epoch || isRestricted(snap)
    ) return undefined;
    if (purpose !== 'teaching') {
      const taught = await readAvailable(() => teachingReader.fact(basis.id, { mode: 'following' }));
      if (!taught || taught.ref.rev !== basis.rev || taught.accessEpoch !== basis.epoch) return undefined;
    }
    track?.(snap);
  }
  return classifyTextbookArtifact(page, fact.value);
}

export async function verifyPreparedClassroomEligibility(
  tx: ReadTransaction,
  fact: FactSnapshot,
  cls: Classroom,
  purpose: string,
  guardedSend: ExternalSourceRecipient,
  isRestricted: (snap: FactSnapshot) => boolean,
  track?: (witness: FactSnapshot) => void,
  held?: ReadonlySet<string>,
): Promise<
  { readonly artifactClass: 'prepared_classroom' | 'standard'; readonly conceptIds: readonly FactId[] } | undefined
> {
  if (cls.status !== 'active' || cls.pending !== undefined) return undefined;
  if (cls.handout?.source === 'fallback') return undefined;
  if (cls.handout && cls.handout.blocks.length === 0) return undefined;
  if (!(await verifyBlindReviewCleared(tx, fact.ref.id, fact.ref.rev, fact.value))) return undefined;
  if (await hasPendingApprovalProposal(tx, fact.ref.id)) return undefined;
  const reader = createAuthorizedFactReader(tx, purpose, guardedSend);
  const teachingReader = purpose === 'teaching' ? reader : createAuthorizedFactReader(tx, 'teaching', guardedSend);
  const openBasis = async (id: FactId, expectedRev?: number) => {
    if (held?.has(id)) return undefined;
    const snap = await readAvailable(() => reader.fact(id, { mode: 'following' }));
    if (!snap || isRestricted(snap) || (expectedRev !== undefined && snap.ref.rev !== expectedRev)) return undefined;
    if (purpose !== 'teaching') {
      const taught = await readAvailable(() => teachingReader.fact(id, { mode: 'following' }));
      if (!taught || taught.ref.rev !== snap.ref.rev || taught.accessEpoch !== snap.accessEpoch) return undefined;
    }
    track?.(snap);
    return snap;
  };
  const conceptIds: FactId[] = [];
  for (const rawId of cls.conceptIds ?? []) {
    const cid = factId(rawId);
    const snap = await openBasis(cid);
    if (!snap) return undefined;
    conceptIds.push(cid);
  }
  if (cls.handout?.reading) {
    const readSnap = await openBasis(factId(cls.handout.reading.ref), cls.handout.reading.rev);
    if (!readSnap) return undefined;
  }
  for (const block of cls.handout?.blocks ?? []) {
    if (block.kind === 'question' && block.questionRef.source === 'iqdb') {
      const qSnap = await openBasis(block.questionRef.id, block.questionRef.rev);
      if (!qSnap) return undefined;
    }
  }
  const isPrepared = Boolean(cls.handout?.preparedByJobId || cls.prepRationale || cls.handout?.blocks.length);
  return { artifactClass: isPrepared ? 'prepared_classroom' : 'standard', conceptIds };
}

export async function verifyConceptualSurgeryPlan(
  tx: ReadTransaction,
  fact: FactSnapshot,
  purpose: string,
  guardedSend: ExternalSourceRecipient,
  isRestricted: (snap: FactSnapshot) => boolean,
  track?: (witness: FactSnapshot) => void,
  held?: ReadonlySet<string>,
): Promise<{
  readonly title: string;
  readonly summary: string;
  readonly detail: string;
  readonly conceptIds: readonly FactId[];
} | undefined> {
  if (fact.type !== blackboardEntryType || isRestrictedBlackboardValue(fact.value)) return undefined;
  const entry = trySync(() => blackboardEntry(fact.value));
  if (!entry || entry.kind !== 'finding' || entry.draft !== undefined || !entry.detail || !entry.refs.length) {
    return undefined;
  }
  if (!(await verifyBlindReviewCleared(tx, fact.ref.id, fact.ref.rev, fact.value))) return undefined;
  if (await hasPendingApprovalProposal(tx, fact.ref.id)) return undefined;
  const reader = createAuthorizedFactReader(tx, purpose, guardedSend);
  const teachingReader = purpose === 'teaching' ? reader : createAuthorizedFactReader(tx, 'teaching', guardedSend);
  const concepts = new Set<FactId>();
  for (const ref of entry.refs) {
    const fid = factId(ref.id);
    if (held?.has(fid)) return undefined;
    const snap = await readAvailable(() => reader.fact(fid, { mode: 'following' }));
    if (!snap || snap.ref.rev !== ref.rev || isRestricted(snap)) return undefined;
    if (purpose !== 'teaching') {
      const taught = await readAvailable(() => teachingReader.fact(fid, { mode: 'following' }));
      if (!taught || taught.ref.rev !== ref.rev || taught.accessEpoch !== snap.accessEpoch) return undefined;
    }
    track?.(snap);
    const val = asRecord(snap.value);
    if (snap.type === assetType && val.kind === 'concept') concepts.add(fid);
    if (typeof val.conceptId === 'string' && val.conceptId.trim()) concepts.add(factId(val.conceptId.trim()));
  }
  return {
    title: entry.summary,
    summary: entry.detail,
    detail: entry.detail,
    conceptIds: [...concepts],
  };
}
