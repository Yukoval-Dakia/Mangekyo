import {
  bindDeletionWatermark,
  synchronizeDeletionAndPrune,
  validWatermark,
  verifyGenerationReceipt,
} from '../deletion-watermark';
import { confirmsPaperSubmission, type PaperReceipt, type PaperSubmission } from '../workbook-submission';
import { notifyQueueChanged, queueChanged, transactStore, withClientLock } from './client-store';

export { queueChanged };

export type VocabEncounterPayload = {
  readonly key: string;
  readonly lang: 'en' | 'zh';
  readonly deckId?: string;
  readonly day: string;
  readonly signal: {
    readonly outcome: 'correct' | 'incorrect' | 'revealed';
    readonly hintUsed: boolean;
    readonly latencyMs: number;
    readonly taskMode: 'recognize' | 'cloze' | 'shadow' | 'transfer';
    readonly sourceOrigin: 'personal' | 'imported' | 'catalog';
  };
};

type CaptureIntent = { purposePreset?: 'save_only' | 'learning'; extraction?: 'local' | 'vision_llm' };
type QueuedCapture = CaptureIntent & (
  | { kind: 'material'; id: string; title: string; text: string }
  | { kind: 'file'; id: string; title: string; file: File; learnerNote?: string }
  | { kind: 'paper-capture'; id: string; files: readonly File[]; learnerNote?: string; title?: string }
);
const isCapture = (row: PendingCommand): row is QueuedCapture =>
  row.kind === 'material' || row.kind === 'file' || row.kind === 'paper-capture';

export type PendingCommand =
  | QueuedCapture
  | { kind: 'practice'; id: string; version: string; answers: Record<string, number | null> }
  | { kind: 'paper'; id: string; paperId: string; submission: PaperSubmission }
  | { kind: 'paper'; id: string; paperId: string; answers: Record<string, string | null>; effectiveDurationMs?: number | undefined }
  | { kind: 'memorize-encounter'; id: string; payload: VocabEncounterPayload }
  | { kind: 'today-rule'; id: string; path: '/today/rules' | '/today/goal'; payload: Record<string, unknown> };

export type OutboxRow = PendingCommand & { position: number; deletionWatermark?: string };
export type SyncResult = { sent: number; removed: number; paperCaptures?: number; reason?: string; blocked?: number; legacy?: boolean };
export type PaperCaptureReceipt = {
  readonly id: string;
  readonly pageCount: number;
  readonly deletionWatermark: string;
};

function isDuplicateMatch(existing: OutboxRow | undefined, command: PendingCommand, deletionWatermark: string): boolean {
  if (!existing || existing.kind !== command.kind || existing.deletionWatermark !== deletionWatermark) return false;
  if (command.kind === 'paper') {
    if (!('submission' in command) || existing.kind !== 'paper' || !('submission' in existing)) return false;
    return existing.paperId === command.paperId && JSON.stringify(existing.submission) === JSON.stringify(command.submission);
  }
  if (isCapture(command) && isCapture(existing) &&
      ((existing.purposePreset ?? 'save_only') !== (command.purposePreset ?? 'save_only') ||
        (existing.extraction ?? 'local') !== (command.extraction ?? 'local'))) return false;
  if (command.kind === 'file' || command.kind === 'paper-capture') {
    // File bytes cannot deep-compare; identity of a batch is its ordered page names and sizes.
    const filesOf = (row: PendingCommand): readonly { name: string; size: number }[] =>
      row.kind === 'file' ? [row.file] : row.kind === 'paper-capture' ? row.files : [];
    const a = filesOf(existing), b = filesOf(command);
    return a.length === b.length && a.every((f, i) => f.name === b[i]?.name && f.size === b[i]?.size) &&
      (command.kind !== 'file' || (existing.kind === 'file' && existing.title === command.title &&
        (existing.learnerNote ?? '') === (command.learnerNote ?? ''))) &&
      (command.kind !== 'paper-capture' || (existing.kind === 'paper-capture' &&
        (existing.learnerNote ?? '') === (command.learnerNote ?? '') && (existing.title ?? '') === (command.title ?? '')));
  }
  const { position: _pos, deletionWatermark: _wm, ...rest } = existing;
  return JSON.stringify(rest) === JSON.stringify(command);
}

export async function enqueue(command: PendingCommand): Promise<void> {
  if (isCapture(command) && command.purposePreset !== undefined && command.purposePreset !== 'save_only' && command.purposePreset !== 'learning')
    throw new Error('当前用途不支持本机待发。');
  const frozen = command.kind === 'paper' && 'submission' in command ? command.submission : undefined;
  const deletionWatermark = bindDeletionWatermark(command.id);
  if (frozen && (frozen.requestId !== command.id || frozen.deletionWatermark !== deletionWatermark)) {
    throw new Error('待发交卷与原提交标识或删除水位不符。');
  }
  try {
    await transactStore('outbox', 'readwrite', store => store.add({ ...command, deletionWatermark }));
  } catch (error) {
    const isConstraint = (error instanceof DOMException || error instanceof Error) && error.name === 'ConstraintError';
    if (!isConstraint) throw error;
    const existing = await transactStore<OutboxRow | undefined>('outbox', 'readonly', store => store.index('id').get(command.id));
    if (!isDuplicateMatch(existing, command, deletionWatermark)) throw error;
  }
  notifyQueueChanged();
}

export function pendingCount(): Promise<number> {
  return transactStore('outbox', 'readonly', store => store.count());
}

export async function listPendingCommands(): Promise<OutboxRow[]> {
  return transactStore<OutboxRow[]>('outbox', 'readonly', store => store.getAll());
}

export async function discardQueued(position: number, receipt?: PaperCaptureReceipt): Promise<void> {
  await transactStore('outbox', 'readwrite', store => store.delete(position));
  notifyQueueChanged(receipt);
}

function bodyFor(row: OutboxRow): { path: string; init: RequestInit } {
  const deletionWatermark = row.deletionWatermark!;
  const requestId = row.id;
  if (row.kind === 'material' && row.purposePreset === undefined) {
    return { path: '/api/materials', init: {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, deletionWatermark, title: row.title, text: row.text }),
    } };
  }
  if (isCapture(row)) {
    const form = new FormData();
    form.set('requestId', requestId);
    form.set('deletionWatermark', deletionWatermark);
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
    return {
      path: '/api/memorize/encounter',
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...row.payload, requestId, deletionWatermark }),
      },
    };
  }
  if (row.kind === 'today-rule') {
    return {
      path: '/api' + row.path,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...row.payload, requestId, deletionWatermark }),
      },
    };
  }
  const payload = row.kind === 'practice'
    ? { version: row.version, answers: row.answers }
    : 'submission' in row ? row.submission : { answers: row.answers, effectiveDurationMs: row.effectiveDurationMs };
  const path = row.kind === 'practice'
    ? '/api/practice/riding' : '/api/papers/' + encodeURIComponent(row.paperId) + '/attempts';
  return {
    path,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, requestId, deletionWatermark }),
    },
  };
}

function paperCaptureReceipt(
  row: Extract<QueuedCapture, { kind: 'paper-capture' }>, receipt: Record<string, unknown> | null, deletionWatermark: string,
): PaperCaptureReceipt | undefined {
  const { files } = row;
  if (!captureReceiptMatches(row, receipt) || typeof receipt?.id !== 'string' ||
      receipt.pageCount !== files.length ||
      !Array.isArray(receipt.originals) || receipt.originals.length !== files.length ||
      !receipt.originals.every((page: unknown, i: number) =>
        page && typeof page === 'object' && 'page' in page && page.page === i + 1 &&
        'size' in page && page.size === files[i]?.size)) return undefined;
  return { id: receipt.id, pageCount: files.length, deletionWatermark };
}

function captureReceiptMatches(row: QueuedCapture, receipt: Record<string, unknown> | null) {
  return typeof receipt?.id === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(receipt.id) &&
    receipt.purposePreset === (row.purposePreset ?? 'save_only') &&
    receipt.requestedExtraction === (row.extraction === 'vision_llm' ? 'vision_llm' : undefined);
}

function isReceiptValid(row: Exclude<OutboxRow, { kind: 'paper-capture' }>, receipt: Record<string, unknown> | null): boolean {
  if (!receipt) return false;
  if (row.kind === 'material' && row.purposePreset === undefined) return typeof receipt.id === 'string';
  if (isCapture(row)) return captureReceiptMatches(row, receipt);
  if (row.kind === 'today-rule') {
    return typeof receipt.id === 'string';
  }
  if (row.kind === 'memorize-encounter') {
    return typeof receipt.key === 'string';
  }
  if (row.kind === 'practice') {
    const sub = receipt.submission as { id?: unknown } | undefined;
    return typeof sub?.id === 'string';
  }
  const attempts = Array.isArray(receipt.attempts) ? (receipt.attempts as PaperReceipt[]) : undefined;
  if ('submission' in row) {
    return receipt.id === row.paperId && Boolean(attempts) &&
      confirmsPaperSubmission(attempts!.find(a => a.requestId === row.id), row.submission);
  }
  return Boolean(attempts?.some(a => a.requestId === row.id));
}

export async function synchronizeQueue(allowLegacyPosition?: number): Promise<SyncResult> {
  // The server deduplicates after a crash. Use Web Locks when available (HTTPS/localhost),
  // and degrade to an in-tab FIFO mutex on non-secure LAN HTTP origins.
  return withClientLock('mangekyo-offline-replay', async () => {
    const result: SyncResult = { sent: 0, removed: 0 };
    const initial = await synchronizeDeletionAndPrune();
    let current = initial.watermark;
    result.removed += initial.pruned.outbox;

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
      if (!validWatermark(row.deletionWatermark)) {
        return { ...result, reason: '无法确认待发项的原删除水位。' };
      }
      const original = BigInt(row.deletionWatermark);
      if (original > BigInt(current)) {
        const refreshed = await synchronizeDeletionAndPrune();
        current = refreshed.watermark;
        result.removed += refreshed.pruned.outbox;
        if (original > BigInt(current)) {
          return { ...result, reason: '服务端尚未确认待发项的删除水位。' };
        }
      }
      if (original < BigInt(current)) {
        await discardQueued(row.position);
        result.removed++;
        continue;
      }
      const { path, init } = bodyFor(row);
      const response = await fetch(path, init);
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        if (response.status === 409 && error?.code === 'deletion_watermark_stale') {
          const refreshed = await synchronizeDeletionAndPrune();
          current = refreshed.watermark;
          result.removed += refreshed.pruned.outbox;
          if (original < BigInt(current)) {
            if (refreshed.pruned.outbox === 0) {
              await discardQueued(row.position);
              result.removed++;
            }
            continue;
          }
          return { ...result, reason: '服务端未确认待发项已过期。' };
        }
        if (response.status === 410) {
          await discardQueued(row.position);
          result.removed++;
          continue;
        }
        return { ...result, blocked: row.position, reason: typeof error?.error === 'string' ? error.error : '服务端未接受这项提交。' };
      }
      verifyGenerationReceipt(response, row.deletionWatermark);
      const receipt = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (row.kind === 'paper-capture') {
        const capture = paperCaptureReceipt(row, receipt, row.deletionWatermark);
        if (!capture) return { ...result, reason: '试卷回执待核对，待发照片已保留。' };
        await discardQueued(row.position, capture);
        result.paperCaptures = (result.paperCaptures ?? 0) + 1;
      } else {
        if (!isReceiptValid(row, receipt)) return { ...result, reason: '提交结果待核对，待发命令已保留。' };
        await discardQueued(row.position);
      }
      result.sent++;
    }
    return result;
  });
}
