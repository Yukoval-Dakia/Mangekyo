import { FactNotFoundError, factId, type FactId, type FactSnapshot, type LearnerId, type Revision, type Tick } from '@mangekyo/kernel';
import { AssetBasisError, assetSummary, assetType, checkTextbookBasis, parseAsset } from './asset-contract.ts';
import { addSetValue } from './content-guard.ts';
import { evolveGraphCommand, parseGraphEvolution } from './graph-evolution.ts';
import {
  createKnowledgeEdgeCommand, KnowledgeEdgeBasisError, knowledgeEdgeLabels, knowledgeEdgeType, knowledgeEndpointKind,
  openKnowledgeWalkEdge, parseEdgeEvidence, parseEdgeWrite, readKnowledgeUse, verifyKnowledgeEdgeProposal, workspaceEntryType,
  type KnowledgeEdgeKind, type KnowledgeEndpoint, type KnowledgeMotifBridge, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { openKnowledgeEntity } from './knowledge-entity.ts';
import { parseCreateKnowledgeEntity, parseMergeKnowledgeEntity } from '../knowledge-entity-writes.ts';
import { isKnowledgeUnavailable, openKnowledgeQuestion, type KnowledgeReadAccess } from './knowledge-reads.ts';
import { record } from './parse.ts';
import { parseTextbookRevision } from '../textbook-edits.ts';
import { textbookPageFrom, textbookPageType } from './textbook-page.ts';

export type ContentReadScope = {
  readonly learner: LearnerId;
  query<Row>(sql: string, params: readonly (string | number | null | readonly string[])[]): Promise<{ readonly rows: readonly Row[] }>;
};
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
const defaultUnknownMastery: KnowledgeGraphMastery = { status: 'unknown', retrievability: null, independentCount: 0, basisRefs: [], reason: 'no-independent-evidence' };
const hubKindSet: ReadonlySet<string> = new Set(['concept', 'archetype', 'method']);
const isHubKind = (kind: unknown): kind is KnowledgeGraphHubKind => typeof kind === 'string' && hubKindSet.has(kind);
const readLinkStrings = (value: Record<string, unknown>) =>
  Array.isArray(value.links) ? value.links.filter((item): item is string => typeof item === 'string') : [];

function extractDiscipline(raw: unknown): string | undefined {
  try {
    const rec = record(raw);
    for (const k of ['discipline', 'subject'] as const) if (typeof rec[k] === 'string' && rec[k].trim()) return rec[k].trim();
    for (const tag of Array.isArray(rec.tags) ? rec.tags : []) {
      const m = typeof tag === 'string' ? /^(?:discipline|subject|学科)\s*[:：]\s*(.+)$/i.exec(tag.trim()) : null;
      if (m?.[1]?.trim()) return m[1].trim();
    }
  } catch { /* fall through */ }
  return undefined;
}

function factTitle(fact: FactSnapshot): string {
  try {
    const v = record(fact.value);
    for (const k of ['title', 'canonicalName'] as const) if (typeof v[k] === 'string' && v[k].trim()) return v[k].trim();
  } catch { /* fall through */ }
  return fact.ref.id;
}

function isExternalSourceFact(fact: FactSnapshot): boolean {
  if (fact.type !== 'capture.source') return false;
  try {
    const rec = record(fact.value);
    return rec.kind === 'external' || typeof rec.sourceSelectionId === 'string' || typeof rec.connectorId === 'string';
  } catch {
    return false;
  }
}

const verifyExternalSource = (access: KnowledgeGraphOverviewAccess, fact: FactSnapshot) =>
  !isExternalSourceFact(fact) ? Promise.resolve(fact) : access.openExternalSource ? access.openExternalSource(fact) : Promise.resolve(undefined);

async function openLegacyWorkspaceEntry(access: KnowledgeGraphOverviewAccess, id: FactId) {
  const fact = await access.read.fact(id, { mode: 'following' });
  if (fact.type !== workspaceEntryType) return undefined;
  if (access.verifyLegacyBasis && !await access.verifyLegacyBasis(id, fact)) return undefined;
  return { fact, value: record(fact.value) };
}

const activeFactsJoin = `FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)`;

export async function readAuthorizedKnowledgeGraph(tx: ContentReadScope, access: KnowledgeGraphOverviewAccess): Promise<AuthorizedKnowledgeGraph> {
  if (!access.purpose.trim() || !access.recipient.trim()) return { nodes: [], edges: [], pendingProposals: [], questionConceptLinks: [] };

  const [conceptRows, edgeRows, legacyLinkRows, proposalRows] = await Promise.all([
    tx.query<{ id: string; type: string }>(`SELECT f.id, f.type ${activeFactsJoin} AND f.type IN ($2,$3) AND r.data->>'kind' IN ('concept','archetype','method') ORDER BY f.id LIMIT 512`, [tx.learner, assetType, workspaceEntryType]),
    tx.query<{ id: string; type: string }>(`SELECT f.id, f.type ${activeFactsJoin} AND (f.type=$2 OR (f.type=$3 AND r.data->>'kind'='relation')) ORDER BY f.id LIMIT 1024`, [tx.learner, knowledgeEdgeType, workspaceEntryType]),
    tx.query<{ id: string }>(`SELECT f.id ${activeFactsJoin} AND f.type=$2 AND r.data->>'kind' IN ('question','page') AND jsonb_typeof(r.data->'links')='array' AND jsonb_array_length(r.data->'links')>0 ORDER BY f.id LIMIT 512`, [tx.learner, workspaceEntryType]),
    tx.query<{ id: string; type: string; input: unknown; createdTick: Tick }>(`SELECT p.command_id AS id, c.type, p.input, p.created_tick::text AS "createdTick" FROM proposals p JOIN commands c ON (c.learner_id,c.id)=(p.learner_id,p.command_id) WHERE p.learner_id=$1 AND p.state='pending' AND c.type=ANY($2::text[]) ORDER BY p.created_tick DESC, p.command_id LIMIT 128`, [tx.learner, [...graphProposalCommands]]),
  ]);
  const preloadIds = [...conceptRows.rows, ...edgeRows.rows, ...legacyLinkRows.rows].map(row => factId(row.id));
  if (preloadIds.length) await access.preloadFollowing?.(preloadIds);

  const nodeMap = new Map<FactId, Omit<KnowledgeGraphNodeDraft, 'counts'>>();
  const aliasToCanonical = new Map<FactId, FactId>();
  const countsByConcept = new Map<FactId, { questions: Set<string>; textbooks: Set<string>; notes: Set<string>; externalBlocks: Set<string> }>();
  const ensureCounts = (id: FactId) => {
    let bucket = countsByConcept.get(id);
    if (!bucket) {
      bucket = { questions: new Set(), textbooks: new Set(), notes: new Set(), externalBlocks: new Set() };
      countsByConcept.set(id, bucket);
    }
    return bucket;
  };
  const registerNode = (node: Omit<KnowledgeGraphNodeDraft, 'counts'>) => {
    if (nodeMap.has(node.id)) return;
    nodeMap.set(node.id, node);
    ensureCounts(node.id);
  };

  for (const row of conceptRows.rows) {
    const id = factId(row.id);
    try {
      if (row.type === assetType) {
        const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
        if (!isHubKind(entity.kind)) continue;
        for (const ref of redirects) aliasToCanonical.set(ref.id, snapshot.ref.id);
        const discipline = extractDiscipline(snapshot.value);
        registerNode({
          id: snapshot.ref.id, rev: snapshot.ref.rev, factType: assetType, entityKind: entity.kind,
          title: entity.canonicalName, aliases: [...entity.aliases], summary: assetSummary(parseAsset(snapshot.value)),
          ...(discipline ? { discipline } : {}),
        });
      } else {
        const opened = await openLegacyWorkspaceEntry(access, id);
        if (!opened || !isHubKind(opened.value.kind) || typeof opened.value.title !== 'string') continue;
        const summary = typeof opened.value.body === 'string' && opened.value.body.trim() ? opened.value.body.trim().slice(0, 200) : null;
        const discipline = extractDiscipline(opened.value);
        registerNode({
          id, rev: opened.fact.ref.rev, factType: workspaceEntryType, entityKind: opened.value.kind,
          title: opened.value.title, aliases: [], summary, ...(discipline ? { discipline } : {}),
        });
      }
    } catch (error) {
      if (!isKnowledgeUnavailable(access, error)) throw error;
    }
  }

  const edges: KnowledgeGraphEdge[] = [];
  const questionConceptLinks: QuestionConceptLink[] = [];
  const variantQuestionLinks: { readonly variantId: FactId; readonly variantRev: Revision; readonly baseId: FactId; readonly edgeRef: { readonly id: FactId; readonly rev: Revision; readonly type: string } }[] = [];
  const seenEdges = new Set<string>();
  const resolveConceptId = (endpoint: KnowledgeEndpoint): FactId | undefined => {
    if (!isHubKind(endpoint.kind) || endpoint.blockId !== undefined) return undefined;
    const mapped = aliasToCanonical.get(endpoint.sourceUse.id) ?? endpoint.sourceUse.id;
    return nodeMap.has(mapped) ? mapped : undefined;
  };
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
    if (isExternalSourceFact(fact)) {
      bucket.externalBlocks.add(`${fact.ref.id}#${resource.blockId ?? ''}`);
      return;
    }
    if (resource.kind === 'chapter') {
      const current = await access.read.fact(fact.ref.id, { mode: 'following' });
      if (current.type === textbookPageType) {
        const page = textbookPageFrom(current);
        if (page.archived) return;
        await checkTextbookBasis(access.read, page.basis ?? []);
      } else if (current.type === assetType) {
        await checkTextbookBasis(access.read, parseAsset(current.value).basis ?? []);
      }
      bucket.textbooks.add(`${fact.ref.id}#${resource.blockId ?? ''}`);
    } else if (resource.kind === 'note') {
      if (fact.type === workspaceEntryType && access.verifyLegacyBasis && !await access.verifyLegacyBasis(fact.ref.id, fact)) return;
      bucket.notes.add(`${fact.ref.id}#${resource.blockId ?? ''}`);
    }
  };

  for (const row of edgeRows.rows) {
    const id = factId(row.id);
    try {
      if (row.type === knowledgeEdgeType) {
        const opened = await openKnowledgeWalkEdge(access, id, { mode: 'following', classifyMalformed: true });
        if (!opened) continue;
        const { fact, original, projected } = opened;
        let externalOk = true;
        for (const use of original.sourceUses) {
          if (!await verifyExternalSource(access, await readKnowledgeUse(access, use))) {
            externalOk = false;
            break;
          }
        }
        if (!externalOk) continue;
        const verificationMethod = original.verification ? parseEdgeEvidence((await readKnowledgeUse(access, original.verification)).value).method : null;
        const fromConcept = resolveConceptId(projected.from);
        const toConcept = resolveConceptId(projected.to);
        const questionPart = projected.kind === 'part_of' && projected.from.kind === 'question' && projected.to.kind === 'question' && !projected.from.blockId && !projected.to.blockId;
        if ((fromConcept && toConcept) || questionPart) {
          if (!seenEdges.has(fact.ref.id)) {
            seenEdges.add(fact.ref.id);
            edges.push({
              id: fact.ref.id, rev: fact.ref.rev, kind: projected.kind,
              fromId: fromConcept ?? projected.from.sourceUse.id, toId: toConcept ?? projected.to.sourceUse.id, scope: projected.scope,
              verified: Boolean(original.verification), verificationMethod, confidence: projected.confidence ?? null,
              sourceRefs: original.sourceUses, ...(projected.motifBridge ? { motifBridge: projected.motifBridge } : {}),
            });
          }
          continue;
        }
        const edgeRef = { id: fact.ref.id, rev: fact.ref.rev, type: knowledgeEdgeType };
        if (fromConcept && !isHubKind(projected.to.kind)) await recordResourceLink(fromConcept, projected.to, edgeRef, projected.kind);
        else if (toConcept && !isHubKind(projected.from.kind)) await recordResourceLink(toConcept, projected.from, edgeRef, projected.kind);
        else if (projected.kind === 'variant_of' && projected.from.kind === 'question' && projected.to.kind === 'question' && !projected.from.blockId && !projected.to.blockId) {
          const variantOpened = await openKnowledgeQuestion(access, projected.from.sourceUse);
          const baseOpened = variantOpened ? await openKnowledgeQuestion(access, projected.to.sourceUse) : null;
          if (variantOpened && baseOpened && variantOpened.ref.id !== baseOpened.ref.id) {
            variantQuestionLinks.push({ variantId: variantOpened.ref.id, variantRev: variantOpened.ref.rev, baseId: baseOpened.ref.id, edgeRef });
          }
        }
      } else {
        const opened = await openLegacyWorkspaceEntry(access, id);
        if (!opened || opened.value.kind !== 'relation') continue;
        const links = readLinkStrings(opened.value);
        if (links.length !== 2) continue;
        const fromId = aliasToCanonical.get(factId(links[0]!)) ?? factId(links[0]!);
        const toId = aliasToCanonical.get(factId(links[1]!)) ?? factId(links[1]!);
        if (!nodeMap.has(fromId) || !nodeMap.has(toId) || seenEdges.has(opened.fact.ref.id)) continue;
        seenEdges.add(opened.fact.ref.id);
        edges.push({ id: opened.fact.ref.id, rev: opened.fact.ref.rev, kind: 'related_to', fromId, toId, scope: 'workspace', verified: false, verificationMethod: null, confidence: null, sourceRefs: [] });
      }
    } catch (error) {
      if (!isKnowledgeUnavailable(access, error)) throw error;
    }
  }

  for (const row of legacyLinkRows.rows) {
    try {
      const opened = await openLegacyWorkspaceEntry(access, factId(row.id));
      if (!opened || (opened.value.kind !== 'question' && opened.value.kind !== 'page')) continue;
      for (const link of readLinkStrings(opened.value)) {
        const target = aliasToCanonical.get(factId(link)) ?? factId(link);
        if (!nodeMap.has(target)) continue;
        const bucket = ensureCounts(target);
        if (opened.value.kind === 'question') {
          bucket.questions.add(opened.fact.ref.id);
          questionConceptLinks.push({ questionId: opened.fact.ref.id, questionRev: opened.fact.ref.rev, conceptId: target, edgeRef: { id: opened.fact.ref.id, rev: opened.fact.ref.rev, type: workspaceEntryType } });
        } else {
          bucket.notes.add(`${opened.fact.ref.id}#`);
        }
      }
    } catch (error) {
      if (!isKnowledgeUnavailable(access, error)) throw error;
    }
  }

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
  const pushMergeProposal = async (row: { id: string; type: string; createdTick: Tick }, parsed: { id: FactId; into: FactId; expectedRev: Revision; targetRev: Revision }) => {
    const [from, to] = await Promise.all([openKnowledgeEntity(access.read, parsed.id), openKnowledgeEntity(access.read, parsed.into)]);
    if (from.redirects.length || to.redirects.length || from.snapshot.ref.rev !== parsed.expectedRev || to.snapshot.ref.rev !== parsed.targetRev) return;
    pendingProposals.push({
      proposalId: row.id, commandType: row.type, status: 'pending', createdTick: row.createdTick,
      fromId: from.snapshot.ref.id, fromTitle: from.entity.canonicalName, toId: to.snapshot.ref.id, toTitle: to.entity.canonicalName,
      summary: `合并概念：${from.entity.canonicalName} → ${to.entity.canonicalName}`,
    });
  };
  for (const row of proposalRows.rows) {
    try {
      if (row.type === createKnowledgeEdgeCommand) {
        const { edge, purpose } = parseEdgeWrite(row.input);
        const opened = await verifyKnowledgeEdgeProposal(access, edge, purpose);
        let externalOk = true;
        for (const fact of opened) {
          if (!await verifyExternalSource(access, fact)) {
            externalOk = false;
            break;
          }
        }
        if (!externalOk) continue;
        const lookup = (use: KnowledgeSourceUse) => opened.find(f => f.ref.id === use.id && f.ref.rev === use.rev) ?? opened.find(f => f.ref.id === use.id && f.ref.rev > use.rev);
        const fromFact = lookup(edge.from.sourceUse);
        const toFact = lookup(edge.to.sourceUse);
        if (!fromFact || !toFact || knowledgeEndpointKind(fromFact) !== edge.from.kind || knowledgeEndpointKind(toFact) !== edge.to.kind) continue;
        const fromTitle = factTitle(fromFact);
        const toTitle = factTitle(toFact);
        pendingProposals.push({
          proposalId: row.id, commandType: row.type, status: 'pending', createdTick: row.createdTick, edgeKind: edge.kind, scope: edge.scope,
          fromId: aliasToCanonical.get(fromFact.ref.id) ?? fromFact.ref.id, fromTitle,
          toId: aliasToCanonical.get(toFact.ref.id) ?? toFact.ref.id, toTitle,
          summary: `${fromTitle} 与 ${toTitle}（${knowledgeEdgeLabels[edge.kind]}）`,
          actions: {
            accept: { method: 'POST', path: `/api/workspace/relations/proposals/${row.id}`, body: { decision: 'accept' } },
            reject: { method: 'POST', path: `/api/workspace/relations/proposals/${row.id}`, body: { decision: 'reject' } },
          },
        });
      } else if (row.type === evolveGraphCommand) {
        const evolution = parseGraphEvolution(row.input);
        if (evolution.action === 'merge') await pushMergeProposal(row, evolution);
        else {
          const target = await openKnowledgeEntity(access.read, evolution.id);
          if (target.redirects.length || target.snapshot.ref.rev !== evolution.expectedRev) continue;
          for (const child of evolution.children) for (const use of child.sources) await readKnowledgeUse(access, use);
          pendingProposals.push({
            proposalId: row.id, commandType: row.type, status: 'pending', createdTick: row.createdTick,
            targetId: target.snapshot.ref.id, summary: `拆分概念：${target.entity.canonicalName} → ${evolution.children.map(c => c.entity.canonicalName).join('、')}`,
          });
        }
      } else if (row.type === createEntityCommand) {
        const parsed = parseCreateKnowledgeEntity(row.input);
        for (const use of parsed.sources) {
          if (!await verifyExternalSource(access, await readKnowledgeUse(access, use))) throw new KnowledgeEdgeBasisError('外部来源依据不可用。');
        }
        pendingProposals.push({ proposalId: row.id, commandType: row.type, status: 'pending', createdTick: row.createdTick, targetId: parsed.id, summary: `新建概念：${parsed.entity.canonicalName}` });
      } else if (row.type === mergeEntityCommand) {
        await pushMergeProposal(row, parseMergeKnowledgeEntity(row.input));
      }
    } catch (error) {
      if (!isKnowledgeUnavailable(access, error)) {
        if (error instanceof Error && /无效|缺少|冲突|合并|拆分/.test(error.message)) continue;
        throw error;
      }
    }
  }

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
    asOf,
    nodes: graph.nodes.map(node => ({ ...node, mastery: masteryByConcept.get(node.id) ?? defaultUnknownMastery })),
    edges: graph.edges.filter(edge => nodeIds.has(edge.fromId) && nodeIds.has(edge.toId)),
    pendingProposals: graph.pendingProposals,
  };
}

export async function openPendingTextbookProposal(read: KnowledgeReadAccess['read'], input: unknown, isUnavailableError: (error: unknown) => boolean) {
  try {
    const edit = parseTextbookRevision(input);
    if (edit.updateSource) return undefined;
    const pageFact = await read.fact(edit.id, { mode: 'following' });
    if (pageFact.type !== textbookPageType || pageFact.ref.rev !== edit.expectedRev) return undefined;
    const page = textbookPageFrom(pageFact);
    if (page.archived) return undefined;
    await checkTextbookBasis(read, page.basis ?? []);
    return { pageId: pageFact.ref.id, title: page.title, blockCount: edit.edits.length };
  } catch (error) {
    if (error instanceof FactNotFoundError || error instanceof AssetBasisError || isUnavailableError(error)) return undefined;
    if (error instanceof Error && /无效|缺少|冲突|版本/.test(error.message)) return undefined;
    throw error;
  }
}
