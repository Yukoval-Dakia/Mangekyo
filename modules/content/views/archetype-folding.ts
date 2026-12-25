import type { ArchetypeClusterProjectionWire, FactId } from '@mangekyo/kernel';
import { addSetValue, compareText, getOrInit, indexLatestById, purposeAllowed } from './content-guard.ts';
import { compact, compareRationals, dedupeBy, dedupeStrings, numericAnswerRational } from './parse.ts';

export type ArchetypeFoldingMastery = 'steady' | 'due' | 'weak' | 'unknown';
export type PastWork = {
  readonly attemptId: FactId; readonly attemptRev: number; readonly itemId: string; readonly paperId: FactId;
  readonly occurredAt: string; readonly help: 'independent' | 'assisted' | 'unknown';
};
export type ArchetypeClusterQuestionInput = {
  readonly work?: PastWork;
  readonly verifiedConclusion?: { readonly expected: number | string; readonly unit: string };
  readonly id: FactId; readonly title: string; readonly mastery?: ArchetypeFoldingMastery;
  readonly sourcePaperId?: FactId; readonly sourcePaperTitle?: string; readonly conceptIds?: readonly FactId[];
  readonly attemptId?: FactId; readonly learnerAnswer?: string; readonly conclusion?: string;
  readonly occurredAt?: string; readonly purpose?: readonly string[]; readonly retracted?: boolean;
};
export type ArchetypeClusterArchetypeInput = {
  readonly id: FactId; readonly title: string; readonly conceptIds?: readonly FactId[];
  readonly preserved?: readonly string[]; readonly purpose?: readonly string[]; readonly retracted?: boolean;
};
export type ArchetypeClusterEdgeInput = {
  readonly id?: FactId; readonly kind: 'instance_of' | 'canonical_archetype' | 'variant_of' | 'targets_concept';
  readonly fromId: FactId; readonly toId: FactId; readonly familyId?: string;
  readonly changed?: readonly string[]; readonly preserved?: readonly string[];
  readonly relation?: string; readonly verifiedRelation?: boolean;
  readonly spoilsNext?: boolean | 'unknown' | 'none' | 'former' | 'latter'; readonly retracted?: boolean;
};
export type PastWorkContrastPair = {
  readonly archetypeId: FactId; readonly archetypeTitle: string; readonly edgeId?: FactId;
  readonly leftQuestionId: FactId; readonly leftTitle: string; readonly leftSourcePaperTitle?: string;
  readonly rightQuestionId: FactId; readonly rightTitle: string; readonly rightSourcePaperTitle?: string;
  readonly leftWork: PastWork; readonly rightWork: PastWork;
  readonly preservedInvariants: readonly string[]; readonly changedCondition: string;
  readonly conclusionsDiffer: boolean;
  readonly mode: 'silent_read_only'; readonly generatedVariantCount: 0; readonly requiresTimedQuiz: false;
};
export type ArchetypeClusterMember = {
  readonly id: FactId; readonly title: string; readonly mastery: ArchetypeFoldingMastery;
  readonly via: 'instance_of' | 'variant_of' | 'shared_concept';
  readonly sourcePaperId?: FactId; readonly sourcePaperTitle?: string;
};
export type ArchetypeClusterCard = Omit<ArchetypeClusterProjectionWire['cards'][number], 'archetypeId' | 'coveredQuestionIds' | 'coveredQuestions'> & {
  readonly archetypeId: FactId; readonly coveredQuestionIds: readonly FactId[];
  readonly coveredQuestions: readonly ArchetypeClusterMember[];
  readonly preservedInvariants?: readonly string[]; readonly contrastPairs?: readonly PastWorkContrastPair[];
};
export type FoldArchetypeClustersInput = {
  readonly questions: readonly ArchetypeClusterQuestionInput[]; readonly archetypes?: readonly ArchetypeClusterArchetypeInput[];
  readonly edges: readonly ArchetypeClusterEdgeInput[]; readonly revokedIds?: ReadonlySet<string>;
  readonly requiredPurpose?: string; readonly includeSingletons?: boolean;
};
export type ArchetypeClusterProjection = Omit<ArchetypeClusterProjectionWire, 'cards' | 'standaloneQuestionIds'> & {
  readonly cards: readonly ArchetypeClusterCard[]; readonly standaloneQuestionIds: readonly FactId[];
  readonly contrastPairs?: readonly PastWorkContrastPair[];
};

const cleanTokens = (items: readonly string[] | undefined): string[] => dedupeStrings(items ?? []);

function filterLatestActive<T extends { readonly id: FactId; readonly purpose?: readonly string[]; readonly retracted?: boolean }>(
  items: readonly T[] | undefined, requiredPurpose: string | undefined, extraExcluded: (item: T) => boolean,
) {
  const retractedIds = new Set((items ?? []).filter(i => i.retracted === true).map(i => i.id));
  const active = new Map<FactId, T>();
  const excluded = new Set<FactId>();
  for (const item of indexLatestById(items).values()) {
    if (retractedIds.has(item.id) || extraExcluded(item) || !purposeAllowed(item.purpose, requiredPurpose)) excluded.add(item.id);
    else active.set(item.id, item);
  }
  return { active, excluded };
}

type ClusterBucket = {
  readonly archetypeId: FactId; readonly members: Map<FactId, ArchetypeClusterMember['via']>;
  readonly variationDimensions: Set<string>; readonly preservedInvariants: Set<string>; readonly contrastEdges: ArchetypeClusterEdgeInput[];
};

function distinctConclusions(
  edge: ArchetypeClusterEdgeInput, left: ArchetypeClusterQuestionInput, right: ArchetypeClusterQuestionInput,
) {
  const a = left.verifiedConclusion, b = right.verifiedConclusion;
  if (!edge.verifiedRelation || edge.relation !== 'single_condition' || edge.changed?.length !== 1 ||
      !a?.unit.trim() || a.unit !== b?.unit) return false;
  const x = numericAnswerRational(a.expected), y = numericAnswerRational(b.expected);
  return x !== null && y !== null && compareRationals(x, y) !== 0;
}

function buildContrastPairs(
  bucket: ClusterBucket, title: string,
  activeQuestions: ReadonlyMap<FactId, ArchetypeClusterQuestionInput>, revoked: (id: string) => boolean,
): PastWorkContrastPair[] {
  const pairs = bucket.contrastEdges.flatMap(edge => {
    const changedList = cleanTokens(edge.changed);
    const edgePreserved = cleanTokens(edge.preserved).sort(compareText);
    const [leftQ, rightQ] = [activeQuestions.get(edge.fromId), activeQuestions.get(edge.toId)];
    if (changedList.length !== 1 || !edgePreserved.length || !leftQ || !rightQ || leftQ.id === rightQ.id) return [];
    const [first, second] = compareText(leftQ.id, rightQ.id) <= 0 ? [leftQ, rightQ] : [rightQ, leftQ];
    const changedCondition = changedList[0]!;
    const leftWork = first.work, rightWork = second.work;
    if (!leftWork || !rightWork || ![leftWork, rightWork].every(work =>
      work.attemptId && work.paperId && !revoked(work.attemptId) && !revoked(work.paperId) &&
      work.itemId.trim() && work.attemptRev > 0 &&
      Number.isFinite(Date.parse(work.occurredAt))
    ) || (leftWork.attemptId === rightWork.attemptId && leftWork.itemId === rightWork.itemId)) return [];
    return [{
      archetypeId: bucket.archetypeId, archetypeTitle: title, leftQuestionId: first.id, leftTitle: first.title,
      rightQuestionId: second.id, rightTitle: second.title, preservedInvariants: edgePreserved,
      changedCondition, leftWork, rightWork, conclusionsDiffer: distinctConclusions(edge, first, second),
      mode: 'silent_read_only' as const, generatedVariantCount: 0 as const, requiresTimedQuiz: false as const,
      ...compact({
        edgeId: edge.id, leftSourcePaperTitle: first.sourcePaperTitle, rightSourcePaperTitle: second.sourcePaperTitle,
      }),
    }];
  });
  return dedupeBy(pairs, p => `${p.leftQuestionId}\u0000${p.rightQuestionId}\u0000${p.changedCondition}`, true)
    .sort((a, b) => compareText(a.leftQuestionId, b.leftQuestionId) || compareText(a.rightQuestionId, b.rightQuestionId) || compareText(a.changedCondition, b.changedCondition));
}

/** Callers supply their own question and family keys, independently of directed spoiler rules. */
export function questionFamilyIndex() {
  const parent = new Map<string, string>();
  const familyOf = (id: string): string => {
    while (parent.has(id)) {
      const next = parent.get(id)!;
      const root = parent.get(next) ?? next;
      parent.set(id, root);
      id = root;
    }
    return id;
  };
  const link = (a: string, b: string) => {
    const left = familyOf(a);
    const right = familyOf(b);
    if (left < right) parent.set(right, left);
    if (left > right) parent.set(left, right);
  };
  return { familyOf, link };
}

function activeClusterInputs(input: FoldArchetypeClustersInput) {
  const requiredPurpose = input.requiredPurpose?.trim() || undefined;
  const revoked = (id: string | undefined) => id !== undefined && input.revokedIds?.has(id) === true;
  const questions = filterLatestActive(input.questions, requiredPurpose, q =>
    revoked(q.id) || revoked(q.sourcePaperId));
  const archetypes = filterLatestActive(input.archetypes, requiredPurpose, a => revoked(a.id));
  const retractedEdgeIds = new Set(input.edges.filter(e => e.id !== undefined && e.retracted === true).map(e => e.id!));
  const activeEdges = input.edges.filter(e =>
    e.retracted !== true && (e.id === undefined || !retractedEdgeIds.has(e.id)) && !revoked(e.id) &&
    ![e.fromId, e.toId].some(id => revoked(id) || questions.excluded.has(id) || archetypes.excluded.has(id)));
  return { activeQuestions: questions.active, activeArchetypes: archetypes.active, activeEdges, revoked };
}

function variantGraph(activeEdges: readonly ArchetypeClusterEdgeInput[]) {
  const variantEdges = activeEdges.filter(edge => edge.kind === 'variant_of' && edge.fromId !== edge.toId);
  const families = questionFamilyIndex();
  const adjacency = new Map<string, Set<string>>();
  const link = (left: string, right: string) => {
    families.link(left, right);
    addSetValue(adjacency, left, right);
    addSetValue(adjacency, right, left);
  };
  for (const edge of variantEdges) {
    const [fk, tk] = [`q:${edge.fromId}`, `q:${edge.toId}`];
    link(fk, tk);
    const family = edge.familyId?.trim();
    if (family) {
      link(fk, `f:${family}`);
      link(tk, `f:${family}`);
    }
  }
  const components = Map.groupBy(variantEdges, edge => families.familyOf(`q:${edge.fromId}`));
  return { adjacency, components };
}

// Conflicting owners stay ambiguous, even when the same owner is seen again.
function uniqueOwner<T>(previous: T | null | undefined, incoming: T | null) {
  return previous === undefined || previous === incoming ? incoming : null;
}

function propagateNearest(adjacency: ReadonlyMap<string, Set<string>>, nearest: Map<string, FactId | null>) {
  for (let frontier = nearest; frontier.size; ) {
    const next = new Map<string, FactId | null>();
    for (const [node, owner] of frontier) {
      for (const neighbor of adjacency.get(node)!) {
        if (!nearest.has(neighbor)) next.set(neighbor, uniqueOwner(next.get(neighbor), owner));
      }
    }
    for (const [node, owner] of next) nearest.set(node, owner);
    frontier = next;
  }
}

/** Pure data projection that folds school-paper questions into traceable archetype cluster cards. */
export function foldArchetypeClusters(input: FoldArchetypeClustersInput): ArchetypeClusterProjection {
  const { activeQuestions, activeArchetypes, activeEdges, revoked } = activeClusterInputs(input);
  const buckets = new Map<FactId, ClusterBucket>();
  const ensureBucket = (archetypeId: FactId): ClusterBucket => getOrInit(buckets, archetypeId, () => ({
    archetypeId, members: new Map(), variationDimensions: new Set(),
    preservedInvariants: new Set(cleanTokens(activeArchetypes.get(archetypeId)?.preserved)), contrastEdges: [],
  }));
  const memberships = new Map<FactId, Set<FactId>>();
  const addMember = (bucket: ClusterBucket, questionId: FactId, via: ArchetypeClusterMember['via']) => {
    // Process direct instances before variants, then shared concepts. First match wins within a bucket.
    if (bucket.members.has(questionId)) return;
    addSetValue(memberships, questionId, bucket.archetypeId);
    bucket.members.set(questionId, via);
  };
  const collectEdgeMeta = (bucket: ClusterBucket, edge: ArchetypeClusterEdgeInput) => {
    for (const dim of cleanTokens(edge.changed)) bucket.variationDimensions.add(dim);
    for (const inv of cleanTokens(edge.preserved)) bucket.preservedInvariants.add(inv);
    if (edge.kind === 'variant_of') bucket.contrastEdges.push(edge);
  };
  for (const archetypeId of activeArchetypes.keys()) ensureBucket(archetypeId);
  for (const edge of activeEdges) {
    if ((edge.kind !== 'instance_of' && edge.kind !== 'canonical_archetype') || !activeQuestions.has(edge.fromId)) continue;
    const bucket = ensureBucket(edge.toId);
    collectEdgeMeta(bucket, edge);
    addMember(bucket, edge.fromId, 'instance_of');
    if (activeQuestions.has(edge.toId)) addMember(bucket, edge.toId, 'instance_of');
  }

  const { adjacency, components } = variantGraph(activeEdges);
  for (const root of [...components.keys()].sort(compareText)) assignVariants(components.get(root)!);
  function assignVariants(edges: readonly ArchetypeClusterEdgeInput[]) {
    const ids = new Set(edges.flatMap(edge => [edge.fromId, edge.toId]));
    const compQuestions = [...ids].filter(id => activeQuestions.has(id)).sort(compareText);
    if (!compQuestions.length) return;
    const touched = new Set<FactId>();
    const nearest = new Map<string, FactId | null>();
    for (const id of ids) {
      const direct = memberships.get(id);
      if (buckets.has(id)) touched.add(id);
      for (const archId of direct ?? []) touched.add(archId);
      if (direct?.size === 1) nearest.set(`q:${id}`, direct.values().next().value!);
      else if (!direct && buckets.has(id)) nearest.set(`q:${id}`, id);
    }
    if (touched.size <= 1) {
      if (touched.size === 0 && compQuestions.length < 2) return;
      const bucket = ensureBucket(touched.values().next().value ?? compQuestions[0]!);
      for (const qId of compQuestions) addMember(bucket, qId, 'variant_of');
      for (const edge of edges) collectEdgeMeta(bucket, edge);
      return;
    }
    propagateNearest(adjacency, nearest);
    for (const qId of compQuestions) {
      const owner = nearest.get(`q:${qId}`);
      if (owner != null && !memberships.has(qId)) addMember(ensureBucket(owner), qId, 'variant_of');
    }
    for (const edge of edges) {
      for (const id of new Set([edge.fromId, ...(memberships.get(edge.fromId) ?? [])])) {
        const bucket = buckets.get(id);
        if (bucket && (edge.toId === id || bucket.members.has(edge.toId))) collectEdgeMeta(bucket, edge);
      }
    }
  }

  assignSharedConcepts();
  function assignSharedConcepts() {
    const conceptsByNode = new Map<FactId, Set<FactId>>();
    for (const node of [...activeQuestions.values(), ...activeArchetypes.values()]) {
      for (const cId of node.conceptIds ?? []) if (!revoked(cId)) addSetValue(conceptsByNode, node.id, cId);
    }
    for (const edge of activeEdges) if (edge.kind === 'targets_concept') addSetValue(conceptsByNode, edge.fromId, edge.toId);
    // Freeze ownership before assigning residual questions. Null means multiple families share a concept.
    const owner = new Map<FactId, ClusterBucket | null>();
    for (const bucket of buckets.values()) {
      for (const id of [bucket.archetypeId, ...bucket.members.keys()]) {
        for (const concept of conceptsByNode.get(id) ?? []) owner.set(concept, uniqueOwner(owner.get(concept), bucket));
      }
    }
    for (const [qId, concepts] of conceptsByNode) {
      if (memberships.has(qId) || !activeQuestions.has(qId)) continue;
      let candidate: ClusterBucket | null | undefined;
      for (const concept of concepts) {
        const match = owner.get(concept);
        if (match !== undefined) candidate = uniqueOwner(candidate, match);
        if (candidate === null) break;
      }
      if (candidate) addMember(candidate, qId, 'shared_concept');
    }
  }

  const cards: ArchetypeClusterCard[] = [];
  const allContrastPairs: PastWorkContrastPair[] = [];
  for (const bucket of buckets.values()) {
    const coveredQuestionIds = [...bucket.members.keys()].sort(compareText);
    const coveredQuestionCount = coveredQuestionIds.length;
    if (!coveredQuestionCount || (input.includeSingletons === false && coveredQuestionCount <= 1)) continue;
    const coveredQuestions: ArchetypeClusterMember[] = coveredQuestionIds.map(qId => {
      const q = activeQuestions.get(qId)!;
      return { id: q.id, title: q.title, mastery: q.mastery ?? 'unknown', via: bucket.members.get(qId)!, ...compact({ sourcePaperId: q.sourcePaperId, sourcePaperTitle: q.sourcePaperTitle }) };
    });
    const title = activeArchetypes.get(bucket.archetypeId)?.title ??
      activeQuestions.get(bucket.archetypeId)?.title ?? coveredQuestions[0]!.title;
    const preservedInvariants = [...bucket.preservedInvariants].sort(compareText);
    const contrastPairs = buildContrastPairs(bucket, title, activeQuestions, revoked);
    allContrastPairs.push(...contrastPairs);
    cards.push({
      archetypeId: bucket.archetypeId, title, coveredQuestionCount, coveredQuestionIds, coveredQuestions,
      variationDimensions: [...bucket.variationDimensions].sort(compareText),
      unmasteredCount: coveredQuestions.filter(m => m.mastery !== 'steady').length,
      coverageLabel: `学透此母题覆盖 ${coveredQuestionCount} 道原卷题`,
      ...compact({ preservedInvariants: preservedInvariants.length ? preservedInvariants : undefined, contrastPairs: contrastPairs.length ? contrastPairs : undefined }),
    });
  }
  cards.sort((l, r) => r.unmasteredCount - l.unmasteredCount || r.coveredQuestionCount - l.coveredQuestionCount || compareText(l.archetypeId, r.archetypeId));
  allContrastPairs.sort((a, b) => compareText(a.archetypeId, b.archetypeId) || compareText(a.leftQuestionId, b.leftQuestionId) || compareText(a.rightQuestionId, b.rightQuestionId));
  const coveredSet = new Set<FactId>(cards.flatMap(c => c.coveredQuestionIds));
  return {
    cards, standaloneQuestionIds: [...activeQuestions.keys()].filter(id => !coveredSet.has(id)).sort(compareText),
    ...compact({ contrastPairs: allContrastPairs.length ? allContrastPairs : undefined }),
  };
}

/** Direct silent past-work contrast projection (zero generated variants, zero forced quiz). */
export const projectPastWorkContrastPairs = (input: FoldArchetypeClustersInput): readonly PastWorkContrastPair[] =>
  foldArchetypeClusters(input).contrastPairs ?? [];
