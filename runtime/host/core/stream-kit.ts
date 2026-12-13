import type { ServerResponse } from 'node:http';
import type { Client } from 'pg';
import {
  attachPgNotificationListener, createSseWriter, deleteTurnStreamByTurns, ensureTurnStreamTable,
  formatSseFrame, getDbNotificationBus, hasPgNotificationListener, listFactsStatus, readCurrentFactValues, sendPgNotify,
  TURN_STREAM_CHANNEL, upsertTurnStreamState, type Db, type DbQuery, type LearnerId, type Manifest, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readReadyWork, type WorkRef } from '@mangekyo/kernel/host-api';
import { clearTurnScratch } from './dialogue-pacing.ts';
import { createLearnerHost } from './learner-host.ts';

const utf8Encoder = new TextEncoder();
const notifyStream = (tx: DbQuery, payload: string) =>
  sendPgNotify(tx, `${TURN_STREAM_CHANNEL}_`, payload, { scopedToStore: true });

export const formatSseEvent = (name: string, id: string | undefined, payload: object): string =>
  formatSseFrame({ event: name, ...(id !== undefined ? { id } : {}), data: payload });

export async function prepareTurnStreamTable(db: Db): Promise<void> {
  await db.schemaTransaction(ensureTurnStreamTable);
}

export const notifyTurnStreamSession = (tx: DbQuery, sessionId: string, learnerId?: LearnerId) =>
  notifyStream(tx, learnerId ? JSON.stringify({ session: sessionId, learner: learnerId }) : sessionId);

export type StreamDeltaChunk = { session: string; turnId: string; seq: number; delta: string; learner?: string };
export type StreamActivityChunk<ActivityT = Record<string, unknown>> = {
  session: string;
  turnId: string;
  activity: ActivityT;
  learner?: string;
};

function utf8Chunks(text: string): string[] {
  const chunks: string[] = [];
  let chunk = '';
  for (const ch of text) {
    if (chunk && utf8Encoder.encode(chunk + ch).length > 1000) {
      chunks.push(chunk);
      chunk = ch;
    } else chunk += ch;
  }
  return chunk ? [...chunks, chunk] : chunks;
}

export async function publishTurnStreamDelta(
  db: Db,
  session: string,
  turnId: string,
  seq: number,
  delta: string,
  learnerId?: LearnerId,
): Promise<number> {
  if (!delta || !Number.isSafeInteger(seq) || seq < 0) return seq;
  for (const part of utf8Chunks(delta)) {
    await notifyStream(db, JSON.stringify({ session, turnId, seq: seq++, delta: part, ...(learnerId ? { learner: learnerId } : {}) }));
  }
  return seq;
}

export async function publishTurnStreamActivity<ActivityT extends { kind: string; delta?: string }>(
  db: Db,
  session: string,
  turnId: string,
  activity: ActivityT,
  learnerId?: LearnerId,
): Promise<void> {
  const items =
    activity.kind === 'thinking' && typeof activity.delta === 'string'
      ? utf8Chunks(activity.delta).map(delta => ({ kind: 'thinking' as const, delta }))
      : [activity];
  for (const item of items)
    await notifyStream(db, JSON.stringify({ session, turnId, activity: item, ...(learnerId ? { learner: learnerId } : {}) }));
}

export async function publishTurnStreamProgress(
  db: Db,
  learner: LearnerId,
  ref: WorkRef,
  turnId: string,
  sessionId: string,
  progress: { phase: string; message?: string },
  validate: (tx: ReadTransaction) => Promise<Manifest>,
  options?: { force?: boolean },
): Promise<void> {
  await createLearnerHost(db, learner).lockedTx(async tx => {
    if ((await readReadyWork(tx, ref))?.slotKey !== turnId) return;
    const message = progress.phase === 'replying' ? (progress.message ?? '') : '';
    const serialized = JSON.stringify(await validate(tx));
    const written = await upsertTurnStreamState(tx, {
      turnId, phase: progress.phase, message, manifestJson: serialized, ...(options?.force ? { force: true } : {}),
    });
    if (written) await notifyTurnStreamSession(tx, sessionId, tx.learner);
  });
}

export async function completeTurnStreamState(tx: ReadTransaction, turnId: string): Promise<void> {
  await clearTurnScratch(tx, turnId);
  await deleteTurnStreamByTurns(tx, [turnId]);
  const [status] = await listFactsStatus(tx, [turnId], 'activity.studyTurn');
  if (!status) return;
  const sessionId = ((await readCurrentFactValues(tx, [status.id]))[0]?.value as { sessionId?: unknown } | undefined)?.sessionId;
  if (typeof sessionId === 'string' && sessionId) await notifyTurnStreamSession(tx, sessionId, tx.learner);
}

type Subscriber = {
  sessionId: string;
  learnerId?: LearnerId;
  refresh: () => void;
  delta: (chunk: StreamDeltaChunk) => void;
  activity: (item: StreamActivityChunk) => void;
  disconnect: () => void;
};
const subscriptions = new WeakMap<Db, Set<Subscriber>>();

export async function listenForTurnStreamEvents(db: Db, createListener?: () => Client): Promise<() => void> {
  const detachPg = !hasPgNotificationListener(db) && createListener ? await attachPgNotificationListener(db, createListener) : undefined;
  const bus = getDbNotificationBus(db);
  const subscribers = new Set<Subscriber>();
  if (bus.isConnected) subscriptions.set(db, subscribers);
  const notify = (session: string, targetLearner: string | undefined, fn: (s: Subscriber) => void) =>
    subscribers.forEach(s => {
      if (s.sessionId === session && (s.learnerId === undefined || s.learnerId === targetLearner)) fn(s);
    });
  const disconnectAll = () => {
    subscriptions.delete(db);
    subscribers.forEach(s => s.disconnect());
  };
  const unsubscribe = bus.subscribe(
    bus.channelName(TURN_STREAM_CHANNEL),
    payload => {
      let chunk: (StreamDeltaChunk & Partial<StreamActivityChunk>) | undefined;
      try {
        chunk = JSON.parse(payload ?? '') as StreamDeltaChunk & Partial<StreamActivityChunk>;
      } catch {}
      const learner = typeof chunk?.learner === 'string' ? chunk.learner : undefined;
      if (chunk && typeof chunk.session === 'string') {
        if (typeof chunk.turnId === 'string' && typeof chunk.seq === 'number' && typeof chunk.delta === 'string')
          notify(chunk.session, learner, s => s.delta(chunk!));
        else if (typeof chunk.turnId === 'string' && chunk.activity)
          notify(chunk.session, learner, s => s.activity(chunk as StreamActivityChunk));
        else notify(chunk.session, learner, s => s.refresh());
      } else if (payload) notify(payload, undefined, s => s.refresh());
    },
    {
      onConnected: () => {
        subscriptions.set(db, subscribers);
      },
      onDisconnected: disconnectAll,
    },
  );
  return () => {
    unsubscribe();
    disconnectAll();
    detachPg?.();
  };
}

export type StreamDeliveryOutcome =
  | { readonly kind: 'noop' }
  | {
      readonly kind: 'frame' | 'complete';
      readonly frame: string;
      readonly eventId?: string;
      readonly seenIds?: readonly string[];
      readonly onDelivered?: () => void;
    };

export async function serveTurnSseStream(options: {
  readonly db: Db;
  readonly sessionId: string;
  readonly learnerId?: LearnerId;
  readonly watchMounts: boolean;
  readonly includeMounts?: boolean;
  readonly res: ServerResponse;
  readonly knownMounts: ReadonlySet<string>;
  readonly deliverStep: (state: {
    readonly seen: Set<string>;
    readonly lastEventId: string | undefined;
    readonly isDirty: () => boolean;
    readonly isClosed: () => boolean;
    readonly markAuthorized: () => void;
    readonly setAuthorized: (allowed: boolean) => void;
  }) => Promise<StreamDeliveryOutcome>;
  readonly clientErrorStatus: (error: unknown) => number | undefined;
}) {
  const { db, sessionId, learnerId, watchMounts, includeMounts = false, res } = options;
  const subscribers = subscriptions.get(db);
  if (res.destroyed) return;
  if (!subscribers) {
    res
      .writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      })
      .end('retry: 1500\n\n');
    return;
  }
  let writing = false;
  let dirty = false;
  let notifiedSinceHeartbeat = false;
  let authorized = false;
  let lastEventId: string | undefined;
  const seen = new Set(options.knownMounts);
  const scheduleRead = () => {
    dirty = true;
    if (!writing) void deliver();
  };
  const writer = createSseWriter(undefined, res, {
    headers: { 'Cache-Control': 'no-store, no-transform' },
    retryMs: 1500,
    keepaliveMs: 15_000,
    keepaliveComment: 'keep-alive',
    onKeepalive: () => {
      if (!writing && (watchMounts || includeMounts || !notifiedSinceHeartbeat)) scheduleRead();
      notifiedSinceHeartbeat = false;
    },
    onClose: () => {
      subscribers.delete(subscriber);
    },
  });
  const emitLive = (event: string, data: object) => {
    if (authorized && !writer.isClosed()) void writer.writeFrame({ event, data }).catch(() => {});
  };
  const subscriber: Subscriber = {
    sessionId,
    ...(learnerId === undefined ? {} : { learnerId }),
    refresh: () => {
      notifiedSinceHeartbeat = true;
      scheduleRead();
    },
    delta: chunk => emitLive('delta', { turnId: chunk.turnId, seq: chunk.seq, delta: chunk.delta }),
    activity: item => emitLive('activity', { turnId: item.turnId, ...item.activity }),
    disconnect: () => writer.destroy(),
  };

  async function deliver() {
    writing = true;
    try {
      while (dirty && !writer.isClosed()) {
        dirty = false;
        const step = await options.deliverStep({
          seen,
          lastEventId,
          isDirty: () => dirty,
          isClosed: () => writer.isClosed(),
          markAuthorized: () => {
            authorized = true;
          },
          setAuthorized: allowed => {
            authorized = allowed;
          },
        });
        if (writer.isClosed()) return;
        if ((dirty && step.kind !== 'frame') || step.kind === 'noop') continue;
        if (step.eventId !== undefined) lastEventId = step.eventId;
        step.seenIds?.forEach(id => seen.add(id));
        if (step.kind === 'complete' && !includeMounts) {
          step.onDelivered?.();
          writer.end(step.frame);
          return;
        }
        if (await writer.write(step.frame)) step.onDelivered?.();
        if (step.kind === 'frame' && watchMounts) return;
      }
    } catch (error) {
      if (writer.isClosed()) return;
      const status = options.clientErrorStatus(error);
      if (status === undefined) return subscriber.disconnect();
      const mountErr = formatSseEvent('mount-permissions', undefined, { sessionId, authorizedMountIds: [] });
      const sessionErr = formatSseEvent('session-error', undefined, { status });
      writer.end(watchMounts ? mountErr : includeMounts ? mountErr + sessionErr : sessionErr);
    } finally {
      writing = false;
    }
  }
  subscribers.add(subscriber);
  scheduleRead();
}
