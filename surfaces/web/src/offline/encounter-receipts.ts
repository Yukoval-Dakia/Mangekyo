import { observedDeletionWatermark } from '../deletion-watermark';
import { notifyQueueChanged, readGuardedValue, transactStore, withClientLock, writeGuardedValue } from './client-store';
import type { OutboxRow, VocabEncounterPayload } from './offline-outbox';

const statuses = ['sending', 'queued', 'confirmed', 'login', 'expired', 'rejected', 'unsaved', 'missing', 'unverified', 'discarded'] as const;
export type EncounterStatus = typeof statuses[number];
export const isEncounterStatus = (value: unknown): value is EncounterStatus => statuses.some(status => status === value);
export const needsQueueCheck = (status: EncounterStatus) =>
  status === 'queued' || status === 'login' || status === 'missing' || status === 'unverified';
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
    if (report.status !== 'sending' && !needsQueueCheck(report.status)) return report;
    if (status === 'queued' && report.status === 'login') return report;
    return { id, status };
  });
}

export async function pendingEncounter(id: string, watermark: string) {
  const row = await transactStore<OutboxRow | undefined>('outbox', 'readonly', store => store.index('id').get(id));
  return row?.kind === 'memorize-encounter' && row.deletionWatermark === watermark;
}

// 全局同步可能在会话挂载前完成。仅在原快照里更新已有请求的状态，不复制命令或重建快照。
export async function reportEncounter(
  request: { id: string; snapshotKey?: string; deletionWatermark?: string },
  status: EncounterStatus, kind: EncounterEvent['kind'] = 'replayed',
) {
  const { id, snapshotKey, deletionWatermark } = request;
  if (deletionWatermark !== observedDeletionWatermark()) return notifyQueueChanged();
  let effectiveStatus = status;
  if (snapshotKey?.startsWith('memorize-session:')) {
    await withClientLock(snapshotKey, async () => {
      if (deletionWatermark !== observedDeletionWatermark()) return;
      const saved = await readGuardedValue<{ reports?: EncounterReport[] }>(snapshotKey, deletionWatermark);
      if (!saved?.reports) return;
      const index = saved.reports.findIndex(report => report.id === id);
      if (index < 0) return;
      const reports = updateReport(saved.reports, id, status);
      // 其他标签页可能已先结算。没有跨页广播时，本页也要收到快照中已核实的结果。
      const current = reports[index];
      if (current && isEncounterStatus(current.status)) effectiveStatus = current.status;
      if (current !== saved.reports[index] && deletionWatermark === observedDeletionWatermark()) {
        await writeGuardedValue(snapshotKey, { ...saved, reports }, deletionWatermark);
      }
    }).catch(() => {});
  }
  if (deletionWatermark === observedDeletionWatermark()) {
    notifyQueueChanged({
      kind, commandKind: 'memorize-encounter', requestId: id, deletionWatermark, status: effectiveStatus,
    } satisfies EncounterEvent);
  }
}
