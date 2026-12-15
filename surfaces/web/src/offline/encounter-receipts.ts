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

// 只更新本代原快照中的同号回执。重放时出队与回执共用事务，中断后仍能按原号重试。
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
      read.onsuccess = () => {
        if (position !== undefined) tx.objectStore('outbox').delete(position);
        const row = read.result;
        if (row?.deletionWatermark !== watermark || observedDeletionWatermark() !== watermark) return;
        const prior: EncounterReport[] = row.value?.reports;
        if (!Array.isArray(prior) || !prior.every(r => isEncounterStatus(r?.status))) return;
        const index = prior.findIndex(report => report?.id === id);
        if (index < 0) return;
        const reports = updateReport(prior, id, status);
        // 其他标签页可能已先结算。没有跨页广播时，本页也要收到快照中已核实的结果。
        const current = reports[index];
        if (current && isEncounterStatus(current.status)) effective = current.status;
        if (current !== prior[index]) kv.put({ ...row, value: { ...row.value, reports }, updatedAt: Date.now() });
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
    const saved = withClientLock(snapshotKey, () => persistReceipt(snapshotKey, id, deletionWatermark, status, dequeuePosition));
    // 在线发送没有待发行，存储不可用时仍将真实结果交给当前页面。出队失败则保留原行并中止同步。
    effectiveStatus = dequeuePosition === undefined ? await saved.catch(() => status) : await saved;
  } else if (dequeuePosition !== undefined) {
    await transactStore('outbox', 'readwrite', store => store.delete(dequeuePosition));
  }
  if (deletionWatermark !== observedDeletionWatermark()) return notifyQueueChanged();
  notifyQueueChanged({
    kind, commandKind: 'memorize-encounter', requestId: id, deletionWatermark, status: effectiveStatus,
  } satisfies EncounterEvent);
}
