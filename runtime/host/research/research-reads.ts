import { isDeepStrictEqual } from 'node:util';
import {
  listEffectRows, listFactsStatus, listObjectCatalogHeads, listSlotStates, listTombstonedIds, listWorkByFamily, listWorkRows,
  readFactCommandBirth, readFactOrigin, readFactsWithRevs, readFactWatermarkState, readObjectCatalog,
  readSlotDerivations, type FactId, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { listCompletedCompanionTurns } from '../knowledge/companion-turn-reads.ts';
import { workbookRubricAssessmentType } from '@mangekyo/module-activity/views/workbook-values';

const asObj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const compareIdAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareTickDesc = (a: string, b: string) => (BigInt(b) > BigInt(a) ? 1 : BigInt(b) < BigInt(a) ? -1 : 0);
const ALL_WORK_STATES = ['pending', 'ready', 'waiting', 'satisfied', 'cancelled', 'blocked', 'unavailable', 'denied'] as const;

export async function listAiActivityWork(tx: ReadTransaction, feedbackSlot: string, nowMs: number) {
  const rows = (await listWorkRows(tx, { states: ['pending', 'ready', 'waiting', 'blocked'], order: 'requested_desc' }))
    .filter(w => !(w.slotType === feedbackSlot && w.state === 'blocked'))
    .filter(w => w.slotType !== 'working.todo' || Number(asObj(w.spec)?.expiresAtMs) > nowMs)
    .map(w => ({
      id: w.id, family: w.family, slot_type: w.slotType, slot_key: w.slotKey, deriver: w.deriver, state: w.state,
      requested_tick: w.requestedTick, generation: Number(w.generation), pending: w.slotPending,
      scope_keys: w.slotScopeKeys, spec: w.spec, chain_id: w.chainId, hop_count: w.hopCount,
    }));
  const keys = rows.filter(w => w.slot_type === workbookRubricAssessmentType && w.state === 'blocked').map(w => w.slot_key);
  const slots = { slotTypes: [workbookRubricAssessmentType], slotKeys: keys };
  const effective = new Map<string, Awaited<ReturnType<typeof readSlotDerivations>>[number]>();
  if (keys.length) {
    const active = new Set((await listSlotStates(tx, { ...slots, onlyEffective: true }))
      .filter(s => s.lastError === null).map(s => s.currentId));
    if (active.size) for (const row of await readSlotDerivations(tx, {
      ...slots, currentOnly: true, onlyLive: true, lifecycles: ['effective'],
    })) {
      if (active.has(row.id) && row.selectionEndedTick === null) effective.set(row.slotKey, row);
    }
  }
  return { rows, effective };
}

export async function listAiActivityFeedback(tx: ReadTransaction, feedbackSlot: string) {
  const candidates = (await readSlotDerivations(tx, {
    slotTypes: [feedbackSlot], lifecycles: ['effective'], currentOnly: true, onlyLive: true, order: 'effective_desc',
  })).filter(d => d.selectionEndedTick === null && d.effectiveTick !== null && !Object.hasOwn(asObj(d.value) ?? {}, 'carePause'));
  if (!candidates.length) return { rows: [] as { slot_key: string; effective_tick: Tick; manifest: unknown; value: unknown }[] };
  const liveIds = new Set<string>((await readFactsWithRevs(tx, { ids: candidates.map(d => d.slotKey) })).map(f => f.id));
  const rows = candidates.filter(d => liveIds.has(d.slotKey))
    .sort((a, b) => compareTickDesc(a.effectiveTick!, b.effectiveTick!) || compareIdAsc(b.id, a.id))
    .slice(0, 24)
    .map(d => ({ slot_key: d.slotKey, effective_tick: d.effectiveTick!, manifest: d.manifest, value: d.value }));
  return { rows };
}

export async function listAiActivityEffects(tx: ReadTransaction) {
  const picked = (await listEffectRows(tx, { excludeLabelPrefix: 'local:', order: 'started_desc' }))
    .filter(e => e.reservedUsdMicros !== null || e.providerEffectId !== null || e.label === 'teaching-model')
    .slice(0, 24);
  const [statuses, erased] = await Promise.all([
    listFactsStatus(tx, [...new Set(picked.filter(e => e.ownerKind === 'session').map(e => e.ownerId))]),
    listTombstonedIds(tx, 'fact', [...new Set(picked.map(e => e.ownerId))]),
  ]);
  const retracted = new Map(statuses.map(s => [s.id as string, s.retractedRev !== null]));
  return {
    rows: picked.map(e => ({
      owner_kind: e.ownerKind, owner_id: e.ownerId, step_key: e.stepKey, label: e.label, state: e.state,
      budget_route: e.budgetRoute, reserved_usd_micros: e.reservedUsdMicros, actual_usd_micros: e.actualUsdMicros,
      started_tick: e.startedTick, ended_tick: e.endedTick, result: e.result,
      input_model: asObj(e.input)?.model == null ? null : String(asObj(e.input)!.model),
      fact_retracted: e.ownerKind === 'session' ? (retracted.get(e.ownerId) ?? false) : false,
      fact_erased: erased.has(e.ownerId),
    })),
  };
}

export const readMemoryChangeCounts = async (tx: ReadTransaction, factType: string, since: string) => {
  let corrections = 0;
  let forgotten = 0;
  for (const r of await readObjectCatalog(tx, { types: [factType] })) {
    const d = asObj(r.data);
    if (typeof d?.managed_at === 'string' && d.managed_at >= since) {
      if (d.action === 'correct') corrections++;
      else if (d.action === 'forget') forgotten++;
    }
  }
  return { rows: [{ corrections, forgotten }] };
};

export async function readResearchWatermark(
  tx: ReadTransaction, slotType: string, teachingMethods: readonly string[], purpose: string,
) {
  const [watermark, done] = await Promise.all([readFactWatermarkState(tx), listCompletedCompanionTurns(tx, slotType, teachingMethods)]);
  let maxObserved = BigInt(watermark.observed);
  if (done.length) {
    const live = await readFactsWithRevs(tx, { ids: done.map(d => d.id), types: ['activity.studyTurn'], purpose, includeTombstoned: true });
    const allowed = new Set<string>(live.map(r => r.id));
    for (const d of done) if (allowed.has(d.id) && BigInt(d.effectiveTick) > maxObserved) maxObserved = BigInt(d.effectiveTick);
  }
  return { rows: [{ observed: String(maxObserved) as Tick, reviewed: watermark.reviewed }] };
}

export async function listResearchForeground<Digest>(
  tx: ReadTransaction, slotType: string, methodName: string, purpose: string, reviewed: Tick, limit: number,
) {
  const candidates = (await readSlotDerivations(tx, {
    slotTypes: [slotType], derivers: [methodName], lifecycles: ['effective'], currentOnly: true, onlyLive: true,
    afterEffectiveTick: reviewed, order: 'effective_desc',
  })).filter(d => {
    const val = asObj(d.value);
    return d.selectionEndedTick === null && d.effectiveTick !== null && BigInt(d.effectiveTick) >= BigInt(d.gatherTick)
      && Boolean(val && Object.hasOwn(val, 'foregroundDigest') && !Object.hasOwn(val, 'carePause'));
  });
  if (!candidates.length) return { rows: [] as { id: string; turn_id: string; digest: Digest | null; manifest: unknown }[] };
  const liveIds = new Set<string>(
    (await readFactsWithRevs(tx, { ids: candidates.map(d => d.slotKey), types: ['activity.studyTurn'], purpose })).map(r => r.id),
  );
  return {
    rows: candidates.filter(d => liveIds.has(d.slotKey)).slice(0, limit).map(d => ({
      id: d.id, turn_id: d.slotKey, digest: (asObj(d.value)?.foregroundDigest ?? null) as Digest | null, manifest: d.manifest,
    })),
  };
}

export async function listResearchDeltas(
  tx: ReadTransaction, reviewed: Tick, settingsType: string, attemptType: string, worksheetType: string,
  goalType: string, taskType: string, purpose: string, limit: number, retentionPermissionType: string,
) {
  const reviewedTick = BigInt(reviewed);
  const live = await listObjectCatalogHeads(tx, {
    types: [settingsType, attemptType, worksheetType, goalType, taskType, retentionPermissionType],
    purpose, afterChangedTick: reviewed, order: 'changed_desc',
  });
  const ranks = new Map<string, number>();
  const picked: { id: string; type: string; rank: number; changedTick: string }[] = [];
  for (const row of live) {
    const tick = BigInt(row.type === worksheetType ? row.createdTick : row.changedTick);
    if (tick <= reviewedTick) continue;
    const rank = (ranks.get(row.type) ?? 0) + 1;
    ranks.set(row.type, rank);
    if (rank <= limit) picked.push({ id: row.id, type: row.type, rank, changedTick: row.changedTick });
  }
  picked.sort((a, b) => compareTickDesc(b.changedTick, a.changedTick) || compareIdAsc(a.id, b.id));
  return { rows: picked.map(({ id, type, rank }) => ({ id, type, rank })) };
}

export async function listResearchReviewAttempts(
  tx: ReadTransaction, attemptType: string, purpose: string, recentLimit: number, discovery: boolean, retentionPermissionType: string,
) {
  const live = await readObjectCatalog(tx, {
    types: [attemptType, retentionPermissionType],
    purpose,
    order: 'created_desc',
    ...(!discovery && { limit: recentLimit }),
  });
  const rows: { id: string; recent: boolean }[] = [];
  for (let idx = 0; idx < live.length; idx++) {
    const row = live[idx]!;
    const recent = idx < recentLimit;
    const d = asObj(row.data);
    if (row.type === attemptType) {
      const hasIncorrect = Array.isArray(d?.feedback) && d.feedback.some(item => asObj(item)?.result === 'incorrect');
      if (recent || (discovery && hasIncorrect)) rows.push({ id: row.id, recent });
    } else if (row.type === retentionPermissionType && discovery && d?.allowed === true) {
      rows.push({ id: row.id, recent });
    }
  }
  return { rows };
}

export async function findResearchReviewWork(
  tx: ReadTransaction, publishedId: string, dedupKey: string, sourceRevisionJson: string, settingsRevision: string,
) {
  if ((await listFactsStatus(tx, [publishedId])).length) return { rowCount: 1, rows: [{ '?column?': 1 }] };
  const expectedSource = JSON.parse(sourceRevisionJson) as unknown;
  const todos = (await listWorkByFamily(tx, { families: ['todo'], states: ALL_WORK_STATES, limit: 1000 })).rows;
  const matched = todos.some(row => {
    const spec = asObj(row.spec);
    return spec?.dedupKey === dedupKey && String(spec.settingsRevision ?? '') === settingsRevision
      && isDeepStrictEqual(spec.sourceFactRev, expectedSource);
  });
  return { rowCount: matched ? 1 : 0, rows: matched ? [{ '?column?': 1 }] : [] };
}

export async function readGrantedCorrectionBirth(
  tx: ReadTransaction, correctionId: FactId, recordCommand: string, grantedId: FactId, grantedRev: number, grantCommand: string,
) {
  const [corr, grant, corrOrigin, grantOrigin] = await Promise.all([
    readFactCommandBirth(tx, correctionId, { rev: 1, commandTypes: [recordCommand], author: 'learner' }),
    readFactCommandBirth(tx, grantedId, { rev: grantedRev, commandTypes: [grantCommand], author: 'learner' }),
    readFactOrigin(tx, correctionId, 1 as Revision),
    readFactOrigin(tx, grantedId, grantedRev as Revision),
  ]);
  const allowed = (grant?.commandInput as { input?: { allowed?: unknown } } | undefined)?.input?.allowed === true;
  if (!corr || !grant || !corrOrigin || !grantOrigin || !allowed || BigInt(grantOrigin.tick) >= BigInt(corrOrigin.tick)) {
    return { rows: [] as { tick: Tick }[] };
  }
  return { rows: [{ tick: corrOrigin.tick }] };
}
