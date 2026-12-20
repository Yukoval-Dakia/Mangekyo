import { currentPrompt } from './interactions.ts';
import type { ServerResponse } from 'node:http';
import type { TeachingProgress } from '@mangekyo/teaching';
import { turnFailureView } from '@mangekyo/teaching/turn-errors';
import {
  ensureAgentCheckpoints, listCurrentSlotFacts, readTurnStreamEvents,
  type Db, type ExternalSourceReadScope, type Manifest, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import type { WorkRef } from '@mangekyo/kernel/host-api';
import { mountPermissionFields, turnArtifacts } from '../classroom-workbook/presentation-store.ts';
import { externalSourceReadScope } from '../core/external-source-host.ts';
import { workspaceGrantChecker } from '../core/harness.ts';
import { slotType, studioLearner } from '../core/identity.ts';
import { teachingTurnAllowed } from '../core/reading.ts';
import {
  completeTurnStreamState as completeTurnStream,
  formatSseEvent,
  listenForTurnStreamEvents as listenForSessionEvents,
  prepareTurnStreamTable,
  publishTurnStreamActivity,
  publishTurnStreamDelta,
  publishTurnStreamProgress,
  serveTurnSseStream,
} from '../core/stream-kit.ts';
import {
  RequestError,
  sessionMountPermissions,
  unavailableReplyMessage,
  unconfirmedReplyMessage,
} from './sessions.ts';
import { readInterruptedReply, readStudyKitHistory, readTurnState, requireSessionTurn, resolveTurnAuthority } from '../knowledge/session-history.ts';

export { completeTurnStream, listenForSessionEvents };

export async function prepareSessionEvents(db: Db) {
  await prepareTurnStreamTable(db);
  await ensureAgentCheckpoints(db);
}

export const publishSessionDelta = (db: Db, session: string, turnId: string, seq: number, delta: string) =>
  publishTurnStreamDelta(db, session, turnId, seq, delta, studioLearner);
export const publishSessionActivity = <A extends { kind: string; delta?: string }>(db: Db, session: string, turnId: string, activity: A) =>
  publishTurnStreamActivity(db, session, turnId, activity, studioLearner);
export const publishTurnProgress = (
  db: Db,
  ref: WorkRef,
  turnId: string,
  sessionId: string,
  progress: TeachingProgress,
  validate: (tx: ReadTransaction) => Promise<Manifest>,
  options?: { force?: boolean },
) => publishTurnStreamProgress(db, studioLearner, ref, turnId, sessionId, progress, validate, options);

type Phase = TeachingProgress['phase'];

async function readSessionEvent(scope: ExternalSourceReadScope, sessionId: string) {
  return scope.read(async (tx, check) => {
    const grantCurrent = workspaceGrantChecker(tx);
    const [row] = await listCurrentSlotFacts(tx, {
      factType: 'activity.studyTurn',
      slotType,
      keyField: 'sessionId',
      keyValue: sessionId,
      newestFirst: true,
      limit: 1,
    });
    if (!row) throw new RequestError(404, '这次学习会话不存在。');
    const [stream] = await readTurnStreamEvents(tx, { turnId: row.id });
    const turn = await requireSessionTurn(tx, row.id);
    const submission = studyTurn(turn.value);
    const { value, message, isPreparedSeed, status } = await readTurnState(tx, row, submission.classroom);
    const allowed = await teachingTurnAllowed(tx, submission, grantCurrent);
    if (!allowed && status === 'pending') throw new RequestError(409, '本次教学引用的依据已经变更。请重新开始一轮。');
    const authority = status === 'ready' && !value && !isPreparedSeed ? 'withdrawn' : await resolveTurnAuthority(
      tx,
      row.id,
      submission,
      status === 'pending' ? stream?.manifest : row.manifest,
      allowed,
      grantCurrent,
      check,
      status === 'ready' ? 'history' : 'publish',
    );
    const recall = status === 'ready' && authority === 'authorized' && value?.studyKit !== undefined
      ? await readStudyKitHistory(tx, turn, row, value.studyKit) : undefined;
    const hideReply = status === 'ready' && !isPreparedSeed &&
      (authority !== 'authorized' || (value?.studyKit !== undefined ? !recall : message === null));
    const partial = row.error ? await readInterruptedReply(tx, row.id, check) : undefined;
    const session = {
      id: sessionId,
      caseId: submission.caseId,
      currentTurnId: row.id,
      status,
      ...(row.error ? turnFailureView(row.error) : {}),
      ...(partial !== undefined && { interruptedReply: partial?.value.message ?? null }),
      ...(status !== 'ready' && !submission.classroom && submission.answer ? { pendingAnswer: submission.answer } : {}),
    };
    const mounts = status === 'pending' ? await turnArtifacts(tx, sessionId, row.id, check) : { snapshots: [], unconfirmed: [] };
    return {
      session,
      mounts,
      prompt: authority === 'authorized' && status === 'pending' ? await currentPrompt(tx, row.id) : undefined,
      authority,
      row: {
        ...row,
        message: hideReply ? (authority === 'unconfirmed' ? unconfirmedReplyMessage : unavailableReplyMessage) : recall?.lesson ?? message,
        recall,
        feynman: status === 'ready' && !hideReply && authority === 'authorized' ? value?.feynman : undefined,
        phase: (stream?.phase as Phase | undefined) ?? null,
        revision: stream?.revision ?? null,
        draft: authority === 'authorized' ? (stream?.message ?? null) : null,
      },
    };
  });
}

export async function authorizeInteraction(
  db: Db, session: string, turn: string, options?: { readonly replay?: boolean },
) {
  const event = await readSessionEvent(externalSourceReadScope(db, studioLearner), session);
  return event.session.currentTurnId === turn &&
    (options?.replay ? event.authority === 'authorized' : Boolean(event.prompt));
}

export function serveSessionEvents(
  db: Db,
  sessionId: string,
  watchMounts: boolean,
  res: ServerResponse,
  knownMounts: ReadonlySet<string> = new Set(),
  options: { readonly includeMounts?: boolean } = {},
) {
  const includeMounts = Boolean(options.includeMounts) && !watchMounts;
  let lastMountKey: string | undefined;
  let lastCompleteKey: string | undefined;
  const readMountFrame = async (seen: ReadonlySet<string>, prevKey: string | undefined) => {
    const { authorizedMountIds, unconfirmed, unavailableTurnIds } = await sessionMountPermissions(db, sessionId);
    const permission = {
      sessionId, authorizedMountIds, ...mountPermissionFields(unconfirmed, seen),
      ...(includeMounts && { unavailableTurnIds }),
    };
    const key = JSON.stringify(permission);
    if (key === prevKey) return undefined;
    return { key, seenIds: authorizedMountIds, frame: formatSseEvent('mount-permissions', undefined, permission) };
  };
  return serveTurnSseStream({
    db,
    sessionId,
    learnerId: studioLearner,
    watchMounts,
    includeMounts,
    res,
    knownMounts,
    clientErrorStatus: error =>
      error instanceof RequestError && [403, 404, 409].includes(error.status)
        ? error.status
        : undefined,
    async deliverStep({ seen, lastEventId, isDirty, isClosed, setAuthorized }) {
      const stale = () => isClosed() || isDirty();
      if (watchMounts) {
        const update = await readMountFrame(seen, lastEventId);
        if (stale() || !update) return { kind: 'noop' };
        return { kind: 'frame', eventId: update.key, seenIds: update.seenIds, frame: update.frame };
      }
      const mountUpdate = includeMounts ? await readMountFrame(seen, lastMountKey) : undefined;
      if (includeMounts && stale()) return { kind: 'noop' };
      const mountFrame = mountUpdate?.frame ?? '';
      const mountSeenIds = mountUpdate?.seenIds ?? [];
      const commitMountKey = () => {
        if (mountUpdate) lastMountKey = mountUpdate.key;
      };
      const mountOnly = () =>
        mountFrame
          ? { kind: 'frame' as const, seenIds: mountSeenIds, frame: mountFrame, onDelivered: commitMountKey }
          : { kind: 'noop' as const };
      const scope = externalSourceReadScope(db, studioLearner);
      const {
        session,
        row,
        authority, prompt,
        mounts: { snapshots: artifacts, unconfirmed },
      } = await readSessionEvent(scope, sessionId);
      setAuthorized(authority === 'authorized');
      if (stale()) return { kind: 'noop' };
      const { currentTurnId, status } = session;
      if (status !== 'pending') {
        const completeKey = `${currentTurnId}:${status}` + (session.interruptedReply ? ':partial' : '');
        if (includeMounts && completeKey === lastCompleteKey) return mountOnly();
        const { recall } = row;
        const message = status === 'ready' ? row.message : undefined;
        return {
          kind: 'complete',
          eventId: completeKey,
          seenIds: mountSeenIds,
          frame: mountFrame + formatSseEvent('complete', completeKey, {
            session, ...(message && { message }), ...(recall && { recall }), ...(row.feynman ? { feynman: row.feynman } : {}),
          }),
          onDelivered() {
            commitMountKey();
            lastCompleteKey = completeKey;
          },
        };
      }
      const partial = mountPermissionFields(unconfirmed, seen);
      const eventId = [
        currentTurnId,
        row.revision ?? 0,
        ...(prompt ? [prompt.checkId] : []),
        Number(Boolean(row.draft)),
        ...artifacts.map(a => `${a.mountId}-${a.viewSeq}`),
        ...(partial.mountPermissionsPartial ? ['partial', ...partial.unconfirmedMountIds] : []),
      ].join(':');
      if (eventId === lastEventId) return mountOnly();
      const authorizedMountIds = artifacts.map(a => a.mountId);
      const data = { session, phase: row.phase ?? 'queued', authorizedMountIds, ...partial, ...(row.draft && { message: row.draft }) };
      return {
        kind: 'frame',
        eventId,
        seenIds: [...mountSeenIds, ...authorizedMountIds],
        frame:
          mountFrame +
          formatSseEvent('progress', eventId, data) +
          (prompt ? formatSseEvent('interaction_prompt', eventId, { session, prompt }) : '') +
          artifacts.map(a => formatSseEvent('artifact-snapshot', eventId, a)).join(''),
        onDelivered: commitMountKey,
      };
    },
  });
}
