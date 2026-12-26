import { bindGroupUndoJournal, nestedCommandInput, type UndoJournal } from '@mangekyo/module-content/views/textbook-undo-journal';
import {
  contentConflict, ContentDomainError, contentInvalid, contentNotFound, isPlainObject, jsonDeepEqual, key,
} from '@mangekyo/module-content/views/parse';
import {
  changesTextbookPosition, groupTextbookEdits, parseTextbookRevision, type TextbookRevision,
} from '@mangekyo/module-content/views/textbook-edits';
import { methodUndoToken, type StudyMethodTemplate } from '@mangekyo/module-content/views/study-method-template';
import { textbookPageFrom, type TextbookReadContext } from '@mangekyo/module-content/views/textbook-page';

import {
  checkMergePurposes, evolveGraphCommand, isGraphRefusalBlocked, KnowledgeMergeConflict, mergeEntityCommand,
  type GraphRefusalState,
} from '@mangekyo/module-content/views/graph-evolution';
import { AssetBasisError, assetType } from '@mangekyo/module-content/views/asset-contract';
import {
  assertNoCanonicalSelfLoop, createKnowledgeEdgeCommand, extractPrerequisiteEdgeEndpoints, isPrerequisiteDagEdgeKind,
  KnowledgeEdgeBasisError, KnowledgeEdgeCycleError, knowledgeEdgeType, parseEdgeClaim, parseEdgeWrite, parseKnowledgeEdge,
  PREREQ_DAG_BFS_LIMITS, prerequisiteDagEdgeKinds, resolveCanonicalEntityId, sourceUse as parseSourceUse,
  withdrawKnowledgeEdgeCommand, type KnowledgeEdgeKind, type KnowledgeSourceUse,
} from '@mangekyo/module-content/views/knowledge-edge';
import { QuestionMetaConflict } from '@mangekyo/module-content/views/question-state';
import {
  ClaimConfirmationRequired, ClaimInputError, claimType, parseRefusalClaim,
} from '@mangekyo/module-companion/views/claim';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { listMemoryHolds } from './memory-holds.ts';
import type { GardeningYellowProposal } from '@mangekyo/module-companion/views/kb-gardening';
import {
  assertUnburned, classifyTypedKernelError, commandId, type createCommandHandler, factId, isExternalSourceTransientError,
  isFactUnavailable, isFactWitnessMismatch, isJson, isRecord, iterateObjectCatalog, LifecycleError,
  listReadableFactRefs, patchEffectResult, readEffectReceipt, readFactRevHistory, readFactsWithRevs, readProposalById, readRecordedCommand,
  readSupersedingFacts, stableId, undoCommand, workerStorage,
  type CommandHooks, type CommandId, type CommandReceipt, type Db, type DbTransaction, type FactId, type Json,
  type ExternalSourceCheck, type LearnerId, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { type GardeningGreenRow } from '@mangekyo/module-companion/views/kb-gardening-view';
import { manageStandingDirectiveCommand } from '@mangekyo/module-companion/views/standing-directive';
import { DAY_MS } from '@mangekyo/module-learner/views/mastery';
import { createStudioCommandHooks } from './command-hooks.ts';
import { externalSourceReadScope } from './external-source-host.ts';
import { endpointDigest, endpointFactId, RequestError, requestError } from './endpoint-kit.ts';
import {
  parseRequest, storageRead, studioHost, studioLearner, studioModule, textbookUndoId, ulidExact,
} from './identity.ts';
import type { ManifestEntry } from './onboarding-workspace.ts';

export const GARDENING_UNDO_WINDOW_MS = 7 * DAY_MS;
export const OVERNIGHT_WINDOW_MS = DAY_MS;

function requireWindow(now: number, until: number, message: string, code?: string) {
  if (!Number.isFinite(now) || !Number.isFinite(until) || now > until) throw requestError(409, message, code);
}

function requiredToken(raw: unknown) {
  if (typeof raw !== 'string' || !raw.trim()) throw requestError(400, '请选择要撤回的改动。');
  return raw.trim();
}

export function commandUndoToken(raw: unknown, message = '没能确认要撤回的改动，请刷新后重试。') {
  if (typeof raw !== 'string' || !ulidExact.test(raw)) throw requestError(400, message);
  return commandId(raw);
}

// Only whole-command reversals go through kernel undo. A grouped edit or a manifest requires a compensating command.
export function undoLearnerCommand(
  db: Db, target: CommandId, key: readonly [string, ...string[]],
  options: { learner?: LearnerId; hooks?: CommandHooks; deletionWatermark?: string; requestId?: string } = {},
) {
  return undoCommand(db, {
    learner: studioLearner, ...options, hooks: options.hooks ?? createStudioCommandHooks(), actor: 'learner', commandId: target,
    requestId: options.requestId?.trim() || stableId(...key, target),
  });
}

// Composite textbook, gardening and memory receipts still use their scoped
// compensations. Only expose whole-command undo for independent workshop edits.
export async function undoProjectRevision(db: Db, raw: string, deletionWatermark: string) {
  const token = commandUndoToken(raw);
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const row = await readRecordedCommand(tx, token);
    if (!row || !['content.editStudioProject', 'content.saveVoiceHabit'].includes(row.type) ||
        !isRecord(row.input) || row.input.actor !== 'learner' || !isRecord(row.input.input) || !row.input.input.digest)
      throw requestError(404, '找不到可撤回的作品修改。');
    const target = row.input.input.id;
    if (row.state !== 'undone') {
      if (typeof target !== 'string' || typeof row.input.purpose !== 'string') throw requestError(400, '作品修改记录无效。');
      const current = await host.readOrNull(tx, row.input.purpose, endpointFactId(target, '作品标识', 'id'), { mode: 'following' });
      if (!current) throw requestError(409, '作品已经移除或不再允许使用。');
    }
    return undoLearnerCommand(host.boundDb(tx), token, ['undo-project'], { deletionWatermark }).catch(translateProposalError);
  });
}

export async function undoDirective(db: Db, raw: unknown, deletionWatermark: string, hooks: CommandHooks) {
  const token = commandUndoToken(raw);
  const recorded = await studioHost(db).snapshot(tx => readRecordedCommand(tx, token));
  const envelope = recorded?.input;
  if (recorded?.type !== manageStandingDirectiveCommand || !isRecord(envelope) || envelope.actor !== 'learner' ||
      envelope.purpose !== 'storage' || !isRecord(envelope.input) || envelope.input.action === 'mark_fired')
    throw requestError(404, '找不到对应的嘱托操作。');
  return undoLearnerCommand(db, token, ['undo-directive'], { deletionWatermark, hooks }).catch(translateProposalError);
}

export async function undoOvernight(
  db: Db, learner: LearnerId, input: Record<string, unknown>, now: () => number,
  find: (token: CommandId) => Promise<{ changedAt: string } | undefined>,
) {
  const token = commandUndoToken(requiredToken(input.undo_token));
  const item = await find(token);
  if (!item) throw requestError(404, '找不到这条仍在 24 小时内的后台成果。');
  requireWindow(now(), Date.parse(item.changedAt) + OVERNIGHT_WINDOW_MS, '这条后台成果已超过 24 小时撤回期。');
  const requestId = typeof input.requestId === 'string' ? input.requestId : '';
  const receipt = await undoLearnerCommand(db, token, ['overnight-undo'], { learner, requestId }).catch(error => {
    const { kind } = classifyTypedKernelError(error);
    if (kind === 'revision_conflict' || kind === 'command_already_undone' ||
        kind === 'command_not_undoable' || kind === 'duplicate_command' || kind === 'protected_draft') {
      throw requestError(409, '这条成果已有后续变化，无法整体撤回。', kind);
    }
    if (kind === 'command_not_found') {
      throw requestError(404, '找不到这条仍在 24 小时内的后台成果。', kind);
    }
    throw error;
  });
  return { status: 'undone' as const, commandId: receipt.commandId, ref: receipt.wrote[0] };
}

// Read inside the caller's learner lock. Replaying a completed decision precedes expiry and live-state checks.
export async function decisionReplay(
  tx: ReadTransaction, ownerId: string, stepKey: string | undefined, label: string, input: Json, message: string,
) {
  if (!stepKey) return;
  const saved = await readEffectReceipt(tx, { ownerKind: 'session', ownerId, stepKey, label });
  if (!saved) return;
  if (saved.state !== 'done' || saved.input_digest !== endpointDigest(input))
    throw requestError(409, message, 'duplicate_request_conflict');
  return saved.result;
}

export const onboardingUndoKey = (token: string) => ({
  ownerKind: 'session' as const, ownerId: `onboarding:${token}`, stepKey: 'onboarding-undo', label: 'onboarding-undo',
});

export async function undoOnboarding(
  tx: DbTransaction, raw: unknown, now: () => Date, restore: (id: CommandId, manifest: ManifestEntry[]) => Promise<void>,
) {
  const token = requiredToken(raw);
  const key = onboardingUndoKey(token);
  const row = await readEffectReceipt(tx, key);
  const result = row?.result as { manifest: ManifestEntry[]; undoneAtMs: number | null; expiresAtMs?: number } | undefined;
  if (!result) throw requestError(404, '未找到可撤回的初始化记录。');
  const receipt = { ok: true, status: 'undone', revertedCount: result.manifest.length } as const;
  if (result.undoneAtMs !== null) return receipt;
  if (result.expiresAtMs !== undefined)
    requireWindow(now().getTime(), Number(result.expiresAtMs), '撤回时限（10 秒）已过，请在图谱或「我」页面中调整。', 'undo_expired');
  await restore(commandId(stableId('ob-undo', token)), result.manifest);
  await patchEffectResult(tx, key, { undoneAtMs: now().getTime() });
  return receipt;
}

export function gardeningUndoRequest(raw: Record<string, unknown>, requestId: string) {
  const { actionId, undo_token: undoToken } = raw;
  if (!actionId || !undoToken || typeof actionId !== 'string' || typeof undoToken !== 'string')
    throw requestError(400, '缺少撤回动作标识或凭据。', 'invalid_request');
  return { requestId, actionId, undoToken };
}

export function gardeningUndoTarget(rows: readonly GardeningGreenRow[], { actionId, undoToken }: ReturnType<typeof gardeningUndoRequest>) {
  const row = rows.find(item => item.actionId === actionId && item.undoToken === undoToken);
  if (!row) throw requestError(404, '没能找到对应的整理记录，请刷新后重试。', 'undo_not_found');
  if (row.undone) throw requestError(409, '该动作已被撤回。', 'already_undone');
  requireWindow(Date.now(), Date.parse(row.recordedAt ?? '') + GARDENING_UNDO_WINDOW_MS, '这条整理记录已超过 7 天撤回期。', 'undo_expired');
  return row;
}

// The first version historically allowed both the bare token and a :create suffix.
export function templateToken({ templateId, version, replacesVersion, undoToken }: StudyMethodTemplate) {
  const token = methodUndoToken(templateId, version, replacesVersion);
  if (undoToken && undoToken !== token && (replacesVersion !== undefined || undoToken !== `${token}:create`))
    throw requestError(400, '撤销令牌与版本链不匹配。', 'invalid_template');
  return undoToken ?? token;
}

export const sameTemplateToken = (a: string, b: string) => a.replace(/:create$/, '') === b.replace(/:create$/, '');
const UNDO_TOKEN_RE = /^undo:method-template:([^:]+):v(\d+)(?::(?:create|from-v(\d+)))?$/;
export function undoTemplateId(token: string, strict = false) {
  if (strict && !token.startsWith('undo:method-template:')) throw requestError(400, '撤销令牌格式无效。', 'invalid_template');
  const match = UNDO_TOKEN_RE.exec(token);
  const version = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(version) || version < 1) return undefined;
  if (match[3] !== undefined) {
    const from = Number(match[3]);
    if (!Number.isSafeInteger(from) || from < 1 || from >= version) return undefined;
  }
  return match[1];
}

export function pendingGardeningProposal(
  yellow: readonly GardeningYellowProposal[], proposalId: string,
  request: { proposalKind?: string; targetIds?: unknown; targetRevisions?: unknown },
  requestedTargets: readonly string[], entries: ReadonlyMap<string, { rev: number }>,
) {
  const proposal = yellow.find(item => item.proposalId === proposalId);
  if (!proposal) throw requestError(404, '该园艺提案不存在或已被处理。', 'proposal_not_found');
  const mismatch = (msg: string): never => { throw requestError(409, msg, 'proposal_mismatch'); };
  if (request.proposalKind !== undefined && request.proposalKind !== proposal.proposalKind)
    mismatch('提案类型与实时计划不匹配，请刷新后重试。');
  if (request.targetIds !== undefined &&
      (requestedTargets.length !== proposal.targetIds.length || proposal.targetIds.some((id, i) => id !== requestedTargets[i])))
    mismatch('提案目标与实时计划不匹配，请刷新后重试。');
  if (request.targetRevisions !== undefined &&
      (!Array.isArray(request.targetRevisions) || request.targetRevisions.length !== proposal.targetIds.length ||
       proposal.targetIds.some((id, i) => (entries.get(id)?.rev ?? 0) !== (request.targetRevisions as unknown[])[i])))
    mismatch('这两个概念已更新，请核对新版本后再决定。');
  return proposal;
}

type MergeTarget = { id: string; rev: number; anyLearnerRev: boolean; purpose: readonly string[] };

export function requireMergeConfirmation(
  request: { targetIds?: unknown; targetRevisions?: unknown }, source: MergeTarget, target: MergeTarget,
) {
  checkMergePurposes(source.purpose, target.purpose);
  if ((source.anyLearnerRev || target.anyLearnerRev) &&
      (!jsonDeepEqual(request.targetIds, [source.id, target.id]) ||
       !jsonDeepEqual(request.targetRevisions, [source.rev, target.rev]))) {
    throw requestError(409, '请核对两个原创概念的身份与当前版本后再合并。', 'proposal_mismatch');
  }
}

const GRAPH_REFUSAL_INTENTS = new Set([
  'evolve_graph', 'save_edge', 'graph_evolution', 'knowledge_graph', 'withdraw_edge', 'merge_concept', 'split_concept',
]);
const GRAPH_REFUSAL_SCAN_LIMIT = 512;

export const HOST_PREREQ_BFS_LIMITS = {
  pageLimit: 128,
  maxNodes: 128,
  maxEdges: 128,
  maxDepth: 32,
  maxIndexedEdges: PREREQ_DAG_BFS_LIMITS.maxIndexedEdges,
} as const;

export async function loadGraphRefusalState(
  tx: ReadTransaction, nowMs = Date.now(),
): Promise<GraphRefusalState> {
  const rows: { id: FactId; data: unknown }[] = [];
  for await (const row of iterateObjectCatalog(tx, {
    types: [claimType],
    jsonField: ['category', 'refusal'],
    pageSize: 64,
    order: 'changed_desc',
  })) {
    if (rows.length >= GRAPH_REFUSAL_SCAN_LIMIT) {
      // Bounded scan cap reached: fail closed conservatively.
      return { all: true, ids: new Set() };
    }
    rows.push({ id: row.id, data: row.data });
  }
  if (!rows.length) return { all: false, ids: new Set() };
  const replaced = new Set<string>();
  const markSuperseded = (data: unknown, rowId: string) => {
    const prev = isRecord(data) && isRecord(data.supersedes) ? data.supersedes.id : undefined;
    if (typeof prev === 'string' && prev !== rowId) replaced.add(prev);
  };
  for (const row of rows) markSuperseded(row.data, row.id);
  const superseding = await readSupersedingFacts(tx, { types: [claimType], targets: rows.map(r => r.id) });
  for (const row of superseding) markSuperseded(row.data, row.id);

  let refusedAll = false;
  const refusedIds = new Set<string>();
  for (const row of rows) {
    if (replaced.has(row.id) || !isRecord(row.data) || row.data.category !== 'refusal') continue;
    const parsed = parseRefusalClaim(row.data, nowMs);
    if (!parsed.active) continue;
    if (!parsed.targetIds.length && GRAPH_REFUSAL_INTENTS.has(parsed.intentKey)) {
      refusedAll = true;
      break;
    }
    if (parsed.unscoped && (!parsed.goal || parsed.goal === 'knowledge_graph' || parsed.goal === 'graph_evolution')) {
      refusedAll = true;
      break;
    }
    for (const tid of parsed.targetIds) refusedIds.add(tid);
  }
  return { all: refusedAll, ids: refusedIds };
}

export async function isGraphTargetsRefused(tx: ReadTransaction, targetIds: readonly string[], nowMs = Date.now()) {
  return isGraphRefusalBlocked(await loadGraphRefusalState(tx, nowMs), targetIds);
}

export type HostPrereqDagResult =
  | Readonly<{ ok: true; truncated: false; edgeIds: readonly FactId[] }>
  | Readonly<{
      ok: false; reason: 'self_loop' | 'cycle' | 'truncated'; truncated: boolean; edgeIds: readonly FactId[];
    }>;

export async function checkHostPrerequisiteDag(
  tx: ReadTransaction,
  candidate: {
    readonly kind: KnowledgeEdgeKind;
    readonly fromId: FactId;
    readonly toId: FactId;
    readonly excludeEdgeId?: FactId;
  },
  limits: {
    readonly pageLimit: number; readonly maxNodes: number; readonly maxEdges: number;
    readonly maxDepth: number; readonly maxIndexedEdges?: number;
  } = HOST_PREREQ_BFS_LIMITS,
): Promise<HostPrereqDagResult> {
  if (!isPrerequisiteDagEdgeKind(candidate.kind)) return { ok: true, truncated: false, edgeIds: [] };
  const read = storageRead(tx);
  const canonCache = new Map<FactId, FactId>();
  const resolveCanon = (id: FactId) => resolveCanonicalEntityId(read, id, canonCache);
  const [canonFrom, canonTo] = await Promise.all([resolveCanon(candidate.fromId), resolveCanon(candidate.toId)]);
  if (canonFrom === canonTo) {
    return { ok: false, reason: 'self_loop', truncated: false, edgeIds: [] };
  }
  const indexLimit = Math.min(
    PREREQ_DAG_BFS_LIMITS.maxIndexedEdges,
    Math.max(1, limits.maxIndexedEdges ?? PREREQ_DAG_BFS_LIMITS.maxIndexedEdges),
  );
  const indexed = await listReadableFactRefs(
    read, [knowledgeEdgeType], indexLimit, { kinds: prerequisiteDagEdgeKinds },
  );
  if (indexed.length >= indexLimit) {
    return { ok: false, reason: 'truncated', truncated: true, edgeIds: [] };
  }
  const adjacency = new Map<FactId, { readonly edgeId: FactId; readonly to: FactId }[]>();
  for (const ref of indexed) {
    if (candidate.excludeEdgeId !== undefined && ref.id === candidate.excludeEdgeId) continue;
    let snap;
    try {
      snap = await read.fact(ref.id, { mode: 'following' });
    } catch (error) {
      if (isFactUnavailable(error)) continue;
      throw error;
    }
    if (snap.type !== knowledgeEdgeType) continue;
    const endpoints = extractPrerequisiteEdgeEndpoints(snap.value);
    if (endpoints === 'skip') continue;
    if (endpoints === 'invalid') {
      return { ok: false, reason: 'truncated', truncated: true, edgeIds: [] };
    }
    const [eFrom, eTo] = await Promise.all([resolveCanon(endpoints.fromId), resolveCanon(endpoints.toId)]);
    const edges = adjacency.get(eFrom);
    if (edges) edges.push({ edgeId: ref.id, to: eTo });
    else adjacency.set(eFrom, [{ edgeId: ref.id, to: eTo }]);
  }
  const visitedNodes = new Set<FactId>([canonTo]);
  let frontier: FactId[] = [canonTo];
  const visitedEdgeIds = new Set<FactId>();
  let depth = 0;
  while (frontier.length > 0) {
    if (depth >= limits.maxDepth) {
      return { ok: false, reason: 'truncated', truncated: true, edgeIds: [...visitedEdgeIds] };
    }
    depth += 1;
    let levelEdges = 0;
    const nextFrontier: FactId[] = [];
    for (const node of frontier) {
      for (const { edgeId, to: canonTarget } of adjacency.get(node) ?? []) {
        levelEdges += 1;
        if (levelEdges > limits.pageLimit) {
          return { ok: false, reason: 'truncated', truncated: true, edgeIds: [...visitedEdgeIds] };
        }
        if (!visitedEdgeIds.has(edgeId)) {
          if (visitedEdgeIds.size >= limits.maxEdges) {
            return { ok: false, reason: 'truncated', truncated: true, edgeIds: [...visitedEdgeIds] };
          }
          visitedEdgeIds.add(edgeId);
        }
        if (canonTarget === canonFrom) {
          return { ok: false, reason: 'cycle', truncated: false, edgeIds: [...visitedEdgeIds] };
        }
        if (!visitedNodes.has(canonTarget)) {
          if (visitedNodes.size >= limits.maxNodes) {
            return { ok: false, reason: 'truncated', truncated: true, edgeIds: [...visitedEdgeIds] };
          }
          visitedNodes.add(canonTarget);
          nextFrontier.push(canonTarget);
        }
      }
    }
    frontier = nextFrontier;
  }
  return { ok: true, truncated: false, edgeIds: [...visitedEdgeIds] };
}

export async function assertHostPrerequisiteDag(
  tx: ReadTransaction,
  candidate: {
    readonly kind: KnowledgeEdgeKind;
    readonly fromId: FactId;
    readonly toId: FactId;
    readonly excludeEdgeId?: FactId;
  },
  limits?: Parameters<typeof checkHostPrerequisiteDag>[2],
): Promise<readonly FactId[]> {
  const verdict = await checkHostPrerequisiteDag(tx, candidate, limits);
  if (verdict.ok) return verdict.edgeIds;
  if (verdict.reason === 'self_loop') {
    throw new KnowledgeEdgeCycleError('先修有向边重定向后指向自身，禁止自环。');
  }
  if (verdict.reason === 'cycle') {
    throw new KnowledgeEdgeCycleError('先修子图存在有向环路，禁止写入。');
  }
  throw new KnowledgeEdgeCycleError('先修子图环路检查超出有界上限，已保守拒绝写入。');
}

function isTurnOnlyRow(row: { readonly data: unknown; readonly purpose: readonly string[] }) {
  return (isRecord(row.data) && row.data.turnOnly === true) ||
    row.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));
}

const NESTED_ID_ARRAY_KEYS = new Set([
  'sourceUses', 'candidates', 'evidence', 'existingPrerequisiteEdgeIds', 'basis',
]);
const NESTED_ID_OBJECT_KEYS = new Set(['sourceUse', 'verification', 'edge', 'from', 'to', 'resolution']);

function collectNestedGraphIds(value: unknown, ids: Set<string>, depth = 0): void {
  if (depth > 6 || value == null) return;
  if (typeof value === 'string') {
    if (ulidExact.test(value)) ids.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNestedGraphIds(item, ids, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.id === 'string' && ulidExact.test(value.id)) ids.add(value.id);
  if (typeof value.into === 'string' && ulidExact.test(value.into)) ids.add(value.into);
  if (typeof value.childId === 'string' && ulidExact.test(value.childId)) ids.add(value.childId);
  for (const [k, v] of Object.entries(value)) {
    if (NESTED_ID_ARRAY_KEYS.has(k) || NESTED_ID_OBJECT_KEYS.has(k) ||
        k === 'children' || k === 'reattachments') {
      collectNestedGraphIds(v, ids, depth + 1);
    }
  }
}

export function collectGraphProposalIds(_type: string, input: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  collectNestedGraphIds(input, ids, 0);
  return [...ids];
}

function assertUsesLiveAndClean(
  uses: readonly KnowledgeSourceUse[],
  rowById: ReadonlyMap<string, {
    readonly currentRev: number;
    readonly accessEpoch: string;
    readonly purpose: readonly string[];
    readonly data: unknown;
    readonly type: string;
  }>,
  purpose: string,
  label: string,
) {
  for (const use of uses) {
    const row = rowById.get(use.id);
    if (
      !row ||
      row.currentRev !== use.rev ||
      row.accessEpoch !== use.accessEpoch ||
      (!row.purpose.includes(purpose) && !row.purpose.includes('all')) ||
      isTurnOnlyRow(row) ||
      isCuriosityIsolated({ ...row, value: row.data })
    ) {
      throw requestError(409, `${label}已变化、撤权或受隔离，无法采纳。`, 'proposal_unavailable');
    }
  }
}

function parseRawUseList(raw: unknown): KnowledgeSourceUse[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowledgeSourceUse[] = [];
  for (const entry of raw) {
    try {
      out.push(parseSourceUse(entry));
    } catch {
      throw requestError(400, '图谱提议来源见证格式无效。', 'invalid_request');
    }
  }
  return out;
}

export async function verifyGraphProposalAdmission(
  tx: ReadTransaction, type: string, input: Record<string, unknown>, purpose: string,
  withdrawal?: CommandReceipt,
) {
  const carePauseId = factId(stableId('care-pause', studioLearner));
  if ((await readCarePause(storageRead(tx), carePauseId)).active) {
    throw requestError(409, '关怀暂停期间暂不采纳图谱提议。', 'care_paused');
  }
  const ids = collectGraphProposalIds(type, input);
  await assertUnburned(tx, 'fact', ids);
  const held = await listMemoryHolds(tx);
  if (ids.some(id => held.has(id))) {
    throw requestError(409, '提议涉及的目标或来源已被暂缓，无法采纳。', 'proposal_unavailable');
  }
  const refused = await loadGraphRefusalState(tx);
  if (isGraphRefusalBlocked(refused, ids)) {
    throw requestError(409, '学习者已拒绝该图谱范围的变更，无法采纳。', 'proposal_refused');
  }
  const splitChildIds = new Set<string>(
    type === evolveGraphCommand && input.action === 'split' && Array.isArray(input.children)
      ? input.children.flatMap(c => (isRecord(c) && typeof c.id === 'string' ? [c.id] : []))
      : [],
  );
  const existingIds = ids.filter(id => !splitChildIds.has(id));
  const rows = existingIds.length ? await readFactsWithRevs(tx, withdrawal
    ? { ids: existingIds, includeRetracted: true } : { ids: existingIds, purpose }) : [];
  const byId = new Map(rows.map(r => [r.id as string, r]));
  for (const row of rows) {
    if (isTurnOnlyRow(row) || isCuriosityIsolated({ ...row, value: row.data })) {
      throw requestError(409, '提议涉及受隔离内容，无法采纳。', 'proposal_unavailable');
    }
  }
  const verifyExistingEdge = async (
    edgeId: string, expectedRev: unknown, expectedEpoch: unknown, requiredPurpose: string,
  ) => {
    const edgeRow = byId.get(edgeId);
    const offset = withdrawal ? 1 : 0;
    if (!edgeRow || edgeRow.type !== knowledgeEdgeType || edgeRow.currentRev - offset !== expectedRev ||
        (expectedEpoch !== undefined && String(BigInt(edgeRow.accessEpoch) - BigInt(offset)) !== expectedEpoch)) {
      throw requestError(409, '知识边版本或授权代次已变化，请刷新后重试。', 'revision_conflict');
    }
    let data = edgeRow.data;
    if (withdrawal) {
      // 撤边本身会增加一版和一个授权代次。只核验该回执对应的上一版，不能从已撤回的头读取内容。
      const written = withdrawal.wrote[0];
      if (written?.id !== edgeId || written.rev !== edgeRow.retractedRev ||
          (!edgeRow.purpose.includes(requiredPurpose) && !edgeRow.purpose.includes('all'))) {
        throw requestError(409, '撤边记录已变化。', 'proposal_unavailable');
      }
      const [previous] = await readFactRevHistory(tx, { factIds: [written.id], rev: written.rev - 1, kind: 'value' });
      if (!previous) throw requestError(409, '撤边依据不可用。', 'proposal_unavailable');
      data = previous.data;
    }
    const existingEdge = parseKnowledgeEdge(data);
    const existingUses = [
      ...existingEdge.sourceUses,
      ...(existingEdge.verification ? [existingEdge.verification] : []),
    ];
    const epIds = [...new Set(existingUses.map(u => u.id))];
    await assertUnburned(tx, 'fact', epIds);
    if (epIds.some(id => held.has(id)) || isGraphRefusalBlocked(refused, epIds)) {
      throw requestError(409, '知识边端点、来源或核验证明已暂缓或被拒绝，无法采纳。', 'proposal_unavailable');
    }
    const epRows = await readFactsWithRevs(tx, { ids: epIds, purpose: requiredPurpose });
    const epById = new Map(epRows.map(r => [r.id as string, r]));
    assertUsesLiveAndClean(existingUses, epById, requiredPurpose, '知识边端点、来源或核验证明');
  };

  if (type === withdrawKnowledgeEdgeCommand ||
      (type === evolveGraphCommand && (input.action === 'withdraw_edge' || input.action === 'update_edge'))) {
    const edgeId = typeof input.id === 'string' ? input.id : '';
    const edgePurpose = type === evolveGraphCommand && input.action === 'update_edge' &&
      input.purpose === 'teaching' ? 'teaching' : purpose;
    await verifyExistingEdge(edgeId, input.expectedRev, input.expectedAccessEpoch, edgePurpose);
    if (type === evolveGraphCommand && input.action === 'update_edge') {
      const nextEdge = parseEdgeClaim(input.edge);
      assertUsesLiveAndClean(nextEdge.sourceUses, byId, edgePurpose, '新知识边来源');
      await assertNoCanonicalSelfLoop({ learner: tx.learner, read: storageRead(tx) }, nextEdge);
      if (isPrerequisiteDagEdgeKind(nextEdge.kind)) {
        await assertHostPrerequisiteDag(tx, {
          kind: nextEdge.kind,
          fromId: nextEdge.from.sourceUse.id,
          toId: nextEdge.to.sourceUse.id,
          excludeEdgeId: factId(edgeId),
        });
      }
    }
  }
  if (type === evolveGraphCommand && input.action === 'split') {
    const splitPurpose = input.purpose === 'teaching' ? 'teaching' : purpose;
    const parentRow = typeof input.id === 'string' ? byId.get(input.id) : undefined;
    if (!parentRow || parentRow.currentRev !== input.expectedRev) {
      throw requestError(409, '待拆分概念版本已变化，请刷新后重试。', 'revision_conflict');
    }
    const childUses: KnowledgeSourceUse[] = [];
    if (Array.isArray(input.children)) {
      for (const child of input.children) {
        if (!isRecord(child) || !isRecord(child.resolution)) continue;
        childUses.push(...parseRawUseList(child.resolution.sourceUses));
        childUses.push(...parseRawUseList(child.resolution.candidates));
      }
    }
    assertUsesLiveAndClean(childUses, byId, splitPurpose, '拆分来源或候选实体');
    if (Array.isArray(input.reattachments)) {
      for (const item of input.reattachments) {
        if (!isRecord(item)) continue;
        const edgeUse = parseSourceUse(item.edge);
        await verifyExistingEdge(edgeUse.id, edgeUse.rev, edgeUse.accessEpoch, splitPurpose);
        assertUsesLiveAndClean(parseRawUseList(item.evidence), byId, splitPurpose, '重挂细分依据');
      }
    }
  }
  if (type === createKnowledgeEdgeCommand) {
    const { edge } = parseEdgeWrite(input);
    assertUsesLiveAndClean(edge.sourceUses, byId, purpose, '知识边来源');
    await assertNoCanonicalSelfLoop({ learner: tx.learner, read: storageRead(tx) }, edge);
    if (isPrerequisiteDagEdgeKind(edge.kind)) {
      await assertHostPrerequisiteDag(tx, {
        kind: edge.kind, fromId: edge.from.sourceUse.id, toId: edge.to.sourceUse.id,
      });
    }
    return edge;
  }
  return undefined;
}

async function checkMergeProposal(
  tx: ReadTransaction, input: Record<string, unknown>, body: Record<string, unknown>, purpose: string,
) {
  const rows = await readFactsWithRevs(tx, {
    types: [assetType], ids: [String(input.id), String(input.into)], purpose, includeAnyLearnerRev: true,
  });
  const source = rows.find(row => row.id === input.id);
  const target = rows.find(row => row.id === input.into);
  if (!source || !target || source.currentRev !== input.expectedRev || target.currentRev !== input.targetRev)
    throw requestError(409, '合并目标或版本已变化，请刷新后重试。', 'revision_conflict');
  requireMergeConfirmation(body, { ...source, rev: source.currentRev }, { ...target, rev: target.currentRev });
}

const PROPOSAL_MODULES = new Set(['activity', 'capture', 'companion', 'content', 'learner', 'plan']);
const COMPANION_PROPOSAL_TYPES = new Set([
  'activity.saveOwnWordsTakeaway',
  'learner.markStudyText',
  'activity.organizerCreateTask',
  'activity.organizerSetTaskDone',
  'activity.organizerCreateNote',
  'plan.saveRule',
  'activity.setStudyGoal',
  'plan.setGoalStatus',
]);
const RETIRE_PLAYBOOK_PREFIX = 'yellow:retire_playbook:';

export type ClassifiedDecisionError = Readonly<{
  status: number;
  message: string;
  code: string;
  retryable: false;
}>;

const defaultDecisionCode = (status: number) =>
  status === 400 ? 'invalid_request'
    : status === 403 ? 'access_denied'
    : status === 404 ? 'not_found'
    : status === 409 ? 'proposal_conflict'
    : status === 503 ? 'source_unavailable'
    : 'request_error';

/** Classify approval and undo errors strictly by typed class and stable kind/code, never by wording. */
export function classifyDecisionError(error: unknown): ClassifiedDecisionError | undefined {
  if (error instanceof RequestError) {
    return {
      status: error.status, message: error.message,
      code: error.responseCode ?? defaultDecisionCode(error.status), retryable: false,
    };
  }
  if (error instanceof LifecycleError) {
    return {
      status: error.status, message: error.message,
      code: error.code ?? (error.status === 410 ? 'erased' : 'deletion_watermark_stale'), retryable: false,
    };
  }
  if (isExternalSourceTransientError(error)) {
    return { status: 503, message: '暂时无法核对外部来源，请稍后重试。', code: 'source_unavailable', retryable: false };
  }
  if (error instanceof KnowledgeMergeConflict || error instanceof QuestionMetaConflict) {
    return { status: 409, message: error.message, code: 'proposal_conflict', retryable: false };
  }
  if (error instanceof ClaimConfirmationRequired) {
    return { status: 403, message: error.message, code: 'learner_confirmation_required', retryable: false };
  }
  if (error instanceof ClaimInputError) {
    return { status: 400, message: error.message, code: 'invalid_request', retryable: false };
  }
  if (error instanceof KnowledgeEdgeCycleError) {
    return { status: 400, message: error.message || '知识边形成环路或自环。', code: 'invalid_input', retryable: false };
  }
  if (isFactUnavailable(error) || isFactWitnessMismatch(error) ||
      error instanceof AssetBasisError || error instanceof KnowledgeEdgeBasisError) {
    return { status: 409, message: '提议目标或依据已不可用。', code: 'proposal_unavailable', retryable: false };
  }
  if (error instanceof ContentDomainError) {
    if (error.reason === 'revision_conflict' || error.reason === 'state_conflict') {
      return { status: 409, message: error.message, code: error.code ?? 'proposal_conflict', retryable: false };
    }
    if (error.reason === 'invalid_input') {
      return { status: 400, message: error.message, code: error.code ?? 'invalid_request', retryable: false };
    }
    if (error.reason === 'access_denied') {
      return { status: 403, message: error.message, code: error.code ?? 'access_denied', retryable: false };
    }
    return { status: 404, message: error.message, code: error.code ?? 'not_found', retryable: false };
  }
  const { kind } = classifyTypedKernelError(error);
  switch (kind) {
    case 'proposal_not_found':
      return { status: 404, message: '找不到该提议。', code: 'proposal_not_found', retryable: false };
    case 'command_not_found':
      return { status: 404, message: '找不到可撤回的记录。', code: 'command_not_found', retryable: false };
    case 'proposal_decided':
      return { status: 409, message: '提议已被处理。', code: 'proposal_decided', retryable: false };
    case 'revision_conflict':
      return { status: 409, message: '目标事实版本已变化，请刷新后重试。', code: 'revision_conflict', retryable: false };
    case 'duplicate_command':
      return { status: 409, message: '同一审批请求已用于不同操作。', code: 'duplicate_command', retryable: false };
    case 'already_exists':
      return { status: 409, message: '目标记录已存在，请刷新后重试。', code: 'already_exists', retryable: false };
    case 'retracted':
    case 'not_found':
      return { status: 409, message: '提议目标或依据已不可用。', code: 'proposal_unavailable', retryable: false };
    case 'command_already_undone':
      return { status: 409, message: '这次改动已经撤回。', code: 'command_already_undone', retryable: false };
    case 'command_not_undoable':
      return { status: 409, message: '这条记录当前状态不可撤回。', code: 'command_not_undoable', retryable: false };
    case 'protected_draft':
      return { status: 409, message: '目标草稿已受保护，无法直接覆盖。', code: 'protected_draft', retryable: false };
    case 'purpose_write_denied':
      return { status: 403, message: '当前用途无权执行该写入。', code: 'purpose_write_denied', retryable: false };
    case 'unknown_command':
    case 'unowned_fact_type':
      return { status: 400, message: '不支持该类审批或写入操作。', code: kind, retryable: false };
    default:
      return undefined;
  }
}

export function translateProposalError(error: unknown): never {
  if (error instanceof RequestError || error instanceof LifecycleError) throw error;
  const classified = classifyDecisionError(error);
  if (classified) throw requestError(classified.status, classified.message, classified.code);
  throw error;
}
async function retirePlaybook(db: Db, proposalId: string, id: CommandId, body: Record<string, unknown>) {
  const rest = proposalId.slice(RETIRE_PLAYBOOK_PREFIX.length);
  const parts = rest.startsWith('retire-playbook/') ? rest.slice('retire-playbook/'.length).split('/') : [];
  const rawTarget = parts[0] || (typeof body.playbookId === 'string' ? body.playbookId
    : Array.isArray(body.targetIds) ? String(body.targetIds[0] ?? '') : '');
  const playbookId = endpointFactId(rawTarget, '策略标识', 'proposalId');
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const recorded = await readRecordedCommand(tx, id);
    if (recorded?.state === 'done') return recorded.receipt as CommandReceipt;
    const [row] = await readFactsWithRevs(tx, { types: ['learner.playbook'], ids: [playbookId] });
    if (!row) throw requestError(404, '找不到待退场策略或策略已退场。', 'proposal_not_found');
    const data = isRecord(row.data) ? row.data : {};
    if (row.sticky || (isRecord(data.governance) && data.governance.sticky === true))
      throw requestError(403, '该策略已设置 sticky 保护，严禁自动退场。', 'red_guardrail');
    let parsedRev = row.currentRev;
    if (parts[1] !== undefined && parts[1] !== '') {
      const value = /^[1-9]\d*$/.test(parts[1]) ? Number(parts[1]) : NaN;
      if (!Number.isSafeInteger(value)) throw requestError(400, '策略版本格式无效。', 'invalid_request', 'expectedRev');
      parsedRev = value;
    }
    if (body.expectedRev !== undefined &&
        (typeof body.expectedRev !== 'number' || !Number.isSafeInteger(body.expectedRev) || body.expectedRev < 1)) {
      throw requestError(400, '策略版本格式无效。', 'invalid_request', 'expectedRev');
    }
    const expectedRev = typeof body.expectedRev === 'number' ? body.expectedRev : parsedRev;
    if (expectedRev !== row.currentRev) throw requestError(409, '策略版本已变化，请刷新后重试。', 'revision_conflict');
    const liftId = parts[2] || (typeof body.liftId === 'string' ? body.liftId : undefined);
    if (body.version !== undefined &&
        (typeof body.version !== 'number' || !Number.isSafeInteger(body.version) || body.version < 1)) {
      throw requestError(400, '策略版本号无效。', 'invalid_request', 'version');
    }
    const version = typeof body.version === 'number' ? body.version : typeof data.version === 'number' ? data.version : 1;
    return host.boundHandler([await studioModule('learner')], createStudioCommandHooks(), tx)({
      actor: 'learner', purpose: liftId ? 'background-research' : 'storage', type: 'learner.retirePlaybook', id,
      input: { id: playbookId, expectedRev, ...(liftId && { version, liftId }) },
    });
  });
}

export const proposalReviewActions = (id: string) => {
  const action = (decision: 'accept' | 'reject') => ({
    method: 'POST' as const, path: `/api/proposals/${encodeURIComponent(id)}/${decision}`,
  });
  return { accept: action('accept'), reject: action('reject') };
};

type ProposalAction = 'accept' | 'reject';
export type ProposalScope = { type: typeof createKnowledgeEdgeCommand } | { type: 'content.reviseTextbookPage'; pageId: string };

export async function readReviewProposal(tx: ReadTransaction, id: string, scope?: ProposalScope) {
  if (!ulidExact.test(id)) throw requestError(400, '提议标识无效。', 'invalid_request', 'proposalId');
  const proposal = await readProposalById(tx, commandId(id));
  if (!proposal || (scope && proposal.type !== scope.type) ||
      (scope?.type === 'content.reviseTextbookPage' && (!isRecord(proposal.input) || proposal.input.id !== scope.pageId)))
    throw requestError(404, '找不到该提议。', 'proposal_not_found');
  return proposal;
}

// 已落盘的决定和撤销令牌使用同一组历史键。教材的选择（含空选区拒绝）属于命令身份。
export function proposalDecisionId(type: string, id: string, action: ProposalAction = 'accept') {
  if (type === 'content.reviseTextbookPage') return commandId(stableId('textbook-proposal-decision', id));
  if (type === createKnowledgeEdgeCommand) return commandId(stableId(`${action}-knowledge-edge`, id));
  return commandId(stableId('proposal-decision', action, id));
}

type ProposalHandler = ReturnType<typeof createCommandHandler>;
export function decideStoredProposal(
  handle: ProposalHandler, learner: LearnerId, proposal: { id: CommandId; type: string; purpose: string },
  selection: ProposalAction | string[], select: Parameters<ProposalHandler['decideProposal']>[1],
) {
  const reject = Array.isArray(selection) ? selection.length === 0 : selection === 'reject';
  const { type, id: proposalId } = proposal;
  const purpose = type === 'content.reviseTextbookPage' ? 'storage' : proposal.purpose;
  const id = proposalDecisionId(type, proposalId, reject ? 'reject' : 'accept');
  return handle.decideProposal({ learner, id, type, purpose, proposalId, selection }, reject ? async () => null : select);
}

export async function handleUnifiedProposalDecision(
  db: Db, handlers: {
    canAcceptQuestionChange(
      tx: ReadTransaction, type: string, input: unknown, purpose: string, check?: ExternalSourceCheck,
    ): Promise<boolean>;
    relationReview: Record<'accept' | 'reject', (id: string) => Promise<unknown>>;
    textbook: {
      proposal(
        scope: { learner: LearnerId; id: string }, id: string,
        selection: 'accept' | { blockIds: unknown; retainHistorical?: unknown },
      ): Promise<unknown>;
    };
    companionProposal?: (
      proposalId: string,
      action: 'accept' | 'reject',
      commandType: string,
      body: Record<string, unknown>,
    ) => Promise<unknown>;
  },
  proposalId: string, action: 'accept' | 'reject', body: Record<string, unknown> = {}, scope?: ProposalScope,
) {
  const status = action === 'accept' ? 'confirmed' as const : 'rejected' as const;
  const decision = (commandType: string, receipt?: CommandReceipt) => ({
    status, proposalId, commandType, ...(receipt && { commandId: receipt.commandId, wrote: receipt.wrote }),
  });
  if (!scope && proposalId.startsWith(RETIRE_PLAYBOOK_PREFIX)) {
    const id = proposalDecisionId('learner.retirePlaybook', proposalId, action);
    const receipt = action === 'accept' ? await retirePlaybook(db, proposalId, id, body).catch(translateProposalError) : undefined;
    return decision('learner.retirePlaybook', receipt);
  }
  const host = studioHost(db);
  const proposal = await host.snapshot(tx => readReviewProposal(tx, proposalId, scope));
  if (proposal.type === createKnowledgeEdgeCommand) return handlers.relationReview[action](proposalId);
  if (COMPANION_PROPOSAL_TYPES.has(proposal.type)) {
    if (!handlers.companionProposal) {
      throw requestError(400, `暂不支持审批该类提议：${proposal.type}`);
    }
    return handlers.companionProposal(proposalId, action, proposal.type, body).catch(translateProposalError);
  }
  const input = isRecord(proposal.input) ? proposal.input : {};
  if (proposal.type === 'content.reviseTextbookPage') {
    const pageId = input.id;
    if (typeof pageId !== 'string' || !ulidExact.test(pageId)) throw requestError(400, '教材提议缺少有效页标识。');
    const tbScope = { learner: studioLearner, id: pageId };
    if (action === 'reject') return handlers.textbook.proposal(tbScope, proposalId, { blockIds: [] });
    if (!scope && !Object.keys(body).length) return handlers.textbook.proposal(tbScope, proposalId, 'accept');
    const { blockIds } = body;
    if (!Array.isArray(blockIds) || !blockIds.length) {
      throw requestError(400, '请明确选择要采纳的教材块。', 'invalid_field', 'blockIds');
    }
    return handlers.textbook.proposal(tbScope, proposalId, { blockIds, retainHistorical: body.retainHistorical });
  }
  const modName = proposal.type.split('.')[0] ?? '';
  if (!PROPOSAL_MODULES.has(modName)) throw requestError(400, `暂不支持审批该类提议：${proposal.type}`);
  const handle = host.commandHandler([await studioModule(modName)], createStudioCommandHooks({}));
  const purpose = proposal.type === 'learner.retirePlaybook' && input.liftId != null
    ? 'background-research' : (proposal.purpose || 'storage');
  const review = action === 'accept' && proposal.state === 'pending' && proposal.type === 'content.proposeQuestionMeta'
    ? externalSourceReadScope(db, studioLearner) : undefined;
  if (review) {
    const available = await review.read((tx, check) =>
      handlers.canAcceptQuestionChange(tx, proposal.type, proposal.input, purpose, check)).catch(translateProposalError);
    if (!available) throw requestError(409, '题目或依据已变化，请重新查看待审建议。', 'proposal_unavailable');
  }
  let replay = true;
  const receipt = await decideStoredProposal(handle, studioLearner, { ...proposal, purpose }, action, async (tx, proposedInput) => {
    replay = false;
    if (isRecord(proposedInput) && (proposal.type === mergeEntityCommand ||
        proposal.type === 'content.normalizeEquivalentEntity' ||
        (proposal.type === evolveGraphCommand && proposedInput.action === 'merge'))) {
      await checkMergeProposal(tx, proposedInput, body, purpose);
    }
    if (isRecord(proposedInput) && (proposal.type === evolveGraphCommand ||
        proposal.type === withdrawKnowledgeEdgeCommand || proposal.type === mergeEntityCommand)) {
      await verifyGraphProposalAdmission(tx, proposal.type, proposedInput, purpose);
    }
    if ((proposal.type === 'content.proposeQuestionMeta' || proposal.type === 'content.correctQuestion') &&
        !await handlers.canAcceptQuestionChange(tx, proposal.type, proposedInput, purpose, review?.check(tx))) {
      throw requestError(409, '题目或依据已变化，请重新查看待审建议。', 'proposal_unavailable');
    }
    return proposedInput;
  }).catch(translateProposalError);
  if (replay && action === 'accept' && proposal.type === withdrawKnowledgeEdgeCommand) {
    await host.snapshot(tx => verifyGraphProposalAdmission(tx, proposal.type, input, purpose, receipt)).catch(translateProposalError);
  }
  return decision(proposal.type, receipt);
}

const classroomUndoPrefix = 'undo:classroom-patch:';
export const signClassroomUndo = (store: string, learner: LearnerId, id: FactId, cmdId: CommandId, expMs: number) =>
  `${classroomUndoPrefix}${cmdId}:${expMs}:${stableId('classroom-l1-undo', store, learner, id, cmdId, String(expMs)).slice(-12)}` as const;

export function textbookUndoToken(raw: unknown) {
  if (typeof raw !== 'string' || !raw.startsWith(classroomUndoPrefix)) return parseRequest(() => commandId(key(raw)), '教材数据无效。');
  const parts = raw.slice(classroomUndoPrefix.length).split(':');
  const expires = parts[1] && /^\d+$/.test(parts[1]) ? Number(parts[1]) : NaN;
  if (parts.length !== 3 || !Number.isSafeInteger(expires) || !parts[2]) throw requestError(400, '撤销令牌无效。');
  return { token: commandUndoToken(parts[0], '撤销令牌无效。'), expires, raw };
}

export async function undoClassroomPatch(
  db: Db, hooks: CommandHooks, learner: LearnerId, page: FactId,
  { token, expires, raw }: Exclude<ReturnType<typeof textbookUndoToken>, string>, nowIso?: string,
) {
  const restoredBlockIds = await studioHost(db, { learner }).snapshot(async tx => {
    if (signClassroomUndo(await workerStorage(tx), learner, page, token, expires) !== raw) throw requestError(400, '撤销令牌无效。');
    const record = await readRecordedCommand(tx, token);
    const change = nestedCommandInput(record ?? undefined) as TextbookRevision | undefined;
    const applied = (record?.receipt as CommandReceipt | undefined)?.wrote?.[0];
    if (record?.type !== 'content.reviseTextbookPage' || !['done', 'undone'].includes(record.state) ||
        applied?.id !== page || change?.id !== page) throw requestError(404, '找不到可撤回的课堂沉淀。');
    if (record.state === 'done') requireWindow(nowIso === undefined ? Date.now() : Date.parse(nowIso), expires, '10 秒撤销窗口已过。');
    return (change.edits ?? []).map(edit => edit.blockId).filter(id => typeof id === 'string');
  });
  const receipt = await undoLearnerCommand(db, token, ['textbook-distill-undo', learner, page], { learner, hooks }).catch(error => {
    const { kind } = classifyTypedKernelError(error);
    if (kind === 'command_already_undone') throw requestError(409, '该课堂沉淀已撤回。', kind);
    if (kind === 'revision_conflict' || kind === 'command_not_undoable' ||
        kind === 'duplicate_command' || kind === 'protected_draft') {
      throw requestError(409, '该课堂沉淀已有后续变化，无法撤回。', kind);
    }
    if (kind === 'command_not_found') throw requestError(404, '找不到可撤回的课堂沉淀。', kind);
    throw error;
  });
  return { status: 'reverted' as const, ref: receipt.wrote[0]!, restoredBlockIds };
}

export const undoTextbookCommand = 'content.undoTextbookWrite';
const missingUndoMsg = '找不到可撤回的教材变更。';
const badAdoptMsg = '教材采纳记录无效。';

type TextbookUndoScope = UndoJournal & {
  readonly read: TextbookReadContext['read'];
  readonly send: (request: {
    learner: LearnerId; id: CommandId; purpose: 'storage'; input: Json; type: typeof undoTextbookCommand; actor: 'learner';
  },
  bindRead?: (read: ReadContext) => ReadContext) => Promise<CommandReceipt>;
};

function writtenTextbookPage(receipt: CommandReceipt, learner: LearnerId, page: FactId) {
  const [ref] = receipt.wrote;
  if (receipt.state !== 'done' || receipt.wrote.length !== 1 || ref?.learner !== learner || ref.id !== page)
    throw contentNotFound(missingUndoMsg, 'undo_not_found');
  return ref;
}

type UndoRequest = {
  learner: LearnerId; page: FactId; token: CommandId;
};

async function readAdoption(
  recorded: UndoJournal['recorded'], { page, token }: UndoRequest,
  proposalId: CommandId, selection: unknown,
) {
  const proposal = await recorded(proposalId);
  const source = proposal?.input;
  if (proposal?.type !== 'content.reviseTextbookPage' || proposal.state !== 'proposed' || !isPlainObject(source) ||
      source.actor !== 'companion' || token !== proposalDecisionId(proposal.type, proposalId)) {
    throw contentInvalid(badAdoptMsg, 'invalid_adoption');
  }
  const revision = parseTextbookRevision(source.input);
  if (Array.isArray(selection) && selection.length > 0 && selection.every(v => typeof v === 'string')) {
    const selected = new Set(selection);
    const edits = revision.edits.filter(edit => selected.has(edit.blockId));
    if (revision.id !== page || source.purpose !== 'teaching' || edits.length !== selection.length) {
      throw contentInvalid(badAdoptMsg, 'invalid_adoption');
    }
    return { revision: { ...revision, edits }, confirmedGroup: false };
  }
  if (!isPlainObject(selection) || selection.page !== page || selection.action !== 'accept') {
    throw contentInvalid(badAdoptMsg, 'invalid_adoption');
  }
  const confirmedGroup = typeof selection.confirmationId === 'string' && source.purpose === 'storage' &&
    proposalId === stableId('textbook-storage-proposal', commandId(selection.confirmationId));
  if (revision.id !== page || (confirmedGroup ? revision.edits.length < 2
    : source.purpose !== 'teaching' || groupTextbookEdits(revision.edits).length !== 1)) {
    throw contentInvalid(badAdoptMsg, 'invalid_adoption');
  }
  return { revision, confirmedGroup };
}

async function readUndoSource(recorded: UndoJournal['recorded'], request: UndoRequest) {
  const { learner, page, token } = request;
  const original = await recorded(token);
  const envelope = isPlainObject(original?.input) ? original.input : undefined;
  const change = nestedCommandInput(original);
  const receipt = original?.receipt as CommandReceipt | undefined;
  if (original?.state !== 'done' || receipt?.commandId !== token || !change) {
    throw contentNotFound(missingUndoMsg, 'undo_not_found');
  }
  const { rev: appliedRev } = writtenTextbookPage(receipt, learner, page);
  if (original.type === 'content.reviseTextbookPage' && change.id === page && change.expectedRev === appliedRev - 1) {
    const edit = Array.isArray(change.edits) && change.edits.length === 1 ? change.edits[0] : undefined;
    if (edit?.kind === 'insert_after' && typeof edit.blockId === 'string' && edit.blockId.startsWith('assist-'))
      return { appliedRev, assist: edit.blockId as string };
  }
  if (original.type === 'content.reviseTextbookPage' && envelope?.actor === 'learner' &&
      envelope.purpose === 'storage' && typeof change.proposalId === 'string') {
    return { appliedRev, adoption: await readAdoption(recorded, request, commandId(change.proposalId), change.selection) };
  }
  if (envelope?.actor !== 'companion' || change.id !== page ||
      !((original.type === 'content.createTextbookPage' && appliedRev === 1) ||
        (original.type === 'content.reviseTextbookDraft' && change.expectedRev === appliedRev - 1))) {
    throw contentNotFound(missingUndoMsg, 'undo_not_found');
  }
  return { appliedRev };
}

export async function undoTextbookReceipt(scope: TextbookUndoScope, request: UndoRequest) {
  const { read, recorded, send } = scope;
  const { learner, page, token } = request;
  const { appliedRev, adoption, assist } = await readUndoSource(recorded, request);
  const id = assist ? commandId(stableId('textbook-assist-undo', learner, page, token)) : textbookUndoId(token);
  const priorRev = appliedRev === 1 ? null : (appliedRev - 1) as Revision;
  async function sendUndo(input: Json, bindRead?: (read: ReadContext) => ReadContext) {
    const result = await send({ learner, id, type: undoTextbookCommand, actor: 'learner', purpose: 'storage', input }, bindRead);
    return { status: priorRev === null ? 'withdrawn' as const : 'reverted' as const, ref: writtenTextbookPage(result, learner, page) };
  }
  const previousUndo = await recorded(id);
  if (previousUndo) {
    const stored = nestedCommandInput(previousUndo);
    if (previousUndo.type !== undoTextbookCommand || stored?.id !== page || !isJson(stored)) {
      throw contentInvalid('教材撤回记录无效。', 'invalid_undo_record');
    }
    return sendUndo(stored);
  }
  const direct = { id: page, expectedRev: appliedRev, priorRev };
  if ((!adoption && !assist) || priorRev === null) return sendUndo(direct);
  const { rev: expectedRev } = (await read.fact(page, { mode: 'following' })).ref;
  if (!(expectedRev > appliedRev)) return sendUndo(direct);

  if (!adoption) return sendUndo({ id: page, expectedRev, priorRev, appliedRev, blockIds: [assist!] });
  const { revision, confirmedGroup } = adoption;
  const { edits } = revision;
  const blockIds = edits.map(edit => edit.blockId);
  const before = textbookPageFrom(await read.fact(page, { mode: 'pinned', rev: priorRev }));
  const saved = textbookPageFrom(await read.fact(page, { mode: 'pinned', rev: appliedRev }));
  const input = { id: page, expectedRev, priorRev, appliedRev, blockIds };
  const moveBlockIds = edits.filter(changesTextbookPosition).map(edit => edit.blockId);
  if (jsonDeepEqual(before.basis, saved.basis)) return sendUndo({ ...input, moveBlockIds });
  const groupBasis = confirmedGroup || (edits.length > 1 && !!revision.basis?.length);
  if (!groupBasis || !scope.revisionCommands) throw contentConflict('教材差异的依据已合入后续版本。', 'group_basis_merged');
  const bindRead = bindGroupUndoJournal({
    learner, id: page, expectedRev, appliedRev, blockIds, ...(confirmedGroup ? {} : { revision }),
  }, { recorded, revisionCommands: scope.revisionCommands.bind(scope) });
  return sendUndo({ ...input, pruneGroupBasis: true, moveBlockIds }, bindRead);
}
