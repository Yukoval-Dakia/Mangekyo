import { isDeepStrictEqual } from 'node:util';
import {
  listEffectRows, listFactsStatus, listLiveFactRows, listTombstonedIds, listWorkByFamily, listWorkRows,
  readFactCommandBirth, readFactOrigin, readFactsWithRevs, readFactWatermarkState, readSlotDerivations,
  type FactId, type ReadTransaction, type Revision, type Tick,
} from '../../../kernel/src/host-api.ts';
import { memoryHoldType } from '../../../modules/companion/memory-keypoints.ts';

const asObj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const compareIdAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareTickDesc = (a: string, b: string) => (BigInt(b) > BigInt(a) ? 1 : BigInt(b) < BigInt(a) ? -1 : 0);
const ALL_WORK_STATES = ['pending', 'ready', 'waiting', 'satisfied', 'cancelled', 'blocked', 'unavailable', 'denied'] as const;

function jsonContains(superset: unknown, subset: unknown): boolean {
  if (subset === null || typeof subset !== 'object') return superset === subset;
  if (Array.isArray(subset)) return Array.isArray(superset) && subset.every(item => superset.some(cand => jsonContains(cand, item)));
  if (!superset || typeof superset !== 'object' || Array.isArray(superset)) return false;
  const sup = superset as Record<string, unknown>;
  return Object.entries(subset as Record<string, unknown>).every(([k, v]) => Object.hasOwn(sup, k) && jsonContains(sup[k], v));
}

export async function listAiActivityWork(tx: ReadTransaction, feedbackSlot: string) {
  const rows = (await listWorkRows(tx, { states: ['pending', 'ready', 'waiting', 'blocked'], order: 'requested_desc' }))
    .filter(w => !(w.slotType === feedbackSlot && w.state === 'blocked'))
    .slice(0, 48)
    .map(w => ({
      id: w.id, family: w.family, slot_type: w.slotType, slot_key: w.slotKey, deriver: w.deriver, state: w.state,
      requested_tick: w.requestedTick, generation: Number(w.generation), pending: w.slotPending,
      scope_keys: w.slotScopeKeys, spec: w.spec, chain_id: w.chainId, hop_count: w.hopCount,
    }));
  return { rows };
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

export const listScopedUnderstandingIds = async (tx: ReadTransaction, factType: string, context: string | null, linked: readonly string[] = []) => {
  const targets = new Set(context ? [context, ...linked] : linked);
  const rows = (await listLiveFactRows(tx, { types: [factType], purpose: 'teaching', order: 'changed_desc' }))
    .filter(r => {
      const d = asObj(r.data);
      const scope = asObj(d?.scope);
      return d?.version === '2' && !('belief' in d) && (scope?.kind === 'general' || (typeof scope?.object === 'string' && targets.has(scope.object)));
    })
    .slice(0, 24)
    .map(r => ({ id: r.id as string }));
  return { rows };
};

export async function listScopedMemoryIds(
  tx: ReadTransaction, preferenceType: string | null, memoryType: string | null,
  scopeJson: string, linksJson: string, includeUnavailable = false,
) {
  const types = [preferenceType, memoryType].filter((t): t is string => Boolean(t));
  if (!types.length) return { rows: [] as { id: string; type: string }[] };
  const scope = asObj(JSON.parse(scopeJson)) ?? {};
  const links: unknown[] = JSON.parse(linksJson);
  const live = await listLiveFactRows(tx, { types, ...(includeUnavailable ? {} : { purpose: 'teaching' }), order: 'changed_desc' });
  const counts = new Map<string, number>();
  const picked: { id: string; type: string; changedTick: string }[] = [];
  for (const row of live) {
    const d = asObj(row.data);
    if (!d) continue;
    let matches = false;
    if (preferenceType && row.type === preferenceType) {
      matches = d.scope !== undefined && jsonContains(scope, d.scope);
    } else if (memoryType && row.type === memoryType) {
      const rs = asObj(d.scope);
      const subjectOk = typeof rs?.subject === 'string' && typeof scope.subject === 'string' && rs.subject === scope.subject;
      const activityOk = rs?.activity == null || (typeof scope.activity === 'string' && String(rs.activity) === scope.activity);
      const linkOk = Array.isArray(d.links) && links.some(link => (d.links as unknown[]).some(entry => jsonContains(entry, link)));
      matches = subjectOk && activityOk && linkOk;
    }
    if (!matches) continue;
    const count = (counts.get(row.type) ?? 0) + 1;
    counts.set(row.type, count);
    if (count <= 24) picked.push({ id: row.id, type: row.type, changedTick: row.changedTick });
  }
  picked.sort((a, b) => {
    const diff = BigInt(b.changedTick) - BigInt(a.changedTick);
    return diff !== 0n ? (diff > 0n ? 1 : -1) : compareIdAsc(a.id, b.id);
  });
  return { rows: picked.map(({ id, type }) => ({ id, type })) };
}

export async function listMemoryHolds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  return new Set(
    (await listLiveFactRows(tx, { types: [memoryHoldType] }))
      .flatMap(r => (asObj(r.data)?.held === true && typeof asObj(r.data)?.target === 'string' ? [asObj(r.data)!.target as string] : [])),
  );
}

export const readMemoryChangeCounts = async (tx: ReadTransaction, factType: string, since: string) => {
  let corrections = 0;
  let forgotten = 0;
  for (const r of await listLiveFactRows(tx, { types: [factType] })) {
    const d = asObj(r.data);
    if (typeof d?.managed_at === 'string' && d.managed_at >= since) {
      if (d.action === 'correct') corrections++;
      else if (d.action === 'forget') forgotten++;
    }
  }
  return { rows: [{ corrections, forgotten }] };
};

export async function listCompletedCompanionTurns(
  tx: ReadTransaction, slotType: string, teachingMethods: readonly string[], slotKey?: string,
) {
  const rows = await readSlotDerivations(tx, {
    slotTypes: [slotType], derivers: teachingMethods, ...(slotKey !== undefined ? { slotKey } : {}), isShadow: false, lastOnly: true,
  });
  return rows.flatMap(d => {
    const val = asObj(d.value);
    return d.effectiveTick !== null && BigInt(d.effectiveTick) >= BigInt(d.gatherTick)
      && val?.action === 'companion_reply' && !Object.hasOwn(val, 'carePause')
      ? [{ id: d.slotKey, effectiveTick: d.effectiveTick }] : [];
  });
}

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
  const live = await listLiveFactRows(tx, {
    types: [settingsType, attemptType, worksheetType, goalType, taskType, retentionPermissionType],
    purpose, order: 'changed_desc',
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
  picked.sort((a, b) => {
    const diff = BigInt(a.changedTick) - BigInt(b.changedTick);
    return diff !== 0n ? (diff < 0n ? -1 : 1) : compareIdAsc(a.id, b.id);
  });
  return { rows: picked.map(({ id, type, rank }) => ({ id, type, rank })) };
}

export async function listResearchReviewAttempts(
  tx: ReadTransaction, attemptType: string, purpose: string, recentLimit: number, discovery: boolean, retentionPermissionType: string,
) {
  const live = await listLiveFactRows(tx, { types: [attemptType, retentionPermissionType], purpose, order: 'created_desc' });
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
    return spec?.dedupKey === dedupKey && String(spec.settingsRevision ?? '') === settingsRevision && isDeepStrictEqual(spec.sourceFactRev, expectedSource);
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
