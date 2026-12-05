import type { ArchetypeClusterProjectionWire, FactId } from '@mangekyo/kernel';
import { addSetValue, compareText, purposeAllowed, pushMapValue } from './content-guard.ts';

export type ArchetypeFoldingMastery = 'steady' | 'due' | 'weak' | 'unknown';

export type ArchetypeClusterQuestionInput = {
  readonly id: FactId; readonly title: string; readonly mastery?: ArchetypeFoldingMastery;
  readonly sourcePaperId?: FactId; readonly sourcePaperTitle?: string; readonly conceptIds?: readonly FactId[];
  readonly purpose?: readonly string[]; readonly retracted?: boolean;
};
export type ArchetypeClusterArchetypeInput = {
  readonly id: FactId; readonly title: string; readonly conceptIds?: readonly FactId[];
  readonly purpose?: readonly string[]; readonly retracted?: boolean;
};
export type ArchetypeClusterEdgeInput = {
  readonly id?: FactId; readonly kind: 'instance_of' | 'canonical_archetype' | 'variant_of' | 'targets_concept';
  readonly fromId: FactId; readonly toId: FactId; readonly familyId?: string;
  readonly changed?: readonly string[]; readonly preserved?: readonly string[];
  readonly relation?: string; readonly spoilsNext?: boolean; readonly retracted?: boolean;
};
export type ArchetypeClusterMember = {
  readonly id: FactId; readonly title: string; readonly mastery: ArchetypeFoldingMastery;
  readonly via: 'instance_of' | 'variant_of' | 'shared_concept';
  readonly sourcePaperId?: FactId; readonly sourcePaperTitle?: string;
};
export type ArchetypeClusterCard = Omit<ArchetypeClusterProjectionWire['cards'][number], 'archetypeId' | 'coveredQuestionIds' | 'coveredQuestions'> & {
  readonly archetypeId: FactId; readonly coveredQuestionIds: readonly FactId[]; readonly coveredQuestions: readonly ArchetypeClusterMember[];
};
export type FoldArchetypeClustersInput = {
  readonly questions: readonly ArchetypeClusterQuestionInput[];
  readonly archetypes?: readonly ArchetypeClusterArchetypeInput[];
  readonly edges: readonly ArchetypeClusterEdgeInput[];
  readonly revokedIds?: ReadonlySet<string>; readonly requiredPurpose?: string; readonly includeSingletons?: boolean;
};
export type ArchetypeClusterProjection = Omit<ArchetypeClusterProjectionWire, 'cards' | 'standaloneQuestionIds'> & {
  readonly cards: readonly ArchetypeClusterCard[]; readonly standaloneQuestionIds: readonly FactId[];
};

const clusterViaPriority = { instance_of: 0, variant_of: 1, shared_concept: 2 } as const;

function filterLatestActive<T extends { readonly id: FactId; readonly purpose?: readonly string[]; readonly retracted?: boolean }>(
  items: readonly T[] | undefined, requiredPurpose: string | undefined, extraExcluded: (item: T) => boolean,
) {
  const retractedIds = new Set<FactId>();
  const latest = new Map<FactId, T>();
  for (const item of items ?? []) { if (item.retracted === true) retractedIds.add(item.id); latest.set(item.id, item); }
  const active = new Map<FactId, T>();
  const excluded = new Set<FactId>();
  for (const item of latest.values()) {
    if (retractedIds.has(item.id) || extraExcluded(item) || !purposeAllowed(item.purpose, requiredPurpose)) excluded.add(item.id);
    else active.set(item.id, item);
  }
  return { active, excluded };
}

/** Pure data projection that folds school-paper questions into traceable archetype cluster cards. */
export function foldArchetypeClusters(input: FoldArchetypeClustersInput): ArchetypeClusterProjection {
  const requiredPurpose = input.requiredPurpose?.trim() || undefined;
  const revoked = (id: string | undefined) => id !== undefined && input.revokedIds?.has(id) === true;
  const { active: activeQuestions, excluded: excludedQuestionIds } = filterLatestActive(
    input.questions, requiredPurpose, q => revoked(q.id) || revoked(q.sourcePaperId),
  );
  const { active: activeArchetypes, excluded: excludedArchetypeIds } = filterLatestActive(
    input.archetypes, requiredPurpose, a => revoked(a.id),
  );
  const retractedEdgeIds = new Set<FactId>();
  for (const edge of input.edges) if (edge.id !== undefined && edge.retracted === true) retractedEdgeIds.add(edge.id);

  const activeEdges = input.edges.filter(edge =>
    edge.retracted !== true && (edge.id === undefined || !retractedEdgeIds.has(edge.id)) &&
    !revoked(edge.id) && !revoked(edge.fromId) && !revoked(edge.toId) &&
    !excludedQuestionIds.has(edge.fromId) && !excludedQuestionIds.has(edge.toId) &&
    !excludedArchetypeIds.has(edge.fromId) && !excludedArchetypeIds.has(edge.toId));

  type ClusterBucket = {
    readonly archetypeId: FactId; title?: string;
    readonly members: Map<FactId, ArchetypeClusterMember['via']>; readonly variationDimensions: Set<string>;
  };
  const buckets = new Map<FactId, ClusterBucket>();
  const ensureBucket = (archetypeId: FactId): ClusterBucket => {
    let bucket = buckets.get(archetypeId);
    if (!bucket) {
      const title = activeArchetypes.get(archetypeId)?.title ?? activeQuestions.get(archetypeId)?.title;
      bucket = { archetypeId, members: new Map(), variationDimensions: new Set(), ...(title !== undefined ? { title } : {}) };
      buckets.set(archetypeId, bucket);
    }
    return bucket;
  };
  const addMember = (bucket: ClusterBucket, questionId: FactId, via: ArchetypeClusterMember['via']) => {
    if (!activeQuestions.has(questionId)) return;
    const prev = bucket.members.get(questionId);
    if (prev === undefined || clusterViaPriority[via] < clusterViaPriority[prev]) bucket.members.set(questionId, via);
  };
  const collectDims = (bucket: ClusterBucket, changed: readonly string[] | undefined) => {
    for (const raw of changed ?? []) { const dim = raw.trim(); if (dim) bucket.variationDimensions.add(dim); }
  };
  for (const archetypeId of activeArchetypes.keys()) ensureBucket(archetypeId);

  const layer1ByQuestion = new Map<FactId, Set<FactId>>();
  for (const edge of activeEdges) {
    if ((edge.kind !== 'instance_of' && edge.kind !== 'canonical_archetype') || !activeQuestions.has(edge.fromId)) continue;
    const bucket = ensureBucket(edge.toId);
    addMember(bucket, edge.fromId, 'instance_of');
    addSetValue(layer1ByQuestion, edge.fromId, edge.toId);
    if (activeQuestions.has(edge.toId)) { addMember(bucket, edge.toId, 'instance_of'); addSetValue(layer1ByQuestion, edge.toId, edge.toId); }
  }

  const variantEdges = activeEdges.filter(edge => edge.kind === 'variant_of' && edge.fromId !== edge.toId);
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    const cur = parent.get(node);
    if (cur === undefined) { parent.set(node, node); return node; }
    if (cur === node) return node;
    const root = find(cur);
    parent.set(node, root);
    return root;
  };
  const adjacency = new Map<string, Set<string>>();
  const link = (left: string, right: string) => {
    const lr = find(left);
    const rr = find(right);
    if (lr !== rr) parent.set(compareText(lr, rr) < 0 ? rr : lr, compareText(lr, rr) < 0 ? lr : rr);
    addSetValue(adjacency, left, right);
    addSetValue(adjacency, right, left);
  };
  for (const edge of variantEdges) {
    const fk = `q:${edge.fromId}`;
    const tk = `q:${edge.toId}`;
    link(fk, tk);
    const family = edge.familyId?.trim();
    if (family) { link(fk, `f:${family}`); link(tk, `f:${family}`); }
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
      for (const edge of edgesInComp) collectDims(bucket, edge.changed);
    } else {
      const distance = new Map<string, number>();
      const nearest = new Map<string, Set<FactId>>();
      const queue: string[] = [];
      const seed = (nodeKey: string, archIds: Iterable<FactId>) => {
        if (distance.has(nodeKey)) return;
        distance.set(nodeKey, 0);
        nearest.set(nodeKey, new Set(archIds));
        queue.push(nodeKey);
      };
      for (const qId of compQuestions) { const d = layer1ByQuestion.get(qId); if (d?.size === 1) seed(`q:${qId}`, d); }
      for (const node of [...nodes].sort(compareText)) {
        if (!node.startsWith('q:')) continue;
        const id = node.slice(2) as FactId;
        if (!layer1ByQuestion.has(id) && (activeArchetypes.has(id) || buckets.has(id))) seed(node, [id]);
      }
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head]!;
        const nextDist = distance.get(cur)! + 1;
        const curArchs = nearest.get(cur)!;
        for (const nb of adjacency.get(cur) ?? []) {
          const prevDist = distance.get(nb);
          if (prevDist === undefined) { distance.set(nb, nextDist); nearest.set(nb, new Set(curArchs)); queue.push(nb); }
          else if (prevDist === nextDist) for (const archId of curArchs) nearest.get(nb)!.add(archId);
        }
      }
      for (const qId of compQuestions) {
        if (layer1ByQuestion.has(qId)) continue;
        const matched = nearest.get(`q:${qId}`);
        if (matched?.size === 1) addMember(ensureBucket([...matched][0]!), qId, 'variant_of');
      }
      for (const edge of edgesInComp) {
        for (const bucket of buckets.values()) {
          if ((bucket.members.has(edge.fromId) || edge.fromId === bucket.archetypeId) &&
              (bucket.members.has(edge.toId) || edge.toId === bucket.archetypeId)) collectDims(bucket, edge.changed);
        }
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
    if (assigned.has(qId)) continue;
    const qConcepts = conceptsByNode.get(qId);
    if (!qConcepts?.size) continue;
    const matched = [...clusterConcepts].filter(([, cs]) => [...qConcepts].some(c => cs.has(c))).map(([id]) => id);
    if (matched.length === 1) addMember(buckets.get(matched[0]!)!, qId, 'shared_concept');
  }
  const cards: ArchetypeClusterCard[] = [];
  for (const bucket of buckets.values()) {
    const coveredQuestionIds = [...bucket.members.keys()].sort(compareText);
    const coveredQuestionCount = coveredQuestionIds.length;
    if (!coveredQuestionCount || (input.includeSingletons === false && coveredQuestionCount <= 1)) continue;
    const coveredQuestions: ArchetypeClusterMember[] = coveredQuestionIds.map(qId => {
      const q = activeQuestions.get(qId)!;
      return {
        id: q.id, title: q.title, mastery: q.mastery ?? 'unknown', via: bucket.members.get(qId)!,
        ...(q.sourcePaperId !== undefined ? { sourcePaperId: q.sourcePaperId } : {}),
        ...(q.sourcePaperTitle !== undefined ? { sourcePaperTitle: q.sourcePaperTitle } : {}),
      };
    });
    const title = activeArchetypes.get(bucket.archetypeId)?.title ?? activeQuestions.get(bucket.archetypeId)?.title ??
      bucket.title ?? coveredQuestions[0]!.title;
    cards.push({
      archetypeId: bucket.archetypeId, title, coveredQuestionCount, coveredQuestionIds, coveredQuestions,
      variationDimensions: [...bucket.variationDimensions].sort(compareText),
      unmasteredCount: coveredQuestions.filter(m => m.mastery !== 'steady').length,
      coverageLabel: `学透此母题覆盖 ${coveredQuestionCount} 道原卷题`,
    });
  }
  cards.sort((l, r) =>
    r.unmasteredCount - l.unmasteredCount || r.coveredQuestionCount - l.coveredQuestionCount ||
    compareText(l.archetypeId, r.archetypeId));
  const coveredSet = new Set<FactId>(cards.flatMap(c => c.coveredQuestionIds));
  return { cards, standaloneQuestionIds: [...activeQuestions.keys()].filter(id => !coveredSet.has(id)).sort(compareText) };
}
