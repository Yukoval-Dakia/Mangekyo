import {
  FactNotFoundError, factId, iteratePendingProposals, listFactIds, listRevisionProvenance,
  type FactId, type FactSnapshot, type MasteryBeliefV2, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { type AssetBasis, AssetBasisError, assetSummary, assetType, checkTextbookBasis, parseAsset } from './asset-contract.ts';
import { addSetValue, getOrInit } from './content-guard.ts';
import { parseCreateKnowledgeEntity } from '../facts/knowledge-entity/proposal.ts';
import {
  evolveGraphCommand, isGraphRefusalBlocked, KnowledgeMergeConflict, mergeEntityCommand, projectGraphEvolution,
  type GraphRefusalState,
} from './graph-evolution.ts';
import {
  createKnowledgeEdgeCommand, hasHeldKnowledgeSource, isIsolatedGraphFact, KnowledgeEdgeCycleError,
  knowledgeEdgeLabels, knowledgeEdgeType, knowledgeEndpointKind, openOverviewEdge, parseEdgeEvidence,
  parseKnowledgeEdge, parseEdgeWrite, readKnowledgeUse, verifyKnowledgeEdgeProposal, verifyPrerequisiteDagBounded,
  withdrawKnowledgeEdgeCommand, workspaceEntryType, type KnowledgeEdgeKind, type KnowledgeEndpoint,
  type KnowledgeMotifBridge, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { knowledgeEntityKinds, openKnowledgeEntity, type KnowledgeEntityKind } from './knowledge-entity.ts';
import { isKnowledgeUnavailable, openKnowledgeQuestion, type KnowledgeReadAccess } from './knowledge-reads.ts';
import {
  compact, ContentDomainError, isPlainObject, opt, pageId, record, revision, tick, ulidPattern,
} from './parse.ts';
import { materialType } from './text-material.ts';
import { isTextbookLinkKind } from './textbook-mastery-pulse.ts';
import { parseTextbookRevision } from './textbook-edits.ts';
import { textbookPageFrom, textbookPageType } from './textbook-page.ts';

export type ContentReadScope = ReadTransaction;
export type KnowledgeGraphOverviewAccess = KnowledgeReadAccess & {
  readonly read: KnowledgeReadAccess['read'] & { readonly preloadFollowing?: (ids: readonly FactId[]) => Promise<void> };
  readonly readHolds: () => Promise<ReadonlySet<string>>;
  readonly refused?: GraphRefusalState;
  readonly evolutionEvidence?: boolean;
  readonly motifEvidence?: boolean;
  readonly practiceOnly?: boolean;
  readonly verifyFact?: (fact: FactSnapshot) => Promise<boolean>;
};
export type KnowledgeGraphNodeCounts = { readonly questions: number; readonly textbooks: number; readonly notes: number; readonly externalBlocks: number };
export type KnowledgeGraphMastery = {
  readonly beliefState?: 'observed' | 'prior_belief' | 'unknown';
  readonly crammingRisk?: boolean;
  readonly interferenceKind?: 'retrieval' | 'encoding';
  readonly masteryCrossingAt?: string;
  readonly masteryInterval?: readonly [number, number];
  readonly masteryProbability?: number;
  readonly fitStatus?: NonNullable<MasteryBeliefV2['parameter_fit']>['fit_status'];
  readonly status: 'steady' | 'fading' | 'fragile' | 'unknown'; readonly retrievability: number | null;
  readonly independentCount: number; readonly correctionCount?: number; readonly lastCorrectionAt?: string; readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
  readonly recentPaperReview?: {
    readonly correct: number; readonly incorrect: number; readonly independence: 'unknown';
    readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
  };
  readonly reason?: 'no-independent-evidence' | 'incomplete-coverage' | 'unavailable';
};
export type KnowledgeGraphHubKind = KnowledgeEntityKind;
type GraphResource = { id: string; title: string; factType?: string; paperId?: string };
export type KnowledgeGraphNodeDraft = {
  readonly questions: readonly GraphResource[];
  readonly textbooks: readonly GraphResource[];
  readonly sources: readonly GraphResource[];
  readonly learnerNoteCount?: number;
  readonly chapters?: readonly { id: FactId; title: string }[];
  readonly id: FactId; readonly rev: Revision; readonly factType: 'content.asset' | 'activity.workspaceEntry';
  readonly entityKind: KnowledgeGraphHubKind; readonly title: string; readonly aliases: readonly string[];
  readonly summary: string | null; readonly discipline?: string; readonly counts: KnowledgeGraphNodeCounts;
};
export type KnowledgeGraphNode = KnowledgeGraphNodeDraft & { readonly mastery: KnowledgeGraphMastery };
export type KnowledgeGraphEdge = {
  readonly id: FactId; readonly rev: Revision; readonly kind: KnowledgeEdgeKind;
  readonly fromId: FactId; readonly toId: FactId; readonly scope: string;
  readonly verified: boolean; readonly verificationMethod: string | null; readonly confidence: number | null;
  readonly weight?: number;
  readonly sourceRefs: readonly KnowledgeSourceUse[]; readonly motifBridge?: KnowledgeMotifBridge;
};
export type KnowledgeGraphProposal = {
  readonly proposalId: string; readonly commandType: string; readonly status: 'pending'; readonly createdTick: Tick;
  readonly summary: string; readonly edgeKind?: KnowledgeEdgeKind; readonly scope?: string;
  readonly fromId?: FactId; readonly fromTitle?: string; readonly toId?: FactId; readonly toTitle?: string; readonly targetId?: FactId;
};
export type QuestionConceptLink = {
  readonly questionId: FactId; readonly questionRev: Revision; readonly conceptId: FactId;
  readonly edgeRef: { readonly id: FactId; readonly rev: Revision; readonly type: string };
};
export type EvolutionLink = {
  fact: FactSnapshot; resource: GraphResource; blockId?: string; explains: boolean;
};
export type AuthorizedKnowledgeGraph = {
  readonly redirects: ReadonlyMap<FactId, FactId>;
  readonly visibleEdgeIds: ReadonlySet<FactId>;
  readonly targetEdgeIds: ReadonlySet<FactId>;
  readonly contrastTargets: ReadonlyMap<string, FactId>;
  readonly contrastFacts: ReadonlyMap<string, FactSnapshot>;
  readonly evolutionLinks?: ReadonlyMap<FactId, readonly EvolutionLink[]>;
  readonly nodes: readonly KnowledgeGraphNodeDraft[]; readonly edges: readonly KnowledgeGraphEdge[];
  readonly pendingProposals: readonly KnowledgeGraphProposal[]; readonly questionConceptLinks: readonly QuestionConceptLink[];
};
export type KnowledgeGraphResponse = {
  readonly asOf: string; readonly nodes: readonly KnowledgeGraphNode[];
  readonly edges: readonly KnowledgeGraphEdge[]; readonly pendingProposals: readonly KnowledgeGraphProposal[];
};

const createEntityCommand = 'content.createKnowledgeEntity';
export const graphProposalCommands = [
  createKnowledgeEdgeCommand, withdrawKnowledgeEdgeCommand, evolveGraphCommand, createEntityCommand, mergeEntityCommand,
] as const;

const defaultUnknownMastery: KnowledgeGraphMastery = { status: 'unknown', retrievability: null, independentCount: 0, basisRefs: [], reason: 'no-independent-evidence' };
const hubKindSet: ReadonlySet<string> = new Set(knowledgeEntityKinds);
const isHubKind = (kind: unknown): kind is KnowledgeGraphHubKind => typeof kind === 'string' && hubKindSet.has(kind);
const readLinkStrings = (value: Record<string, unknown>) =>
  Array.isArray(value.links) ? value.links.filter((item): item is string => typeof item === 'string') : [];
const wholeQuestion = (endpoint: KnowledgeEndpoint) => endpoint.kind === 'question' && !endpoint.blockId;
const legacyResource = (kind: unknown) => kind === 'question' || kind === 'page';

async function* graphCandidates(
  tx: ContentReadScope, access: KnowledgeGraphOverviewAccess, types: string[], kinds?: readonly string[],
) {
  const { read, purpose } = access;
  // Enumerate addresses once in id order. Only hydrate a bounded batch, including the last partial batch.
  const addresses = await listFactIds(tx, { types, purpose, order: 'id', ...(kinds && { jsonField: ['kind', kinds] }) });
  for (let offset = 0; offset < addresses.length; offset += 256) {
    const ids = addresses.slice(offset, offset + 256);
    await read.preloadFollowing?.(ids);
    const candidates: FactSnapshot[] = [];
    const sources = new Set<FactId>();
    for (const id of ids) {
      let fact;
      try { fact = await read.fact(id, { mode: 'following' }); }
      catch (error) {
        if (isKnowledgeUnavailable(access, error)) continue;
        throw error;
      }
      if (fact.type === knowledgeEdgeType) {
        let edge;
        try { edge = parseKnowledgeEdge(fact.value); } catch { continue; }
        for (const use of edge.sourceUses) sources.add(use.id);
        if (edge.verification) sources.add(edge.verification.id);
      }
      candidates.push(fact);
    }
    const refs = [...sources];
    for (let i = 0; i < refs.length; i += 256) await read.preloadFollowing?.(refs.slice(i, i + 256));
    yield* candidates;
  }
}

const firstNonEmpty = (raw: unknown, ...keys: string[]) =>
  isPlainObject(raw) ? keys.map(k => raw[k]).find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() : undefined;

export function extractDisciplines(raw: unknown): string[] {
  const values = [firstNonEmpty(raw, 'discipline'), firstNonEmpty(raw, 'subject')].filter(
    (value): value is string => !!value,
  );
  if (!isPlainObject(raw) || !Array.isArray(raw.tags)) return values;
  for (const tag of raw.tags) {
    const m = typeof tag === 'string' ? /^(?:discipline|subject|学科)\s*[:：]\s*(.+)$/i.exec(tag.trim()) : null;
    if (m?.[1]?.trim()) values.push(m[1].trim());
  }
  return values;
}

export const extractDiscipline = (raw: unknown) => extractDisciplines(raw)[0];

const factTitle = (fact: FactSnapshot): string => firstNonEmpty(fact.value, 'title', 'canonicalName') ?? fact.ref.id;

const isExternalSourceFact = (fact: FactSnapshot) =>
  fact.type === 'capture.source' && isPlainObject(fact.value) && knowledgeEndpointKind(fact) === 'note';

export async function paperMaterialReadable(
  read: KnowledgeReadAccess['read'], held: ReadonlySet<string>, materialId: unknown,
  isUnavailable: (error: unknown) => boolean,
) {
  if (materialId == null) return true;
  if (typeof materialId !== 'string' || !ulidPattern.test(materialId) || held.has(materialId)) return false;
  try {
    const material = await read.fact(factId(materialId), { mode: 'following' });
    return material.type === materialType;
  } catch (error) {
    if (isUnavailable(error)) return false;
    throw error;
  }
}

async function sourcesAvailable(access: KnowledgeGraphOverviewAccess, facts: readonly FactSnapshot[]) {
  for (const fact of facts) {
    if (isExternalSourceFact(fact) && !await access.verifyFact?.(fact)) return false;
    if (fact.type === workspaceEntryType && access.verifyFact && !await access.verifyFact(fact)) return false;
  }
  return true;
}

async function openLegacyWorkspaceEntry(access: KnowledgeGraphOverviewAccess, id: FactId) {
  const fact = await access.read.fact(id, { mode: 'following' });
  if (fact.type !== workspaceEntryType || (access.verifyFact && !await access.verifyFact(fact))) return undefined;
  return { fact, value: record(fact.value) };
}

export async function openPendingGraphProposal(
  access: KnowledgeGraphOverviewAccess, row: { id: string; type: string; input: unknown; created_tick: Tick },
): Promise<KnowledgeGraphProposal | undefined> {
  const { id: proposalId, type: commandType, input, created_tick: createdTick } = row;
  const base = { proposalId, commandType, status: 'pending' as const, createdTick };
  try {
    const held = await access.readHolds();
    if (commandType === createKnowledgeEdgeCommand) {
      const { edge, purpose, existingPrerequisiteEdgeIds } = parseEdgeWrite(input);
      const allIds = [...new Set([...edge.sourceUses.map(u => u.id), ...(existingPrerequisiteEdgeIds ?? [])])];
      if (hasHeldKnowledgeSource(edge, held) || allIds.some(id => held.has(id))) return;
      if (isGraphRefusalBlocked(access.refused, allIds)) return;
      const opened = await verifyKnowledgeEdgeProposal(access, edge, purpose);
      if (opened.some(isIsolatedGraphFact) || !await sourcesAvailable(access, opened)) return;
      await verifyPrerequisiteDagBounded(access, edge, existingPrerequisiteEdgeIds, {
        useCommandStorageScope: false,
      });
      const canonicalIds: string[] = [];
      for (const source of opened) {
        if (source.type === assetType && isHubKind(knowledgeEndpointKind(source))) {
          const resolved = await openKnowledgeEntity(access.read, source.ref.id);
          if (held.has(resolved.snapshot.ref.id) || isIsolatedGraphFact(resolved.snapshot)) return;
          canonicalIds.push(resolved.snapshot.ref.id);
        }
      }
      if (canonicalIds.length && isGraphRefusalBlocked(access.refused, canonicalIds)) return;
      const lookup = (use: KnowledgeSourceUse) => opened.find(f => f.ref.id === use.id && f.ref.rev === use.rev)
        ?? opened.find(f => f.ref.id === use.id && f.ref.rev > use.rev);
      const [fromFact, toFact] = [lookup(edge.from.sourceUse), lookup(edge.to.sourceUse)];
      if (!fromFact || !toFact || knowledgeEndpointKind(fromFact) !== edge.from.kind ||
          knowledgeEndpointKind(toFact) !== edge.to.kind) return;
      const [fromTitle, toTitle] = [factTitle(fromFact), factTitle(toFact)];
      return {
        ...base, edgeKind: edge.kind, scope: edge.scope,
        fromId: fromFact.ref.id, fromTitle, toId: toFact.ref.id, toTitle,
        summary: `${fromTitle} 与 ${toTitle}（${knowledgeEdgeLabels[edge.kind]}）`,
      };
    }
    if (commandType === withdrawKnowledgeEdgeCommand) {
      const rec = record(input);
      const id = pageId(rec.id);
      const expectedRev = revision(rec.expectedRev);
      const expectedEpoch = opt(rec.expectedAccessEpoch, tick);
      if (held.has(id)) return;
      const current = await access.read.fact(id, { mode: 'following' });
      if (
        current.type !== knowledgeEdgeType ||
        current.ref.rev !== expectedRev ||
        (expectedEpoch !== undefined && current.accessEpoch !== expectedEpoch) ||
        isIsolatedGraphFact(current)
      ) return;
      const edge = parseKnowledgeEdge(current.value);
      const uses = [...edge.sourceUses, ...(edge.verification ? [edge.verification] : [])];
      const allIds = [...new Set([id, ...uses.map(u => u.id)])];
      if (hasHeldKnowledgeSource(edge, held) || allIds.some(fid => held.has(fid))) return;
      if (isGraphRefusalBlocked(access.refused, allIds)) return;
      const opened: FactSnapshot[] = [];
      for (const use of uses) {
        const live = await access.read.fact(use.id, { mode: 'following' });
        if (live.ref.rev !== use.rev || live.accessEpoch !== use.accessEpoch || isIsolatedGraphFact(live)) return;
        opened.push(live);
      }
      if (!await sourcesAvailable(access, opened)) return;
      return {
        ...base,
        edgeKind: edge.kind,
        scope: edge.scope,
        targetId: id,
        summary: `撤回图谱关系（${knowledgeEdgeLabels[edge.kind]}）`,
      };
    }
    if (commandType === createEntityCommand) {
      const { id, sources, candidates, entity } = parseCreateKnowledgeEntity(input);
      const allIds = [...new Set([id, ...sources.map(u => u.id), ...candidates.map(u => u.id)])];
      if (allIds.some(fid => held.has(fid))) return;
      if (isGraphRefusalBlocked(access.refused, allIds)) return;
      const opened = await Promise.all([...sources, ...candidates].map(use => readKnowledgeUse(access, use)));
      if (opened.some(isIsolatedGraphFact) || !await sourcesAvailable(access, opened)) return;
      return { ...base, targetId: id, summary: `新建概念：${entity.canonicalName}` };
    }
    const proposal = await projectGraphEvolution(access, commandType, input);
    return proposal ? { ...base, ...proposal } : undefined;
  } catch (error) {
    if (isKnowledgeUnavailable(access, error) || error instanceof KnowledgeEdgeCycleError) return;
    throw error;
  }
}

export async function knowledgeGraphReader(
  scope: KnowledgeGraphOverviewAccess,
): Promise<KnowledgeGraphOverviewAccess['read']> {
  const held = await scope.readHolds();
  return {
    ...scope.read,
    async fact(id, options) {
      if (held.has(id)) throw new AssetBasisError('来源已暂缓。');
      const fact = await scope.read.fact(id, options);
      // 节点、边及其嵌套依据都经过同一个材料门禁。
      if (fact.type === 'activity.intakeDocument' || fact.type === 'activity.workbookPaper') {
        if (!isPlainObject(fact.value) ||
          !await paperMaterialReadable(scope.read, held, fact.value.materialId, scope.isUnavailable)) {
          throw new AssetBasisError('原卷材料不可用。');
        }
      }
      return fact;
    },
  };
}

export async function readAuthorizedKnowledgeGraph(
  tx: ContentReadScope, scope: KnowledgeGraphOverviewAccess,
): Promise<AuthorizedKnowledgeGraph> {
  const aliasToCanonical = new Map<FactId, FactId>();
  const visibleEdgeIds = new Set<FactId>();
  const targetEdgeIds = new Set<FactId>();
  const contrastTargets = new Map<string, FactId>();
  const contrastFacts = new Map<string, FactSnapshot>();
  if (!scope.purpose.trim() || !scope.recipient.trim()) {
    return {
      visibleEdgeIds, targetEdgeIds, contrastTargets, contrastFacts, redirects: aliasToCanonical,
      nodes: [], edges: [], pendingProposals: [], questionConceptLinks: [],
    };
  }
  const access: KnowledgeGraphOverviewAccess = { ...scope, read: await knowledgeGraphReader(scope) };
  const openEach = async <T>(
    rows: Iterable<T> | AsyncIterable<T>, open: (row: T) => Promise<void>, ignore?: (error: unknown) => boolean,
  ) => {
    for await (const row of rows) {
      try { await open(row); } catch (error) { if (!isKnowledgeUnavailable(access, error) && !ignore?.(error)) throw error; }
    }
  };
  const evolutionLinks = access.evolutionEvidence && access.purpose === 'teaching'
    ? new Map<FactId, EvolutionLink[]>() : undefined;
  // Complete canonical nodes before opening any relation. Batch boundaries never constrain endpoint lookup.
  const concepts = graphCandidates(tx, access, [assetType, workspaceEntryType], knowledgeEntityKinds);
  const edgesOf = (type: string, kinds?: string[]) => graphCandidates(tx, access, [type], kinds);

  type Hub = Omit<KnowledgeGraphNodeDraft, 'counts' | 'questions' | 'textbooks' | 'sources'>;
  type Resources = { [K in keyof KnowledgeGraphNodeCounts]: Map<string, GraphResource> };
  const resourceOf = (fact: FactSnapshot, fallback: string): GraphResource => ({
    id: fact.ref.id, factType: fact.type, title: firstNonEmpty(fact.value, 'title', 'name', 'fileName') ?? fallback,
  });
  const noteRefs = new Map<string, FactSnapshot['ref']>();
  const chapters = new Map<FactId, Map<FactId, string>>();
  const nodeMap = new Map<FactId, Hub & { resources: Resources }>();
  const entityBasis = new Map<FactId, readonly AssetBasis[]>();
  const redirectedNames = new Map<FactId, Set<string>>();
  const registerNode = (node: Hub) => getOrInit(nodeMap, node.id, (): Hub & { resources: Resources } => ({
    ...node, resources: { questions: new Map(), textbooks: new Map(), notes: new Map(), externalBlocks: new Map() },
  }));
  await openEach(concepts, async ({ ref: { id }, type }) => {
    if (type === assetType) {
      const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
      const asset = parseAsset(snapshot.value);
      if (asset.basis?.length) entityBasis.set(snapshot.ref.id, asset.basis);
      for (const ref of redirects) aliasToCanonical.set(ref.id, snapshot.ref.id);
      if (redirects.length) {
        const old = parseAsset((await access.read.fact(id, { mode: 'following' })).value);
        if (old.kind === 'concept') {
          const names = getOrInit(redirectedNames, snapshot.ref.id, () => new Set<string>());
          for (const name of [old.title, ...old.aliases]) if (name !== entity.canonicalName) names.add(name);
        }
      }
      registerNode({
        id: snapshot.ref.id, rev: snapshot.ref.rev, factType: assetType, entityKind: entity.kind,
        title: entity.canonicalName, aliases: [...entity.aliases], summary: assetSummary(asset),
        ...compact({ discipline: extractDiscipline(snapshot.value) }),
      });
    } else {
      const opened = await openLegacyWorkspaceEntry(access, id);
      if (!opened || !isHubKind(opened.value.kind) || typeof opened.value.title !== 'string') return;
      const summary = firstNonEmpty(opened.value, 'body')?.slice(0, 200) ?? null;
      registerNode({
        id, rev: opened.fact.ref.rev, factType: workspaceEntryType, entityKind: opened.value.kind,
        title: opened.value.title, aliases: [], summary, ...compact({ discipline: extractDiscipline(opened.value) }),
      });
    }
  });

  const edgesById = new Map<FactId, KnowledgeGraphEdge>();
  const questionConceptLinks: QuestionConceptLink[] = [];
  const variantQuestionLinks: (Omit<QuestionConceptLink, 'conceptId'> & { baseKey: string; title: string })[] = [];
  const canonicalId = (id: FactId) => aliasToCanonical.get(id) ?? id;
  const resolveHub = (endpoint: KnowledgeEndpoint) =>
    isHubKind(endpoint.kind) && endpoint.blockId === undefined ? nodeMap.get(canonicalId(endpoint.sourceUse.id)) : undefined;
  const directConcepts = new Map<string, Set<FactId>>();
  const seenQC = new Set<string>();
  const linkQuestion = (conceptId: FactId, ref: FactSnapshot['ref'], edgeRef: QuestionConceptLink['edgeRef']) => {
    const { id: questionId, rev: questionRev } = ref;
    const key = `${questionId}:${questionRev}:${conceptId}`;
    if (seenQC.has(key)) return;
    seenQC.add(key);
    addSetValue(directConcepts, `${questionId}:${questionRev}`, conceptId);
    questionConceptLinks.push({ questionId, questionRev, conceptId, edgeRef });
  };
  const recordSource = async (
    node: Hub & { resources: Resources }, fact: FactSnapshot, kind: 'note' | 'source',
    edge?: { id: FactId; kind: KnowledgeEdgeKind; blockId?: string },
  ) => {
    const external = isExternalSourceFact(fact);
    if (external && !await access.verifyFact?.(fact)) return;
    if (fact.type === workspaceEntryType && access.verifyFact && !await access.verifyFact(fact)) return;
    if (!external && kind === 'note') {
      const current = await access.read.fact(fact.ref.id, { mode: 'following' });
      if (current.ref.rev !== fact.ref.rev || current.accessEpoch !== fact.accessEpoch) return;
      const value = record(current.value);
      const source = value.source;
      if (fact.type === 'activity.organizerNote' && isPlainObject(source) && typeof source.id === 'string') {
        const original = await access.read.fact(factId(source.id), { mode: 'following' });
        if (isExternalSourceFact(original) && !await access.verifyFact?.(original)) return;
      }
      if (firstNonEmpty(value, 'markdown', 'body')) noteRefs.set(fact.ref.id, fact.ref);
    }
    const item = resourceOf(fact, external ? '外部笔记' : kind === 'note' ? '关联笔记' : '关联原件');
    if (fact.type === 'activity.intakeDocument') {
      item.id = firstNonEmpty(fact.value, 'materialId') ?? item.id;
    }
    const bucket = external ? node.resources.externalBlocks : node.resources.notes;
    if (!edge && bucket.has(item.id)) return;
    bucket.set(item.id, item);
    if (edge) visibleEdgeIds.add(edge.id);
    if (evolutionLinks) getOrInit(evolutionLinks, node.id, (): EvolutionLink[] => []).push({
      fact, resource: item, explains: edge?.kind === 'explains', ...compact({ blockId: edge?.blockId }),
    });
  };
  const recordResourceLink = async (
    node: Hub & { resources: Resources },
    resource: KnowledgeEndpoint, edgeRef: QuestionConceptLink['edgeRef'], edgeKind: KnowledgeEdgeKind,
  ) => {
    const { id: conceptId, resources: bucket } = node;
    if (isHubKind(resource.kind)) return;
    if (resource.kind === 'question') {
      const opened = await openKnowledgeQuestion(access, resource.sourceUse);
      if (!opened) return;
      visibleEdgeIds.add(edgeRef.id);
      bucket.questions.set(opened.ref.id, resourceOf(opened, '关联题目'));
      if (edgeKind === 'targets_concept') targetEdgeIds.add(edgeRef.id);
      if (['targets_concept', 'related_to', 'addresses_pitfall'].includes(edgeKind)) linkQuestion(conceptId, opened.ref, edgeRef);
      return;
    }
    const fact = await readKnowledgeUse(access, resource.sourceUse);
    const remember = (opened: FactSnapshot, item: GraphResource) => {
      visibleEdgeIds.add(edgeRef.id);
      if (evolutionLinks) getOrInit(evolutionLinks, conceptId, (): EvolutionLink[] => []).push({
        fact: opened, resource: item, explains: edgeKind === 'explains', ...compact({ blockId: resource.blockId }),
      });
      return item;
    };
    if (resource.kind === 'chapter') {
      const current = await access.read.fact(fact.ref.id, { mode: 'following' });
      if (current.type === textbookPageType) {
        const page = textbookPageFrom(current);
        if (page.archived) return;
        await checkTextbookBasis(access.read, page.basis ?? []);
        bucket.textbooks.set(current.ref.id, remember(current, { id: current.ref.id, title: page.title }));
        if (access.motifEvidence && isTextbookLinkKind(edgeKind)) {
          getOrInit(chapters, conceptId, () => new Map<FactId, string>()).set(current.ref.id, page.title);
        }
      } else if (current.type === assetType) {
        await checkTextbookBasis(access.read, parseAsset(current.value).basis ?? []);
        bucket.notes.set(current.ref.id, remember(current, resourceOf(current, '教材原件')));
      }
    } else if (resource.kind === 'note' || (!access.motifEvidence && resource.kind === 'source')) {
      await recordSource(node, fact, resource.kind, { id: edgeRef.id, kind: edgeKind, ...compact({ blockId: resource.blockId }) });
    }
  };

  const recordLegacyRelation = async (id: FactId) => {
    const opened = await openLegacyWorkspaceEntry(access, id);
    if (opened?.value.kind !== 'relation') return;
    const links = readLinkStrings(opened.value);
    if (links.length !== 2) return;
    const [fromId, toId] = [canonicalId(factId(links[0]!)), canonicalId(factId(links[1]!))];
    const { ref } = opened.fact;
    if (fromId === toId || !nodeMap.has(fromId) || !nodeMap.has(toId) || edgesById.has(ref.id)) return;
    edgesById.set(ref.id, {
      id: ref.id, rev: ref.rev, kind: 'related_to', fromId, toId, scope: 'workspace',
      verified: false, verificationMethod: null, confidence: null, sourceRefs: [],
    });
  };
  if (!access.practiceOnly) await openEach(edgesOf(workspaceEntryType, ['relation']), row => recordLegacyRelation(row.ref.id));
  await openEach(edgesOf(knowledgeEdgeType), async ({ ref: { id } }) => {
    const opened = await openOverviewEdge(tx, access, id);
    if (!opened) return;
    const { fact, basis, original, projected } = opened;
    // Additional entity witnesses follow the same redirects as endpoints, including held intermediate nodes.
    for (const source of basis) {
      if (isHubKind(knowledgeEndpointKind(source)) && !nodeMap.has(canonicalId(source.ref.id))) return;
      if (source.type === assetType && source.ref.id !== original.from.sourceUse.id && source.ref.id !== original.to.sourceUse.id) {
        await checkTextbookBasis(access.read, parseAsset(source.value).basis ?? []);
      }
    }
    if (!await sourcesAvailable(access, basis)) return;
    if (projected.from.sourceUse.id === projected.to.sourceUse.id && !projected.from.blockId && !projected.to.blockId) return;
    const proof = original.verification && basis.at(-1);
    const verificationMethod = proof ? parseEdgeEvidence(proof.value).method : null;
    const { from, to, kind } = projected;
    const [fromConcept, toConcept] = [resolveHub(from), resolveHub(to)];
    const wholeQuestions = wholeQuestion(from) && wholeQuestion(to);
    if ((fromConcept && toConcept) || (kind === 'part_of' && wholeQuestions)) {
      if (edgesById.has(fact.ref.id)) return;
      visibleEdgeIds.add(id);
      edgesById.set(fact.ref.id, {
        id: fact.ref.id, rev: fact.ref.rev, kind,
        fromId: fromConcept?.id ?? from.sourceUse.id, toId: toConcept?.id ?? to.sourceUse.id, scope: projected.scope,
        verified: Boolean(original.verification), verificationMethod, confidence: projected.confidence ?? null,
        sourceRefs: original.sourceUses, ...compact({ weight: projected.weight, motifBridge: projected.motifBridge }),
      });
      return;
    }
    const edgeRef = { id: fact.ref.id, rev: fact.ref.rev, type: knowledgeEdgeType };
    if (kind === 'instance_of' && toConcept && wholeQuestion(from)) {
      const question = await openKnowledgeQuestion(access, from.sourceUse);
      if (question) {
        const archetype = await access.read.fact(toConcept.id, { mode: 'following' });
        contrastFacts.set(id, fact);
        contrastTargets.set(id, toConcept.id);
        contrastFacts.set(question.ref.id, question);
        contrastFacts.set(toConcept.id, archetype);
      }
    }
    if (fromConcept) return recordResourceLink(fromConcept, to, edgeRef, kind);
    if (toConcept) return recordResourceLink(toConcept, from, edgeRef, kind);
    if (kind === 'variant_of' && wholeQuestions) {
      const variant = await openKnowledgeQuestion(access, from.sourceUse);
      if (!variant) return;
      const base = await openKnowledgeQuestion(access, to.sourceUse);
      if (!base || variant.ref.id === base.ref.id) return;
      contrastFacts.set(id, fact);
      contrastFacts.set(variant.ref.id, variant);
      contrastFacts.set(base.ref.id, base);
      visibleEdgeIds.add(id);
      variantQuestionLinks.push({
        questionId: variant.ref.id, questionRev: variant.ref.rev, baseKey: `${base.ref.id}:${base.ref.rev}`, edgeRef,
        title: resourceOf(variant, '变式题').title,
      });
    }
  });

  // Node practice replaces the display links with the bank's authorized target edges.
  const legacy = access.practiceOnly ? [] : edgesOf(workspaceEntryType, ['question', 'page']);
  await openEach(legacy, async ({ ref: { id } }) => {
    const opened = await openLegacyWorkspaceEntry(access, id);
    if (!opened || !legacyResource(opened.value.kind)) return;
    const { ref } = opened.fact;
    for (const link of readLinkStrings(opened.value)) {
      const target = nodeMap.get(canonicalId(factId(link)));
      if (!target) continue;
      if (opened.value.kind === 'question') {
        target.resources.questions.set(ref.id, resourceOf(opened.fact, '关联题目'));
        linkQuestion(target.id, ref, { id: ref.id, rev: ref.rev, type: workspaceEntryType });
      } else {
        await recordSource(target, opened.fact, 'note');
      }
    }
  });

  // 创建规范概念时，直接来源保存在 basis，未必另有一条知识边。
  for (const [id, basis] of entityBasis) {
    const node = nodeMap.get(id)!;
    await openEach(basis, async source => {
      const sourceUse = { id: source.id, rev: source.rev, accessEpoch: source.epoch as Tick };
      const fact = await readKnowledgeUse(access, sourceUse);
      const kind = fact.type === materialType ? 'source' : knowledgeEndpointKind(fact);
      if (kind !== 'note' && kind !== 'source') return;
      if (fact.type === assetType) {
        const asset = parseAsset(fact.value);
        if (asset.kind !== 'capture') return;
        await checkTextbookBasis(access.read, asset.basis ?? []);
      }
      await recordSource(node, fact, kind);
    });
  }

  for (const { questionId, questionRev, baseKey, edgeRef, title } of variantQuestionLinks) {
    for (const conceptId of directConcepts.get(baseKey) ?? []) {
      const k = `${questionId}:${questionRev}:${conceptId}`;
      if (seenQC.has(k)) continue;
      seenQC.add(k);
      nodeMap.get(conceptId)!.resources.questions.set(questionId, { id: questionId, title });
      questionConceptLinks.push({ questionId, questionRev, conceptId, edgeRef });
    }
  }

  // Only paper witnesses of eligible contrast questions can supply a source title.
  await openEach(contrastFacts.values(), async question => {
    if (question.type !== assetType || knowledgeEndpointKind(question) !== 'question') return;
    const source = parseAsset(question.value).basis?.find(b => b.type === 'activity.intakeDocument' || b.type === 'activity.workbookPaper');
    if (!source || contrastFacts.has(source.id)) return;
    const paper = await access.read.fact(source.id, { mode: 'pinned', rev: source.rev });
    if (paper.type === source.type) contrastFacts.set(source.id, paper);
  });

  const pendingProposals: KnowledgeGraphProposal[] = [];
  const proposalRows = evolutionLinks || access.practiceOnly ? [] : iteratePendingProposals(tx, graphProposalCommands);
  await openEach(proposalRows, async row => {
    const proposal = await openPendingGraphProposal(access, row);
    if (!proposal) return;
    const { edgeKind, fromId, toId } = proposal;
    pendingProposals.push(edgeKind && fromId && toId
      ? { ...proposal, fromId: canonicalId(fromId), toId: canonicalId(toId) } : proposal);
  }, error => (
    error instanceof ContentDomainError
    || error instanceof KnowledgeMergeConflict
    || error instanceof AssetBasisError
    || error instanceof KnowledgeEdgeCycleError
  ));

  const authors = await listRevisionProvenance(tx, [...noteRefs.values()]);
  const ownNotes = new Set<string>(authors.filter(r => r.author === 'learner').map(r => r.id));
  const nodes = Array.from(nodeMap.values(), ({ resources, ...node }) => {
    const { questions, textbooks, notes, externalBlocks } = resources;
    const counts = { questions: questions.size, textbooks: textbooks.size, notes: notes.size, externalBlocks: externalBlocks.size };
    const linked = chapters.get(node.id);
    return {
      ...node, aliases: [...new Set([...node.aliases, ...redirectedNames.get(node.id) ?? []])],
      learnerNoteCount: [...notes.keys()].filter(id => ownNotes.has(id)).length,
      counts, questions: [...questions.values()], textbooks: [...textbooks.values()],
      sources: [...notes.values(), ...externalBlocks.values()],
      ...(linked ? { chapters: [...linked].map(([id, title]) => ({ id, title })) } : {}),
    };
  });
  nodes.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const edges = [...edgesById.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    visibleEdgeIds, targetEdgeIds, contrastTargets, contrastFacts, nodes, edges, pendingProposals, questionConceptLinks,
    redirects: aliasToCanonical, ...compact({ evolutionLinks }),
  };
}

export function composeKnowledgeGraphResponse(
  asOf: string, graph: Pick<AuthorizedKnowledgeGraph, 'nodes' | 'edges' | 'pendingProposals'>,
  masteryByConcept: ReadonlyMap<FactId, KnowledgeGraphMastery>,
): KnowledgeGraphResponse {
  const nodeIds = new Set(graph.nodes.map(node => node.id));
  return {
    asOf, nodes: graph.nodes.map(node => ({ ...node, mastery: masteryByConcept.get(node.id) ?? defaultUnknownMastery })),
    edges: graph.edges.filter(edge => nodeIds.has(edge.fromId) && nodeIds.has(edge.toId)),
    pendingProposals: graph.pendingProposals,
  };
}

export async function openPendingTextbookProposal(
  read: KnowledgeReadAccess['read'], input: unknown, isUnavailableError: (error: unknown) => boolean,
) {
  try {
    const edit = parseTextbookRevision(input);
    const pageFact = await read.fact(edit.id, { mode: 'following' });
    if (pageFact.type !== textbookPageType || pageFact.ref.rev !== edit.expectedRev) return undefined;
    const page = textbookPageFrom(pageFact);
    if (page.archived) return undefined;
    await checkTextbookBasis(read, page.basis ?? []);
    return { pageId: pageFact.ref.id, title: page.title, blockCount: edit.edits.length, ...compact({ updateSource: edit.updateSource }) };
  } catch (error) {
    if (error instanceof FactNotFoundError || error instanceof AssetBasisError ||
        error instanceof ContentDomainError || isUnavailableError(error)) return undefined;
    throw error;
  }
}
