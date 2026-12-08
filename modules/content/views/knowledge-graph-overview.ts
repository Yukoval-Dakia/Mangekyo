import {
  FactNotFoundError, factId, listLiveFactRows, listPendingProposals,
  type FactId, type FactSnapshot, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { AssetBasisError, assetSummary, assetType, checkTextbookBasis, parseAsset } from './asset-contract.ts';
import { addSetValue, getOrInit } from './content-guard.ts';
import { evolveGraphCommand, parseGraphEvolution } from './graph-evolution.ts';
import {
  createKnowledgeEdgeCommand, KnowledgeEdgeBasisError, knowledgeEdgeLabels, knowledgeEdgeType, knowledgeEndpointKind,
  openKnowledgeWalkEdge, parseEdgeEvidence, parseEdgeWrite, readKnowledgeUse, verifyKnowledgeEdgeProposal, workspaceEntryType,
  type KnowledgeEdgeKind, type KnowledgeEndpoint, type KnowledgeMotifBridge, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { openKnowledgeEntity } from './knowledge-entity.ts';
import { parseCreateKnowledgeEntity, parseMergeKnowledgeEntity } from '../knowledge-entity-writes.ts';
import { isKnowledgeUnavailable, openKnowledgeQuestion, type KnowledgeReadAccess } from './knowledge-reads.ts';
import { compact, isPlainObject, record } from './parse.ts';
import { parseTextbookRevision } from '../textbook-edits.ts';
import { textbookPageFrom, textbookPageType } from './textbook-page.ts';

export type ContentReadScope = ReadTransaction;
export type KnowledgeGraphOverviewAccess = KnowledgeReadAccess & {
  readonly preloadFollowing?: (ids: readonly FactId[]) => Promise<void>;
  readonly verifyLegacyBasis?: (id: FactId, fact: FactSnapshot) => Promise<boolean>;
  readonly openExternalSource?: (fact: FactSnapshot) => Promise<FactSnapshot | undefined>;
};
export type KnowledgeGraphNodeCounts = { readonly questions: number; readonly textbooks: number; readonly notes: number; readonly externalBlocks: number };
export type KnowledgeGraphMastery = {
  readonly status: 'steady' | 'fading' | 'fragile' | 'unknown'; readonly retrievability: number | null;
  readonly independentCount: number; readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
  readonly recentPaperReview?: {
    readonly correct: number; readonly incorrect: number; readonly independence: 'unknown';
    readonly basisRefs: readonly { readonly id: FactId; readonly rev: Revision; readonly type: string }[];
  };
  readonly reason?: 'no-independent-evidence' | 'incomplete-coverage' | 'unavailable';
};
export type KnowledgeGraphHubKind = 'concept' | 'archetype' | 'method';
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
const hubKindSet: ReadonlySet<string> = new Set(['concept', 'archetype', 'method']);
const isHubKind = (kind: unknown): kind is KnowledgeGraphHubKind => typeof kind === 'string' && hubKindSet.has(kind);
const readLinkStrings = (value: Record<string, unknown>) =>
  Array.isArray(value.links) ? value.links.filter((item): item is string => typeof item === 'string') : [];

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

const isExternalSourceFact = (fact: FactSnapshot): boolean =>
  fact.type === 'capture.source' && isPlainObject(fact.value) &&
  (fact.value.kind === 'external' || typeof fact.value.sourceSelectionId === 'string' || typeof fact.value.connectorId === 'string');

const verifyExternalSource = (access: KnowledgeGraphOverviewAccess, fact: FactSnapshot) =>
  !isExternalSourceFact(fact) ? Promise.resolve(fact) : access.openExternalSource ? access.openExternalSource(fact) : Promise.resolve(undefined);

async function allExternalSourcesOk(access: KnowledgeGraphOverviewAccess, facts: readonly FactSnapshot[]): Promise<boolean> {
  for (const fact of facts) if (!await verifyExternalSource(access, fact)) return false;
  return true;
}

async function openLegacyWorkspaceEntry(access: KnowledgeGraphOverviewAccess, id: FactId) {
  const fact = await access.read.fact(id, { mode: 'following' });
  if (fact.type !== workspaceEntryType || (access.verifyLegacyBasis && !await access.verifyLegacyBasis(id, fact))) return undefined;
  return { fact, value: record(fact.value) };
}

export async function readAuthorizedKnowledgeGraph(tx: ContentReadScope, access: KnowledgeGraphOverviewAccess): Promise<AuthorizedKnowledgeGraph> {
  if (!access.purpose.trim() || !access.recipient.trim()) return { nodes: [], edges: [], pendingProposals: [], questionConceptLinks: [] };
  const tryOpen = async (run: () => Promise<void>, ignore?: (error: unknown) => boolean) => {
    try { await run(); } catch (error) { if (!isKnowledgeUnavailable(access, error) && !ignore?.(error)) throw error; }
  };
  const [liveRows, pendingResult] = await Promise.all([
    listLiveFactRows(tx, { types: [assetType, workspaceEntryType, knowledgeEdgeType], order: 'id' }),
    listPendingProposals(tx, 1024),
  ]);
  const conceptRows: { id: FactId; type: string }[] = [];
  const edgeRows: { id: FactId; type: string }[] = [];
  const legacyLinkRows: FactId[] = [];
  for (const row of liveRows) {
    const data = isPlainObject(row.data) ? row.data : undefined;
    if ((row.type === assetType || row.type === workspaceEntryType) && isHubKind(data?.kind) && conceptRows.length < 512) conceptRows.push({ id: row.id, type: row.type });
    if ((row.type === knowledgeEdgeType || (row.type === workspaceEntryType && data?.kind === 'relation')) && edgeRows.length < 1024) edgeRows.push({ id: row.id, type: row.type });
    if (row.type === workspaceEntryType && (data?.kind === 'question' || data?.kind === 'page') && Array.isArray(data.links) && data.links.length > 0 && legacyLinkRows.length < 512) legacyLinkRows.push(row.id);
  }
  const proposalRows = pendingResult.rows.filter(row => graphProposalCommandSet.has(row.type)).slice(0, 128);
  const preloadIds = [...conceptRows.map(r => r.id), ...edgeRows.map(r => r.id), ...legacyLinkRows];
  if (preloadIds.length) await access.preloadFollowing?.(preloadIds);

  const nodeMap = new Map<FactId, Omit<KnowledgeGraphNodeDraft, 'counts'>>();
  const aliasToCanonical = new Map<FactId, FactId>();
  const countsByConcept = new Map<FactId, { questions: Set<string>; textbooks: Set<string>; notes: Set<string>; externalBlocks: Set<string> }>();
  const ensureCounts = (id: FactId) => getOrInit(countsByConcept, id, () => ({ questions: new Set(), textbooks: new Set(), notes: new Set(), externalBlocks: new Set() }));
  const registerNode = (node: Omit<KnowledgeGraphNodeDraft, 'counts'>) => {
    if (nodeMap.has(node.id)) return;
    nodeMap.set(node.id, node);
    ensureCounts(node.id);
  };

  for (const { id, type } of conceptRows) await tryOpen(async () => {
    if (type === assetType) {
      const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
      if (!isHubKind(entity.kind)) return;
      for (const ref of redirects) aliasToCanonical.set(ref.id, snapshot.ref.id);
      registerNode({
        id: snapshot.ref.id, rev: snapshot.ref.rev, factType: assetType, entityKind: entity.kind,
        title: entity.canonicalName, aliases: [...entity.aliases], summary: assetSummary(parseAsset(snapshot.value)),
        ...compact({ discipline: extractDiscipline(snapshot.value) }),
      });
    } else {
      const opened = await openLegacyWorkspaceEntry(access, id);
      if (!opened || !isHubKind(opened.value.kind) || typeof opened.value.title !== 'string') return;
      const summary = typeof opened.value.body === 'string' && opened.value.body.trim() ? opened.value.body.trim().slice(0, 200) : null;
      registerNode({
        id, rev: opened.fact.ref.rev, factType: workspaceEntryType, entityKind: opened.value.kind,
        title: opened.value.title, aliases: [], summary, ...compact({ discipline: extractDiscipline(opened.value) }),
      });
    }
  });

  const edges: KnowledgeGraphEdge[] = [];
  const questionConceptLinks: QuestionConceptLink[] = [];
  const variantQuestionLinks: { readonly variantId: FactId; readonly variantRev: Revision; readonly baseId: FactId; readonly edgeRef: { readonly id: FactId; readonly rev: Revision; readonly type: string } }[] = [];
  const seenEdges = new Set<string>();
  const canonicalId = (id: FactId) => aliasToCanonical.get(id) ?? id;
  const resolveConceptId = (endpoint: KnowledgeEndpoint): FactId | undefined =>
    isHubKind(endpoint.kind) && endpoint.blockId === undefined && nodeMap.has(canonicalId(endpoint.sourceUse.id)) ? canonicalId(endpoint.sourceUse.id) : undefined;
  const recordResourceLink = async (conceptId: FactId, resource: KnowledgeEndpoint, edgeRef: { readonly id: FactId; readonly rev: Revision; readonly type: string }, edgeKind: KnowledgeEdgeKind) => {
    const bucket = ensureCounts(conceptId);
    if (resource.kind === 'question') {
      const opened = await openKnowledgeQuestion(access, resource.sourceUse);
      if (!opened) return;
      bucket.questions.add(opened.ref.id);
      if (edgeKind === 'targets_concept' || edgeKind === 'related_to' || edgeKind === 'addresses_pitfall') {
        questionConceptLinks.push({ questionId: opened.ref.id, questionRev: opened.ref.rev, conceptId, edgeRef });
      }
      return;
    }
    const fact = await readKnowledgeUse(access, resource.sourceUse);
    if (!await verifyExternalSource(access, fact)) return;
    const resourceKey = `${fact.ref.id}#${resource.blockId ?? ''}`;
    if (isExternalSourceFact(fact)) bucket.externalBlocks.add(resourceKey);
    else if (resource.kind === 'chapter') {
      const current = await access.read.fact(fact.ref.id, { mode: 'following' });
      if (current.type === textbookPageType) {
        const page = textbookPageFrom(current);
        if (page.archived) return;
        await checkTextbookBasis(access.read, page.basis ?? []);
      } else if (current.type === assetType) await checkTextbookBasis(access.read, parseAsset(current.value).basis ?? []);
      bucket.textbooks.add(resourceKey);
    } else if (resource.kind === 'note' && !(fact.type === workspaceEntryType && access.verifyLegacyBasis && !await access.verifyLegacyBasis(fact.ref.id, fact))) {
      bucket.notes.add(resourceKey);
    }
  };

  for (const { id, type } of edgeRows) await tryOpen(async () => {
    if (type !== knowledgeEdgeType) {
      const opened = await openLegacyWorkspaceEntry(access, id);
      const links = opened?.value.kind === 'relation' ? readLinkStrings(opened.value) : [];
      if (!opened || links.length !== 2) return;
      const [fromId, toId] = [canonicalId(factId(links[0]!)), canonicalId(factId(links[1]!))];
      if (!nodeMap.has(fromId) || !nodeMap.has(toId) || seenEdges.has(opened.fact.ref.id)) return;
      seenEdges.add(opened.fact.ref.id);
      edges.push({ id: opened.fact.ref.id, rev: opened.fact.ref.rev, kind: 'related_to', fromId, toId, scope: 'workspace', verified: false, verificationMethod: null, confidence: null, sourceRefs: [] });
      return;
    }
    const opened = await openKnowledgeWalkEdge(access, id, { mode: 'following', classifyMalformed: true });
    if (!opened) return;
    const { fact, original, projected } = opened;
    if (!await allExternalSourcesOk(access, await Promise.all(original.sourceUses.map(use => readKnowledgeUse(access, use))))) return;
    const verificationMethod = original.verification ? parseEdgeEvidence((await readKnowledgeUse(access, original.verification)).value).method : null;
    const [fromConcept, toConcept] = [resolveConceptId(projected.from), resolveConceptId(projected.to)];
    const wholeQuestions = projected.from.kind === 'question' && projected.to.kind === 'question' && !projected.from.blockId && !projected.to.blockId;
    if ((fromConcept && toConcept) || (projected.kind === 'part_of' && wholeQuestions)) {
      if (seenEdges.has(fact.ref.id)) return;
      seenEdges.add(fact.ref.id);
      edges.push({
        id: fact.ref.id, rev: fact.ref.rev, kind: projected.kind,
        fromId: fromConcept ?? projected.from.sourceUse.id, toId: toConcept ?? projected.to.sourceUse.id, scope: projected.scope,
        verified: Boolean(original.verification), verificationMethod, confidence: projected.confidence ?? null,
        sourceRefs: original.sourceUses, ...compact({ motifBridge: projected.motifBridge }),
      });
      return;
    }
    const edgeRef = { id: fact.ref.id, rev: fact.ref.rev, type: knowledgeEdgeType };
    if (fromConcept && !isHubKind(projected.to.kind)) await recordResourceLink(fromConcept, projected.to, edgeRef, projected.kind);
    else if (toConcept && !isHubKind(projected.from.kind)) await recordResourceLink(toConcept, projected.from, edgeRef, projected.kind);
    else if (projected.kind === 'variant_of' && wholeQuestions) {
      const variantOpened = await openKnowledgeQuestion(access, projected.from.sourceUse);
      const baseOpened = variantOpened ? await openKnowledgeQuestion(access, projected.to.sourceUse) : null;
      if (variantOpened && baseOpened && variantOpened.ref.id !== baseOpened.ref.id) {
        variantQuestionLinks.push({ variantId: variantOpened.ref.id, variantRev: variantOpened.ref.rev, baseId: baseOpened.ref.id, edgeRef });
      }
    }
  });

  for (const id of legacyLinkRows) await tryOpen(async () => {
    const opened = await openLegacyWorkspaceEntry(access, id);
    if (!opened || (opened.value.kind !== 'question' && opened.value.kind !== 'page')) return;
    for (const link of readLinkStrings(opened.value)) {
      const target = canonicalId(factId(link));
      if (!nodeMap.has(target)) continue;
      const bucket = ensureCounts(target);
      if (opened.value.kind === 'question') {
        bucket.questions.add(opened.fact.ref.id);
        questionConceptLinks.push({ questionId: opened.fact.ref.id, questionRev: opened.fact.ref.rev, conceptId: target, edgeRef: { id: opened.fact.ref.id, rev: opened.fact.ref.rev, type: workspaceEntryType } });
      } else bucket.notes.add(`${opened.fact.ref.id}#`);
    }
  });

  if (variantQuestionLinks.length && questionConceptLinks.length) {
    const directConcepts = new Map<FactId, Set<FactId>>();
    const seenQC = new Set<string>();
    for (const link of questionConceptLinks) {
      seenQC.add(`${link.questionId}:${link.conceptId}`);
      addSetValue(directConcepts, link.questionId, link.conceptId);
    }
    for (const { variantId, variantRev, baseId, edgeRef } of variantQuestionLinks) {
      for (const conceptId of directConcepts.get(baseId) ?? []) {
        const k = `${variantId}:${conceptId}`;
        if (seenQC.has(k)) continue;
        seenQC.add(k);
        ensureCounts(conceptId).questions.add(variantId);
        questionConceptLinks.push({ questionId: variantId, questionRev: variantRev, conceptId, edgeRef });
      }
    }
  }

  const pendingProposals: KnowledgeGraphProposal[] = [];
  const proposalBase = (row: (typeof proposalRows)[number]) => ({ proposalId: row.id, commandType: row.type, status: 'pending' as const, createdTick: row.created_tick });
  const pushMergeProposal = async (row: (typeof proposalRows)[number], parsed: { id: FactId; into: FactId; expectedRev: Revision; targetRev: Revision }) => {
    const [from, to] = await Promise.all([openKnowledgeEntity(access.read, parsed.id), openKnowledgeEntity(access.read, parsed.into)]);
    if (from.redirects.length || to.redirects.length || from.snapshot.ref.rev !== parsed.expectedRev || to.snapshot.ref.rev !== parsed.targetRev) return;
    pendingProposals.push({
      ...proposalBase(row), fromId: from.snapshot.ref.id, fromTitle: from.entity.canonicalName,
      toId: to.snapshot.ref.id, toTitle: to.entity.canonicalName, summary: `合并概念：${from.entity.canonicalName} → ${to.entity.canonicalName}`,
    });
  };
  for (const row of proposalRows) await tryOpen(async () => {
    if (row.type === createKnowledgeEdgeCommand) {
      const { edge, purpose } = parseEdgeWrite(row.input);
      const opened = await verifyKnowledgeEdgeProposal(access, edge, purpose);
      if (!await allExternalSourcesOk(access, opened)) return;
      const lookup = (use: KnowledgeSourceUse) => opened.find(f => f.ref.id === use.id && f.ref.rev === use.rev) ?? opened.find(f => f.ref.id === use.id && f.ref.rev > use.rev);
      const [fromFact, toFact] = [lookup(edge.from.sourceUse), lookup(edge.to.sourceUse)];
      if (!fromFact || !toFact || knowledgeEndpointKind(fromFact) !== edge.from.kind || knowledgeEndpointKind(toFact) !== edge.to.kind) return;
      const [fromTitle, toTitle, actionPath] = [factTitle(fromFact), factTitle(toFact), `/api/workspace/relations/proposals/${row.id}`];
      pendingProposals.push({
        ...proposalBase(row), edgeKind: edge.kind, scope: edge.scope,
        fromId: canonicalId(fromFact.ref.id), fromTitle, toId: canonicalId(toFact.ref.id), toTitle,
        summary: `${fromTitle} 与 ${toTitle}（${knowledgeEdgeLabels[edge.kind]}）`,
        actions: { accept: { method: 'POST', path: actionPath, body: { decision: 'accept' } }, reject: { method: 'POST', path: actionPath, body: { decision: 'reject' } } },
      });
    } else if (row.type === evolveGraphCommand) {
      const evolution = parseGraphEvolution(row.input);
      if (evolution.action === 'merge') await pushMergeProposal(row, evolution);
      else {
        const target = await openKnowledgeEntity(access.read, evolution.id);
        if (target.redirects.length || target.snapshot.ref.rev !== evolution.expectedRev) return;
        for (const child of evolution.children) for (const use of child.sources) await readKnowledgeUse(access, use);
        pendingProposals.push({ ...proposalBase(row), targetId: target.snapshot.ref.id, summary: `拆分概念：${target.entity.canonicalName} → ${evolution.children.map(c => c.entity.canonicalName).join('、')}` });
      }
    } else if (row.type === createEntityCommand) {
      const parsed = parseCreateKnowledgeEntity(row.input);
      if (!await allExternalSourcesOk(access, await Promise.all(parsed.sources.map(use => readKnowledgeUse(access, use))))) throw new KnowledgeEdgeBasisError('外部来源依据不可用。');
      pendingProposals.push({ ...proposalBase(row), targetId: parsed.id, summary: `新建概念：${parsed.entity.canonicalName}` });
    } else if (row.type === mergeEntityCommand) await pushMergeProposal(row, parseMergeKnowledgeEntity(row.input));
  }, error => error instanceof Error && /无效|缺少|冲突|合并|拆分/.test(error.message));

  const nodes = [...nodeMap.values()].sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id)).map(node => {
    const b = ensureCounts(node.id);
    return { ...node, counts: { questions: b.questions.size, textbooks: b.textbooks.size, notes: b.notes.size, externalBlocks: b.externalBlocks.size } };
  });
  edges.sort((a, b) => a.id.localeCompare(b.id));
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
