import {
  FactNotFoundError, factId, listLiveFactRows, listPendingProposals,
  type FactId, type FactSnapshot, type LiveFactRow, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { AssetBasisError, assetSummary, assetType, checkTextbookBasis, parseAsset } from './asset-contract.ts';
import { addSetValue, getOrInit } from './content-guard.ts';
import { evolveGraphCommand, parseCreateKnowledgeEntity, parseGraphEvolution, parseMergeKnowledgeEntity } from './graph-evolution.ts';
import {
  createKnowledgeEdgeCommand, knowledgeEdgeLabels, knowledgeEdgeType, knowledgeEndpointKind,
  openKnowledgeWalkEdge, parseEdgeEvidence, parseEdgeWrite, readKnowledgeUse, verifyKnowledgeEdgeProposal, workspaceEntryType,
  type KnowledgeEdgeKind, type KnowledgeEndpoint, type KnowledgeMotifBridge, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { knowledgeEntityKinds, openKnowledgeEntity, type KnowledgeEntityKind } from './knowledge-entity.ts';
import { isKnowledgeUnavailable, openKnowledgeQuestion, type KnowledgeReadAccess } from './knowledge-reads.ts';
import { compact, isPlainObject, record } from './parse.ts';
import { parseTextbookRevision } from './textbook-edits.ts';
import { textbookPageFrom, textbookPageType } from './textbook-page.ts';

export type ContentReadScope = ReadTransaction;
export type KnowledgeGraphOverviewAccess = KnowledgeReadAccess & {
  readonly read: KnowledgeReadAccess['read'] & { readonly preloadFollowing?: (ids: readonly FactId[]) => Promise<void> };
  readonly verifyFact?: (fact: FactSnapshot) => Promise<boolean>;
};
export type KnowledgeGraphNodeCounts = { readonly questions: number; readonly textbooks: number; readonly notes: number; readonly externalBlocks: number };
export type KnowledgeGraphMastery = {
  readonly masteryCrossingAt?: string;
  readonly status: 'steady' | 'fading' | 'fragile' | 'unknown'; readonly retrievability: number | null;
  readonly independentCount: number; readonly correctionCount?: number; readonly lastCorrectionAt?: string; readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
  readonly recentPaperReview?: {
    readonly correct: number; readonly incorrect: number; readonly independence: 'unknown';
    readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
  };
  readonly reason?: 'no-independent-evidence' | 'incomplete-coverage' | 'unavailable';
};
export type KnowledgeGraphHubKind = KnowledgeEntityKind;
export type KnowledgeGraphNodeDraft = {
  readonly id: FactId; readonly rev: Revision; readonly factType: 'content.asset' | 'activity.workspaceEntry';
  readonly entityKind: KnowledgeGraphHubKind; readonly title: string; readonly aliases: readonly string[];
  readonly summary: string | null; readonly discipline?: string; readonly counts: KnowledgeGraphNodeCounts;
};
export type KnowledgeGraphNode = KnowledgeGraphNodeDraft & { readonly mastery: KnowledgeGraphMastery };
export type KnowledgeGraphEdge = {
  readonly id: FactId; readonly rev: Revision; readonly kind: KnowledgeEdgeKind;
  readonly fromId: FactId; readonly toId: FactId; readonly scope: string;
  readonly verified: boolean; readonly verificationMethod: string | null; readonly confidence: number | null;
  readonly sourceRefs: readonly KnowledgeSourceUse[]; readonly motifBridge?: KnowledgeMotifBridge;
};
export type KnowledgeGraphProposalAction = { readonly method: 'POST'; readonly path: string; readonly body: Record<string, unknown> };
export type KnowledgeGraphProposal = {
  readonly proposalId: string; readonly commandType: string; readonly status: 'pending'; readonly createdTick: Tick;
  readonly summary: string; readonly edgeKind?: KnowledgeEdgeKind; readonly scope?: string;
  readonly fromId?: FactId; readonly fromTitle?: string; readonly toId?: FactId; readonly toTitle?: string; readonly targetId?: FactId;
  readonly actions?: { readonly accept?: KnowledgeGraphProposalAction; readonly reject?: KnowledgeGraphProposalAction };
};
export type QuestionConceptLink = {
  readonly questionId: FactId; readonly questionRev: Revision; readonly conceptId: FactId;
  readonly edgeRef: { readonly id: FactId; readonly rev: Revision; readonly type: string };
};
export type AuthorizedKnowledgeGraph = {
  readonly nodes: readonly KnowledgeGraphNodeDraft[]; readonly edges: readonly KnowledgeGraphEdge[];
  readonly pendingProposals: readonly KnowledgeGraphProposal[]; readonly questionConceptLinks: readonly QuestionConceptLink[];
};
export type KnowledgeGraphResponse = {
  readonly asOf: string; readonly nodes: readonly KnowledgeGraphNode[];
  readonly edges: readonly KnowledgeGraphEdge[]; readonly pendingProposals: readonly KnowledgeGraphProposal[];
};

const createEntityCommand = 'content.createKnowledgeEntity';
const mergeEntityCommand = 'content.mergeKnowledgeEntity';
export const graphProposalCommands = [createKnowledgeEdgeCommand, evolveGraphCommand, createEntityCommand, mergeEntityCommand] as const;
const graphProposalCommandSet: ReadonlySet<string> = new Set(graphProposalCommands);
const defaultUnknownMastery: KnowledgeGraphMastery = { status: 'unknown', retrievability: null, independentCount: 0, basisRefs: [], reason: 'no-independent-evidence' };
const hubKindSet: ReadonlySet<string> = new Set(knowledgeEntityKinds);
const isHubKind = (kind: unknown): kind is KnowledgeGraphHubKind => typeof kind === 'string' && hubKindSet.has(kind);
const readLinkStrings = (value: Record<string, unknown>) =>
  Array.isArray(value.links) ? value.links.filter((item): item is string => typeof item === 'string') : [];
const wholeQuestion = (endpoint: KnowledgeEndpoint) => endpoint.kind === 'question' && !endpoint.blockId;
const legacyResource = (kind: unknown) => kind === 'question' || kind === 'page';

function graphCandidates(rows: readonly LiveFactRow[]) {
  const conceptRows: LiveFactRow[] = [];
  const edgeRows: LiveFactRow[] = [];
  const legacyLinkRows: FactId[] = [];
  for (const row of rows) {
    const data = isPlainObject(row.data) ? row.data : undefined;
    const workspace = row.type === workspaceEntryType;
    const relation = row.type === knowledgeEdgeType || (workspace && data?.kind === 'relation');
    if (relation && edgeRows.length < 1024) edgeRows.push(row);
    else if ((workspace || row.type === assetType) && isHubKind(data?.kind) && conceptRows.length < 512) conceptRows.push(row);
    else if (workspace && legacyResource(data?.kind) && Array.isArray(data?.links) && data.links.length && legacyLinkRows.length < 512)
      legacyLinkRows.push(row.id);
  }
  return { conceptRows, edgeRows, legacyLinkRows };
}

const firstNonEmpty = (raw: unknown, ...keys: string[]) =>
  isPlainObject(raw) ? keys.map(k => raw[k]).find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() : undefined;

function extractDiscipline(raw: unknown): string | undefined {
  const direct = firstNonEmpty(raw, 'discipline', 'subject');
  if (direct || !isPlainObject(raw) || !Array.isArray(raw.tags)) return direct;
  for (const tag of raw.tags) {
    const m = typeof tag === 'string' ? /^(?:discipline|subject|学科)\s*[:：]\s*(.+)$/i.exec(tag.trim()) : null;
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return undefined;
}

const factTitle = (fact: FactSnapshot): string => firstNonEmpty(fact.value, 'title', 'canonicalName') ?? fact.ref.id;

const isExternalSourceFact = (fact: FactSnapshot) =>
  fact.type === 'capture.source' && isPlainObject(fact.value) && knowledgeEndpointKind(fact) === 'note';

async function allExternalSourcesOk(access: KnowledgeGraphOverviewAccess, facts: readonly FactSnapshot[]) {
  for (const fact of facts) if (isExternalSourceFact(fact) && !await access.verifyFact?.(fact)) return false;
  return true;
}

async function openLegacyWorkspaceEntry(access: KnowledgeGraphOverviewAccess, id: FactId) {
  const fact = await access.read.fact(id, { mode: 'following' });
  if (fact.type !== workspaceEntryType || (access.verifyFact && !await access.verifyFact(fact))) return undefined;
  return { fact, value: record(fact.value) };
}

export async function readAuthorizedKnowledgeGraph(tx: ContentReadScope, access: KnowledgeGraphOverviewAccess): Promise<AuthorizedKnowledgeGraph> {
  if (!access.purpose.trim() || !access.recipient.trim()) return { nodes: [], edges: [], pendingProposals: [], questionConceptLinks: [] };
  const openEach = async <T>(rows: readonly T[], open: (row: T) => Promise<void>, ignore?: (error: unknown) => boolean) => {
    for (const row of rows) {
      try { await open(row); } catch (error) { if (!isKnowledgeUnavailable(access, error) && !ignore?.(error)) throw error; }
    }
  };
  const sourcesOk = async (uses: readonly KnowledgeSourceUse[]) =>
    allExternalSourcesOk(access, await Promise.all(uses.map(use => readKnowledgeUse(access, use))));
  const [liveRows, pendingResult] = await Promise.all([
    listLiveFactRows(tx, { types: [assetType, workspaceEntryType, knowledgeEdgeType], order: 'id' }),
    listPendingProposals(tx, 1024),
  ]);
  const { conceptRows, edgeRows, legacyLinkRows } = graphCandidates(liveRows);
  const proposalRows = pendingResult.rows.filter(row => graphProposalCommandSet.has(row.type)).slice(0, 128);
  const preloadIds = [...conceptRows.map(r => r.id), ...edgeRows.map(r => r.id), ...legacyLinkRows];
  if (preloadIds.length) await access.read.preloadFollowing?.(preloadIds);

  type Hub = Omit<KnowledgeGraphNodeDraft, 'counts'>;
  type Resources = { [K in keyof KnowledgeGraphNodeCounts]: Set<string> };
  const nodeMap = new Map<FactId, Hub & { resources: Resources }>();
  const aliasToCanonical = new Map<FactId, FactId>();
  const registerNode = (node: Hub) => getOrInit(nodeMap, node.id, (): Hub & { resources: Resources } => ({
    ...node, resources: { questions: new Set(), textbooks: new Set(), notes: new Set(), externalBlocks: new Set() },
  }));
  await openEach(conceptRows, async ({ id, type }) => {
    if (type === assetType) {
      const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
      for (const ref of redirects) aliasToCanonical.set(ref.id, snapshot.ref.id);
      registerNode({
        id: snapshot.ref.id, rev: snapshot.ref.rev, factType: assetType, entityKind: entity.kind,
        title: entity.canonicalName, aliases: [...entity.aliases], summary: assetSummary(parseAsset(snapshot.value)),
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
  const variantQuestionLinks: (Omit<QuestionConceptLink, 'conceptId'> & { readonly baseId: FactId })[] = [];
  const canonicalId = (id: FactId) => aliasToCanonical.get(id) ?? id;
  const resolveHub = (endpoint: KnowledgeEndpoint) =>
    isHubKind(endpoint.kind) && endpoint.blockId === undefined ? nodeMap.get(canonicalId(endpoint.sourceUse.id)) : undefined;
  const directConcepts = new Map<FactId, Set<FactId>>();
  const seenQC = new Set<string>();
  const linkQuestion = (conceptId: FactId, ref: FactSnapshot['ref'], edgeRef: QuestionConceptLink['edgeRef']) => {
    const { id: questionId, rev: questionRev } = ref;
    seenQC.add(`${questionId}:${conceptId}`);
    addSetValue(directConcepts, questionId, conceptId);
    questionConceptLinks.push({ questionId, questionRev, conceptId, edgeRef });
  };
  const recordResourceLink = async (
    { id: conceptId, resources: bucket }: Hub & { resources: Resources },
    resource: KnowledgeEndpoint, edgeRef: QuestionConceptLink['edgeRef'], edgeKind: KnowledgeEdgeKind,
  ) => {
    if (isHubKind(resource.kind)) return;
    if (resource.kind === 'question') {
      const opened = await openKnowledgeQuestion(access, resource.sourceUse);
      if (!opened) return;
      bucket.questions.add(opened.ref.id);
      if (['targets_concept', 'related_to', 'addresses_pitfall'].includes(edgeKind)) linkQuestion(conceptId, opened.ref, edgeRef);
      return;
    }
    const fact = await readKnowledgeUse(access, resource.sourceUse);
    const resourceKey = `${fact.ref.id}#${resource.blockId ?? ''}`;
    if (isExternalSourceFact(fact)) {
      if (await access.verifyFact?.(fact)) bucket.externalBlocks.add(resourceKey);
    } else if (resource.kind === 'chapter') {
      const current = await access.read.fact(fact.ref.id, { mode: 'following' });
      if (current.type === textbookPageType) {
        const page = textbookPageFrom(current);
        if (page.archived) return;
        await checkTextbookBasis(access.read, page.basis ?? []);
      } else if (current.type === assetType) await checkTextbookBasis(access.read, parseAsset(current.value).basis ?? []);
      bucket.textbooks.add(resourceKey);
    } else if (resource.kind === 'note' && !(fact.type === workspaceEntryType && access.verifyFact && !await access.verifyFact(fact))) {
      bucket.notes.add(resourceKey);
    }
  };

  const recordLegacyRelation = async (id: FactId) => {
    const opened = await openLegacyWorkspaceEntry(access, id);
    if (opened?.value.kind !== 'relation') return;
    const links = readLinkStrings(opened.value);
    if (links.length !== 2) return;
    const [fromId, toId] = [canonicalId(factId(links[0]!)), canonicalId(factId(links[1]!))];
    const { ref } = opened.fact;
    if (!nodeMap.has(fromId) || !nodeMap.has(toId) || edgesById.has(ref.id)) return;
    edgesById.set(ref.id, {
      id: ref.id, rev: ref.rev, kind: 'related_to', fromId, toId, scope: 'workspace',
      verified: false, verificationMethod: null, confidence: null, sourceRefs: [],
    });
  };
  await openEach(edgeRows, async ({ id, type }) => {
    if (type !== knowledgeEdgeType) return recordLegacyRelation(id);
    const opened = await openKnowledgeWalkEdge(access, id, { mode: 'following', classifyMalformed: true });
    if (!opened) return;
    const { fact, original, projected } = opened;
    if (!await sourcesOk(original.sourceUses)) return;
    const proof = original.verification && await readKnowledgeUse(access, original.verification);
    const verificationMethod = proof ? parseEdgeEvidence(proof.value).method : null;
    const { from, to, kind } = projected;
    const [fromConcept, toConcept] = [resolveHub(from), resolveHub(to)];
    const wholeQuestions = wholeQuestion(from) && wholeQuestion(to);
    if ((fromConcept && toConcept) || (kind === 'part_of' && wholeQuestions)) {
      if (edgesById.has(fact.ref.id)) return;
      edgesById.set(fact.ref.id, {
        id: fact.ref.id, rev: fact.ref.rev, kind,
        fromId: fromConcept?.id ?? from.sourceUse.id, toId: toConcept?.id ?? to.sourceUse.id, scope: projected.scope,
        verified: Boolean(original.verification), verificationMethod, confidence: projected.confidence ?? null,
        sourceRefs: original.sourceUses, ...compact({ motifBridge: projected.motifBridge }),
      });
      return;
    }
    const edgeRef = { id: fact.ref.id, rev: fact.ref.rev, type: knowledgeEdgeType };
    if (fromConcept) return recordResourceLink(fromConcept, to, edgeRef, kind);
    if (toConcept) return recordResourceLink(toConcept, from, edgeRef, kind);
    if (kind === 'variant_of' && wholeQuestions) {
      const variant = await openKnowledgeQuestion(access, from.sourceUse);
      if (!variant) return;
      const base = await openKnowledgeQuestion(access, to.sourceUse);
      if (!base || variant.ref.id === base.ref.id) return;
      variantQuestionLinks.push({ questionId: variant.ref.id, questionRev: variant.ref.rev, baseId: base.ref.id, edgeRef });
    }
  });

  await openEach(legacyLinkRows, async id => {
    const opened = await openLegacyWorkspaceEntry(access, id);
    if (!opened || !legacyResource(opened.value.kind)) return;
    const { ref } = opened.fact;
    for (const link of readLinkStrings(opened.value)) {
      const target = nodeMap.get(canonicalId(factId(link)));
      if (!target) continue;
      if (opened.value.kind === 'question') {
        target.resources.questions.add(ref.id);
        linkQuestion(target.id, ref, { id: ref.id, rev: ref.rev, type: workspaceEntryType });
      } else target.resources.notes.add(`${ref.id}#`);
    }
  });

  for (const { questionId, questionRev, baseId, edgeRef } of variantQuestionLinks) {
    for (const conceptId of directConcepts.get(baseId) ?? []) {
      const k = `${questionId}:${conceptId}`;
      if (seenQC.has(k)) continue;
      seenQC.add(k);
      nodeMap.get(conceptId)!.resources.questions.add(questionId);
      questionConceptLinks.push({ questionId, questionRev, conceptId, edgeRef });
    }
  }

  const pendingProposals: KnowledgeGraphProposal[] = [];
  await openEach(proposalRows, async ({ id: proposalId, type: commandType, input, created_tick: createdTick }) => {
    const base = { proposalId, commandType, status: 'pending' as const, createdTick };
    if (commandType === createKnowledgeEdgeCommand) {
      const { edge, purpose } = parseEdgeWrite(input);
      const opened = await verifyKnowledgeEdgeProposal(access, edge, purpose);
      if (!await allExternalSourcesOk(access, opened)) return;
      const lookup = (use: KnowledgeSourceUse) => opened.find(f => f.ref.id === use.id && f.ref.rev === use.rev)
        ?? opened.find(f => f.ref.id === use.id && f.ref.rev > use.rev);
      const [fromFact, toFact] = [lookup(edge.from.sourceUse), lookup(edge.to.sourceUse)];
      if (!fromFact || !toFact || knowledgeEndpointKind(fromFact) !== edge.from.kind || knowledgeEndpointKind(toFact) !== edge.to.kind) return;
      const [fromTitle, toTitle] = [factTitle(fromFact), factTitle(toFact)];
      const action = (decision: 'accept' | 'reject'): KnowledgeGraphProposalAction =>
        ({ method: 'POST', path: `/api/workspace/relations/proposals/${proposalId}`, body: { decision } });
      pendingProposals.push({
        ...base, edgeKind: edge.kind, scope: edge.scope,
        fromId: canonicalId(fromFact.ref.id), fromTitle, toId: canonicalId(toFact.ref.id), toTitle,
        summary: `${fromTitle} 与 ${toTitle}（${knowledgeEdgeLabels[edge.kind]}）`,
        actions: { accept: action('accept'), reject: action('reject') },
      });
    } else if (commandType === createEntityCommand) {
      const { id, sources, entity } = parseCreateKnowledgeEntity(input);
      if (!await sourcesOk(sources)) return;
      pendingProposals.push({ ...base, targetId: id, summary: `新建概念：${entity.canonicalName}` });
    } else {
      const change = commandType === mergeEntityCommand ? parseMergeKnowledgeEntity(input) : parseGraphEvolution(input);
      const current = async (id: FactId, rev: Revision) => {
        const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
        return !redirects.length && snapshot.ref.rev === rev ? { id: snapshot.ref.id, title: entity.canonicalName } : undefined;
      };
      const target = current(change.id, change.expectedRev);
      if ('into' in change) {
        const [from, to] = await Promise.all([target, current(change.into, change.targetRev)]);
        if (!from || !to) return;
        const summary = `合并概念：${from.title} → ${to.title}`;
        pendingProposals.push({ ...base, fromId: from.id, fromTitle: from.title, toId: to.id, toTitle: to.title, summary });
        return;
      }
      const node = await target;
      if (!node) return;
      for (const child of change.children) for (const use of child.sources) await readKnowledgeUse(access, use);
      const summary = `拆分概念：${node.title} → ${change.children.map(c => c.entity.canonicalName).join('、')}`;
      pendingProposals.push({ ...base, targetId: node.id, summary });
    }
  }, error => error instanceof Error && /无效|缺少|冲突|合并|拆分/.test(error.message));

  const nodes = Array.from(nodeMap.values(), ({ resources, ...node }) => {
    const { questions, textbooks, notes, externalBlocks } = resources;
    const counts = { questions: questions.size, textbooks: textbooks.size, notes: notes.size, externalBlocks: externalBlocks.size };
    return { ...node, counts };
  });
  nodes.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const edges = [...edgesById.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { nodes, edges, pendingProposals, questionConceptLinks };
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
    if (error instanceof FactNotFoundError || error instanceof AssetBasisError || isUnavailableError(error) ||
        (error instanceof Error && /无效|缺少|冲突|版本/.test(error.message))) return undefined;
    throw error;
  }
}
