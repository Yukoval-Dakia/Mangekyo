import { pruneWorkbookTiming } from '../workbook-pacing';

export const CLIENT_DB_NAME = 'mangekyo-client-v1';
export const CLIENT_DB_VERSION = 1;
export const TODAY_PLAN_CACHE_KEY = 'today-plan-cache';
export const queueChanged = 'mangekyo-offline-changed';

export type ClientStoreName = 'outbox' | 'frozen_submissions' | 'kv';

type KvRow = {
  key: string;
  value: unknown;
  deletionWatermark: string;
  updatedAt: number;
};

const LEGACY_OUTBOX_DB = 'mangekyo-pending';
const LEGACY_SUBMISSIONS_DB = 'mangekyo-workbook-submissions';
const LEGACY_PENDING_RULE_KEY = 'mangekyo:today-pending-rule';
const LEGACY_PLAN_CACHE_KEY = 'mangekyo:today-plan-cache';
const WATERMARK_KEY = 'mangekyo:lifecycle-watermark';
const COMMAND_WATERMARK_PREFIX = 'mangekyo:command-watermark:';
const WATERMARK_RE = /^(0|[1-9]\d{0,18})$/;

const isWatermark = (value: unknown): value is string => typeof value === 'string' && WATERMARK_RE.test(value);

function readObservedWatermark(): string {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(WATERMARK_KEY) : null;
    return isWatermark(raw) ? raw : '0';
  } catch {
    return '0';
  }
}

function readBoundWatermark(id: string): string {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(COMMAND_WATERMARK_PREFIX + id) : null;
    return isWatermark(raw) ? raw : '0';
  } catch {
    return '0';
  }
}

export function notifyQueueChanged(detail: unknown = null) {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(queueChanged, { detail }));
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel(queueChanged);
    channel.postMessage(detail);
    channel.close();
  } catch {
    // BroadcastChannel can fail in restricted contexts; same-tab event already dispatched.
  }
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
      if (!db.objectStoreNames.contains('frozen_submissions')) {
        db.createObjectStore('frozen_submissions');
      }
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv', { keyPath: 'key' });
      }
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
      if (!existing.some(entry => entry.name === name)) return null;
    } catch {
      // Fall through to guarded open that aborts on oldVersion === 0.
    }
  }
  return new Promise<IDBDatabase | null>(resolve => {
    try {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = event => {
        if ((event as IDBVersionChangeEvent).oldVersion === 0) {
          req.transaction?.abort();
        }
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

async function clearLegacyStore(db: IDBDatabase, storeName: string): Promise<void> {
  if (!db.objectStoreNames.contains(storeName)) return;
  await new Promise<void>(resolve => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => resolve();
    tx.onabort = () => resolve();
  });
}

async function runLegacyMigration(): Promise<void> {
  const clientDb = await openClientDbRaw();
  let migratedOutbox = false;
  try {
    const legacyOutbox = await openLegacyDbIfPresent(LEGACY_OUTBOX_DB);
    if (legacyOutbox) {
      try {
        const rows = await readAllLegacyEntries(legacyOutbox, 'commands');
        for (const { value } of rows) {
          if (!value || typeof value !== 'object') continue;
          const record = { ...(value as Record<string, unknown>) };
          delete record.position;
          await new Promise<void>(resolve => {
            const tx = clientDb.transaction('outbox', 'readwrite');
            tx.objectStore('outbox').add(record);
            tx.oncomplete = () => { migratedOutbox = true; resolve(); };
            tx.onabort = () => resolve();
          });
        }
        await clearLegacyStore(legacyOutbox, 'commands');
      } finally {
        legacyOutbox.close();
      }
      try { indexedDB.deleteDatabase(LEGACY_OUTBOX_DB); } catch { /* best-effort */ }
    }

    const legacySubmissions = await openLegacyDbIfPresent(LEGACY_SUBMISSIONS_DB);
    if (legacySubmissions) {
      try {
        const rows = await readAllLegacyEntries(legacySubmissions, 'bodies');
        if (rows.length > 0) {
          await new Promise<void>(resolve => {
            const tx = clientDb.transaction('frozen_submissions', 'readwrite');
            const store = tx.objectStore('frozen_submissions');
            for (const { key, value } of rows) store.put(value, key);
            tx.oncomplete = () => resolve();
            tx.onabort = () => resolve();
          });
        }
        await clearLegacyStore(legacySubmissions, 'bodies');
      } finally {
        legacySubmissions.close();
      }
      try { indexedDB.deleteDatabase(LEGACY_SUBMISSIONS_DB); } catch { /* best-effort */ }
    }

    if (typeof localStorage !== 'undefined') {
      try {
        const rawRule = localStorage.getItem(LEGACY_PENDING_RULE_KEY);
        if (rawRule) {
          const parsed = JSON.parse(rawRule) as Record<string, unknown> | null;
          if (
            parsed &&
            (parsed.path === '/today/rules' || parsed.path === '/today/goal') &&
            typeof parsed.requestId === 'string' &&
            parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)
          ) {
            const deletionWatermark = readBoundWatermark(parsed.requestId);
            await new Promise<void>(resolve => {
              const tx = clientDb.transaction('outbox', 'readwrite');
              tx.objectStore('outbox').add({
                kind: 'today-rule',
                id: parsed.requestId,
                path: parsed.path,
                payload: parsed.payload,
                deletionWatermark,
              });
              tx.oncomplete = () => { migratedOutbox = true; resolve(); };
              tx.onabort = () => resolve();
            });
          }
          localStorage.removeItem(LEGACY_PENDING_RULE_KEY);
        }
      } catch {
        // Ignore malformed legacy localStorage entry.
      }

      try {
        const rawCache = localStorage.getItem(LEGACY_PLAN_CACHE_KEY);
        if (rawCache) {
          const parsed = JSON.parse(rawCache) as Record<string, unknown> | null;
          const observed = readObservedWatermark();
          if (parsed && isWatermark(parsed.deletionWatermark) && parsed.deletionWatermark === observed) {
            await new Promise<void>(resolve => {
              const tx = clientDb.transaction('kv', 'readwrite');
              const row: KvRow = {
                key: TODAY_PLAN_CACHE_KEY,
                value: parsed,
                deletionWatermark: parsed.deletionWatermark as string,
                updatedAt: Date.now(),
              };
              tx.objectStore('kv').put(row);
              tx.oncomplete = () => resolve();
              tx.onabort = () => resolve();
            });
          }
          localStorage.removeItem(LEGACY_PLAN_CACHE_KEY);
        }
      } catch {
        // Ignore malformed legacy plan cache.
      }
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
  migrationPromise = withClientLock('mangekyo-client-migrate', () => runLegacyMigration()).catch(() => {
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
      work(tx.objectStore('frozen_submissions'), value => { result = value; });
    });
  } finally {
    db.close();
  }
}

export async function readGuardedValue<T>(key: string, currentWatermark = readObservedWatermark()): Promise<T | null> {
  const row = await transactStore<KvRow | undefined>('kv', 'readonly', store => store.get(key));
  if (!row) return null;
  if (!isWatermark(row.deletionWatermark) || row.deletionWatermark !== currentWatermark) {
    await deleteGuardedValue(key).catch(() => {});
    return null;
  }
  return row.value as T;
}

export async function writeGuardedValue<T>(
  key: string,
  value: T,
  watermark = readObservedWatermark(),
): Promise<void> {
  if (!isWatermark(watermark)) throw new Error('无法确认缓存的删除水位。');
  const row: KvRow = { key, value, deletionWatermark: watermark, updatedAt: Date.now() };
  await transactStore('kv', 'readwrite', store => store.put(row));
}

export async function deleteGuardedValue(key: string): Promise<void> {
  await transactStore('kv', 'readwrite', store => store.delete(key));
}

export async function clearTodayPlanCache(): Promise<void> {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(LEGACY_PLAN_CACHE_KEY);
  } catch { /* ignore */ }
  if (typeof indexedDB !== 'undefined') {
    await deleteGuardedValue(TODAY_PLAN_CACHE_KEY).catch(() => {});
  }
}

export async function pruneStaleClientStore(
  watermark: string,
  resolveOriginalWatermark: (id: string) => string,
): Promise<{ outbox: number; frozen: number; kv: number }> {
  if (!isWatermark(watermark)) return { outbox: 0, frozen: 0, kv: 0 };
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
  } catch {
    // Ignore localStorage failures in restricted environments.
  }

  if (typeof indexedDB === 'undefined' || current === 0n) {
    return { outbox: 0, frozen: 0, kv: 0 };
  }

  const db = await openClientDb();
  const counts = { outbox: 0, frozen: 0, kv: 0 };
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['outbox', 'frozen_submissions', 'kv'], 'readwrite');

      const outboxStore = tx.objectStore('outbox');
      const outboxReq = outboxStore.openCursor();
      outboxReq.onsuccess = () => {
        const cursor = outboxReq.result;
        if (!cursor) return;
        const row = cursor.value as { id?: unknown; deletionWatermark?: unknown } | undefined;
        const rowWm = row && isWatermark(row.deletionWatermark)
          ? row.deletionWatermark
          : typeof row?.id === 'string'
            ? resolveOriginalWatermark(row.id)
            : '0';
        if (isWatermark(rowWm) && BigInt(rowWm) < current) {
          cursor.delete();
          counts.outbox++;
        }
        cursor.continue();
      };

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

      const kvStore = tx.objectStore('kv');
      const kvReq = kvStore.openCursor();
      kvReq.onsuccess = () => {
        const cursor = kvReq.result;
        if (!cursor) return;
        const row = cursor.value as Partial<KvRow> | undefined;
        if (!row || !isWatermark(row.deletionWatermark) || BigInt(row.deletionWatermark) < current) {
          cursor.delete();
          counts.kv++;
        }
        cursor.continue();
      };

      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }

  if (counts.outbox > 0) notifyQueueChanged();
  return counts;
}
