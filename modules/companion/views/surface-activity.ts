import { listLiveFactRows, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import { localDay } from '@mangekyo/module-plan/views/validation';
import type { Offering } from './offering.ts';
import offering from '../facts/offering.ts';
import activity from '../facts/surface-activity.ts';
import { offeringIdentity } from '../facts/offering/contract.ts';
import { claimType, parseRefusalClaim } from './claim.ts';
import { collectSupersededClaimIds } from './memory-claims.ts';

export async function offeringHead(tx: ReadTransaction, goal: FactId, target: FactId, intent: Offering['intent']) {
  const identity = offeringIdentity(goal, target, intent);
  const [row] = await listLiveFactRows(tx, { types: [offering.type], ids: [identity.id], purpose: 'teaching' });
  return { ...identity, expectedRev: row?.currentRev ?? 0, canWithdraw: !!row && offering.schema.parse(row.data).status === 'active' };
}

export const recordSurfaceActivity = 'companion.recordSurfaceActivity';
export const surfaceActivityType = activity.type;
export type SurfaceActivity = ReturnType<typeof activity.schema.parse>;
export const parseSurfaceActivity = (data: unknown) => activity.schema.parse(data);

export async function recentSurfaceActivities(tx: ReadTransaction, limit = 512) {
  const rows = await listLiveFactRows(tx, {
    types: [activity.type], purpose: 'storage', order: 'created_desc', limit,
  });
  return rows.map(row => ({ id: row.id, createdTick: row.createdTick, data: activity.schema.parse(row.data) }));
}

export async function surfaceHistory(tx: ReadTransaction, key: string, value: string, limit = 1) {
  const rows = await listLiveFactRows(tx, {
    types: [activity.type], purpose: 'storage', jsonField: [key, value], order: 'created_desc', limit,
  });
  return rows.map(row => activity.schema.parse(row.data));
}

export async function activityReceipt(tx: ReadTransaction, id: FactId) {
  const [row] = await listLiveFactRows(tx, { types: [activity.type], purpose: 'storage', ids: [id] });
  return row && activity.schema.parse(row.data);
}

export async function surfaceAttention(tx: ReadTransaction, now: number, timeZone: string) {
  const [last] = await surfaceHistory(tx, 'reservation', 'true');
  const reservation = last && 'leaseId' in last ? last : undefined;
  const lease = reservation && reservation.action !== 'release' && now < reservation.until ? reservation : undefined;
  const exposures = await surfaceHistory(tx, 'action', 'visible', 2);
  const day = (t: number) => localDay(new Date(t).toISOString(), timeZone);
  const nextAt = exposures[0] ? exposures[0].at + 4 * 3600_000 : 0;
  const remaining = 2 - exposures.filter(row => day(row.at) === day(now)).length;
  return { lease, nextAt, remaining, available: !lease && remaining > 0 && now >= nextAt };
}

// Read the whole current frontier. A display limit or a newer storage-only correction cannot reopen a refusal.
export async function surfaceRefusals(tx: ReadTransaction, now: number) {
  const rows = await listLiveFactRows(tx, { types: [claimType] });
  const superseded = collectSupersededClaimIds(rows).get(claimType);
  return rows.flatMap(row => {
    const raw = row.data && typeof row.data === 'object' && !Array.isArray(row.data)
      ? row.data as Record<string, unknown> : undefined;
    if (superseded?.has(row.id) || raw?.category !== 'refusal') return [];
    const parsed = parseRefusalClaim(row.data, now);
    if (!parsed.active) return [];
    return [{
      goal: parsed.goal, intentKey: parsed.intentKey, id: row.id, rev: row.currentRev, accessEpoch: row.accessEpoch,
      targetIds: parsed.targetIds, ...(parsed.offering ? { offering: parsed.offering } : {}), unscoped: parsed.unscoped,
    }];
  });
}
