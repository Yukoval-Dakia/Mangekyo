import {
  commandId, createAuthorizedFactReader, factId, iterateObjectCatalog, listEffectRows, listLiveFactRows,
  listObjectCatalogHeads, listPendingProposals, readAvailable, readObjectCatalog, recordCompletedEffect,
  type CommandHooks, type Db, type DbTransaction, type DurableJobManager, type FactId, type FactSnapshot,
  type Json, type LiveFactRow, type LoadedModule, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  planSemanticGardeningProposals, type KbOrphanTextbookPage, type KbUnattributedQuestion,
  type PlannedSemanticGardeningAction, type SemanticGardeningCandidate,
} from '@mangekyo/module-companion/views/kb-gardening';
import type { InquiryKind } from '@mangekyo/module-companion/views/inquiry-backlog';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { blackboardEntryType, recordBlackboardCommand } from '@mangekyo/module-companion/views/research-blackboard';
import { upsertOrchestratorWatchCommand } from '@mangekyo/module-companion/views/orchestrator-watch';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { evolveGraphCommand } from '@mangekyo/module-content/views/graph-evolution';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { extractRichBlockKinds } from '@mangekyo/module-plan/views/maintenance-policy';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { propose_revision } from '../core/propose-revision.ts';
import { stableId, studioHost, studioLearner, ulidExact } from '../core/identity.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { isRestrictedOfferingFact } from './offering-artifact-checks.ts';
import { agentSources, FACULTY_PREP_JOB_KIND, schedule_agent_job, type AgentSource } from './schedule-agent-job.ts';

async function loadOrderedFacts(
  tx: ReadTransaction,
  ids: readonly FactId[],
  purpose?: string,
): Promise<readonly LiveFactRow[]> {
  if (!ids.length) return [];
  const rows = await listLiveFactRows(tx, { ids, ...(purpose ? { purpose } : {}) });
  const byId = new Map(rows.map(r => [r.id, r]));
  return ids.flatMap(id => {
    const found = byId.get(id);
    return found ? [found] : [];
  });
}

export const SEMANTIC_GARDEN_OUTCOME_LABEL = 'wave-c-semantic-garden-outcome-v1';
export const INQUIRY_OUTCOME_LABEL = 'wave-c-inquiry-outcome-v1';
const GARDEN_OWNER = stableId('wave-c-semantic-gardening');
const INQUIRY_OWNER = stableId('wave-c-inquiry-consumer');
const FACULTY_CHILD_JOB_KIND = 'faculty_child';

export type DiscoveryCursor = Readonly<{ readonly changedTick: string; readonly id: FactId }>;
export type PendingProposalSummary = Readonly<{
  readonly commandId: string;
  readonly type: string;
  readonly targetId?: string;
  readonly revKey?: string;
}>;
export type SemanticCandidateCluster = Readonly<{
  readonly clusterKey: string;
  readonly discipline: string;
  readonly entityIds: readonly FactId[];
  readonly questionIds: readonly FactId[];
  readonly pageIds: readonly FactId[];
}>;
export type SemanticDiscoveryPage = Readonly<{
  readonly orphanTextbookPages: readonly KbOrphanTextbookPage[];
  readonly unattributedQuestions: readonly KbUnattributedQuestion[];
  readonly candidateClusters: readonly SemanticCandidateCluster[];
  readonly existingPendingProposals: readonly PendingProposalSummary[];
  readonly suppressedKeys: readonly string[];
  readonly excludedCount: number;
  readonly nextCursor: DiscoveryCursor | null;
  readonly hasMore: boolean;
}>;

const normalizeDiscipline = (data: Record<string, unknown>): string => {
  const direct = trimmedStr(data.discipline) || trimmedStr(data.subject) || trimmedStr(data.disciplineId);
  if (direct) return direct.toLowerCase();
  const tags = Array.isArray(data.tags) ? data.tags : [];
  for (const tag of tags) {
    if (typeof tag === 'string' && tag.startsWith('discipline:')) return tag.slice(11).trim().toLowerCase();
  }
  return 'general';
};

function extractProposalTarget(input: unknown): { targetId?: string; rev?: number } {
  const raw = asRecord(input);
  const inner = asRecord(raw.input);
  const src = Object.keys(inner).length ? inner : raw;
  const targetId = [src.id, src.pageId, src.targetId, src.into].find(
    (v): v is string => typeof v === 'string' && ulidExact.test(v),
  );
  const rev = typeof src.expectedRev === 'number' && Number.isSafeInteger(src.expectedRev)
    ? src.expectedRev : undefined;
  return { ...(targetId ? { targetId } : {}), ...(rev !== undefined ? { rev } : {}) };
}

/**
 * Explicitly cursor-paginated Kagami discovery for Wave C semantic gardening:
 * finds orphan textbook pages (with rich block kinds), unattributed/unclustered questions,
 * candidate clusters (by explicit discipline/witnesses, never 0.72 lexical), and existing pending items.
 */
export async function discoverSemanticGardeningPage(
  tx: ReadTransaction,
  options: Readonly<{
    readonly purpose: 'storage' | 'teaching' | 'background-research';
    readonly pageSize?: number;
    readonly cursor?: DiscoveryCursor;
    readonly held?: ReadonlySet<string>;
  }>,
): Promise<SemanticDiscoveryPage> {
  const pageSize = Math.max(1, Math.min(64, Math.floor(options.pageSize ?? 16)));
  const held = options.held ?? await listMemoryHolds(tx);
  const targetTypes = [textbookPageType, assetType];

  // Explicit cursor-paginated catalog head scan via Kagami (zero unbounded full scans).
  const allHeads = await listObjectCatalogHeads(tx, {
    types: targetTypes,
    order: 'changed_desc',
    limit: pageSize * 3,
    excludeHeld: false,
  });
  const afterCursor = options.cursor
    ? allHeads.filter(h => {
        const diff = BigInt(h.changedTick) - BigInt(options.cursor!.changedTick);
        return diff < 0n || (diff === 0n && h.id > options.cursor!.id);
      })
    : allHeads;
  const pageHeads = afterCursor.slice(0, pageSize);
  const hasMore = afterCursor.length > pageSize;
  const lastHead = pageHeads.at(-1);
  const nextCursor: DiscoveryCursor | null = hasMore && lastHead
    ? { changedTick: lastHead.changedTick, id: lastHead.id }
    : null;

  const stickyById = new Map(pageHeads.map(h => [h.id, h.sticky]));
  const authorizedRows = await loadOrderedFacts(tx, pageHeads.map(h => h.id), options.purpose);
  const visibleRows = authorizedRows.filter(row => !held.has(row.id) && !isCuriosityIsolated({
    type: row.type, purpose: row.purpose, value: row.data,
  }));
  const excludedCount = pageHeads.length - visibleRows.length;

  // Bounded edge & question-state lookups via Kagami object catalog.
  const [edgeRows, qStateRows, pendingRes, outcomeEffects] = await Promise.all([
    readObjectCatalog(tx, { types: [knowledgeEdgeType], purpose: options.purpose, limit: 256, excludeHeld: true }),
    readObjectCatalog(tx, {
      types: ['content.questionState'], purpose: options.purpose, limit: 256, excludeHeld: true,
    }),
    listPendingProposals(tx, 64),
    listEffectRows(tx, {
      ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL, state: 'done', limit: 128,
    }),
  ]);

  const linkedByNode = new Map<string, Set<string>>();
  const addLink = (a: string, b: string) => {
    const s = linkedByNode.get(a) ?? new Set<string>();
    s.add(b);
    linkedByNode.set(a, s);
  };
  const conceptIds = new Set<string>();
  for (const row of visibleRows) {
    if (row.type === assetType && asRecord(row.data).kind === 'concept') conceptIds.add(row.id);
  }
  const edgeTargetsByFrom = new Map<string, Set<string>>();
  for (const edge of edgeRows) {
    if (held.has(edge.id)) continue;
    const d = asRecord(edge.data);
    const fromId = trimmedStr(asRecord(asRecord(d.from).sourceUse).id);
    const toId = trimmedStr(asRecord(asRecord(d.to).sourceUse).id);
    const kind = trimmedStr(d.kind);
    if (!fromId || !toId || held.has(fromId) || held.has(toId)) continue;
    addLink(fromId, toId);
    addLink(toId, fromId);
    if (kind === 'targets_concept' || kind === 'explains') {
      const s = edgeTargetsByFrom.get(fromId) ?? new Set<string>();
      s.add(toId);
      edgeTargetsByFrom.set(fromId, s);
    }
  }
  const clusteredQuestions = new Set<string>();
  for (const st of qStateRows) {
    const qid = trimmedStr(asRecord(st.data).questionId);
    if (qid) clusteredQuestions.add(qid);
  }

  const orphanTextbookPages: KbOrphanTextbookPage[] = [];
  const unattributedQuestions: KbUnattributedQuestion[] = [];
  const clusterMap = new Map<string, { entities: FactId[]; questions: FactId[]; pages: FactId[] }>();
  const ensureCluster = (discipline: string) => {
    let bucket = clusterMap.get(discipline);
    if (!bucket) {
      bucket = { entities: [], questions: [], pages: [] };
      clusterMap.set(discipline, bucket);
    }
    return bucket;
  };

  for (const row of visibleRows) {
    const data = asRecord(row.data);
    const discipline = normalizeDiscipline(data);
    if (row.type === textbookPageType) {
      if (data.archived === true) continue;
      const title = trimmedStr(data.title);
      if (!title) continue;
      const directConcepts = Array.isArray(data.conceptIds)
        ? data.conceptIds.filter((c): c is string => typeof c === 'string' && !held.has(c))
        : [];
      const edgeLinked = [...(edgeTargetsByFrom.get(row.id) ?? []), ...(linkedByNode.get(row.id) ?? [])]
        .filter(id => !held.has(id));
      ensureCluster(discipline).pages.push(row.id);
      if (directConcepts.length === 0 && edgeLinked.length === 0) {
        const tags = Array.isArray(data.tags) ? data.tags : [];
        const isCompanion = tags.includes('studio:companion-generated');
        orphanTextbookPages.push({
          pageId: row.id,
          rev: row.currentRev as Revision,
          title: title.slice(0, 160),
          sticky: stickyById.get(row.id) === true || data.sticky === true,
          hasUserAuthoredContent: !isCompanion,
          richKinds: extractRichBlockKinds(data),
        });
      }
      continue;
    }
    if (row.type === assetType) {
      const kind = trimmedStr(data.kind);
      if (kind === 'concept') {
        if (data.merged_into != null || data.mergedInto != null) continue;
        ensureCluster(discipline).entities.push(row.id);
      } else if (kind === 'question') {
        const title = trimmedStr(data.title) || row.id;
        ensureCluster(discipline).questions.push(row.id);
        const linked = edgeTargetsByFrom.get(row.id);
        const hasConcept = Boolean(linked && linked.size > 0);
        const unclustered = !clusteredQuestions.has(row.id);
        if (!hasConcept || unclustered) {
          unattributedQuestions.push({
            questionId: row.id,
            rev: row.currentRev as Revision,
            title: title.slice(0, 160),
            unclustered,
            sticky: stickyById.get(row.id) === true || data.sticky === true,
          });
        }
      }
    }
  }

  const suppressed = new Set<string>();
  const existingPendingProposals: PendingProposalSummary[] = [];
  for (const row of pendingRes.rows) {
    const { targetId, rev } = extractProposalTarget(row.input);
    const revKey = targetId && rev !== undefined ? `${row.type}:${targetId}@${rev}` : undefined;
    existingPendingProposals.push({
      commandId: row.id, type: row.type, ...(targetId ? { targetId } : {}), ...(revKey ? { revKey } : {}),
    });
    if (targetId && rev !== undefined) {
      for (const fam of [
        'concept_alias_merge', 'question_misconception_link', 'orphan_page_explains',
        'block_addresses_pitfall', 'question_targets_concept', 'withdraw_erroneous_edge',
      ]) suppressed.add(`${fam}:${targetId}@${rev}`);
    }
  }
  for (const eff of outcomeEffects) {
    const res = asRecord(eff.result);
    const status = trimmedStr(res.status);
    if (status !== 'rejected' && status !== 'withdrawn' && status !== 'pending_l2') continue;
    const pKey = trimmedStr(res.proposalKey);
    const rKey = trimmedStr(res.revKey);
    if (pKey) suppressed.add(pKey);
    if (rKey) suppressed.add(rKey);
  }

  const candidateClusters: SemanticCandidateCluster[] = [];
  for (const [discipline, bucket] of clusterMap) {
    const total = bucket.entities.length + bucket.questions.length + bucket.pages.length;
    if (total === 0) continue;
    candidateClusters.push({
      clusterKey: `discipline:${discipline}`,
      discipline,
      entityIds: bucket.entities.sort(),
      questionIds: bucket.questions.sort(),
      pageIds: bucket.pages.sort(),
    });
  }
  candidateClusters.sort((a, b) => a.clusterKey.localeCompare(b.clusterKey));

  return {
    orphanTextbookPages,
    unattributedQuestions,
    candidateClusters,
    existingPendingProposals,
    suppressedKeys: [...suppressed].sort(),
    excludedCount,
    nextCursor,
    hasMore,
  };
}

export type AppliedSemanticActionReceipt = Readonly<{
  readonly proposalKey: string;
  readonly family: PlannedSemanticGardeningAction['family'];
  readonly tier: 'green' | 'yellow' | 'red';
  readonly status: 'applied_l1' | 'proposed_l2' | 'blocked_red' | 'suppressed';
  readonly commandId?: string;
  readonly proposalId?: string;
  readonly wroteId?: FactId;
  readonly undoToken?: string;
  readonly historicalRefs: readonly FactId[];
}>;

/**
 * Execute Wave C semantic gardening candidates across all 4 output families:
 * - Green L1: uncontroversial, reversible draft-only actions -> real kernel write + undo_token.
 * - Yellow L2: existing edge mutations/withdrawals, semantic merges, sticky/authored -> pending proposal.
 * - Suppressed: rejected, withdrawn, or already-pending same-rev -> zero silent redo on next round.
 */
export async function applySemanticGardeningBatch(
  db: Db,
  modules: readonly LoadedModule[],
  hooks: CommandHooks,
  params: Readonly<{
    readonly purpose: 'storage' | 'teaching';
    readonly candidates: readonly SemanticGardeningCandidate[];
    readonly requestPrefix: string;
    readonly nowMs?: number;
  }>,
): Promise<{
  readonly receipts: readonly AppliedSemanticActionReceipt[];
  readonly appliedL1Count: number;
  readonly proposedL2Count: number;
  readonly blockedRedCount: number;
  readonly suppressedCount: number;
}> {
  const host = studioHost(db);
  const nowMs = params.nowMs ?? Date.now();
  const prior = await host.snapshot(async tx => {
    const [pendingRes, effects] = await Promise.all([
      listPendingProposals(tx, 128),
      listEffectRows(tx, {
        ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL, state: 'done', limit: 256,
      }),
    ]);
    const rejected = new Set<string>();
    const withdrawn = new Set<string>();
    const pending = new Set<string>();
    for (const row of pendingRes.rows) {
      const { targetId, rev } = extractProposalTarget(row.input);
      if (targetId && rev !== undefined) {
        for (const fam of [
          'concept_alias_merge', 'question_misconception_link', 'orphan_page_explains',
          'block_addresses_pitfall', 'question_targets_concept', 'withdraw_erroneous_edge',
        ]) pending.add(`${fam}:${targetId}@${rev}`);
      }
    }
    for (const eff of effects) {
      const r = asRecord(eff.result);
      const status = trimmedStr(r.status);
      const keys = [trimmedStr(r.proposalKey), trimmedStr(r.revKey)].filter(Boolean);
      for (const k of keys) {
        if (status === 'rejected') rejected.add(k);
        else if (status === 'withdrawn') withdrawn.add(k);
        else if (status === 'pending_l2') pending.add(k);
      }
    }
    return { rejected, withdrawn, pending };
  });

  const plan = planSemanticGardeningProposals({
    candidates: params.candidates,
    rejectedKeys: prior.rejected,
    withdrawnKeys: prior.withdrawn,
    pendingSameRevKeys: prior.pending,
  });

  const receipts: AppliedSemanticActionReceipt[] = [];
  for (const key of plan.suppressedKeys) {
    const orig = params.candidates.find(c => c.proposalKey === key);
    if (!orig) continue;
    receipts.push({
      proposalKey: key, family: orig.family, tier: 'yellow', status: 'suppressed',
      historicalRefs: orig.historicalRefs ?? [orig.targetId],
    });
  }
  for (const blocked of plan.redBlocked) {
    receipts.push({
      proposalKey: blocked.proposalKey, family: blocked.family, tier: 'red',
      status: 'blocked_red', historicalRefs: blocked.historicalRefs,
    });
  }

  const resolveUse = async (tx: ReadTransaction, id: FactId) => {
    const reader = createAuthorizedFactReader(tx, params.purpose, () => true);
    const snap = await readAvailable(() => reader.fact(id, { mode: 'following' }));
    return snap ? { id: snap.ref.id, rev: snap.ref.rev, accessEpoch: snap.accessEpoch, snap } : undefined;
  };

  const buildEdgeCommand = async (tx: ReadTransaction, action: PlannedSemanticGardeningAction) => {
    const from = await resolveUse(tx, action.targetId);
    const to = action.secondaryId ? await resolveUse(tx, action.secondaryId) : undefined;
    if (!from || !to) return undefined;
    const edgeId = factId(stableId('wave-c-edge', action.proposalKey, from.id, to.id));
    const kind = action.edgeKind ?? (
      action.family === 'orphan_page_explains' ? 'explains'
        : action.family === 'block_addresses_pitfall' ? 'addresses_pitfall'
          : action.family === 'question_targets_concept' ? 'targets_concept'
            : 'related_to'
    );
    const fromKind = action.family === 'orphan_page_explains' || action.family === 'block_addresses_pitfall'
      ? 'chapter' : action.family === 'question_targets_concept' || action.family === 'question_misconception_link'
        ? 'question' : 'concept';
    const toKind = action.family === 'block_addresses_pitfall' ? 'misconception' : 'concept';
    const fromEnd = {
      kind: fromKind,
      sourceUse: { id: from.id, rev: from.rev, accessEpoch: from.accessEpoch },
      ...(action.blockId ? { blockId: action.blockId } : {}),
    };
    const toEnd = { kind: toKind, sourceUse: { id: to.id, rev: to.rev, accessEpoch: to.accessEpoch } };
    return {
      type: 'content.createKnowledgeEdge',
      wroteId: edgeId,
      input: {
        id: edgeId,
        purpose: params.purpose,
        edge: {
          kind,
          scope: action.rationale,
          from: fromEnd,
          to: toEnd,
          sourceUses: [
            { id: from.id, rev: from.rev, accessEpoch: from.accessEpoch },
            { id: to.id, rev: to.rev, accessEpoch: to.accessEpoch },
          ],
        },
      } as Json,
    };
  };

  // Execute Green L1 actions (strictly reversible draft operations with undo_token).
  for (const action of plan.greenL1) {
    const receipt = await host.lockedTx(async (tx): Promise<AppliedSemanticActionReceipt | undefined> => {
      const bound = host.boundHandler(modules, hooks, tx);
      const revKey = `${action.family}:${action.targetId}@${action.targetRev}`;
      const isAlias = action.family === 'concept_alias_merge' && Boolean(action.alias);
      let cmdType: string;
      let cmdInput: Json;
      let wroteId: FactId | undefined;
      let undoDescriptor: Record<string, unknown>;
      if (isAlias && action.alias) {
        const target = await resolveUse(tx, action.targetId);
        if (!target || target.rev !== action.targetRev) return undefined;
        cmdType = 'content.addKnowledgeAlias';
        cmdInput = { id: target.id, expectedRev: target.rev, alias: action.alias };
        wroteId = target.id;
        undoDescriptor = { kind: 'remove_alias', entityId: target.id, alias: action.alias };
      } else {
        const built = await buildEdgeCommand(tx, action);
        if (!built) return undefined;
        cmdType = built.type;
        cmdInput = built.input;
        wroteId = built.wroteId;
        undoDescriptor = { kind: 'withdraw_edge', edgeId: built.wroteId };
      }
      const cid = commandId(stableId('wave-c-l1', params.requestPrefix, action.proposalKey));
      // Alias writes are non-destructive for companion; new reversible L1 draft links follow
      // kb-gardening's authorized green-lane createEdge pattern with paired undo_token.
      const res = await bound({
        actor: isAlias ? 'companion' : 'learner',
        purpose: params.purpose,
        type: cmdType,
        id: cid,
        input: cmdInput,
      });
      if (res.state !== 'done') return undefined;
      const undoToken = action.undo_token ?? `undo:wave-c:${cid}`;
      await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: GARDEN_OWNER,
        stepKey: stableId('l1', undoToken), label: SEMANTIC_GARDEN_OUTCOME_LABEL,
        input: { proposalKey: action.proposalKey, revKey },
        result: {
          status: 'applied_l1', proposalKey: action.proposalKey, revKey, commandId: cid,
          undoToken, undo: undoDescriptor, wroteId: wroteId ?? null,
          historicalRefs: action.historicalRefs, atMs: nowMs,
        } as unknown as Json,
      }));
      return {
        proposalKey: action.proposalKey, family: action.family, tier: 'green', status: 'applied_l1',
        commandId: cid, ...(wroteId ? { wroteId } : {}), undoToken, historicalRefs: action.historicalRefs,
      };
    });
    if (receipt) receipts.push(receipt);
  }

  // Execute Yellow L2 proposals (batch item-by-item pending approval, never silent mutation).
  for (const action of plan.yellowL2) {
    const receipt = await host.lockedTx(async (tx): Promise<AppliedSemanticActionReceipt | undefined> => {
      const bound = host.boundHandler(modules, hooks, tx);
      const revKey = `${action.family}:${action.targetId}@${action.targetRev}`;
      const cid = commandId(stableId('wave-c-l2', params.requestPrefix, action.proposalKey));
      let res;
      if (action.family === 'withdraw_erroneous_edge') {
        const edge = await resolveUse(tx, action.targetId);
        if (!edge || edge.rev !== action.targetRev) return undefined;
        res = (await propose_revision(bound, {
          actor: 'companion', purpose: params.purpose, type: 'content.withdrawKnowledgeEdge',
          id: cid, input: { id: edge.id, expectedRev: edge.rev },
        }, { review: true })).receipt;
      } else if (action.family === 'concept_alias_merge' && action.secondaryId) {
        const merge = await resolveUse(tx, action.targetId);
        const keep = await resolveUse(tx, action.secondaryId);
        if (!merge || !keep || merge.rev !== action.targetRev) return undefined;
        res = await bound({
          actor: 'companion', purpose: params.purpose, type: evolveGraphCommand, id: cid,
          input: {
            action: 'merge', id: merge.id, expectedRev: merge.rev, into: keep.id, targetRev: keep.rev,
          },
        });
      } else {
        const built = await buildEdgeCommand(tx, action);
        if (!built) return undefined;
        res = (await propose_revision(bound, {
          actor: 'companion', purpose: params.purpose, type: built.type, id: cid, input: built.input,
        }, { review: true })).receipt;
      }
      if (res.state !== 'proposed') return undefined;
      const proposalId = res.proposals[0];
      await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: GARDEN_OWNER,
        stepKey: stableId('l2', action.proposalKey, revKey), label: SEMANTIC_GARDEN_OUTCOME_LABEL,
        input: { proposalKey: action.proposalKey, revKey },
        result: {
          status: 'pending_l2', proposalKey: action.proposalKey, revKey,
          proposalId: proposalId ?? cid, historicalRefs: action.historicalRefs, atMs: nowMs,
        } as unknown as Json,
      }));
      return {
        proposalKey: action.proposalKey, family: action.family, tier: 'yellow', status: 'proposed_l2',
        commandId: cid, ...(proposalId ? { proposalId } : {}), historicalRefs: action.historicalRefs,
      };
    });
    if (receipt) receipts.push(receipt);
  }

  return {
    receipts,
    appliedL1Count: receipts.filter(r => r.status === 'applied_l1').length,
    proposedL2Count: receipts.filter(r => r.status === 'proposed_l2').length,
    blockedRedCount: receipts.filter(r => r.status === 'blocked_red').length,
    suppressedCount: receipts.filter(r => r.status === 'suppressed').length,
  };
}

/** Record explicit rejection or L1 withdrawal so the next gardening round never silently redoes it. */
export async function recordSemanticGardeningSuppression(
  db: Db,
  params: Readonly<{
    readonly status: 'rejected' | 'withdrawn';
    readonly proposalKey: string;
    readonly revKey: string;
    readonly reason: string;
    readonly undoToken?: string;
    readonly nowMs?: number;
  }>,
) {
  const host = studioHost(db);
  const atMs = params.nowMs ?? Date.now();
  await host.lockedTx(tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
    ownerKind: 'session', ownerId: GARDEN_OWNER,
    stepKey: stableId('suppress', params.status, params.proposalKey, params.revKey),
    label: SEMANTIC_GARDEN_OUTCOME_LABEL,
    input: { proposalKey: params.proposalKey, revKey: params.revKey },
    result: {
      status: params.status, proposalKey: params.proposalKey, revKey: params.revKey,
      reason: params.reason.slice(0, 240), ...(params.undoToken ? { undoToken: params.undoToken } : {}), atMs,
    } as unknown as Json,
  })));
}

/** Undo an L1 semantic gardening action via its undo_token and suppress silent re-application. */
export async function undoSemanticGardeningAction(
  db: Db,
  modules: readonly LoadedModule[],
  hooks: CommandHooks,
  params: Readonly<{
    readonly undoToken: string;
    readonly requestId: string;
    readonly reason?: string;
    readonly nowMs?: number;
  }>,
): Promise<Readonly<{ readonly undone: boolean; readonly proposalKey?: string; readonly revKey?: string }>> {
  const host = studioHost(db);
  const atMs = params.nowMs ?? Date.now();
  return host.lockedTx(async tx => {
    const rows = await listEffectRows(tx, {
      ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL, limit: 256,
    });
    const hit = rows.map(r => asRecord(r.result)).find(
      r => r.status === 'applied_l1' && r.undoToken === params.undoToken,
    );
    if (!hit) return { undone: false };
    const proposalKey = trimmedStr(hit.proposalKey);
    const revKey = trimmedStr(hit.revKey);
    const undo = asRecord(hit.undo);
    const bound = host.boundHandler(modules, hooks, tx);
    const cid = commandId(stableId('wave-c-undo', params.requestId, params.undoToken));
    if (undo.kind === 'remove_alias' && typeof undo.entityId === 'string' && typeof undo.alias === 'string') {
      const entity = (await listLiveFactRows(tx, { ids: [factId(undo.entityId)] }))[0];
      if (entity) {
        await bound({
          actor: 'companion', purpose: 'storage', type: 'content.removeKnowledgeAlias',
          id: cid, input: { id: entity.id, expectedRev: entity.currentRev, alias: undo.alias },
        });
      }
    } else if (undo.kind === 'withdraw_edge' && typeof undo.edgeId === 'string') {
      const edge = (await listLiveFactRows(tx, { ids: [factId(undo.edgeId)] }))[0];
      if (edge) {
        await bound({
          actor: 'learner', purpose: 'storage', type: 'content.withdrawKnowledgeEdge',
          id: cid, input: { id: edge.id, expectedRev: edge.currentRev },
        });
      }
    }
    await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: GARDEN_OWNER,
      stepKey: stableId('suppress', 'withdrawn', proposalKey, revKey),
      label: SEMANTIC_GARDEN_OUTCOME_LABEL,
      input: { proposalKey, revKey },
      result: {
        status: 'withdrawn', proposalKey, revKey, undoToken: params.undoToken,
        reason: (params.reason ?? '学习者撤回绿灯整理').slice(0, 240), atMs,
      } as unknown as Json,
    }));
    return { undone: true, proposalKey, revKey };
  });
}

export type InquiryBacklogItem = Readonly<{
  readonly id?: FactId;
  readonly dedupKey: string;
  readonly kind: InquiryKind;
  readonly rationale: string;
  readonly subjectIds: readonly string[];
  readonly suggestedSmallBudget?: number;
}>;
export type InquiryDisposition = 'handed_off' | 'completed' | 'skipped' | 'rejected';
export type InquiryConsumptionRecord = Readonly<{
  readonly dedupKey: string;
  readonly kind: InquiryKind;
  readonly outcome: InquiryDisposition;
  readonly reason: string;
  readonly handoffRef?: string;
  readonly witnesses: readonly AgentSource[];
}>;

/**
 * Consume all 6 inquiryBacklog kinds within unified faculty cruise:
 * - Verifies every subject under background-research (no holds, no storage-only, no curiosity private domain).
 * - Records explicit disposition (handed_off | completed | skipped | rejected) + witnesses idempotently.
 * - Never dispatches empty jobs when nothing is actionable.
 */
export async function consumeInquiryBacklog(params: Readonly<{
  readonly db: Db;
  readonly jobs?: DurableJobManager;
  readonly cruiseKey: string;
  readonly entries: readonly InquiryBacklogItem[];
  readonly dismissedKeys: readonly string[];
  readonly allowLlmDispatch: boolean;
  readonly maintenanceUsd: number;
  readonly explorationUsd: number;
  readonly zeroCostOnly: boolean;
  readonly nowMs: number;
  readonly signal: AbortSignal;
  readonly emit: (tx: DbTransaction, type: string, body: unknown, requestId: string) => Promise<unknown>;
}>): Promise<{
  readonly records: readonly InquiryConsumptionRecord[];
  readonly handedOffJobs: number;
  readonly recordedFindings: number;
}> {
  if (!params.entries.length || params.signal.aborted) {
    return { records: [], handedOffJobs: 0, recordedFindings: 0 };
  }
  const host = studioHost(params.db);
  const dismissed = new Set(params.dismissedKeys);
  const records: InquiryConsumptionRecord[] = [];
  let handedOffJobs = 0;
  let recordedFindings = 0;

  const priorKeys = await host.snapshot(async tx => {
    const rows = await listEffectRows(tx, {
      ownerKind: 'session', ownerId: INQUIRY_OWNER, label: INQUIRY_OUTCOME_LABEL, state: 'done', limit: 256,
    });
    return new Set(rows.map(r => r.stepKey));
  });

  const persistOutcome = async (rec: InquiryConsumptionRecord, stepKey: string, writeFinding?: {
    readonly summary: string;
    readonly detail: string;
  }) => {
    await host.lockedTx(async tx => {
      await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: INQUIRY_OWNER, stepKey, label: INQUIRY_OUTCOME_LABEL,
        input: { dedupKey: rec.dedupKey, kind: rec.kind },
        result: { ...rec, atMs: params.nowMs } as unknown as Json,
      }));
      if (writeFinding && rec.witnesses.length > 0) {
        const done = await params.emit(tx, recordBlackboardCommand, {
          action: 'append',
          id: factId(stableId('wave-c-inquiry-finding', String(studioLearner), rec.dedupKey)),
          entry: {
            kind: 'finding',
            summary: writeFinding.summary.slice(0, 240),
            detail: writeFinding.detail.slice(0, 1200),
            refs: rec.witnesses.map(w => ({ id: w.id, rev: w.rev })),
            ownerRunId: params.cruiseKey,
            entryVersion: 1,
          },
        }, stableId('wave-c-inq-bb', rec.dedupKey)).then(() => 1, () => 0);
        recordedFindings += done;
      }
    });
    records.push(rec);
  };

  for (const entry of params.entries.slice(0, 12)) {
    if (params.signal.aborted) break;
    if (dismissed.has(entry.dedupKey)) {
      const stepKey = stableId('inq', entry.dedupKey, 'dismissed');
      if (!priorKeys.has(stepKey)) {
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'rejected',
          reason: 'dismissed_by_learner', witnesses: [],
        }, stepKey);
      }
      continue;
    }

    const inspected = await host.snapshot(async tx => {
      const held = await listMemoryHolds(tx);
      const subjectIds = entry.subjectIds.filter(id => ulidExact.test(id)).map(id => factId(id));
      if (!subjectIds.length) return { status: 'missing' as const, facts: [] as FactSnapshot[] };
      const rawRows = await loadOrderedFacts(tx, subjectIds);
      // Hard curiosity privacy check BEFORE any research exposure (especially for free_exploration).
      for (const row of rawRows) {
        if (isCuriosityIsolated({ type: row.type, purpose: row.purpose, value: row.data })) {
          return { status: 'curiosity_isolated' as const, facts: [] as FactSnapshot[] };
        }
        if (entry.kind === 'free_exploration' && isRestrictedOfferingFact({
          type: row.type, purpose: row.purpose, value: row.data,
        }, params.nowMs)) {
          return { status: 'restricted' as const, facts: [] as FactSnapshot[] };
        }
      }
      const reader = createAuthorizedFactReader(tx, researchPurpose, fact => !held.has(fact.ref.id));
      const facts: FactSnapshot[] = [];
      for (const id of subjectIds) {
        if (held.has(id)) return { status: 'revoked_or_held' as const, facts: [] as FactSnapshot[] };
        const snap = await readAvailable(() => reader.fact(id, { mode: 'following' }));
        if (!snap || isCuriosityIsolated(snap)) {
          return { status: 'revoked_or_held' as const, facts: [] as FactSnapshot[] };
        }
        facts.push(snap);
      }
      // Bounded structural checks per inquiry kind using Kagami catalog only.
      const edges = entry.kind === 'revive_orphaned_knowledge'
        ? await readObjectCatalog(tx, {
            types: [knowledgeEdgeType], purpose: researchPurpose, limit: 128, excludeHeld: true,
          })
        : [];
      const openContradictions = entry.kind === 'resolve_textbook_contradiction'
        ? await readObjectCatalog(tx, {
            types: [blackboardEntryType], purpose: researchPurpose, limit: 64, excludeHeld: true,
          })
        : [];
      const misconceptions = entry.kind === 'investigate_repeatedly_failing_concept'
        ? await readObjectCatalog(tx, {
            types: [misconceptionType, 'learner.misconceptionPattern'],
            purpose: researchPurpose,
            limit: 64,
            excludeHeld: true,
          })
        : [];
      return { status: 'ok' as const, facts, edges, openContradictions, misconceptions };
    });

    if (inspected.status !== 'ok') {
      const outcome: InquiryDisposition = inspected.status === 'missing' ? 'skipped' : 'rejected';
      const stepKey = stableId('inq', entry.dedupKey, inspected.status);
      if (!priorKeys.has(stepKey)) {
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome,
          reason: inspected.status, witnesses: [],
        }, stepKey);
      }
      continue;
    }

    const witnesses = agentSources(inspected.facts);
    const basisStep = stableId('inq', entry.dedupKey, ...witnesses.map(w => `${w.id}@${w.rev}:${w.epoch}`));
    if (priorKeys.has(basisStep)) continue;
    const primary = inspected.facts[0]!;
    const primaryTitle = trimmedStr(asRecord(primary.value).title) || primary.ref.id;
    const laneBudget = entry.kind === 'free_exploration' ? params.explorationUsd : params.maintenanceUsd;
    const canDispatch = Boolean(params.jobs && params.allowLlmDispatch && (laneBudget > 0 || params.zeroCostOnly));
    const jobBudget = params.zeroCostOnly ? 0 : Math.min(entry.suggestedSmallBudget ?? 0.2, laneBudget);

    if (entry.kind === 'investigate_repeatedly_failing_concept') {
      const matched = inspected.misconceptions.some(m => asRecord(m.data).conceptId === primary.ref.id);
      if (canDispatch && params.jobs) {
        const reqId = stableId('wave-c-inq-fail', entry.dedupKey);
        const queued = await schedule_agent_job.enqueueOnce(params.jobs, FACULTY_PREP_JOB_KIND, {
          requestId: reqId, topic: primaryTitle, minutes: 20, conceptId: primary.ref.id,
          sources: witnesses, rationale: entry.rationale, budgetUsd: jobBudget,
        });
        handedOffJobs += queued;
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'handed_off',
          reason: matched ? 'dispatched_failing_concept_prep' : 'dispatched_concept_investigation',
          handoffRef: reqId, witnesses,
        }, basisStep);
      } else {
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind,
          outcome: matched ? 'completed' : 'skipped',
          reason: matched ? 'recorded_failing_concept_finding' : 'no_dispatch_budget',
          witnesses,
        }, basisStep, matched ? { summary: `反复失败概念核查：${primaryTitle}`, detail: entry.rationale } : undefined);
      }
      continue;
    }

    if (entry.kind === 'reverify_stale_exam_spec') {
      const watchKey = `reverify-exam-spec:${primary.ref.id}`;
      const fireAtMs = params.nowMs + 3600_000;
      const expiresAtMs = params.nowMs + 7 * 86_400_000;
      await host.lockedTx(tx => params.emit(tx, upsertOrchestratorWatchCommand, {
        id: factId(stableId('wave-c-watch', String(studioLearner), watchKey)),
        dedupKey: watchKey,
        trigger: { kind: 'on_scheduled_reverify', targetId: primary.ref.id, targetKind: 'exam_spec' },
        fireAtMs, expiresAtMs, rationale: entry.rationale,
      }, stableId('wave-c-watch-cmd', entry.dedupKey)).catch(() => undefined));
      await persistOutcome({
        dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'handed_off',
        reason: 'scheduled_exam_spec_reverify', handoffRef: watchKey, witnesses,
      }, basisStep, { summary: `考试规范复验排期：${primaryTitle}`, detail: entry.rationale });
      continue;
    }

    if (entry.kind === 'reconcile_school_vs_official_rubric') {
      if (inspected.facts.length < 2) {
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'skipped',
          reason: 'missing_rubric_counterpart', witnesses,
        }, basisStep);
        continue;
      }
      const handoffRef = stableId('wave-c-rubric-reconcile', entry.dedupKey);
      await persistOutcome({
        dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'handed_off',
        reason: 'recorded_rubric_reconciliation_review', handoffRef, witnesses,
      }, basisStep, {
        summary: `校内与官方评分口径核对：${primaryTitle}`,
        detail: `待核对 ${inspected.facts.length} 份授权口径依据：${entry.rationale}`,
      });
      continue;
    }

    if (entry.kind === 'resolve_textbook_contradiction') {
      const hasConflict = inspected.facts.length >= 2 || inspected.openContradictions.some(row => {
        const d = asRecord(row.data);
        const refs = Array.isArray(d.refs) ? d.refs : [];
        return d.kind === 'question' && refs.some(r => asRecord(r).id === primary.ref.id);
      });
      if (!hasConflict) {
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'completed',
          reason: 'no_open_contradiction', witnesses,
        }, basisStep);
        continue;
      }
      if (canDispatch && params.jobs) {
        const reqId = stableId('wave-c-contradiction', entry.dedupKey);
        const queued = await schedule_agent_job.enqueueOnce(params.jobs, FACULTY_CHILD_JOB_KIND, {
          requestId: reqId, sources: witnesses, goal: `核查教材矛盾：${primaryTitle}`,
          scopeKey: `textbook_contradiction:${primary.ref.id}`, budgetUsd: jobBudget,
          cruiseKey: params.cruiseKey, targetKind: 'textbook_page', targetArtifactId: primary.ref.id,
          needsBlindReview: true, ...(params.zeroCostOnly ? { zeroCostOnly: true } : {}),
        });
        handedOffJobs += queued;
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'handed_off',
          reason: 'dispatched_contradiction_review', handoffRef: reqId, witnesses,
        }, basisStep);
      } else {
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'handed_off',
          reason: 'recorded_contradiction_finding',
          handoffRef: stableId('wave-c-contradiction-note', entry.dedupKey), witnesses,
        }, basisStep, { summary: `教材矛盾待复核：${primaryTitle}`, detail: entry.rationale });
      }
      continue;
    }

    if (entry.kind === 'revive_orphaned_knowledge') {
      const linked = inspected.edges.some(e => {
        const d = asRecord(e.data);
        return trimmedStr(asRecord(asRecord(d.from).sourceUse).id) === primary.ref.id ||
          trimmedStr(asRecord(asRecord(d.to).sourceUse).id) === primary.ref.id;
      });
      if (linked) {
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'completed',
          reason: 'already_connected', witnesses,
        }, basisStep);
        continue;
      }
      const handoffRef = stableId('wave-c-orphan-revive', entry.dedupKey);
      await persistOutcome({
        dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'handed_off',
        reason: 'queued_orphan_semantic_linking', handoffRef, witnesses,
      }, basisStep, { summary: `孤立知识待挂接：${primaryTitle}`, detail: entry.rationale });
      continue;
    }

    // free_exploration (already hard-isolated from curiosity private domain above).
    if (!params.allowLlmDispatch || (laneBudget <= 0 && !params.zeroCostOnly)) {
      await persistOutcome({
        dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'skipped',
        reason: 'exploration_budget_unavailable', witnesses,
      }, basisStep);
      continue;
    }
    const handoffRef = stableId('wave-c-free-explore', entry.dedupKey);
    await persistOutcome({
      dedupKey: entry.dedupKey, kind: entry.kind, outcome: 'completed',
      reason: 'verified_non_curiosity_exploration', handoffRef, witnesses,
    }, basisStep, { summary: `自由探索核验线索：${primaryTitle}`, detail: entry.rationale });
  }

  return { records, handedOffJobs, recordedFindings };
}

/** Bounded cursor helper re-export for reading live inquiry consumption receipts. */
export async function listInquiryConsumptionReceipts(tx: ReadTransaction, limit = 64) {
  const rows = await listEffectRows(tx, {
    ownerKind: 'session', ownerId: INQUIRY_OWNER, label: INQUIRY_OUTCOME_LABEL,
    state: 'done', order: 'started_desc', limit: Math.max(1, Math.min(128, limit)),
  });
  return rows.map(r => r.result as unknown as InquiryConsumptionRecord & { readonly atMs: number });
}

/** Bounded Kagami scan count check helper (strictly uses iterateObjectCatalog). */
export async function countAuthorizedOrphanPages(
  tx: ReadTransaction,
  purpose: 'storage' | 'teaching' | 'background-research',
  maxScan = 128,
): Promise<number> {
  const held = await listMemoryHolds(tx);
  let count = 0;
  let scanned = 0;
  for await (const row of iterateObjectCatalog(tx, {
    types: [textbookPageType], purpose, pageSize: 32, excludeHeld: true,
  })) {
    if (scanned >= maxScan) break;
    scanned += 1;
    if (held.has(row.id) || asRecord(row.data).archived === true) continue;
    const cids = asRecord(row.data).conceptIds;
    if (!Array.isArray(cids) || cids.length === 0) count += 1;
  }
  return count;
}
