import { isDeepStrictEqual } from 'node:util';
import {
  listFactsStatus, listLiveFactRows, readAvailable, revalidateManifest,
  type Manifest, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import { manifestFactInputs, readLocalReceiptBases, readSupersedingFacts } from '@mangekyo/kernel/host-api';
import type { StudyObjectWitness } from '@mangekyo/module-activity/views/current-object';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { extractedUnderstanding } from '@mangekyo/module-companion/views/understanding';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { dedupeWitnesses } from '@mangekyo/module-companion/views/recall-budget';
import { claimDeadline, parseStoredClaim } from './claim-evidence.ts';
import { slotType, storageRead } from '../core/identity.ts';
import { openHypothesisObject } from './current-learning-object.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { playbookPolicy } from './context-playbooks.ts';
import { playbookTriggers } from './context-focus.ts';
import { readRadarTodo } from './understanding-read.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export type ExplicitHoldExemption = {
  readonly ids?: ReadonlySet<string>;
  readonly sessionId?: string;
};

type TurnFocusSource = {
  readonly sessionId?: string;
  readonly currentObject?: { readonly kind: string; readonly id: string };
};

export function explicitTurnFocus(turn?: TurnFocusSource, origin?: TurnFocusSource): ExplicitHoldExemption | undefined {
  const ids = new Set<string>();
  if (turn?.currentObject?.kind === 'attempt') ids.add(turn.currentObject.id);
  if (origin?.currentObject?.kind === 'attempt') ids.add(origin.currentObject.id);
  const sessionId = turn?.sessionId ?? origin?.sessionId;
  if (!ids.size && !sessionId) return undefined;
  return { ...(ids.size ? { ids } : {}), ...(sessionId ? { sessionId } : {}) };
}

export async function teachingMemoryBasis(
  tx: ReadTransaction,
  manifest: Manifest,
  turn: string,
  maySend: WorkspaceSourceRecipient = () => true,
  explicit?: ExplicitHoldExemption,
) {
  if ((await revalidateManifest(tx, manifest)).kind !== 'valid') return;
  const turns = new Set([turn]);
  const facts = await manifestFactInputs(tx, manifest.inputs, (type, key) => {
    if (type === slotType) turns.add(key);
  });
  const auto = await readLocalReceiptBases<readonly { id: string }[]>(tx, [...turns], 'local:learning-memory', 'refs');
  const recalled = await readLocalReceiptBases<readonly string[]>(tx, [...turns], 'local:agent-context', 'recalledIds');
  type TodoBasis = NonNullable<Awaited<ReturnType<typeof readRadarTodo>>>['basis'];
  const receipts = await readLocalReceiptBases<TodoBasis>(tx, [...turns], 'local:read_learner_radar', 'todoBasis');
  for (const basis of receipts) if (!basis?.id || !isDeepStrictEqual(basis, (await readRadarTodo(tx, maySend, basis.id))?.basis)) return;

  const uniquePairs = dedupeWitnesses(facts);
  const uniqueIds = new Set(uniquePairs.map(f => f.id));
  const statuses = await listFactsStatus(tx, [...uniqueIds]);
  const statusByAllId = new Map(statuses.map(s => [s.id, s]));
  const memory = statuses.filter(s => s.type === claimType || s.type === memoryAssertionType || s.type === 'learner.playbook');
  const statusById = new Map(memory.map(s => [s.id, s]));
  // Superseding rows may be outside the manifest, but must have the same type as their predecessor.
  const memoryIds = memory.map(s => s.id);
  const [live, superseding] = memory.length ? await Promise.all([
    listLiveFactRows(tx, { ids: memoryIds }),
    readSupersedingFacts(tx, { types: [...new Set(memory.map(s => s.type))], targets: memoryIds }),
  ]) : [[], []];
  const liveById = new Map(live.map(row => [row.id, row]));
  const storage = storageRead(tx);
  const held = await listMemoryHolds(tx);
  if (auto.some(refs => refs?.some(({ id }) => held.has(id))) || recalled.some(ids => ids.some(id => held.has(id)))) return;
  for (const id of uniqueIds) {
    if (!held.has(id) || explicit?.ids?.has(id)) continue;
    if (explicit?.sessionId && statusByAllId.get(id)?.type === studyTurnType) {
      const stored = await readAvailable(() => storage.fact(id, { mode: 'following' }));
      if (asRecord(stored?.value)?.sessionId === explicit.sessionId) continue;
    }
    // Explicit refusal belongs to non-holdable B0. A pause must never suppress that guard.
    const row = liveById.get(id);
    if (row?.type !== claimType || asRecord(row.data)?.category !== 'refusal') return;
  }
  const supersededByType = collectSupersededClaimIds(superseding, { ownTurn: turn, correctionBasisIds: uniqueIds });

  const ids = new Set<string>();
  const objects: StudyObjectWitness[] = [];
  for (const input of uniquePairs) {
    const status = statusById.get(input.id);
    if (!status) continue;
    if (supersededByType.get(status.type)?.has(input.id)) return;
    ids.add(input.id);
    const liveRow = liveById.get(input.id);
    const data =
      liveRow && liveRow.currentRev === input.rev
        ? liveRow.data
        : (await readAvailable(() => storage.fact(input.id, { mode: 'pinned', rev: input.rev as Revision })))?.value;
    const obj = asRecord(data);
    if (status.type === 'learner.playbook') {
      if (!obj || !playbookPolicy(obj, Date.now()) || playbookTriggers(obj).some(id => held.has(id))) return;
      continue;
    }
    const claim = status.type === claimType ? parseStoredClaim(data) : undefined;
    const deadline = claim ? claimDeadline(claim) : obj?.ttl ?? asRecord(obj?.scope)?.validUntil;
    if (typeof deadline === 'string' && Date.parse(deadline) <= Date.now()) return;
    if (obj && 'belief' in obj && (obj.scope as { kind?: unknown } | undefined)?.kind === 'object') {
      const basis = await openHypothesisObject(tx, extractedUnderstanding(data), maySend);
      if (!basis) return;
      objects.push(...basis);
    }
  }
  return { ids, objects, usesRadarTodo: receipts.length > 0 };
}
