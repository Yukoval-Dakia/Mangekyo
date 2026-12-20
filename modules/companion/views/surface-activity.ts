import { listLiveFactRows, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import { localDay } from '@mangekyo/module-plan/views/validation';
import type { Offering } from './offering.ts';
import offering from '../facts/offering.ts';
import activity from '../facts/surface-activity.ts';
import { offeringIdentity } from '../facts/offering/contract.ts';
import { claimType, claimValue } from './claim.ts';
import { collectSupersededClaimIds } from './memory-claims.ts';

export async function offeringHead(tx: ReadTransaction, goal: FactId, target: FactId, intent: Offering['intent']) {
  const identity = offeringIdentity(goal, target, intent);
  const [row] = await listLiveFactRows(tx, { types: [offering.type], ids: [identity.id], purpose: 'teaching' });
  return { ...identity, expectedRev: row?.currentRev ?? 0, canWithdraw: !!row && offering.schema.parse(row.data).status === 'active' };
}

export const recordSurfaceActivity = 'companion.recordSurfaceActivity';
export type SurfaceActivity = ReturnType<typeof activity.schema.parse>;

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

const ulidExact = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function tryParseClaim(data: unknown) {
  try {
    return claimValue(data);
  } catch {
    return undefined;
  }
}

// Read the whole current frontier. A display limit or a newer storage-only correction cannot reopen a refusal.
export async function surfaceRefusals(tx: ReadTransaction, now: number) {
  const rows = await listLiveFactRows(tx, { types: [claimType] });
  const superseded = collectSupersededClaimIds(rows).get(claimType);
  return rows.flatMap(row => {
    const raw = row.data && typeof row.data === 'object' && !Array.isArray(row.data)
      ? row.data as Record<string, unknown> : undefined;
    if (superseded?.has(row.id) || raw?.category !== 'refusal' || raw.action === 'forget') return [];
    const claim = tryParseClaim(row.data);
    if (!claim || claim.version !== 1 || !claim.refusal) {
      const until = typeof raw.valid_until === 'string' ? Date.parse(raw.valid_until) : Number.NaN;
      if (Number.isFinite(until) && until <= now) return [];
      return [{
        goal: '', intentKey: '', id: row.id, rev: row.currentRev, accessEpoch: row.accessEpoch,
        targetIds: [] as readonly string[], unscoped: true,
      }];
    }
    if (claim.action === 'forget') return [];
    const { goal, intent_key, reopen_condition, target_ids } = claim.refusal;
    if (reopen_condition.kind === 'at' && Date.parse(reopen_condition.at) <= now) return [];
    const targets = new Set<string>(target_ids ?? []);
    if (claim.scope.kind === 'object') targets.add(claim.scope.object);
    const offeringScoped = ulidExact.test(goal) && ulidExact.test(intent_key);
    return [{
      goal, intentKey: intent_key, id: row.id, rev: row.currentRev, accessEpoch: row.accessEpoch,
      targetIds: [...targets], unscoped: !offeringScoped && targets.size === 0,
    }];
  });
}
