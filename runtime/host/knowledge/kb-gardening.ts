import {
  derivationId, expireGardeningJournal, factId, isExternalSourceUnconfirmed, isFactUnavailable, listEffectReceipts,
  listFactsStatus, readEffectReceipt, readEffectiveDerivation, readLearnerClock, reclassifyRetrievalTiers, stableId,
  type CommandId, type Db, type DbTransaction, type ExternalSourceCheck, type FactId, type Json, type ReadTransaction,
  type Revision, type SlotRef, type Tick,
} from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { readRetrievalTierCounts } from '@mangekyo/kernel';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import {
  buildKbGardeningPlan, type GardeningGreenAction, type GardeningInboxPlan, type GardeningYellowProposal, type KbGardeningSnapshot,
} from '@mangekyo/module-companion/views/kb-gardening';
import { stableMasteryConcepts } from '@mangekyo/module-companion/views/retrieval-tiers';
import {
  classifyGardeningError, collectSourceUses, GardeningRejection, liveEntry, mergeGardeningInbox,
  type GardeningDecisionRow, type GardeningGreenRow, type HostContentRow, type HostSourceUse,
} from '@mangekyo/module-companion/views/kb-gardening-view';
import { addSetValue, purposeAllowed } from '@mangekyo/module-content/views/content-guard';
import { normalizeKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import { questionStateId } from '@mangekyo/module-content/views/question-state';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { endpointDigest, openStudioEndpointHost, requestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader, externalSourceReadScope } from '../core/external-source-host.ts';
import { studioLearner } from '../core/identity.ts';
import { bindStudioSessionEffectWriter } from '../core/session-effects.ts';
import { listGardeningContent, listGardeningDependencies } from '@mangekyo/module-companion/views/gardening-inputs';

export const gardeningOwnerId = stableId('studio-kb-gardening');
export const GARDENING_ACTION_LABEL = 'kb-gardening-action';
export const GARDENING_DECISION_LABEL = 'kb-gardening-decision';
export const GARDENING_GREEN_LABEL = 'kb-gardening-green';
export const GARDENING_UNDO_LABEL = 'kb-gardening-undo';
export const COMPANION_GENERATED_TAG = 'studio:companion-generated';
export const GARDENING_UNDO_WINDOW_MS = 7 * 86_400_000;
export const SILENT_GREEN_KINDS: readonly string[] = [
  'normalize_equivalent_alias', 'retire_invalid_edge', 'publish_mistake_crystal', 'retire_mistake_crystal', 'repoint_redirected_reference',
];
export type GardeningHostDeps = {
  readonly carePause: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> };
  readonly content: LoadedModule; readonly learner: LoadedModule; readonly companion?: LoadedModule;
};
type VerifyContentUse = (use: HostSourceUse, type: string) => Promise<boolean>;
type AuxRow = Pick<HostContentRow, 'id' | 'type' | 'rev' | 'accessEpoch' | 'purpose' | 'retracted' | 'data'>;
type ScanRow = Omit<HostContentRow, 'revoked'> & { changedTick: string };
type SnapItems<K extends keyof KbGardeningSnapshot> = Array<Extract<NonNullable<KbGardeningSnapshot[K]>, readonly unknown[]>[number]>;
type CommandSpec = {
  readonly type: string; readonly actor: 'learner' | 'companion'; readonly input: Record<string, unknown>;
  readonly commandKey: string; readonly purpose?: 'storage' | 'teaching';
};
type ExecutionPlan = {
  readonly commands: readonly CommandSpec[];
  readonly decision: { proposalId: string; decision: 'accept' | 'dismiss' | 'apply_green' };
  readonly green?: Pick<GardeningGreenAction, 'actionId' | 'targetKind' | 'targetId' | 'title' | 'reason' | 'preview'> & {
    readonly actionKind: string; readonly undo: Record<string, unknown>;
  };
};
type ClientRequest = {
  proposalId?: string; actionId?: string; proposalKind?: string;
  targetIds?: unknown; targetRevisions?: unknown; children?: unknown;
};
const ACTION_FIELDS = ['proposalId', 'actionId', 'proposalKind', 'suggestedCommand', 'targetIds', 'targetRevisions', 'children'] as const;
const rec = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asStr = (v: unknown) => (typeof v === 'string' ? v : '');
const arr = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const asStrings = (v: unknown): string[] => arr(v).filter((i): i is string => typeof i === 'string');
const bump = (map: Map<FactId, number>, id: FactId) => map.set(id, (map.get(id) ?? 0) + 1);
const edgeEndpointId = (raw: unknown): FactId | undefined =>
  ((raw as Record<string, unknown> | undefined)?.sourceUse as HostSourceUse | undefined)?.id as FactId | undefined;
const isOriginalPage = (row: HostContentRow) => row.anyLearnerRev && !arr(row.data.tags).includes(COMPANION_GENERATED_TAG);
const isGone = (row?: HostContentRow) => !row || row.revoked || row.retracted;
const reject = (status: number, message: string, code: string): never => { throw new GardeningRejection(status, message, code); };
const invalidReq = (msg: string): never => reject(400, msg, 'invalid_request');
const guard = (msg: string): never => reject(403, msg, 'red_guardrail');
const mismatch = (msg: string): never => reject(409, msg, 'proposal_mismatch');
const guardSticky = (row: HostContentRow, msg: string) => { if (row.sticky) guard(msg); };
const requireLive = (entries: Map<string, HostContentRow>, id: unknown, fail: (msg: string) => never, msg: string) =>
  (typeof id === 'string' ? liveEntry(entries, id) : undefined) ?? fail(msg);
const crystalRow = (id: string, row?: Partial<AuxRow>): HostContentRow => ({
  id: factId(id), type: 'companion.mistakeCrystal', rev: row?.rev ?? (0 as Revision), accessEpoch: row?.accessEpoch ?? '0',
  purpose: row?.purpose ?? [], sticky: false, retracted: row?.retracted ?? false,
  anyLearnerRev: false, data: row?.data ?? {}, revoked: row?.retracted ?? false,
});
const cmd = (
  type: string, actor: 'learner' | 'companion', commandKey: string, input: Record<string, unknown>, purpose?: 'storage' | 'teaching',
): CommandSpec => ({ type, actor, commandKey, input, ...(purpose ? { purpose } : {}) });
const revOf = (r: HostContentRow) => ({ id: r.id, expectedRev: r.rev });
const withdrawEdgeCmd = (key: string, id: string, expectedRev: Revision) =>
  cmd('content.withdrawKnowledgeEdge', 'learner', key, { id, expectedRev });
const createEdgeCmd = (key: string, id: FactId, purpose: 'storage' | 'teaching', edge: Record<string, unknown>) =>
  cmd('content.createKnowledgeEdge', 'learner', key, { id, purpose, edge }, purpose);
const undoTextbookCmd = (key: string, input: Record<string, unknown>) => cmd('content.undoTextbookWrite', 'learner', key, input);
const crystalCmd = (key: string, input: Record<string, unknown>) =>
  cmd('companion.publishMistakeCrystal', 'companion', key, input, 'storage');
const disposeQuestionCmd = (key: string, id: string, expectedRev: Revision, stateRev: number, action: 'stop' | 'resume', reason: string) =>
  cmd('content.disposeQuestion', 'learner', key, { id, expectedRev, stateRev, disposition: { action, scope: 'all', reason } });
const stripEdgeVerification = ({ verification: _v, ...claim }: Record<string, unknown>): Record<string, unknown> => claim;
const refsOf = (v: unknown) => arr(v).flatMap(item => {
  const ref = rec(item);
  return typeof ref.id === 'string' && typeof ref.rev === 'number'
    ? [{ id: factId(ref.id), rev: ref.rev, epoch: String(ref.accessEpoch ?? ''),
         itemId: String(ref.itemId ?? ref.anchor ?? ''), direction: String(ref.direction ?? '') }] : [];
});
const asIso = (v: unknown): string | undefined =>
  typeof v === 'string' && !Number.isNaN(Date.parse(v)) && v.includes('T') ? v : undefined;
const purposeOf = (purposes: readonly string[]): 'teaching' | 'storage' => (purposeAllowed(purposes, 'teaching') ? 'teaching' : 'storage');
function collectAssetReferencedIds(data: Record<string, unknown>): FactId[] {
  const ids = new Set<FactId>();
  const add = (v: unknown) => { if (typeof v === 'string' && v.length === 26) ids.add(v as FactId); };
  for (const item of arr(data.basis)) add(rec(item).id);
  for (const raw of arr(data.blocks)) {
    const body = rec(rec(raw).body);
    add(rec(rec(body.target).fact).id);
    add(rec(rec(body.source).fact).id);
    for (const item of arr(body.allOf)) add(typeof item === 'string' ? item : rec(item).id);
  }
  return [...ids];
}
function extractPaperSourceQuestionIds(data: Record<string, unknown>): FactId[] {
  const paper = data.paper && typeof data.paper === 'object' ? rec(data.paper) : data;
  return arr(paper.questions).map(item => rec(rec(item).sourceQuestionRef).id)
    .filter((id): id is FactId => typeof id === 'string' && id.length === 26);
}
async function scanKbHostContent(tx: ReadTransaction, verifyContent: VerifyContentUse, nowMs = Date.now()) {
  const [{ rows }, { rows: auxRows }, clockTick] = await Promise.all([
    listGardeningContent(tx), listGardeningDependencies(tx), readLearnerClock(tx),
  ]);
  const clock = Number(clockTick);
  const updated = (row: ScanRow) => asIso(row.data.updatedAt) ??
    new Date(nowMs - Math.min(Math.max(0, clock - Number(row.changedTick ?? clock)), 24 * 3650) * 3_600_000).toISOString();
  const normalizedRows: ScanRow[] = (rows as unknown as ScanRow[]).map(raw => ({ ...raw, data: rec(raw.data) }));
  const isRowRevoked = checkContentRevocation(normalizedRows, verifyContent);
  const entries = new Map<string, HostContentRow>();
  const [revokedIds, knownLiveIds] = [new Set<FactId>(), new Set<FactId>()];
  const snapshotRows: (ScanRow & { revoked: boolean })[] = [];
  const conceptIdSet = new Set<FactId>();
  for (const raw of normalizedRows) {
    const full = { ...raw, revoked: await isRowRevoked(raw) };
    entries.set(raw.id, full);
    if (full.revoked) revokedIds.add(raw.id);
    else if (raw.type === 'activity.organizerNote') knownLiveIds.add(raw.id);
    if (raw.type === 'content.asset' && raw.data.kind === 'concept') conceptIdSet.add(raw.id);
    snapshotRows.push(full);
  }
  const dependencies = await readDependencies(auxRows as AuxRow[], entries, revokedIds, knownLiveIds, verifyContent);
  const { stoppedQuestionIds, attemptCounts, externalRefCounts, ...evidence } = dependencies;
  const { edges, referenceCounts, edgeConceptsByAsset } = indexEdges(snapshotRows, conceptIdSet);

  const entities: SnapItems<'entities'> = [];
  const textbookPages: SnapItems<'textbookPages'> = [];
  const questions: SnapItems<'questions'> = [];
  const mistakeNotes: SnapItems<'mistakeNotes'> = [];
  const assetRefs = (row: ScanRow & { revoked: boolean }) => {
    if (row.revoked) return {};
    const refIds = collectAssetReferencedIds(row.data);
    const cIds = [...new Set([...refIds.filter(id => conceptIdSet.has(id)), ...(edgeConceptsByAsset.get(row.id) ?? [])])];
    return { ...(refIds.length ? { referencedIds: refIds } : {}), ...(cIds.length ? { conceptIds: cIds } : {}) };
  };
  for (const row of snapshotRows) {
    if (row.type === 'content.knowledgeEdge') continue;
    const updatedAt = updated(row);
    const title = row.revoked ? row.id : String(row.data.title ?? row.id);
    const base = { id: row.id, title, rev: row.rev, updatedAt, purpose: row.purpose, sticky: row.sticky };
    if (row.type === 'content.asset') {
      const kind = row.data.kind;
      if (kind === 'concept' || kind === 'method' || kind === 'archetype') {
        const mergedInto = typeof row.data.merged_into === 'string' ? (row.data.merged_into as FactId) : null;
        entities.push({
          id: row.id, kind, canonicalName: title, ...(row.revoked ? { revoked: true } : {}),
          referenceCount: referenceCounts.get(row.id) ?? 0,
          learnerAuthored: row.anyLearnerRev === true, hasDefinition: arr(row.data.blocks).length > 0,
          ...(Array.isArray(row.data.aliases) && !row.revoked ? { aliases: asStrings(row.data.aliases) } : {}),
          ...(mergedInto ? { merged_into: mergedInto } : {}), purpose: row.purpose, sticky: row.sticky, updatedAt,
        });
      } else if (kind === 'question') {
        questions.push({
          ...base, status: stoppedQuestionIds.has(row.id) || purposeAllowed(row.purpose, 'teaching') ? 'active' : 'draft',
          attemptCount: attemptCounts.get(row.id) ?? 0, referenceCount: externalRefCounts.get(row.id) ?? 0, ...assetRefs(row),
        });
      }
    } else if (row.type === 'content.textbookPage') {
      if (row.data.archived === true) continue;
      const userAuthored = isOriginalPage(row);
      const blocks = arr(row.data.blocks) as Record<string, unknown>[];
      textbookPages.push({
        ...base, status: userAuthored ? 'active' : 'draft', referenceCount: externalRefCounts.get(row.id) ?? 0, ...assetRefs(row),
        ...(userAuthored ? { userAuthoredBlockIds: blocks.map(b => String(b.id ?? '')) } : {}),
      });
    } else {
      const sourceId = asStr(rec(row.data.source).id) as FactId;
      if (!sourceId) continue;
      const targetRow = entries.get(sourceId);
      const targetTitle = !row.revoked && targetRow && !targetRow.revoked && targetRow.data.title;
      mistakeNotes.push({
        id: row.id, targetId: sourceId, targetKind: targetRow?.type === 'content.textbookPage' ? 'chapter' : 'concept',
        ...(targetTitle ? { targetTitle: String(targetTitle) } : {}),
        summary: row.revoked ? row.id : String(row.data.markdown ?? row.data.title ?? row.id).slice(0, 240),
        createdAt: updatedAt, sticky: row.sticky, purpose: row.purpose,
      });
    }
  }
  const snapshot: KbGardeningSnapshot = {
    nowIso: new Date(nowMs).toISOString(), requiredPurpose: 'storage', revokedIds, knownLiveIds,
    entities, textbookPages, questions, edges, mistakeNotes, ...evidence,
  };
  return { snapshot, entries };
}

function indexEdges(rows: readonly HostContentRow[], conceptIds: ReadonlySet<FactId>) {
  const edges: SnapItems<'edges'> = [];
  const referenceCounts = new Map<FactId, number>();
  const edgeConceptsByAsset = new Map<FactId, Set<FactId>>();
  for (const row of rows) {
    if (row.type !== 'content.knowledgeEdge' || row.retracted) continue;
    const [fromId, toId] = [edgeEndpointId(row.data.from), edgeEndpointId(row.data.to)];
    if (!fromId || !toId) continue;
    edges.push({
      id: row.id, kind: String(row.data.kind ?? ''), fromId, toId, sticky: row.sticky, purpose: row.purpose,
      ...(row.data.verification != null ? { verified: true } : {}),
    });
    bump(referenceCounts, fromId);
    bump(referenceCounts, toId);
    // 撤权边保留在雷达中检查端点，但不能提供概念关联。
    if (row.revoked) continue;
    if (conceptIds.has(toId)) addSetValue(edgeConceptsByAsset, fromId, toId);
    if (conceptIds.has(fromId)) addSetValue(edgeConceptsByAsset, toId, fromId);
  }
  return { edges, referenceCounts, edgeConceptsByAsset };
}

function checkContentRevocation(rows: readonly ScanRow[], verifyContent: VerifyContentUse) {
  const rawById = new Map(rows.map(row => [row.id, row]));
  const [revokedMemo, visiting] = [new Map<FactId, boolean>(), new Set<FactId>()];
  const isRowRevoked = async (raw: ScanRow): Promise<boolean> => {
    if (revokedMemo.has(raw.id)) return revokedMemo.get(raw.id)!;
    if (raw.retracted || !purposeAllowed(raw.purpose, 'storage')) return true;
    if (visiting.has(raw.id)) return false;
    visiting.add(raw.id);
    let revoked = false;
    try {
      for (const use of collectSourceUses(raw.data)) {
        const peer = rawById.get(use.id as FactId);
        if (!(await verifyContent(use, raw.type)) || (peer && !peer.retracted && peer.id !== raw.id && (await isRowRevoked(peer)))) {
          revoked = true;
          break;
        }
      }
    } finally { visiting.delete(raw.id); }
    revokedMemo.set(raw.id, revoked);
    return revoked;
  };
  return isRowRevoked;
}

async function readDependencies(
  auxTyped: AuxRow[], entries: Map<string, HostContentRow>, revokedIds: Set<FactId>, knownLiveIds: Set<FactId>,
  verifyContent: VerifyContentUse,
) {
  const stoppedQuestionIds = new Set<FactId>();
  const attemptCounts = new Map<FactId, number>();
  const externalRefCounts = new Map<FactId, number>();
  const attemptOutcomes: SnapItems<'attemptOutcomes'> = [];
  const mistakeSignals: SnapItems<'mistakeSignals'> = [];
  const crystals: SnapItems<'crystals'> = [];
  const supersededAssertions = new Set(
    auxTyped.filter(a => a.type === 'companion.memoryAssertion')
      .map(a => rec(rec(a.data.belief).supersedes).id).filter((id): id is string => typeof id === 'string'),
  );
  for (const aux of auxTyped) {
    if (aux.type === 'capture.source') {
      const ok = !aux.retracted && purposeAllowed(aux.purpose, 'storage') &&
        (await verifyContent({ id: aux.id, rev: aux.rev, accessEpoch: aux.accessEpoch }, aux.type));
      (ok ? knownLiveIds : revokedIds).add(aux.id);
    } else if (aux.retracted) {
      revokedIds.add(aux.id);
    } else {
      knownLiveIds.add(aux.id);
      const data = aux.data ?? {};
      if (aux.type === 'content.questionState') {
        const qId = typeof data.questionId === 'string' ? (data.questionId as FactId) : undefined;
        if (qId && arr(data.restrictions).some(r => rec(r).action === 'stop' || rec(r).action === 'withdraw'))
          stoppedQuestionIds.add(qId);
      } else if (aux.type === 'activity.workbookAttempt' || aux.type === 'activity.workbookPaper') {
        for (const qId of new Set(extractPaperSourceQuestionIds(data))) {
          if (aux.type === 'activity.workbookAttempt') bump(attemptCounts, qId);
          bump(externalRefCounts, qId);
        }
        if (aux.type === 'activity.workbookAttempt') {
          const incorrect = arr(data.feedback).map(rec)
            .filter(i => i.result === 'incorrect' || i.result === 'partial').map(i => String(i.questionId));
          attemptOutcomes.push({
            id: aux.id, rev: aux.rev, epoch: aux.accessEpoch, purpose: aux.purpose, incorrectItems: [...new Set(incorrect)],
          });
        }
      } else if (aux.type === 'companion.memoryAssertion') {
        const [scope, links] = [rec(data.scope), arr(data.links).map(rec)];
        mistakeSignals.push({
          id: aux.id, rev: aux.rev, epoch: aux.accessEpoch, text: String(data.text ?? ''), purpose: aux.purpose,
          conceptIds: [...new Set([
            ...links.filter(l => l.kind === 'concept' && typeof l.id === 'string').map(l => l.id as FactId),
            ...(scope.kind === 'object' && typeof scope.object === 'string' ? [scope.object as FactId] : []),
          ])],
          evidence: refsOf(Array.isArray(data.evidence_refs) ? data.evidence_refs : data.evidence),
          forgotten: rec(data.belief).forgotten === true, superseded: supersededAssertions.has(aux.id),
        });
      } else if (aux.type === 'companion.mistakeCrystal') {
        crystals.push({
          id: aux.id, rev: aux.rev, conceptId: String(data.conceptId) as FactId,
          patternKey: String(data.patternKey ?? ''), rule: String(data.rule ?? ''),
          sourceRefs: refsOf(data.sourceRefs).map(({ id, rev, epoch }) => ({ id, rev, epoch })),
          ...(data.withdrawn === 'learner' || data.withdrawn === 'revoked' ? { withdrawn: data.withdrawn } : {}),
        });
        entries.set(aux.id, crystalRow(aux.id, aux));
      }
    }
  }
  return { stoppedQuestionIds, attemptCounts, externalRefCounts, attemptOutcomes, mistakeSignals, crystals };
}

export async function readGardeningEffects(tx: ReadTransaction) {
  const rows = await listEffectReceipts(tx, {
    ownerKind: 'session', ownerId: gardeningOwnerId,
    labels: [GARDENING_DECISION_LABEL, GARDENING_GREEN_LABEL, GARDENING_UNDO_LABEL],
  });
  const [undoneTokens, undoneLegacyIds] = [new Set<string>(), new Set<string>()];
  const decisions: GardeningDecisionRow[] = [];
  const green: (GardeningGreenRow & { undone: boolean })[] = [];
  for (const { label, step_key: stepKey, state, result: raw } of rows) {
    if (typeof stepKey !== 'string' || state !== 'done') continue;
    const result = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
    if (!result || typeof result !== 'object') continue;
    if (label === GARDENING_UNDO_LABEL) {
      if (typeof result.undoToken === 'string' && result.undoToken) undoneTokens.add(result.undoToken);
      else if (typeof result.actionId === 'string') undoneLegacyIds.add(result.actionId);
    } else if (label === GARDENING_DECISION_LABEL) {
      const proposalId = typeof result.proposalId === 'string' ? result.proposalId : stepKey.split(':').slice(2).join(':');
      if (proposalId && (result.decision === 'accept' || result.decision === 'dismiss'))
        decisions.push({ proposalId, decision: result.decision, result });
    } else if (label === GARDENING_GREEN_LABEL) {
      const actionId = typeof result.actionId === 'string' ? result.actionId : undefined;
      const undoToken = typeof result.undoToken === 'string' ? result.undoToken : String(rec(result.action).undo_token ?? '');
      if (actionId && result.status === 'executed' && undoToken) {
        green.push({
          stepKey, actionId, undoToken, result, undone: false,
          recordedAt: typeof result.recordedAt === 'string' ? result.recordedAt : null,
        });
      }
    }
  }
  for (const row of green) row.undone = undoneTokens.has(row.undoToken) || undoneLegacyIds.has(row.actionId);
  return { decisions, green, undoneTokens };
}
const assertNotRed = (plan: GardeningInboxPlan, targetIds: readonly string[], actionKind: string) => {
  for (const g of plan.red) {
    if (g.blockedAction === actionKind && g.blockedAction !== 'overwrite_user_authored_textbook' &&
        g.blockedAction !== 'overwrite_sticky_target' && targetIds.includes(g.assetId))
      guard(`目标命中红灯护栏（${g.rule}）：${g.reason}`);
  }
};
const readQuestionStateRev = async (tx: ReadTransaction, questionId: string) =>
  (await listFactsStatus(tx, [await questionStateId(factId(questionId))]))[0]?.currentRev;
function planAcceptCommands(
  plan: GardeningInboxPlan, proposal: GardeningYellowProposal, request: ClientRequest, entries: Map<string, HostContentRow>,
): ExecutionPlan {
  const needLive = (id: unknown, msg: string) => requireLive(entries, id, mismatch, msg);
  const decision = { proposalId: proposal.proposalId, decision: 'accept' as const };
  if (proposal.proposalKind === 'merge_duplicate_concepts') {
    const { mergeEntityId: mergeId, keepEntityId: keepId } = proposal.detail;
    if (!mergeId || !keepId) mismatch('重复概念提案缺少合并目标。');
    assertNotRed(plan, [mergeId as string], proposal.proposalKind);
    const merge = needLive(mergeId, '合并目标已变化，请刷新后重试。');
    const keep = needLive(keepId, '合并目标已变化，请刷新后重试。');
    guardSticky(merge, '合出侧已设置 sticky 保护，严禁合并。');
    if (typeof merge.data.merged_into === 'string') mismatch('合出侧已是重定向实体。');
    const mergeIn = { action: 'merge', ...revOf(merge), into: keepId, targetRev: keep.rev };
    return { decision, commands: [cmd('content.evolveGraph', 'learner', `merge:${proposal.proposalId}`, mergeIn)] };
  }
  if (proposal.proposalKind === 'propose_emergency_card') {
    const { compressionTargetId, noteIds: rawNotes, recommendedArtifact } = proposal.detail;
    const targetId = compressionTargetId ?? proposal.targetIds[0];
    const target = needLive(targetId, '压缩目标已变化，请刷新后重试。');
    const notes = (rawNotes ?? []).flatMap(id => {
      const row = liveEntry(entries, id);
      return row ? [{ title: String(row.data.title ?? '错题备注'), markdown: String(row.data.markdown ?? '') }] : [];
    });
    if (!notes.length) mismatch('错题备注已不可用，请刷新后重试。');
    const targetTitle = String(target.data.title ?? targetId);
    const pageId = factId(stableId('kb-gardening-emergency-card', proposal.proposalId));
    const artifact = recommendedArtifact === 'decision_tree' ? '易混决策树' : '考前 3 分钟急救卡';
    const blocks = [
      `伴生${artifact}：依据 ${notes.length} 条错题/避坑备注整理（仅追加伴生页，不改动原教材正文）。`,
      `速查要点：\n${notes.map(n => `- ${n.markdown.replace(/\s+/g, ' ').trim().slice(0, 160) || n.title}`).join('\n')}`,
      `三分钟自检：\n${notes.map((n, i) => `${i + 1}. ${n.title}`).join('\n')}`,
    ].map((text, i) => ({ id: `b${i + 1}`, parentId: null, body: { kind: 'text', text } }));
    return {
      decision,
      commands: [cmd('content.createTextbookPage', 'companion', `emergency:${proposal.proposalId}`, {
        id: pageId, clientEditSeq: 1, purpose: ['storage'],
        page: {
          title: `${artifact} · ${targetTitle}`, blocks, tags: [COMPANION_GENERATED_TAG, 'kb-gardening-emergency-card'],
          basis: [{ id: target.id, rev: target.rev, epoch: target.accessEpoch, type: target.type }],
        },
      })],
      green: {
        actionId: `green:emergency_card:${proposal.proposalId}`, actionKind: 'propose_emergency_card',
        targetKind: 'textbook_page', targetId: pageId, title: `伴生急救卡：${targetTitle}`,
        reason: '采纳急救卡提案生成的伴生教材页（append-only）。',
        preview: { previousStatus: 'draft', nextStatus: 'archived' }, undo: { kind: 'undo_page_creation', pageId },
      },
    };
  }
  if (proposal.proposalKind === 'cleanup_dangling_reference') {
    const dangling = plan.radar.danglingReferences.find(item => item.id === (proposal.detail.danglingReferenceId ?? '')) ??
      mismatch('悬空引用已变化，请刷新后重试。');
    assertNotRed(plan, [dangling.holderId], proposal.proposalKind);
    if (dangling.holderKind !== 'edge') return { decision, commands: [] };
    const edge = needLive(dangling.holderId, '悬空引用来源已不可用。');
    guardSticky(edge, '该知识边已设置 sticky 保护，严禁撤回。');
    return { decision, commands: [withdrawEdgeCmd(`withdraw:${proposal.proposalId}`, dangling.holderId, edge.rev)] };
  }
  if (proposal.proposalKind === 'propose_split_coarse_concept') {
    const conceptRow = needLive(proposal.targetIds[0], '粗粒度概念已变化，请刷新后重试。');
    assertNotRed(plan, [conceptRow.id], proposal.proposalKind);
    guardSticky(conceptRow, '该概念已设置 sticky 保护，严禁拆分。');
    const children = arr(request.children);
    if (children.length < 2 || children.length > 16)
      reject(400, '拆分粗粒度概念需要提供 2–16 个子概念名称（children），本次未写入。', 'split_children_required');
    const entityKind = conceptRow.data.kind === 'method' || conceptRow.data.kind === 'archetype' ? conceptRow.data.kind : 'concept';
    const parentUse = { id: conceptRow.id, rev: conceptRow.rev, accessEpoch: conceptRow.accessEpoch };
    const parsedChildren = children.map((child, index) => {
      const input = rec(child);
      const name = (asStr(input.name) || asStr(input.canonicalName)).trim();
      if (!name) invalidReq('拆分后的子概念需要名称。');
      return {
        id: factId(stableId('kb-gardening-split-child', proposal.proposalId, String(index), name)),
        entity: { kind: entityKind, canonicalName: name, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: '园艺拆分粗粒度概念', candidates: [], sourceUses: [parentUse] },
      };
    });
    const purpose = purposeOf(conceptRow.purpose);
    const splitIn = {
      action: 'split', ...revOf(conceptRow), purpose, children: parsedChildren, reattachments: [],
      reason: `学习者采纳园艺拆分提案：${String(conceptRow.data.title ?? conceptRow.id)}`,
    };
    return { decision, commands: [cmd('content.evolveGraph', 'learner', `split:${proposal.proposalId}`, splitIn, purpose)] };
  }
  return mismatch('该提案类型暂不支持执行。');
}
const stale = (msg: string): never => reject(409, msg, 'action_stale');
function greenTarget({ actionKind, targetId }: GardeningGreenAction, entries: Map<string, HostContentRow>) {
  const row = entries.get(targetId);
  if (actionKind === 'publish_mistake_crystal' && !row) return crystalRow(targetId);
  // 允许退休已撤权但仍存在的边，其余动作只接受可读目标。
  if (actionKind === 'retire_invalid_edge') return row?.type === 'content.knowledgeEdge' && !row.retracted ? row : undefined;
  return liveEntry(entries, targetId);
}
async function planGreenCommands(
  tx: ReadTransaction, green: GardeningGreenAction, entries: Map<string, HostContentRow>,
): Promise<ExecutionPlan> {
  const target = greenTarget(green, entries) ?? stale('绿灯目标已不可用，请刷新后重试。');
  guardSticky(target, '目标已设置 sticky 保护。');
  const result = (commands: readonly CommandSpec[], undo: Record<string, unknown>): ExecutionPlan => ({
    decision: { proposalId: green.actionId, decision: 'apply_green' }, commands,
    green: {
      actionId: green.actionId, actionKind: green.actionKind, targetKind: green.targetKind, targetId: green.targetId,
      title: green.title, reason: green.reason, preview: green.preview, undo,
    },
  });
  if (green.actionKind === 'archive_stale_unused_draft') {
    if (green.targetKind === 'textbook_page') {
      if (isOriginalPage(target)) guard('该教材页包含用户原创正文，严禁自动归档。');
      return result(
        [cmd('content.archiveTextbookPage', 'learner', `archive:${green.actionId}`, { id: green.targetId, expectedRev: target.rev })],
        { kind: 'undo_page_archive', pageId: green.targetId, priorRev: target.rev },
      );
    }
    if (green.targetKind === 'question') {
      const stateRev = (await readQuestionStateRev(tx, green.targetId)) ?? stale('题目处置基版不可用，请刷新后重试。');
      return result(
        [disposeQuestionCmd(`dispose:${green.actionId}`, green.targetId, target.rev, stateRev, 'stop', '园艺归档闲置草稿题（可逆停用，非永久删除）。')],
        { kind: 'resume_question', questionId: green.targetId },
      );
    }
    return stale('该绿灯目标类型不支持归档。');
  }
  if (green.actionKind === 'normalize_equivalent_alias') {
    if (green.targetKind !== 'entity') stale('仅支持归并概念实体。');
    const { keepId, alias, addAlias } = green.preview;
    const keep = requireLive(entries, keepId, stale, '保留侧实体已不可用，请刷新后重试。');
    if (typeof alias !== 'string' || typeof keep.data.merged_into === 'string') stale('保留侧实体已成为重定向实体。');
    const commands = [cmd('content.normalizeEquivalentEntity', 'companion', `alias-merge:${green.actionId}`, {
      ...revOf(target), into: keep.id, targetRev: keep.rev,
    })];
    const keepNames = [keep.data.title, ...asStrings(keep.data.aliases)]
      .filter((n): n is string => typeof n === 'string').map(normalizeKnowledgeName);
    const added = addAlias === true && !keepNames.includes(normalizeKnowledgeName(alias as string));
    if (added) commands.push(cmd('content.addKnowledgeAlias', 'companion', `alias-add:${green.actionId}`, { ...revOf(keep), alias }));
    return result(commands, { kind: 'undo_alias', entityId: target.id, keepId: keep.id, alias, addAlias: added });
  }
  if (green.actionKind === 'retire_invalid_edge') {
    if (green.targetKind !== 'edge') stale('仅支持退休知识边。');
    const { goneTargetId, supersededBy } = green.preview;
    if (typeof goneTargetId === 'string') {
      const gone = entries.get(goneTargetId);
      if (!gone || !(gone.revoked || gone.retracted)) stale('失效目标当前仍可读，未退休这条边。');
    }
    if (typeof supersededBy === 'string') {
      const stronger = entries.get(supersededBy);
      if (isGone(stronger) || stronger!.data.verification == null) stale('更强的实证边已不可用。');
    }
    return result([withdrawEdgeCmd(`retire:${green.actionId}`, target.id, target.rev)], {
      kind: 'restore_retired_edge', withdrawnEdgeId: target.id,
      originalEdge: stripEdgeVerification(target.data), originalPurpose: purposeOf(target.purpose),
      ...(typeof goneTargetId === 'string' ? { goneTargetId } : {}),
    });
  }
  if (green.actionKind === 'publish_mistake_crystal' || green.actionKind === 'retire_mistake_crystal') {
    const { crystalId, expectedRev, conceptId, patternKey, rule, sourceRefs } = green.preview;
    const crystal = typeof crystalId === 'string' ? crystalId : stale('错因规律标识缺失。');
    const existing = entries.get(crystal);
    if (existing?.revoked || existing?.retracted || (expectedRev !== undefined && (!existing || existing.rev !== expectedRev)))
      stale('错因规律已变化，请刷新后重试。');
    if (green.actionKind === 'retire_mistake_crystal')
      return result([crystalCmd(`crystal-retire:${green.actionId}`, { action: 'withdraw', id: crystal, expectedRev, by: 'revoked' })],
        { kind: 'retired_crystal', crystalId: crystal });
    const refs = arr(sourceRefs) as Record<string, unknown>[];
    if (typeof conceptId !== 'string' || typeof patternKey !== 'string' || typeof rule !== 'string' || refs.length < 3)
      stale('错因规律缺少完整依据。');
    return result([crystalCmd(`crystal:${green.actionId}`, {
      action: 'publish', id: crystal, ...(existing ? { expectedRev: existing.rev } : {}),
      data: { conceptId, patternKey, rule, sourceRefs: refs.map(ref => ({ ...ref, accessEpoch: ref.epoch, direction: 'support' })) },
    })], { kind: 'undo_crystal', crystalId: crystal, priorRev: existing?.rev ?? null });
  }
  if (green.actionKind === 'repoint_redirected_reference') return planRepoint(green, target, entries, result);
  return stale('该绿灯动作类型不支持执行。');
}
function planRepoint(
  green: GardeningGreenAction, target: HostContentRow, entries: Map<string, HostContentRow>,
  result: (commands: readonly CommandSpec[], undo: Record<string, unknown>) => ExecutionPlan,
) {
  if (green.targetKind !== 'edge') stale('仅支持改指知识边引用。');
  const { toTargetId, fromTargetId } = green.preview;
  const resolvedTarget = requireLive(entries, toTargetId, stale, '改指目标已不可用，请刷新后重试。');
  const claim = stripEdgeVerification(target.data);
  const endpointKey: 'from' | 'to' = green.actionId.includes(':fromId:') ? 'from' : 'to';
  const otherKey: 'from' | 'to' = endpointKey === 'from' ? 'to' : 'from';
  const endpoint = rec(claim[endpointKey]);
  if (endpoint.blockId !== undefined) reject(409, '带块定位的引用暂不支持自动改指。', 'repoint_block_unsupported');
  const otherId = edgeEndpointId(claim[otherKey]);
  if (otherId === toTargetId) reject(409, '改指将产生自环边，已拒绝。', 'repoint_self_loop');
  const resolvedUse = { id: toTargetId as string, rev: resolvedTarget.rev, accessEpoch: resolvedTarget.accessEpoch };
  const existingUses = arr(claim.sourceUses) as { id?: string; rev?: number; accessEpoch?: string }[];
  const mergedUses = [
    ...existingUses.filter(u => u.id !== toTargetId && (u.id !== fromTargetId || otherId === fromTargetId)), resolvedUse,
  ];
  const canTeach = (row?: HostContentRow) => !row || purposeAllowed(row.purpose, 'teaching');
  const preservedPurpose = canTeach(target) && canTeach(resolvedTarget) && mergedUses.every(u => !u.id || canTeach(entries.get(u.id)))
    ? 'teaching' : 'storage';
  const repointedEdgeId = factId(stableId('kb-gardening-repointed-edge', green.actionId, String(target.rev)));
  return result([
    withdrawEdgeCmd(`repoint-withdraw:${green.actionId}`, green.targetId, target.rev),
    createEdgeCmd(`repoint-create:${green.actionId}`, repointedEdgeId, preservedPurpose, {
      ...claim, [endpointKey]: { ...endpoint, sourceUse: resolvedUse }, sourceUses: mergedUses,
    }),
  ], {
    kind: 'restore_edge', originalEdge: claim, originalPurpose: purposeOf(target.purpose),
    repointedEdgeId, withdrawnEdgeId: green.targetId, fromTargetId,
  });
}
async function planGardeningDecision(
  tx: ReadTransaction, plan: GardeningInboxPlan, entries: Map<string, HostContentRow>,
  request: ClientRequest & { action: 'accept' | 'dismiss' | 'apply_green' },
): Promise<ExecutionPlan> {
  if (request.action === 'apply_green') {
    const actionId = asStr(request.actionId) || invalidReq('缺少绿灯动作标识。');
    const found = plan.green
      .find(i => i.actionId === actionId && i.executed !== true) ?? reject(404, '该绿灯动作不存在或已执行。', 'action_not_found');
    return planGreenCommands(tx, found, entries);
  }
  const proposalId = asStr(request.proposalId) || invalidReq('缺少提案标识。');
  const requestedTargets = asStrings(request.targetIds);
  if (request.action === 'accept' && requestedTargets.length && request.proposalKind)
    assertNotRed(plan, requestedTargets, request.proposalKind);
  const proposal = plan.yellow.find(i => i.proposalId === proposalId) ?? reject(404, '该园艺提案不存在或已被处理。', 'proposal_not_found');
  if (request.proposalKind !== undefined && request.proposalKind !== proposal.proposalKind)
    mismatch('提案类型与实时计划不匹配，请刷新后重试。');
  if (request.targetIds !== undefined &&
      (requestedTargets.length !== proposal.targetIds.length || proposal.targetIds.some((id, i) => id !== requestedTargets[i])))
    mismatch('提案目标与实时计划不匹配，请刷新后重试。');
  if (request.targetRevisions !== undefined &&
      (!Array.isArray(request.targetRevisions) || request.targetRevisions.length !== proposal.targetIds.length ||
       proposal.targetIds.some((id, i) => (entries.get(id)?.rev ?? 0) !== (request.targetRevisions as unknown[])[i])))
    mismatch('这两个概念已更新，请核对新版本后再决定。');
  return request.action === 'dismiss'
    ? { commands: [], decision: { proposalId, decision: 'dismiss' } }
    : planAcceptCommands(plan, proposal, request, entries);
}
async function planGardeningUndo(
  tx: ReadTransaction, undoToken: string, result: Record<string, unknown>,
  entries: Map<string, HostContentRow>, verifyContent: VerifyContentUse,
): Promise<readonly CommandSpec[]> {
  const conflict = (msg: string): never => reject(409, msg, 'undo_conflict');
  const unavail = (msg: string): never => reject(409, msg, 'undo_unavailable');
  const undo = (result.undo as Record<string, unknown> | undefined) ?? unavail('该执行记录缺少撤回凭据。');
  const requireAuthorized = (id: string, allowArchived = false) => {
    const entry = entries.get(id) ?? reject(404, '撤回目标不存在。', 'undo_not_found');
    if (entry.revoked) reject(403, '撤回目标已撤权或不可读，拒绝撤回写入。', 'target_revoked');
    if (entry.retracted) conflict('撤回目标已撤回或删除。');
    if (!allowArchived && entry.type === 'content.textbookPage' && entry.data.archived === true) conflict('教材页当前处于归档状态。');
    return entry;
  };
  const restoreEdge = async (keyPrefix: string) => {
    const original = (undo.originalEdge as Record<string, unknown> | undefined) ?? unavail('原始边快照缺失。');
    for (const use of collectSourceUses(original)) {
      const peer = entries.get(use.id);
      if (peer?.revoked || peer?.retracted || !(await verifyContent(use, 'content.knowledgeEdge')))
        reject(403, '原始边依据已撤权或不可用，拒绝重建。', 'target_revoked');
    }
    const purpose: 'storage' | 'teaching' = undo.originalPurpose === 'teaching' ? 'teaching' : 'storage';
    const restoredId = factId(stableId('kb-gardening-restored-edge', undoToken));
    return createEdgeCmd(`${keyPrefix}:${undoToken}`, restoredId, purpose, stripEdgeVerification(original));
  };
  if (undo.kind === 'undo_page_creation') {
    const pageId = String(undo.pageId);
    return [undoTextbookCmd(`undo-create:${undoToken}`, { id: pageId, expectedRev: requireAuthorized(pageId).rev, priorRev: null })];
  }
  if (undo.kind === 'undo_page_archive') {
    const pageId = String(undo.pageId);
    const page = requireAuthorized(pageId, true);
    if (page.data.archived !== true) conflict('归档页已不在归档状态。');
    const input = { id: pageId, expectedRev: page.rev, priorRev: Number(undo.priorRev), appliedRev: page.rev };
    return [undoTextbookCmd(`undo-archive:${undoToken}`, input)];
  }
  if (undo.kind === 'resume_question') {
    const questionId = String(undo.questionId);
    const question = requireAuthorized(questionId);
    const stateRev = (await readQuestionStateRev(tx, questionId)) ?? conflict('题目处置记录已不可用。');
    return [disposeQuestionCmd(`undo-dispose:${undoToken}`, questionId, question.rev, stateRev, 'resume', '学习者一键撤回园艺归档停用。')];
  }
  if (undo.kind === 'restore_edge') {
    const repointed = entries.get(String(undo.repointedEdgeId));
    if (repointed?.revoked) reject(403, '改指后的边已撤权，拒绝撤回写入。', 'target_revoked');
    const createCmd = await restoreEdge('undo-repoint-create');
    if (repointed && !repointed.retracted) {
      guardSticky(repointed, '改指后的边已设置 sticky 保护。');
      return [withdrawEdgeCmd(`undo-repoint-withdraw:${undoToken}`, repointed.id, repointed.rev), createCmd];
    }
    return [createCmd];
  }
  if (undo.kind === 'restore_retired_edge') {
    if (typeof undo.goneTargetId === 'string' && isGone(entries.get(undo.goneTargetId))) conflict('原目标仍不可用，无法重建这条边。');
    return [await restoreEdge('undo-retire')];
  }
  if (undo.kind === 'undo_alias') {
    const merged = requireAuthorized(String(undo.entityId));
    if (typeof merged.data.merged_into !== 'string') conflict('该实体已不再重定向，无需恢复。');
    const commands: CommandSpec[] = [];
    if (undo.addAlias === true) {
      const keep = requireAuthorized(String(undo.keepId));
      const aliasIn = { ...revOf(keep), alias: String(undo.alias) };
      commands.push(cmd('content.removeKnowledgeAlias', 'companion', `undo-alias:${undoToken}`, aliasIn));
    }
    commands.push(cmd('content.restoreNormalizedEntity', 'companion', `undo-merge:${undoToken}`, revOf(merged)));
    return commands;
  }
  if (undo.kind === 'undo_crystal') {
    const crystal = requireAuthorized(String(undo.crystalId));
    const priorRev = typeof undo.priorRev === 'number' ? undo.priorRev : null;
    return [crystalCmd(`undo-crystal:${undoToken}`, priorRev === null
      ? { action: 'withdraw', ...revOf(crystal), by: 'learner' }
      : { action: 'restore', ...revOf(crystal), priorRev })];
  }
  return unavail(undo.kind === 'retired_crystal' ? '这条错因规律因来源撤权而退库，无法恢复。' : '未知的撤回凭据类型。');
}
function parseActionRequest(raw: Record<string, unknown>, requestId: string) {
  const batch = raw.batch === true;
  const items: Record<string, unknown>[] = batch ? (arr(raw.proposals) as Record<string, unknown>[]) : [raw];
  if (!items.length || items.length > 64) invalidReq('批量园艺请求为空或超出上限 64。');
  const batchAction = asStr(raw.action);
  const effectInput = {
    batch,
    items: items.map(item => {
      const action = batch ? batchAction : item.action;
      return Object.fromEntries([
        ...(action !== undefined ? [['action', action]] : []),
        ...ACTION_FIELDS.filter(k => item[k] !== undefined).map(k => [k, item[k]] as const),
      ]);
    }),
  };
  return { requestId, batch, batchAction, items, effectInput, effectDigest: endpointDigest(effectInput as Json) };
}
function parseUndoRequest(raw: Record<string, unknown>, requestId: string) {
  const [actionId, undoToken] = [asStr(raw.actionId), asStr(raw.undo_token)];
  if (!actionId || !undoToken) invalidReq('缺少撤回动作标识或凭据。');
  const effectInput = { actionId, undoToken };
  return { requestId, actionId, undoToken, effectInput, effectDigest: endpointDigest(effectInput as Json) };
}
function openGardeningCore(db: Db, deps: GardeningHostDeps) {
  const errChecks = { isUnavailable: isFactUnavailable, isExternalUnconfirmed: isExternalSourceUnconfirmed };
  const host = openStudioEndpointHost(db, error => classifyGardeningError(error, errChecks));
  const modules = [deps.content, deps.learner, ...(deps.companion ? [deps.companion] : [])];
  const openRead = <T>(run: (tx: DbTransaction, check: ExternalSourceCheck) => Promise<T>) =>
    externalSourceReadScope(db, studioLearner).read(async () => {}, run);
  const verifierFor = (tx: ReadTransaction, check: ExternalSourceCheck): VerifyContentUse => {
    const reader = createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true });
    const memo = new Map<string, Promise<boolean>>();
    return use => {
      const key = `${use.id}:${use.rev}:${use.accessEpoch ?? ''}`;
      const cached = memo.get(key);
      if (cached) return cached;
      const pending = (async () => {
        if ((await listFactsStatus(tx, [use.id]))[0]?.type !== captureSourceType) return true;
        try {
          const ref = { id: factId(use.id), rev: use.rev as Revision, accessEpoch: String(use.accessEpoch) as Tick };
          await reader.reopen({ ...ref, mode: 'pinned', type: captureSourceType });
          return true;
        } catch (error) {
          if (isExternalSourceUnconfirmed(error) || !isFactUnavailable(error)) throw error;
          return false;
        }
      })();
      memo.set(key, pending);
      return pending;
    };
  };
  const loadInbox = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
    const { snapshot, entries } = await scanKbHostContent(tx, verifierFor(tx, check));
    const effects = await readGardeningEffects(tx);
    const plan = mergeGardeningInbox(buildKbGardeningPlan(snapshot), effects, entries);
    const yellow = plan.yellow.map(p =>
      p.proposalKind === 'merge_duplicate_concepts' ? { ...p, targetRevisions: p.targetIds.map(id => entries.get(id)?.rev ?? 0) } : p);
    return { plan: { ...plan, yellow }, entries, effects };
  };
  const executeCommands = async (tx: DbTransaction, requestKey: string, specs: readonly CommandSpec[]) => {
    const bound = host.boundHandler(modules, createStudioCommandHooks({}), tx, {
      bindCommandRead: (inner, _req, base) => ({
        ...base,
        slot: async (ref: SlotRef) => {
          const row = await readEffectiveDerivation(inner, { slotType: ref.type, slotKey: ref.key, requireCurrent: true });
          if (!row) return { id: derivationId('0'.repeat(26)), slot: ref, outcome: { kind: 'unknown' as const, reason: '当前核验槽尚无落定结果。' } };
          const value = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
          return {
            id: derivationId(row.id), slot: ref,
            outcome: value?.kind === 'unknown' ? { kind: 'unknown' as const, reason: String(value.reason ?? '') }
              : { kind: 'value' as const, value: value?.value ?? value },
          };
        },
      }),
    });
    const receipts = [];
    for (const spec of specs) {
      const cmdId = stableId('kb-gardening-command', requestKey, spec.commandKey) as CommandId;
      const receipt = await bound({
        actor: spec.actor, purpose: spec.purpose ?? 'storage', type: spec.type, id: cmdId, input: spec.input as Json,
      });
      if (receipt.state !== 'done') throw requestError(409, '园艺命令未落定，已整体回滚。', 'command_not_done');
      receipts.push({ ...receipt, commandId: cmdId });
    }
    return receipts;
  };
  const checkIdempotent = async (tx: ReadTransaction, stepKey: string, label: string, digest: string, conflictMsg: string) => {
    const saved = await readEffectReceipt(tx, { ownerKind: 'session', ownerId: gardeningOwnerId, stepKey, label });
    if (!saved) return undefined;
    if (saved.input_digest !== digest || saved.state !== 'done') reject(409, conflictMsg, 'duplicate_request_conflict');
    return saved.result;
  };
  const runActions = async (tx: DbTransaction, check: ExternalSourceCheck, request: ReturnType<typeof parseActionRequest>) => {
    const stepKey = `action:${request.requestId}`;
    const replayed = await checkIdempotent(tx, stepKey, GARDENING_ACTION_LABEL, request.effectDigest, '同一请求标识已用于不同园艺操作。');
    if (replayed !== undefined) return replayed;
    const recordEffect = bindStudioSessionEffectWriter(tx, gardeningOwnerId);
    let inbox = await loadInbox(tx, check);
    const [nowIso, seenKeys] = [new Date().toISOString(), new Set<string>()];
    for (let i = 0; i < request.items.length; i += 1) {
      const item = request.items[i]!;
      const action = request.batch ? request.batchAction : item.action;
      if (action !== 'accept' && action !== 'dismiss' && action !== 'apply_green') invalidReq('园艺操作类型无效。');
      const itemKey = `${action}:${String(action === 'apply_green' ? (item.actionId ?? '') : (item.proposalId ?? ''))}`;
      if (seenKeys.has(itemKey)) reject(409, '批量园艺请求包含重复项。', 'duplicate_batch_item');
      seenKeys.add(itemKey);
      const decision = await planGardeningDecision(tx, inbox.plan, inbox.entries, {
        ...item, action,
      } as ClientRequest & { action: 'accept' | 'dismiss' | 'apply_green' });
      const receipts = await executeCommands(tx, request.requestId, decision.commands);
      if (decision.green) {
        const { undo, ...actionPublic } = decision.green;
        const undo_token = `undo:${stableId('kb-gardening-undo-token', request.requestId, actionPublic.actionId)}`;
        const executionStepKey = `green:${request.requestId}:${actionPublic.actionId}`;
        const written = receipts.flatMap(r => r.wrote ?? []);
        await recordEffect(executionStepKey, GARDENING_GREEN_LABEL, { requestId: request.requestId, actionId: actionPublic.actionId }, {
          status: 'executed', actionId: actionPublic.actionId, undoToken: undo_token, executionStepKey, recordedAt: nowIso,
          action: { ...actionPublic, tier: 'green', reversible: true, undo_token, suggestedCommand: 'host.applied' },
          newRev: (written.find(w => w.id === actionPublic.targetId) ?? written.at(-1))?.rev ?? null,
          commandIds: receipts.map(r => r.commandId), undo,
        });
      }
      const { proposalId: pid, decision: dec } = decision.decision;
      if (dec !== 'apply_green') {
        await recordEffect(`decision:${pid}`, GARDENING_DECISION_LABEL,
          { requestId: request.requestId, proposalId: pid, action }, { proposalId: pid, decision: dec });
      }
      if (i + 1 < request.items.length && decision.commands.length > 0) inbox = await loadInbox(tx, check);
    }
    const receipt = { status: 'ok', processed: request.items.length };
    await recordEffect(stepKey, GARDENING_ACTION_LABEL, request.effectInput, receipt);
    return receipt;
  };
  const runUndo = async (tx: DbTransaction, check: ExternalSourceCheck, request: ReturnType<typeof parseUndoRequest>) => {
    const stepKey = `undo:${request.requestId}`;
    const replayed = await checkIdempotent(tx, stepKey, GARDENING_UNDO_LABEL, request.effectDigest, '同一请求标识已用于不同撤回操作。');
    if (replayed !== undefined) return replayed;
    const greenRecord = (await readGardeningEffects(tx)).green
      .find(row => row.actionId === request.actionId && row.undoToken === request.undoToken) ??
      reject(404, '未找到该执行记录或撤回凭据不匹配。', 'undo_not_found');
    if (greenRecord.undone) reject(409, '该动作已被撤回。', 'already_undone');
    const recordedAt = greenRecord.recordedAt === null ? NaN : Date.parse(greenRecord.recordedAt);
    if (!Number.isFinite(recordedAt) || Date.now() - recordedAt > GARDENING_UNDO_WINDOW_MS)
      reject(409, '这条整理记录已超过 7 天撤回期。', 'undo_expired');
    const verify = verifierFor(tx, check);
    const { entries } = await scanKbHostContent(tx, verify);
    const commands = await planGardeningUndo(tx, request.undoToken, greenRecord.result, entries, verify);
    await executeCommands(tx, request.requestId, commands);
    const result = { status: 'undone', actionId: request.actionId, ref: commands.at(-1)?.input.id as string | undefined };
    await bindStudioSessionEffectWriter(tx, gardeningOwnerId)(stepKey, GARDENING_UNDO_LABEL, request.effectInput, {
      ...result, undoToken: request.undoToken, executionStepKey: greenRecord.stepKey,
    });
    return result;
  };
  return { host, openRead, verifierFor, loadInbox, runActions, runUndo };
}
export function gardeningRoutePack(db: Db, deps: GardeningHostDeps): RoutePack {
  const { host, openRead, verifierFor, loadInbox, runActions, runUndo } = openGardeningCore(db, deps);
  const probe = async (tx: ReadTransaction, check: ExternalSourceCheck) => { await scanKbHostContent(tx, verifierFor(tx, check)); };
  return kit => {
    kit.get('/api/kb/gardening', () => openRead(async (tx, check) => (await loadInbox(tx, check)).plan));
    kit.offline('/api/kb/gardening/actions', host.offlineGuarded(parseActionRequest, probe, runActions));
    kit.offline('/api/kb/gardening/undo', host.offlineGuarded(parseUndoRequest, probe, runUndo));
  };
}
type SilentGardeningDeps = GardeningHostDeps & {
  readonly companion: LoadedModule;
  readonly masterySnapshot: (tx: ReadTransaction, check: ExternalSourceCheck, asOf: string) => Promise<{
    readonly mastery: ReadonlyMap<string, { readonly status: string; readonly independentCount: number }>;
    readonly attempts: readonly { readonly conceptId: string; readonly occurredAt: string }[];
  }>;
};
export function openSilentGardening(db: Db, deps: SilentGardeningDeps) {
  const { openRead, loadInbox, runActions } = openGardeningCore(db, deps);
  const run = async (at = new Date(), signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (await openRead(tx => deps.carePause.paused(tx, at.getTime()))) return { skipped: 'care_paused' as const };
    const tiers = await openRead(async (tx, check) => {
      const snapshot = await deps.masterySnapshot(tx, check, at.toISOString());
      signal?.throwIfAborted();
      return reclassifyRetrievalTiers(tx, at, stableMasteryConcepts(snapshot.mastery, snapshot.attempts, at));
    });
    signal?.throwIfAborted();
    const expired = await openRead(tx => expireGardeningJournal(tx, new Date(at.getTime() - GARDENING_UNDO_WINDOW_MS)));
    const undoKey = (a: { actionKind: string; targetId: string }) => `${a.actionKind}|${a.targetId}`;
    const candidates = await openRead(async (tx, check) => {
      const { effects, plan } = await loadInbox(tx, check);
      const undone = new Set(effects.green.filter(r => r.undone).map(r => undoKey(r.result.action!)));
      return plan.green
        .filter(a => SILENT_GREEN_KINDS.includes(a.actionKind) && a.executed !== true && !undone.has(undoKey(a))).map(a => a.actionId);
    });
    const [applied, skipped]: [string[], { actionId: string; reason: string }[]] = [[], []];
    for (const actionId of candidates.slice(0, 12)) {
      signal?.throwIfAborted();
      const requestId = `silent:${stableId('kb-gardening-silent', actionId, at.toISOString())}`;
      try {
        await openRead((tx, check) => runActions(tx, check, {
          requestId, batch: false, batchAction: 'apply_green', items: [{ actionId, action: 'apply_green' }],
          effectDigest: `silent:${actionId}`, effectInput: { batch: false, items: [{ action: 'apply_green', actionId }] },
        }));
        applied.push(actionId);
      } catch (error) { skipped.push({ actionId, reason: error instanceof Error ? error.message : String(error) }); }
    }
    return { tiers, expired, applied, skipped, scanned: candidates.length };
  };
  return Object.assign(run, {
    health: async (tx: ReadTransaction, check: ExternalSourceCheck, now = new Date()) => {
      const [{ effects, plan }, { hot: hotCount, warm: warmCount, cold: coldCount }] =
        await Promise.all([loadInbox(tx, check), readRetrievalTierCounts(tx)]);
      const since = now.getTime() - GARDENING_UNDO_WINDOW_MS;
      const recent = effects.green.filter(r => r.recordedAt && Date.parse(r.recordedAt) >= since).slice(-5).reverse().map(r => ({
        actionId: r.actionId, undoToken: r.undoToken, title: String(rec(r.result.action).title ?? '自动整理'),
        recordedAt: r.recordedAt!, undone: r.undone, canUndo: !r.undone && rec(r.result.undo).kind !== 'retired_crystal',
      }));
      const weeklyCount = recent.filter(i => !i.undone).length;
      return { hotCount, warmCount, coldCount, weeklyCount, pendingConflicts: plan.yellow.length, recent };
    },
  });
}
