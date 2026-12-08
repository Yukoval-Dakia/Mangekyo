import { apiFetch, notifyAuthRequired } from '../api';
import {
  bindDeletionWatermark, readLifecycleState, validWatermark, verifyGenerationReceipt, watermarkHeader,
  type LifecycleTombstone,
} from '../deletion-watermark';
import { isRecord, isUlid } from '../shared/safe-values';
import { confirmsPaperSubmission, type PaperReceipt, type PaperSubmission } from '../workbook-submission';
import { notifyQueueChanged, openClientDb, queueChanged, transactStore, withClientLock } from './client-store';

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

function extractEntityIds(row: PendingCommand): readonly string[] {
  const raw = [
    row.entityId, ...(row.entityIds ?? []),
    row.kind === 'paper' ? row.paperId : undefined,
    row.kind === 'today-pack' ? row.packId : undefined,
    row.kind === 'memorize-encounter' ? row.payload.deckId : undefined,
    row.kind === 'today-rule' ? row.payload.id : undefined,
  ];
  return [...new Set(raw.flatMap(v => (typeof v === 'string' && v.trim() ? [v.trim()] : [])))];
}

function hasForbiddenEphemeralPurpose(command: PendingCommand): boolean {
  const raw = command as Record<string, unknown>;
  if (raw.purposePreset === 'ephemeral_24h' || raw.purpose === 'ephemeral_24h') return true;
  if (Array.isArray(raw.purpose) && raw.purpose.includes('ephemeral_24h')) return true;
  return false;
}

function shouldPruneForWatermark(
  row: OutboxRow, original: bigint, current: bigint, tombstones: readonly LifecycleTombstone[],
): boolean {
  if (original >= current) return false;
  const newer = tombstones.filter(item => BigInt(item.generation) > original);
  const entityIds = extractEntityIds(row);
  // Conservative fallback when the queued command carries no entity ID or server omits tombstones.
  if (entityIds.length === 0 || newer.length === 0) return true;
  const erased = new Set(newer.map(item => item.id));
  return erased.has(row.id) || entityIds.some(id => erased.has(id));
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

export async function enqueue(command: PendingCommand): Promise<void> {
  if (hasForbiddenEphemeralPurpose(command)) throw new Error('不留存临时 24h 内容严禁写入本机持久队列。');
  if (isCapture(command) && command.purposePreset !== undefined && command.purposePreset !== 'save_only' &&
    command.purposePreset !== 'learning') throw new Error('当前用途不支持本机待发。');
  const frozen = command.kind === 'paper' && 'submission' in command ? command.submission : undefined;
  const deletionWatermark = bindDeletionWatermark(command.id);
  if (frozen && (frozen.requestId !== command.id || frozen.deletionWatermark !== deletionWatermark)) {
    throw new Error('待发交卷与原提交标识或删除水位不符。');
  }
  try {
    await transactStore('outbox', 'readwrite', store => store.add({ ...command, deletionWatermark }));
  } catch (error) {
    if (!((error instanceof DOMException || error instanceof Error) && error.name === 'ConstraintError')) throw error;
    const existing = await transactStore<OutboxRow | undefined>('outbox', 'readonly', store => store.index('id').get(command.id));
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
    else if (row.kind === 'material' || row.kind === 'file') notes++;
  }
  return { total: Array.isArray(rows) ? rows.length : 0, questions, notes, paperIds: [...paperIds], packKeys: [...packKeys] };
}

export async function discardQueued(position: number, detail?: PaperCaptureReceipt | OutboxReplayEvent): Promise<void> {
  await transactStore('outbox', 'readwrite', store => store.delete(position));
  notifyQueueChanged(detail);
}

function bodyFor(row: OutboxRow, effectiveWatermark: string): { path: string; init: RequestInit } {
  const requestId = row.id;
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
      form.set('file', row.kind === 'file' ? row.file : new File([row.text], '交入文本.txt', { type: 'text/plain' }));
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
  const payload = row.kind === 'practice'
    ? { version: row.version, answers: row.answers }
    : 'submission' in row ? row.submission : { answers: row.answers, effectiveDurationMs: row.effectiveDurationMs };
  const path = row.kind === 'practice' ? '/api/practice/riding' : `/api/papers/${encodeURIComponent(row.paperId)}/attempts`;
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

function isReceiptValid(row: Exclude<OutboxRow, { kind: 'paper-capture' }>, receipt: Record<string, unknown> | null): boolean {
  if (!receipt) return false;
  if (row.kind === 'material' && row.purposePreset === undefined) return typeof receipt.id === 'string';
  if (isCapture(row)) return captureReceiptMatches(row, receipt);
  if (row.kind === 'today-rule') return typeof receipt.id === 'string';
  if (row.kind === 'today-pack') return receipt.result === 'correct' || receipt.result === 'incorrect';
  if (row.kind === 'memorize-encounter') return typeof receipt.key === 'string';
  if (row.kind === 'practice') return isRecord(receipt.submission) && typeof receipt.submission.id === 'string';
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
          return { ...result, blocked: row.position, legacy: true, reason: '旧命令未保存删除水位。可按旧设备水位 0 核对或丢弃。' };
        }
        row.deletionWatermark = '0';
      }
      if (!validWatermark(row.deletionWatermark)) return { ...result, reason: '无法确认待发项的原删除水位。' };

      const original = BigInt(row.deletionWatermark);
      if (original > BigInt(lifecycle.watermark)) {
        lifecycle = await readLifecycleState();
        result.removed += await pruneAffectedOutbox(lifecycle.watermark, lifecycle.tombstones);
        if (original > BigInt(lifecycle.watermark)) return { ...result, reason: '服务端尚未确认待发项的删除水位。' };
      }
      if (shouldPruneForWatermark(row, original, BigInt(lifecycle.watermark), lifecycle.tombstones)) {
        await discardQueued(row.position);
        result.removed++;
        continue;
      }

      const effectiveWatermark = original < BigInt(lifecycle.watermark) ? lifecycle.watermark : row.deletionWatermark;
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
              await discardQueued(row.position);
              result.removed++;
            }
            continue;
          }
          const attempts = (watermarkRetries.get(row.position) ?? 0) + 1;
          if (BigInt(lifecycle.watermark) > BigInt(effectiveWatermark) && attempts <= 2) {
            watermarkRetries.set(row.position, attempts);
            continue;
          }
          return { ...result, reason: '服务端未确认待发项已过期。' };
        }
        if (response.status === 410) {
          await discardQueued(row.position);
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
          await discardQueued(row.position);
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
        if (!capture) return { ...result, reason: '试卷回执待核对，待发照片已保留。' };
        await discardQueued(row.position, capture);
        result.paperCaptures = (result.paperCaptures ?? 0) + 1;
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
        await discardQueued(row.position, replayDetail);
      }
      result.sent++;
    }
    return result;
  });
}
