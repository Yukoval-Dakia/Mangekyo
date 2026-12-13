import { patternKeyOf } from './mistake-crystal-def.ts';
import type {
  FactId, KbDanglingReferenceWire, KbEntropyRadarWire, KbGardeningDuplicateTargetIdsWire,
  KbGardeningPlanWire, KbStaleUnusedDraftWire, Revision,
} from '@mangekyo/kernel';
import { factId, stableId } from '@mangekyo/kernel';
import { normalizeKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import {
  addSetValue, compareText, entityRedirectTarget, getOrInit, indexLatestById, parseIsoMs, parseOptionalIsoMs, purposeAllowed, pushMapValue,
} from '@mangekyo/module-content/views/content-guard';
import {
  findDuplicateEntityCandidates, followEntityRedirect,
  type DuplicateEntityCandidate, type ResolvableEntityInput,
} from '@mangekyo/module-content/views/entity-resolver';
import { evolveGraphCommand } from '@mangekyo/module-content/views/graph-evolution';

export type KbEntityAssetInput = ResolvableEntityInput & {
  readonly sticky?: boolean; readonly updatedAt?: string; readonly learnerAuthored?: boolean; readonly hasDefinition?: boolean;
};
type KbAsset = {
  readonly id: FactId; readonly title: string; readonly rev?: Revision; readonly updatedAt?: string;
  readonly purpose?: readonly string[]; readonly sticky?: boolean; readonly referenceCount?: number;
  readonly referencedIds?: readonly FactId[]; readonly conceptIds?: readonly FactId[];
};
export type KbTextbookPageInput = KbAsset & {
  readonly userAuthoredBlockIds?: readonly string[]; readonly status?: 'draft' | 'active' | 'archived';
};
export type KbQuestionInput = KbAsset & { readonly status?: 'draft' | 'active'; readonly attemptCount?: number };
export type KbEdgeInput = {
  readonly id: FactId; readonly kind: string; readonly fromId: FactId; readonly toId: FactId;
  readonly sticky?: boolean; readonly purpose?: readonly string[]; readonly verified?: boolean;
};
export type KbMistakeSignal = {
  readonly id: FactId; readonly rev: number; readonly epoch: string; readonly text: string; readonly conceptIds: readonly FactId[];
  readonly evidence: readonly { id: FactId; rev: number; epoch: string; itemId: string; direction: string }[];
  readonly forgotten?: boolean; readonly superseded?: boolean; readonly purpose?: readonly string[]; readonly errorStage?: string;
};
export type KbAttemptOutcome = Pick<KbMistakeSignal, 'id' | 'rev' | 'epoch'> & {
  readonly incorrectItems: readonly string[]; readonly purpose: readonly string[];
};
export type KbCrystalInput = {
  readonly id: FactId; readonly rev: number; readonly conceptId: FactId; readonly patternKey: string; readonly rule: string;
  readonly sourceRefs: readonly { id: FactId; rev: number; epoch: string }[]; readonly withdrawn?: 'learner' | 'revoked';
};
export type KbMistakeNoteInput<Id extends string = FactId> = {
  readonly id: Id; readonly targetId: Id; readonly targetKind: 'chapter' | 'concept';
  readonly targetTitle?: string; readonly summary: string; readonly createdAt?: string;
  readonly sticky?: boolean; readonly purpose?: readonly string[];
};
export type KbGardeningThresholds = {
  readonly duplicateMinScore?: number; readonly staleDraftDays?: number;
  readonly compressionMinNotes?: number; readonly coarseConceptMinQuestions?: number; readonly crystalMinAttempts?: number;
};
export type KbGardeningSnapshot = {
  readonly nowIso: string; readonly requiredPurpose?: string; readonly revokedIds?: ReadonlySet<FactId>;
  readonly entities?: readonly KbEntityAssetInput[]; readonly textbookPages?: readonly KbTextbookPageInput[];
  readonly questions?: readonly KbQuestionInput[]; readonly edges?: readonly KbEdgeInput[];
  readonly knownLiveIds?: ReadonlySet<FactId>; readonly mistakeNotes?: readonly KbMistakeNoteInput[];
  readonly mistakeSignals?: readonly KbMistakeSignal[]; readonly attemptOutcomes?: readonly KbAttemptOutcome[];
  readonly crystals?: readonly KbCrystalInput[]; readonly thresholds?: KbGardeningThresholds;
};
export type KbDanglingReferenceReason = KbDanglingReferenceWire['reason'];
export type KbDanglingReference = Omit<KbDanglingReferenceWire, 'holderId' | 'targetId' | 'resolvedTargetId' | 'redirectChain'> & {
  readonly holderId: FactId; readonly targetId: FactId; readonly resolvedTargetId?: FactId; readonly redirectChain?: readonly FactId[];
};
export type KbStaleUnusedDraft = Omit<KbStaleUnusedDraftWire, 'assetId' | 'rev'> & { readonly assetId: FactId; readonly rev?: Revision };
export type KbCompressionCandidate<Id extends string = FactId> = {
  readonly candidateKey: string; readonly targetKind: 'chapter' | 'concept'; readonly targetId: Id;
  readonly targetTitle: string; readonly noteCount: number; readonly noteIds: readonly Id[];
  readonly noteSummaries: readonly string[]; readonly recommendedArtifact: 'emergency_card' | 'decision_tree';
  readonly hasUserAuthoredPage: boolean; readonly sticky: boolean;
};
export type KbCoarseConceptCandidate = {
  readonly conceptId: FactId; readonly title: string; readonly linkedQuestionCount: number; readonly sticky: boolean;
};
export type KbEntropyRadarReport = Pick<KbEntropyRadarWire, 'scannedAt' | 'excludedCount'> & {
  readonly duplicateConcepts: readonly DuplicateEntityCandidate[]; readonly danglingReferences: readonly KbDanglingReference[];
  readonly staleUnusedDrafts: readonly KbStaleUnusedDraft[]; readonly compressionCandidates: readonly KbCompressionCandidate[];
  readonly coarseConcepts: readonly KbCoarseConceptCandidate[];
};
export type GardeningGreenActionKind =
  | 'repoint_redirected_reference' | 'archive_stale_unused_draft'
  | 'strategic_bypass'
  | 'normalize_equivalent_alias' | 'retire_invalid_edge' | 'publish_mistake_crystal' | 'retire_mistake_crystal';
export type GardeningGreenAction = {
  readonly actionId: string; readonly tier: 'green'; readonly actionKind: GardeningGreenActionKind;
  readonly executed?: boolean;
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
  readonly targetIds: readonly FactId[]; readonly targetRevisions?: readonly number[];
  readonly detail: {
    readonly keepEntityId?: FactId; readonly mergeEntityId?: FactId; readonly keepEntityName?: string; readonly mergeEntityName?: string;
    readonly similarityScore?: number; readonly crossSource?: boolean; readonly sources?: readonly string[];
    readonly compressionTargetKind?: 'chapter' | 'concept'; readonly compressionTargetId?: FactId;
    readonly noteIds?: readonly FactId[]; readonly noteCount?: number; readonly recommendedArtifact?: 'emergency_card' | 'decision_tree';
    readonly danglingReferenceId?: string; readonly danglingReason?: KbDanglingReferenceReason; readonly linkedQuestionCount?: number;
  };
};
export type KbGardeningDuplicateTargetIds = KbGardeningDuplicateTargetIdsWire & readonly [mergeTargetId: FactId, keepTargetId: FactId];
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

const MS_PER_DAY = 86_400_000;
// 候选已由实体解析器限制为同类、未重定向的实体。
function exactlyEquivalent(l: KbEntityAssetInput, r: KbEntityAssetInput) {
  if (l.hasDefinition && r.hasDefinition) return false;
  const names = new Set([r.canonicalName, ...(r.aliases ?? [])].map(normalizeKnowledgeName).filter(Boolean));
  return [l.canonicalName, ...(l.aliases ?? [])].some(n => names.has(normalizeKnowledgeName(n)));
}
const edgeKey = (e: KbEdgeInput) => JSON.stringify([e.kind, e.fromId, e.toId]);
function charBigrams(text: string): ReadonlySet<string> {
  const chars = [...text];
  const grams = new Set<string>();
  if (chars.length === 1) grams.add(chars[0]!);
  for (let i = 1; i < chars.length; i += 1) grams.add(chars[i - 1]! + chars[i]!);
  return grams;
}

function bigramDice(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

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

function createKbIndex(snapshot: KbGardeningSnapshot) {
  const requiredPurpose = snapshot.requiredPurpose?.trim() || undefined;
  const entityById = indexLatestById(snapshot.entities);
  const pageById = indexLatestById(snapshot.textbookPages);
  const questionById = indexLatestById(snapshot.questions);
  const edgeById = indexLatestById(snapshot.edges);
  const isRevoked = (id: FactId): boolean => snapshot.revokedIds?.has(id) === true || entityById.get(id)?.revoked === true;
  const allowed = (item: { purpose?: readonly string[] }) => purposeAllowed(item.purpose, requiredPurpose);
  const visible = (item: { id: FactId; purpose?: readonly string[] }) => !isRevoked(item.id) && allowed(item);
  const resolve = (startId: FactId) => {
    const resolved = followEntityRedirect(startId, entityById);
    const chainIds = [...resolved.redirectChain, ...(resolved.finalId !== null ? [resolved.finalId] : [])];
    const anyRevoked = chainIds.some(isRevoked) || (resolved.missingTargetId !== undefined && isRevoked(resolved.missingTargetId));
    const allAuthorized = resolved.finalId !== null && resolved.finalEntity !== null && !anyRevoked &&
      chainIds.every(id => purposeAllowed(entityById.get(id)?.purpose, requiredPurpose));
    return { resolved, anyRevoked, allAuthorized };
  };
  const redirects = new Map<FactId, ReturnType<typeof resolve>>();
  const resolveRedirect = (id: FactId) => getOrInit(redirects, id, () => resolve(id));
  return { requiredPurpose, entityById, pageById, questionById, edgeById, isRevoked, resolveRedirect, visible, allowed };
}

type KbIndex = ReturnType<typeof createKbIndex>;
const authored = (page?: KbTextbookPageInput) => Boolean(page?.userAuthoredBlockIds?.length);
function scanWithIndex(snapshot: KbGardeningSnapshot, ctx: KbIndex) {
  const { requiredPurpose, entityById, pageById, questionById, edgeById, isRevoked, resolveRedirect, visible, allowed } = ctx;
  const nowMs = parseIsoMs(snapshot.nowIso, 'nowIso');
  const staleDraftDays = Math.max(1, Math.floor(snapshot.thresholds?.staleDraftDays ?? 30));
  const coarseMin = Math.max(1, Math.floor(snapshot.thresholds?.coarseConceptMinQuestions ?? 25));

  let excludedCount = 0;
  for (const e of entityById.values()) if (!visible(e)) excludedCount += 1;

  const duplicateConcepts = findDuplicateEntityCandidates(snapshot.entities ?? [], {
    minScore: snapshot.thresholds?.duplicateMinScore ?? 0.72,
    ...(requiredPurpose !== undefined ? { requiredPurpose } : {}),
    ...(snapshot.revokedIds !== undefined ? { revokedIds: snapshot.revokedIds } : {}),
  });

  const verified = new Map<string, FactId>();
  const replaceable: KbEdgeInput[] = [];
  const referenced = new Set<FactId>();
  const authoredConcepts = new Set<FactId>();
  const danglingById = new Map<string, KbDanglingReference>();
  const inspectRef = (
    holderKind: KbDanglingReference['holderKind'], holderId: FactId, holderTitle: string,
    field: KbDanglingReference['field'], targetId: FactId, sticky: boolean, hasUserAuthoredContent = false,
  ) => {
    const id = `${holderKind}:${holderId}:${field}:${targetId}`;
    if (danglingById.has(id)) return;
    const put = (reason: KbDanglingReferenceReason, redirect?: Pick<KbDanglingReference, 'resolvedTargetId' | 'redirectChain'>) =>
      danglingById.set(id, {
        id, holderKind, holderId, field, targetId, reason, sticky, holderTitle, ...redirect,
        ...(hasUserAuthoredContent ? { hasUserAuthoredContent: true } : {}),
      });
    if (isRevoked(targetId)) { put('revoked'); return; }
    const targetEntity = entityById.get(targetId);
    if (targetEntity && entityRedirectTarget(targetEntity) !== null) {
      const { resolved, anyRevoked, allAuthorized } = resolveRedirect(targetId);
      if (!allAuthorized || resolved.finalId === null) put(anyRevoked ? 'revoked' : 'missing');
      else put('redirected_entity', { resolvedTargetId: resolved.finalId, redirectChain: resolved.redirectChain });
      return;
    }
    if (!targetEntity && !pageById.has(targetId) && !questionById.has(targetId) && !edgeById.has(targetId) &&
        !snapshot.knownLiveIds?.has(targetId)) put('missing');
  };
  const conceptQuestionIds = new Map<FactId, Set<FactId>>();
  const recordConceptQuestion = (conceptId: FactId, questionId: FactId) => {
    const target = entityById.get(conceptId);
    if (target?.kind === 'concept' && !isRevoked(conceptId) && entityRedirectTarget(target) === null)
      addSetValue(conceptQuestionIds, conceptId, questionId);
  };
  for (const edge of edgeById.values()) {
    const revoked = isRevoked(edge.id);
    if (!revoked) {
      if (edge.verified) getOrInit(verified, edgeKey(edge), () => edge.id);
      else if (!edge.sticky) replaceable.push(edge);
      referenced.add(edge.fromId);
      referenced.add(edge.toId);
    }
    if (!allowed(edge)) { excludedCount += 1; continue; }
    const title = `${edge.kind} (${edge.id})`;
    inspectRef('edge', edge.id, title, 'fromId', edge.fromId, edge.sticky === true);
    inspectRef('edge', edge.id, title, 'toId', edge.toId, edge.sticky === true);
    if (revoked) { excludedCount += 1; continue; }
    if (edge.kind === 'targets_concept' && !isRevoked(edge.fromId)) {
      const fromQuestion = questionById.get(edge.fromId);
      if (!fromQuestion || allowed(fromQuestion)) recordConceptQuestion(edge.toId, edge.fromId);
    }
  }
  const staleCandidates: KbStaleUnusedDraft[] = [];
  const inspectAsset = (assetKind: 'textbook_page' | 'question', item: KbTextbookPageInput | KbQuestionInput) => {
    const revoked = isRevoked(item.id);
    const readable = !revoked && allowed(item);
    if (!readable) excludedCount += 1;
    if (revoked || item.status === 'archived') return;
    const hasUserAuthoredContent = assetKind === 'textbook_page' && authored(item);
    // 用途不足的持有者仍保护被引用草稿和原创内容，但不展示其引用。
    for (const field of ['referencedIds', 'conceptIds'] as const) {
      for (const id of item[field] ?? []) {
        referenced.add(id);
        if (field === 'conceptIds' && hasUserAuthoredContent) authoredConcepts.add(id);
        if (!readable) continue;
        inspectRef(assetKind, item.id, item.title, field, id, item.sticky === true, hasUserAuthoredContent);
        if (assetKind === 'question' && field === 'conceptIds') recordConceptQuestion(id, item.id);
      }
    }
    if (!readable || item.status !== 'draft' || (item.referenceCount ?? 0) > 0) return;
    if (assetKind === 'question' && 'attemptCount' in item && item.attemptCount > 0) return;
    const updatedMs = parseOptionalIsoMs(item.updatedAt);
    if (updatedMs === null || nowMs - updatedMs < staleDraftDays * MS_PER_DAY) return;
    staleCandidates.push({
      assetKind, assetId: item.id, title: item.title, ageDays: Math.floor((nowMs - updatedMs) / MS_PER_DAY),
      sticky: item.sticky === true, hasUserAuthoredContent,
      ...(item.rev !== undefined ? { rev: item.rev } : {}),
      ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
    });
  };
  for (const page of pageById.values()) inspectAsset('textbook_page', page);
  for (const q of questionById.values()) inspectAsset('question', q);
  const staleUnusedDrafts = staleCandidates.filter(d => !referenced.has(d.assetId));
  staleUnusedDrafts.sort((l, r) => r.ageDays - l.ageDays || compareText(l.assetKind, r.assetKind) || compareText(l.assetId, r.assetId));

  const compression = collectCompression(snapshot, ctx, authoredConcepts);
  const coarseConcepts: KbCoarseConceptCandidate[] = [];
  for (const [conceptId, linked] of conceptQuestionIds) {
    if (linked.size < coarseMin) continue;
    const concept = entityById.get(conceptId);
    if (!concept || !allowed(concept)) continue;
    coarseConcepts.push({ conceptId, title: concept.canonicalName, linkedQuestionCount: linked.size, sticky: concept.sticky === true });
  }
  coarseConcepts.sort((l, r) => r.linkedQuestionCount - l.linkedQuestionCount || compareText(l.conceptId, r.conceptId));

  const radar: KbEntropyRadarReport = {
    scannedAt: snapshot.nowIso, duplicateConcepts,
    danglingReferences: [...danglingById.values()].sort((l, r) => compareText(l.id, r.id)),
    staleUnusedDrafts, compressionCandidates: compression.candidates, coarseConcepts,
    excludedCount: excludedCount + compression.excludedCount,
  };
  return { radar, verified, replaceable };
}

export type KbCompressionCandidateProjection<Id extends string = FactId> =
  Omit<KbCompressionCandidate<Id>, 'targetTitle' | 'hasUserAuthoredPage'> & {
  readonly targetTitle: string | undefined;
};
export function projectCompressionCandidates<Id extends string>(
  eligible: readonly KbMistakeNoteInput<Id>[], compare: (left: string, right: string) => number, minNotes = 3,
): KbCompressionCandidateProjection<Id>[] {
  const byTarget = new Map<string, KbMistakeNoteInput<Id>[]>();
  for (const note of eligible) pushMapValue(byTarget, `${note.targetKind}:${note.targetId}`, note);
  const candidates: KbCompressionCandidateProjection<Id>[] = [];
  for (const [candidateKey, notes] of byTarget) {
    if (notes.length < minNotes) continue;
    notes.sort((l, r) => compare(l.id, r.id));
    const { targetId, targetKind, targetTitle } = notes[0]!;
    candidates.push({
      candidateKey, targetKind, targetId, targetTitle, noteCount: notes.length,
      noteIds: notes.map(n => n.id), noteSummaries: notes.map(n => n.summary),
      recommendedArtifact: targetKind === 'concept' && notes.length >= 5 ? 'decision_tree' : 'emergency_card',
      sticky: notes.some(n => n.sticky === true),
    });
  }
  return candidates.sort((l, r) => r.noteCount - l.noteCount || compare(l.candidateKey, r.candidateKey));
}

function collectCompression(snapshot: KbGardeningSnapshot, ctx: KbIndex, authoredConcepts: ReadonlySet<FactId>) {
  const { entityById, pageById, visible, isRevoked, resolveRedirect } = ctx;
  const minNotes = Math.max(1, Math.floor(snapshot.thresholds?.compressionMinNotes ?? 3));
  let excludedCount = 0;
  const eligible: KbMistakeNoteInput[] = [];
  for (const note of indexLatestById(snapshot.mistakeNotes).values()) {
    if (!visible(note) || isRevoked(note.targetId)) { excludedCount += 1; continue; }
    const target = note.targetKind === 'concept' && entityById.get(note.targetId);
    const redirect = target && entityRedirectTarget(target) !== null ? resolveRedirect(note.targetId) : undefined;
    if (redirect && !redirect.allAuthorized) { excludedCount += 1; continue; }
    const targetId = redirect?.resolved.finalId ?? note.targetId;
    eligible.push(redirect ? { ...note, targetId } : note);
  }
  const candidates = projectCompressionCandidates(eligible, compareText, minNotes).map(group => {
    const { targetId, targetKind } = group;
    const page = pageById.get(targetId);
    const entity = entityById.get(targetId);
    const pageTitle = page && visible(page) ? page.title : undefined;
    const entityTitle = entity && visible(entity) ? entity.canonicalName : undefined;
    return {
      ...group, targetTitle: group.targetTitle?.trim() || pageTitle || entityTitle || targetId,
      hasUserAuthoredPage: authored(page) || (targetKind === 'concept' && authoredConcepts.has(targetId)),
      sticky: page?.sticky === true || entity?.sticky === true || group.sticky,
    };
  });
  return { candidates, excludedCount };
}

type CrystalRef = Omit<KbMistakeSignal['evidence'][number], 'direction'>;
function supportedMistake(signal: KbMistakeSignal, outcomes: ReadonlyMap<FactId, KbAttemptOutcome>) {
  if (signal.forgotten || signal.superseded || !purposeAllowed(signal.purpose, 'teaching') || !signal.text.trim()) return;
  let supportMargin = 0;
  const validRefs: CrystalRef[] = [];
  for (const { id, rev, itemId, direction } of signal.evidence) {
    if (direction === 'contradict') supportMargin -= 1;
    if (direction !== 'support') continue;
    supportMargin += 1;
    const outcome = outcomes.get(id);
    if (outcome && purposeAllowed(outcome.purpose, 'teaching') && outcome.rev >= rev && outcome.incorrectItems.includes(itemId))
      validRefs.push({ id, rev: outcome.rev, epoch: outcome.epoch, itemId });
  }
  const patternKey = patternKeyOf(signal.text);
  if (supportMargin <= 0 || !validRefs.length || !patternKey) return;
  return { patternKey, grams: charBigrams(patternKey), text: signal.text, stage: signal.errorStage?.trim() || undefined, validRefs };
}

type CrystalGroup = {
  conceptId: FactId; patternKey: string; grams: ReadonlySet<string>; text: string;
  stages: Set<string>; anchored: boolean; attempts: Map<FactId, CrystalRef>;
};
type CandidateSignal = NonNullable<ReturnType<typeof supportedMistake>> & { conceptId: FactId };
function closestCluster(item: CandidateSignal, clusters: readonly CrystalGroup[] = []) {
  let best: CrystalGroup | undefined;
  let bestScore = -1;
  for (const cluster of clusters) {
    const score = bigramDice(item.grams, cluster.grams);
    if (score < (item.stage && cluster.stages.has(item.stage) ? 0.35 : 0.55)) continue;
    const preferred = best && Math.abs(score - bestScore) <= 1e-9 &&
      (cluster.anchored !== best.anchored ? cluster.anchored : compareText(cluster.patternKey, best.patternKey) < 0);
    if (score > bestScore + 1e-9 || preferred) [best, bestScore] = [cluster, score];
  }
  return best;
}

function groupMistakes(snapshot: KbGardeningSnapshot, { resolveRedirect }: KbIndex) {
  // Mistake crystals: one rebuildable rule per concept + fuzzy error cluster, grounded in >= 3 graded attempts.
  const minAttempts = Math.max(3, Math.floor(snapshot.thresholds?.crystalMinAttempts ?? 3));
  const outcomes = indexLatestById(snapshot.attemptOutcomes);
  const crystals = indexLatestById(snapshot.crystals);
  const groups = new Map<string, CrystalGroup>();
  const clustersByConcept = new Map<FactId, CrystalGroup[]>();
  const registerGroup = (conceptId: FactId, patternKey: string, grams: ReadonlySet<string>, anchored: boolean) => {
    const group: CrystalGroup = { conceptId, patternKey, grams, anchored, text: '', stages: new Set(), attempts: new Map() };
    groups.set(`${conceptId}|${patternKey}`, group);
    pushMapValue(clustersByConcept, conceptId, group);
    return group;
  };
  for (const c of [...crystals.values()].sort((l, r) => compareText(l.patternKey, r.patternKey) || compareText(l.id, r.id))) {
    if (c.withdrawn === 'revoked' || !c.patternKey || groups.has(`${c.conceptId}|${c.patternKey}`)) continue;
    registerGroup(c.conceptId, c.patternKey, charBigrams(c.patternKey), true);
  }
  const attach = (group: CrystalGroup, item: CandidateSignal) => {
    if (!group.text) group.text = item.text;
    if (item.stage) group.stages.add(item.stage);
    for (const ref of item.validRefs) group.attempts.set(ref.id, ref);
  };
  const fuzzyQueue: CandidateSignal[] = [];
  for (const signal of [...(snapshot.mistakeSignals ?? [])].sort((l, r) => compareText(l.id, r.id))) {
    const candidate = supportedMistake(signal, outcomes);
    if (!candidate) continue;
    for (const rawConcept of signal.conceptIds) {
      const { resolved, allAuthorized } = resolveRedirect(rawConcept);
      if (!allAuthorized || resolved.finalId === null) continue;
      const item = { ...candidate, conceptId: resolved.finalId };
      const exact = groups.get(`${item.conceptId}|${item.patternKey}`);
      if (exact) attach(exact, item);
      else fuzzyQueue.push(item);
    }
  }
  for (const item of fuzzyQueue) {
    const best = closestCluster(item, clustersByConcept.get(item.conceptId));
    attach(best ?? registerGroup(item.conceptId, item.patternKey, item.grams, false), item);
  }
  return { groups, crystals, minAttempts };
}

const greenActions = (green: GardeningGreenAction[]) => (
  actionId: string, actionKind: GardeningGreenActionKind, targetKind: GardeningGreenAction['targetKind'],
  targetId: FactId, title: string, reason: string, undoKey: string, preview: GardeningGreenAction['preview'], suggestedCommand: string,
) => green.push({
  actionId, tier: 'green', actionKind, targetKind, targetId, title, reason, reversible: true,
  undo_token: `undo:kb-garden:${actionKind}:${undoKey}`, preview, suggestedCommand,
});

function planCrystals(snapshot: KbGardeningSnapshot, ctx: KbIndex, addGreen: ReturnType<typeof greenActions>) {
  const { crystals, groups, minAttempts } = groupMistakes(snapshot, ctx);
  for (const group of groups.values()) {
    if (group.attempts.size < minAttempts) continue;
    const rule = crystalRule(ctx.entityById.get(group.conceptId)?.canonicalName ?? '这个概念', group.attempts.size, group.text);
    if (!rule) continue;
    const crystalId = factId(stableId('mistake-crystal', group.conceptId, group.patternKey));
    const existing = crystals.get(crystalId);
    const sourceRefs = [...group.attempts.values()].sort((l, r) => compareText(l.id, r.id)).slice(0, 8);
    const sameSet = Boolean(existing && existing.sourceRefs.length === sourceRefs.length &&
      sourceRefs.every(ref => existing.sourceRefs.some(s => s.id === ref.id && s.rev === ref.rev && s.epoch === ref.epoch)));
    if (existing && sameSet && (existing.withdrawn === 'learner' || (!existing.withdrawn && existing.rule === rule))) continue;
    addGreen(`green:crystal:${crystalId}:${existing?.rev ?? 'new'}`, 'publish_mistake_crystal', 'crystal', crystalId,
      existing ? '更新一条错因规律' : '整理出一条错因规律',
      `同一概念下已有 ${group.attempts.size} 次同模式失分作答，已凝练成可重建的错因规律（可 7 天内撤销）`,
      crystalId, { crystalId, conceptId: group.conceptId, patternKey: group.patternKey, rule, sourceRefs,
        ...(existing ? { expectedRev: existing.rev } : {}) },
      'companion.publishMistakeCrystal');
  }
  for (const crystal of crystals.values()) {
    if (crystal.withdrawn) continue;
    const group = groups.get(`${crystal.conceptId}|${crystal.patternKey}`);
    if (group && group.attempts.size >= minAttempts) continue;
    addGreen(`green:retire_crystal:${crystal.id}`, 'retire_mistake_crystal', 'crystal', crystal.id, '退库一条失去足够依据的错因规律',
      '支撑这条规律的原始作答已不足三次，已退出使用并保留溯源（来源撤权导致的退库不可撤销）',
      crystal.id, { crystalId: crystal.id, expectedRev: crystal.rev },
      'companion.publishMistakeCrystal');
  }
}

/** Build deterministic green/yellow/red autonomy gardening plan from snapshot with strict sticky & user-textbook guardrails. */
export function buildKbGardeningPlan(snapshot: KbGardeningSnapshot): GardeningInboxPlan {
  const ctx = createKbIndex(snapshot);
  const { radar, verified, replaceable } = scanWithIndex(snapshot, ctx);
  const green: GardeningGreenAction[] = [];
  const yellow: GardeningYellowProposal[] = [];
  const red: GardeningRedGuard[] = [];

  const addRed = (
    guardId: string, rule: GardeningRedRule, assetKind: GardeningRedGuard['assetKind'], assetId: FactId,
    title: string, blockedAction: string, reason: string,
  ) =>
    red.push({ guardId, tier: 'red', rule, blocked: true, assetKind, assetId, title, blockedAction, reason });
  const addYellow = (
    proposalId: string, proposalKind: GardeningYellowProposalKind, title: string, summary: string,
    suggestedCommand: GardeningYellowProposal['suggestedCommand'], targetIds: readonly FactId[],
    detail: GardeningYellowProposal['detail'], appendOnly?: boolean,
  ) => yellow.push({
    proposalId, tier: 'yellow', proposalKind, title, summary, requiresApproval: true,
    suggestedCommand, targetIds, detail, ...(appendOnly ? { appendOnly: true } : {}),
  });
  const addGreen = greenActions(green);

  radar.duplicateConcepts.forEach(function planMerge(dup) {
    const keepEntity = ctx.entityById.get(dup.recommendedKeepId)!;
    const mergeEntity = ctx.entityById.get(dup.recommendedMergeId)!;
    const [mergeName, keepName] = [mergeEntity.canonicalName, keepEntity.canonicalName];
    if (mergeEntity.sticky === true) {
      addRed(`red:sticky_merge:${dup.pairKey}`, 'sticky_protected', 'entity', dup.recommendedMergeId, mergeName,
        'merge_duplicate_concepts', `重复概念候选「${mergeName}」已设置 sticky 保护，严禁自动或批量合出`);
      return;
    }
    if (exactlyEquivalent(mergeEntity, keepEntity) && mergeEntity.learnerAuthored === false) {
      const addAlias = keepEntity.sticky !== true && keepEntity.learnerAuthored === false;
      addGreen(`green:alias:${dup.pairKey}`, 'normalize_equivalent_alias', 'entity', dup.recommendedMergeId,
        addAlias ? '归并等价名称并补入别名' : '归并等价名称',
        '两个概念的名称规范化后完全等价，已静默归并为同一概念（可 7 天内撤销）',
        dup.pairKey, { keepId: dup.recommendedKeepId, alias: mergeName, addAlias }, 'content.normalizeEquivalentEntity');
      return;
    }
    const protection = keepEntity.sticky === true ? '（保留侧已置顶保护）' : '';
    const targetIds: KbGardeningDuplicateTargetIds = [dup.recommendedMergeId, dup.recommendedKeepId];
    addYellow(`yellow:merge:${dup.pairKey}`, 'merge_duplicate_concepts', `合并重复概念：「${mergeName}」→「${keepName}」`,
      `检测到跨源/同源重复${dup.kind}（相似度 ${dup.score.toFixed(3)}），建议将「${mergeName}」并入「${keepName}」${protection}`,
      evolveGraphCommand, targetIds, {
        keepEntityId: dup.recommendedKeepId, mergeEntityId: dup.recommendedMergeId,
        keepEntityName: keepName, mergeEntityName: mergeName,
        similarityScore: dup.score, crossSource: dup.crossSource, sources: dup.sources,
      });
  });

  radar.danglingReferences.forEach(function planReference(f) {
    const title = f.holderTitle ?? `${f.holderKind}:${f.holderId}`;
    const action = f.reason === 'redirected_entity' ? 'repoint_redirected_reference' : 'cleanup_dangling_reference';
    if (f.sticky) {
      addRed(`red:sticky_ref:${f.id}`, 'sticky_protected', f.holderKind, f.holderId, title, action,
        `来源对象「${title}」已设置 sticky 保护，严禁自动改写或清理其引用`);
    }
    if (f.hasUserAuthoredContent === true) {
      addRed(`red:user_textbook_ref:${f.id}`, 'user_authored_textbook_protected', f.holderKind, f.holderId, title, action,
        `教材页「${title}」包含用户原创正文块，严禁自动改写或清理其引用`);
    }
    if (f.sticky || f.hasUserAuthoredContent === true) return;
    const refPath = `${f.holderKind} ${f.holderId}.${f.field}`;
    if (f.holderKind === 'edge' && f.reason === 'revoked') {
      addGreen(`green:retire_edge:${f.id}`, 'retire_invalid_edge', 'edge', f.holderId, '退休一条目标已失效的知识边',
        '这条知识关系指向的目标已撤权或删除，已标为失效并保留历史（可 7 天内撤销）',
        f.id, { goneTargetId: f.targetId, reasonCode: 'revoked' }, 'content.withdrawKnowledgeEdge');
    } else if (f.reason === 'redirected_entity' && f.resolvedTargetId !== undefined) {
      addGreen(`green:repoint:${f.id}`, 'repoint_redirected_reference', f.holderKind, f.holderId, `改指已合并引用：${title}`,
        `${refPath} 指向已合并实体 ${f.targetId}，可安全可逆改指至 ${f.resolvedTargetId}`,
        `${f.holderKind}:${f.holderId}:${f.field}:${f.targetId}->${f.resolvedTargetId}`,
        { fromTargetId: f.targetId, toTargetId: f.resolvedTargetId, ...(f.redirectChain ? { redirectChain: f.redirectChain } : {}) },
        'content.repointReference');
    } else {
      addYellow(`yellow:dangling:${f.id}`, 'cleanup_dangling_reference', `清理悬空引用：${title}`,
        `${refPath} 指向${f.reason === 'revoked' ? '已撤权' : '不存在的'}目标 ${f.targetId}，待人工确认清理`,
        'content.cleanupReference', [f.holderId, f.targetId], { danglingReferenceId: f.id, danglingReason: f.reason });
    }
  });

  for (const edge of replaceable) {
    const supersededBy = verified.get(edgeKey(edge));
    if (!supersededBy) continue;
    addGreen(`green:supersede_edge:${edge.id}`, 'retire_invalid_edge', 'edge', edge.id, '用更新的实证关系替代旧关系',
      '同一对概念之间已有更强的实证边，旧边已标为被替代并保留历史（可 7 天内撤销）',
      edge.id, { supersededBy, reasonCode: 'superseded' }, 'content.withdrawKnowledgeEdge');
  }

  planCrystals(snapshot, ctx, addGreen);

  for (const draft of radar.staleUnusedDrafts) {
    if (draft.sticky) {
      addRed(`red:sticky_draft:${draft.assetKind}:${draft.assetId}`, 'sticky_protected', draft.assetKind, draft.assetId,
        draft.title, 'archive_stale_unused_draft', `草稿「${draft.title}」已设置 sticky 保护，严禁自动归档`);
    }
    if (draft.hasUserAuthoredContent) {
      addRed(`red:user_textbook_draft:${draft.assetKind}:${draft.assetId}`, 'user_authored_textbook_protected',
        draft.assetKind, draft.assetId, draft.title, 'archive_stale_unused_draft', `草稿教材页「${draft.title}」包含用户原创正文块，严禁自动归档或覆写`);
    }
    if (!draft.sticky && !draft.hasUserAuthoredContent) {
      addGreen(`green:archive_draft:${draft.assetKind}:${draft.assetId}`, 'archive_stale_unused_draft', draft.assetKind,
        draft.assetId, `归档闲置草稿：${draft.title}`,
        `草稿「${draft.title}」已闲置 ${draft.ageDays} 天且零引用、零作答，可逆归档（非永久删除）`,
        `${draft.assetKind}:${draft.assetId}:${draft.rev ?? 'draft'}`,
        { previousStatus: 'draft', nextStatus: 'archived' }, 'content.archiveDraft');
    }
  }

  for (const c of radar.compressionCandidates) {
    addYellow(`yellow:emergency_card:${c.candidateKey}`, 'propose_emergency_card',
      `生成伴生${c.recommendedArtifact === 'decision_tree' ? '决策树' : '考前 3 分钟急救卡'}：${c.targetTitle}`,
      `「${c.targetTitle}」已累计 ${c.noteCount} 条错题/避坑备注，建议追加伴生急救卡（仅追加，不覆写用户教材正文）`,
      'content.createTextbookPage', [c.targetId, ...c.noteIds], {
        compressionTargetKind: c.targetKind, compressionTargetId: c.targetId,
        noteIds: c.noteIds, noteCount: c.noteCount, recommendedArtifact: c.recommendedArtifact,
      }, true);
    const guardKind: GardeningRedGuard['assetKind'] = c.targetKind === 'chapter' ? 'chapter' : 'entity';
    if (c.hasUserAuthoredPage) {
      addRed(`red:user_textbook_compress:${c.candidateKey}`, 'user_authored_textbook_protected', guardKind, c.targetId,
        c.targetTitle, 'overwrite_user_authored_textbook', `「${c.targetTitle}」包含用户原创教材正文，严禁覆写原文，仅允许通过待审清单生成伴生急救卡`);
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
    } else {
      addYellow(`yellow:split_concept:${coarse.conceptId}`, 'propose_split_coarse_concept', `拆分粗粒度概念：${coarse.title}`,
        `概念「${coarse.title}」已挂载 ${coarse.linkedQuestionCount} 道题目，建议拆分为更细粒度子概念`,
        evolveGraphCommand, [coarse.conceptId], { linkedQuestionCount: coarse.linkedQuestionCount });
    }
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
