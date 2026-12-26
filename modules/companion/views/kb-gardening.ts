import type {
  FactId, KbDanglingReferenceWire, KbEntropyRadarWire, KbGardeningDuplicateTargetIdsWire,
  KbGardeningPlanWire, KbStaleUnusedDraftWire, Revision,
} from '@mangekyo/kernel';
import { normalizeKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import { knowledgeEdgeLabels, type KnowledgeEdgeKind } from '@mangekyo/module-content/views/knowledge-edge';
import {
  addSetValue, compareText, entityRedirectTarget, getOrInit, indexLatestById, parseIsoMs, parseOptionalIsoMs, purposeAllowed, pushMapValue,
} from '@mangekyo/module-content/views/content-guard';
import {
  findDuplicateEntityCandidates, followEntityRedirect, sameDiscipline,
  type DuplicateEntityCandidate, type ResolvableEntityInput,
} from '@mangekyo/module-content/views/entity-resolver';
import { evolveGraphCommand } from '@mangekyo/module-content/views/graph-evolution';

export type KbSemanticVerdict = 'equivalent' | 'distinct' | 'opposite';
export type KbSemanticDuplicateInput = {
  readonly leftId: FactId;
  readonly rightId: FactId;
  readonly verdict: KbSemanticVerdict;
  readonly rationale: string;
  readonly evidenceIds: readonly FactId[];
  readonly confidence?: number;
};
export type KbRichBlockKind = 'formula' | 'table' | 'list' | 'citation' | 'mkx';
export type KbOrphanTextbookPage = {
  readonly pageId: FactId;
  readonly rev?: Revision;
  readonly title: string;
  readonly sticky: boolean;
  readonly hasUserAuthoredContent: boolean;
  readonly richKinds: readonly KbRichBlockKind[];
};
export type KbUnattributedQuestion = {
  readonly questionId: FactId;
  readonly rev?: Revision;
  readonly title: string;
  readonly unclustered: boolean;
  readonly sticky: boolean;
};
export type SemanticGardeningFamily =
  | 'concept_alias_merge'
  | 'question_misconception_link'
  | 'orphan_page_explains'
  | 'block_addresses_pitfall'
  | 'question_targets_concept'
  | 'withdraw_erroneous_edge';
export type SemanticGardeningCandidate = {
  readonly proposalKey: string;
  readonly family: SemanticGardeningFamily;
  readonly targetId: FactId;
  readonly targetRev: number;
  readonly secondaryId?: FactId;
  readonly secondaryRev?: number;
  readonly blockId?: string;
  readonly alias?: string;
  readonly edgeKind?: 'explains' | 'addresses_pitfall' | 'targets_concept' | 'related_to';
  readonly rationale: string;
  readonly evidenceIds: readonly FactId[];
  readonly historicalRefs?: readonly FactId[];
  readonly mutatesExistingEdge?: boolean;
  readonly isSemanticMerge?: boolean;
  readonly targetSticky?: boolean;
  readonly targetLearnerAuthored?: boolean;
  readonly reversibleDraft?: boolean;
  readonly disputed?: boolean;
};
export type PlannedSemanticGardeningAction = {
  readonly proposalKey: string;
  readonly family: SemanticGardeningFamily;
  readonly tier: 'green' | 'yellow' | 'red';
  readonly targetId: FactId;
  readonly targetRev: number;
  readonly secondaryId?: FactId;
  readonly blockId?: string;
  readonly alias?: string;
  readonly edgeKind?: 'explains' | 'addresses_pitfall' | 'targets_concept' | 'related_to';
  readonly rationale: string;
  readonly evidenceIds: readonly FactId[];
  readonly historicalRefs: readonly FactId[];
  readonly requiresApproval: boolean;
  readonly reversible: boolean;
  readonly undo_token?: string;
  readonly blockedRule?: GardeningRedRule;
};
export type SemanticGardeningBatchPlan = {
  readonly greenL1: readonly PlannedSemanticGardeningAction[];
  readonly yellowL2: readonly PlannedSemanticGardeningAction[];
  readonly redBlocked: readonly PlannedSemanticGardeningAction[];
  readonly suppressedKeys: readonly string[];
};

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
  readonly richKinds?: readonly KbRichBlockKind[];
};
export type KbQuestionInput = KbAsset & {
  readonly status?: 'draft' | 'active'; readonly attemptCount?: number; readonly unclustered?: boolean;
};
export type KbEdgeInput = {
  readonly id: FactId; readonly kind: string; readonly fromId: FactId; readonly toId: FactId;
  readonly sticky?: boolean; readonly purpose?: readonly string[]; readonly verified?: boolean;
  readonly blockEndpoints?: readonly ('fromId' | 'toId')[];
};
export type KbMistakeNoteInput<Id extends string = FactId> = {
  readonly id: Id; readonly targetId: Id; readonly targetKind: 'chapter' | 'concept';
  readonly targetTitle?: string; readonly summary: string; readonly createdAt?: string;
  readonly sticky?: boolean; readonly purpose?: readonly string[];
};
export type KbGardeningThresholds = {
  readonly duplicateMinScore?: number; readonly staleDraftDays?: number;
  readonly compressionMinNotes?: number; readonly coarseConceptMinQuestions?: number;
};
export type KbGardeningSnapshot = {
  readonly nowIso: string; readonly requiredPurpose?: string; readonly revokedIds?: ReadonlySet<FactId>;
  readonly entities?: readonly KbEntityAssetInput[]; readonly textbookPages?: readonly KbTextbookPageInput[];
  readonly questions?: readonly KbQuestionInput[]; readonly edges?: readonly KbEdgeInput[];
  readonly knownLiveIds?: ReadonlySet<FactId>; readonly mistakeNotes?: readonly KbMistakeNoteInput[];
  readonly confirmedMissingIds?: ReadonlySet<FactId>;
  /** 园艺投影之外的目标只能人工确认清理，不据此自动退休边。 */
  readonly unindexed?: ReadonlySet<FactId>;
  readonly heldIds?: ReadonlySet<string>;
  readonly referenceVersions?: ReadonlyMap<FactId, string>;
  readonly thresholds?: KbGardeningThresholds;
  readonly semanticDuplicates?: readonly KbSemanticDuplicateInput[];
  readonly suppressedKeys?: ReadonlySet<string>;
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
  readonly orphanTextbookPages?: readonly KbOrphanTextbookPage[];
  readonly unattributedQuestions?: readonly KbUnattributedQuestion[];
};
export type GardeningGreenActionKind =
  | 'repoint_redirected_reference' | 'archive_stale_unused_draft'
  | 'strategic_bypass'
  | 'normalize_equivalent_alias' | 'retire_invalid_edge';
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
    readonly crystalId?: FactId;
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
    readonly referenceAction?: 'keep' | 'withdraw';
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
  const labels = gardeningLabels(snapshot);
  return { requiredPurpose, entityById, pageById, questionById, edgeById, isRevoked, resolveRedirect, visible, allowed, labels };
}

const entityKinds = { concept: '概念', method: '方法', archetype: '题型' };

/** 待审建议和历史回执共用当前授权投影。编号只用于定位，不作为标题回退。 */
export function gardeningLabels(snapshot: KbGardeningSnapshot) {
  const names = new Map<FactId, string>();
  const groups = new Map<string, FactId[]>();
  const add = (item: { id: FactId; purpose?: readonly string[] }, kind: string, raw: string) => {
    if (!purposeAllowed(item.purpose, snapshot.requiredPurpose) || snapshot.revokedIds?.has(item.id) ||
        snapshot.heldIds?.has(item.id)) return;
    const title = raw.trim();
    const name = !title || title === item.id ? kind : `${kind}「${title}」`;
    pushMapValue(groups, name, item.id);
  };
  for (const e of snapshot.entities ?? []) if (!e.revoked) add(e, entityKinds[e.kind], e.canonicalName);
  for (const q of snapshot.questions ?? []) add(q, '题目', q.title);
  for (const p of snapshot.textbookPages ?? []) if (p.status !== 'archived') add(p, '教材页', p.title);
  for (const [name, ids] of groups) {
    ids.sort(compareText).forEach((id, i) => names.set(id, ids.length > 1 ? `${name}（同名第 ${i + 1} 项）` : name));
  }
  const name = (id: FactId) => names.get(id) ?? '关联资料';
  const relation = (kind: string) => Object.hasOwn(knowledgeEdgeLabels, kind)
    ? knowledgeEdgeLabels[kind as KnowledgeEdgeKind] : '关联';
  const link = (edge: KbEdgeInput, field: 'fromId' | 'toId') => field === 'toId'
    ? `${name(edge.fromId)}的「${relation(edge.kind)}」链接` : `指向${name(edge.toId)}的「${relation(edge.kind)}」链接`;
  return { name, link };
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

  // ADR-0048: never infer semantic equivalence from literal 0.72 title/n-gram similarity.
  // Deterministic detection admits exact normalized name/alias collisions only; non-literal
  // equivalence requires explicit agent semantic verdicts backed by opened evidence.
  const semanticRejects = new Set<string>();
  const semanticPairs = new Map<string, KbSemanticDuplicateInput>();
  const pairOf = (a: FactId, b: FactId) => (compareText(a, b) <= 0 ? `${a}::${b}` : `${b}::${a}`);
  for (const item of snapshot.semanticDuplicates ?? []) {
    if (item.leftId === item.rightId) continue;
    const key = pairOf(item.leftId, item.rightId);
    if (item.verdict === 'equivalent') {
      if (item.evidenceIds.length > 0 && item.rationale.trim()) semanticPairs.set(key, item);
    } else {
      semanticRejects.add(key);
    }
  }
  const exactOnly = findDuplicateEntityCandidates(snapshot.entities ?? [], {
    minScore: 1,
    ...(requiredPurpose !== undefined ? { requiredPurpose } : {}),
    ...(snapshot.revokedIds !== undefined ? { revokedIds: snapshot.revokedIds } : {}),
  }).filter(dup => dup.lexicalScore === 1 && !semanticRejects.has(dup.pairKey));
  const duplicateByPair = new Map<string, DuplicateEntityCandidate>(exactOnly.map(d => [d.pairKey, d]));
  for (const [pairKey, sem] of semanticPairs) {
    if (semanticRejects.has(pairKey) || duplicateByPair.has(pairKey)) continue;
    const rawL = entityById.get(sem.leftId);
    const rawR = entityById.get(sem.rightId);
    if (!rawL || !rawR || rawL.kind !== rawR.kind || !sameDiscipline(rawL, rawR)) continue;
    if (entityRedirectTarget(rawL) !== null || entityRedirectTarget(rawR) !== null) continue;
    if (!visible(rawL) || !visible(rawR)) continue;
    const [left, right] = compareText(rawL.id, rawR.id) <= 0 ? [rawL, rawR] : [rawR, rawL];
    const prio = (right.referenceCount ?? 0) - (left.referenceCount ?? 0) ||
      (right.aliases?.length ?? 0) - (left.aliases?.length ?? 0) || compareText(left.id, right.id);
    const [keep, merge] = prio <= 0 ? [left, right] : [right, left];
    const sources = [...new Set([left.sourceKind?.trim(), right.sourceKind?.trim()].filter(Boolean) as string[])]
      .sort(compareText);
    const score = typeof sem.confidence === 'number' && Number.isFinite(sem.confidence)
      ? Math.max(0.5, Math.min(1, sem.confidence))
      : 0.9;
    duplicateByPair.set(pairKey, {
      pairKey, kind: left.kind, leftId: left.id, rightId: right.id,
      leftName: left.canonicalName, rightName: right.canonicalName,
      recommendedKeepId: keep.id, recommendedMergeId: merge.id,
      score, lexicalScore: 0, embeddingScore: null, crossSource: sources.length > 1, sources,
      reasons: [`语义等价核验（${sem.evidenceIds.length} 份依据）：${sem.rationale.trim().slice(0, 200)}`],
    });
  }
  const duplicateConcepts = [...duplicateByPair.values()]
    .sort((l, r) => r.score - l.score || compareText(l.pairKey, r.pairKey));

  const verified = new Map<string, FactId>();
  const replaceable: KbEdgeInput[] = [];
  const referenced = new Set<FactId>();
  const authoredConcepts = new Set<FactId>();
  const danglingById = new Map<string, KbDanglingReference>();
  const inspectRef = (
    holderKind: KbDanglingReference['holderKind'], holderId: FactId, holderTitle: string,
    field: KbDanglingReference['field'], targetId: FactId, sticky: boolean, hasUserAuthoredContent = false,
  ) => {
    const path = `${holderKind}:${holderId}:${field}:${targetId}`;
    const versions = snapshot.referenceVersions;
    if (danglingById.has(path)) return;
    const put = (reason: KbDanglingReferenceReason, redirect?: Pick<KbDanglingReference, 'resolvedTargetId' | 'redirectChain'>) => {
      const trace = redirect?.redirectChain ?? [targetId];
      const revisions = trace.map(id => versions?.get(id) ?? 'absent').join(':');
      const id = versions ? `${path}:${versions.get(holderId)}:${revisions}` : path;
      danglingById.set(path, {
        id, holderKind, holderId, field, targetId, reason, sticky, holderTitle, ...redirect,
        ...(hasUserAuthoredContent ? { hasUserAuthoredContent: true } : {}),
      });
    };
    if (isRevoked(targetId)) { put('revoked'); return; }
    const targetEntity = entityById.get(targetId);
    if (targetEntity && entityRedirectTarget(targetEntity) !== null) {
      const { resolved, anyRevoked, allAuthorized } = resolveRedirect(targetId);
      // 循环、异类或无法核实的重定向都不能证明当前端点不存在。
      const end = resolved.missingTargetId;
      if (end && snapshot.unindexed?.has(end) && !resolved.redirectChain.some(isRevoked) &&
          (snapshot.confirmedMissingIds?.has(end) || isRevoked(end))) {
        put(isRevoked(end) ? 'revoked' : 'missing', { redirectChain: [...resolved.redirectChain, end] });
      } else if (anyRevoked && !resolved.cycleDetected && !resolved.kindMismatch) {
        const path = [...resolved.redirectChain, ...(resolved.finalId ? [resolved.finalId] : [])];
        const index = path.findIndex(isRevoked);
        if (index >= 0) put('revoked', { redirectChain: path.slice(0, index + 1) });
      }
      else if (allAuthorized && resolved.finalId !== null)
        put('redirected_entity', { resolvedTargetId: resolved.finalId, redirectChain: resolved.redirectChain });
      return;
    }
    if (!targetEntity && !pageById.has(targetId) && !questionById.has(targetId) && !edgeById.has(targetId) &&
        !snapshot.knownLiveIds?.has(targetId) && snapshot.confirmedMissingIds?.has(targetId)) put('missing');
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
    for (const field of ['fromId', 'toId'] as const)
      inspectRef('edge', edge.id, ctx.labels.link(edge, field), field, edge[field], edge.sticky === true);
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
    const inspected = new Set<FactId>();
    for (const field of ['referencedIds', 'conceptIds'] as const) {
      for (const id of item[field] ?? []) {
        referenced.add(id);
        if (field === 'conceptIds' && hasUserAuthoredContent) authoredConcepts.add(id);
        if (!readable) continue;
        if (assetKind === 'question' && field === 'conceptIds') recordConceptQuestion(id, item.id);
        if (inspected.has(id)) continue;
        inspected.add(id);
        inspectRef(assetKind, item.id, ctx.labels.name(item.id), field, id, item.sticky === true, hasUserAuthoredContent);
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
  const orphanTextbookPages: KbOrphanTextbookPage[] = [];
  for (const page of pageById.values()) {
    if (!visible(page) || page.status === 'archived') continue;
    const liveConcepts = (page.conceptIds ?? []).filter(cid => !isRevoked(cid));
    if (liveConcepts.length > 0) continue;
    orphanTextbookPages.push({
      pageId: page.id, ...(page.rev !== undefined ? { rev: page.rev } : {}), title: page.title,
      sticky: page.sticky === true, hasUserAuthoredContent: authored(page),
      richKinds: page.richKinds ?? [],
    });
  }
  orphanTextbookPages.sort((l, r) => compareText(l.pageId, r.pageId));
  const unattributedQuestions: KbUnattributedQuestion[] = [];
  for (const q of questionById.values()) {
    if (!visible(q)) continue;
    const liveConcepts = (q.conceptIds ?? []).filter(cid => !isRevoked(cid));
    if (liveConcepts.length > 0 && q.unclustered !== true) continue;
    unattributedQuestions.push({
      questionId: q.id, ...(q.rev !== undefined ? { rev: q.rev } : {}), title: q.title,
      unclustered: q.unclustered === true, sticky: q.sticky === true,
    });
  }
  unattributedQuestions.sort((l, r) => compareText(l.questionId, r.questionId));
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
    ...(orphanTextbookPages.length ? { orphanTextbookPages } : {}),
    ...(unattributedQuestions.length ? { unattributedQuestions } : {}),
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

const greenActions = (green: GardeningGreenAction[]) => (
  actionId: string, actionKind: GardeningGreenActionKind, targetKind: GardeningGreenAction['targetKind'],
  targetId: FactId, title: string, reason: string, undoKey: string, preview: GardeningGreenAction['preview'], suggestedCommand: string,
) => green.push({
  actionId, tier: 'green', actionKind, targetKind, targetId, title, reason, reversible: true,
  undo_token: `undo:kb-garden:${actionKind}:${undoKey}`, preview, suggestedCommand,
});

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

  const suppressed = snapshot.suppressedKeys;
  radar.duplicateConcepts.forEach(function planMerge(dup) {
    const proposalId = `yellow:merge:${dup.pairKey}`;
    if (suppressed?.has(proposalId) || suppressed?.has(dup.pairKey)) return;
    const keepEntity = ctx.entityById.get(dup.recommendedKeepId)!;
    const mergeEntity = ctx.entityById.get(dup.recommendedMergeId)!;
    if (mergeEntity.purpose && keepEntity.purpose &&
        (mergeEntity.purpose.some(p => !purposeAllowed(keepEntity.purpose, p)) ||
         keepEntity.purpose.some(p => !purposeAllowed(mergeEntity.purpose, p)))) return;
    const [mergeName, keepName] = [ctx.labels.name(mergeEntity.id), ctx.labels.name(keepEntity.id)];
    if (mergeEntity.sticky === true) {
      addRed(`red:sticky_merge:${dup.pairKey}`, 'sticky_protected', 'entity', dup.recommendedMergeId, mergeName,
        'merge_duplicate_concepts', `重复概念候选「${mergeName}」已设置 sticky 保护，严禁自动或批量合出`);
      return;
    }
    const isSemanticOnly = dup.lexicalScore === 0;
    if (
      !isSemanticOnly &&
      exactlyEquivalent(mergeEntity, keepEntity) &&
      mergeEntity.learnerAuthored === false &&
      keepEntity.learnerAuthored !== true
    ) {
      const addAlias = keepEntity.sticky !== true && keepEntity.learnerAuthored === false;
      addGreen(`green:alias:${dup.pairKey}`, 'normalize_equivalent_alias', 'entity', dup.recommendedMergeId,
        addAlias ? '归并等价名称并补入别名' : '归并等价名称',
        '两个概念的名称规范化后完全等价，已静默归并为同一概念（可 7 天内撤销）',
        dup.pairKey, { keepId: dup.recommendedKeepId, alias: mergeEntity.canonicalName, addAlias }, 'content.normalizeEquivalentEntity');
      return;
    }
    const protection = keepEntity.sticky === true ? '（保留侧已置顶保护）' : '';
    const targetIds: KbGardeningDuplicateTargetIds = [dup.recommendedMergeId, dup.recommendedKeepId];
    const summary = isSemanticOnly
      ? `两项经过等价核验。合并后，原有引用将指向${keepName}${protection}。`
      : `两项的名称或别名相同。合并后，原有引用将指向${keepName}${protection}。`;
    addYellow(proposalId, 'merge_duplicate_concepts', `将${mergeName}并入${keepName}`,
      summary, evolveGraphCommand, targetIds, {
        keepEntityId: dup.recommendedKeepId, mergeEntityId: dup.recommendedMergeId,
        keepEntityName: keepName, mergeEntityName: mergeName,
        similarityScore: dup.score, crossSource: dup.crossSource, sources: dup.sources,
      });
  });

  const plannedEdges = new Set<FactId>();
  radar.danglingReferences.forEach(function planReference(f) {
    const title = f.holderTitle ?? '引用资料';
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
    const edge = f.holderKind === 'edge' ? ctx.edgeById.get(f.holderId) : undefined;
    if (plannedEdges.has(f.holderId) || snapshot.heldIds?.has(f.holderId)) return;
    const endpoint = f.redirectChain?.at(-1) ?? f.targetId;
    const peer = f.field === 'toId' ? edge?.fromId : edge?.toId;
    const version = peer && snapshot.referenceVersions ? `:peer:${peer}:${snapshot.referenceVersions.get(peer) ?? 'absent'}` : '';
    if (edge && f.reason === 'revoked' && !snapshot.unindexed?.has(endpoint)) {
      // 只允许直接端点且有内容行可复核。辅助来源和中间跳失权不能证明直接目标已失效。
      if (f.redirectChain || snapshot.heldIds?.has(endpoint) ||
          !(ctx.entityById.has(endpoint) || ctx.questionById.has(endpoint) || ctx.pageById.has(endpoint))) return;
      plannedEdges.add(edge.id);
      addGreen(`green:retire_edge:${f.id}${version}`, 'retire_invalid_edge', 'edge', f.holderId, `移除${title}`,
        '链接的一端已无权访问。只移除这条链接，保留原文。',
        f.id, { goneTargetId: f.targetId, reasonCode: 'revoked' }, 'content.withdrawKnowledgeEdge');
    } else if (f.reason === 'redirected_entity' && f.resolvedTargetId !== undefined) {
      // 题目与教材投影的 conceptIds 可能来自同一条边，只有边本身支持可逆改指。
      if (!edge || !ctx.visible(edge) || peer === f.resolvedTargetId || !peer || ctx.isRevoked(peer) ||
          snapshot.confirmedMissingIds?.has(peer) || (f.field !== 'fromId' && f.field !== 'toId') ||
          edge.blockEndpoints?.includes(f.field)) return;
      plannedEdges.add(edge.id);
      const destination = `${f.resolvedTargetId}:${snapshot.referenceVersions?.get(f.resolvedTargetId) ?? ''}`;
      addGreen(`green:repoint:${f.id}:${destination}${version}`, 'repoint_redirected_reference', 'edge', f.holderId, `更新${title}`,
        `合并后，将把${ctx.labels.name(f.targetId)}换为${ctx.labels.name(f.resolvedTargetId)}，保留原文。`,
        `${f.holderKind}:${f.holderId}:${f.field}:${f.targetId}->${f.resolvedTargetId}`,
        { fromTargetId: f.targetId, toTargetId: f.resolvedTargetId, ...(f.redirectChain ? { redirectChain: f.redirectChain } : {}) },
        'content.repointReference');
    } else {
      if (edge && !ctx.visible(edge)) return;
      if (edge) plannedEdges.add(edge.id);
      const state = f.reason === 'revoked' ? '当前无权访问引用目标' : '找不到引用目标';
      const impact = edge ? '确认后只移除这条链接，保留两端内容。' : '原文和引用都会保留，仅记录你的决定，不再提醒。';
      addYellow(`yellow:dangling:${f.id}`, 'cleanup_dangling_reference', edge ? title : `${title}的引用`,
        `${f.redirectChain ? '合并后，' : ''}${state}。${impact}`, 'content.cleanupReference', [f.holderId, f.targetId],
        { danglingReferenceId: f.id, danglingReason: f.reason, referenceAction: edge ? 'withdraw' : 'keep' });
    }
  });

  for (const edge of replaceable) {
    const supersededBy = verified.get(edgeKey(edge));
    if (!supersededBy || plannedEdges.has(edge.id)) continue;
    addGreen(`green:supersede_edge:${edge.id}`, 'retire_invalid_edge', 'edge', edge.id, '用更新的实证关系替代旧关系',
      '同一对概念之间已有更强的实证边，旧边已标为被替代并保留历史（可 7 天内撤销）',
      edge.id, { supersededBy, reasonCode: 'superseded' }, 'content.withdrawKnowledgeEdge');
  }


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

/**
 * Gate Wave C semantic gardening candidates into strict L1 / L2 / Red tiers:
 * - Existing edge mutations/withdrawals, semantic merges, and sticky/disputed changes stay L2 pending.
 * - Only uncontroversial, evidence-backed, reversible draft-only actions qualify for L1 with undo_token.
 * - Rejected, withdrawn, or already-pending same-revision keys are suppressed while preserving historical refs.
 */
export function planSemanticGardeningProposals(input: {
  readonly candidates: readonly SemanticGardeningCandidate[];
  readonly rejectedKeys?: ReadonlySet<string>;
  readonly withdrawnKeys?: ReadonlySet<string>;
  readonly pendingSameRevKeys?: ReadonlySet<string>;
}): SemanticGardeningBatchPlan {
  const greenL1: PlannedSemanticGardeningAction[] = [];
  const yellowL2: PlannedSemanticGardeningAction[] = [];
  const redBlocked: PlannedSemanticGardeningAction[] = [];
  const suppressedKeys: string[] = [];
  const seen = new Set<string>();

  for (const item of input.candidates) {
    const revKey = `${item.family}:${item.targetId}@${item.targetRev}`;
    const isSuppressed = seen.has(item.proposalKey) ||
      input.rejectedKeys?.has(item.proposalKey) || input.rejectedKeys?.has(revKey) ||
      input.withdrawnKeys?.has(item.proposalKey) || input.withdrawnKeys?.has(revKey) ||
      input.pendingSameRevKeys?.has(item.proposalKey) || input.pendingSameRevKeys?.has(revKey);
    if (isSuppressed) {
      suppressedKeys.push(item.proposalKey);
      continue;
    }
    seen.add(item.proposalKey);
    if (!item.evidenceIds.length || !item.rationale.trim()) {
      suppressedKeys.push(item.proposalKey);
      continue;
    }
    const historicalRefs = [...new Set([
      ...(item.historicalRefs ?? []),
      item.targetId,
      ...(item.secondaryId ? [item.secondaryId] : []),
    ])];
    const base = {
      proposalKey: item.proposalKey,
      family: item.family,
      targetId: item.targetId,
      targetRev: item.targetRev,
      ...(item.secondaryId ? { secondaryId: item.secondaryId } : {}),
      ...(item.blockId ? { blockId: item.blockId } : {}),
      ...(item.alias ? { alias: item.alias } : {}),
      ...(item.edgeKind ? { edgeKind: item.edgeKind } : {}),
      rationale: item.rationale.trim().slice(0, 400),
      evidenceIds: [...new Set(item.evidenceIds)],
      historicalRefs,
    };
    const isSemanticMerge = item.isSemanticMerge === true ||
      (item.family === 'concept_alias_merge' && Boolean(item.secondaryId) && !item.alias);
    if (item.targetSticky === true && (isSemanticMerge || item.family === 'withdraw_erroneous_edge')) {
      redBlocked.push({
        ...base, tier: 'red', requiresApproval: true, reversible: false, blockedRule: 'sticky_protected',
      });
      continue;
    }
    const mustYellowL2 =
      isSemanticMerge ||
      item.family === 'withdraw_erroneous_edge' ||
      item.mutatesExistingEdge === true ||
      item.targetSticky === true ||
      item.targetLearnerAuthored === true ||
      item.disputed === true ||
      item.reversibleDraft !== true;
    if (mustYellowL2) {
      yellowL2.push({ ...base, tier: 'yellow', requiresApproval: true, reversible: true });
      continue;
    }
    greenL1.push({
      ...base, tier: 'green', requiresApproval: false, reversible: true,
      undo_token: `undo:semantic-garden:${item.family}:${item.targetId}@${item.targetRev}:${item.proposalKey}`,
    });
  }
  return { greenL1, yellowL2, redBlocked, suppressedKeys };
}
