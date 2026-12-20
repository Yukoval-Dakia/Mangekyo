import {
  assertUnburned, commandId, effectBudgetUsage, factId, isRecord, listEffectRows, listFactIds,
  listFactsStatus, listTombstonedIds, manifestFactInputs, parseManifest, readAvailable, readCommandsLog,
  readFactOrigin, readProposalById, readRecordedCommand, readSlotDerivations, stableId,
  type CommandReceipt, type Db, type FactId, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  isTargetedActionValue, targetedAction, targetedActionType,
} from '@mangekyo/module-activity/views/targeted-action-values';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { isUlid, optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import {
  conceptLivingSlotType, textbookLivingSlotType,
} from '@mangekyo/module-content/views/graph-evolution';
import { questionMetaType } from '@mangekyo/module-content/views/question-state';
import type { WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import { RequestError } from '../core/endpoint-kit.ts';
import { slotType, storageRead, studioHost, textbookUndoId } from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';

export type ReconciliationDimension = Readonly<{
  count: number;
  ids: readonly string[];
}>;

export type CompanionReconciliation = Readonly<{
  turnIds: readonly string[];
  dimensions: Readonly<{
    candidates: ReconciliationDimension;
    read: ReconciliationDimension;
    used: ReconciliationDimension;
    proposed: ReconciliationDimension;
    accepted: ReconciliationDimension;
    undone: ReconciliationDimension;
  }>;
  usage: Readonly<{
    modelCalls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    settledMicros: number;
    heldMicros: number;
  }>;
  writes: Readonly<{
    actionFactWrites: number;
    undoFactWrites: number;
    totalFactWrites: number;
    livingSlotRefreshes: number;
    commands: readonly Readonly<{ id: string; type: string; state: string; wroteCount: number }>[];
  }>;
}>;

const LIVING_SLOT_TYPES = [conceptLivingSlotType, textbookLivingSlotType, questionMetaType] as const;
const READ_EFFECT_LABELS = new Set([
  'local:open_learning', 'local:read_workspace', 'local:learning-python-v1',
  'local:read_learner_radar', 'local:learning-memory', 'local:agent-context',
]);

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return optionalRecord(tryOr(() => JSON.parse(raw)));
}

function tokenVal(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function addId(target: Set<string>, raw: unknown, exclude: ReadonlySet<string>) {
  if (typeof raw === 'string' && isUlid(raw) && !exclude.has(raw)) target.add(raw);
}

function collectIdsFromArray(
  target: Set<string>,
  items: unknown,
  exclude: ReadonlySet<string>,
  field = 'id',
) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    const rec = optionalRecord(item);
    if (rec) addId(target, rec[field], exclude);
  }
}

function extractWriteProposal(write: WorkspaceWriteReceipt): { id: string; kind: 'proposal' | 'targeted' } | undefined {
  if (write.targeted?.status === 'candidate') return { id: write.id, kind: 'targeted' };
  const nested = [write.page, write.question, write.relation, write.activity, write.takeaway];
  for (const entry of nested) {
    if (entry && entry.status === 'proposed' && typeof entry.proposalId === 'string') {
      return { id: entry.proposalId, kind: 'proposal' };
    }
  }
  return undefined;
}

function extractWriteUndo(write: WorkspaceWriteReceipt): { token: string; kind: 'cmd' | 'edge' | 'page' } | undefined {
  if (write.page?.status === 'saved') return { token: write.page.undo_token, kind: 'page' };
  if (write.relation?.status === 'saved') return { token: write.relation.undo_token, kind: 'edge' };
  if (write.activity?.status === 'saved') return { token: write.activity.undo_token, kind: 'cmd' };
  if (write.takeaway?.status === 'saved') return { token: write.takeaway.undo_token, kind: 'cmd' };
  if (write.targeted?.status === 'candidate') return { token: write.targeted.undo_token, kind: 'cmd' };
  if (write.observation?.status === 'saved') return { token: write.observation.undo_token, kind: 'cmd' };
  if (write.memory?.status === 'saved') return { token: write.memory.undo_token, kind: 'cmd' };
  if (write.question?.status === 'saved') return { token: write.question.undo_token, kind: 'cmd' };
  return undefined;
}

function toDim(ids: Iterable<string>): ReconciliationDimension {
  const sorted = [...new Set(ids)].sort();
  return { count: sorted.length, ids: sorted };
}

async function filterVisibleIds(
  tx: ReadTransaction,
  ids: ReadonlySet<string>,
  held: ReadonlySet<string>,
): Promise<string[]> {
  if (!ids.size) return [];
  const list = [...ids];
  const [tombstoned, statuses] = await Promise.all([
    listTombstonedIds(tx, 'fact', list),
    listFactsStatus(tx, list),
  ]);
  const retracted = new Set<string>(statuses.filter(s => s.retractedRev !== null).map(s => s.id));
  return list.filter(id => !held.has(id) && !tombstoned.has(id) && !retracted.has(id));
}

async function collectReconciliationInTx(
  tx: ReadTransaction,
  input: Readonly<{
    turnIds: readonly string[];
    afterTick?: Tick;
    filterPrivate?: boolean;
  }>,
): Promise<CompanionReconciliation> {
  const turnSet = new Set(input.turnIds.filter(isUlid));
  const turnIds = [...turnSet];
  const held = input.filterPrivate ? await listMemoryHolds(tx) : new Set<string>();

  const candidates = new Set<string>();
  const read = new Set<string>();
  const used = new Set<string>();
  const proposedProposals = new Set<string>();
  const proposedTargeted = new Set<string>();
  const undoChecks: { token: string; kind: 'cmd' | 'edge' | 'page' }[] = [];

  let modelCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;

  for (const turnId of turnIds) {
    const effects = await listEffectRows(tx, { ownerKind: 'session', ownerId: turnId });
    for (const eff of effects) {
      const res = parseJsonObject(eff.result);
      if (eff.label === 'teaching-model' && eff.state === 'done') {
        modelCalls += 1;
        const u = optionalRecord(res?.usage);
        const pt = tokenVal(u?.promptTokens ?? u?.prompt_tokens ?? u?.input_tokens) ?? 0;
        const ct = tokenVal(u?.completionTokens ?? u?.completion_tokens ?? u?.output_tokens) ?? 0;
        const tt = tokenVal(u?.totalTokens ?? u?.total_tokens) ?? (pt + ct);
        promptTokens += pt;
        completionTokens += ct;
        totalTokens += tt;
        continue;
      }
      if (eff.label === 'local:search_workspace' && res) {
        collectIdsFromArray(candidates, res.witnesses, turnSet);
        const inner = parseJsonObject(res.text);
        collectIdsFromArray(candidates, inner?.results, turnSet);
        collectIdsFromArray(candidates, inner?.edges, turnSet);
        collectIdsFromArray(candidates, inner?.namedPages, turnSet);
        continue;
      }
      if (READ_EFFECT_LABELS.has(eff.label) && res) {
        collectIdsFromArray(read, res.witnesses, turnSet);
        collectIdsFromArray(read, res.refs, turnSet);
        const inner = parseJsonObject(res.text);
        if (inner) {
          addId(read, inner.id, turnSet);
          collectIdsFromArray(read, inner.items, turnSet);
        }
      }
    }

    const [fbRow] = await readSlotDerivations(tx, {
      slotTypes: [slotType],
      slotKey: turnId,
      isShadow: false,
      lifecycles: ['effective', 'superseded', 'stale'],
      limit: 1,
    });
    if (!fbRow || fbRow.effectiveTick === null) continue;
    const rawVal = optionalRecord(fbRow.value);
    const val = rawVal?.kind === 'value' && optionalRecord(rawVal.value) ? optionalRecord(rawVal.value) : rawVal;
    if (val) {
      collectIdsFromArray(used, val.workspaceBasis, turnSet);
      collectIdsFromArray(used, val.reads, turnSet);
      const writes = Array.isArray(val.writes) ? (val.writes as WorkspaceWriteReceipt[]) : [];
      for (const write of writes) {
        const prop = extractWriteProposal(write);
        if (prop) {
          if (prop.kind === 'targeted') {
            proposedTargeted.add(prop.id);
            addId(candidates, prop.id, turnSet);
          } else {
            proposedProposals.add(prop.id);
          }
        }
        const undo = extractWriteUndo(write);
        if (undo) undoChecks.push(undo);
      }
    }
    const manifest = tryOr(() => parseManifest(fbRow.manifest));
    if (manifest) {
      const factInputs = await manifestFactInputs(tx, manifest.inputs);
      for (const item of factInputs) addId(used, item.id, turnSet);
    }
  }

  const accepted = new Set<string>();
  for (const pid of proposedProposals) {
    if (!isUlid(pid)) continue;
    const row = await readProposalById(tx, commandId(pid));
    if (row?.state === 'confirmed') accepted.add(pid);
  }
  for (const cid of proposedTargeted) {
    if (!isUlid(cid)) continue;
    const snap = await readAvailable(() => storageRead(tx).fact(factId(cid), { mode: 'following' }));
    if (snap && snap.type === targetedActionType && isTargetedActionValue(snap.value)) {
      if (targetedAction(snap.value).stage === 'issued') accepted.add(cid);
    }
  }

  const undone = new Set<string>();
  for (const check of undoChecks) {
    if (!isUlid(check.token)) continue;
    if (check.kind === 'cmd') {
      const rec = await readRecordedCommand(tx, commandId(check.token));
      if (rec?.state === 'undone') undone.add(check.token);
    } else if (check.kind === 'edge') {
      const rec = await readRecordedCommand(tx, commandId(stableId('withdraw-knowledge-edge', check.token)));
      if (rec?.state === 'done') undone.add(check.token);
    } else {
      const rec = await readRecordedCommand(tx, textbookUndoId(check.token));
      if (rec?.state === 'done') undone.add(check.token);
    }
  }

  let effectiveAfterTick = input.afterTick;
  if (effectiveAfterTick === undefined && turnIds.length) {
    let minTick: bigint | undefined;
    for (const id of turnIds) {
      const origin = await readFactOrigin(tx, factId(id));
      if (!origin) continue;
      const t = BigInt(origin.tick);
      if (minTick === undefined || t < minTick) minTick = t;
    }
    if (minTick !== undefined) {
      effectiveAfterTick = (minTick > 0n ? String(minTick - 1n) : '0') as Tick;
    }
  }

  let actionFactWrites = 0;
  let undoFactWrites = 0;
  const commands: { id: string; type: string; state: string; wroteCount: number }[] = [];
  if (effectiveAfterTick !== undefined) {
    const sinceTick = String(BigInt(effectiveAfterTick) + 1n) as Tick;
    const cmdRows = await readCommandsLog(tx, {
      sinceTick,
      states: ['done', 'undone'],
      order: 'tick_asc',
      limit: 256,
    });
    for (const row of cmdRows) {
      if (row.type === 'activity.submitTurn') continue;
      const receipt = optionalRecord(row.receipt) as CommandReceipt | undefined;
      const wroteCount = Array.isArray(receipt?.wrote) ? receipt.wrote.length : 0;
      if (row.type === 'kernel.undoCommand') {
        undoFactWrites += wroteCount;
        const out = optionalRecord(receipt?.output);
        if (typeof out?.undoneCommandId === 'string') undone.add(out.undoneCommandId);
      } else {
        actionFactWrites += wroteCount;
      }
      commands.push({ id: row.id, type: row.type, state: row.state, wroteCount });
    }
  }

  const livingDerivations = effectiveAfterTick !== undefined
    ? await readSlotDerivations(tx, {
        slotTypes: LIVING_SLOT_TYPES,
        lifecycles: ['effective'],
        onlyLive: true,
        afterEffectiveTick: effectiveAfterTick,
        limit: 64,
      })
    : [];

  const budget = await effectBudgetUsage(tx);
  const visibleCandidates = input.filterPrivate ? await filterVisibleIds(tx, candidates, held) : [...candidates];
  const visibleRead = input.filterPrivate ? await filterVisibleIds(tx, read, held) : [...read];
  const visibleUsed = input.filterPrivate ? await filterVisibleIds(tx, used, held) : [...used];
  const allProposed = new Set([...proposedProposals, ...proposedTargeted]);

  return {
    turnIds,
    dimensions: {
      candidates: toDim(visibleCandidates),
      read: toDim(visibleRead),
      used: toDim(visibleUsed),
      proposed: toDim(allProposed),
      accepted: toDim(accepted),
      undone: toDim(undone),
    },
    usage: {
      modelCalls,
      promptTokens,
      completionTokens,
      totalTokens,
      settledMicros: Number(budget.settled),
      heldMicros: Number(budget.held),
    },
    writes: {
      actionFactWrites,
      undoFactWrites,
      totalFactWrites: actionFactWrites + undoFactWrites,
      livingSlotRefreshes: livingDerivations.length,
      commands,
    },
  };
}

export async function readCompanionReconciliation(
  db: Db,
  input: Readonly<{ turnIds: readonly string[]; afterTick?: Tick }>,
): Promise<CompanionReconciliation> {
  return studioHost(db).snapshot(tx => collectReconciliationInTx(tx, input));
}

export async function readCompanionSessionReconciliation(
  db: Db,
  sessionId: string,
): Promise<CompanionReconciliation> {
  if (!isUlid(sessionId)) throw new RequestError(400, '会话标识无效。');
  return studioHost(db).snapshot(async tx => {
    const held = await listMemoryHolds(tx);
    const rootId = factId(sessionId);
    if (held.has(rootId)) throw new RequestError(404, '找不到该会话的对账记录。');
    try {
      await assertUnburned(tx, 'fact', [rootId]);
    } catch {
      throw new RequestError(404, '找不到该会话的对账记录。');
    }
    const root = await readAvailable(() => readOwnStudyTurn(tx, sessionId));
    if (!root) throw new RequestError(404, '找不到该会话的对账记录。');
    const ids = await listFactIds(tx, {
      types: [studyTurnType],
      jsonField: ['sessionId', sessionId],
      limit: 64,
    });
    const turnIds = ids.length ? ids.filter(id => !held.has(id)) : [rootId];
    return collectReconciliationInTx(tx, { turnIds, filterPrivate: true });
  });
}
