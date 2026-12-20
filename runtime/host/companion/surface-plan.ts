import {
  canonicalJsonString, listLiveFactRows, readObjectCatalog, type Db, type FactId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { offeringType, readOffering, type VerifiedOffering } from '@mangekyo/module-companion/views/offering';
import { surfaceHistory } from '@mangekyo/module-companion/views/surface-activity';
import { surfacePlan, type SurfaceInput } from '@mangekyo/module-companion/views/surface-plan';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import { stableId, studioHost } from '../core/identity.ts';
import { resolveAuthorizedProvider } from '../core/endpoint-kit.ts';
import { resolveOfferingArtifact } from '../research/offering-artifacts.ts';
import {
  currentAttention, lockedSurfaceAnchors, permitsOffering, surfaceBoundary, surfaceRhythm,
} from '../research/surface-policy.ts';
import {
  changedSurface, positionToken, previousSlot, surfaceContext, surfaceQuery, surfaceViewRequest, unavailable,
  type SurfaceContext,
} from './surface-request.ts';

export const surfacePlanPath = '/api/surface-plan';

async function activeRoute() {
  const route = await resolveAuthorizedProvider({ task: 'companion', background: true });
  if (!route) return;
  const { provider } = route;
  if (!provider.model || (!provider.apiKey.trim() && !isLocalZeroCostProvider(provider))) return;
  return stableId(route.workspaceRevision, provider.activeProviderId, provider.model);
}

export async function projectSurface(
  tx: ReadTransaction, context: SurfaceContext, rhythm: Awaited<ReturnType<typeof surfaceRhythm>>,
  requested?: { id: FactId; revision: number }, heldLease?: string,
) {
  const { now, timeZone, day, watermark, taper, carePaused, researchDisabled, base } = rhythm;
  const { event, device, previous, anchor, surface } = context;
  const attention = await currentAttention(tx, rhythm);
  const holder = heldLease ?? previous?.leaseId;
  const lease = attention.lease;
  const owned = lease && lease.leaseId === holder && lease.surface === surface && lease.watermark === watermark ? lease : undefined;
  const safe = !context.protected.length && ['arrival', 'refresh', 'task-end'].includes(event);
  const route = !requested && !researchDisabled && (safe || !!owned) ? await activeRoute() : undefined;
  const modelAvailable = !!route;
  const rawBudget = owned
    ? owned.action === 'visible' || (attention.remaining > 0 && now >= attention.nextAt)
    : attention.available;
  const budgetAvailable = !researchDisabled && rawBudget;
  const candidates: VerifiedOffering[] = [];
  const subscriptions: SurfaceInput['attention']['subscriptions'][number][] = [];
  const manual = requested ?? (previous && !previous.leaseId && !safe && taper?.stage !== 'quiet'
    ? { id: previous.id, revision: previous.revision } : undefined);
  const active = modelAvailable && budgetAvailable && (safe || owned?.action === 'visible');
  if (!carePaused && device.online && event !== 'restore' && (manual || active)) {
    const ids = manual ? [manual.id] : owned ? [owned.id] : undefined;
    const rows = ids
      ? await listLiveFactRows(tx, { types: [offeringType], purpose: 'teaching', jsonField: ['status', 'active'], ids })
      : (await readObjectCatalog(tx, { types: [offeringType], purpose: 'teaching' }))
          .filter(row => (row.data as { status?: unknown } | null)?.status === 'active');
    const boundary = rows.length ? await surfaceBoundary(tx, now, timeZone) : undefined;
    for (const row of boundary ? rows : []) {
      const item = await readOffering(tx, row.id, now);
      if (
        !item || item.placement.anchor !== anchor || (manual && item.revision !== manual.revision) ||
        (owned && !manual && item.revision !== owned.revision) ||
        !await permitsOffering(tx, item, boundary, { now, timeZone, taper })
      ) continue;
      if (manual && taper?.stage === 'quiet') {
        const [sub] = await surfaceHistory(tx, 'subscription', item.id);
        if (sub?.action === 'subscribe' && sub.revision === item.revision && sub.watermark === watermark)
          subscriptions.push({ ...manual, origin: 'learner', at: sub.at });
      }
      candidates.push(item);
    }
  }
  // Trial eligibility stays inside this snapshot. No active payload leaves GET before the learner lock grants a lease.
  const input: SurfaceInput = {
    now, timeZone, taper, carePaused, base, event, device, protected: context.protected, candidates,
    attention: {
      modelAvailable, budgetAvailable, subscriptions, ...(manual && { requested: manual }),
      leases: manual ? [] : candidates.map(({ id, revision, expiresAt }) => ({ id, revision, until: owned?.until ?? expiresAt })),
    },
  };
  if (previous && (!requested || context.protected.length || !candidates.length)) input.previous = {
    ...surfacePlan({ ...input, event: 'restore' }), planRevision: previous.planRevision, slots: [previousSlot(previous)],
  };
  const projected = surfacePlan(input);
  const first = projected.slots.find(s => 'item' in s);
  const item = first && 'item' in first ? first.item : undefined;
  const selected = item ? [first!] : projected.slots;
  const planRevision = item ? stableId('surface-v1', canonicalJsonString({
    surface, base, selected, day, timeZone, watermark, care: rhythm.careRevision, disabled: researchDisabled,
    route: item.mode === 'active' ? route : null, taper: taper && [taper.date, taper.stage, taper.scope],
  })) : projected.planRevision;
  const plan = { ...projected, planRevision, slots: selected };
  return { plan, owned, item };
}

export function getSurfacePlan(db: Db, query: URLSearchParams) {
  const { context, requested } = surfaceQuery(query);
  return studioHost(db).snapshot(async tx => {
    const rhythm = await surfaceRhythm(tx, Date.now());
    const { plan, item, owned } = await projectSurface(tx, context, rhythm, requested);
    const response = { ...plan, timeZone: rhythm.timeZone, serverTime: rhythm.now };
    if (!item) return response;
    const { id, revision, mode } = item;
    if (mode === 'active' && !owned) return { ...response, slots: [], claimable: { id, revision } };
    if (mode === 'active' && owned?.planRevision !== plan.planRevision)
      return { ...response, slots: [{ anchor: context.anchor, exit: 'unavailable' }] };
    return {
      ...response, previous: positionToken(context.surface, item, plan.planRevision, mode === 'active' ? owned?.leaseId : undefined),
      ...(mode === 'active' && { until: owned!.until }),
    };
  });
}

/** Read-only temporary view resolution over verified MAN-519 prepared artifacts (zero writes/persistence). */
export function postSurfaceView(db: Db, body: Record<string, unknown>) {
  const { position, device, state, operation } = surfaceViewRequest(body);
  return studioHost(db).snapshot(async tx => {
    const rhythm = await surfaceRhythm(tx, Date.now());
    if (rhythm.carePaused || !device.online) throw unavailable();
    const lockedAnchors = lockedSurfaceAnchors(rhythm);
    if (lockedAnchors.has(position.anchor)
        || (position.anchor === 'focus' && rhythm.todayFocusLocked)) {
      throw unavailable();
    }
    const manual = !position.leaseId;
    let leaseAction: 'claim' | 'visible' | undefined;
    if (!manual) {
      if (rhythm.researchDisabled) throw unavailable();
      const { lease } = await currentAttention(tx, rhythm);
      if (!lease || lease.leaseId !== position.leaseId || lease.id !== position.id
          || lease.revision !== position.revision || lease.planRevision !== position.planRevision
          || lease.watermark !== rhythm.watermark) {
        throw changedSurface();
      }
      leaseAction = lease.action === 'visible' ? 'visible' : 'claim';
    }
    const viewContext = surfaceContext({
      surface: position.surface,
      anchor: position.anchor,
      event: manual ? 'open' : leaseAction === 'visible' ? 'idle' : 'arrival',
      previous: body.previous,
      supports: position.kind,
      online: String(device.online),
    }, false);
    const { plan, item } = await projectSurface(
      tx, viewContext, rhythm,
      manual ? { id: position.id, revision: position.revision } : undefined,
      position.leaseId,
    );
    if (!item || item.id !== position.id || item.revision !== position.revision
        || item.placement.anchor !== position.anchor) {
      throw unavailable();
    }
    if (plan.planRevision !== position.planRevision) throw changedSurface();
    const artifact = await resolveOfferingArtifact(tx, position.id, {
      now: rhythm.now, timeZone: rhythm.timeZone, device, manual, rhythm,
      expectedRevision: position.revision, expectedWatermark: rhythm.watermark,
      ...(state ? { state } : {}),
      ...(operation ? { operation } : {}),
    });
    if (!artifact) throw unavailable();
    return { version: 1 as const, artifact };
  });
}
