import {
  canonicalJsonString, commandId, factId, newUlid, readFactCommandBirth, type Db, type FactId,
  type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { undoClaimCommand } from '@mangekyo/module-companion/views/claim';
import { readOffering } from '@mangekyo/module-companion/views/offering';
import {
  activityReceipt, recordSurfaceActivity, surfaceAttention, surfaceHistory, surfaceRefusals, type SurfaceActivity,
} from '@mangekyo/module-companion/views/surface-activity';
import { previewBaseChange } from '@mangekyo/module-companion/views/surface-plan';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { clientRequest, stableId, studioHost, studioModule } from '../core/identity.ts';
import { surfaceRhythm } from '../research/surface-policy.ts';
import { projectSurface } from './surface-plan.ts';
import {
  changedSurface, exact, identity, invalidSurface, positionToken, readPosition, surfaceContext, unavailable,
} from './surface-request.ts';

type Rhythm = Awaited<ReturnType<typeof surfaceRhythm>>;
type Body = Record<string, unknown>;
type Lease = Extract<SurfaceActivity, { leaseId: FactId }>;
const layout = (action: unknown) => action === 'preview' || action === 'save';
const feedback = (action: unknown) => action === 'reject' || action === 'later' || action === 'subscribe' || action === 'unsubscribe';
const uses = (action: unknown) => action === 'open' || action === 'use' || action === 'hide';

async function layoutChange(tx: ReadTransaction, rhythm: Rhythm, body: Body) {
  const { action } = body;
  if (action === 'preview') {
    const { order, pin } = exact(body, ['action', 'order', 'pin', 'requestId']);
    if (!Array.isArray(order) || !Array.isArray(pin) || pin.length > rhythm.base.length ||
        new Set(pin).size !== pin.length || rhythm.base.some(b => b.locked && !pin.includes(b.key))) throw invalidSurface();
    const proposal = previewBaseChange(rhythm.base, order, pin);
    if (proposal.state !== 'preview') throw invalidSurface();
    return { action, order, pin, previewId: factId(newUlid()), previewRevision: identity(proposal.previewRevision) } as const;
  }
  exact(body, ['action', 'previewId', 'previewRevision', 'requestId', 'confirm']);
  if (body.confirm !== true) throw invalidSurface();
  const previewId = identity(body.previewId), previewRevision = identity(body.previewRevision);
  const [preview] = await surfaceHistory(tx, 'previewId', previewId);
  if (preview?.action !== 'preview' || preview.previewRevision !== previewRevision || preview.watermark !== rhythm.watermark ||
      rhythm.now >= preview.at + 300_000) throw changedSurface();
  const { order, pin } = preview;
  const result = previewBaseChange(rhythm.base, order, pin, { actor: 'learner', previewRevision });
  if (result.state !== 'confirmed') throw changedSurface();
  return { action: 'save', order, pin, previewId, previewRevision } as const;
}

async function leaseChange(tx: ReadTransaction, rhythm: Rhythm, op: string, body: Body, replay?: SurfaceActivity) {
  const keys = ['requestId', 'planRevision', 'id', 'revision'];
  if (op !== 'claim') keys.push('leaseId');
  if (op !== 'release') keys.push('context');
  exact(body, keys);
  const id = identity(body.id), planRevision = identity(body.planRevision);
  const revision = body.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw invalidSurface();
  const leaseId = op === 'claim' ? (replay && 'leaseId' in replay ? replay.leaseId : factId(newUlid())) : identity(body.leaseId);
  const { now, timeZone } = rhythm;
  const fresh = op === 'claim' && !replay;
  const lease = fresh ? undefined : (await surfaceAttention(tx, now, timeZone)).lease;
  if (!fresh) {
    if (!lease || lease.leaseId !== leaseId || lease.id !== id || lease.revision !== revision ||
        lease.planRevision !== planRevision) throw changedSurface();
    if (op === 'release') return { event: { ...lease, action: 'release' as const } };
    if (lease.action !== 'claim' || lease.watermark !== rhythm.watermark) throw changedSurface();
  }
  const context = surfaceContext(body.context);
  if (context.protected.length || !context.device.online || !['arrival', 'refresh', 'task-end'].includes(context.event))
    throw unavailable();
  const { plan, item, owned } = await projectSurface(tx, context, rhythm, undefined, leaseId);
  if (!fresh && !owned) throw changedSurface();
  if (!item || item.mode !== 'active') throw unavailable();
  if (plan.planRevision !== planRevision || item.id !== id || item.revision !== revision) throw changedSurface();
  const until = lease?.until ?? Math.min(item.expiresAt, now + 45_000);
  if (Date.now() >= until) throw changedSurface();
  const surface = context.surface;
  const event: Omit<Lease, 'at' | 'digest' | 'watermark'> = {
    action: op === 'claim' ? 'claim' : 'visible', leaseId, id, revision, until, planRevision, surface, reservation: true,
  };
  return { event, plan, previous: positionToken(surface, item, planRevision, leaseId) };
}

async function itemChange(tx: ReadTransaction, rhythm: Rhythm, body: Body) {
  const { action } = body;
  exact(body, ['action', 'previous', 'requestId', ...(action === 'later' ? ['at'] : [])]);
  const { id, revision, planRevision, surface, leaseId, anchor, kind } = readPosition(body.previous);
  const value = await readOffering(tx, id, rhythm.now);
  if (!value || value.revision !== revision || value.placement.anchor !== anchor) throw unavailable();
  const { lease } = await surfaceAttention(tx, rhythm.now, rhythm.timeZone);
  const held = lease && lease.leaseId === leaseId ? lease : undefined;
  const item = { id, revision, planRevision, surface };
  if (action === 'reject' || action === 'later') {
    const refusals = await surfaceRefusals(tx, rhythm.now);
    if (refusals.some(f => f.goal === value.goal && f.intentKey === value.intentKey)) throw changedSurface();
    const at = action === 'later' ? body.at : null;
    if (action === 'later' && (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= rhythm.now || at > 253402300799999))
      throw invalidSurface();
    return {
      event: { ...item, action, directiveId: factId(newUlid()), reopenAt: at },
      held: lease?.id === id && lease.revision === revision ? lease : undefined,
    };
  }
  if (action === 'hide') return { event: { ...item, action }, held };
  if (action === 'unsubscribe') return { event: { ...item, action, subscription: id } };
  if (leaseId && held?.action !== 'visible') throw unavailable();
  const context = surfaceContext({
    surface, anchor, event: leaseId ? 'idle' : 'open', previous: body.previous,
    supports: kind,
  }, false);
  const { item: current, plan } = await projectSurface(tx, context, rhythm, leaseId ? undefined : { id, revision });
  if (current?.id !== id || plan.planRevision !== planRevision) throw changedSurface();
  if (action === 'subscribe') {
    if (anchor !== 'inline' || value.intent === 'practice' || rhythm.taper?.stage === 'quiet' || rhythm.taper?.stage === 'exam_day')
      throw unavailable();
    return { event: { ...item, action, subscription: id } };
  }
  return { event: { ...item, action } };
}

function acknowledgment(event: SurfaceActivity, receiptId: FactId, duplicate: boolean, rhythm: Rhythm) {
  const result = { version: 1, receiptId, action: event.action, duplicate, at: event.at };
  if ('leaseId' in event) return { ...result, leaseId: event.leaseId, until: event.until };
  if ('directiveId' in event) return { ...result, directiveId: event.directiveId };
  if (event.action === 'preview') {
    const proposal = previewBaseChange(rhythm.base, event.order, event.pin);
    if (proposal.state !== 'preview' || proposal.previewRevision !== event.previewRevision) throw changedSurface();
    return { ...result, ...proposal, previewId: event.previewId, until: event.at + 300_000 };
  }
  return result;
}

export async function postSurface(db: Db, op: string, body: Body) {
  const requestId = clientRequest(body.requestId);
  const digest = stableId('surface-request', op, canonicalJsonString(body));
  const receiptId = factId(stableId(recordSurfaceActivity, requestId));
  const host = studioHost(db);
  return host.lockedCommand([await studioModule('companion')], createStudioCommandHooks(), async (tx, handle) => {
    const rhythm = await surfaceRhythm(tx, Date.now());
    const { now: at, watermark } = rhythm;
    const previous = await activityReceipt(tx, receiptId);
    if (previous && (previous.digest !== digest || previous.watermark !== watermark)) throw changedSurface();
    if (previous && op !== 'claim') return acknowledgment(previous, receiptId, true, rhythm);
    const record = async (event: unknown, id = receiptId) => {
      const data = { ...event as object, at, digest, watermark };
      await host.runCommand(handle, {
        type: recordSurfaceActivity, id: commandId(id), purpose: 'storage', deletionWatermark: watermark,
        input: { id, data } as Json,
      });
    };
    const { action } = body;
    let data: unknown;
    let delivery = {};
    if (op === 'claim' || op === 'visible' || op === 'release') {
      const result = await leaseChange(tx, rhythm, op, body, previous);
      data = result.event;
      if ('plan' in result && op === 'claim') delivery = { plan: result.plan, previous: result.previous };
    } else if (op === 'feedback' && layout(action)) {
      data = await layoutChange(tx, rhythm, body);
    } else if (op === 'feedback' && (action === 'undo' || action === 'reopen')) {
      exact(body, ['requestId', 'action', 'directiveId']);
      const directiveId = identity(body.directiveId);
      const current = (await surfaceRefusals(tx, at)).find(f => f.id === directiveId);
      if (!current || !await readFactCommandBirth(tx, directiveId, { rev: current.rev, author: 'learner', commandTypes: [recordSurfaceActivity] }))
        throw changedSurface();
      await host.runCommand(handle, {
        id: commandId(stableId('surface-undo', receiptId)), type: undoClaimCommand, purpose: 'storage', deletionWatermark: watermark,
        input: { id: current.id, rev: current.rev, accessEpoch: current.accessEpoch },
      });
      data = { action, directiveId };
    } else if ((op === 'feedback' && feedback(action)) || (op === 'events' && uses(action))) {
      const change = await itemChange(tx, rhythm, body);
      data = change.event;
      if (change.held) await record({ ...change.held, action: 'release' }, factId(stableId('surface-release', receiptId)));
    } else throw invalidSurface();
    if (!previous) await record(data);
    const receipt = previous ?? await activityReceipt(tx, receiptId);
    if (!receipt) throw changedSurface();
    return { ...acknowledgment(receipt, receiptId, !!previous, rhythm), ...delivery };
  });
}
