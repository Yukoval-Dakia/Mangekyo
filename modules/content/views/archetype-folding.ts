import type { ArchetypeClusterProjectionWire, FactId } from '@mangekyo/kernel';
import { addSetValue, compareText, getOrInit, indexLatestById, purposeAllowed, pushMapValue } from './content-guard.ts';
import { compact, dedupeBy, dedupeStrings } from './parse.ts';

export type ArchetypeFoldingMastery = 'steady' | 'due' | 'weak' | 'unknown';
export type ArchetypeClusterQuestionInput = {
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
  readonly relation?: string; readonly conclusionDiff?: string;
  readonly spoilsNext?: boolean | 'unknown' | 'none' | 'former' | 'latter'; readonly retracted?: boolean;
};
export type PastWorkContrastPair = {
  readonly archetypeId: FactId; readonly archetypeTitle: string; readonly edgeId?: FactId;
  readonly leftQuestionId: FactId; readonly leftTitle: string; readonly leftSourcePaperTitle?: string; readonly leftConclusion?: string;
  readonly rightQuestionId: FactId; readonly rightTitle: string; readonly rightSourcePaperTitle?: string; readonly rightConclusion?: string;
  readonly preservedInvariants: readonly string[]; readonly changedCondition: string; readonly conclusionSplitSummary: string;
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

const clusterViaPriority = { instance_of: 0, variant_of: 1, shared_concept: 2 } as const;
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
  readonly archetypeId: FactId; title?: string; readonly members: Map<FactId, ArchetypeClusterMember['via']>;
  readonly variationDimensions: Set<string>; readonly preservedInvariants: Set<string>; readonly contrastEdges: ArchetypeClusterEdgeInput[];
};

function buildContrastPairs(
  bucket: ClusterBucket, title: string, preservedInvariants: readonly string[],
  activeQuestions: ReadonlyMap<FactId, ArchetypeClusterQuestionInput>,
): PastWorkContrastPair[] {
  const pairs = bucket.contrastEdges.flatMap(edge => {
    const changedList = cleanTokens(edge.changed);
    const edgePreserved = cleanTokens(edge.preserved).sort(compareText);
    const effectivePreserved = edgePreserved.length ? edgePreserved : preservedInvariants;
    const [leftQ, rightQ] = [activeQuestions.get(edge.fromId), activeQuestions.get(edge.toId)];
    if (changedList.length !== 1 || !effectivePreserved.length || !leftQ || !rightQ || leftQ.id === rightQ.id) return [];
    const [first, second] = compareText(leftQ.id, rightQ.id) <= 0 ? [leftQ, rightQ] : [rightQ, leftQ];
    const changedCondition = changedList[0]!;
    const conclusionSplitSummary = edge.conclusionDiff?.trim() || (first.conclusion && second.conclusion
      ? `同保「${effectivePreserved.join('、')}」，仅「${changedCondition}」改变：旧作一得「${first.conclusion}」，旧作二得「${second.conclusion}」`
      : `保留「${effectivePreserved.join('、')}」，仅单条件「${changedCondition}」变化导致结论分化`);
    return [{
      archetypeId: bucket.archetypeId, archetypeTitle: title, leftQuestionId: first.id, leftTitle: first.title,
      rightQuestionId: second.id, rightTitle: second.title, preservedInvariants: effectivePreserved,
      changedCondition, conclusionSplitSummary, mode: 'silent_read_only' as const, generatedVariantCount: 0 as const, requiresTimedQuiz: false as const,
      ...compact({ edgeId: edge.id, leftSourcePaperTitle: first.sourcePaperTitle, leftConclusion: first.conclusion, rightSourcePaperTitle: second.sourcePaperTitle, rightConclusion: second.conclusion }),
    }];
  });
  return dedupeBy(pairs, p => `${p.leftQuestionId}\u0000${p.rightQuestionId}\u0000${p.changedCondition}`, true)
    .sort((a, b) => compareText(a.leftQuestionId, b.leftQuestionId) || compareText(a.rightQuestionId, b.rightQuestionId) || compareText(a.changedCondition, b.changedCondition));
}

/** Pure data projection that folds school-paper questions into traceable archetype cluster cards. */
export function foldArchetypeClusters(input: FoldArchetypeClustersInput): ArchetypeClusterProjection {
  const requiredPurpose = input.requiredPurpose?.trim() || undefined;
  const revoked = (id: string | undefined) => id !== undefined && input.revokedIds?.has(id) === true;
  const { active: activeQuestions, excluded: excludedQuestions } = filterLatestActive(input.questions, requiredPurpose, q => revoked(q.id) || revoked(q.sourcePaperId));
  const { active: activeArchetypes, excluded: excludedArchetypes } = filterLatestActive(input.archetypes, requiredPurpose, a => revoked(a.id));
  const retractedEdgeIds = new Set(input.edges.filter(e => e.id !== undefined && e.retracted === true).map(e => e.id!));
  const activeEdges = input.edges.filter(e =>
    e.retracted !== true && (e.id === undefined || !retractedEdgeIds.has(e.id)) && !revoked(e.id) &&
    ![e.fromId, e.toId].some(id => revoked(id) || excludedQuestions.has(id) || excludedArchetypes.has(id)));

  const buckets = new Map<FactId, ClusterBucket>();
  const ensureBucket = (archetypeId: FactId): ClusterBucket => getOrInit(buckets, archetypeId, () => {
    const arch = activeArchetypes.get(archetypeId);
    return {
      archetypeId, members: new Map(), variationDimensions: new Set(),
      preservedInvariants: new Set(cleanTokens(arch?.preserved)), contrastEdges: [],
      ...compact({ title: arch?.title ?? activeQuestions.get(archetypeId)?.title }),
    };
  });
  const addMember = (bucket: ClusterBucket, questionId: FactId, via: ArchetypeClusterMember['via']) => {
    if (!activeQuestions.has(questionId)) return;
    const prev = bucket.members.get(questionId);
    if (prev === undefined || clusterViaPriority[via] < clusterViaPriority[prev]) bucket.members.set(questionId, via);
  };
  const collectEdgeMeta = (bucket: ClusterBucket, edge: ArchetypeClusterEdgeInput) => {
    for (const dim of cleanTokens(edge.changed)) bucket.variationDimensions.add(dim);
    for (const inv of cleanTokens(edge.preserved)) bucket.preservedInvariants.add(inv);
    if (edge.kind === 'variant_of') bucket.contrastEdges.push(edge);
  };
  for (const archetypeId of activeArchetypes.keys()) ensureBucket(archetypeId);

  const layer1ByQuestion = new Map<FactId, Set<FactId>>();
  for (const edge of activeEdges) {
    if ((edge.kind !== 'instance_of' && edge.kind !== 'canonical_archetype') || !activeQuestions.has(edge.fromId)) continue;
    const bucket = ensureBucket(edge.toId);
    addMember(bucket, edge.fromId, 'instance_of');
    collectEdgeMeta(bucket, edge);
    addSetValue(layer1ByQuestion, edge.fromId, edge.toId);
    if (activeQuestions.has(edge.toId)) {
      addMember(bucket, edge.toId, 'instance_of');
      addSetValue(layer1ByQuestion, edge.toId, edge.toId);
    }
  }

  const variantEdges = activeEdges.filter(edge => edge.kind === 'variant_of' && edge.fromId !== edge.toId);
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    const cur = parent.get(node) ?? node;
    const root = cur === node ? node : find(cur);
    parent.set(node, root);
    return root;
  };
  const adjacency = new Map<string, Set<string>>();
  const link = (left: string, right: string) => {
    const [lr, rr] = [find(left), find(right)];
    if (lr !== rr) parent.set(compareText(lr, rr) < 0 ? rr : lr, compareText(lr, rr) < 0 ? lr : rr);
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
  const componentNodes = new Map<string, Set<string>>();
  for (const node of parent.keys()) addSetValue(componentNodes, find(node), node);
  const componentEdges = new Map<string, ArchetypeClusterEdgeInput[]>();
  for (const edge of variantEdges) pushMapValue(componentEdges, find(`q:${edge.fromId}`), edge);

  for (const root of [...componentNodes.keys()].sort(compareText)) {
    const nodes = componentNodes.get(root)!;
    const edgesInComp = componentEdges.get(root) ?? [];
    const compQuestions: FactId[] = [];
    const touched = new Set<FactId>();
    for (const node of nodes) {
      if (!node.startsWith('q:')) continue;
      const id = node.slice(2) as FactId;
      if (activeQuestions.has(id)) {
        compQuestions.push(id);
        for (const archId of layer1ByQuestion.get(id) ?? []) touched.add(archId);
      }
      if (activeArchetypes.has(id) || buckets.has(id)) touched.add(id);
    }
    compQuestions.sort(compareText);
    if (!compQuestions.length) continue;
    if (touched.size <= 1) {
      if (touched.size === 0 && compQuestions.length < 2) continue;
      const archId = touched.size === 1 ? [...touched][0]! : compQuestions[0]!;
      const bucket = ensureBucket(archId);
      if (touched.size === 0) bucket.title ??= activeQuestions.get(archId)!.title;
      for (const qId of compQuestions) addMember(bucket, qId, 'variant_of');
      for (const edge of edgesInComp) collectEdgeMeta(bucket, edge);
      continue;
    }
    const distance = new Map<string, number>();
    const nearest = new Map<string, Set<FactId>>();
    const queue: string[] = [];
    const seed = (nodeKey: string, archIds: Iterable<FactId>) => {
      if (distance.has(nodeKey)) return;
      distance.set(nodeKey, 0);
      nearest.set(nodeKey, new Set(archIds));
      queue.push(nodeKey);
    };
    for (const qId of compQuestions) if (layer1ByQuestion.get(qId)?.size === 1) seed(`q:${qId}`, layer1ByQuestion.get(qId)!);
    for (const node of [...nodes].sort(compareText)) {
      if (!node.startsWith('q:')) continue;
      const id = node.slice(2) as FactId;
      if (!layer1ByQuestion.has(id) && (activeArchetypes.has(id) || buckets.has(id))) seed(node, [id]);
    }
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head]!;
      const [nextDist, curArchs] = [distance.get(cur)! + 1, nearest.get(cur)!];
      for (const nb of adjacency.get(cur) ?? []) {
        const prevDist = distance.get(nb);
        if (prevDist === undefined) {
          distance.set(nb, nextDist);
          nearest.set(nb, new Set(curArchs));
          queue.push(nb);
        } else if (prevDist === nextDist) for (const archId of curArchs) nearest.get(nb)!.add(archId);
      }
    }
    for (const qId of compQuestions) {
      const matched = layer1ByQuestion.has(qId) ? undefined : nearest.get(`q:${qId}`);
      if (matched?.size === 1) addMember(ensureBucket([...matched][0]!), qId, 'variant_of');
    }
    for (const edge of edgesInComp) {
      for (const bucket of buckets.values()) {
        const has = (id: FactId) => bucket.members.has(id) || id === bucket.archetypeId;
        if (has(edge.fromId) && has(edge.toId)) collectEdgeMeta(bucket, edge);
      }
    }
  }

  const conceptsByNode = new Map<FactId, Set<FactId>>();
  for (const node of [...activeQuestions.values(), ...activeArchetypes.values()]) {
    for (const cId of node.conceptIds ?? []) if (!revoked(cId)) addSetValue(conceptsByNode, node.id, cId);
  }
  for (const edge of activeEdges) if (edge.kind === 'targets_concept') addSetValue(conceptsByNode, edge.fromId, edge.toId);
  const assigned = new Set<FactId>();
  const clusterConcepts = new Map<FactId, Set<FactId>>();
  for (const bucket of buckets.values()) {
    const concepts = new Set<FactId>(conceptsByNode.get(bucket.archetypeId) ?? []);
    for (const memberId of bucket.members.keys()) {
      assigned.add(memberId);
      for (const cId of conceptsByNode.get(memberId) ?? []) concepts.add(cId);
    }
    if (concepts.size) clusterConcepts.set(bucket.archetypeId, concepts);
  }
  for (const qId of [...activeQuestions.keys()].sort(compareText)) {
    const qConcepts = assigned.has(qId) ? undefined : conceptsByNode.get(qId);
    if (!qConcepts?.size) continue;
    const matched = [...clusterConcepts].filter(([, cs]) => [...qConcepts].some(c => cs.has(c))).map(([id]) => id);
    if (matched.length === 1) addMember(buckets.get(matched[0]!)!, qId, 'shared_concept');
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
    const title = activeArchetypes.get(bucket.archetypeId)?.title ?? activeQuestions.get(bucket.archetypeId)?.title ?? bucket.title ?? coveredQuestions[0]!.title;
    const preservedInvariants = [...bucket.preservedInvariants].sort(compareText);
    const contrastPairs = buildContrastPairs(bucket, title, preservedInvariants, activeQuestions);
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
