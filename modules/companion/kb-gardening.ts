import type {
  FactId, KbDanglingReferenceWire, KbEntropyRadarWire, KbGardeningDuplicateTargetIdsWire,
  KbGardeningPlanWire, KbStaleUnusedDraftWire, Revision,
} from '@mangekyo/kernel';
import { factId, stableId } from '@mangekyo/kernel';
import { normalizeKnowledgeName } from '@mangekyo/module-content/facts/knowledge-entity';
import {
  addSetValue, compareText, entityRedirectTarget, indexLatestById, parseIsoMs, parseOptionalIsoMs, purposeAllowed,
} from '@mangekyo/module-content/facts/content-guard';
import {
  findDuplicateEntityCandidates, followEntityRedirect,
  type DuplicateEntityCandidate, type ResolvableEntityInput,
} from '@mangekyo/module-content/facts/entity-resolver';
import { evolveGraphCommand } from '@mangekyo/module-content/facts/graph-evolution';

export type KbEntityAssetInput = ResolvableEntityInput & {
  readonly sticky?: boolean; readonly updatedAt?: string; readonly learnerAuthored?: boolean; readonly hasDefinition?: boolean;
};
export type KbTextbookPageInput = {
  readonly id: FactId; readonly title: string; readonly rev?: Revision; readonly updatedAt?: string;
  readonly purpose?: readonly string[]; readonly sticky?: boolean; readonly userAuthoredBlockIds?: readonly string[];
  readonly status?: 'draft' | 'active' | 'archived'; readonly referenceCount?: number;
  readonly referencedIds?: readonly FactId[]; readonly conceptIds?: readonly FactId[];
};
export type KbQuestionInput = {
  readonly id: FactId; readonly title: string; readonly rev?: Revision; readonly updatedAt?: string;
  readonly purpose?: readonly string[]; readonly sticky?: boolean; readonly status?: 'draft' | 'active';
  readonly attemptCount?: number; readonly referenceCount?: number;
  readonly referencedIds?: readonly FactId[]; readonly conceptIds?: readonly FactId[];
};
export type KbEdgeInput = {
  readonly id: FactId; readonly kind: string; readonly fromId: FactId; readonly toId: FactId;
  readonly sticky?: boolean; readonly purpose?: readonly string[];
  readonly verified?: boolean;
};
export type KbMistakeSignal = {
  readonly id: FactId; readonly rev: number; readonly epoch: string; readonly text: string; readonly conceptIds: readonly FactId[];
  readonly evidence: readonly { id: FactId; rev: number; epoch: string; itemId: string; direction: string }[];
  readonly forgotten?: boolean; readonly superseded?: boolean; readonly purpose?: readonly string[];
  readonly errorStage?: string;
};
export type KbAttemptOutcome = { readonly id: FactId; readonly rev: number; readonly epoch: string; readonly incorrectItems: readonly string[]; readonly purpose: readonly string[] };
export type KbCrystalInput = {
  readonly id: FactId; readonly rev: number; readonly conceptId: FactId; readonly patternKey: string; readonly rule: string;
  readonly sourceRefs: readonly { id: FactId; rev: number; epoch: string }[]; readonly withdrawn?: 'learner' | 'revoked';
};
export type KbMistakeNoteInput = {
  readonly id: FactId; readonly targetId: FactId; readonly targetKind: 'chapter' | 'concept';
  readonly targetTitle?: string; readonly summary: string; readonly createdAt?: string;
  readonly sticky?: boolean; readonly purpose?: readonly string[];
};
export type KbGardeningThresholds = {
  readonly duplicateMinScore?: number; readonly staleDraftDays?: number;
  readonly compressionMinNotes?: number; readonly coarseConceptMinQuestions?: number;
  readonly crystalMinAttempts?: number;
};
export type KbGardeningSnapshot = {
  readonly nowIso: string; readonly requiredPurpose?: string; readonly revokedIds?: ReadonlySet<FactId>;
  readonly entities?: readonly KbEntityAssetInput[]; readonly textbookPages?: readonly KbTextbookPageInput[];
  readonly questions?: readonly KbQuestionInput[]; readonly edges?: readonly KbEdgeInput[];
  readonly knownLiveIds?: ReadonlySet<FactId>; readonly mistakeNotes?: readonly KbMistakeNoteInput[];
  readonly mistakeSignals?: readonly KbMistakeSignal[]; readonly attemptOutcomes?: readonly KbAttemptOutcome[];
  readonly crystals?: readonly KbCrystalInput[];
  readonly thresholds?: KbGardeningThresholds;
};
export type KbDanglingReferenceReason = KbDanglingReferenceWire['reason'];
export type KbDanglingReference = Omit<KbDanglingReferenceWire, 'holderId' | 'targetId' | 'resolvedTargetId' | 'redirectChain'> & {
  readonly holderId: FactId; readonly targetId: FactId; readonly resolvedTargetId?: FactId; readonly redirectChain?: readonly FactId[];
};
export type KbStaleUnusedDraft = Omit<KbStaleUnusedDraftWire, 'assetId' | 'rev'> & {
  readonly assetId: FactId; readonly rev?: Revision;
};
export type KbCompressionCandidate = {
  readonly candidateKey: string; readonly targetKind: 'chapter' | 'concept'; readonly targetId: FactId;
  readonly targetTitle: string; readonly noteCount: number; readonly noteIds: readonly FactId[];
  readonly noteSummaries: readonly string[]; readonly recommendedArtifact: 'emergency_card' | 'decision_tree';
  readonly hasUserAuthoredPage: boolean; readonly sticky: boolean;
};
export type KbCoarseConceptCandidate = {
  readonly conceptId: FactId; readonly title: string; readonly linkedQuestionCount: number; readonly sticky: boolean;
};
export type KbEntropyRadarReport = Omit<KbEntropyRadarWire, 'duplicateConcepts' | 'danglingReferences' | 'staleUnusedDrafts' | 'compressionCandidates' | 'coarseConcepts'> & {
  readonly duplicateConcepts: readonly DuplicateEntityCandidate[];
  readonly danglingReferences: readonly KbDanglingReference[]; readonly staleUnusedDrafts: readonly KbStaleUnusedDraft[];
  readonly compressionCandidates: readonly KbCompressionCandidate[]; readonly coarseConcepts: readonly KbCoarseConceptCandidate[];
};
export type GardeningGreenActionKind =
  | 'repoint_redirected_reference' | 'archive_stale_unused_draft'
  | 'normalize_equivalent_alias' | 'retire_invalid_edge' | 'publish_mistake_crystal' | 'retire_mistake_crystal';
export type GardeningGreenAction = {
  readonly actionId: string; readonly tier: 'green'; readonly actionKind: GardeningGreenActionKind;
  readonly targetKind: 'edge' | 'textbook_page' | 'question' | 'entity' | 'crystal'; readonly targetId: FactId;
  readonly title: string; readonly reason: string; readonly reversible: true; readonly undo_token: string;
  readonly preview: {
    readonly fromTargetId?: FactId; readonly toTargetId?: FactId; readonly redirectChain?: readonly FactId[];
    readonly previousStatus?: 'draft'; readonly nextStatus?: 'archived';
    readonly keepId?: FactId; readonly alias?: string; readonly addAlias?: boolean;
    readonly supersededBy?: FactId; readonly goneTargetId?: FactId; readonly reasonCode?: 'revoked' | 'superseded';
    readonly crystalId?: FactId; readonly conceptId?: FactId; readonly patternKey?: string; readonly rule?: string;
    readonly sourceRefs?: readonly { id: FactId; rev: number; epoch: string; itemId: string }[]; readonly expectedRev?: number;
  };
    readonly suggestedCommand: string;
};
export type GardeningYellowProposalKind =
  | 'merge_duplicate_concepts' | 'propose_emergency_card' | 'cleanup_dangling_reference' | 'propose_split_coarse_concept';
export type GardeningYellowProposal = {
  readonly proposalId: string; readonly tier: 'yellow'; readonly proposalKind: GardeningYellowProposalKind;
  readonly title: string; readonly summary: string; readonly requiresApproval: true; readonly appendOnly?: boolean;
  readonly suggestedCommand:
    | 'content.evolveGraph' | 'content.createTextbookPage' | 'content.proposeTextbookRevision' | 'content.cleanupReference';
  readonly targetIds: readonly FactId[];
  readonly targetRevisions?: readonly number[];
  readonly detail: {
    readonly keepEntityId?: FactId; readonly mergeEntityId?: FactId;
    readonly keepEntityName?: string; readonly mergeEntityName?: string;
    readonly similarityScore?: number; readonly crossSource?: boolean; readonly sources?: readonly string[];
    readonly compressionTargetKind?: 'chapter' | 'concept'; readonly compressionTargetId?: FactId;
    readonly noteIds?: readonly FactId[]; readonly noteCount?: number;
    readonly recommendedArtifact?: 'emergency_card' | 'decision_tree';
    readonly danglingReferenceId?: string; readonly danglingReason?: KbDanglingReferenceReason;
    readonly linkedQuestionCount?: number;
  };
};
export type KbGardeningDuplicateTargetIds = KbGardeningDuplicateTargetIdsWire &
  readonly [mergeTargetId: FactId, keepTargetId: FactId];
export type GardeningRedRule = 'sticky_protected' | 'user_authored_textbook_protected' | 'no_permanent_delete';
export type GardeningRedGuard = {
  readonly guardId: string; readonly tier: 'red'; readonly rule: GardeningRedRule; readonly blocked: true;
  readonly assetKind: 'entity' | 'edge' | 'textbook_page' | 'question' | 'chapter';
  readonly assetId: FactId; readonly title: string; readonly blockedAction: string; readonly reason: string;
};
export type GardeningInboxPlan = Omit<KbGardeningPlanWire, 'radar' | 'green' | 'yellow' | 'red'> & {
  readonly radar: KbEntropyRadarReport; readonly green: readonly GardeningGreenAction[];
  readonly yellow: readonly GardeningYellowProposal[]; readonly red: readonly GardeningRedGuard[];
};

type NoteGroup = { readonly targetKind: 'chapter' | 'concept'; readonly targetId: FactId; readonly notes: KbMistakeNoteInput[] };
const MS_PER_DAY = 86_400_000;
const DEFAULTS = { duplicateMinScore: 0.72, staleDraftDays: 30, compressionMinNotes: 3, coarseConceptMinQuestions: 25 } as const;
const entityNames = (entity: KbEntityAssetInput | undefined) =>
  entity ? [entity.canonicalName, ...(entity.aliases ?? [])].map(normalizeKnowledgeName).filter(Boolean) : [];
/** Normalization-equivalent (case / width / punctuation), same kind, neither side defines its own body. */
const exactlyEquivalent = (left: KbEntityAssetInput | undefined, right: KbEntityAssetInput | undefined) => Boolean(
  left && right && left.kind === right.kind && entityRedirectTarget(left) === null && entityRedirectTarget(right) === null &&
  !(left.hasDefinition && right.hasDefinition) && entityNames(left).some(name => entityNames(right).includes(name)));
const edgeKey = (edge: KbEdgeInput) => JSON.stringify([edge.kind, edge.fromId, edge.toId]);
const patternKeyOf = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '').slice(0, 120);
function charBigrams(text: string): ReadonlySet<string> {
  const chars = [...text];
  const grams = new Set<string>();
  if (chars.length === 1) grams.add(chars[0]!);
  for (let i = 1; i < chars.length; i++) grams.add(chars[i - 1]! + chars[i]!);
  return grams;
}
function bigramDice(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}
/** Whole clauses when they fit; safely truncates long unpunctuated text with `…` instead of dropping. */
function crystalRule(conceptTitle: string, count: number, text: string) {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const suffix = `常见错因（${count}次）：`;
  let head = `${conceptTitle}${suffix}`;
  if ([...head].length > 88) head = `${[...conceptTitle].slice(0, Math.max(1, 87 - [...suffix].length)).join('')}…${suffix}`;
  let rule = head;
  for (const clause of trimmed.split(/(?<=[。！？；;，,])/u)) {
    if ([...rule].length + [...clause].length > 90) break;
    rule += clause;
  }
  if (rule !== head) return rule;
  const budget = 90 - [...head].length;
  return budget >= 2 ? `${head}${[...trimmed].slice(0, budget - 1).join('')}…` : '';
}

/** 0-token pure domain entropy radar over knowledge entities, textbook pages, questions, edges, and mistake notes. */
export function scanKbEntropyRadar(snapshot: KbGardeningSnapshot): KbEntropyRadarReport {
  const nowMs = parseIsoMs(snapshot.nowIso, 'nowIso');
  const requiredPurpose = snapshot.requiredPurpose?.trim() || undefined;
  const revokedIds = snapshot.revokedIds;
  const duplicateMinScore = snapshot.thresholds?.duplicateMinScore ?? DEFAULTS.duplicateMinScore;
  const staleDraftDays = Math.max(1, Math.floor(snapshot.thresholds?.staleDraftDays ?? DEFAULTS.staleDraftDays));
  const compressionMinNotes = Math.max(1, Math.floor(snapshot.thresholds?.compressionMinNotes ?? DEFAULTS.compressionMinNotes));
  const coarseMin = Math.max(1, Math.floor(snapshot.thresholds?.coarseConceptMinQuestions ?? DEFAULTS.coarseConceptMinQuestions));

  const entityById = indexLatestById(snapshot.entities);
  const pageById = indexLatestById(snapshot.textbookPages);
  const questionById = indexLatestById(snapshot.questions);
  const edgeById = indexLatestById(snapshot.edges);
  const isRevoked = (id: FactId): boolean => revokedIds?.has(id) === true || entityById.get(id)?.revoked === true;

  let excludedCount = 0;
  for (const e of entityById.values()) if (isRevoked(e.id) || !purposeAllowed(e.purpose, requiredPurpose)) excludedCount += 1;

  const liveIds = new Set<FactId>();
  const addLive = (id: FactId) => { if (!isRevoked(id)) liveIds.add(id); };
  for (const id of snapshot.knownLiveIds ?? []) addLive(id);
  for (const e of entityById.values()) if (entityRedirectTarget(e) === null) addLive(e.id);
  for (const item of [...pageById.values(), ...questionById.values(), ...edgeById.values()]) addLive(item.id);

  const duplicateConcepts = findDuplicateEntityCandidates(snapshot.entities ?? [], {
    minScore: duplicateMinScore,
    ...(requiredPurpose !== undefined ? { requiredPurpose } : {}),
    ...(revokedIds !== undefined ? { revokedIds } : {}),
  });

  // Count incoming refs across all non-revoked assets regardless of purpose so cross-purpose refs block archive.
  const incomingRefCount = new Map<FactId, number>();
  const bump = (ids: Iterable<FactId> | undefined) => {
    for (const id of ids ?? []) incomingRefCount.set(id, (incomingRefCount.get(id) ?? 0) + 1);
  };
  for (const edge of edgeById.values()) if (!isRevoked(edge.id)) bump([edge.fromId, edge.toId]);
  for (const page of pageById.values()) {
    if (!isRevoked(page.id) && page.status !== 'archived') { bump(page.referencedIds); bump(page.conceptIds); }
  }
  for (const q of questionById.values()) if (!isRevoked(q.id)) { bump(q.referencedIds); bump(q.conceptIds); }

  const resolveAuthorizedRedirect = (startId: FactId) => {
    const resolved = followEntityRedirect(startId, entityById);
    const chainIds = [...resolved.redirectChain, ...(resolved.finalId !== null ? [resolved.finalId] : [])];
    const anyRevoked = chainIds.some(isRevoked) ||
      (resolved.missingTargetId !== undefined && isRevoked(resolved.missingTargetId));
    const allAuthorized = resolved.finalId !== null && resolved.finalEntity !== null && !anyRevoked &&
      chainIds.every(id => purposeAllowed(entityById.get(id)?.purpose, requiredPurpose));
    return { resolved, anyRevoked, allAuthorized };
  };

  const danglingById = new Map<string, KbDanglingReference>();
  const inspectReference = (
    holderKind: KbDanglingReference['holderKind'], holderId: FactId, holderTitle: string | undefined,
    field: KbDanglingReference['field'], targetId: FactId, sticky: boolean, hasUserAuthoredContent = false,
  ) => {
    const id = `${holderKind}:${holderId}:${field}:${targetId}`;
    if (danglingById.has(id)) return;
    const record = (reason: KbDanglingReferenceReason, resolvedTargetId?: FactId, redirectChain?: readonly FactId[]) => {
      danglingById.set(id, {
        id, holderKind, holderId, field, targetId, reason, sticky,
        ...(holderTitle !== undefined ? { holderTitle } : {}),
        ...(resolvedTargetId !== undefined ? { resolvedTargetId } : {}),
        ...(redirectChain !== undefined ? { redirectChain } : {}),
        ...(hasUserAuthoredContent ? { hasUserAuthoredContent: true } : {}),
      });
    };
    if (isRevoked(targetId)) { record('revoked'); return; }
    const targetEntity = entityById.get(targetId);
    if (targetEntity !== undefined && entityRedirectTarget(targetEntity) !== null) {
      const { resolved, anyRevoked, allAuthorized } = resolveAuthorizedRedirect(targetId);
      if (allAuthorized && resolved.finalId !== null) record('redirected_entity', resolved.finalId, resolved.redirectChain);
      else record(anyRevoked ? 'revoked' : 'missing');
      return;
    }
    if (!liveIds.has(targetId)) record('missing');
  };
  const inspectList = (
    kind: 'textbook_page' | 'question', id: FactId, title: string, field: 'referencedIds' | 'conceptIds',
    targets: readonly FactId[] | undefined, sticky: boolean, userAuthored = false,
  ) => {
    for (const targetId of targets ?? []) inspectReference(kind, id, title, field, targetId, sticky, userAuthored);
  };

  const conceptQuestionIds = new Map<FactId, Set<FactId>>();
  const recordConceptQuestion = (conceptId: FactId, questionId: FactId) => {
    const target = entityById.get(conceptId);
    if (target?.kind === 'concept' && !isRevoked(conceptId) && entityRedirectTarget(target) === null) {
      addSetValue(conceptQuestionIds, conceptId, questionId);
    }
  };
  for (const edge of edgeById.values()) {
    if (!purposeAllowed(edge.purpose, requiredPurpose)) { excludedCount += 1; continue; }
    const title = `${edge.kind} (${edge.id})`;
    // Inspect endpoints before the fail-closed exclusion: an edge whose target was revoked is itself
    // unreadable (so isRevoked), yet it is exactly the zombie edge that must be retired, not skipped.
    inspectReference('edge', edge.id, title, 'fromId', edge.fromId, edge.sticky === true);
    inspectReference('edge', edge.id, title, 'toId', edge.toId, edge.sticky === true);
    if (isRevoked(edge.id)) { excludedCount += 1; continue; }
    if (edge.kind === 'targets_concept' && !isRevoked(edge.fromId)) {
      const fromQuestion = questionById.get(edge.fromId);
      if (fromQuestion === undefined || purposeAllowed(fromQuestion.purpose, requiredPurpose)) {
        recordConceptQuestion(edge.toId, edge.fromId);
      }
    }
  }
  for (const page of pageById.values()) {
    if (isRevoked(page.id) || !purposeAllowed(page.purpose, requiredPurpose)) { excludedCount += 1; continue; }
    if (page.status === 'archived') continue;
    const userAuthored = (page.userAuthoredBlockIds?.length ?? 0) > 0;
    inspectList('textbook_page', page.id, page.title, 'referencedIds', page.referencedIds, page.sticky === true, userAuthored);
    inspectList('textbook_page', page.id, page.title, 'conceptIds', page.conceptIds, page.sticky === true, userAuthored);
  }
  for (const q of questionById.values()) {
    if (isRevoked(q.id) || !purposeAllowed(q.purpose, requiredPurpose)) { excludedCount += 1; continue; }
    inspectList('question', q.id, q.title, 'referencedIds', q.referencedIds, q.sticky === true);
    inspectList('question', q.id, q.title, 'conceptIds', q.conceptIds, q.sticky === true);
    for (const cId of q.conceptIds ?? []) recordConceptQuestion(cId, q.id);
  }
  const danglingReferences = [...danglingById.values()].sort((l, r) => compareText(l.id, r.id));

  const staleUnusedDrafts: KbStaleUnusedDraft[] = [];
  const collectDraft = (
    assetKind: 'textbook_page' | 'question', item: KbTextbookPageInput | KbQuestionInput,
    attemptCount: number, hasUserAuthoredContent: boolean,
  ) => {
    if (isRevoked(item.id) || !purposeAllowed(item.purpose, requiredPurpose) || item.status !== 'draft') return;
    if (Math.max(item.referenceCount ?? 0, incomingRefCount.get(item.id) ?? 0) > 0 || attemptCount > 0) return;
    const updatedMs = parseOptionalIsoMs(item.updatedAt);
    if (updatedMs === null || nowMs - updatedMs < staleDraftDays * MS_PER_DAY) return;
    staleUnusedDrafts.push({
      assetKind, assetId: item.id, title: item.title, ageDays: Math.floor((nowMs - updatedMs) / MS_PER_DAY),
      sticky: item.sticky === true, hasUserAuthoredContent,
      ...(item.rev !== undefined ? { rev: item.rev } : {}),
      ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
    });
  };
  for (const page of pageById.values()) collectDraft('textbook_page', page, 0, (page.userAuthoredBlockIds?.length ?? 0) > 0);
  for (const q of questionById.values()) collectDraft('question', q, q.attemptCount ?? 0, false);
  staleUnusedDrafts.sort((l, r) => r.ageDays - l.ageDays || compareText(l.assetKind, r.assetKind) || compareText(l.assetId, r.assetId));

  const notesByTarget = new Map<string, NoteGroup>();
  for (const note of indexLatestById(snapshot.mistakeNotes).values()) {
    if (isRevoked(note.id) || isRevoked(note.targetId) || !purposeAllowed(note.purpose, requiredPurpose)) {
      excludedCount += 1;
      continue;
    }
    let effectiveTargetId = note.targetId;
    if (note.targetKind === 'concept') {
      const targetEntity = entityById.get(note.targetId);
      if (targetEntity !== undefined && entityRedirectTarget(targetEntity) !== null) {
        const { resolved, allAuthorized } = resolveAuthorizedRedirect(note.targetId);
        if (!allAuthorized || resolved.finalId === null) { excludedCount += 1; continue; }
        effectiveTargetId = resolved.finalId;
      }
    }
    const groupKey = `${note.targetKind}:${effectiveTargetId}`;
    let group = notesByTarget.get(groupKey);
    if (!group) notesByTarget.set(groupKey, group = { targetKind: note.targetKind, targetId: effectiveTargetId, notes: [] });
    group.notes.push(note);
  }

  const compressionCandidates: KbCompressionCandidate[] = [];
  for (const [candidateKey, { targetKind, targetId, notes }] of notesByTarget) {
    if (notes.length < compressionMinNotes) continue;
    const sorted = [...notes].sort((l, r) => compareText(l.id, r.id));
    const targetPage = pageById.get(targetId);
    const targetEntity = entityById.get(targetId);
    const pageTitle = targetPage && !isRevoked(targetPage.id) && purposeAllowed(targetPage.purpose, requiredPurpose)
      ? targetPage.title : undefined;
    const entityTitle = targetEntity && !isRevoked(targetEntity.id) && purposeAllowed(targetEntity.purpose, requiredPurpose)
      ? targetEntity.canonicalName : undefined;
    const targetTitle = sorted[0]!.targetTitle?.trim() || pageTitle || entityTitle || targetId;
    const hasUserAuthoredPage = (targetPage?.userAuthoredBlockIds?.length ?? 0) > 0 || (targetKind === 'concept' &&
      [...pageById.values()].some(p => !isRevoked(p.id) && p.status !== 'archived' &&
        (p.conceptIds ?? []).includes(targetId) && (p.userAuthoredBlockIds?.length ?? 0) > 0));
    compressionCandidates.push({
      candidateKey, targetKind, targetId, targetTitle, noteCount: sorted.length,
      noteIds: sorted.map(n => n.id), noteSummaries: sorted.map(n => n.summary),
      recommendedArtifact: targetKind === 'concept' && sorted.length >= 5 ? 'decision_tree' : 'emergency_card',
      hasUserAuthoredPage,
      sticky: targetPage?.sticky === true || targetEntity?.sticky === true || sorted.some(n => n.sticky === true),
    });
  }
  compressionCandidates.sort((l, r) => r.noteCount - l.noteCount || compareText(l.candidateKey, r.candidateKey));

  const coarseConcepts: KbCoarseConceptCandidate[] = [];
  for (const [conceptId, linked] of conceptQuestionIds) {
    if (linked.size < coarseMin) continue;
    const concept = entityById.get(conceptId);
    if (!concept || !purposeAllowed(concept.purpose, requiredPurpose)) continue;
    coarseConcepts.push({ conceptId, title: concept.canonicalName, linkedQuestionCount: linked.size, sticky: concept.sticky === true });
  }
  coarseConcepts.sort((l, r) => r.linkedQuestionCount - l.linkedQuestionCount || compareText(l.conceptId, r.conceptId));

  return {
    scannedAt: snapshot.nowIso, duplicateConcepts, danglingReferences, staleUnusedDrafts,
    compressionCandidates, coarseConcepts, excludedCount,
  };
}

/** Build deterministic green/yellow/red autonomy gardening plan from snapshot with strict sticky & user-textbook guardrails. */
export function buildKbGardeningPlan(snapshot: KbGardeningSnapshot): GardeningInboxPlan {
  const radar = scanKbEntropyRadar(snapshot);
  const entityById = indexLatestById(snapshot.entities);
  const edgeById = indexLatestById(snapshot.edges);
  const isRevoked = (id: FactId): boolean => snapshot.revokedIds?.has(id) === true || entityById.get(id)?.revoked === true;
  const resolveAuthorizedRedirect = (startId: FactId) => {
    const resolved = followEntityRedirect(startId, entityById);
    const chainIds = [...resolved.redirectChain, ...(resolved.finalId !== null ? [resolved.finalId] : [])];
    const anyRevoked = chainIds.some(isRevoked) || (resolved.missingTargetId !== undefined && isRevoked(resolved.missingTargetId));
    const allAuthorized = resolved.finalId !== null && resolved.finalEntity !== null && !anyRevoked &&
      chainIds.every(id => purposeAllowed(entityById.get(id)?.purpose, snapshot.requiredPurpose));
    return { resolved, anyRevoked, allAuthorized };
  };
  const green: GardeningGreenAction[] = [];
  const yellow: GardeningYellowProposal[] = [];
  const red: GardeningRedGuard[] = [];

  const addRed = (
    guardId: string, rule: GardeningRedRule, assetKind: GardeningRedGuard['assetKind'],
    assetId: FactId, title: string, blockedAction: string, reason: string,
  ) => red.push({ guardId, tier: 'red', rule, blocked: true, assetKind, assetId, title, blockedAction, reason });
  const addYellow = (
    proposalId: string, proposalKind: GardeningYellowProposalKind, title: string, summary: string,
    suggestedCommand: GardeningYellowProposal['suggestedCommand'], targetIds: readonly FactId[],
    detail: GardeningYellowProposal['detail'], appendOnly?: boolean,
  ) => yellow.push({
    proposalId, tier: 'yellow', proposalKind, title, summary, requiresApproval: true,
    suggestedCommand, targetIds, detail, ...(appendOnly ? { appendOnly: true } : {}),
  });
  const addGreen = (
    actionId: string, actionKind: GardeningGreenActionKind, targetKind: GardeningGreenAction['targetKind'],
    targetId: FactId, title: string, reason: string, undoToken: string,
    preview: GardeningGreenAction['preview'], suggestedCommand: string,
  ) => green.push({
    actionId, tier: 'green', actionKind, targetKind, targetId, title, reason,
    reversible: true, undo_token: undoToken, preview, suggestedCommand,
  });

  for (const dup of radar.duplicateConcepts) {
    const mergeName = dup.recommendedMergeId === dup.leftId ? dup.leftName : dup.rightName;
    const keepName = dup.recommendedKeepId === dup.leftId ? dup.leftName : dup.rightName;
    if (entityById.get(dup.recommendedMergeId)?.sticky === true) {
      addRed(`red:sticky_merge:${dup.pairKey}`, 'sticky_protected', 'entity', dup.recommendedMergeId, mergeName,
        'merge_duplicate_concepts', `重复概念候选「${mergeName}」已设置 sticky 保护，严禁自动或批量合出`);
      continue;
    }
    const keepEntity = entityById.get(dup.recommendedKeepId), mergeEntity = entityById.get(dup.recommendedMergeId);
    // Silent normalization writes a companion `revise`, which the kernel only admits for an unedited companion-born
    // entity; anything learner-authored or sticky stays in /inbox so a background action never latches `sticky`.
    if (exactlyEquivalent(mergeEntity, keepEntity) && mergeEntity?.learnerAuthored === false) {
      const addAlias = keepEntity?.sticky !== true && keepEntity?.learnerAuthored === false;
      addGreen(`green:alias:${dup.pairKey}`, 'normalize_equivalent_alias', 'entity', dup.recommendedMergeId,
        addAlias ? '归并等价名称并补入别名' : '归并等价名称',
        '两个概念的名称规范化后完全等价，已静默归并为同一概念（可 7 天内撤销）',
        `undo:kb-garden:normalize_equivalent_alias:${dup.pairKey}`,
        { keepId: dup.recommendedKeepId, alias: mergeName, addAlias }, 'content.normalizeEquivalentEntity');
      continue;
    }
    const keepNote = entityById.get(dup.recommendedKeepId)?.sticky === true ? '（保留侧已置顶保护）' : '';
    const targetIds: KbGardeningDuplicateTargetIds = [dup.recommendedMergeId, dup.recommendedKeepId];
    addYellow(`yellow:merge:${dup.pairKey}`, 'merge_duplicate_concepts', `合并重复概念：「${mergeName}」→「${keepName}」`,
      `检测到跨源/同源重复${dup.kind}（相似度 ${dup.score.toFixed(3)}），建议将「${mergeName}」并入「${keepName}」${keepNote}`,
      evolveGraphCommand, targetIds, {
        keepEntityId: dup.recommendedKeepId, mergeEntityId: dup.recommendedMergeId,
        keepEntityName: keepName, mergeEntityName: mergeName,
        similarityScore: dup.score, crossSource: dup.crossSource, sources: dup.sources,
      });
  }

  for (const f of radar.danglingReferences) {
    const title = f.holderTitle ?? `${f.holderKind}:${f.holderId}`;
    const action = f.reason === 'redirected_entity' ? 'repoint_redirected_reference' : 'cleanup_dangling_reference';
    if (f.sticky) {
      addRed(`red:sticky_ref:${f.id}`, 'sticky_protected', f.holderKind, f.holderId, title, action,
        `来源对象「${title}」已设置 sticky 保护，严禁自动改写或清理其引用`);
    }
    if (f.hasUserAuthoredContent === true) {
      addRed(`red:user_textbook_ref:${f.id}`, 'user_authored_textbook_protected', f.holderKind, f.holderId,
        title, action, `教材页「${title}」包含用户原创正文块，严禁自动改写或清理其引用`);
    }
    if (f.sticky || f.hasUserAuthoredContent === true) continue;
    const refPath = `${f.holderKind} ${f.holderId}.${f.field}`;
    if (f.holderKind === 'edge' && f.reason === 'revoked') {
      addGreen(`green:retire_edge:${f.id}`, 'retire_invalid_edge', 'edge', f.holderId, '退休一条目标已失效的知识边',
        '这条知识关系指向的目标已撤权或删除，已标为失效并保留历史（可 7 天内撤销）',
        `undo:kb-garden:retire_invalid_edge:${f.id}`, { goneTargetId: f.targetId, reasonCode: 'revoked' }, 'content.withdrawKnowledgeEdge');
      continue;
    }
    if (f.reason === 'redirected_entity' && f.resolvedTargetId !== undefined) {
      const tokenKey = `${f.holderKind}:${f.holderId}:${f.field}:${f.targetId}->${f.resolvedTargetId}`;
      const preview = {
        fromTargetId: f.targetId, toTargetId: f.resolvedTargetId,
        ...(f.redirectChain !== undefined ? { redirectChain: f.redirectChain } : {}),
      };
      addGreen(`green:repoint:${f.id}`, 'repoint_redirected_reference', f.holderKind, f.holderId, `改指已合并引用：${title}`,
        `${refPath} 指向已合并实体 ${f.targetId}，可安全可逆改指至 ${f.resolvedTargetId}`,
        `undo:kb-garden:repoint_redirected_reference:${tokenKey}`, preview, 'content.repointReference');
      continue;
    }
    addYellow(`yellow:dangling:${f.id}`, 'cleanup_dangling_reference', `清理悬空引用：${title}`,
      `${refPath} 指向${f.reason === 'revoked' ? '已撤权' : '不存在的'}目标 ${f.targetId}，待人工确认清理`,
      'content.cleanupReference', [f.holderId, f.targetId], { danglingReferenceId: f.id, danglingReason: f.reason });
  }

  // A verified edge supersedes an unverified edge between the same endpoints; learner-created (sticky) edges are never retired.
  for (const edge of edgeById.values()) {
    if (edge.verified || edge.sticky || isRevoked(edge.id)) continue;
    const stronger = [...edgeById.values()].find(candidate => candidate.verified && !isRevoked(candidate.id) && edgeKey(candidate) === edgeKey(edge));
    if (!stronger) continue;
    addGreen(`green:supersede_edge:${edge.id}`, 'retire_invalid_edge', 'edge', edge.id, '用更新的实证关系替代旧关系',
      '同一对概念之间已有更强的实证边，旧边已标为被替代并保留历史（可 7 天内撤销）',
      `undo:kb-garden:retire_invalid_edge:${edge.id}`, { supersededBy: stronger.id, reasonCode: 'superseded' }, 'content.withdrawKnowledgeEdge');
  }

  // Mistake crystals: one rebuildable rule per concept + fuzzy error cluster, grounded in at least three graded attempts.
  const minAttempts = Math.max(3, Math.floor(snapshot.thresholds?.crystalMinAttempts ?? 3));
  const outcomes = new Map((snapshot.attemptOutcomes ?? []).map(outcome => [outcome.id, outcome] as const));
  const crystals = indexLatestById(snapshot.crystals ?? []);
  type CrystalGroup = {
    readonly conceptId: FactId; readonly patternKey: string; readonly grams: ReadonlySet<string>;
    text: string; readonly stages: Set<string>; readonly anchored: boolean;
    readonly attempts: Map<string, { id: FactId; rev: number; epoch: string; itemId: string }>;
  };
  const groups = new Map<string, CrystalGroup>();
  const clustersByConcept = new Map<FactId, CrystalGroup[]>();
  const registerGroup = (group: CrystalGroup) => {
    groups.set(`${group.conceptId}|${group.patternKey}`, group);
    const list = clustersByConcept.get(group.conceptId);
    if (list) list.push(group);
    else clustersByConcept.set(group.conceptId, [group]);
    return group;
  };
  // Anchor existing crystal patternKeys first so fuzzy clustering stays stable without key jitter.
  for (const crystal of [...crystals.values()].sort((l, r) => compareText(l.patternKey, r.patternKey) || compareText(l.id, r.id))) {
    if (crystal.withdrawn === 'revoked' || !crystal.patternKey) continue;
    const key = `${crystal.conceptId}|${crystal.patternKey}`;
    if (!groups.has(key)) registerGroup({
      conceptId: crystal.conceptId, patternKey: crystal.patternKey, grams: charBigrams(crystal.patternKey),
      text: '', stages: new Set(), anchored: true, attempts: new Map(),
    });
  }
  type CandidateSignal = {
    readonly conceptId: FactId; readonly patternKey: string; readonly grams: ReadonlySet<string>;
    readonly text: string; readonly stage?: string;
    readonly validRefs: readonly { id: FactId; rev: number; epoch: string; itemId: string }[];
  };
  const pendingSignals: CandidateSignal[] = [];
  for (const signal of [...(snapshot.mistakeSignals ?? [])].sort((l, r) => compareText(l.id, r.id))) {
    if (signal.forgotten || signal.superseded || !purposeAllowed(signal.purpose, 'teaching') || !signal.text.trim()) continue;
    let supportCount = 0;
    let contradictCount = 0;
    const validRefs: { id: FactId; rev: number; epoch: string; itemId: string }[] = [];
    for (const ref of signal.evidence) {
      if (ref.direction === 'contradict') { contradictCount += 1; continue; }
      if (ref.direction !== 'support') continue;
      supportCount += 1;
      const outcome = outcomes.get(ref.id);
      if (outcome && purposeAllowed(outcome.purpose, 'teaching') && outcome.rev >= ref.rev && outcome.incorrectItems.includes(ref.itemId))
        validRefs.push({ id: ref.id, rev: outcome.rev, epoch: outcome.epoch, itemId: ref.itemId });
    }
    if (contradictCount >= supportCount || !validRefs.length) continue;
    const patternKey = patternKeyOf(signal.text);
    if (!patternKey) continue;
    const grams = charBigrams(patternKey);
    const stage = signal.errorStage?.trim() || undefined;
    for (const rawConcept of signal.conceptIds) {
      const { resolved, allAuthorized } = resolveAuthorizedRedirect(rawConcept);
      if (!allAuthorized || resolved.finalId === null) continue;
      pendingSignals.push({ conceptId: resolved.finalId, patternKey, grams, text: signal.text, ...(stage ? { stage } : {}), validRefs });
    }
  }
  const attachToGroup = (group: CrystalGroup, item: CandidateSignal) => {
    if (!group.text) group.text = item.text;
    if (item.stage) group.stages.add(item.stage);
    for (const ref of item.validRefs) group.attempts.set(ref.id, ref);
  };
  const fuzzyQueue: CandidateSignal[] = [];
  for (const item of pendingSignals) {
    const exact = groups.get(`${item.conceptId}|${item.patternKey}`);
    if (exact) attachToGroup(exact, item);
    else fuzzyQueue.push(item);
  }
  for (const item of fuzzyQueue) {
    let best: CrystalGroup | undefined;
    let bestScore = -1;
    for (const cluster of clustersByConcept.get(item.conceptId) ?? []) {
      const score = bigramDice(item.grams, cluster.grams);
      const sameStage = Boolean(item.stage && cluster.stages.has(item.stage));
      if (score < 0.55 && !(sameStage && score >= 0.35)) continue;
      const better = score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && best !== undefined &&
        ((cluster.anchored && !best.anchored) || (cluster.anchored === best.anchored && compareText(cluster.patternKey, best.patternKey) < 0)));
      if (better) { best = cluster; bestScore = score; }
    }
    const target = best ?? registerGroup({
      conceptId: item.conceptId, patternKey: item.patternKey, grams: item.grams,
      text: item.text, stages: new Set(item.stage ? [item.stage] : []), anchored: false, attempts: new Map(),
    });
    attachToGroup(target, item);
  }
  for (const group of groups.values()) {
    if (group.attempts.size < minAttempts) continue;
    const rule = crystalRule(entityById.get(group.conceptId)?.canonicalName ?? '这个概念', group.attempts.size, group.text);
    if (!rule) continue;
    const crystalId = factId(stableId('mistake-crystal', group.conceptId, group.patternKey));
    const existing = crystals.get(crystalId);
    const sourceRefs = [...group.attempts.values()].sort((l, r) => compareText(l.id, r.id)).slice(0, 8);
    const sameSet = Boolean(existing && existing.sourceRefs.length === sourceRefs.length &&
      sourceRefs.every(ref => existing.sourceRefs.some(saved => saved.id === ref.id && saved.rev === ref.rev && saved.epoch === ref.epoch)));
    if ((existing?.withdrawn === 'learner' && sameSet) || (existing && !existing.withdrawn && sameSet && existing.rule === rule)) continue;
    // The revision discriminator lets a later evidence change publish a new, individually undoable revision.
    addGreen(`green:crystal:${crystalId}:${existing?.rev ?? 'new'}`, 'publish_mistake_crystal', 'crystal', crystalId, existing ? '更新一条错因规律' : '整理出一条错因规律',
      `同一概念下已有 ${group.attempts.size} 次同模式失分作答，已凝练成可重建的错因规律（可 7 天内撤销）`,
      `undo:kb-garden:publish_mistake_crystal:${crystalId}`,
      { crystalId, conceptId: group.conceptId, patternKey: group.patternKey, rule, sourceRefs, ...(existing ? { expectedRev: existing.rev } : {}) },
      'companion.publishMistakeCrystal');
  }
  for (const crystal of crystals.values()) {
    if (crystal.withdrawn) continue;
    const group = groups.get(`${crystal.conceptId}|${crystal.patternKey}`);
    if (group && group.attempts.size >= minAttempts) continue;
    addGreen(`green:retire_crystal:${crystal.id}`, 'retire_mistake_crystal', 'crystal', crystal.id, '退库一条失去足够依据的错因规律',
      '支撑这条规律的原始作答已不足三次，已退出使用并保留溯源（来源撤权导致的退库不可撤销）',
      `undo:kb-garden:retire_mistake_crystal:${crystal.id}`, { crystalId: crystal.id, expectedRev: crystal.rev }, 'companion.publishMistakeCrystal');
  }

  for (const draft of radar.staleUnusedDrafts) {
    if (draft.sticky) {
      addRed(`red:sticky_draft:${draft.assetKind}:${draft.assetId}`, 'sticky_protected', draft.assetKind, draft.assetId,
        draft.title, 'archive_stale_unused_draft', `草稿「${draft.title}」已设置 sticky 保护，严禁自动归档`);
    }
    if (draft.hasUserAuthoredContent) {
      addRed(`red:user_textbook_draft:${draft.assetKind}:${draft.assetId}`, 'user_authored_textbook_protected',
        draft.assetKind, draft.assetId, draft.title, 'archive_stale_unused_draft',
        `草稿教材页「${draft.title}」包含用户原创正文块，严禁自动归档或覆写`);
    }
    if (!draft.sticky && !draft.hasUserAuthoredContent) {
      addGreen(`green:archive_draft:${draft.assetKind}:${draft.assetId}`, 'archive_stale_unused_draft', draft.assetKind,
        draft.assetId, `归档闲置草稿：${draft.title}`,
        `草稿「${draft.title}」已闲置 ${draft.ageDays} 天且零引用、零作答，可逆归档（非永久删除）`,
        `undo:kb-garden:archive_stale_unused_draft:${draft.assetKind}:${draft.assetId}:${draft.rev ?? 'draft'}`,
        { previousStatus: 'draft', nextStatus: 'archived' }, 'content.archiveDraft');
    }
  }

  for (const c of radar.compressionCandidates) {
    const artifactLabel = c.recommendedArtifact === 'decision_tree' ? '决策树' : '考前 3 分钟急救卡';
    addYellow(`yellow:emergency_card:${c.candidateKey}`, 'propose_emergency_card', `生成伴生${artifactLabel}：${c.targetTitle}`,
      `「${c.targetTitle}」已累计 ${c.noteCount} 条错题/避坑备注，建议追加伴生急救卡（仅追加，不覆写用户教材正文）`,
      'content.createTextbookPage', [c.targetId, ...c.noteIds], {
        compressionTargetKind: c.targetKind, compressionTargetId: c.targetId,
        noteIds: c.noteIds, noteCount: c.noteCount, recommendedArtifact: c.recommendedArtifact,
      }, true);
    const guardKind: GardeningRedGuard['assetKind'] = c.targetKind === 'chapter' ? 'chapter' : 'entity';
    if (c.hasUserAuthoredPage) {
      addRed(`red:user_textbook_compress:${c.candidateKey}`, 'user_authored_textbook_protected', guardKind, c.targetId,
        c.targetTitle, 'overwrite_user_authored_textbook',
        `「${c.targetTitle}」包含用户原创教材正文，严禁覆写原文，仅允许通过待审清单生成伴生急救卡`);
    }
    if (c.sticky) {
      addRed(`red:sticky_compress:${c.candidateKey}`, 'sticky_protected', guardKind, c.targetId, c.targetTitle,
        'overwrite_sticky_target', `「${c.targetTitle}」已设置 sticky 保护，严禁自动修改原文，仅允许人工审批伴生急救卡`);
    }
  }

  for (const coarse of radar.coarseConcepts) {
    if (coarse.sticky) {
      addRed(`red:sticky_coarse:${coarse.conceptId}`, 'sticky_protected', 'entity', coarse.conceptId, coarse.title,
        'propose_split_coarse_concept', `粗粒度概念「${coarse.title}」已设置 sticky 保护，严禁自动拆解`);
      continue;
    }
    addYellow(`yellow:split_concept:${coarse.conceptId}`, 'propose_split_coarse_concept', `拆分粗粒度概念：${coarse.title}`,
      `概念「${coarse.title}」已挂载 ${coarse.linkedQuestionCount} 道题目，建议拆分为更细粒度子概念`,
      evolveGraphCommand, [coarse.conceptId], { linkedQuestionCount: coarse.linkedQuestionCount });
  }

  return {
    generatedAt: snapshot.nowIso, radar, green, yellow, red,
    summary: {
      greenCount: green.length, yellowCount: yellow.length, redCount: red.length,
      duplicateConceptCount: radar.duplicateConcepts.length, danglingReferenceCount: radar.danglingReferences.length,
      staleUnusedDraftCount: radar.staleUnusedDrafts.length, compressionCandidateCount: radar.compressionCandidates.length,
    },
  };
}
