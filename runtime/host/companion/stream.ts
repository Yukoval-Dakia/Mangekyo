import { currentPrompt } from './interactions.ts';
import type { ServerResponse } from 'node:http';
import type { TeachingProgress } from '@mangekyo/teaching';
import {
  ensureAgentCheckpoints, listCurrentSlotFacts, readSlotStatus, readTurnStreamEvents,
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
import { RecallRequestError, type RecallHttp } from './recall.ts';
import {
  RequestError,
  sessionMountPermissions,
  unavailableReplyMessage,
  unconfirmedReplyMessage,
} from './sessions.ts';
import { requireSessionTurn, resolveTurnAuthority } from '../knowledge/session-history.ts';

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

async function readTurnState(
  tx: ReadTransaction, row: Awaited<ReturnType<typeof listCurrentSlotFacts>>[number], classroom: ReturnType<typeof studyTurn>['classroom'],
) {
  const value = row.value as { message?: unknown; studyKit?: unknown; feynman?: unknown } | null;
  const message = typeof value?.message === 'string' ? value.message : null;
  const isPreparedSeed = classroom?.mode === 'prepared' ||
    (classroom?.mode === 'start' && !row.derivationId && !row.settled && !row.error && !(await readSlotStatus(tx, slotType, row.id)));
  const status = row.error?.status ?? (row.settled || message !== null || isPreparedSeed ? 'ready' : 'pending');
  return { value, message, isPreparedSeed, status } as const;
}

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
    const submission = studyTurn((await requireSessionTurn(tx, row.id)).value);
    const { value, message, isPreparedSeed, status } = await readTurnState(tx, row, submission.classroom);
    const allowed = await teachingTurnAllowed(tx, submission, grantCurrent);
    if (!allowed && status === 'pending') throw new RequestError(409, '本次教学引用的依据已经变更。请重新开始一轮。');
    const authority = await resolveTurnAuthority(
      tx,
      row.id,
      submission,
      status === 'pending' ? stream?.manifest : row.manifest,
      allowed,
      grantCurrent,
      check,
      status === 'ready' ? 'history' : 'publish',
    );
    const hideReply = status === 'ready' && !isPreparedSeed && (authority !== 'authorized' || message === null);
    const session = {
      id: sessionId,
      caseId: submission.caseId,
      currentTurnId: row.id,
      status,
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
        message: hideReply ? (authority === 'unconfirmed' ? unconfirmedReplyMessage : unavailableReplyMessage) : message,
        hasStudyKit: !hideReply && Boolean(value && Object.hasOwn(value, 'studyKit')),
        studyKit: value?.studyKit,
        feynman: status === 'ready' && !hideReply && authority === 'authorized' ? value?.feynman : undefined,
        phase: (stream?.phase as Phase | undefined) ?? null,
        revision: stream?.revision ?? null,
        draft: authority === 'authorized' ? (stream?.message ?? null) : null,
      },
    };
  });
}

export async function authorizeInteraction(db: Db, session: string, turn: string) {
  const event = await readSessionEvent(externalSourceReadScope(db, studioLearner), session);
  return event.session.currentTurnId === turn && !!event.prompt;
}

export function serveSessionEvents(
  db: Db,
  sessionId: string,
  watchMounts: boolean,
  res: ServerResponse,
  projectRecall: RecallHttp['project'],
  knownMounts: ReadonlySet<string> = new Set(),
  options: { readonly includeMounts?: boolean } = {},
) {
  const includeMounts = Boolean(options.includeMounts) && !watchMounts;
  let lastMountKey: string | undefined;
  let lastCompleteKey: string | undefined;
  const readMountFrame = async (seen: ReadonlySet<string>, prevKey: string | undefined) => {
    const { authorizedMountIds, unconfirmed } = await sessionMountPermissions(db, sessionId);
    const permission = { sessionId, authorizedMountIds, ...mountPermissionFields(unconfirmed, seen) };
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
      (error instanceof RequestError || error instanceof RecallRequestError) && [403, 404, 409].includes(error.status)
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
        const completeKey = `${currentTurnId}:${status}`;
        if (includeMounts && completeKey === lastCompleteKey) return mountOnly();
        const recall =
          status === 'ready' && row.derivationId && row.hasStudyKit
            ? await projectRecall(sessionId, currentTurnId, row.derivationId, row.studyKit, scope)
            : undefined;
        if (stale()) return { kind: 'noop' };
        const message = status === 'ready' ? (recall?.lesson ?? row.message) : undefined;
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
