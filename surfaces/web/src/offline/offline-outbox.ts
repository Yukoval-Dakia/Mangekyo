import { captureTextFile, isLinkText } from '../intake-content';
import { apiFetch, notifyAuthRequired } from '../api';
import {
  bindDeletionWatermark, readLifecycleState, validWatermark, verifyGenerationReceipt, watermarkHeader,
} from '../deletion-watermark';
import {
  bookmarkQueueId, commuteBookmarksKey, confirmsBookmark, settleBookmarks, type BookmarkResult, type CommuteBookmarkRequest,
} from '../shared/commute-audio';
import { isRecord, isUlid } from '../shared/safe-values';
import { confirmsPaperSubmission, type PaperReceipt, type PaperSubmission } from '../workbook-submission';
import { notifyQueueChanged, openClientDb, queueChanged, transactStore, withClientLock } from './client-store';
import { extractEntityIds, shouldPruneForWatermark, type LifecycleTombstone } from './outbox-tombstones';

export { queueChanged };
export const FAILED_OUTBOX_KEY = 'outbox-failed-v1';
const MAX_FAILED_OUTBOX_ITEMS = 50;

export type VocabEncounterPayload = {
  readonly key: string; readonly lang: 'en' | 'zh'; readonly deckId?: string; readonly day: string;
  readonly signal: {
    readonly outcome: 'correct' | 'incorrect' | 'revealed'; readonly hintUsed: boolean; readonly latencyMs: number;
    readonly taskMode: 'recognize' | 'cloze' | 'shadow' | 'transfer' | 'recall'; readonly sourceOrigin: 'personal' | 'imported';
  };
};
type EntityScope = { readonly entityId?: string; readonly entityIds?: readonly string[] };
type CaptureIntent = { purposePreset?: 'save_only' | 'learning'; extraction?: 'local' | 'vision_llm' };
type QueuedCapture = CaptureIntent & (
  | { kind: 'material'; id: string; title: string; text: string }
  | { kind: 'file'; id: string; title: string; file: File; learnerNote?: string }
  | { kind: 'paper-capture'; id: string; files: readonly File[]; learnerNote?: string; title?: string }
);
const isCapture = (row: PendingCommand): row is QueuedCapture =>
  row.kind === 'material' || row.kind === 'file' || row.kind === 'paper-capture';

export type PendingCommand = EntityScope & (
  | QueuedCapture
  | { kind: 'commute-bookmark'; id: string; payload: CommuteBookmarkRequest }
  | { kind: 'practice'; id: string; version: string; answers: Record<string, number | null> }
  | { kind: 'today-pack'; id: string; packId: string; rev: number; choice: number; consent: 'teaching' }
  | { kind: 'paper'; id: string; paperId: string; submission: PaperSubmission }
  | { kind: 'paper'; id: string; paperId: string; answers: Record<string, string | null>; effectiveDurationMs?: number | undefined }
  | { kind: 'memorize-encounter'; id: string; payload: VocabEncounterPayload }
  | { kind: 'today-rule'; id: string; path: '/today/rules' | '/today/goal'; payload: Record<string, unknown> }
);
export type OutboxRow = PendingCommand & { position: number; deletionWatermark?: string };
export type OutboxSummary = {
  readonly total: number; readonly questions: number; readonly notes: number;
  readonly paperIds: readonly string[]; readonly packKeys: readonly string[];
};
export type OutboxReplayEvent =
  | { readonly kind: 'replayed'; readonly commandKind: 'commute-bookmark'; readonly queueId: string; readonly result: BookmarkResult }
  | { readonly kind: 'replayed'; readonly commandKind: 'paper'; readonly requestId: string; readonly paperId: string; readonly receipt: Record<string, unknown> }
  | {
      readonly kind: 'replayed'; readonly commandKind: 'today-pack'; readonly requestId: string;
      readonly packId: string; readonly rev: number; readonly result: 'correct' | 'incorrect'; readonly explanation: string;
    };
export type FailedOutboxItem = {
  readonly id: string; readonly kind: PendingCommand['kind']; readonly status: number; readonly code?: string;
  readonly reason: string; readonly failedAt: string; readonly entityIds?: readonly string[];
};
export type SyncResult = {
  sent: number; removed: number; paperCaptures?: number; reason?: string; blocked?: number;
  legacy?: boolean; failed?: number; failedItems?: readonly FailedOutboxItem[];
};
export type PaperCaptureReceipt = { readonly id: string; readonly pageCount: number; readonly deletionWatermark: string };

const jsonPost = (path: string, body: unknown): { path: string; init: RequestInit } => ({
  path, init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
});

function hasForbiddenEphemeralPurpose(command: PendingCommand): boolean {
  const raw = command as Record<string, unknown>;
  if (raw.purposePreset === 'ephemeral_24h' || raw.purpose === 'ephemeral_24h') return true;
  if (Array.isArray(raw.purpose) && raw.purpose.includes('ephemeral_24h')) return true;
  return false;
}

async function pruneAffectedOutbox(watermark: string, tombstones: readonly LifecycleTombstone[]): Promise<number> {
  if (typeof indexedDB === 'undefined' || !validWatermark(watermark) || BigInt(watermark) === 0n) return 0;
  const current = BigInt(watermark);
  let removed = 0;
  const db = await openClientDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('outbox', 'readwrite');
      const req = tx.objectStore('outbox').openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const row = cursor.value as OutboxRow;
        if (validWatermark(row?.deletionWatermark) && shouldPruneForWatermark(row, BigInt(row.deletionWatermark), current, tombstones)) {
          cursor.delete();
          removed++;
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  if (removed > 0) notifyQueueChanged();
  return removed;
}

export async function listFailedOutboxItems(): Promise<readonly FailedOutboxItem[]> {
  if (typeof indexedDB === 'undefined') return [];
  const row = await transactStore<{ value?: unknown } | undefined>('kv', 'readonly', store => store.get(FAILED_OUTBOX_KEY));
  return Array.isArray(row?.value) ? (row.value as readonly FailedOutboxItem[]) : [];
}

export async function clearFailedOutboxItems(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  await transactStore('kv', 'readwrite', store => store.delete(FAILED_OUTBOX_KEY));
  notifyQueueChanged();
}

async function appendFailedOutboxItem(item: FailedOutboxItem, watermark: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const next = [...(await listFailedOutboxItems()).filter(entry => entry.id !== item.id), item].slice(-MAX_FAILED_OUTBOX_ITEMS);
  await transactStore('kv', 'readwrite', store =>
    store.put({ key: FAILED_OUTBOX_KEY, value: next, deletionWatermark: watermark, updatedAt: Date.now() }),
  );
}

const isNonRetryableClientError = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 410 && status !== 429;

function isDuplicateMatch(existing: OutboxRow | undefined, command: PendingCommand, deletionWatermark: string): boolean {
  if (!existing || existing.kind !== command.kind || existing.deletionWatermark !== deletionWatermark) return false;
  if (command.kind === 'commute-bookmark' && existing.kind === 'commute-bookmark') {
    const { segmentId, basis } = command.payload.commute;
    return existing.payload.commute.segmentId === segmentId && existing.payload.commute.basis === basis;
  }
  if (command.kind === 'paper') {
    if (!('submission' in command) || existing.kind !== 'paper' || !('submission' in existing)) return false;
    return existing.paperId === command.paperId && JSON.stringify(existing.submission) === JSON.stringify(command.submission);
  }
  if (
    isCapture(command) && isCapture(existing) &&
    ((existing.purposePreset ?? 'save_only') !== (command.purposePreset ?? 'save_only') ||
      (existing.extraction ?? 'local') !== (command.extraction ?? 'local'))
  ) return false;
  if (command.kind === 'file' || command.kind === 'paper-capture') {
    const filesOf = (row: PendingCommand): readonly { name: string; size: number }[] =>
      row.kind === 'file' ? [row.file] : row.kind === 'paper-capture' ? row.files : [];
    const [a, b] = [filesOf(existing), filesOf(command)];
    return a.length === b.length && a.every((f, i) => f.name === b[i]?.name && f.size === b[i]?.size) &&
      (existing.kind === 'file' || existing.kind === 'paper-capture') &&
      (existing.learnerNote ?? '') === (command.learnerNote ?? '') && (existing.title ?? '') === (command.title ?? '');
  }
  const { position: _pos, deletionWatermark: _wm, ...rest } = existing;
  return JSON.stringify(rest) === JSON.stringify(command);
}

export async function enqueue(command: Exclude<PendingCommand, { kind: 'practice' }>): Promise<void> {
  if (hasForbiddenEphemeralPurpose(command)) throw new Error('阅后即焚的内容不会保存在本机，请联网后使用。');
  if (isCapture(command) && command.purposePreset !== undefined && command.purposePreset !== 'save_only' &&
    command.purposePreset !== 'learning') throw new Error('当前用途不支持本机待发。');
  const frozen = command.kind === 'paper' && 'submission' in command ? command.submission : undefined;
  const deletionWatermark = bindDeletionWatermark(command.id);
  if (command.kind === 'commute-bookmark' &&
      (command.payload.requestId !== command.id || command.payload.deletionWatermark !== deletionWatermark))
    throw new Error('这期串讲已更新，请重新打开。');
  if (frozen && (frozen.requestId !== command.id || frozen.deletionWatermark !== deletionWatermark)) {
    throw new Error('这次交卷与原来的记录不一致，请重新核对。');
  }
  const id = command.kind === 'commute-bookmark' ? bookmarkQueueId(command.payload) : command.id;
  try {
    await transactStore('outbox', 'readwrite', store => store.add({ ...command, id, deletionWatermark }));
  } catch (error) {
    if (!((error instanceof DOMException || error instanceof Error) && error.name === 'ConstraintError')) throw error;
    const existing = await transactStore<OutboxRow | undefined>('outbox', 'readonly', store => store.index('id').get(id));
    if (!isDuplicateMatch(existing, command, deletionWatermark)) throw error;
  }
  notifyQueueChanged();
}

export const pendingCount = (): Promise<number> => transactStore('outbox', 'readonly', store => store.count());

export async function readOutboxSummary(): Promise<OutboxSummary> {
  if (typeof indexedDB === 'undefined') return { total: 0, questions: 0, notes: 0, paperIds: [], packKeys: [] };
  const rows = await transactStore<OutboxRow[]>('outbox', 'readonly', store => store.getAll());
  let questions = 0;
  let notes = 0;
  const paperIds = new Set<string>();
  const packKeys = new Set<string>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.kind === 'paper') { questions++; paperIds.add(row.paperId); }
    else if (row.kind === 'today-pack') { questions++; packKeys.add(`${row.packId}:${row.rev}`); }
    else if (row.kind === 'practice' || row.kind === 'memorize-encounter') questions++;
    else if (row.kind === 'paper-capture') notes += Math.max(1, row.files?.length ?? 1);
    else if (row.kind === 'material' || row.kind === 'file' || row.kind === 'commute-bookmark') notes++;
  }
  return { total: Array.isArray(rows) ? rows.length : 0, questions, notes, paperIds: [...paperIds], packKeys: [...packKeys] };
}

export async function discardQueued(position: number): Promise<void> {
  await withClientLock('mangekyo-offline-replay', async () => {
    const row = await transactStore<OutboxRow | undefined>('outbox', 'readonly', store => store.get(position));
    if (row?.kind === 'commute-bookmark') return finishBookmark(row, 'discarded');
    await removeQueued(position);
  });
}

async function removeQueued(position: number, detail?: PaperCaptureReceipt | OutboxReplayEvent): Promise<void> {
  await transactStore('outbox', 'readwrite', store => store.delete(position));
  notifyQueueChanged(detail);
}

// 回放可能发生在其他页面。队列出队和本机书签状态在同一事务内更新，通知只供已挂载的页面刷新。
async function finishBookmark(row: Extract<OutboxRow, { kind: 'commute-bookmark' }>, result: BookmarkResult) {
  const db = await openClientDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['outbox', 'kv'], 'readwrite');
      const store = tx.objectStore('kv');
      const { commute, deletionWatermark } = row.payload;
      const cached = store.get(commuteBookmarksKey(commute.timeZone, deletionWatermark));
      cached.onsuccess = () => {
        const entry = cached.result;
        if (entry?.deletionWatermark === deletionWatermark && Array.isArray(entry.value) && entry.value.every(isRecord)) {
          store.put({ ...entry, value: settleBookmarks(entry.value, row.id, result), updatedAt: Date.now() });
        }
      };
      tx.objectStore('outbox').delete(row.position);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
  notifyQueueChanged({ kind: 'replayed', commandKind: row.kind, queueId: row.id, result } satisfies OutboxReplayEvent);
}

function bodyFor(row: Exclude<OutboxRow, { kind: 'practice' }>, effectiveWatermark: string): { path: string; init: RequestInit } {
  const requestId = row.id;
  if (row.kind === 'commute-bookmark') return jsonPost('/api/organizer/notes', row.payload);
  if (row.kind === 'material' && row.purposePreset === undefined) {
    return jsonPost('/api/materials', { requestId, deletionWatermark: effectiveWatermark, title: row.title, text: row.text });
  }
  if (isCapture(row)) {
    const form = new FormData();
    form.set('requestId', requestId);
    form.set('deletionWatermark', effectiveWatermark);
    form.set('extraction', row.extraction ?? 'local');
    form.set('purposePreset', row.purposePreset ?? 'save_only');
    if ('learnerNote' in row && row.learnerNote) form.set('learnerNote', row.learnerNote);
    if (row.kind === 'paper-capture') {
      if (row.title) form.set('title', row.title);
      for (const file of row.files) form.append('files', file);
    } else {
      form.set('title', row.title);
      form.set('file', row.kind === 'file' ? row.file : captureTextFile(row.text));
    }
    return { path: '/api/intake', init: { method: 'POST', body: form } };
  }
  if (row.kind === 'memorize-encounter') {
    return jsonPost('/api/memorize/encounter', { ...row.payload, requestId, deletionWatermark: effectiveWatermark });
  }
  if (row.kind === 'today-rule') {
    return jsonPost(`/api${row.path}`, { ...row.payload, requestId, deletionWatermark: effectiveWatermark });
  }
  if (row.kind === 'today-pack') {
    return jsonPost('/api/today/submit', {
      id: row.packId, rev: row.rev, choice: row.choice, consent: row.consent, requestId, deletionWatermark: effectiveWatermark,
    });
  }
  const payload = 'submission' in row ? row.submission : { answers: row.answers, effectiveDurationMs: row.effectiveDurationMs };
  const path = `/api/papers/${encodeURIComponent(row.paperId)}/attempts`;
  return jsonPost(path, { ...payload, requestId, deletionWatermark: effectiveWatermark });
}

const captureReceiptMatches = (row: QueuedCapture, receipt: Record<string, unknown> | null) =>
  isUlid(receipt?.id) && receipt.purposePreset === (row.purposePreset ?? 'save_only') &&
  receipt.requestedExtraction === (row.extraction === 'vision_llm' ? 'vision_llm' : undefined);

function paperCaptureReceipt(
  row: Extract<QueuedCapture, { kind: 'paper-capture' }>, receipt: Record<string, unknown> | null, deletionWatermark: string,
): PaperCaptureReceipt | undefined {
  const { files } = row;
  if (
    !captureReceiptMatches(row, receipt) || typeof receipt?.id !== 'string' ||
    receipt.pageCount !== files.length || !Array.isArray(receipt.originals) || receipt.originals.length !== files.length ||
    !receipt.originals.every((page, i) => isRecord(page) && page.page === i + 1 && page.size === files[i]?.size)
  ) return undefined;
  return { id: receipt.id, pageCount: files.length, deletionWatermark };
}

function isReceiptValid(row: Exclude<OutboxRow, { kind: 'paper-capture' | 'commute-bookmark' }>, receipt: Record<string, unknown> | null): boolean {
  if (!receipt) return false;
  if (row.kind === 'material' && row.purposePreset === undefined) return typeof receipt.id === 'string';
  if (row.kind === 'material' && isLinkText(row.text) && (receipt.kind !== 'url' || receipt.text !== row.text)) return false;
  if (isCapture(row)) return captureReceiptMatches(row, receipt);
  if (row.kind === 'today-rule') return typeof receipt.id === 'string';
  if (row.kind === 'today-pack') return receipt.result === 'correct' || receipt.result === 'incorrect';
  if (row.kind === 'memorize-encounter') return typeof receipt.key === 'string';
  if (row.kind === 'practice') return false;
  const attempts = Array.isArray(receipt.attempts) ? (receipt.attempts as PaperReceipt[]) : undefined;
  if ('submission' in row) {
    return receipt.id === row.paperId && Boolean(attempts) &&
      confirmsPaperSubmission(attempts!.find(a => a.requestId === row.id), row.submission);
  }
  return Boolean(attempts?.some(a => a.requestId === row.id));
}

export async function synchronizeQueue(allowLegacyPosition?: number): Promise<SyncResult> {
  return withClientLock('mangekyo-offline-replay', async () => {
    const result: SyncResult = { sent: 0, removed: 0 };
    const failedItems: FailedOutboxItem[] = [];
    const watermarkRetries = new Map<number, number>();
    let lifecycle = await readLifecycleState();
    result.removed += await pruneAffectedOutbox(lifecycle.watermark, lifecycle.tombstones);

    while (typeof navigator === 'undefined' || navigator.onLine) {
      const first = await transactStore<IDBCursorWithValue | null>('outbox', 'readonly', store => store.openCursor());
      const row: OutboxRow | undefined = first?.value;
      if (!row) break;
      if (row.deletionWatermark === undefined) {
        if (row.position !== allowLegacyPosition) {
          return { ...result, blocked: row.position, legacy: true, reason: '旧设备没记下当时的删除进度。可以重新核对，或丢弃这次提交。' };
        }
        row.deletionWatermark = '0';
      }
      if (!validWatermark(row.deletionWatermark)) return { ...result, reason: '暂时无法确认这项内容是否已删除。' };

      const original = BigInt(row.deletionWatermark);
      if (original > BigInt(lifecycle.watermark)) {
        lifecycle = await readLifecycleState();
        result.removed += await pruneAffectedOutbox(lifecycle.watermark, lifecycle.tombstones);
        if (original > BigInt(lifecycle.watermark)) return { ...result, reason: '删除记录还没同步，请稍后重试。' };
      }
      if (shouldPruneForWatermark(row, original, BigInt(lifecycle.watermark), lifecycle.tombstones)) {
        await removeQueued(row.position);
        result.removed++;
        continue;
      }

      const effectiveWatermark = original < BigInt(lifecycle.watermark) ? lifecycle.watermark : row.deletionWatermark;
      if (row.kind === 'practice') {
        const item = {
          id: row.id, kind: row.kind, status: 410, reason: '这份旧练习已下线，无法提交。', failedAt: new Date().toISOString(),
        };
        await appendFailedOutboxItem(item, lifecycle.watermark);
        await removeQueued(row.position);
        result.failed = failedItems.push(item);
        result.failedItems = failedItems;
        continue;
      }
      const { path, init } = bodyFor(row, effectiveWatermark);
      const response = await apiFetch(path, { ...init, emitAuth: false });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        const errMsg = typeof error?.error === 'string' ? error.error : '服务端未接受这项提交。';
        if (response.status === 409 && error?.code === 'deletion_watermark_stale') {
          lifecycle = await readLifecycleState();
          const swept = await pruneAffectedOutbox(lifecycle.watermark, lifecycle.tombstones);
          result.removed += swept;
          if (shouldPruneForWatermark(row, original, BigInt(lifecycle.watermark), lifecycle.tombstones)) {
            if (swept === 0) {
              await removeQueued(row.position);
              result.removed++;
            }
            continue;
          }
          const attempts = (watermarkRetries.get(row.position) ?? 0) + 1;
          if (BigInt(lifecycle.watermark) > BigInt(effectiveWatermark) && attempts <= 2) {
            watermarkRetries.set(row.position, attempts);
            continue;
          }
          return { ...result, reason: '还不能确认这项内容是否已过期。' };
        }
        if (response.status === 410) {
          if (row.kind === 'commute-bookmark') await finishBookmark(row, 'expired');
          else await removeQueued(row.position);
          result.removed++;
          continue;
        }
        if (response.status === 401) {
          notifyAuthRequired(errMsg);
          return { ...result, blocked: row.position, reason: errMsg };
        }
        if (isNonRetryableClientError(response.status)) {
          const entityIds = extractEntityIds(row);
          const item: FailedOutboxItem = {
            id: row.id, kind: row.kind, status: response.status, reason: errMsg, failedAt: new Date().toISOString(),
            ...(typeof error?.code === 'string' ? { code: error.code } : {}),
            ...(entityIds.length ? { entityIds } : {}),
          };
          await appendFailedOutboxItem(item, lifecycle.watermark);
          if (row.kind === 'commute-bookmark') await finishBookmark(row, 'rejected');
          else await removeQueued(row.position);
          failedItems.push(item);
          result.failed = failedItems.length;
          result.failedItems = failedItems;
          continue;
        }
        return { ...result, blocked: row.position, reason: errMsg };
      }

      verifyGenerationReceipt(response, effectiveWatermark);
      const receipt = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (row.kind === 'paper-capture') {
        const capture = paperCaptureReceipt(row, receipt, effectiveWatermark);
        if (!capture) return { ...result, reason: '还不能确认试卷是否已保存，照片仍保留在本机。' };
        await removeQueued(row.position, capture);
        result.paperCaptures = (result.paperCaptures ?? 0) + 1;
      } else if (row.kind === 'commute-bookmark') {
        if (!confirmsBookmark(receipt, row.payload.requestId)) return { ...result, reason: '书签保存结果待核对，待发命令已保留。' };
        await finishBookmark(row, 'saved');
      } else {
        if (!isReceiptValid(row, receipt)) return { ...result, reason: '提交结果待核对，待发命令已保留。' };
        const replayDetail: OutboxReplayEvent | undefined = row.kind === 'paper' && receipt
          ? { kind: 'replayed', commandKind: 'paper', requestId: row.id, paperId: row.paperId, receipt }
          : row.kind === 'today-pack' && receipt && (receipt.result === 'correct' || receipt.result === 'incorrect')
            ? {
                kind: 'replayed', commandKind: 'today-pack', requestId: row.id, packId: row.packId, rev: row.rev,
                result: receipt.result, explanation: typeof receipt.explanation === 'string' ? receipt.explanation : '',
              }
            : undefined;
        await removeQueued(row.position, replayDetail);
      }
      result.sent++;
    }
    return result;
  });
}
