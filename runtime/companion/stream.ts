import type { ServerResponse } from 'node:http';
import type { TeachingProgress } from '../../executors/teaching/index.ts';
import { listCurrentSlotFacts, type Db, type Manifest, type ReadTransaction } from '../../kernel/src/host-api.ts';
import type { WorkRef } from '../../kernel/src/work/index.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import { mountPermissionFields, turnArtifacts } from '../classroom-workbook/presentation-store.ts';
import { workspaceGrantChecker } from '../host-core/harness.ts';
import { slotType, studioLearner } from '../host-core/identity.ts';
import { teachingTurnAllowed } from '../host-core/reading.ts';
import {
  completeTurnStreamState as completeTurnStream,
  formatSseEvent,
  listenForTurnStreamEvents as listenForSessionEvents,
  notifyTurnStreamSession,
  prepareTurnStreamTable as prepareSessionEvents,
  publishTurnStreamActivity,
  publishTurnStreamDelta,
  publishTurnStreamProgress,
  serveTurnSseStream,
} from '../host-core/stream-kit.ts';
import type { ExternalSourceReadScope } from '../../kernel/src/host-api.ts';
import { externalSourceReadScope } from '../host-core/external-source-host.ts';
import { RecallRequestError, type RecallHttp } from './recall.ts';
import {
  RequestError, requireSessionTurn, resolveTurnAuthority, sessionMountPermissions,
  unavailableReplyMessage, unconfirmedReplyMessage,
} from './sessions.ts';

export { completeTurnStream, listenForSessionEvents, prepareSessionEvents };

export const notifySession = (tx: Parameters<typeof notifyTurnStreamSession>[0], sessionId: string) =>
  notifyTurnStreamSession(tx, sessionId, studioLearner);

export const publishSessionDelta = (db: Db, session: string, turnId: string, seq: number, delta: string) =>
  publishTurnStreamDelta(db, session, turnId, seq, delta, studioLearner);

export const publishSessionActivity = <A extends { kind: string; delta?: string }>(
  db: Db, session: string, turnId: string, activity: A,
) => publishTurnStreamActivity(db, session, turnId, activity, studioLearner);

export const publishTurnProgress = (
  db: Db, ref: WorkRef, turnId: string, sessionId: string, progress: TeachingProgress,
  validate: (tx: ReadTransaction) => Promise<Manifest>,
) => publishTurnStreamProgress(db, studioLearner, ref, turnId, sessionId, progress, validate);

type Phase = TeachingProgress['phase'];

async function readSessionEvent(scope: ExternalSourceReadScope, sessionId: string) {
  return scope.read(async (tx, check) => {
    const grantCurrent = workspaceGrantChecker(tx);
    const [row] = await listCurrentSlotFacts(tx, {
      factType: 'activity.studyTurn', slotType, keyField: 'sessionId', keyValue: sessionId, newestFirst: true, limit: 1,
    });
    if (!row) throw new RequestError(404, '这次学习会话不存在。');
    const { rows: [stream] } = await tx.query<{
      phase: Phase | null; revision: number | null; draft: string | null; draftManifest: unknown;
    }>(
      `SELECT phase, revision, message AS draft, manifest AS "draftManifest"
         FROM studio_turn_stream WHERE learner_id=$1 AND turn_id=$2`,
      [tx.learner, row.id],
    );
    const submission = studyTurn((await requireSessionTurn(tx, row.id)).value);
    const value = row.value as { message?: unknown; studyKit?: unknown } | null;
    let message = typeof value?.message === 'string' ? value.message : null;
    let hasStudyKit = Boolean(value && Object.hasOwn(value, 'studyKit'));
    const status = (row.error as { status?: 'failed' | 'unknown' } | null)?.status
      ?? (row.settled || message !== null ? 'ready' : 'pending');
    const allowed = await teachingTurnAllowed(tx, submission, grantCurrent);
    if (!allowed && status === 'pending') throw new RequestError(409, '本次教学引用的依据已经变更。请重新开始一轮。');
    const authority = await resolveTurnAuthority(
      tx, row.id, submission, status === 'pending' ? stream?.draftManifest : row.manifest,
      allowed, grantCurrent, check, status === 'ready' ? 'history' : 'publish',
    );
    if (status === 'ready' && (authority !== 'authorized' || message === null)) {
      message = authority === 'unconfirmed' ? unconfirmedReplyMessage : unavailableReplyMessage;
      hasStudyKit = false;
    }
    const session = {
      id: sessionId,
      caseId: submission.caseId,
      currentTurnId: row.id,
      status,
      ...(status !== 'ready' && !submission.classroom && submission.answer ? { pendingAnswer: submission.answer } : {}),
    };
    const mounts = status === 'pending'
      ? await turnArtifacts(tx, sessionId, row.id, check)
      : { snapshots: [], unconfirmed: [] };
    return {
      session,
      mounts,
      authority,
      row: {
        ...row,
        message,
        hasStudyKit,
        studyKit: value?.studyKit,
        phase: stream?.phase ?? null,
        revision: stream?.revision ?? null,
        draft: authority === 'authorized' ? (stream?.draft ?? null) : null,
      },
    };
  });
}

export function serveSessionEvents(
  db: Db, sessionId: string, watchMounts: boolean, res: ServerResponse, projectRecall: RecallHttp['project'],
  knownMounts: ReadonlySet<string> = new Set(),
  options: { readonly includeMounts?: boolean } = {},
) {
  const includeMounts = Boolean(options.includeMounts) && !watchMounts;
  let lastMountKey: string | undefined;
  let lastCompleteKey: string | undefined;
  return serveTurnSseStream({
    db, sessionId, learnerId: studioLearner, watchMounts, includeMounts, res, knownMounts,
    clientErrorStatus: error =>
      (error instanceof RequestError || error instanceof RecallRequestError) && [403, 404, 409].includes(error.status)
        ? error.status : undefined,
    async deliverStep({ seen, lastEventId, isDirty, isClosed, setAuthorized }) {
      if (watchMounts) {
        const { authorizedMountIds, unconfirmed } = await sessionMountPermissions(db, sessionId);
        if (isClosed() || isDirty()) return { kind: 'noop' };
        const permission = { sessionId, authorizedMountIds, ...mountPermissionFields(unconfirmed, seen) };
        const key = JSON.stringify(permission);
        if (key === lastEventId) return { kind: 'noop' };
        return {
          kind: 'frame',
          eventId: key,
          seenIds: authorizedMountIds,
          frame: formatSseEvent('mount-permissions', undefined, permission),
        };
      }
      let mountFrame = '';
      let mountSeenIds: string[] = [];
      let pendingMountKey: string | undefined;
      if (includeMounts) {
        const { authorizedMountIds, unconfirmed } = await sessionMountPermissions(db, sessionId);
        if (isClosed() || isDirty()) return { kind: 'noop' };
        const permission = { sessionId, authorizedMountIds, ...mountPermissionFields(unconfirmed, seen) };
        const key = JSON.stringify(permission);
        if (key !== lastMountKey) {
          pendingMountKey = key;
          mountSeenIds = authorizedMountIds;
          mountFrame = formatSseEvent('mount-permissions', undefined, permission);
        }
      }
      const commitMountKey = () => {
        if (pendingMountKey !== undefined) lastMountKey = pendingMountKey;
      };
      const scope = externalSourceReadScope(db, studioLearner);
      const { session, row, authority, mounts: { snapshots: artifacts, unconfirmed } } = await readSessionEvent(scope, sessionId);
      setAuthorized(authority === 'authorized');
      if (isClosed() || isDirty()) return { kind: 'noop' };
      const { currentTurnId, status } = session;
      if (status !== 'pending') {
        const completeKey = `${currentTurnId}:${status}`;
        if (includeMounts && completeKey === lastCompleteKey) {
          if (mountFrame) {
            return { kind: 'frame', seenIds: mountSeenIds, frame: mountFrame, onDelivered: commitMountKey };
          }
          return { kind: 'noop' };
        }
        const recall = status === 'ready' && row.derivationId && row.hasStudyKit
          ? await projectRecall(sessionId, currentTurnId, row.derivationId, row.studyKit, scope)
          : undefined;
        if (isClosed() || isDirty()) return { kind: 'noop' };
        const message = status === 'ready' ? recall?.lesson ?? row.message : undefined;
        return {
          kind: 'complete',
          eventId: completeKey,
          seenIds: mountSeenIds,
          frame: mountFrame + formatSseEvent('complete', completeKey, {
            session,
            ...(message && { message }),
            ...(recall && { recall }),
          }),
          onDelivered: () => {
            commitMountKey();
            lastCompleteKey = completeKey;
          },
        };
      }
      const partial = mountPermissionFields(unconfirmed, seen);
      const eventId = [
        currentTurnId, row.revision ?? 0, Number(Boolean(row.draft)),
        ...artifacts.map(a => `${a.mountId}-${a.viewSeq}`),
        ...(partial.mountPermissionsPartial ? ['partial', ...partial.unconfirmedMountIds] : []),
      ].join(':');
      if (eventId === lastEventId) {
        if (mountFrame) return { kind: 'frame', seenIds: mountSeenIds, frame: mountFrame, onDelivered: commitMountKey };
        return { kind: 'noop' };
      }
      const authorizedMountIds = artifacts.map(artifact => artifact.mountId);
      const data = {
        session,
        phase: row.phase ?? 'queued',
        authorizedMountIds,
        ...partial,
        ...(row.draft && { message: row.draft }),
      };
      return {
        kind: 'frame',
        eventId,
        seenIds: [...mountSeenIds, ...authorizedMountIds],
        frame: mountFrame
          + formatSseEvent('progress', eventId, data)
          + artifacts.map(artifact => formatSseEvent('artifact-snapshot', eventId, artifact)).join(''),
        onDelivered: commitMountKey,
      };
    },
  });
}
