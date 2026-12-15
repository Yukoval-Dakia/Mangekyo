import { ApiError, deletedSubmission, isAuthRequired } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark } from '../deletion-watermark';
import { enqueue, isNonRetryableClientError, type VocabEncounterPayload } from '../offline/offline-outbox';
import { confirmsEncounter, needsQueueCheck, pendingEncounter, reportEncounter, type EncounterReport, type EncounterStatus } from '../offline/encounter-receipts';
import { postVocabEncounter } from './api';

export type EncounterPayload = VocabEncounterPayload & { readonly conceptId?: string; readonly dripId?: string };
type Encounter = {
  id: string; snapshotKey: string; deletionWatermark: string;
  payload: EncounterPayload;
};

export async function sendEncounter(request: Encounter) {
  const { id, payload, snapshotKey, deletionWatermark } = request;
  const report = (status: EncounterStatus) => reportEncounter(request, status, 'reported');
  let login = false;
  if (deletionWatermark !== observedDeletionWatermark()) return;
  if (typeof navigator === 'undefined' || navigator.onLine) {
    try {
      const result = await postVocabEncounter(payload, id);
      if (confirmsEncounter(payload, result?.key)) {
        await report('confirmed');
        return result;
      }
    } catch (error) {
      if (deletedSubmission(error)) return report('expired');
      if (error instanceof ApiError && isNonRetryableClientError(error.status)) return report('rejected');
      login = error instanceof ApiError ? error.status === 401 : isAuthRequired();
    }
  }
  if (deletionWatermark !== observedDeletionWatermark()) return;
  try {
    if (bindDeletionWatermark(id) !== deletionWatermark) return report('expired');
    await enqueue({ kind: 'memorize-encounter', id, snapshotKey, payload });
  } catch {
    return report('unsaved');
  }
  return report(login ? 'login' : 'queued');
}

// 页面中断时只有队列行能证明仍可重放。缺行也可能是丢弃或清理，不能推断成功。
export async function reconcileReports(reports: readonly EncounterReport[], watermark: string, restoring = false) {
  return Promise.all(reports.map(async report => {
    const { id, status } = report;
    if (!needsQueueCheck(status) && !(restoring && status === 'sending')) return report;
    const pending = await pendingEncounter(id, watermark).catch(() => undefined);
    const next: EncounterStatus = pending === undefined ? 'unverified' : !pending ? 'missing'
      : isAuthRequired() ? 'login' : 'queued';
    return next === status ? report : { id, status: next };
  }));
}
