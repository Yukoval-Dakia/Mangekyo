import {
  assertUnburned, commandId, factId, isRecord, listEffectRows, listFactIds, listFactsStatus,
  listLiveFactRows, listTombstonedIds, manifestFactInputs, parseManifest, readAvailable,
  readCommandsLog, readFactCommandBirth, readFactOrigin, readProposalById, readRecordedCommand,
  readSlotDerivations, stableId,
  type CommandReceipt, type Db, type FactId, type LiveFactRow, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import {
  isTargetedActionValue, targetedAction, targetedActionType, type TargetedAction,
} from '@mangekyo/module-activity/views/targeted-action-values';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { allowsPurpose, isUlid, optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import {
  conceptLivingSlotType, textbookLivingSlotType,
} from '@mangekyo/module-content/views/graph-evolution';
import { questionMetaType } from '@mangekyo/module-content/views/question-state';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { studyMarkType } from '@mangekyo/module-learner/views/study-mark-values';
import goalFact from '@mangekyo/module-plan/facts/goal';
import taskFact from '@mangekyo/module-plan/facts/organizer-task';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import type { WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import { RequestError } from '../core/endpoint-kit.ts';
import {
  claimUndoToken, purpose, slotType, storageRead, studioHost, textbookUndoId,
} from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { collectReferencedIds } from './action-guards.ts';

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
    settledMicros: string;
    heldMicros: string;
  }>;
  writes: Readonly<{
    actionFactWrites: number;
    undoFactWrites: number;
    totalFactWrites: number;
    livingSlotRefreshes: number;
    commands: readonly Readonly<{ id: string; type: string; state: string; wroteCount: number }>[];
  }>;
}>;

type UndoCheck = Readonly<{
  token: string;
  kind: 'cmd' | 'edge' | 'page' | 'memory';
  factId: string;
  rev: number;
}>;

type FactSnapshotMap = Readonly<{
  tombstoned: ReadonlySet<string>;
  statusById: ReadonlyMap<string, Readonly<{ id: FactId; retractedRev: number | null }>>;
  liveById: ReadonlyMap<string, LiveFactRow>;
}>;

const LIVING_SLOT_TYPES = [conceptLivingSlotType, textbookLivingSlotType, questionMetaType] as const;
const READ_EFFECT_LABELS = new Set([
  'local:open_learning', 'local:read_workspace', 'local:learning-python-v1',
  'local:read_learner_radar', 'local:learning-memory', 'local:agent-context',
]);
const STORAGE_ARTIFACT_TYPES = new Set<string>([
  taskFact.type, planRuleType, goalFact.type, organizerNoteType, targetedActionType, studyMarkType,
]);
const STORAGE_OUTPUT_COMMANDS = new Set<string>([
  'activity.saveOwnWordsTakeaway', 'companion.saveTakeawayMnemonic',
  'learner.markStudyText', 'learner.markStudyTextL1',
  'activity.organizerCreateTask', 'activity.organizerSetTaskDone', 'activity.organizerCreateNote',
  'plan.saveRule', 'plan.recordSchoolRule', 'activity.setStudyGoal', 'plan.setGoalStatus',
  'activity.prepareTargetedAction', 'activity.issueTargetedAction', 'activity.saveWorkbookPaper',
]);

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return optionalRecord(tryOr(() => JSON.parse(raw)));
}

function tokenVal(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function parseMicros(raw: string | null): bigint {
  return typeof raw === 'string' && /^-?\d+$/.test(raw) ? BigInt(raw) : 0n;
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

function extractWriteProposal(
  write: WorkspaceWriteReceipt,
): { id: string; kind: 'proposal' | 'targeted'; factId: string } | undefined {
  if (write.targeted?.status === 'candidate') {
    return { id: write.id, kind: 'targeted', factId: write.id };
  }
  const nested = [write.page, write.question, write.relation, write.activity, write.takeaway];
  for (const entry of nested) {
    if (entry && entry.status === 'proposed' && typeof entry.proposalId === 'string') {
      return { id: entry.proposalId, kind: 'proposal', factId: write.id };
    }
  }
  return undefined;
}

function extractWriteUndo(write: WorkspaceWriteReceipt): UndoCheck | undefined {
  const base = { factId: write.id, rev: write.rev };
  if (write.page?.status === 'saved') return { ...base, token: write.page.undo_token, kind: 'page' };
  if (write.relation?.status === 'saved') return { ...base, token: write.relation.undo_token, kind: 'edge' };
  if (write.memory?.status === 'saved') return { ...base, token: write.memory.undo_token, kind: 'memory' };
  if (write.activity?.status === 'saved') return { ...base, token: write.activity.undo_token, kind: 'cmd' };
  if (write.takeaway?.status === 'saved') return { ...base, token: write.takeaway.undo_token, kind: 'cmd' };
  if (write.targeted?.status === 'candidate') return { ...base, token: write.targeted.undo_token, kind: 'cmd' };
  if (write.observation?.status === 'saved') return { ...base, token: write.observation.undo_token, kind: 'cmd' };
  if (write.question?.status === 'saved') return { ...base, token: write.question.undo_token, kind: 'cmd' };
  return undefined;
}

function toDim(ids: Iterable<string>): ReconciliationDimension {
  const sorted = [...new Set(ids)].sort();
  return { count: sorted.length, ids: sorted };
}

function isTurnOnlyRow(row: Pick<LiveFactRow, 'data' | 'purpose'>): boolean {
  return optionalRecord(row.data)?.turnOnly === true ||
    row.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));
}

function isRowIsolated(row: Pick<LiveFactRow, 'type' | 'data' | 'purpose'>): boolean {
  return isTurnOnlyRow(row) ||
    isCuriosityIsolated({ type: row.type, value: row.data, purpose: row.purpose });
}

function isTeachingLiveRow(row: LiveFactRow | undefined, held: ReadonlySet<string>): boolean {
  return Boolean(row && !held.has(row.id) && allowsPurpose(row.purpose, purpose) && !isRowIsolated(row));
}

function targetedActionBasisIds(action: TargetedAction): string[] {
  return [...new Set<string>([
    action.anchor.paperId,
    action.anchor.attemptId,
    action.anchor.surface.id,
    ...(action.anchor.sourceQuestionRef ? [action.anchor.sourceQuestionRef.id] : []),
    ...action.anchor.conceptIds,
    ...(action.items ?? []).flatMap(item => [item.questionId, ...(item.edgeId ? [item.edgeId] : [])]),
    ...(action.classroomDraft?.conceptIds ?? []),
    ...(action.classroomDraft?.currentObject ? [action.classroomDraft.currentObject.id] : []),
    ...action.basis.map(b => b.id),
  ])];
}

function targetedActionIssuanceIds(action: TargetedAction): string[] {
  if (!action.issuance) return [];
  return action.issuance.kind === 'paper'
    ? [action.issuance.paperId]
    : [action.issuance.classroomId, action.issuance.sessionId];
}

async function loadFactSnapshotMap(
  tx: ReadTransaction,
  ids: Iterable<string>,
): Promise<FactSnapshotMap> {
  const list = [...new Set([...ids].filter(isUlid))];
  if (!list.length) {
    return { tombstoned: new Set(), statusById: new Map(), liveById: new Map() };
  }
  const [tombstoned, statuses, liveRows] = await Promise.all([
    listTombstonedIds(tx, 'fact', list),
    listFactsStatus(tx, list),
    listLiveFactRows(tx, { ids: list }),
  ]);
  return {
    tombstoned,
    statusById: new Map(statuses.map(s => [s.id as string, s])),
    liveById: new Map(liveRows.map(r => [r.id as string, r])),
  };
}

function refsAreVisible(
  refIds: Iterable<string>,
  snaps: FactSnapshotMap,
  held: ReadonlySet<string>,
  options: Readonly<{
    allowRetractedIds?: ReadonlySet<string>;
    allowStorageIds?: ReadonlySet<string>;
  }> = {},
): boolean {
  for (const id of refIds) {
    if (held.has(id) || snaps.tombstoned.has(id)) return false;
    const status = snaps.statusById.get(id);
    if (!status) continue;
    if (status.retractedRev !== null) {
      if (!options.allowRetractedIds?.has(id)) return false;
      continue;
    }
    const live = snaps.liveById.get(id);
    if (!live || isRowIsolated(live)) return false;
    const isStorageArtifact = STORAGE_ARTIFACT_TYPES.has(live.type) ||
      Boolean(options.allowStorageIds?.has(id));
    if (!isStorageArtifact && !allowsPurpose(live.purpose, purpose)) return false;
  }
  return true;
}

async function filterVisibleIds(
  tx: ReadTransaction,
  ids: ReadonlySet<string>,
  held: ReadonlySet<string>,
): Promise<string[]> {
  if (!ids.size) return [];
  const list = [...ids].filter(id => isUlid(id) && !held.has(id));
  if (!list.length) return [];
  const rows = await listLiveFactRows(tx, { ids: list });
  const byId = new Map(rows.map(r => [r.id as string, r]));
  const targetedDepIds = new Set<string>();
  const targetedById = new Map<string, TargetedAction>();
  for (const id of list) {
    const row = byId.get(id);
    if (!row || isRowIsolated(row)) continue;
    if (row.type === targetedActionType && isTargetedActionValue(row.data)) {
      const action = targetedAction(row.data);
      targetedById.set(id, action);
      for (const dep of targetedActionBasisIds(action)) targetedDepIds.add(dep);
      for (const iss of targetedActionIssuanceIds(action)) targetedDepIds.add(iss);
    }
  }
  const depRows = targetedDepIds.size
    ? new Map((await listLiveFactRows(tx, { ids: [...targetedDepIds] })).map(r => [r.id as string, r]))
    : new Map<string, LiveFactRow>();

  const visible: string[] = [];
  for (const id of list) {
    const row = byId.get(id);
    if (!row || isRowIsolated(row)) continue;
    const action = targetedById.get(id);
    if (action) {
      const basisOk = targetedActionBasisIds(action).every(dep => isTeachingLiveRow(depRows.get(dep), held));
      const issuanceOk = targetedActionIssuanceIds(action).every(iss => {
        const issRow = depRows.get(iss);
        return Boolean(issRow && !held.has(iss) && !isRowIsolated(issRow));
      });
      if (basisOk && issuanceOk) visible.push(id);
      continue;
    }
    if (allowsPurpose(row.purpose, purpose)) visible.push(id);
  }
  return visible;
}

function wroteFactIds(receipt: CommandReceipt | undefined, revFilter?: number): string[] {
  if (!Array.isArray(receipt?.wrote)) return [];
  const ids: string[] = [];
  for (const w of receipt.wrote) {
    if (typeof w?.id === 'string' && isUlid(w.id) && (revFilter === undefined || w.rev === revFilter)) {
      ids.push(w.id);
    }
  }
  return ids;
}

function innerCommandInput(rawInput: unknown): Record<string, unknown> | undefined {
  const outer = optionalRecord(rawInput);
  return optionalRecord(outer?.input) ?? outer;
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
  const filterPrivate = Boolean(input.filterPrivate);
  const held = filterPrivate ? await listMemoryHolds(tx) : new Set<string>();

  const candidates = new Set<string>();
  const read = new Set<string>();
  const used = new Set<string>();
  const proposedProposals = new Set<string>();
  const proposalFactHints = new Map<string, string>();
  const proposedTargeted = new Set<string>();
  const undoChecks: UndoCheck[] = [];

  let modelCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let settledMicros = 0n;
  let heldMicros = 0n;

  for (const turnId of turnIds) {
    const effects = await listEffectRows(tx, { ownerKind: 'session', ownerId: turnId });
    for (const eff of effects) {
      if (eff.actualUsdMicros !== null) {
        settledMicros += parseMicros(eff.actualUsdMicros);
      } else if (eff.reservedUsdMicros !== null) {
        heldMicros += parseMicros(eff.reservedUsdMicros);
      }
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
    const val = rawVal?.kind === 'value' && optionalRecord(rawVal.value)
      ? optionalRecord(rawVal.value) : rawVal;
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
            if (isUlid(prop.factId)) proposalFactHints.set(prop.id, prop.factId);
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

  const proposalRows = new Map<string, Awaited<ReturnType<typeof readProposalById>>>();
  const proposalRefIds = new Map<string, Set<string>>();
  const allProposalRefs = new Set<string>();
  for (const pid of proposedProposals) {
    if (!isUlid(pid)) continue;
    const row = await readProposalById(tx, commandId(pid));
    proposalRows.set(pid, row);
    if (!row) continue;
    const refs = collectReferencedIds(row.input);
    const hint = proposalFactHints.get(pid);
    if (hint) refs.add(hint);
    refs.delete(pid);
    proposalRefIds.set(pid, refs);
    for (const id of refs) allProposalRefs.add(id);
  }
  const proposalSnaps = filterPrivate
    ? await loadFactSnapshotMap(tx, allProposalRefs)
    : { tombstoned: new Set<string>(), statusById: new Map(), liveById: new Map() };

  const visibleProposals = new Set<string>();
  const accepted = new Set<string>();
  for (const pid of proposedProposals) {
    const row = proposalRows.get(pid);
    if (!row) continue;
    if (filterPrivate) {
      const ownOutputIds = new Set<string>();
      const rec = optionalRecord(row.input);
      if (STORAGE_OUTPUT_COMMANDS.has(row.type) && typeof rec?.id === 'string' && isUlid(rec.id)) {
        ownOutputIds.add(rec.id);
      }
      const refs = proposalRefIds.get(pid) ?? new Set<string>();
      if (!refsAreVisible(refs, proposalSnaps, held, { allowStorageIds: ownOutputIds })) continue;
    }
    visibleProposals.add(pid);
    if (row.state === 'confirmed') accepted.add(pid);
  }

  const visibleTargetedList = filterPrivate
    ? await filterVisibleIds(tx, proposedTargeted, held)
    : [...proposedTargeted].filter(isUlid);
  const visibleTargeted = new Set(visibleTargetedList);
  const ownedIssuedIds = new Set<string>();
  for (const cid of visibleTargeted) {
    if (held.has(cid)) continue;
    const snap = await readAvailable(() => storageRead(tx).fact(factId(cid), { mode: 'following' }));
    if (!snap || snap.type !== targetedActionType || !isTargetedActionValue(snap.value)) continue;
    if (filterPrivate && isRowIsolated({ type: snap.type, data: snap.value, purpose: snap.purpose })) continue;
    const action = targetedAction(snap.value);
    for (const issId of targetedActionIssuanceIds(action)) ownedIssuedIds.add(issId);
    if (action.stage === 'issued') accepted.add(cid);
  }

  const ownedCommandIds = new Set<string>();
  const ownedUndoCommandIds = new Set<string>();
  const undoTokenByUndoCmdId = new Map<string, string>();
  const undoOriginByToken = new Map<string, Readonly<{
    commandId?: string;
    commandType?: string;
    input?: unknown;
    receipt?: CommandReceipt;
    factId?: string;
    rev?: number;
  }>>();
  const rawUndone = new Set<string>();

  for (const check of undoChecks) {
    if (!isUlid(check.token)) continue;
    if (check.kind === 'cmd') {
      ownedCommandIds.add(check.token);
      const rec = await readRecordedCommand(tx, commandId(check.token));
      const receipt = optionalRecord(rec?.receipt) as CommandReceipt | undefined;
      undoOriginByToken.set(check.token, {
        commandId: check.token,
        ...(rec ? { commandType: rec.type, input: rec.input } : {}),
        ...(receipt ? { receipt } : {}),
        factId: check.factId,
        rev: check.rev,
      });
      if (rec?.state === 'undone') rawUndone.add(check.token);
    } else if (check.kind === 'edge') {
      ownedCommandIds.add(check.token);
      const undoCmdId = commandId(stableId('withdraw-knowledge-edge', check.token));
      ownedUndoCommandIds.add(undoCmdId);
      undoTokenByUndoCmdId.set(undoCmdId, check.token);
      const [origRec, undoRec] = await Promise.all([
        readRecordedCommand(tx, commandId(check.token)),
        readRecordedCommand(tx, undoCmdId),
      ]);
      const receipt = optionalRecord(origRec?.receipt) as CommandReceipt | undefined;
      undoOriginByToken.set(check.token, {
        commandId: check.token,
        ...(origRec ? { commandType: origRec.type, input: origRec.input } : {}),
        ...(receipt ? { receipt } : {}),
        factId: check.factId,
        rev: check.rev,
      });
      if (undoRec?.state === 'done' || origRec?.state === 'undone') rawUndone.add(check.token);
    } else if (check.kind === 'page') {
      ownedCommandIds.add(check.token);
      const undoCmdId = textbookUndoId(check.token);
      ownedUndoCommandIds.add(undoCmdId);
      undoTokenByUndoCmdId.set(undoCmdId, check.token);
      const [origRec, undoRec] = await Promise.all([
        readRecordedCommand(tx, commandId(check.token)),
        readRecordedCommand(tx, undoCmdId),
      ]);
      const receipt = optionalRecord(origRec?.receipt) as CommandReceipt | undefined;
      undoOriginByToken.set(check.token, {
        commandId: check.token,
        ...(origRec ? { commandType: origRec.type, input: origRec.input } : {}),
        ...(receipt ? { receipt } : {}),
        factId: check.factId,
        rev: check.rev,
      });
      if (undoRec?.state === 'done' || origRec?.state === 'undone') rawUndone.add(check.token);
    } else {
      const undoCmdId = commandId(stableId('undo-memory-command', check.token));
      ownedUndoCommandIds.add(undoCmdId);
      undoTokenByUndoCmdId.set(undoCmdId, check.token);
      const [birth, undoRec] = await Promise.all([
        isUlid(check.factId)
          ? readFactCommandBirth(tx, factId(check.factId), { rev: check.rev })
          : Promise.resolve(undefined),
        readRecordedCommand(tx, undoCmdId),
      ]);
      const birthMatches = birth && (
        claimUndoToken(birth.commandId, check.factId) === check.token ||
        optionalRecord(birth.data)?.undo_token === check.token
      );
      const birthRec = birthMatches ? await readRecordedCommand(tx, birth.commandId) : undefined;
      if (birthMatches) ownedCommandIds.add(birth.commandId);
      const receipt = optionalRecord(birthRec?.receipt) as CommandReceipt | undefined;
      undoOriginByToken.set(check.token, {
        ...(birthMatches ? { commandId: birth.commandId, commandType: birth.commandType } : {}),
        ...(birthRec ? { input: birthRec.input } : {}),
        ...(receipt ? { receipt } : {}),
        factId: check.factId,
        rev: check.rev,
      });
      if (undoRec?.state === 'done' || birthRec?.state === 'undone') rawUndone.add(check.token);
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
  const sessionExecutedCommandIds = new Set<string>(ownedCommandIds);
  const matchedCommands: {
    row: Awaited<ReturnType<typeof readCommandsLog>>[number];
    receipt: CommandReceipt | undefined;
    isUndo: boolean;
    undoneCommandId?: string;
    refIds: Set<string>;
    createdIds: Set<string>;
    allowStorageIds: Set<string>;
  }[] = [];

  if (effectiveAfterTick !== undefined) {
    const sinceTick = String(BigInt(effectiveAfterTick) + 1n) as Tick;
    const cmdRows = await readCommandsLog(tx, {
      sinceTick,
      states: ['done', 'undone'],
      order: 'tick_asc',
      limit: 256,
    });
    const executedMeta = new Map<string, Readonly<{
      createdIds: ReadonlySet<string>;
      refIds: ReadonlySet<string>;
      allowStorageIds: ReadonlySet<string>;
    }>>();

    for (const row of cmdRows) {
      if (row.type === 'activity.submitTurn') continue;
      const receipt = optionalRecord(row.receipt) as CommandReceipt | undefined;
      const inner = innerCommandInput(row.input);
      const out = optionalRecord(receipt?.output);

      if (row.type === 'kernel.undoCommand') {
        const targetCmd = typeof out?.undoneCommandId === 'string' ? out.undoneCommandId : undefined;
        if (!targetCmd || !sessionExecutedCommandIds.has(targetCmd)) continue;
        const priorMeta = executedMeta.get(targetCmd);
        const orig = undoOriginByToken.get(targetCmd);
        const refIds = new Set<string>([
          ...wroteFactIds(receipt),
          ...(priorMeta?.refIds ?? [
            ...collectReferencedIds(orig?.input),
            ...wroteFactIds(orig?.receipt),
            ...(orig?.factId && isUlid(orig.factId) ? [orig.factId] : []),
          ]),
        ]);
        refIds.delete(targetCmd);
        const createdIds = new Set<string>(priorMeta?.createdIds ?? [
          ...wroteFactIds(orig?.receipt, 1),
          ...(orig?.factId && isUlid(orig.factId) && orig.rev === 1 ? [orig.factId] : []),
        ]);
        const allowStorageIds = new Set<string>(priorMeta?.allowStorageIds ?? (
          orig?.commandType && STORAGE_OUTPUT_COMMANDS.has(orig.commandType)
            ? [...wroteFactIds(orig.receipt), ...(orig.factId && isUlid(orig.factId) ? [orig.factId] : [])]
            : []
        ));
        matchedCommands.push({
          row, receipt, isUndo: true, undoneCommandId: targetCmd, refIds, createdIds, allowStorageIds,
        });
        continue;
      }

      if (ownedUndoCommandIds.has(row.id)) {
        const token = undoTokenByUndoCmdId.get(row.id);
        const orig = token ? undoOriginByToken.get(token) : undefined;
        const refIds = new Set<string>([
          ...collectReferencedIds(row.input),
          ...wroteFactIds(receipt),
          ...collectReferencedIds(orig?.input),
          ...wroteFactIds(orig?.receipt),
          ...(orig?.factId && isUlid(orig.factId) ? [orig.factId] : []),
        ]);
        refIds.delete(row.id);
        if (token) refIds.delete(token);
        if (orig?.commandId) refIds.delete(orig.commandId);
        const createdIds = new Set<string>([
          ...wroteFactIds(receipt),
          ...wroteFactIds(orig?.receipt, 1),
          ...(orig?.factId && isUlid(orig.factId) && orig.rev === 1 ? [orig.factId] : []),
        ]);
        const allowStorageIds = new Set<string>(
          orig?.commandType && STORAGE_OUTPUT_COMMANDS.has(orig.commandType)
            ? [...createdIds]
            : [],
        );
        matchedCommands.push({
          row, receipt, isUndo: true, refIds, createdIds, allowStorageIds,
        });
        continue;
      }

      const proposalId = (typeof out?.proposalId === 'string' && out.proposalId) ||
        (typeof inner?.proposalId === 'string' && inner.proposalId) || undefined;
      const isOwnedProposal = Boolean(proposalId && visibleProposals.has(proposalId));
      const isTurnCommand = (typeof inner?.turnId === 'string' && turnSet.has(inner.turnId)) ||
        (typeof inner?.sessionId === 'string' && turnSet.has(inner.sessionId));
      const isTargetedIssuance =
        (row.type === 'activity.issueTargetedAction' &&
          typeof inner?.id === 'string' && visibleTargeted.has(inner.id)) ||
        ((row.type === 'activity.saveWorkbookPaper' || row.type === 'activity.writeClassroom') &&
          typeof inner?.id === 'string' && ownedIssuedIds.has(inner.id));
      const isDirectOwned = ownedCommandIds.has(row.id);

      if (!isDirectOwned && !isOwnedProposal && !isTurnCommand && !isTargetedIssuance) continue;

      sessionExecutedCommandIds.add(row.id);
      const refIds = new Set<string>([
        ...collectReferencedIds(row.input),
        ...wroteFactIds(receipt),
      ]);
      if (proposalId) {
        refIds.delete(proposalId);
        for (const pRef of proposalRefIds.get(proposalId) ?? []) refIds.add(pRef);
      }
      refIds.delete(row.id);
      const createdIds = new Set<string>(wroteFactIds(receipt, 1));
      const allowStorageIds = new Set<string>([
        ...(STORAGE_OUTPUT_COMMANDS.has(row.type) ? wroteFactIds(receipt) : []),
        ...(isTargetedIssuance ? ownedIssuedIds : []),
      ]);
      executedMeta.set(row.id, { createdIds, refIds, allowStorageIds });
      matchedCommands.push({
        row, receipt, isUndo: false, refIds, createdIds, allowStorageIds,
      });
    }
  }

  const allCmdAndUndoRefs = new Set<string>();
  for (const item of matchedCommands) {
    for (const id of item.refIds) allCmdAndUndoRefs.add(id);
  }
  const undoTokenRefs = new Map<string, Readonly<{
    refs: Set<string>;
    createdIds: Set<string>;
    allowStorageIds: Set<string>;
  }>>();
  for (const token of rawUndone) {
    const meta = undoOriginByToken.get(token);
    const refs = new Set<string>([
      ...collectReferencedIds(meta?.input),
      ...wroteFactIds(meta?.receipt),
      ...(meta?.factId && isUlid(meta.factId) ? [meta.factId] : []),
    ]);
    refs.delete(token);
    if (meta?.commandId) refs.delete(meta.commandId);
    const createdIds = new Set<string>([
      ...wroteFactIds(meta?.receipt, 1),
      ...(meta?.factId && isUlid(meta.factId) && meta.rev === 1 ? [meta.factId] : []),
    ]);
    const allowStorageIds = new Set<string>(
      meta?.commandType && STORAGE_OUTPUT_COMMANDS.has(meta.commandType)
        ? [...wroteFactIds(meta.receipt), ...(meta.factId && isUlid(meta.factId) ? [meta.factId] : [])]
        : [],
    );
    undoTokenRefs.set(token, { refs, createdIds, allowStorageIds });
    for (const id of refs) allCmdAndUndoRefs.add(id);
  }

  const cmdSnaps = filterPrivate
    ? await loadFactSnapshotMap(tx, allCmdAndUndoRefs)
    : { tombstoned: new Set<string>(), statusById: new Map(), liveById: new Map() };

  const visibleUndone = new Set<string>();
  for (const token of rawUndone) {
    if (filterPrivate) {
      const info = undoTokenRefs.get(token);
      if (info && !refsAreVisible(info.refs, cmdSnaps, held, {
        allowRetractedIds: info.createdIds,
        allowStorageIds: info.allowStorageIds,
      })) {
        continue;
      }
    }
    visibleUndone.add(token);
  }

  for (const item of matchedCommands) {
    if (filterPrivate && !refsAreVisible(item.refIds, cmdSnaps, held, {
      ...(item.row.state === 'undone' || item.isUndo ? { allowRetractedIds: item.createdIds } : {}),
      allowStorageIds: item.allowStorageIds,
    })) {
      continue;
    }
    const wroteCount = Array.isArray(item.receipt?.wrote) ? item.receipt.wrote.length : 0;
    if (item.isUndo) {
      undoFactWrites += wroteCount;
      if (item.undoneCommandId) visibleUndone.add(item.undoneCommandId);
    } else {
      actionFactWrites += wroteCount;
    }
    commands.push({ id: item.row.id, type: item.row.type, state: item.row.state, wroteCount });
  }

  const rawLiving = effectiveAfterTick !== undefined
    ? await readSlotDerivations(tx, {
        slotTypes: LIVING_SLOT_TYPES,
        lifecycles: ['effective'],
        onlyLive: true,
        afterEffectiveTick: effectiveAfterTick,
        limit: 64,
      })
    : [];
  const sessionLiving = rawLiving.filter(row => {
    const trigTurn = optionalRecord(row.scopeKeys)?.turnId;
    return typeof trigTurn === 'string' && turnSet.has(trigTurn);
  });
  let livingSlotRefreshes = sessionLiving.length;
  if (filterPrivate && sessionLiving.length) {
    const livingRefSets = new Map<string, Set<string>>();
    const allLivingRefs = new Set<string>();
    for (const row of sessionLiving) {
      const refs = new Set<string>();
      const targetId = row.slotKey.split(':')[0];
      if (targetId && isUlid(targetId)) refs.add(targetId);
      const manifest = tryOr(() => parseManifest(row.manifest));
      if (manifest) {
        const inputs = await manifestFactInputs(tx, manifest.inputs);
        for (const item of inputs) refs.add(item.id);
      }
      livingRefSets.set(row.id, refs);
      for (const id of refs) allLivingRefs.add(id);
    }
    const livingLive = new Map(
      (await listLiveFactRows(tx, { ids: [...allLivingRefs] })).map(r => [r.id as string, r]),
    );
    livingSlotRefreshes = sessionLiving.filter(row => {
      const refs = livingRefSets.get(row.id);
      if (!refs || !refs.size) return false;
      return [...refs].every(id => isTeachingLiveRow(livingLive.get(id), held));
    }).length;
  }

  const visibleCandidates = filterPrivate ? await filterVisibleIds(tx, candidates, held) : [...candidates];
  const visibleRead = filterPrivate ? await filterVisibleIds(tx, read, held) : [...read];
  const visibleUsed = filterPrivate ? await filterVisibleIds(tx, used, held) : [...used];
  const allProposed = new Set([...visibleProposals, ...visibleTargeted]);

  return {
    turnIds,
    dimensions: {
      candidates: toDim(visibleCandidates),
      read: toDim(visibleRead),
      used: toDim(visibleUsed),
      proposed: toDim(allProposed),
      accepted: toDim(accepted),
      undone: toDim(visibleUndone),
    },
    usage: {
      modelCalls,
      promptTokens,
      completionTokens,
      totalTokens,
      settledMicros: settledMicros.toString(),
      heldMicros: heldMicros.toString(),
    },
    writes: {
      actionFactWrites,
      undoFactWrites,
      totalFactWrites: actionFactWrites + undoFactWrites,
      livingSlotRefreshes,
      commands,
    },
  };
}

export async function readCompanionReconciliation(
  db: Db,
  input: Readonly<{ turnIds: readonly string[]; afterTick?: Tick; filterPrivate?: boolean }>,
): Promise<CompanionReconciliation> {
  return studioHost(db).snapshot(tx => collectReconciliationInTx(tx, input));
}

export async function readCompanionSessionReconciliation(
  db: Db,
  sessionId: string,
): Promise<CompanionReconciliation> {
  if (!isUlid(sessionId)) throw new RequestError(404, '找不到该会话的对账记录。');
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
    const candidateIds = ids.length ? ids : [rootId];
    const [tombstoned, statuses] = await Promise.all([
      listTombstonedIds(tx, 'fact', candidateIds),
      listFactsStatus(tx, candidateIds, studyTurnType),
    ]);
    const liveIds = new Set<string>(
      statuses.filter(s => s.retractedRev === null).map(s => s.id),
    );
    const turnIds = candidateIds.filter(
      id => !held.has(id) && !tombstoned.has(id) && liveIds.has(id),
    );
    if (!turnIds.length) throw new RequestError(404, '找不到该会话的对账记录。');
    return collectReconciliationInTx(tx, { turnIds, filterPrivate: true });
  });
}
