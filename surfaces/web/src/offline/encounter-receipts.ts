import { observedDeletionWatermark, validWatermark } from '../deletion-watermark';
import { notifyQueueChanged, openClientDb, transactStore, withClientLock } from './client-store';
import type { OutboxRow, VocabEncounterPayload } from './offline-outbox';

const statuses = ['sending', 'queued', 'confirmed', 'login', 'expired', 'rejected', 'unsaved', 'missing', 'unverified', 'discarded'] as const;
export type EncounterStatus = typeof statuses[number];
export const isEncounterStatus = (value: unknown): value is EncounterStatus => statuses.some(status => status === value);
export const needsQueueCheck = (status: EncounterStatus) =>
  status === 'queued' || status === 'login' || status === 'missing' || status === 'unverified';
export const isSettled = (status: EncounterStatus) => status !== 'sending' && !needsQueueCheck(status);
export type EncounterReport = { readonly id: string; readonly status: EncounterStatus };
export type EncounterEvent = {
  readonly kind: 'replayed' | 'reported';
  readonly commandKind: 'memorize-encounter';
  readonly requestId: string;
  readonly deletionWatermark: string;
  readonly status: EncounterStatus;
};

// 宿主回传 vocabStudyKey，旧卡的键可能还带有标点、空格或英文大写。
export function confirmsEncounter({ key, lang }: VocabEncounterPayload, receiptKey: unknown) {
  const expected = (lang === 'en' ? key.toLowerCase() : key).replace(/[\s\p{P}\p{S}]/gu, '');
  return Boolean(expected) && receiptKey === expected;
}

export function updateReport(reports: readonly EncounterReport[], id: string, status: EncounterStatus) {
  return reports.map(report => {
    if (report.id !== id || report.status === status) return report;
    // 出队回执可能早于 enqueue 的返回。终态不能被迟到的暂存通知或旧回执覆盖。
    if (isSettled(report.status)) return report;
    if (status === 'queued' && report.status === 'login') return report;
    return { id, status };
  });
}

export async function pendingEncounter(id: string, watermark: string) {
  const row = await transactStore<OutboxRow | undefined>('outbox', 'readonly', store => store.index('id').get(id));
  return row?.kind === 'memorize-encounter' && row.deletionWatermark === watermark;
}

// 进度快照可被同一词书的另一页替换。按请求号独立核对最近一天的结果，不存卡片或作答。
const resultKey = (snapshotKey: string) => 'memorize-results:' + snapshotKey;
type Result = EncounterReport & { readonly at: number };
function recentResults(row: { deletionWatermark: string; value: Result[] } | undefined, watermark: string): Result[] {
  if (row?.deletionWatermark !== watermark || !Array.isArray(row.value)) return [];
  const cutoff = Date.now() - 86_400_000;
  return row.value.filter(r => typeof r?.id === 'string' && isEncounterStatus(r.status) && r.at >= cutoff);
}

export async function readResults(snapshotKey: string, watermark: string) {
  const row = await transactStore('kv', 'readonly', store => store.get(resultKey(snapshotKey)));
  return new Map(recentResults(row, watermark).map(({ id, status }) => [id, status]));
}

// 出队、记录结果和更新仍属于本次提交的进度快照共用事务。
async function persistReceipt(
  snapshotKey: string, id: string, watermark: string, status: EncounterStatus, position?: number,
): Promise<EncounterStatus> {
  const db = await openClientDb();
  try {
    return await new Promise<EncounterStatus>((resolve, reject) => {
      const tx = db.transaction(position === undefined ? ['kv'] : ['kv', 'outbox'], 'readwrite');
      let effective = status;
      tx.oncomplete = () => resolve(effective);
      tx.onabort = () => reject(tx.error ?? new Error('暂时无法更新本机回执。'));
      const kv = tx.objectStore('kv');
      const read = kv.get(snapshotKey);
      const key = resultKey(snapshotKey);
      const results = kv.get(key);
      results.onsuccess = () => {
        if (observedDeletionWatermark() === watermark) {
          const recent = recentResults(results.result, watermark);
          const prior = recent.find(r => r.id === id);
          const row = read.result;
          const reports: EncounterReport[] | undefined = row?.deletionWatermark === watermark ? row.value?.reports : undefined;
          const saved = Array.isArray(reports) ? reports.find(r => r?.id === id && isEncounterStatus(r.status)) : undefined;
          // 另一页先结算时，迟到的入队通知也要返回已经核实的结果。
          const known = saved && isSettled(saved.status) ? saved : prior ?? saved;
          if (known && (isSettled(known.status) || (known.status === 'login' && status === 'queued'))) effective = known.status;
          if (prior?.status !== effective) {
            const updatedAt = Date.now();
            const value = [...recent.filter(r => r.id !== id), { id, status: effective, at: updatedAt }];
            kv.put({ key, value, updatedAt, deletionWatermark: watermark });
          }
          if (reports && saved && saved.status !== effective) {
            const next = reports.map(r => r === saved ? { id, status: effective } : r);
            kv.put({ ...row, value: { ...row.value, reports: next }, updatedAt: Date.now() });
          }
        }
        if (position !== undefined) tx.objectStore('outbox').delete(position);
      };
    });
  } finally {
    db.close();
  }
}

export async function reportEncounter(
  request: { id: string; snapshotKey?: string; deletionWatermark?: string },
  status: EncounterStatus, kind: EncounterEvent['kind'] = 'replayed', dequeuePosition?: number,
) {
  const { id, snapshotKey, deletionWatermark } = request;
  let effectiveStatus = status;
  if (snapshotKey?.startsWith('memorize-session:') && validWatermark(deletionWatermark)) {
    const save = () => withClientLock(snapshotKey, () => persistReceipt(snapshotKey, id, deletionWatermark, status, dequeuePosition));
    try {
      effectiveStatus = await save();
    } catch (error) {
      if (dequeuePosition !== undefined) throw error;
      // 在线末卡可能没有下一次进度写入。仅补写本机回执一次，不重发作答。
      if (isSettled(status)) effectiveStatus = await save().catch(() => status);
    }
  } else if (dequeuePosition !== undefined) {
    await transactStore('outbox', 'readwrite', store => store.delete(dequeuePosition));
  }
  if (deletionWatermark !== observedDeletionWatermark()) return notifyQueueChanged();
  notifyQueueChanged({
    kind, commandKind: 'memorize-encounter', requestId: id, deletionWatermark, status: effectiveStatus,
  } satisfies EncounterEvent);
}
