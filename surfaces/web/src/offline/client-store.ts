import { isRecord } from '../shared/safe-values';
import { pruneWorkbookTiming } from '../workbook-pacing';
import { shouldPruneForWatermark, type LifecycleTombstone, type TombstoneScopedCommand } from './outbox-tombstones';

export const CLIENT_DB_NAME = 'mangekyo-client-v1';
export const CLIENT_DB_VERSION = 1;
export const TODAY_PLAN_CACHE_KEY = 'today-plan-cache';
export const queueChanged = 'mangekyo-offline-changed';
export const offlinePackCacheKey = (id: string, rev: number) => `offline-pack:${id}:${rev}`;
export const offlinePaperCacheKey = (paperId: string) => `offline-paper:${paperId}`;

export type ClientStoreName = 'outbox' | 'frozen_submissions' | 'kv';

type KvRow = { key: string; value: unknown; deletionWatermark: string; updatedAt: number };

const LEGACY_OUTBOX_DB = 'mangekyo-pending';
const LEGACY_SUBMISSIONS_DB = 'mangekyo-workbook-submissions';
const LEGACY_PENDING_RULE_KEY = 'mangekyo:today-pending-rule';
const LEGACY_PLAN_CACHE_KEY = 'mangekyo:today-plan-cache';
const WATERMARK_KEY = 'mangekyo:lifecycle-watermark';
const COMMAND_WATERMARK_PREFIX = 'mangekyo:command-watermark:';
const WATERMARK_RE = /^(0|[1-9]\d{0,18})$/;
const QUEUE_EVENT_MARKER = '__mangekyoQueueEvent';
const MAX_SEEN_QUEUE_EVENTS = 256;

let queueEventSeq = 0;
const emittedQueueEventIds = new Set<string>();

type QueueChangeEnvelope = {
  readonly [QUEUE_EVENT_MARKER]: true;
  readonly eventId: string;
  readonly detail: unknown;
};

const isWatermark = (v: unknown): v is string => typeof v === 'string' && WATERMARK_RE.test(v);

function rememberQueueEventId(set: Set<string>, id: string): boolean {
  if (set.has(id)) return false;
  set.add(id);
  if (set.size > MAX_SEEN_QUEUE_EVENTS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

function nextQueueEventId(): string {
  queueEventSeq += 1;
  const nonce = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${nonce}:${queueEventSeq}`;
}

function unwrapQueuePayload(raw: unknown): { eventId: string | null; detail: unknown } {
  if (isRecord(raw) && raw[QUEUE_EVENT_MARKER] === true && typeof raw.eventId === 'string') {
    return { eventId: raw.eventId, detail: raw.detail };
  }
  if (isRecord(raw) && typeof raw.eventId === 'string') {
    return { eventId: raw.eventId, detail: raw };
  }
  return { eventId: null, detail: raw };
}

function readStorageWatermark(key: string): string {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    return isWatermark(raw) ? raw : '0';
  } catch {
    return '0';
  }
}

export function notifyQueueChanged(detail: unknown = null) {
  const eventId = nextQueueEventId();
  rememberQueueEventId(emittedQueueEventIds, eventId);
  const envelope: QueueChangeEnvelope = { [QUEUE_EVENT_MARKER]: true, eventId, detail };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(queueChanged, { detail: envelope }));
  }
  try {
    const channel = new BroadcastChannel(queueChanged);
    channel.postMessage(envelope);
    channel.close();
    return;
  } catch { /* 无跨页通道时仅发送失效信号，不把回执或正文放入 localStorage。 */ }
  try {
    localStorage.setItem(queueChanged, '1');
    localStorage.removeItem(queueChanged);
  } catch { /* 隐私模式下仍有同页事件。 */ }
}

/** 全站唯一的出站队列变更订阅：同标签 CustomEvent 与跨标签 BroadcastChannel 一次收口。 */
export function subscribeQueueChanged(change: (detail: unknown) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const seenEventIds = new Set<string>();
  const onEvent = (event: Event) => {
    const { eventId, detail } = unwrapQueuePayload(event instanceof CustomEvent ? event.detail : null);
    if (eventId && !rememberQueueEventId(seenEventIds, eventId)) return;
    change(detail);
  };
  let channel: BroadcastChannel | undefined;
  try { channel = new BroadcastChannel(queueChanged); } catch { /* 使用 storage 事件。 */ }
  const onStorage = (event: StorageEvent) => {
    if (event.key === queueChanged && event.newValue !== null) change(null);
  };
  const onMessage = (event: MessageEvent) => {
    const { eventId, detail } = unwrapQueuePayload(event.data);
    if (eventId && (emittedQueueEventIds.has(eventId) || !rememberQueueEventId(seenEventIds, eventId))) return;
    change(detail);
  };
  window.addEventListener(queueChanged, onEvent);
  window.addEventListener('storage', onStorage);
  channel?.addEventListener('message', onMessage);
  return () => {
    window.removeEventListener(queueChanged, onEvent);
    window.removeEventListener('storage', onStorage);
    channel?.removeEventListener('message', onMessage);
    channel?.close();
  };
}

const fallbackLocks = new Map<string, Promise<unknown>>();

export function withClientLock<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function') {
    return navigator.locks.request(name, run);
  }
  const prev = fallbackLocks.get(name) ?? Promise.resolve();
  const next = prev.then(run, run);
  const settled = next.catch(() => {});
  fallbackLocks.set(name, settled);
  void settled.finally(() => {
    if (fallbackLocks.get(name) === settled) fallbackLocks.delete(name);
  });
  return next;
}

function runTxSoft(db: IDBDatabase, storeName: string, mode: IDBTransactionMode, fn: (store: IDBObjectStore) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const tx = db.transaction(storeName, mode);
    fn(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(true);
    tx.onabort = () => resolve(false);
  });
}

function openClientDbRaw(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(CLIENT_DB_NAME, CLIENT_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('outbox')) {
        const outbox = db.createObjectStore('outbox', { keyPath: 'position', autoIncrement: true });
        outbox.createIndex('id', 'id', { unique: true });
        outbox.createIndex('kind', 'kind', { unique: false });
      }
      if (!db.objectStoreNames.contains('frozen_submissions')) db.createObjectStore('frozen_submissions');
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function openLegacyDbIfPresent(name: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;
  if (typeof indexedDB.databases === 'function') {
    try {
      const existing = await indexedDB.databases();
      if (!existing.some((entry) => entry.name === name)) return null;
    } catch {
      // Fall through to guarded open that aborts on oldVersion === 0.
    }
  }
  return new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = (event) => {
        if ((event as IDBVersionChangeEvent).oldVersion === 0) req.transaction?.abort();
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readAllLegacyEntries(db: IDBDatabase, storeName: string): Promise<Array<{ key: IDBValidKey; value: unknown }>> {
  if (!db.objectStoreNames.contains(storeName)) return [];
  return new Promise((resolve, reject) => {
    const rows: Array<{ key: IDBValidKey; value: unknown }> = [];
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      rows.push({ key: cursor.primaryKey, value: cursor.value });
      cursor.continue();
    };
    tx.oncomplete = () => resolve(rows);
    tx.onabort = () => reject(tx.error);
  });
}

async function migrateLegacyDb(
  dbName: string,
  storeName: string,
  importRows: (rows: Array<{ key: IDBValidKey; value: unknown }>) => Promise<void>,
): Promise<void> {
  const legacy = await openLegacyDbIfPresent(dbName);
  if (!legacy) return;
  try {
    await importRows(await readAllLegacyEntries(legacy, storeName));
    if (legacy.objectStoreNames.contains(storeName)) await runTxSoft(legacy, storeName, 'readwrite', (s) => s.clear());
  } finally {
    legacy.close();
  }
  try { indexedDB.deleteDatabase(dbName); } catch { /* best-effort */ }
}

async function runLegacyMigration(): Promise<void> {
  const clientDb = await openClientDbRaw();
  let migratedOutbox = false;
  try {
    await migrateLegacyDb(LEGACY_OUTBOX_DB, 'commands', async (rows) => {
      for (const { value } of rows) {
        if (!isRecord(value)) continue;
        const record = { ...value };
        delete record.position;
        if (await runTxSoft(clientDb, 'outbox', 'readwrite', (s) => s.add(record))) migratedOutbox = true;
      }
    });
    await migrateLegacyDb(LEGACY_SUBMISSIONS_DB, 'bodies', async (rows) => {
      if (rows.length > 0) {
        await runTxSoft(clientDb, 'frozen_submissions', 'readwrite', (s) => {
          for (const { key, value } of rows) s.put(value, key);
        });
      }
    });

    if (typeof localStorage !== 'undefined') {
      try {
        const rawRule = localStorage.getItem(LEGACY_PENDING_RULE_KEY);
        if (rawRule) {
          const parsed: unknown = JSON.parse(rawRule);
          if (
            isRecord(parsed) &&
            (parsed.path === '/today/rules' || parsed.path === '/today/goal') &&
            typeof parsed.requestId === 'string' &&
            isRecord(parsed.payload)
          ) {
            const deletionWatermark = readStorageWatermark(COMMAND_WATERMARK_PREFIX + parsed.requestId);
            const ok = await runTxSoft(clientDb, 'outbox', 'readwrite', (s) =>
              s.add({ kind: 'today-rule', id: parsed.requestId, path: parsed.path, payload: parsed.payload, deletionWatermark }),
            );
            if (ok) migratedOutbox = true;
          }
          localStorage.removeItem(LEGACY_PENDING_RULE_KEY);
        }
      } catch { /* ignore malformed legacy entry */ }

      try {
        const rawCache = localStorage.getItem(LEGACY_PLAN_CACHE_KEY);
        if (rawCache) {
          const parsed: unknown = JSON.parse(rawCache);
          const observed = readStorageWatermark(WATERMARK_KEY);
          if (isRecord(parsed) && isWatermark(parsed.deletionWatermark) && parsed.deletionWatermark === observed) {
            const row: KvRow = { key: TODAY_PLAN_CACHE_KEY, value: parsed, deletionWatermark: parsed.deletionWatermark, updatedAt: Date.now() };
            await runTxSoft(clientDb, 'kv', 'readwrite', (s) => s.put(row));
          }
          localStorage.removeItem(LEGACY_PLAN_CACHE_KEY);
        }
      } catch { /* ignore malformed legacy plan cache */ }
    }
  } finally {
    clientDb.close();
  }
  if (migratedOutbox) notifyQueueChanged();
}

let migratedIdb: IDBFactory | null = null;
let migrationPromise: Promise<void> | null = null;

export function migrateLegacyDatabasesOnce(): Promise<void> {
  if (typeof indexedDB === 'undefined') return Promise.resolve();
  if (migratedIdb === indexedDB && migrationPromise) return migrationPromise;
  const currentIdb = indexedDB;
  migratedIdb = currentIdb;
  migrationPromise = withClientLock('mangekyo-client-migrate', runLegacyMigration).catch(() => {
    if (migratedIdb === currentIdb) migrationPromise = null;
  });
  return migrationPromise;
}

export async function openClientDb(): Promise<IDBDatabase> {
  await migrateLegacyDatabasesOnce();
  return openClientDbRaw();
}

export async function transactStore<T>(
  storeName: ClientStoreName,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openClientDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const request = operation(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function withFrozenSubmissionsStore<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore, done: (value: T) => void) => void,
): Promise<T> {
  const db = await openClientDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('frozen_submissions', mode);
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error('交卷请求未能固定在本机。'));
      work(tx.objectStore('frozen_submissions'), (value) => { result = value; });
    });
  } finally {
    db.close();
  }
}

export async function readGuardedValue<T>(key: string, currentWatermark = readStorageWatermark(WATERMARK_KEY)): Promise<T | null> {
  const row = await transactStore<KvRow | undefined>('kv', 'readonly', (store) => store.get(key));
  if (!row) return null;
  if (!isWatermark(row.deletionWatermark) || row.deletionWatermark !== currentWatermark) {
    await deleteGuardedValue(key).catch(() => {});
    return null;
  }
  return row.value as T;
}

export async function writeGuardedValue<T>(key: string, value: T, watermark = readStorageWatermark(WATERMARK_KEY)): Promise<void> {
  if (!isWatermark(watermark)) throw new Error('暂时无法核对本机的删除记录。');
  const row: KvRow = { key, value, deletionWatermark: watermark, updatedAt: Date.now() };
  await transactStore('kv', 'readwrite', (store) => store.put(row));
}

export async function deleteGuardedValue(key: string): Promise<void> {
  await transactStore('kv', 'readwrite', (store) => store.delete(key));
}

export async function listGuardedKeys(currentWatermark = readStorageWatermark(WATERMARK_KEY)): Promise<readonly string[]> {
  if (typeof indexedDB === 'undefined') return [];
  const rows = await transactStore<KvRow[]>('kv', 'readonly', (store) => store.getAll());
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) =>
    isRecord(row) && typeof row.key === 'string' && isWatermark(row.deletionWatermark) && row.deletionWatermark === currentWatermark
      ? [row.key]
      : [],
  );
}

export async function clearTodayPlanCache(): Promise<void> {
  try { if (typeof localStorage !== 'undefined') localStorage.removeItem(LEGACY_PLAN_CACHE_KEY); } catch { /* ignore */ }
  if (typeof indexedDB !== 'undefined') await deleteGuardedValue(TODAY_PLAN_CACHE_KEY).catch(() => {});
}

function pruneValueCursor(
  store: IDBObjectStore,
  shouldDelete: (value: unknown) => boolean,
  onDelete: (value: unknown) => void,
) {
  const req = store.openCursor();
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    const value: unknown = cursor.value;
    if (shouldDelete(value)) {
      cursor.delete();
      onDelete(value);
    }
    cursor.continue();
  };
}

function isStoredOutboxRow(value: unknown): value is TombstoneScopedCommand {
  return isRecord(value) && typeof value.id === 'string' && typeof value.kind === 'string';
}

export async function pruneStaleClientStore(
  watermark: string,
  resolveOriginalWatermark: (id: string) => string,
  tombstones: readonly LifecycleTombstone[] = [],
): Promise<{ outbox: number; frozen: number; kv: number }> {
  const counts = { outbox: 0, frozen: 0, kv: 0 };
  if (!isWatermark(watermark)) return counts;
  const current = BigInt(watermark);
  const expired = (id: string) => {
    const wm = resolveOriginalWatermark(id);
    return isWatermark(wm) && BigInt(wm) < current;
  };
  try {
    if (typeof localStorage !== 'undefined') {
      if (current > 0n) pruneWorkbookTiming(expired);
      const rawCache = localStorage.getItem(LEGACY_PLAN_CACHE_KEY);
      if (rawCache) {
        const parsed = JSON.parse(rawCache) as { deletionWatermark?: unknown } | null;
        if (!parsed || !isWatermark(parsed.deletionWatermark) || BigInt(parsed.deletionWatermark) < current) {
          localStorage.removeItem(LEGACY_PLAN_CACHE_KEY);
        }
      }
      const rawRule = localStorage.getItem(LEGACY_PENDING_RULE_KEY);
      if (rawRule) {
        const parsed = JSON.parse(rawRule) as { requestId?: unknown } | null;
        if (!parsed || typeof parsed.requestId !== 'string' || expired(parsed.requestId)) {
          localStorage.removeItem(LEGACY_PENDING_RULE_KEY);
        }
      }
    }
  } catch { /* ignore localStorage failures */ }

  if (typeof indexedDB === 'undefined' || current === 0n) return counts;

  const prunedKinds: string[] = [];
  const db = await openClientDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['outbox', 'frozen_submissions', 'kv'], 'readwrite');
      pruneValueCursor(
        tx.objectStore('outbox'),
        (val) => {
          if (!isStoredOutboxRow(val)) return false;
          const rowWm = isWatermark(val.deletionWatermark) ? val.deletionWatermark : resolveOriginalWatermark(val.id);
          return isWatermark(rowWm) && shouldPruneForWatermark(val, BigInt(rowWm), current, tombstones);
        },
        (val) => {
          counts.outbox++;
          if (isStoredOutboxRow(val)) prunedKinds.push(val.kind);
        },
      );

      const frozenStore = tx.objectStore('frozen_submissions');
      const frozenReq = frozenStore.openKeyCursor();
      frozenReq.onsuccess = () => {
        const cursor = frozenReq.result;
        if (!cursor) return;
        const key = cursor.primaryKey;
        if (Array.isArray(key) && typeof key[1] === 'string' && expired(key[1])) {
          frozenStore.delete(key);
          counts.frozen++;
        }
        cursor.continue();
      };

      pruneValueCursor(
        tx.objectStore('kv'),
        (val) => !isRecord(val) || !isWatermark(val.deletionWatermark) || BigInt(val.deletionWatermark) < current,
        () => { counts.kv++; },
      );

      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }

  if (counts.outbox > 0) notifyQueueChanged({ prunedOutbox: counts.outbox, prunedKinds });
  return counts;
}
