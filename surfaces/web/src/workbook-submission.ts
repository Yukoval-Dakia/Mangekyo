import { withFrozenSubmissionsStore } from './offline/client-store';
import type { PaperTiming } from './workbook-pacing';

export type PaperReceipt = PaperTiming & { requestId: string; paperRev?: number; focusIds?: string[] };

export type PaperSubmission = PaperReceipt & {
  answers: Record<string, string | null>;
  deletionWatermark: string;
};

export function samePaperFocus(a?: readonly string[], b?: readonly string[]) {
  if (a === undefined || b === undefined) return a === b;
  return Array.isArray(a) && Array.isArray(b) && a.length > 0 && a.length === b.length &&
    new Set(a).size === a.length && a.every(id => b.includes(id));
}

// The first read/write transaction owns the immutable input for this sitting. Another tab,
// a reload, and the offline sender all use the same body after an ambiguous network result.
export async function freezeSubmission(
  paperId: string,
  requestId: string,
  current: () => boolean,
  build: () => PaperSubmission,
) {
  let failure: unknown;
  try {
    return await withFrozenSubmissionsStore<PaperSubmission>('readwrite', (store, done) => {
      if (!current()) { store.transaction.abort(); return; }
      const key = [paperId, requestId];
      const read = store.get(key);
      read.onsuccess = () => {
        try {
          if (!current()) throw new Error('草稿或删除记录已更新，请核对后再交卷。');
          if (read.result) { done(read.result as PaperSubmission); return; }
          const body = build();
          store.add(body, key);
          done(body);
        } catch (error) { failure = error; store.transaction.abort(); }
      };
    });
  } catch (error) { throw failure ?? error; }
}

export function forgetSubmission(paperId: string, requestId: string) {
  return withFrozenSubmissionsStore<void>('readwrite', (store, done) => {
    store.delete([paperId, requestId]);
    done();
  });
}

export function readFrozenSubmission(paperId: string, requestId: string, current: () => boolean) {
  return withFrozenSubmissionsStore<PaperSubmission | undefined>('readonly', (store, done) => {
    if (!current()) { done(undefined); return; }
    const read = store.get([paperId, requestId]);
    read.onsuccess = () => done(read.result as PaperSubmission | undefined);
  });
}

export function confirmsPaperSubmission(receipt: PaperReceipt | undefined, sent: PaperSubmission): boolean {
  if (receipt?.requestId !== sent.requestId || !samePaperFocus(sent.focusIds, receipt.focusIds)) return false;
  if (sent.paperRev === undefined) return true;
  if (receipt.paperRev !== sent.paperRev || receipt.effectiveDurationMs !== sent.effectiveDurationMs) return false;
  if (!sent.pacing) return receipt.pacing === undefined;
  const items = receipt.pacing?.items;
  return receipt.pacing?.version === 1 && Array.isArray(items) && items.length === sent.pacing.items.length &&
    sent.pacing.items.every(row => items.some(item => item.questionId === row.questionId &&
      item.effectiveDurationMs === row.effectiveDurationMs && item.skipped === row.skipped && item.returned === row.returned));
}
