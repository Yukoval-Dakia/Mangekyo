import type { Client } from 'pg';
import type { Db, DbQuery } from './types.ts';

export const WORK_OUTBOX_CHANNEL = 'work_outbox_ready';
export const DURABLE_JOB_EVENTS_CHANNEL = 'durable_job_events';
export const TURN_STREAM_CHANNEL = 'studio_teaching';
export const PG_NOTIFY_INLINE_LIMIT_BYTES = 6500;

const CHANNEL_PATTERN = /^[a-z0-9_]{1,63}$/;
const quoteIdent = (ch: string) => '"' + ch.replaceAll('"', '""') + '"';

export type NotificationListener = (payload: string | undefined) => void;
export type NotificationLifecycle = { readonly onConnected?: () => void; readonly onDisconnected?: () => void };

export interface DbNotificationBus {
  readonly storeId: string | null;
  readonly isPgAttached: boolean;
  readonly isConnected: boolean;
  channelName(base: string): string;
  subscribe(channel: string, listener: NotificationListener, lifecycle?: NotificationLifecycle): () => void;
  publish(txOrDb: DbQuery, channel: string, payload: string): Promise<void>;
  close(): void;
}

export function scopedNotificationChannel(base: string, storeId?: string | null): string {
  const channel = storeId ? `${base}_${storeId.toLowerCase()}` : base;
  if (!CHANNEL_PATTERN.test(channel)) throw new TypeError(`Invalid PostgreSQL notification channel: ${channel}`);
  return channel;
}

export async function resolveOptionalStoreId(db: DbQuery): Promise<string | null> {
  const { rows: [meta] } = await db.query<{ present: boolean }>(
    "SELECT to_regclass('kernel_runtime_identity') IS NOT NULL AS present",
  );
  if (!meta?.present) return null;
  const { rows: [row] } = await db.query<{ store_id: string }>(
    'SELECT store_id FROM kernel_runtime_identity WHERE singleton',
  );
  return row?.store_id ?? null;
}

/** Shared reconnectable PostgreSQL LISTEN client helper. */
async function startPgListenClient(
  createListener: () => Client,
  getChannels: () => Iterable<string>,
  handlers: {
    onNotification: (channel: string, payload: string | undefined) => void;
    onConnected: (client: Client) => void;
    onDisconnected: () => void;
  },
): Promise<() => void> {
  let current: Client | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const scheduleReconnect = () => {
    if (stopped) return;
    reconnect = setTimeout(() => { void listen().catch(scheduleReconnect); }, 1000);
    reconnect.unref();
  };

  async function listen() {
    if (stopped) return;
    const client = createListener();
    current = client;
    const lost = () => {
      if (current !== client) return;
      current = undefined;
      void client.end().catch(() => {});
      handlers.onDisconnected();
      if (!stopped) scheduleReconnect();
    };
    client.on('error', lost);
    client.once('end', lost);
    client.on('notification', ({ channel, payload }) => handlers.onNotification(channel, payload));
    try {
      await client.connect();
      if (current !== client) return;
      for (const ch of getChannels()) await client.query(`LISTEN ${quoteIdent(ch)}`);
    } catch (error) {
      if (current === client) {
        current = undefined;
        void client.end().catch(() => {});
        throw error;
      }
    }
    if (current === client) handlers.onConnected(client);
  }

  await listen();
  return () => {
    stopped = true;
    clearTimeout(reconnect);
    handlers.onDisconnected();
    const client = current;
    current = undefined;
    void client?.end().catch(() => {});
  };
}

/** Reconnect the dedicated PostgreSQL LISTEN client and notify consumers of each gap. */
export function listenForNotifications(
  createListener: () => Client,
  channel: string,
  callbacks: { connected(): void; disconnected(): void; message(payload: string | undefined): void },
): Promise<() => void> {
  return startPgListenClient(createListener, () => [channel], {
    onNotification: (received, payload) => { if (received === channel) callbacks.message(payload); },
    onConnected: () => callbacks.connected(),
    onDisconnected: () => callbacks.disconnected(),
  });
}

class ManagedNotificationBus implements DbNotificationBus {
  storeId: string | null = null;
  private readonly channels = new Map<string, Set<NotificationListener>>();
  private readonly pinned = new Set<string>();
  private readonly lifecycles = new Set<NotificationLifecycle>();
  private client: Client | undefined;
  private stopPgClient: (() => void) | undefined;
  private pgAttached = false;
  private pgConnected = false;
  private stopped = false;

  get isPgAttached() { return this.pgAttached; }
  get isConnected() { return this.pgAttached ? this.pgConnected : !this.stopped; }
  channelName(base: string) { return scopedNotificationChannel(base, this.storeId); }

  private activeChannelNames(): Set<string> {
    const names = new Set(this.pinned);
    for (const [ch, set] of this.channels) if (set.size > 0) names.add(ch);
    return names;
  }

  private dispatch(channel: string, payload: string | undefined) {
    const listeners = this.channels.get(channel);
    if (!listeners?.size) return;
    for (const fn of [...listeners]) {
      try { fn(payload); } catch { /* isolate listener errors */ }
    }
  }

  subscribe(channel: string, listener: NotificationListener, lifecycle?: NotificationLifecycle): () => void {
    if (!CHANNEL_PATTERN.test(channel)) throw new TypeError(`Invalid PostgreSQL notification channel: ${channel}`);
    let set = this.channels.get(channel);
    const isNew = !set || set.size === 0;
    if (!set) { set = new Set(); this.channels.set(channel, set); }
    set.add(listener);
    if (lifecycle) this.lifecycles.add(lifecycle);
    if (isNew && !this.pinned.has(channel) && this.client && this.pgConnected) {
      void this.client.query(`LISTEN ${quoteIdent(channel)}`).catch(() => {});
    }
    return () => {
      set?.delete(listener);
      if (lifecycle) this.lifecycles.delete(lifecycle);
      if (set && set.size === 0) {
        this.channels.delete(channel);
        if (!this.pinned.has(channel) && this.client && this.pgConnected) {
          void this.client.query(`UNLISTEN ${quoteIdent(channel)}`).catch(() => {});
        }
      }
    };
  }

  async publish(txOrDb: DbQuery, channel: string, payload: string): Promise<void> {
    if (!CHANNEL_PATTERN.test(channel)) throw new TypeError(`Invalid PostgreSQL notification channel: ${channel}`);
    await txOrDb.query('SELECT pg_notify($1, $2)', [channel, payload]).catch(() => undefined);
    if (!this.pgAttached) queueMicrotask(() => this.dispatch(channel, payload));
  }

  async attachPg(createListener: () => Client, storeId?: string | null, initialBases?: readonly string[]): Promise<() => void> {
    if (storeId !== undefined) this.storeId = storeId;
    for (const base of initialBases ?? [WORK_OUTBOX_CHANNEL, DURABLE_JOB_EVENTS_CHANNEL, TURN_STREAM_CHANNEL]) {
      this.pinned.add(this.channelName(base));
    }
    if (this.pgAttached) return () => this.detachPg();
    this.pgAttached = true;
    this.stopped = false;
    try {
      this.stopPgClient = await startPgListenClient(createListener, () => this.activeChannelNames(), {
        onNotification: (ch, payload) => this.dispatch(ch, payload),
        onConnected: client => {
          this.client = client;
          this.pgConnected = true;
          for (const lc of [...this.lifecycles]) lc.onConnected?.();
        },
        onDisconnected: () => {
          this.client = undefined;
          if (!this.pgConnected) return;
          this.pgConnected = false;
          for (const lc of [...this.lifecycles]) lc.onDisconnected?.();
        },
      });
    } catch (error) {
      this.pgAttached = false;
      throw error;
    }
    return () => this.detachPg();
  }

  private detachPg() {
    this.pgAttached = false;
    const stop = this.stopPgClient;
    this.stopPgClient = undefined;
    stop?.();
  }

  close() {
    this.stopped = true;
    this.detachPg();
    this.channels.clear();
    this.lifecycles.clear();
    this.pinned.clear();
  }
}

const buses = new WeakMap<Db, ManagedNotificationBus>();
const ensureBus = (db: Db) => {
  let bus = buses.get(db);
  if (!bus) { bus = new ManagedNotificationBus(); buses.set(db, bus); }
  return bus;
};

export const getDbNotificationBus = (db: Db): DbNotificationBus => ensureBus(db);
export const hasPgNotificationListener = (db: Db): boolean => buses.get(db)?.isPgAttached === true;

export async function attachPgNotificationListener(
  db: Db, createListener: () => Client, storeId?: string | null, initialBases?: readonly string[],
): Promise<() => void> {
  const bus = ensureBus(db);
  const resolved = storeId !== undefined ? storeId : await resolveOptionalStoreId(db);
  return bus.attachPg(createListener, resolved, initialBases);
}
