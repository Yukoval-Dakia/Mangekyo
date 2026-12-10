import { isDeepStrictEqual } from 'node:util';
import { sameRoute } from '@mangekyo/executor-llm-transport/consent';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import {
  listEffectRows, listWorkRows, readCommandsLog, readFactRevHistory, readSlotDerivations, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { nextTurn, slotType, stableId } from './identity.ts';
import { teachingOrigin } from './reading.ts';
import { loadSettings, loadWorkspaceAccessRoutes, workspaceGrantRevision } from './settings.ts';

export { sameRoute, sameActiveProvider, resolveMcpGrants, mcpRevision, routeMatchesInput } from '@mangekyo/executor-llm-transport/consent';

type Settings = Awaited<ReturnType<typeof loadSettings>>;
type StoredTurn = ReturnType<typeof studyTurn>;
type WorkspaceRoutes = Awaited<ReturnType<typeof loadWorkspaceAccessRoutes>>;

export async function workspaceRouteRevision(settings: Settings) {
  const provider = settings.providers.find(profile => profile.id === settings.activeProviderId);
  return provider && workspaceGrantRevision(await loadWorkspaceAccessRoutes(), provider);
}

export const requiresAccountConfirmation = (turn: StoredTurn) => Boolean(turn.attachment || turn.jitContextVersion || turn.accountRevision);

async function completedAttachmentAccount(tx: ReadTransaction, turn: StoredTurn) {
  if (turn.caseId !== 'companion' || !turn.accountRevision) return false;
  const origin = await teachingOrigin(tx, turn);
  if (!origin.attachment || !origin.attachmentBasis || origin.accountRevision !== turn.accountRevision) return false;
  const id = turn.parentId ? nextTurn(turn.sessionId, turn.parentId) : turn.sessionId;
  const [rev] = await readFactRevHistory(tx, { factIds: [id], rev: 1, kind: 'value', author: 'learner', limit: 1 });
  const normalizedTurn = JSON.parse(JSON.stringify(turn)) as unknown;
  if (!rev || !isDeepStrictEqual(rev.data, normalizedTurn)) return false;
  const deriver = 'activity/evidence-tutor-jit-v1';
  const [[cmd], works, [deriv], effects] = await Promise.all([
    readCommandsLog(tx, { ids: [rev.commandId], types: ['activity.submitTurn'], states: ['done'], limit: 1 }),
    listWorkRows(tx, { slotTypes: [slotType], slotKey: id, deriver, states: ['satisfied'], outboxState: 'routed_delivered' }),
    readSlotDerivations(tx, { slotTypes: [slotType], slotKey: id, derivers: [deriver], lifecycles: ['effective'], currentOnly: true, limit: 1 }),
    listEffectRows(tx, { ownerKind: 'session', ownerId: id, label: 'teaching-model', state: 'done' }),
  ]);
  const cmdInput = (typeof cmd?.input === 'string' ? JSON.parse(cmd.input) : cmd?.input) as {
    actor?: unknown; purpose?: unknown; input?: { id?: unknown; data?: unknown };
  } | null;
  const wrote = (cmd?.receipt as { wrote?: readonly { id?: unknown; rev?: unknown; learner?: unknown }[] } | null)?.wrote;
  const cmdOk = Boolean(
    cmd && cmd.tick === rev.tick && cmdInput?.actor === 'learner' && cmdInput.purpose === 'teaching' &&
    cmdInput.input?.id === id && isDeepStrictEqual(cmdInput.input?.data, rev.data) &&
    Array.isArray(wrote) && wrote.some(w => w.id === id && w.rev === 1 && w.learner === tx.learner),
  );
  const derivOk = Boolean(
    deriv && deriv.freshness === 'current' && deriv.effectiveTick !== null &&
    (deriv.value as { action?: unknown } | null)?.action === 'companion_reply',
  );
  if (!cmdOk || !derivOk || !works.length) return false;
  const revTick = BigInt(rev.tick);
  const effTick = BigInt(deriv!.effectiveTick!);
  const hasEffect = effects.some(
    e => e.providerEffectId !== null && BigInt(e.startedTick) >= revTick && e.endedTick !== null && BigInt(e.endedTick) <= effTick,
  );
  return (
    hasEffect &&
    works.some(w => deriv!.id === stableId('feedback', tx.learner, w.id, w.generation)) &&
    sameRoute(turn, await loadSettings(turnTask(turn.caseId, origin.attachment.mode === 'prepare')))
  );
}

export function workspaceGrantChecker(historyRead?: ReadTransaction) {
  let current: Promise<[Settings, WorkspaceRoutes]> | undefined;
  return async (turn: StoredTurn) => {
    if (
      requiresAccountConfirmation(turn) &&
      !turn.accountConfirmation &&
      (!historyRead || !(await completedAttachmentAccount(historyRead, turn)))
    )
      return false;
    if (!turn.workspaceRevision && !turn.accountRevision) return true;
    const [settings, routes] = await (current ??= Promise.all([loadSettings(), loadWorkspaceAccessRoutes()]));
    const provider = settings.providers.find(profile => profile.id === (turn.providerId ?? 'default'));
    if (!provider || provider.baseUrl !== turn.baseUrl || provider.protocol !== (turn.protocol ?? 'openai')) return false;
    if (turn.accountRevision && provider.credentialRevision !== turn.accountRevision) return false;
    return !turn.workspaceRevision || workspaceGrantRevision(routes, provider) === turn.workspaceRevision;
  };
}
