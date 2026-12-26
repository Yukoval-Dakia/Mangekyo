import { isRevisionCommand, propose_revision } from '../core/propose-revision.ts';
import { listMemoryHolds } from './memory-holds.ts';
import {
  decisionReplay, gardeningUndoRequest, gardeningUndoTarget, GARDENING_UNDO_WINDOW_MS,
  pendingGardeningProposal, requireMergeConfirmation,
} from '../core/decisions.ts';
import {
  classifyKernelError, derivationId, expireGardeningJournal, ExternalSourceUncheckedError, factId,
  isExternalSourceUnconfirmed, isFactUnavailable, isFactWitnessMismatch,
  listEffectReceipts, listFactIds, listFactsStatus, listTombstonedIds, readEffectiveDerivation, readFactsWithRevs, readLearnerClock,
  publishCognitionCheckpoint, readUtilizationSummary, reclassifyRetrievalTiers, stableId,
  type CommandId, type Db, type DbTransaction, type ExternalSourceCheck, type FactId, type Json, type LoadedModule, type ReadTransaction,
  type Revision, type SlotRef, type Tick,
} from '@mangekyo/kernel/host-api';
import { readRetrievalTierCounts } from '@mangekyo/kernel';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import {
  buildKbGardeningPlan, type GardeningGreenAction, type GardeningInboxPlan, type GardeningYellowProposal,
  type KbDanglingReference, type KbGardeningSnapshot,
} from '@mangekyo/module-companion/views/kb-gardening';
import { stableMasteryConcepts } from '@mangekyo/module-companion/views/retrieval-tiers';
import {
  collectSourceUses, isGreenExecutionAuthorized, liveEntry, mergeGardeningInbox,
  type GardeningDecisionRow, type GardeningGreenRow, type HostContentRow, type HostSourceUse,
} from '@mangekyo/module-companion/views/kb-gardening-view';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import { addSetValue, getOrInit, purposeAllowed } from '@mangekyo/module-content/views/content-guard';
import { KnowledgeMergeConflict } from '@mangekyo/module-content/views/graph-evolution';
import { KnowledgeEdgeBasisError, parseKnowledgeEdge, readKnowledgeUse } from '@mangekyo/module-content/views/knowledge-edge';
import { normalizeKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import { questionStateId } from '@mangekyo/module-content/views/question-state';
import { arr, rec } from '@mangekyo/module-learner/views/mastery';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { openStudioEndpointHost, requestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader, externalSourceReadScope } from '../core/external-source-host.ts';
import { compact, ContentDomainError } from '@mangekyo/module-content/views/parse';
import { conceptScopes } from '../core/intake-concepts.ts';
import { storageRead, studioLearner } from '../core/identity.ts';
import { bindStudioSessionEffectWriter } from '../core/session-effects.ts';
import { listGardeningContent, listGardeningDependencies } from '@mangekyo/module-companion/views/gardening-inputs';
import { readMasterySnapshot } from './graph-mastery-read.ts';

export const gardeningOwnerId = stableId('studio-kb-gardening');
export const GARDENING_ACTION_LABEL = 'kb-gardening-action';
export const GARDENING_DECISION_LABEL = 'kb-gardening-decision';
export const GARDENING_GREEN_LABEL = 'kb-gardening-green';
export const GARDENING_UNDO_LABEL = 'kb-gardening-undo';
export const COMPANION_GENERATED_TAG = 'studio:companion-generated';
export const SILENT_GREEN_KINDS: readonly string[] = [
  'normalize_equivalent_alias', 'retire_invalid_edge', 'repoint_redirected_reference',
];
export type GardeningHostDeps = {
  readonly carePause: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> };
  readonly content: LoadedModule; readonly learner: LoadedModule; readonly companion?: LoadedModule;
};
type VerifyContentUse = (use: HostSourceUse) => Promise<boolean>;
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
  targetIds?: unknown; targetRevisions?: unknown; children?: unknown; referenceAction?: unknown;
};
const ACTION_FIELDS = ['proposalId', 'actionId', 'proposalKind', 'suggestedCommand', 'targetIds', 'targetRevisions', 'children'] as const;
const asStr = (v: unknown) => (typeof v === 'string' ? v : '');
const asStrings = (v: unknown): string[] => arr(v).filter((i): i is string => typeof i === 'string');
const bump = (map: Map<FactId, number>, id: FactId) => map.set(id, (map.get(id) ?? 0) + 1);
const edgeEndpointId = (raw: unknown): FactId | undefined =>
  ((raw as Record<string, unknown> | undefined)?.sourceUse as HostSourceUse | undefined)?.id as FactId | undefined;
const isOriginalPage = (row: Pick<HostContentRow, 'anyLearnerRev' | 'data'>) =>
  row.anyLearnerRev && !arr(row.data.tags).includes(COMPANION_GENERATED_TAG);
export function classifyGardeningError(error: unknown) {
  if (error && typeof error === 'object' && typeof (error as { status?: unknown }).status === 'number') return null;
  if (error instanceof KnowledgeMergeConflict)
    return { status: 409, message: error.message, code: 'proposal_conflict' };
  if (isExternalSourceUnconfirmed(error))
    return { status: 503, message: '暂时无法核对外部来源，请稍后重试。', code: 'external_source_unconfirmed' };
  if (error instanceof ExternalSourceUncheckedError)
    return { status: 503, message: '外部来源已变化，请刷新后重试。', code: 'external_source_unchecked' };
  if (isFactWitnessMismatch(error))
    return { status: 409, message: '引用或访问状态已变化，请刷新后重试。', code: 'witness_changed' };
  if (isFactUnavailable(error) || error instanceof AssetBasisError)
    return { status: 403, message: '目标或依据当前不可读。', code: 'access_denied' };
  if (error instanceof ContentDomainError) {
    if (error.reason === 'revision_conflict' || error.reason === 'state_conflict') {
      return { status: 409, message: error.message, code: error.code ?? 'command_conflict' };
    }
    if (error.reason === 'invalid_input') {
      return { status: 400, message: error.message, code: error.code ?? 'command_invalid' };
    }
    if (error.reason === 'access_denied') {
      return { status: 403, message: error.message, code: error.code ?? 'access_denied' };
    }
    return { status: 404, message: error.message, code: error.code ?? 'not_found' };
  }
  const { kind } = classifyKernelError(error);
  if (kind === 'revision_conflict' || kind === 'already_exists' || kind === 'retracted' ||
      kind === 'duplicate_command' || kind === 'protected_draft' || kind === 'proposal_decided' ||
      kind === 'command_already_undone' || kind === 'command_not_undoable') {
    return { status: 409, message: error instanceof Error ? error.message : '操作冲突，请刷新后重试。', code: 'command_conflict' };
  }
  if (kind === 'purpose_write_denied' || kind === 'denied') {
    return { status: 403, message: '目标或依据当前不可读。', code: 'access_denied' };
  }
  if (kind === 'not_found' || kind === 'proposal_not_found' || kind === 'command_not_found') {
    return { status: 404, message: '目标不存在。', code: 'not_found' };
  }
  return null;
}

const reject = (status: number, message: string, code: string): never => { throw requestError(status, message, code); };
const invalidReq = (msg: string): never => reject(400, msg, 'invalid_request');
const guard = (msg: string): never => reject(403, msg, 'red_guardrail');
const mismatch = (msg: string): never => reject(409, msg, 'proposal_mismatch');
const guardSticky = (row: HostContentRow, msg: string) => { if (row.sticky) guard(msg); };
const requireLive = (entries: Map<string, HostContentRow>, id: unknown, fail: (msg: string) => never, msg: string) =>
  (typeof id === 'string' ? liveEntry(entries, id) : undefined) ?? fail(msg);
const crystalRow = (id: string, row?: Partial<AuxRow>): HostContentRow => ({
  id: factId(id), type: 'companion.strategicBypass', rev: row?.rev ?? (0 as Revision), accessEpoch: row?.accessEpoch ?? '0',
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
const disposeQuestionCmd = (key: string, id: string, expectedRev: Revision, stateRev: number, action: 'stop' | 'resume', reason: string) =>
  cmd('content.disposeQuestion', 'learner', key, { id, expectedRev, stateRev, disposition: { action, scope: 'all', reason } });
const stripEdgeVerification = ({ verification: _v, ...claim }: Record<string, unknown>): Record<string, unknown> => claim;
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
  const held = await listMemoryHolds(tx);
  const verify = async (use: HostSourceUse) => !held.has(use.id) && verifyContent(use);
  const [{ rows }, { rows: auxRows }, clockTick] = await Promise.all([
    listGardeningContent(tx), listGardeningDependencies(tx), readLearnerClock(tx),
  ]);
  const clock = Number(clockTick);
  const updated = (row: ScanRow) => asIso(row.data.updatedAt) ??
    new Date(nowMs - Math.min(Math.max(0, clock - Number(row.changedTick ?? clock)), 24 * 3650) * 3_600_000).toISOString();
  const { entries, revokedIds, knownLiveIds, edgeRows, snapshotRows, conceptIds } =
    await indexAuthorizedContent(rows.map(raw => ({ ...raw, data: rec(raw.data) })), verify, held);
  const scopes = await conceptScopes(tx, snapshotRows.filter(row => !row.revoked), 'storage', held);
  const dependencies = await readDependencies(auxRows, entries, revokedIds, knownLiveIds, verify);
  const { stoppedQuestionIds, attemptCounts, externalRefCounts, ...evidence } = dependencies;
  const { edges, referenceCounts, assetRefs } = indexEdges(edgeRows.filter(row => !held.has(row.id)), conceptIds);
  const entities: SnapItems<'entities'> = [];
  const textbookPages: SnapItems<'textbookPages'> = [];
  const questions: SnapItems<'questions'> = [];
  const mistakeNotes: SnapItems<'mistakeNotes'> = [];
  function addEntity(row: HostContentRow, canonicalName: string, updatedAt: string) {
    const { id, data, revoked, purpose, sticky } = row;
    const { kind, merged_into, aliases } = data;
    if (kind !== 'concept' && kind !== 'method' && kind !== 'archetype') return;
    const discipline = scopes.get(id);
    if (discipline === null) return;
    entities.push({
      id, kind, canonicalName, ...(revoked ? { revoked: true } : {}), referenceCount: referenceCounts.get(id) ?? 0,
      ...compact({ discipline }),
      learnerAuthored: row.anyLearnerRev === true, hasDefinition: arr(data.blocks).length > 0,
      ...(Array.isArray(aliases) && !revoked ? { aliases: asStrings(aliases) } : {}),
      ...(typeof merged_into === 'string' && merged_into ? { merged_into: merged_into as FactId } : {}), purpose, sticky, updatedAt,
    });
  }
  function addMistakeNote({ id, data, revoked, sticky, purpose }: HostContentRow, createdAt: string) {
    const targetId = asStr(rec(data.source).id) as FactId;
    if (!targetId) return;
    const target = entries.get(targetId);
    const targetTitle = !revoked && target && !target.revoked && target.data.title;
    mistakeNotes.push({
      id, targetId, targetKind: target?.type === 'content.textbookPage' ? 'chapter' : 'concept',
      ...(targetTitle ? { targetTitle: String(targetTitle) } : {}),
      summary: revoked ? id : String(data.markdown ?? data.title ?? id).slice(0, 240), createdAt, sticky, purpose,
    });
  }
  function addStudyAsset(row: HostContentRow, title: string, updatedAt: string) {
    const { id, type, data, purpose, sticky, rev } = row;
    if (type === 'content.textbookPage' && data.archived === true) return;
    const base = { id, title, rev, updatedAt, purpose, sticky };
    const refs = { referenceCount: externalRefCounts.get(id) ?? 0, ...assetRefs(row) };
    if (type === 'content.asset') {
      const status = stoppedQuestionIds.has(id) || purposeAllowed(purpose, 'teaching') ? 'active' : 'draft';
      questions.push({ ...base, status, attemptCount: attemptCounts.get(id) ?? 0, ...refs });
      return;
    }
    const userAuthored = isOriginalPage(row);
    const blocks = arr(data.blocks) as Record<string, unknown>[];
    textbookPages.push({
      ...base, status: userAuthored ? 'active' : 'draft', ...refs,
      ...(userAuthored ? { userAuthoredBlockIds: blocks.map(b => String(b.id ?? '')) } : {}),
    });
  }
  for (const row of snapshotRows) {
    const updatedAt = updated(row);
    const title = row.revoked ? row.id : String(row.data.title ?? row.id);
    if (row.type === 'content.asset' && row.data.kind !== 'question') addEntity(row, title, updatedAt);
    else if (row.type === 'content.asset' || row.type === 'content.textbookPage') addStudyAsset(row, title, updatedAt);
    else addMistakeNote(row, updatedAt);
  }
  // 园艺只投影部分类型。索引外的引用只核对事实状态，不拉取正文。
  const unindexed = new Set<FactId>();
  const inspect = (id: FactId) => {
    if (isSourceFactId(id) && !knownLiveIds.has(id) && !revokedIds.has(id)) unindexed.add(id);
  };
  for (const edge of edges) {
    inspect(edge.fromId);
    inspect(edge.toId);
  }
  for (const asset of [...textbookPages, ...questions]) asset.referencedIds?.forEach(inspect);
  for (const entity of entities) if (entity.merged_into) inspect(entity.merged_into);
  const confirmedMissingIds = new Set<FactId>();
  const referenceVersions = new Map<FactId, string>();
  for (const row of [...rows, ...auxRows]) referenceVersions.set(row.id, `${row.rev}@${row.accessEpoch}`);
  for (const [id, state] of await inspectUnindexed(tx, [...unindexed])) {
    referenceVersions.set(id, state.version);
    if (state.reason === 'missing') confirmedMissingIds.add(id);
    else if (state.reason === 'revoked') revokedIds.add(id);
    else knownLiveIds.add(id);
  }
  const snapshot = {
    nowIso: new Date(nowMs).toISOString(), requiredPurpose: 'storage', revokedIds, knownLiveIds, heldIds: held,
    entities, textbookPages, questions, edges, mistakeNotes, confirmedMissingIds, referenceVersions, unindexed, ...evidence,
  } satisfies KbGardeningSnapshot;
  return { snapshot, entries, assetRefs };
}

async function inspectUnindexed(tx: ReadTransaction, ids: readonly FactId[]) {
  const rows = await listFactsStatus(tx, ids);
  const erased = await listTombstonedIds(tx, 'fact', ids);
  const types = [...new Set(rows.filter(row => row.retractedRev === null && !erased.has(row.id)).map(row => row.type))];
  const readable = new Set(types.length ? await listFactIds(tx, { types, purpose: 'storage' }) : []);
  const states = new Map<FactId, { reason: 'missing' | 'revoked' | 'live'; version: string }>();
  for (const id of ids) states.set(id, { reason: 'missing', version: erased.has(id) ? 'erased' : 'absent' });
  for (const { id, currentRev, accessEpoch, retractedRev } of rows) {
    const reason = retractedRev === null && readable.has(id) ? 'live' : 'revoked';
    states.set(id, { reason, version: `${currentRev}@${accessEpoch}:${reason}` });
  }
  return states;
}

function indexEdges(rows: readonly HostContentRow[], conceptIds: ReadonlySet<FactId>) {
  const edges: SnapItems<'edges'> = [];
  const referenceCounts = new Map<FactId, number>();
  const edgeConceptsByAsset = new Map<FactId, Set<FactId>>();
  for (const row of rows) {
    if (row.retracted) continue;
    const [fromId, toId] = [edgeEndpointId(row.data.from), edgeEndpointId(row.data.to)];
    if (!fromId || !toId) continue;
    edges.push({
      id: row.id, kind: String(row.data.kind ?? ''), fromId, toId, sticky: row.sticky, purpose: row.purpose,
      blockEndpoints: (['fromId', 'toId'] as const)
        .filter(key => rec(key === 'fromId' ? row.data.from : row.data.to).blockId !== undefined),
      ...(row.data.verification != null ? { verified: true } : {}),
    });
    bump(referenceCounts, fromId);
    bump(referenceCounts, toId);
    // 撤权边保留在雷达中检查端点，但不能提供概念关联。
    if (row.revoked) continue;
    if (conceptIds.has(toId)) addSetValue(edgeConceptsByAsset, fromId, toId);
    if (conceptIds.has(fromId)) addSetValue(edgeConceptsByAsset, toId, fromId);
  }
  function assetRefs(row: HostContentRow) {
    if (row.revoked) return {};
    const refIds = collectAssetReferencedIds(row.data);
    const linked = [...new Set([...refIds.filter(id => conceptIds.has(id)), ...(edgeConceptsByAsset.get(row.id) ?? [])])];
    return { ...(refIds.length ? { referencedIds: refIds } : {}), ...(linked.length ? { conceptIds: linked } : {}) };
  }
  return { edges, referenceCounts, assetRefs };
}

async function indexAuthorizedContent(
  rows: readonly ScanRow[], verifyContent: VerifyContentUse, held: ReadonlySet<string>,
) {
  const rawById = new Map(rows.map(row => [row.id, row]));
  const [revokedMemo, visiting] = [new Map<FactId, boolean>(), new Set<FactId>()];
  const isRowRevoked = async (raw: ScanRow): Promise<boolean> => {
    if (revokedMemo.has(raw.id)) return revokedMemo.get(raw.id)!;
    if (held.has(raw.id) || raw.retracted || !purposeAllowed(raw.purpose, 'storage')) return true;
    if (visiting.has(raw.id)) return false;
    visiting.add(raw.id);
    let revoked = false;
    try {
      for (const use of collectSourceUses(raw.data)) {
        const peer = rawById.get(use.id as FactId);
        if (!(await verifyContent(use)) || (peer && !peer.retracted && peer.id !== raw.id && (await isRowRevoked(peer)))) {
          revoked = true;
          break;
        }
      }
    } finally { visiting.delete(raw.id); }
    revokedMemo.set(raw.id, revoked);
    return revoked;
  };
  const entries = new Map<string, HostContentRow>();
  const [revokedIds, knownLiveIds] = [new Set<FactId>(), new Set<FactId>()];
  const edgeRows: HostContentRow[] = [];
  const snapshotRows: (ScanRow & { revoked: boolean })[] = [];
  const conceptIds = new Set<FactId>();
  for (const raw of rows) {
    const full = { ...raw, revoked: await isRowRevoked(raw) };
    entries.set(raw.id, full);
    if (full.revoked) revokedIds.add(raw.id);
    else knownLiveIds.add(raw.id);
    if (raw.type === 'content.asset' && raw.data.kind === 'concept') conceptIds.add(raw.id);
    if (raw.type === 'content.knowledgeEdge') edgeRows.push(full);
    else snapshotRows.push(full);
  }
  return { entries, revokedIds, knownLiveIds, edgeRows, snapshotRows, conceptIds };
}

async function readDependencies(
  auxTyped: AuxRow[], entries: Map<string, HostContentRow>, revokedIds: Set<FactId>, knownLiveIds: Set<FactId>,
  verifyContent: VerifyContentUse,
) {
  const stoppedQuestionIds = new Set<FactId>();
  const attemptCounts = new Map<FactId, number>();
  const externalRefCounts = new Map<FactId, number>();
  for (const aux of auxTyped) {
    const { id, rev, accessEpoch: epoch, purpose, type } = aux;
    if (aux.retracted || (type === 'capture.source' &&
        (!purposeAllowed(purpose, 'storage') || !await verifyContent({ id, rev, accessEpoch: epoch })))) {
      revokedIds.add(id);
      continue;
    }
    knownLiveIds.add(id);
    const data = aux.data ?? {};
    if (type === 'content.questionState') {
      const qId = asStr(data.questionId);
      if (qId && arr(data.restrictions).some(r => rec(r).action === 'stop' || rec(r).action === 'withdraw'))
        stoppedQuestionIds.add(qId as FactId);
    } else if (type === 'activity.workbookAttempt' || type === 'activity.workbookPaper') {
      const attempt = type === 'activity.workbookAttempt';
      for (const qId of new Set(extractPaperSourceQuestionIds(data))) {
        if (attempt) bump(attemptCounts, qId);
        bump(externalRefCounts, qId);
      }
    } else if (type === 'companion.strategicBypass') entries.set(id, crystalRow(id, aux));
  }
  return { stoppedQuestionIds, attemptCounts, externalRefCounts };
}

export async function readGardeningEffects(tx: ReadTransaction) {
  const rows = await listEffectReceipts(tx, {
    ownerKind: 'session', ownerId: gardeningOwnerId,
    labels: [GARDENING_DECISION_LABEL, GARDENING_GREEN_LABEL, GARDENING_UNDO_LABEL],
  });
  const [undoneTokens, undoneLegacyIds] = [new Set<string>(), new Set<string>()];
  const restoredEdges = new Map<string, string>();
  const decisions: GardeningDecisionRow[] = [];
  const green: (GardeningGreenRow & { undone: boolean })[] = [];
  for (const { label, step_key: stepKey, state, result: raw } of rows) {
    if (typeof stepKey !== 'string' || state !== 'done') continue;
    const result = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
    if (!result || typeof result !== 'object') continue;
    if (label === GARDENING_UNDO_LABEL) {
      if (result.status === 'undone' && typeof result.actionId === 'string' && typeof result.ref === 'string')
        restoredEdges.set(result.ref, result.actionId);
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
  return { decisions, green, undoneTokens, restoredEdges };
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
const referenceChanged = (): never => mismatch('引用或访问状态已变化，请刷新后重试。');

type GardeningInbox = Awaited<ReturnType<typeof scanKbHostContent>> & { plan: GardeningInboxPlan };

async function verifyCleanup(tx: ReadTransaction, ref: KbDanglingReference, inbox: GardeningInbox) {
  const { holderId, holderKind, field, targetId } = ref;
  const expected = liveEntry(inbox.entries, holderId) ?? referenceChanged();
  // 在写事务内按真实字段重读，不能用雷达缺项或一次授权读取失败作为撤边依据。
  const [holder] = await readFactsWithRevs(tx, { ids: [holderId], purpose: 'storage', includeAnyLearnerRev: true });
  if (!holder || holder.currentRev !== expected.rev || holder.accessEpoch !== expected.accessEpoch || holder.sticky)
    return referenceChanged();
  const data = rec(holder.data);
  if (holderKind === 'edge') {
    if (holder.type !== 'content.knowledgeEdge' || (field !== 'fromId' && field !== 'toId') ||
        edgeEndpointId(field === 'fromId' ? data.from : data.to) !== targetId)
      return referenceChanged();
  } else {
    const matches = holderKind === 'question' ? holder.type === 'content.asset' && data.kind === 'question'
      : holder.type === 'content.textbookPage' && data.archived !== true && !isOriginalPage({ data, anyLearnerRev: holder.anyLearnerRev });
    // conceptIds 也包括当前事务中由可读知识边关联的概念。
    if (!matches || (field !== 'referencedIds' && field !== 'conceptIds') ||
        !inbox.assetRefs({ ...expected, data })[field]?.includes(targetId))
      return referenceChanged();
  }
  let endpoint = targetId;
  for (const next of ref.redirectChain?.slice(1) ?? []) {
    if (liveEntry(inbox.entries, endpoint)?.data.merged_into !== next) return referenceChanged();
    endpoint = next;
  }
  if (inbox.snapshot.unindexed.has(endpoint)) {
    const state = (await inspectUnindexed(tx, [endpoint])).get(endpoint);
    if (!state || state.reason !== ref.reason || state.version !== inbox.snapshot.referenceVersions.get(endpoint))
      return referenceChanged();
  } else {
    if (holderKind === 'edge') return referenceChanged();
    const [target] = await listFactsStatus(tx, [targetId]);
    // ref 取自写事务重算的雷达，含外部授权、依赖与重定向链的撤权判断。
    // 直接目标仍可能可读，仅在此核对它和扫描时是同一版本、同一代次。
    if (ref.reason !== 'revoked' || !target ||
        inbox.snapshot.referenceVersions.get(targetId) !== `${target.currentRev}@${target.accessEpoch}`)
      return referenceChanged();
  }
  return expected;
}

async function planAcceptCommands(
  tx: ReadTransaction, inbox: GardeningInbox, proposal: GardeningYellowProposal, request: ClientRequest,
): Promise<ExecutionPlan> {
  const { plan, entries } = inbox;
  const needLive = (id: unknown, msg: string) => requireLive(entries, id, mismatch, msg);
  const decision = { proposalId: proposal.proposalId, decision: 'accept' as const };
  if (proposal.proposalKind === 'merge_duplicate_concepts') {
    const { mergeEntityId: mergeId, keepEntityId: keepId } = proposal.detail;
    if (!mergeId || !keepId) mismatch('重复概念提案缺少合并目标。');
    assertNotRed(plan, [mergeId as string], proposal.proposalKind);
    const merge = needLive(mergeId, '合并目标已变化，请刷新后重试。');
    const keep = needLive(keepId, '合并目标已变化，请刷新后重试。');
    requireMergeConfirmation(request, merge, keep);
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
    const holder = await verifyCleanup(tx, dangling, inbox);
    if (dangling.holderKind !== 'edge') {
      if (request.referenceAction !== 'keep') mismatch('这处引用只能保留原样，请刷新后确认。');
      return { decision: { ...decision, decision: 'dismiss' }, commands: [] };
    }
    if (request.referenceAction === 'keep') mismatch('保留原样不能移除链接，请刷新后确认。');
    return { decision, commands: [withdrawEdgeCmd(`withdraw:${proposal.proposalId}`, holder.id, holder.rev)] };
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
  // 允许退休已撤权但仍存在的边，其余动作只接受可读目标。
  if (actionKind === 'retire_invalid_edge') return row?.type === 'content.knowledgeEdge' && !row.retracted ? row : undefined;
  return liveEntry(entries, targetId);
}
async function planGreenCommands(
  tx: ReadTransaction, green: GardeningGreenAction, entries: Map<string, HostContentRow>,
): Promise<ExecutionPlan> {
  const target = greenTarget(green, entries) ?? stale('绿灯目标已不可用，请刷新后重试。');
  guardSticky(target, '目标已设置 sticky 保护。');
  const { actionId, actionKind, targetId, targetKind } = green;
  if (actionKind === 'archive_stale_unused_draft') {
    if (targetKind === 'textbook_page') {
      if (isOriginalPage(target)) guard('该教材页包含用户原创正文，严禁自动归档。');
      return greenPlan(green,
        [cmd('content.archiveTextbookPage', 'learner', `archive:${actionId}`, { id: targetId, expectedRev: target.rev })],
        { kind: 'undo_page_archive', pageId: targetId, priorRev: target.rev },
      );
    }
    if (targetKind === 'question') {
      const stateRev = (await readQuestionStateRev(tx, targetId)) ?? stale('题目处置基版不可用，请刷新后重试。');
      return greenPlan(green,
        [disposeQuestionCmd(`dispose:${actionId}`, targetId, target.rev, stateRev, 'stop', '园艺归档闲置草稿题（可逆停用，非永久删除）。')],
        { kind: 'resume_question', questionId: targetId },
      );
    }
    return stale('该绿灯目标类型不支持归档。');
  }
  if (actionKind === 'normalize_equivalent_alias') return planAliasMerge(green, target, entries);
  if (actionKind === 'retire_invalid_edge') return planEdgeRetirement(green, target, entries);
  if (actionKind === 'repoint_redirected_reference') return planRepoint(green, target, entries);
  return stale('该绿灯动作类型不支持执行。');
}
function greenPlan(
  { actionId, actionKind, targetKind, targetId, title, reason, preview }: GardeningGreenAction,
  commands: readonly CommandSpec[], undo: Record<string, unknown>,
): ExecutionPlan {
  return {
    decision: { proposalId: actionId, decision: 'apply_green' }, commands,
    green: { actionId, actionKind, targetKind, targetId, title, reason, preview, undo },
  };
}
function planAliasMerge(green: GardeningGreenAction, target: HostContentRow, entries: Map<string, HostContentRow>) {
  const { actionId, targetKind, preview } = green;
  if (targetKind !== 'entity') stale('仅支持归并概念实体。');
  const { keepId, alias, addAlias } = preview;
  const keep = requireLive(entries, keepId, stale, '保留侧实体已不可用，请刷新后重试。');
  if (typeof alias !== 'string' || typeof keep.data.merged_into === 'string') return stale('保留侧实体已成为重定向实体。');
  const commands = [cmd('content.normalizeEquivalentEntity', 'companion', `alias-merge:${actionId}`, {
    ...revOf(target), into: keep.id, targetRev: keep.rev,
  })];
  const keepNames = [keep.data.title, ...asStrings(keep.data.aliases)]
    .filter((n): n is string => typeof n === 'string').map(normalizeKnowledgeName);
  const added = addAlias === true && !keepNames.includes(normalizeKnowledgeName(alias));
  if (added) commands.push(cmd('content.addKnowledgeAlias', 'companion', `alias-add:${actionId}`, { ...revOf(keep), alias }));
  return greenPlan(green, commands, { kind: 'undo_alias', entityId: target.id, keepId: keep.id, alias, addAlias: added });
}
function planEdgeRetirement(green: GardeningGreenAction, target: HostContentRow, entries: Map<string, HostContentRow>) {
  const { actionId, targetKind, preview } = green;
  if (targetKind !== 'edge') stale('仅支持退休知识边。');
  const { goneTargetId, supersededBy } = preview;
  if (typeof goneTargetId === 'string') {
    const gone = entries.get(goneTargetId);
    if (!gone || !(gone.revoked || gone.retracted) ||
        (edgeEndpointId(target.data.from) !== goneTargetId && edgeEndpointId(target.data.to) !== goneTargetId))
      stale('失效目标或关联已变化，未移除这条链接。');
  }
  if (typeof supersededBy === 'string' && liveEntry(entries, supersededBy)?.data.verification == null)
    stale('更强的实证边已不可用。');
  return greenPlan(green, [withdrawEdgeCmd(`retire:${actionId}`, target.id, target.rev)], {
    kind: 'restore_retired_edge', withdrawnEdgeId: target.id,
    originalEdge: stripEdgeVerification(target.data), originalPurpose: purposeOf(target.purpose),
    ...(typeof goneTargetId === 'string' ? { goneTargetId } : {}),
  });
}
async function canRestoreClaim(tx: ReadTransaction, original: Record<string, unknown>, purpose: string) {
  const access = { read: storageRead(tx), learner: studioLearner };
  try {
    for (const use of parseKnowledgeEdge(original).sourceUses) await readKnowledgeUse(access, use, purpose);
    return true;
  } catch (error) {
    if (isFactUnavailable(error) || error instanceof KnowledgeEdgeBasisError || error instanceof ContentDomainError) return false;
    throw error;
  }
}

async function eligibleActions(tx: ReadTransaction, plan: GardeningInboxPlan, entries: Map<string, HostContentRow>) {
  const green = [];
  for (const action of plan.green) {
    if (action.actionKind === 'repoint_redirected_reference') {
      const edge = liveEntry(entries, action.targetId);
      // 改指保留另一端，撤销还需使用原端点。两者均须在当前快照可重开。
      if (!edge || !await canRestoreClaim(tx, edge.data, purposeOf(edge.purpose))) continue;
    }
    green.push(action);
  }
  return { ...plan, green };
}

function planRepoint(green: GardeningGreenAction, target: HostContentRow, entries: Map<string, HostContentRow>) {
  const { actionId, targetKind, targetId, preview } = green;
  if (targetKind !== 'edge') stale('仅支持改指知识边引用。');
  const { toTargetId, fromTargetId } = preview;
  const resolvedTarget = requireLive(entries, toTargetId, stale, '改指目标已不可用，请刷新后重试。');
  const claim = stripEdgeVerification(target.data);
  const endpointKey: 'from' | 'to' = actionId.includes(':fromId:') ? 'from' : 'to';
  const otherKey: 'from' | 'to' = endpointKey === 'from' ? 'to' : 'from';
  const endpoint = rec(claim[endpointKey]);
  if (!fromTargetId || edgeEndpointId(endpoint) !== fromTargetId) return referenceChanged();
  const path = [...(preview.redirectChain ?? [fromTargetId]), resolvedTarget.id];
  if (path[0] !== fromTargetId || path.slice(0, -1).some((id, i) => liveEntry(entries, id)?.data.merged_into !== path[i + 1]))
    return referenceChanged();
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
  const repointedEdgeId = factId(stableId('kb-gardening-repointed-edge', actionId, String(target.rev)));
  return greenPlan(green, [
    withdrawEdgeCmd(`repoint-withdraw:${actionId}`, targetId, target.rev),
    createEdgeCmd(`repoint-create:${actionId}`, repointedEdgeId, preservedPurpose, {
      ...claim, [endpointKey]: { ...endpoint, sourceUse: resolvedUse }, sourceUses: mergedUses,
    }),
  ], {
    kind: 'restore_edge', originalEdge: claim, originalPurpose: purposeOf(target.purpose),
    repointedEdgeId, withdrawnEdgeId: targetId, fromTargetId,
  });
}
async function planGardeningDecision(
  tx: ReadTransaction, inbox: GardeningInbox,
  request: ClientRequest & { action: 'accept' | 'dismiss' | 'apply_green' },
): Promise<ExecutionPlan> {
  const { plan, entries } = inbox;
  if (request.action === 'apply_green') {
    const actionId = asStr(request.actionId) || invalidReq('缺少绿灯动作标识。');
    const found = plan.green.find(i => i.actionId === actionId && i.executed !== true);
    if (!found && (actionId.startsWith('green:retire_edge:') || actionId.startsWith('green:repoint:')))
      return referenceChanged();
    if (!found) return reject(404, '该绿灯动作不存在或已执行。', 'action_not_found');
    return planGreenCommands(tx, found, entries);
  }
  const proposalId = asStr(request.proposalId) || invalidReq('缺少提案标识。');
  if (request.action === 'accept' && proposalId.startsWith('yellow:dangling:') &&
      !plan.yellow.some(item => item.proposalId === proposalId)) return referenceChanged();
  const requestedTargets = asStrings(request.targetIds);
  if (request.action === 'accept' && requestedTargets.length && request.proposalKind)
    assertNotRed(plan, requestedTargets, request.proposalKind);
  const proposal = pendingGardeningProposal(plan.yellow, proposalId, request, requestedTargets, entries);
  return request.action === 'dismiss'
    ? { commands: [], decision: { proposalId, decision: 'dismiss' } }
    : planAcceptCommands(tx, inbox, proposal, request);
}
async function planGardeningUndo(
  tx: ReadTransaction, undoToken: string, result: Record<string, unknown>,
  entries: Map<string, HostContentRow>, verifyContent: VerifyContentUse,
): Promise<readonly CommandSpec[]> {
  const conflict = (msg: string): never => reject(409, msg, 'undo_conflict');
  const unavail = (msg: string): never => reject(409, msg, 'undo_unavailable');
  const undo = (result.undo as Record<string, unknown> | undefined) ?? unavail('这次整理已无法撤回。');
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
      if (peer?.revoked || peer?.retracted || !(await verifyContent(use)))
        reject(403, '原始边依据已撤权或不可用，拒绝重建。', 'target_revoked');
    }
    const purpose: 'storage' | 'teaching' = undo.originalPurpose === 'teaching' ? 'teaching' : 'storage';
    if (!await canRestoreClaim(tx, original, purpose)) conflict('原始边的依据已变化，无法撤回。');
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
    if (typeof undo.goneTargetId === 'string' && !liveEntry(entries, undo.goneTargetId)) conflict('原目标仍不可用，无法重建这条边。');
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
    return [cmd('companion.recordBypass', 'companion', `undo-bypass:${undoToken}`, { action: 'withdraw', ...revOf(crystal) })];
  }
  return unavail(undo.kind === 'retired_crystal' ? '来源授权已撤销，无法恢复这条错因规律。' : '暂时不支持撤回这次整理。');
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
      const fields: Record<string, unknown> = action === undefined ? {} : { action };
      for (const key of ACTION_FIELDS) if (item[key] !== undefined) fields[key] = item[key];
      if (item.referenceAction === 'keep' || rec(item.detail).referenceAction === 'keep') fields.referenceAction = 'keep';
      return fields;
    }),
  };
  return { requestId, effectInput };
}
export async function recordGreenAction(
  tx: DbTransaction, requestId: string, green: NonNullable<ExecutionPlan['green']>,
  receipts: readonly { commandId: CommandId; wrote: readonly { id: FactId; rev: Revision }[] }[], recordedAt: string,
) {
  const { undo, ...action } = green;
  const { actionId, targetId } = action;
  const undoToken = `undo:${stableId('kb-gardening-undo-token', requestId, actionId)}`;
  const executionStepKey = `green:${requestId}:${actionId}`;
  const written = receipts.flatMap(r => r.wrote ?? []);
  const record = bindStudioSessionEffectWriter(tx, gardeningOwnerId);
  await record(executionStepKey, GARDENING_GREEN_LABEL, { requestId, actionId }, {
    status: 'executed', actionId, undoToken, executionStepKey, recordedAt,
    action: { ...action, tier: 'green', reversible: true, undo_token: undoToken, suggestedCommand: 'host.applied' },
    newRev: (written.find(w => w.id === targetId) ?? written.at(-1))?.rev ?? null,
    commandIds: receipts.map(r => r.commandId), undo,
  });
  return undoToken;
}

function openGardeningCore(db: Db, deps: GardeningHostDeps) {
  const host = openStudioEndpointHost(db, classifyGardeningError);
  const modules = [deps.content, deps.learner, ...(deps.companion ? [deps.companion] : [])];
  const verifierFor = (tx: ReadTransaction, check: ExternalSourceCheck): VerifyContentUse => {
    const reader = createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true });
    const memo = new Map<string, Promise<boolean>>();
    return use => {
      const key = `${use.id}:${use.rev}:${use.accessEpoch ?? ''}`;
      return getOrInit(memo, key, async () => {
        if ((await listFactsStatus(tx, [use.id]))[0]?.type !== captureSourceType) return true;
        try {
          const ref = { id: factId(use.id), rev: use.rev as Revision, accessEpoch: String(use.accessEpoch) as Tick };
          await reader.reopen({ ...ref, mode: 'pinned', type: captureSourceType });
          return true;
        } catch (error) {
          if (isFactWitnessMismatch(error)) throw new ExternalSourceUncheckedError();
          if (isExternalSourceUnconfirmed(error) || !isFactUnavailable(error)) throw error;
          return false;
        }
      });
    };
  };
  const loadInbox = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
    const scan = await scanKbHostContent(tx, verifierFor(tx, check));
    const { snapshot, entries } = scan;
    const effects = await readGardeningEffects(tx);
    const since = Date.parse(snapshot.nowIso) - GARDENING_UNDO_WINDOW_MS;
    const green = effects.green.filter(row => row.recordedAt && Date.parse(row.recordedAt) >= since);
    const eligible = await eligibleActions(tx, buildKbGardeningPlan(snapshot), entries);
    const plan = mergeGardeningInbox(eligible, { ...effects, green }, entries, [], snapshot);
    const yellow = plan.yellow.map(p =>
      p.proposalKind === 'merge_duplicate_concepts' ? { ...p, targetRevisions: p.targetIds.map(id => entries.get(id)?.rev ?? 0) } : p);
    return { ...scan, plan: { ...plan, yellow }, effects };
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
      const command = {
        actor: spec.actor, purpose: spec.purpose ?? 'storage', type: spec.type, id: cmdId, input: spec.input as Json,
      };
      const receipt = isRevisionCommand(spec.type)
        ? (await propose_revision(bound, command)).receipt : await bound(command);
      if (receipt.state !== 'done') throw requestError(409, '园艺命令未落定，已整体回滚。', 'command_not_done');
      receipts.push({ ...receipt, commandId: cmdId });
    }
    return receipts;
  };
  const runActions = async (tx: DbTransaction, check: ExternalSourceCheck, request: ReturnType<typeof parseActionRequest>) => {
    const stepKey = `action:${request.requestId}`;
    const replayed = await decisionReplay(
      tx, gardeningOwnerId, stepKey, GARDENING_ACTION_LABEL, request.effectInput as Json, '这次整理的内容和上次不同，请刷新后重试。',
    );
    if (replayed !== undefined) return replayed;
    const recordEffect = bindStudioSessionEffectWriter(tx, gardeningOwnerId);
    let inbox = await loadInbox(tx, check);
    const [nowIso, seenKeys] = [new Date().toISOString(), new Set<string>()];
    const { items } = request.effectInput;
    const results: { proposalId: string; outcome: 'kept' | 'executed' }[] = [];
    // 先核对整批引用，避免在后项已过期时下发前项撤边命令。执行时还会按批内写入重扫。
    for (const item of items.slice(1)) {
      if (item.action === 'accept' && asStr(item.proposalId).startsWith('yellow:dangling:'))
        await planGardeningDecision(tx, inbox, { ...item, action: 'accept' });
    }
    for (const [i, item] of items.entries()) {
      const { action } = item;
      if (action !== 'accept' && action !== 'dismiss' && action !== 'apply_green') return invalidReq('园艺操作类型无效。');
      const itemKey = `${action}:${String(action === 'apply_green' ? (item.actionId ?? '') : (item.proposalId ?? ''))}`;
      if (seenKeys.has(itemKey)) reject(409, '批量园艺请求包含重复项。', 'duplicate_batch_item');
      seenKeys.add(itemKey);
      const decision = await planGardeningDecision(tx, inbox, { ...item, action });
      const receipts = await executeCommands(tx, request.requestId, decision.commands);
      for (const [index, command] of decision.commands.entries()) {
        if (command.type === 'content.withdrawKnowledgeEdge' &&
            !receipts[index]?.wrote.some(write => write.id === command.input.id)) return referenceChanged();
      }
      if (decision.green) {
        await recordGreenAction(tx, request.requestId, decision.green, receipts, nowIso);
      }
      const { proposalId: pid, decision: dec } = decision.decision;
      const outcome = dec === 'dismiss' ? 'kept' : 'executed';
      results.push({ proposalId: pid, outcome });
      if (dec !== 'apply_green') {
        await recordEffect(`decision:${pid}`, GARDENING_DECISION_LABEL,
          { requestId: request.requestId, proposalId: pid, action }, { proposalId: pid, decision: dec, outcome });
      }
      if (i + 1 < items.length && decision.commands.length > 0) inbox = await loadInbox(tx, check);
    }
    const receipt = { status: 'ok', processed: items.length, results };
    await recordEffect(stepKey, GARDENING_ACTION_LABEL, request.effectInput, receipt);
    return receipt;
  };
  const runUndo = async (tx: DbTransaction, check: ExternalSourceCheck, request: ReturnType<typeof gardeningUndoRequest>) => {
    const stepKey = `undo:${request.requestId}`;
    const { requestId, ...effectInput } = request;
    const replayed = await decisionReplay(
      tx, gardeningOwnerId, stepKey, GARDENING_UNDO_LABEL, effectInput, '要撤回的内容和上次不同，请刷新后重试。',
    );
    if (replayed !== undefined) {
      const { status, actionId, ref } = rec(replayed);
      return { status, actionId, ref };
    }
    const greenRecord = gardeningUndoTarget((await readGardeningEffects(tx)).green, request);
    const verify = verifierFor(tx, check);
    const { entries } = await scanKbHostContent(tx, verify);
    if (rec(greenRecord.result.undo).kind === 'restore_edge' && !isGreenExecutionAuthorized(greenRecord, entries))
      reject(409, '原链接或当前链接已变化，请刷新后查看。', 'undo_conflict');
    const commands = await planGardeningUndo(tx, request.undoToken, greenRecord.result, entries, verify);
    await executeCommands(tx, requestId, commands);
    const result = { status: 'undone', actionId: request.actionId, ref: commands.at(-1)?.input.id as string | undefined };
    await bindStudioSessionEffectWriter(tx, gardeningOwnerId)(stepKey, GARDENING_UNDO_LABEL, effectInput, {
      ...result, undoToken: request.undoToken, executionStepKey: greenRecord.stepKey,
    });
    return result;
  };
  const probe = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
    await scanKbHostContent(tx, verifierFor(tx, check));
  };
  return { host, probe, loadInbox, runActions, runUndo };
}
export function gardeningRoutePack(db: Db, deps: GardeningHostDeps): RoutePack {
  const { host, probe, loadInbox, runActions, runUndo } = openGardeningCore(db, deps);
  return kit => {
    kit.get('/api/kb/gardening', () => host.readGuarded(async (tx, check) => (await loadInbox(tx, check)).plan));
    kit.offline('/api/kb/gardening/actions', host.offlineGuarded(parseActionRequest, probe, runActions));
    kit.offline('/api/kb/gardening/undo', host.offlineGuarded(gardeningUndoRequest, probe, runUndo));
  };
}
type GardeningMastery = Pick<Awaited<ReturnType<typeof readMasterySnapshot>>, 'mastery' | 'attempts' | 'forecasts'>;
type SilentGardeningDeps = GardeningHostDeps & {
  readonly companion: LoadedModule;
  readonly python: NonNullable<Parameters<typeof readMasterySnapshot>[5]>;
  readonly onMasterySignals: (tx: DbTransaction, snapshot: GardeningMastery, now: number) => Promise<void>;
};
export function openSilentGardening(db: Db, deps: SilentGardeningDeps) {
  const { host, probe, loadInbox, runActions } = openGardeningCore(db, deps);
  const run = async (at = new Date(), signal?: AbortSignal, admit?: (tx: ReadTransaction) => Promise<void>) => {
    signal?.throwIfAborted();
    const paused = await host.snapshot(tx => deps.carePause.paused(tx, at.getTime()), { lockLearner: true });
    if (paused) return { skipped: 'care_paused' as const };
    const scope = () => externalSourceReadScope(db, studioLearner, signal ? { signal } : {});
    const tiers = await scope().publishAfterChecks(
      (tx, check) => readMasterySnapshot(tx, 'storage', check, at.toISOString(), 'storage', deps.python, {
        prepareCheckpoint: true,
      }),
      async (tx, snapshot) => {
        signal?.throwIfAborted();
        await admit?.(tx);
        if (snapshot.checkpoint) await publishCognitionCheckpoint(tx, snapshot.checkpoint);
        await deps.onMasterySignals(tx, snapshot, at.getTime());
        return reclassifyRetrievalTiers(tx, at, stableMasteryConcepts(snapshot.mastery, snapshot.attempts, at));
      },
    );
    signal?.throwIfAborted();
    const expired = await host.lockedTx(async tx => {
      await admit?.(tx);
      return expireGardeningJournal(tx, new Date(at.getTime() - GARDENING_UNDO_WINDOW_MS));
    });
    const undoKey = (a: { actionKind: string; targetId: string }) => `${a.actionKind}|${a.targetId}`;
    const candidates = await host.readGuarded(async (tx, check) => {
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
        await scope().read(probe, async (tx, check) => {
          await admit?.(tx);
          return runActions(tx, check, {
            requestId,
            effectInput: { batch: false, items: [{ action: 'apply_green', actionId }] },
          });
        });
        applied.push(actionId);
      } catch (error) {
        signal?.throwIfAborted();
        if (admit) await host.snapshot(admit);
        skipped.push({ actionId, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return { tiers, expired, applied, skipped, scanned: candidates.length };
  };
  return Object.assign(run, {
    health: async (tx: ReadTransaction, check: ExternalSourceCheck, now = new Date()) => {
      const [{ effects, plan }, { hot: hotCount, warm: warmCount, cold: coldCount }] =
        await Promise.all([loadInbox(tx, check), readRetrievalTierCounts(tx)]);
      const since = now.getTime() - GARDENING_UNDO_WINDOW_MS;
      // 七天内的主动放行始终可撤回，不被最近五条自动整理挤掉。
      const visible = new Map(plan.green.filter(a => a.executed).map(a => [a.undo_token, a]));
      const weekly = effects.green.filter(r => r.recordedAt && Date.parse(r.recordedAt) >= since &&
        (r.undone || visible.has(r.undoToken) || r.result.action?.actionKind === 'strategic_bypass'));
      let automatic = 0;
      const recent = weekly.filter(r => r.result.action?.actionKind === 'strategic_bypass' || ++automatic <= 5).map(r => ({
        actionId: r.actionId, undoToken: r.undoToken, title: visible.get(r.undoToken)?.title ?? '自动整理',
        recordedAt: r.recordedAt!, undone: r.undone, canUndo: !r.undone && rec(r.result.undo).kind !== 'retired_crystal',
      }));
      const weeklyCount = recent.filter(i => !i.undone).length;
      const utilization = await readUtilizationSummary(tx, [...await listMemoryHolds(tx)]);
      return { hotCount, warmCount, coldCount, weeklyCount, pendingConflicts: plan.yellow.length, recent, utilization };
    },
  });
}
