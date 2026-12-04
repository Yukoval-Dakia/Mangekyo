import { updateOrInsert } from '../../kernel/src/db/insert.ts';
import type { ServerResponse } from 'node:http';
import type { Client } from 'pg';
import { listenForNotifications } from '../../kernel/src/db/notifications.ts';
import type { Db, DbQuery, LearnerId, ReadTransaction } from '../../kernel/src/db/types.ts';
import type { Manifest } from '../../kernel/src/derivations/manifest.ts';
import { createLearnerHost } from '../../kernel/src/host.ts';
import { workerStorage } from '../../kernel/src/schema.ts';
import { readReadyWork, type WorkRef } from '../../kernel/src/work/index.ts';

const notifySql =
  `SELECT pg_notify('studio_teaching_' || lower(store_id), $1) FROM kernel_runtime_identity WHERE singleton`;

const eventHeaders = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Accel-Buffering': 'no',
};

export function formatSseEvent(name: string, id: string | undefined, payload: object): string {
  return (id ? 'id: ' + id + '\n' : '') + 'event: ' + name + '\ndata: ' + JSON.stringify(payload) + '\n\n';
}

export async function prepareTurnStreamTable(db: Db): Promise<void> {
  await db.schemaTransaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(7264041, hashtext(current_schema()::text))');
    await tx.query(`CREATE UNLOGGED TABLE IF NOT EXISTS studio_turn_stream (
      learner_id text NOT NULL, turn_id text NOT NULL,
      phase text NOT NULL CHECK (phase IN ('thinking', 'reading', 'checking', 'replying')),
      message text NOT NULL CHECK (length(message) <= 12000), manifest jsonb NOT NULL, revision integer NOT NULL DEFAULT 1,
      PRIMARY KEY (learner_id, turn_id), FOREIGN KEY (learner_id, turn_id) REFERENCES facts(learner_id, id) ON DELETE CASCADE)`);
  });
}

export const notifyTurnStreamSession = (tx: DbQuery, sessionId: string, learnerId?: LearnerId) =>
  tx.query(notifySql, [learnerId ? JSON.stringify({ session: sessionId, learner: learnerId }) : sessionId]);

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
    if (chunk && new TextEncoder().encode(chunk + ch).length > 1000) {
      chunks.push(chunk);
      chunk = ch;
    } else {
      chunk += ch;
    }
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
    await db.query(notifySql, [JSON.stringify({ session, turnId, seq: seq++, delta: part, ...(learnerId ? { learner: learnerId } : {}) })]);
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
  const items = activity.kind === 'thinking' && typeof activity.delta === 'string'
    ? utf8Chunks(activity.delta).map(delta => ({ kind: 'thinking' as const, delta }))
    : [activity];
  for (const item of items) {
    await db.query(notifySql, [JSON.stringify({ session, turnId, activity: item, ...(learnerId ? { learner: learnerId } : {}) })]);
  }
}

export async function publishTurnStreamProgress(
  db: Db,
  learner: LearnerId,
  ref: WorkRef,
  turnId: string,
  sessionId: string,
  progress: { phase: string; message?: string },
  validate: (tx: ReadTransaction) => Promise<Manifest>,
): Promise<void> {
  await createLearnerHost(db, learner).lockedTx(async tx => {
    if ((await readReadyWork(tx, ref))?.slotKey !== turnId) return;
    const manifest = await validate(tx);
    const message = progress.phase === 'replying' ? progress.message ?? '' : '';
    const serialized = JSON.stringify(manifest);
    const written = await updateOrInsert(tx, () => tx.query(
      `UPDATE studio_turn_stream SET phase=$3, message=$4, manifest=$5, revision=revision+1
       WHERE learner_id=$1 AND turn_id=$2 AND (phase, message) IS DISTINCT FROM ($3, $4)`,
      [tx.learner, turnId, progress.phase, message, serialized],
    ), 'studio_turn_stream', { learner_id: tx.learner, turn_id: turnId, phase: progress.phase, message, manifest: serialized },
    ['learner_id', 'turn_id']);
    if (written.rowCount) await notifyTurnStreamSession(tx, sessionId, tx.learner);
  });
}

export async function completeTurnStreamState(tx: ReadTransaction, turnId: string): Promise<void> {
  await tx.query('DELETE FROM studio_turn_stream WHERE learner_id=$1 AND turn_id=$2', [tx.learner, turnId]);
  const { rows: [row] } = await tx.query<{ sessionId: string }>(
    `SELECT r.data->>'sessionId' AS "sessionId" FROM facts f
     JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
     WHERE f.learner_id=$1 AND f.id=$2 AND f.type='activity.studyTurn'`,
    [tx.learner, turnId],
  );
  if (row?.sessionId) await notifyTurnStreamSession(tx, row.sessionId, tx.learner);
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

export async function listenForTurnStreamEvents(db: Db, createListener: () => Client): Promise<() => void> {
  const channel = 'studio_teaching_' + (await workerStorage(db)).toLowerCase();
  const subscribers = new Set<Subscriber>();
  return listenForNotifications(createListener, channel, {
    connected() {
      subscriptions.set(db, subscribers);
    },
    disconnected() {
      subscriptions.delete(db);
      subscribers.forEach(s => s.disconnect());
    },
    message(payload) {
      let value: unknown;
      try {
        value = JSON.parse(payload ?? '');
      } catch {
        value = undefined;
      }
      const chunk = value as (StreamDeltaChunk & Partial<StreamActivityChunk>) | undefined;
      const learner = chunk && typeof chunk.learner === 'string' ? chunk.learner : undefined;
      const notify = (session: string, targetLearner: string | undefined, fn: (s: Subscriber) => void) =>
        subscribers.forEach(s => {
          if (s.sessionId === session && (s.learnerId === undefined || s.learnerId === targetLearner)) fn(s);
        });
      if (
        chunk &&
        typeof chunk.session === 'string' &&
        typeof chunk.turnId === 'string' &&
        typeof chunk.seq === 'number' &&
        typeof chunk.delta === 'string'
      ) {
        notify(chunk.session, learner, s => s.delta(chunk));
      } else if (chunk && typeof chunk.session === 'string' && typeof chunk.turnId === 'string' && chunk.activity) {
        notify(chunk.session, learner, s => s.activity(chunk as StreamActivityChunk));
      } else if (chunk && typeof chunk.session === 'string') {
        notify(chunk.session, learner, s => s.refresh());
      } else if (payload) {
        notify(payload, undefined, s => s.refresh());
      }
    },
  });
}

export type StreamDeliveryOutcome =
  | { readonly kind: 'noop' }
  | { readonly kind: 'frame'; readonly frame: string; readonly eventId?: string; readonly seenIds?: readonly string[] }
  | { readonly kind: 'complete'; readonly frame: string };

export async function serveTurnSseStream(options: {
  readonly db: Db;
  readonly sessionId: string;
  readonly learnerId?: LearnerId;
  readonly watchMounts: boolean;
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
  const { db, sessionId, learnerId, watchMounts, res } = options;
  const subscribers = subscriptions.get(db);
  if (res.destroyed) return;
  if (!subscribers) {
    res.writeHead(200, eventHeaders).end('retry: 1500\n\n');
    return;
  }
  let closed = false;
  let writing = false;
  let dirty = false;
  let notifiedSinceHeartbeat = false;
  let authorized = false;
  let lastEventId: string | undefined;
  const seen = new Set(options.knownMounts);
  const cleanup = () => {
    if (!closed) {
      closed = true;
      clearInterval(heartbeat);
      subscribers.delete(subscriber);
    }
  };
  const writeFrame = (frame: string) =>
    res.write(frame)
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          const ready = () => {
            res.off('drain', ready);
            res.off('close', ready);
            resolve();
          };
          res.once('drain', ready).once('close', ready);
        });
  const subscriber: Subscriber = {
    sessionId,
    ...(learnerId === undefined ? {} : { learnerId }),
    refresh() {
      notifiedSinceHeartbeat = true;
      scheduleRead();
    },
    delta(chunk) {
      if (authorized && !closed) {
        void writeFrame(formatSseEvent('delta', undefined, { turnId: chunk.turnId, seq: chunk.seq, delta: chunk.delta })).catch(() => {});
      }
    },
    activity(item) {
      if (authorized && !closed) {
        void writeFrame(formatSseEvent('activity', undefined, { turnId: item.turnId, ...item.activity })).catch(() => {});
      }
    },
    disconnect() {
      cleanup();
      res.destroy();
    },
  };
  const scheduleRead = () => {
    dirty = true;
    if (!writing) void deliver();
  };

  async function deliver() {
    writing = true;
    try {
      while (dirty && !closed) {
        dirty = false;
        const step = await options.deliverStep({
          seen,
          lastEventId,
          isDirty: () => dirty,
          isClosed: () => closed,
          markAuthorized: () => {
            authorized = true;
          },
          setAuthorized: (allowed: boolean) => {
            authorized = allowed;
          },
        });
        if (closed) return;
        if (dirty && step.kind !== 'frame') continue;
        if (step.kind === 'complete') {
          cleanup();
          res.end(step.frame);
          return;
        }
        if (step.kind === 'frame') {
          if (step.eventId !== undefined) lastEventId = step.eventId;
          step.seenIds?.forEach(id => seen.add(id));
          await writeFrame(step.frame);
          if (watchMounts) return;
        }
      }
    } catch (error) {
      if (closed) return;
      const status = options.clientErrorStatus(error);
      if (status !== undefined) {
        cleanup();
        res.end(
          watchMounts
            ? formatSseEvent('mount-permissions', undefined, { sessionId, authorizedMountIds: [] })
            : formatSseEvent('session-error', undefined, { status }),
        );
      } else {
        subscriber.disconnect();
      }
    } finally {
      writing = false;
    }
  }

  res.writeHead(200, eventHeaders);
  res.flushHeaders();
  res.write('retry: 1500\n\n');
  res.once('close', cleanup);
  const heartbeat = setInterval(() => {
    if (!res.writableNeedDrain) res.write(': keep-alive\n\n');
    if (!writing && (watchMounts || !notifiedSinceHeartbeat)) scheduleRead();
    notifiedSinceHeartbeat = false;
  }, 15_000);
  heartbeat.unref();
  subscribers.add(subscriber);
  scheduleRead();
}
