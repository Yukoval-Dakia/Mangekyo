import { useEffect, useState } from 'react';
import { api } from '../api';
import type { IconName } from '../icons';
import type { AiActivity, AiProposalAction, InboxCategory } from '../shell/aiActivity';
import { safeInternalHref } from '../shared/safe-navigation';
import { DEFAULT_GARDENING_ENDPOINT, fetchOptionalGardeningPlan } from '../materials-v2/gardening-inbox-model';
import type { TodayPlanV2 } from '../today-v2/today-types';

export type { InboxCategory };
export const inboxIcons: Record<InboxCategory, IconName> = {
  intake_ocr: 'document', plan_change: 'today', merge_conflict: 'classroom', service_exception: 'settings',
};
export type InboxItem = {
  key: string; category: InboxCategory; title: string; summary: string;
  href?: string; accept?: AiProposalAction; reject?: AiProposalAction;
};
export const INBOX_REFRESH = 'mangekyo:inbox-refresh';

export function planDecisions(plan: TodayPlanV2): InboxItem[] {
  if (plan.paused || plan.resting) return [];
  const conflicts = new Set(plan.conflicts.flatMap(conflict => conflict.constraints));
  return plan.rules.filter(rule => rule.data.kind === 'lock' && rule.data.date === plan.day && conflicts.has(rule.data.activityId ?? ''))
    .map(rule => ({
      key: `plan_change:${rule.id}:${rule.rev}`, category: 'plan_change',
      title: '调整一项有冲突的锁定任务', summary: '这项锁定任务与今天的安排有冲突，请检查后重新排期。',
      href: '/today?adjust=1',
    }));
}

async function readInbox(activity: AiActivity, signal: AbortSignal): Promise<InboxItem[]> {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const [gardening, plan, external] = await Promise.all([
    fetchOptionalGardeningPlan(DEFAULT_GARDENING_ENDPOINT, signal),
    api<TodayPlanV2>(`/today?timeZone=${encodeURIComponent(timeZone)}`, { signal, cache: 'no-store' }).catch(() => null),
    api<{ configured: boolean; selections: { selectionId: string; epoch: string; active: boolean; label: string }[] }>(
      '/notion/settings', { signal, cache: 'no-store' }).catch(() => null),
  ]);
  const items = new Map<string, InboxItem>();
  if (plan) for (const item of planDecisions(plan)) items.set(item.key, item);
  for (const item of activity.intakeDecisions ?? []) {
    const href = safeInternalHref(item.href);
    if (!href) continue;
    const key = `intake_ocr:${item.id}:${item.revision}`;
    items.set(key, { key, category: 'intake_ocr', title: item.title, summary: item.summary, href });
  }
  for (const entry of gardening.available ? gardening.data.yellow ?? [] : []) {
    const { proposalId, proposalKind, targetIds, detail } = entry;
    if (proposalKind !== 'merge_duplicate_concepts' || !detail?.keepEntityName || !detail.mergeEntityName ||
        !targetIds || !entry.targetRevisions?.every(revision => revision > 0) || entry.targetRevisions.length !== targetIds.length) continue;
    const body = { proposalId, proposalKind, targetIds, targetRevisions: entry.targetRevisions };
    const key = `${proposalId}:${entry.targetRevisions.join(':')}`;
    items.set(key, {
      key, category: 'merge_conflict',
      title: `归并“${detail.mergeEntityName}”和“${detail.keepEntityName}”`,
      summary: `保留“${detail.keepEntityName}”，旧引用不会丢失。`,
      accept: { method: 'POST', path: '/kb/gardening/actions', body: { ...body, action: 'accept' } },
      reject: { method: 'POST', path: '/kb/gardening/actions', body: { ...body, action: 'dismiss' } },
    });
  }
  if (external?.configured === false) {
    for (const selection of external.selections.filter(selection => selection.active)) {
      const key = `service_exception:notion:${selection.selectionId}:${selection.epoch}`;
      items.set(key, {
        key, category: 'service_exception', title: `检查“${selection.label}”的 Notion 连接`,
        summary: '这份来源仍有授权记录，请重新连接以恢复读取。', href: '/me?section=privacy',
      });
    }
  }
  return [...items.values()];
}

export type InboxSnapshot = { items: InboxItem[]; loading: boolean; failed: boolean; running: boolean };

export function useInbox(route: string): InboxSnapshot {
  const [snapshot, setSnapshot] = useState<InboxSnapshot>({ items: [], loading: true, failed: false, running: false });
  useEffect(() => {
    let controller: AbortController | undefined;
    function refresh() {
      if (document.hidden) return;
      controller?.abort();
      const { signal } = (controller = new AbortController());
      setSnapshot(previous => ({ ...previous, loading: true, failed: false }));
      void api<AiActivity>('/ai/activity', { signal, cache: 'no-store' }).then(async activity => {
        const running = (activity.running ?? []).some(item => item.state === 'running' || item.state === 'queued');
        if (!signal.aborted) setSnapshot(previous => ({ ...previous, running }));
        const items = await readInbox(activity, signal);
        if (!signal.aborted) setSnapshot({ items, loading: false, failed: false, running });
      }).catch(() => {
        if (!signal.aborted) setSnapshot({ items: [], loading: false, failed: true, running: false });
      });
    }
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener(INBOX_REFRESH, refresh);
    return () => {
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener(INBOX_REFRESH, refresh);
    };
  }, [route]);
  return snapshot;
}
