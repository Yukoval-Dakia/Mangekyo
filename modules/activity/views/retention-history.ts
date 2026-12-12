import {
  factId, listFactsStatus, listSlotStates, readLearnerClock, readSlotDerivations,
  type CanonicalEvidenceSliceV1, type DerivationId, type FactId, type Json, type Outcome, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import {
  readPosttestIssuanceBirth, validatesWorkbookHistory, workbookWitnessesBy,
  type ActivityEvidenceReadScope, type WorkbookHistoryTarget,
} from './evidence-read.ts';
import type { HelpRef } from './help-exposure-values.ts';
import {
  insideFrozenPosttestWindow, posttestOpensAt, retentionPaperType, type posttestIssuance, type RetentionWindow,
} from './retention-posttest.ts';
import { asReadTx, memoAsync, optionalRecord, recordAt, sameRevisionRef } from './validation.ts';
import type { ActivityEvidenceObservation, activityHelpProcess } from './evidence.ts';
import { sameWorkbookJson } from './workbook-values.ts';

type Observation = {
  submission: { id: FactId; rev: Revision }; admittedAt: Tick; submittedAt: string; result: ActivityEvidenceObservation['result'];
  exposure: { kind: 'independent' | 'unknown' } | { kind: 'exposed'; refs: readonly HelpRef[] }; novelty?: 'same-item' | 'variant' | 'fresh-context';
};
type FrozenInput = {
  target: WorkbookHistoryTarget & { condition: string; gradingVersion: string }; window: RetentionWindow; observedThrough: Tick;
  observations: readonly Observation[]; canonicalEvidence?: CanonicalEvidenceSliceV1;
};
type RecordedForecast = { method: { id: string; version: string }; input: FrozenInput };
type Witness = { kind: 'fact'; id: FactId; rev: number; mode: 'pinned' | 'following'; accessEpoch: Tick };
type ReopenedEvidence = { observation: Observation; process: ReturnType<typeof activityHelpProcess> };
type ComparableWorkbook = { evidence: ReopenedEvidence; novelty: 'same' | 'isomorphic' };
type ReopenWorkbook = (id: FactId) => Promise<ComparableWorkbook | undefined>;

export type PosttestListItem = {
  forecastKey: string; title: string; through: string; scheduledAt?: string; sourceReconciliationKey?: string;
} & ({ state: 'preparing' | 'scheduled'; scheduledAt: string } | { state: 'ready' } | { state: 'submitted'; reconciliationKey: string });
export type SlotRow<T, S> = {
  scope_keys: S; pending: string; last_id: string | null; last_error: { reason: string } | null;
  current_id: string | null; effective_tick: Tick | null; value: Outcome<T> | null; manifest: unknown;
};

class FrozenWorkbookWitnessUnavailable extends Error {}

export async function recordedWorkbookForecast(tx: ActivityEvidenceReadScope, slotType: string, id: DerivationId) {
  const [d] = await readSlotDerivations(asReadTx(tx), { slotTypes: [slotType], id, isShadow: false, limit: 1 });
  const value = d?.value as Outcome<RecordedForecast> | undefined;
  if (!d || d.effectiveTick === null || value?.kind !== 'value') return undefined;
  const scopeKeys = (d.scopeKeys ?? null) as Record<string, unknown> | null;
  const ev = optionalRecord(scopeKeys)?.evidenceThrough;
  return {
    value, manifest: d.manifest, slot_key: d.slotKey, effective_tick: d.effectiveTick,
    evidence_through: ev == null ? null : (String(ev) as Tick),
    lifecycle: d.lifecycle, invalidated_tick: d.invalidatedTick, scope_keys: scopeKeys, forecast: value.value,
  };
}

export function validWorkbookMethod({ method, input }: RecordedForecast, lookup: (ref: string) => object | undefined) {
  const selected = lookup(`${method.id}@${method.version}`);
  return Boolean(selected && (input.target.condition === 'same-item' || (input.target.condition === 'variant' && 'deriver' in selected)));
}

function frozenWorkbookReader(tx: ActivityEvidenceReadScope, base: ReadContext, inputs: readonly (Witness | { kind: 'slot' | 'range' })[], cutoff: Tick): ReadContext {
  const witnesses = new Map(inputs.flatMap(w => w.kind === 'fact' ? [[`${w.id}/${w.rev}/${w.mode}`, w] as const] : []));
  // 同一冻结窗口内只复用不可变的修订出处，每次仍重开事实并核对授权代次。
  const withinCutoff = memoAsync((id: FactId, rev: Revision) => workbookWitnessesBy(tx, [{ id, rev }], cutoff));
  return {
    ...base,
    async fact<Value = Json>(id: FactId, options: Parameters<ReadContext['fact']>[1]) {
      const snapshot = await base.fact<Value>(id, options);
      const witness = witnesses.get(`${id}/${snapshot.ref.rev}/${options.mode}`);
      if (!witness || witness.accessEpoch !== snapshot.accessEpoch || !await withinCutoff(snapshot.ref.id, snapshot.ref.rev)) {
        throw new FrozenWorkbookWitnessUnavailable();
      }
      return snapshot;
    },
  };
}

export async function verifiesOriginalSitting(
  tx: ActivityEvidenceReadScope, slotType: string,
  { observation, process, issuance: release }: ReopenedEvidence & { issuance: { fact: { ref: { id: FactId } }; issuance: ReturnType<typeof posttestIssuance> } | undefined },
  lookup: Parameters<typeof validWorkbookMethod>[1], issuanceFor: (forecast: DerivationId) => FactId, attemptFor: (issuance: FactId) => FactId,
) {
  if (!release) return process.helpLevel !== 'independent';
  const { fact, issuance } = release;
  const own = await recordedWorkbookForecast(tx, slotType, issuance.forecastId);
  if (!own || !validWorkbookMethod(own.forecast, lookup) || fact.ref.id !== issuanceFor(issuance.forecastId) || observation.submission.id !== attemptFor(fact.ref.id)) return false;
  const { target, window } = own.forecast.input;
  if (own.slot_key !== issuance.forecastKey || own.effective_tick !== issuance.effectiveTick ||
      !sameRevisionRef(target.paper, issuance.paper) || target.itemId !== issuance.itemId ||
      target.gradingVersion !== issuance.gradingVersion ||
      window.through !== issuance.through || issuance.startedAt < posttestOpensAt(window) || !insideFrozenPosttestWindow(observation, window, own.effective_tick)) return false;
  return validatesWorkbookHistory(tx, target, observation.admittedAt, fact.ref.id, process.helpLevel === 'independent', (await readPosttestIssuanceBirth(tx, fact.ref.id))?.tick);
}

async function claimsMatch(input: FrozenInput, cutoff: Tick, open: () => Promise<ReopenWorkbook | undefined>) {
  const observations = input.observations.filter(row => row.exposure.kind !== 'unknown' || row.novelty === 'variant');
  const events = input.canonicalEvidence?.events ?? [];
  if (!observations.length && !events.length) return true;
  if (BigInt(cutoff) > BigInt(input.observedThrough)) return false;
  const reopen = await open();
  if (!reopen) return false;
  const comparable = new Map<string, ComparableWorkbook>();
  for (const id of new Set([...observations.map(row => row.submission.id), ...events.map(row => factId(row.ref))])) {
    const row = await reopen(id);
    if (!row || row.evidence.observation.submittedAt > input.window.requestedAt) return false;
    comparable.set(id, row);
  }
  return observations.every(claim => {
    const { evidence: { observation }, novelty } = comparable.get(claim.submission.id)!;
    return claim.submission.rev === observation.submission.rev && claim.admittedAt === observation.admittedAt && claim.submittedAt === observation.submittedAt &&
      claim.result === observation.result && claim.exposure.kind === observation.exposure.kind &&
      (claim.exposure.kind !== 'exposed' || (observation.exposure.kind === 'exposed' && sameWorkbookJson(claim.exposure.refs, observation.exposure.refs))) &&
      (claim.novelty ?? 'same-item') === (novelty === 'same' ? 'same-item' : 'variant');
  }) && events.every(claim => {
    const { evidence: { observation, process }, novelty } = comparable.get(claim.ref)!;
    return claim.rev === observation.submission.rev && claim.occurred_at === observation.submittedAt &&
      claim.outcome === observation.result && claim.help_level === process.helpLevel && claim.item_novelty === novelty;
  });
}

export async function verifyFrozenWorkbookClaims(
  tx: ActivityEvidenceReadScope, row: NonNullable<Awaited<ReturnType<typeof recordedWorkbookForecast>>>,
  base: ReadContext, witnesses: Parameters<typeof frozenWorkbookReader>[2],
  open: (read: ReadContext, cutoff: Tick) => Promise<ReopenWorkbook | undefined>, unavailable: (error: unknown) => boolean,
) {
  const cutoff = row.evidence_through ?? row.forecast.input.observedThrough;
  try { return await claimsMatch(row.forecast.input, cutoff, () => open(frozenWorkbookReader(tx, base, witnesses, cutoff), cutoff)); }
  catch (error) {
    if (error instanceof FrozenWorkbookWitnessUnavailable || unavailable(error)) return false;
    throw error;
  }
}

export async function findWorkbookRetentionSlot<T, S>(
  tx: ActivityEvidenceReadScope, type: string, key: string,
): Promise<SlotRow<T, S> | undefined> {
  const readTx = asReadTx(tx);
  const [slot] = await listSlotStates(readTx, { slotTypes: [type], slotKey: key, limit: 1 });
  if (!slot) return undefined;
  const [d] = slot.currentId
    ? await readSlotDerivations(readTx, {
        slotTypes: [type], slotKey: key, id: slot.currentId, lifecycles: ['effective'], onlyLive: true, limit: 1,
      })
    : [];
  return {
    scope_keys: slot.scopeKeys as S, pending: slot.pending, last_id: slot.lastId,
    last_error: slot.lastError as { reason: string } | null, current_id: d?.id ?? null,
    effective_tick: d?.effectiveTick ?? null, value: (d?.value ?? null) as Outcome<T> | null, manifest: d?.manifest ?? null,
  };
}

export const workbookEvidenceWatermark = (tx: ActivityEvidenceReadScope) =>
  readLearnerClock(asReadTx(tx)).catch(() => { throw new Error('学习者证据水位缺失。'); });

export async function listWorkbookPosttestSlots<Scope>(
  tx: ActivityEvidenceReadScope, slotType: string, forecastKey: string | null, parentReconciliation: string | null,
) {
  const readTx = asReadTx(tx);
  const slots = await listSlotStates(readTx, {
    slotTypes: [slotType], order: 'changed_desc',
    ...(forecastKey !== null && parentReconciliation === null ? { slotKey: forecastKey } : {}),
  });
  const candidates = slots.flatMap(s => {
    const scope = optionalRecord(s.scopeKeys);
    const parentKey = scope?.sourceReconciliationKey == null ? null : String(scope.sourceReconciliationKey);
    const rawPaper = recordAt(scope, 'target', 'paper')?.id;
    const ok = (s.currentId !== null || (s.pending !== 'none' && scope !== undefined && Object.hasOwn(scope, 'sourceReconciliationKey')))
      && ((forecastKey === null && parentReconciliation === null) || s.slotKey === forecastKey
        || (parentReconciliation !== null && parentKey === parentReconciliation));
    return ok && rawPaper != null ? [{ slot: s, paperId: String(rawPaper) }] : [];
  });
  const statuses = await listFactsStatus(readTx, [...new Set(candidates.map(c => c.paperId))], retentionPaperType);
  const livePapers = new Set(statuses.filter(f => f.retractedRev === null).map(f => f.id as string));
  const rows = candidates.filter(c => livePapers.has(c.paperId)).slice(0, 24)
    .map(({ slot: s }) => ({ slot_key: s.slotKey, scope_keys: s.scopeKeys as Scope, current_id: s.currentId }));
  return { rows };
}
