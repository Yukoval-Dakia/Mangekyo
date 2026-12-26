import { isDeepStrictEqual } from 'node:util';
import {
  commandId, createAuthorizedFactReader, factId, iterateEffectRows, iterateObjectCatalog, iteratePendingProposals,
  KernelCommandError, listEffectRows, listFactsStatus, listLiveFactRows, readAvailable, readEdgeDirectory,
  readDurableJobRequest, readEffectReceipt, readFactCommandBirth, readFactsWithRevs, readObjectCatalog, readRecordedCommand,
  recordCompletedEffect, undoCommand,
  type CommandHooks, type Db, type DbTransaction, type DurableJobManager, type ExternalSourceRecipient, type FactId,
  type FactSnapshot, type Json, type LiveFactRow, type LoadedModule, type ReadTransaction, type Revision, type Tick,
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
import {
  createKnowledgeEdgeCommand, createVerifiedKnowledgeEdgeCommand, knowledgeEdgeEvidenceType, knowledgeEdgeType,
  matchingKnowledgeEdgeEvidence, parseEdgeClaim, withdrawKnowledgeEdgeCommand,
} from '@mangekyo/module-content/views/knowledge-edge';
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
const SEMANTIC_GARDENING_FAMILIES = [
  'concept_alias_merge', 'question_misconception_link', 'orphan_page_explains',
  'block_addresses_pitfall', 'question_targets_concept', 'withdraw_erroneous_edge',
] as const;
const L1_ALLOWED_COMMANDS = ['content.addKnowledgeAlias', createVerifiedKnowledgeEdgeCommand] as const;
const MAX_PENDING_SCAN = 1024;
const MAX_OUTCOME_SCAN = 2048;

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

type ExtractedProposalTarget = Readonly<{ readonly targetId: string; readonly rev?: number }>;

function extractProposalTargets(input: unknown): readonly ExtractedProposalTarget[] {
  const raw = asRecord(input);
  const inner = asRecord(raw.input);
  const src = Object.keys(inner).length ? inner : raw;
  const out: ExtractedProposalTarget[] = [];
  const seen = new Set<string>();
  const push = (targetId: unknown, rawRev: unknown) => {
    if (typeof targetId !== 'string' || !ulidExact.test(targetId)) return;
    const rev = typeof rawRev === 'number' && Number.isSafeInteger(rawRev) && rawRev >= 1 ? rawRev : undefined;
    const key = `${targetId}@${rev ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ targetId, ...(rev !== undefined ? { rev } : {}) });
  };
  const directId = [src.id, src.pageId, src.targetId, src.into].find(
    (v): v is string => typeof v === 'string' && ulidExact.test(v),
  );
  if (directId) push(directId, src.expectedRev);
  const edge = asRecord(src.edge);
  const fromUse = asRecord(asRecord(edge.from).sourceUse);
  const toUse = asRecord(asRecord(edge.to).sourceUse);
  push(fromUse.id, fromUse.rev);
  push(toUse.id, toUse.rev);
  return out;
}

async function collectPendingProposals(tx: ReadTransaction) {
  const rows: { id: string; type: string; input: unknown }[] = [];
  let overflowed = false;
  for await (const row of iteratePendingProposals(tx)) {
    if (rows.length >= MAX_PENDING_SCAN) {
      overflowed = true;
      break;
    }
    rows.push({ id: row.id, type: row.type, input: row.input });
  }
  return { rows, overflowed };
}

async function collectGardenOutcomes(tx: ReadTransaction) {
  const rejected = new Set<string>();
  const withdrawn = new Set<string>();
  const pending = new Set<string>();
  let scanned = 0;
  let overflowed = false;
  for await (const eff of iterateEffectRows(tx, {
    ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL,
    state: 'done', pageSize: 128,
  })) {
    scanned += 1;
    if (scanned > MAX_OUTCOME_SCAN) {
      overflowed = true;
      break;
    }
    const r = asRecord(eff.result);
    const status = trimmedStr(r.status);
    const keys = [trimmedStr(r.proposalKey), trimmedStr(r.revKey)].filter(Boolean);
    for (const k of keys) {
      if (status === 'rejected') rejected.add(k);
      else if (status === 'withdrawn') withdrawn.add(k);
      else if (status === 'pending_l2') pending.add(k);
    }
  }
  return { rejected, withdrawn, pending, overflowed };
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

  // Explicit cursor-paginated Kagami catalog iteration (stable across > pageSize*3 and varying pageSize).
  const pageRows: LiveFactRow[] = [];
  let hasMore = false;
  const startCursor = options.cursor
    ? { id: options.cursor.id, tick: options.cursor.changedTick as Tick }
    : undefined;
  for await (const row of iterateObjectCatalog(tx, {
    types: targetTypes,
    order: 'changed_desc',
    pageSize: Math.min(128, pageSize + 1),
    excludeHeld: false,
    ...(startCursor ? { cursor: startCursor } : {}),
  })) {
    if (pageRows.length < pageSize) {
      pageRows.push(row);
    } else {
      hasMore = true;
      break;
    }
  }
  const lastRow = pageRows.at(-1);
  const nextCursor: DiscoveryCursor | null = hasMore && lastRow
    ? { changedTick: lastRow.changedTick, id: lastRow.id }
    : null;

  const pageIds = pageRows.map(r => r.id);
  const revRows = pageIds.length
    ? await readFactsWithRevs(tx, { ids: pageIds, purpose: options.purpose })
    : [];
  const stickyById = new Map(revRows.map(r => [r.id, r.sticky]));
  const authorizedIds = new Set(revRows.map(r => r.id));
  const visibleRows = pageRows.filter(row =>
    authorizedIds.has(row.id) && !held.has(row.id) && !isCuriosityIsolated({
      type: row.type, purpose: row.purpose, value: row.data,
    }),
  );
  const excludedCount = pageRows.length - visibleRows.length;

  // Bounded edge, question-state, pending proposal & outcome lookups via cursor iterators.
  const visibleIds = visibleRows.map(r => r.id);
  const [edgeRows, qStateRows, pendingRes, outcomes] = await Promise.all([
    visibleIds.length
      ? readEdgeDirectory(tx, { anchors: visibleIds, direction: 'both', purpose: options.purpose, limit: 256 })
      : Promise.resolve([] as readonly LiveFactRow[]),
    readObjectCatalog(tx, {
      types: ['content.questionState'], purpose: options.purpose, limit: 256, excludeHeld: true,
    }),
    collectPendingProposals(tx),
    collectGardenOutcomes(tx),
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

  const suppressed = new Set<string>([
    ...outcomes.rejected, ...outcomes.withdrawn, ...outcomes.pending,
  ]);
  const existingPendingProposals: PendingProposalSummary[] = [];
  for (const row of pendingRes.rows) {
    const targets = extractProposalTargets(row.input);
    const primary = targets.find(t => t.rev !== undefined) ?? targets[0];
    const revKey = primary?.rev !== undefined ? `${row.type}:${primary.targetId}@${primary.rev}` : undefined;
    existingPendingProposals.push({
      commandId: row.id,
      type: row.type,
      ...(primary?.targetId ? { targetId: primary.targetId } : {}),
      ...(revKey ? { revKey } : {}),
    });
    for (const target of targets) {
      if (target.rev === undefined) continue;
      for (const fam of SEMANTIC_GARDENING_FAMILIES) suppressed.add(`${fam}:${target.targetId}@${target.rev}`);
    }
  }
  if (pendingRes.overflowed || outcomes.overflowed) {
    for (const row of visibleRows) {
      for (const fam of SEMANTIC_GARDENING_FAMILIES) suppressed.add(`${fam}:${row.id}@${row.currentRev}`);
    }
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
    readonly maySend: ExternalSourceRecipient;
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
  const maySend: ExternalSourceRecipient = params.maySend ?? (() => false);
  const prior = await host.snapshot(async tx => {
    const [pendingRes, outcomes] = await Promise.all([
      collectPendingProposals(tx),
      collectGardenOutcomes(tx),
    ]);
    const rejected = new Set(outcomes.rejected);
    const withdrawn = new Set(outcomes.withdrawn);
    const pending = new Set(outcomes.pending);
    for (const row of pendingRes.rows) {
      for (const target of extractProposalTargets(row.input)) {
        if (target.rev === undefined) continue;
        for (const fam of SEMANTIC_GARDENING_FAMILIES) pending.add(`${fam}:${target.targetId}@${target.rev}`);
      }
    }
    // Exact stepKey suppression lookups prevent any scan-window blind spot.
    for (const c of params.candidates) {
      const revKey = `${c.family}:${c.targetId}@${c.targetRev}`;
      const [rejRow, wdRow, l2Row] = await Promise.all([
        readEffectReceipt(tx, {
          ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL,
          stepKey: stableId('suppress', 'rejected', c.proposalKey, revKey),
        }),
        readEffectReceipt(tx, {
          ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL,
          stepKey: stableId('suppress', 'withdrawn', c.proposalKey, revKey),
        }),
        readEffectReceipt(tx, {
          ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL,
          stepKey: stableId('l2', c.proposalKey, revKey),
        }),
      ]);
      if (rejRow?.state === 'done') rejected.add(c.proposalKey);
      if (wdRow?.state === 'done') withdrawn.add(c.proposalKey);
      if (l2Row?.state === 'done') pending.add(c.proposalKey);
    }
    if (pendingRes.overflowed || outcomes.overflowed) {
      for (const c of params.candidates) pending.add(c.proposalKey);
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
  const candidateByKey = new Map(params.candidates.map(c => [c.proposalKey, c]));
  for (const key of plan.suppressedKeys) {
    const orig = candidateByKey.get(key);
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

  const recordL2Proposal = async (
    tx: DbTransaction,
    action: PlannedSemanticGardeningAction,
    revKey: string,
    cid: ReturnType<typeof commandId>,
    res: { readonly state: string; readonly proposals: readonly string[] },
  ): Promise<AppliedSemanticActionReceipt | undefined> => {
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
  };

  for (const action of [...plan.greenL1, ...plan.yellowL2]) {
    const orig = candidateByKey.get(action.proposalKey);
    const receipt = await host.lockedTx(async (tx): Promise<AppliedSemanticActionReceipt | undefined> => {
      const held = await listMemoryHolds(tx);
      const ids = [...new Set([
        action.targetId,
        ...(action.secondaryId ? [action.secondaryId] : []),
        ...action.evidenceIds,
      ])];
      if (ids.some(id => held.has(id))) return undefined;
      const revRows = await readFactsWithRevs(tx, { ids, includeAnyLearnerRev: true });
      const metaById = new Map(revRows.map(r => [r.id, r]));
      const reader = createAuthorizedFactReader(tx, params.purpose, maySend);
      const openLive = async (id: FactId) => {
        const meta = metaById.get(id);
        if (!meta || meta.tombstoned || meta.retractedRev !== null) return undefined;
        const snap = await readAvailable(() => reader.fact(id, { mode: 'following' }));
        if (!snap || isCuriosityIsolated(snap)) return undefined;
        return { snap, meta };
      };
      const target = await openLive(action.targetId);
      if (!target || target.snap.ref.rev !== action.targetRev) return undefined;
      const secondary = action.secondaryId ? await openLive(action.secondaryId) : undefined;
      if (action.secondaryId && !secondary) return undefined;
      if (secondary && orig?.secondaryRev !== undefined && secondary.snap.ref.rev !== orig.secondaryRev) {
        return undefined;
      }
      const evidenceSnaps: FactSnapshot[] = [];
      for (const evId of action.evidenceIds) {
        const opened = await openLive(evId);
        if (!opened) return undefined;
        evidenceSnaps.push(opened.snap);
      }

      const liveTargetSticky = target.meta.sticky || asRecord(target.meta.data).sticky === true;
      const liveSecondarySticky = secondary
        ? (secondary.meta.sticky || asRecord(secondary.meta.data).sticky === true) : false;
      const liveTargetLearner = target.meta.author === 'learner' || target.meta.anyLearnerRev;
      const liveSecondaryLearner = secondary
        ? (secondary.meta.author === 'learner' || secondary.meta.anyLearnerRev) : false;
      const isSemanticMerge = action.family === 'concept_alias_merge' && Boolean(action.secondaryId) && !action.alias;

      if (liveTargetSticky && (isSemanticMerge || action.family === 'withdraw_erroneous_edge')) {
        return {
          proposalKey: action.proposalKey, family: action.family, tier: 'red',
          status: 'blocked_red', historicalRefs: action.historicalRefs,
        };
      }

      const bound = host.boundHandler(modules, hooks, tx);
      const revKey = `${action.family}:${action.targetId}@${action.targetRev}`;
      const l2Cid = commandId(stableId('wave-c-l2', params.requestPrefix, action.proposalKey));

      if (action.family === 'withdraw_erroneous_edge') {
        const res = (await propose_revision(bound, {
          actor: 'companion', purpose: params.purpose, type: withdrawKnowledgeEdgeCommand,
          id: l2Cid, input: { id: target.snap.ref.id, expectedRev: target.snap.ref.rev },
        }, { review: true })).receipt;
        return recordL2Proposal(tx, action, revKey, l2Cid, res);
      }

      if (isSemanticMerge && secondary) {
        const res = await bound({
          actor: 'companion', purpose: params.purpose, type: evolveGraphCommand, id: l2Cid,
          input: {
            action: 'merge', id: target.snap.ref.id, expectedRev: target.snap.ref.rev,
            into: secondary.snap.ref.id, targetRev: secondary.snap.ref.rev,
          },
        });
        return recordL2Proposal(tx, action, revKey, l2Cid, res);
      }

      if (action.family === 'concept_alias_merge' && action.alias) {
        const aliasInput = {
          id: target.snap.ref.id, expectedRev: target.snap.ref.rev, alias: action.alias,
        } as unknown as Json;
        const canRunL1 = action.tier === 'green' && !liveTargetSticky && !liveTargetLearner;
        if (canRunL1) {
          const cid = commandId(stableId('wave-c-l1', params.requestPrefix, action.proposalKey));
          const res = await bound({
            actor: 'companion', purpose: params.purpose, type: 'content.addKnowledgeAlias',
            id: cid, input: aliasInput,
          });
          if (res.state !== 'done' || !res.wrote.length) return undefined;
          const appliedRev = res.wrote[0]!.rev;
          const undoToken = action.undo_token ?? `undo:wave-c:${cid}`;
          await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
            ownerKind: 'session', ownerId: GARDEN_OWNER,
            stepKey: stableId('l1', undoToken), label: SEMANTIC_GARDEN_OUTCOME_LABEL,
            input: { proposalKey: action.proposalKey, revKey },
            result: {
              status: 'applied_l1', proposalKey: action.proposalKey, revKey, commandId: cid,
              commandType: 'content.addKnowledgeAlias', undoToken,
              undo: {
                kind: 'remove_alias', entityId: target.snap.ref.id, alias: action.alias, expectedRev: appliedRev,
              },
              wroteId: target.snap.ref.id, appliedRev, historicalRefs: action.historicalRefs, atMs: nowMs,
            } as unknown as Json,
          }));
          return {
            proposalKey: action.proposalKey, family: action.family, tier: 'green', status: 'applied_l1',
            commandId: cid, wroteId: target.snap.ref.id, undoToken, historicalRefs: action.historicalRefs,
          };
        }
        const res = (await propose_revision(bound, {
          actor: 'companion', purpose: params.purpose, type: 'content.addKnowledgeAlias',
          id: l2Cid, input: aliasInput,
        }, { review: true })).receipt;
        return recordL2Proposal(tx, action, revKey, l2Cid, res);
      }

      if (!secondary) return undefined;
      const kind = action.edgeKind ?? (
        action.family === 'orphan_page_explains' ? 'explains'
          : action.family === 'block_addresses_pitfall' ? 'addresses_pitfall'
            : action.family === 'question_targets_concept' ? 'targets_concept'
              : 'related_to'
      );
      const fromKind = action.family === 'orphan_page_explains' || action.family === 'block_addresses_pitfall'
        ? 'chapter'
        : action.family === 'question_targets_concept' || action.family === 'question_misconception_link'
          ? 'question' : 'concept';
      const toKind = action.family === 'block_addresses_pitfall' ? 'misconception' : 'concept';
      const fromUse = {
        id: target.snap.ref.id, rev: target.snap.ref.rev, accessEpoch: target.snap.accessEpoch,
      };
      const toUse = {
        id: secondary.snap.ref.id, rev: secondary.snap.ref.rev, accessEpoch: secondary.snap.accessEpoch,
      };
      const edgePayload = {
        kind,
        scope: action.rationale,
        from: { kind: fromKind, sourceUse: fromUse, ...(action.blockId ? { blockId: action.blockId } : {}) },
        to: { kind: toKind, sourceUse: toUse },
        sourceUses: [fromUse, toUse],
      };
      const parsedEdge = parseEdgeClaim(edgePayload);
      const existingEdges = await readEdgeDirectory(tx, {
        anchors: [target.snap.ref.id], direction: 'out', relations: [kind], limit: 256,
      });
      const sameLiveEdge = existingEdges.some(row => {
        const d = asRecord(row.data);
        const f = asRecord(d.from);
        const t = asRecord(d.to);
        return trimmedStr(d.kind) === kind &&
          trimmedStr(asRecord(f.sourceUse).id) === target.snap.ref.id &&
          trimmedStr(asRecord(t.sourceUse).id) === secondary.snap.ref.id &&
          (action.blockId ? trimmedStr(f.blockId) === action.blockId : !trimmedStr(f.blockId));
      });
      let edgeId = factId(stableId('wave-c-edge', action.proposalKey, target.snap.ref.id, secondary.snap.ref.id));
      const existingById = (await listFactsStatus(tx, [edgeId]))[0];
      const edgeAlreadyExists = sameLiveEdge || (existingById !== undefined && existingById.retractedRev === null);
      if (existingById !== undefined) {
        edgeId = factId(stableId(
          'wave-c-edge-l2', action.proposalKey, target.snap.ref.id, secondary.snap.ref.id, String(target.snap.ref.rev),
        ));
      }
      const proofSnap = evidenceSnaps.find(
        ev => ev.type === knowledgeEdgeEvidenceType && Boolean(matchingKnowledgeEdgeEvidence(ev, parsedEdge)),
      );
      const canRunL1 = action.tier === 'green' &&
        !liveTargetSticky && !liveSecondarySticky &&
        !liveTargetLearner && !liveSecondaryLearner &&
        !edgeAlreadyExists && Boolean(proofSnap);
      if (canRunL1 && proofSnap) {
        const cid = commandId(stableId('wave-c-l1', params.requestPrefix, action.proposalKey));
        const verification = { id: proofSnap.ref.id, rev: proofSnap.ref.rev, accessEpoch: proofSnap.accessEpoch };
        const res = await bound({
          actor: 'companion', purpose: params.purpose, type: createVerifiedKnowledgeEdgeCommand, id: cid,
          input: { id: edgeId, purpose: params.purpose, edge: edgePayload, verification } as unknown as Json,
        });
        if (res.state !== 'done' || !res.wrote.length) return undefined;
        const appliedRev = res.wrote[0]!.rev;
        const undoToken = action.undo_token ?? `undo:wave-c:${cid}`;
        await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId: GARDEN_OWNER,
          stepKey: stableId('l1', undoToken), label: SEMANTIC_GARDEN_OUTCOME_LABEL,
          input: { proposalKey: action.proposalKey, revKey },
          result: {
            status: 'applied_l1', proposalKey: action.proposalKey, revKey, commandId: cid,
            commandType: createVerifiedKnowledgeEdgeCommand, undoToken,
            undo: { kind: 'withdraw_edge', edgeId, expectedRev: appliedRev },
            wroteId: edgeId, appliedRev, historicalRefs: action.historicalRefs, atMs: nowMs,
          } as unknown as Json,
        }));
        return {
          proposalKey: action.proposalKey, family: action.family, tier: 'green', status: 'applied_l1',
          commandId: cid, wroteId: edgeId, undoToken, historicalRefs: action.historicalRefs,
        };
      }
      const res = (await propose_revision(bound, {
        actor: 'companion', purpose: params.purpose, type: createKnowledgeEdgeCommand, id: l2Cid,
        input: { id: edgeId, purpose: params.purpose, edge: edgePayload } as unknown as Json,
      }, { review: true })).receipt;
      return recordL2Proposal(tx, action, revKey, l2Cid, res);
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
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const input = { proposalKey: params.proposalKey, revKey: params.revKey };
    const result = {
      status: params.status, proposalKey: params.proposalKey, revKey: params.revKey,
      reason: params.reason.slice(0, 240), ...(params.undoToken ? { undoToken: params.undoToken } : {}), atMs,
    } as unknown as Json;
    await recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: GARDEN_OWNER,
      stepKey: stableId('suppress', params.status, params.proposalKey, params.revKey),
      label: SEMANTIC_GARDEN_OUTCOME_LABEL, input, result,
    });
    if (params.status === 'withdrawn' && params.undoToken) {
      await recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: GARDEN_OWNER,
        stepKey: stableId('suppress', 'withdrawn-token', params.undoToken),
        label: SEMANTIC_GARDEN_OUTCOME_LABEL, input, result,
      });
    }
  }));
}

/** Undo an L1 semantic gardening action via kernel undoCommand with ownership/rev checks and idempotency. */
export async function undoSemanticGardeningAction(
  db: Db,
  _modules: readonly LoadedModule[],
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
  const reason = (params.reason ?? '学习者撤回绿灯整理').slice(0, 240);
  const tokenSuppressKey = stableId('suppress', 'withdrawn-token', params.undoToken);
  const l1StepKey = stableId('l1', params.undoToken);

  const check = await host.snapshot(async tx => {
    const alreadyByToken = await readEffectReceipt(tx, {
      ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL, stepKey: tokenSuppressKey,
    });
    if (alreadyByToken?.state === 'done') {
      const res = asRecord(alreadyByToken.result);
      return {
        kind: 'already_undone' as const,
        proposalKey: trimmedStr(res.proposalKey),
        revKey: trimmedStr(res.revKey),
      };
    }
    const l1Row = await readEffectReceipt(tx, {
      ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL, stepKey: l1StepKey,
    });
    if (l1Row?.state !== 'done') return { kind: 'not_found' as const };
    const hit = asRecord(l1Row.result);
    if (hit.status !== 'applied_l1' || hit.undoToken !== params.undoToken) return { kind: 'not_found' as const };
    const proposalKey = trimmedStr(hit.proposalKey);
    const revKey = trimmedStr(hit.revKey);
    const alreadyByKey = await readEffectReceipt(tx, {
      ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL,
      stepKey: stableId('suppress', 'withdrawn', proposalKey, revKey),
    });
    if (alreadyByKey?.state === 'done' && asRecord(alreadyByKey.result).undoToken === params.undoToken) {
      return { kind: 'already_undone' as const, proposalKey, revKey };
    }
    const origCmdId = trimmedStr(hit.commandId);
    const cmdType = trimmedStr(hit.commandType);
    const wroteId = trimmedStr(hit.wroteId);
    const appliedRev = typeof hit.appliedRev === 'number' && Number.isSafeInteger(hit.appliedRev) && hit.appliedRev >= 1
      ? hit.appliedRev : undefined;
    if (
      !ulidExact.test(origCmdId) || !ulidExact.test(wroteId) || appliedRev === undefined ||
      !(L1_ALLOWED_COMMANDS as readonly string[]).includes(cmdType)
    ) return { kind: 'not_found' as const };
    const [recorded, birth, liveRows, held] = await Promise.all([
      readRecordedCommand(tx, commandId(origCmdId)),
      readFactCommandBirth(tx, factId(wroteId), {
        rev: appliedRev, commandId: commandId(origCmdId),
        commandTypes: L1_ALLOWED_COMMANDS, author: 'companion',
      }),
      readFactsWithRevs(tx, { ids: [wroteId] }),
      listMemoryHolds(tx),
    ]);
    const live = liveRows[0];
    if (
      !recorded || recorded.type !== cmdType || recorded.state !== 'done' ||
      !birth || birth.rev !== appliedRev ||
      !live || live.tombstoned || live.retractedRev !== null ||
      live.sticky || live.author !== 'companion' || live.currentRev !== appliedRev ||
      held.has(wroteId)
    ) return { kind: 'not_found' as const };
    return { kind: 'ready' as const, origCmdId: commandId(origCmdId), proposalKey, revKey };
  });

  if (check.kind === 'already_undone') {
    return { undone: true, proposalKey: check.proposalKey, revKey: check.revKey };
  }
  if (check.kind !== 'ready') return { undone: false };

  try {
    await undoCommand(db, {
      learner: studioLearner,
      commandId: check.origCmdId,
      requestId: stableId('wave-c-undo', params.requestId, params.undoToken),
      actor: 'companion',
      reason,
      hooks,
    });
  } catch (error) {
    if (error instanceof KernelCommandError) {
      if (error.kind === 'command_already_undone') {
        const recorded = await host.snapshot(tx => readEffectReceipt(tx, {
          ownerKind: 'session', ownerId: GARDEN_OWNER, label: SEMANTIC_GARDEN_OUTCOME_LABEL,
          stepKey: tokenSuppressKey,
        }));
        if (recorded?.state === 'done') {
          return { undone: true, proposalKey: check.proposalKey, revKey: check.revKey };
        }
        return { undone: false };
      }
      if (
        error.kind === 'revision_conflict' || error.kind === 'protected_draft' ||
        error.kind === 'command_not_undoable' || error.kind === 'not_found'
      ) return { undone: false };
    }
    throw error;
  }

  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const input = { proposalKey: check.proposalKey, revKey: check.revKey };
    const result = {
      status: 'withdrawn', proposalKey: check.proposalKey, revKey: check.revKey,
      undoToken: params.undoToken, reason, atMs,
    } as unknown as Json;
    await recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: GARDEN_OWNER,
      stepKey: stableId('suppress', 'withdrawn', check.proposalKey, check.revKey),
      label: SEMANTIC_GARDEN_OUTCOME_LABEL, input, result,
    });
    await recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: GARDEN_OWNER,
      stepKey: tokenSuppressKey,
      label: SEMANTIC_GARDEN_OUTCOME_LABEL, input, result,
    });
  }));
  return { undone: true, proposalKey: check.proposalKey, revKey: check.revKey };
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

async function inquiryPrepRequest(
  db: Db, jobs: DurableJobManager, dedupKey: string, basisStep: string, witnesses: readonly AgentSource[],
) {
  const current = stableId('wave-c-inq-fail', dedupKey);
  const legacy = stableId('faculty-cls-prep', `inq-${dedupKey}`);
  const host = studioHost(db);
  let requestId = current;
  // 入队后可能尚未写入议题回执。精确查两种旧键，包含已完成或已取消的作业。
  for (const key of [current, legacy]) {
    const prior = await host.snapshot(tx => readDurableJobRequest(tx, FACULTY_PREP_JOB_KIND, key));
    if (!prior) continue;
    const input = (await jobs.get(prior.id))?.input;
    if (key === current) requestId = stableId('wave-c-inq-fail', dedupKey, basisStep);
    // 无对象信号也可能带有相同目录见证，必须先核对主概念。
    if (input?.conceptId !== witnesses[0]!.id) continue;
    const sources = input.sources;
    if (Array.isArray(sources) && sources.length) {
      // 旧信号带的是整个目录的依据，议题消费者只带本条见证。
      const sameBasis = key === current ? isDeepStrictEqual(sources, witnesses)
        : witnesses.every(w => sources.some(s => isDeepStrictEqual(s, w)));
      if (!sameBasis) continue;
    }
    return { requestId: key, existing: true };
  }
  return { requestId, existing: false };
}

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

  let remainingMaintenanceUsd = Number.isFinite(params.maintenanceUsd) && params.maintenanceUsd > 0
    ? params.maintenanceUsd : 0;
  let remainingExplorationUsd = Number.isFinite(params.explorationUsd) && params.explorationUsd > 0
    ? params.explorationUsd : 0;
  const deductLaneBudget = (kind: InquiryKind, amountUsd: number) => {
    if (params.zeroCostOnly || amountUsd <= 0) return;
    if (kind === 'free_exploration') {
      remainingExplorationUsd = Math.max(0, Number((remainingExplorationUsd - amountUsd).toFixed(6)));
    } else {
      remainingMaintenanceUsd = Math.max(0, Number((remainingMaintenanceUsd - amountUsd).toFixed(6)));
    }
  };
  const hasPriorInquiry = (stepKey: string) => host.snapshot(async tx => {
    const row = await readEffectReceipt(tx, {
      ownerKind: 'session', ownerId: INQUIRY_OWNER, label: INQUIRY_OUTCOME_LABEL, stepKey,
    });
    return row?.state === 'done';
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
      if (!(await hasPriorInquiry(stepKey))) {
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
      if (!(await hasPriorInquiry(stepKey))) {
        await persistOutcome({
          dedupKey: entry.dedupKey, kind: entry.kind, outcome,
          reason: inspected.status, witnesses: [],
        }, stepKey);
      }
      continue;
    }

    const witnesses = agentSources(inspected.facts);
    const basisStep = stableId('inq', entry.dedupKey, ...witnesses.map(w => `${w.id}@${w.rev}:${w.epoch}`));
    if (await hasPriorInquiry(basisStep)) continue;
    const primary = inspected.facts[0]!;
    const primaryTitle = trimmedStr(asRecord(primary.value).title) || primary.ref.id;
    const laneBudget = entry.kind === 'free_exploration' ? remainingExplorationUsd : remainingMaintenanceUsd;
    const requestedBudget = typeof entry.suggestedSmallBudget === 'number' &&
      Number.isFinite(entry.suggestedSmallBudget) && entry.suggestedSmallBudget > 0
      ? entry.suggestedSmallBudget : 0.2;
    const canDispatch = Boolean(
      params.jobs && params.allowLlmDispatch && (params.zeroCostOnly || laneBudget > 0),
    );
    const jobBudget = params.zeroCostOnly ? 0 : Math.min(requestedBudget, laneBudget);

    if (entry.kind === 'investigate_repeatedly_failing_concept') {
      const matched = inspected.misconceptions.some(m => asRecord(m.data).conceptId === primary.ref.id);
      if (canDispatch && params.jobs) {
        const { requestId: reqId, existing } = await inquiryPrepRequest(
          params.db, params.jobs, entry.dedupKey, basisStep, witnesses,
        );
        const queued = existing ? 0 : await schedule_agent_job.enqueueOnce(params.db, params.jobs, FACULTY_PREP_JOB_KIND, {
          requestId: reqId, topic: primaryTitle, minutes: 20, conceptId: primary.ref.id,
          sources: witnesses, rationale: entry.rationale, budgetUsd: jobBudget,
        });
        handedOffJobs += queued;
        if (queued > 0) deductLaneBudget(entry.kind, jobBudget);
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
        const queued = await schedule_agent_job.enqueueOnce(params.db, params.jobs, FACULTY_CHILD_JOB_KIND, {
          requestId: reqId, sources: witnesses, goal: `核查教材矛盾：${primaryTitle}`,
          scopeKey: `textbook_contradiction:${primary.ref.id}`, budgetUsd: jobBudget,
          cruiseKey: params.cruiseKey, targetKind: 'textbook_page', targetArtifactId: primary.ref.id,
          needsBlindReview: true, ...(params.zeroCostOnly ? { zeroCostOnly: true } : {}),
        });
        handedOffJobs += queued;
        if (queued > 0) deductLaneBudget(entry.kind, jobBudget);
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
