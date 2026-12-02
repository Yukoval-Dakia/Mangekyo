import { useEffect, useState } from 'react';
import { api, ApiError, remember, remembered, submissionId } from '../api';
import { Icon } from '../icons';
import { isSafeInternalHref } from '../shared/safe-navigation';
import { safeParseJson } from '../shared/safe-values';
import { Banner, Button, Disclosure, EmptyState, LoadingIndicator, SegmentedItem, SegmentedList, SideSheet } from '../ui';
import { INBOX_REFRESH, inboxIcons, type InboxItem, type InboxSnapshot } from './inbox-model';
import './inbox.css';

const refreshInbox = () => window.dispatchEvent(new Event(INBOX_REFRESH));
const pendingKey = 'inbox-pending-decision';
type Pending = { key: string; requestId: string; choice: 'accept' | 'reject'; expiresAt: number };

async function decide(item: InboxItem, choice: 'accept' | 'reject', requestId: string) {
  const action = item[choice];
  const path = action?.path.replace(/^\/api\//, '/');
  if (action?.method !== 'POST' || !path || !isSafeInternalHref(path)) throw new Error('事项操作已过期。');
  await api(path, { method: 'POST', body: { ...action.body, requestId } });
}

function InboxContent({ inbox, onNavigate }: { inbox: InboxSnapshot; onNavigate?: ((href: string) => void) | undefined }) {
  const [resolved, setResolved] = useState('');
  const [pending, setPending] = useState(() => safeParseJson<Pending>(remembered(pendingKey)) ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = inbox.items.find((item) => item.key === pending?.key);
  const visible = inbox.items.filter((item) => item.key !== resolved && item.key !== pending?.key);
  const updated = '这项建议已更新，请查看最新内容。';

  function stage(item: InboxItem, choice: Pending['choice']) {
    if (pending) return;
    setError('');
    const next = { key: item.key, requestId: submissionId(), choice, expiresAt: Date.now() + 4_000 };
    remember(pendingKey, JSON.stringify(next));
    setPending(next);
  }
  function clear() { remember(pendingKey, null); setPending(null); }

  useEffect(() => {
    if (!pending || inbox.loading || inbox.failed || busy) return;
    if (!current) { clear(); setError(updated); return; }
    const timer = window.setTimeout(() => {
      if (remembered(pendingKey) !== JSON.stringify(pending)) { setPending(null); return; }
      setBusy(true);
      void decide(current, pending.choice, pending.requestId)
        .then(() => setResolved(current.key))
        .catch((failure) => setError(failure instanceof ApiError && [404, 409, 410].includes(failure.status) ? updated : '这项决定暂未提交，请重试。'))
        .finally(() => { if (remembered(pendingKey) === JSON.stringify(pending)) clear(); setBusy(false); refreshInbox(); });
    }, Math.max(0, pending.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pending, current, inbox.loading, inbox.failed, busy]);

  return (
    <div className="inbox-content" aria-busy={inbox.loading || busy}>
      {inbox.loading && <LoadingIndicator label="正在读取待决事项…" />}
      {inbox.failed && <Banner tone="danger" action={<Button variant="text" size="sm" onClick={refreshInbox}>重新读取</Button>}>暂时读不到待决事项。</Banner>}
      {error && <Banner tone="info">{error}</Banner>}
      {!inbox.loading && !inbox.failed && !visible.length && !pending && <EmptyState compact title="都处理好了" description="需要你拿主意的事项才会出现在这里。" />}
      {visible.length > 0 && (
        <SegmentedList ariaLabel="待你决定的事项">
          {visible.map((item) => (
            <SegmentedItem key={item.key} className="inbox-item">
              <div className="inbox-item-inner">
                <span className="inbox-item-icon" aria-hidden="true"><Icon name={inboxIcons[item.category]} /></span>
                <div className="inbox-item-copy">
                  <strong>{item.title}</strong>
                  <p className="inbox-item-summary">{item.summary}</p>
                  {item.summary.length > 48 && <Disclosure variant="inline" summary="完整说明"><p className="inbox-item-detail">{item.summary}</p></Disclosure>}
                </div>
                <div className="inbox-item-actions">
                  {item.accept ? (
                    <Button variant="tonal" size="sm" disabled={Boolean(pending)} onClick={() => stage(item, 'accept')}>{item.category === 'merge_conflict' ? '归并' : '采纳'}</Button>
                  ) : item.href && (
                    <Button variant="tonal" size="sm" href={item.href} onNavigate={onNavigate}>去核对</Button>
                  )}
                  {item.reject && (
                    <Button variant="text" size="sm" disabled={Boolean(pending)} onClick={() => stage(item, 'reject')}>{item.category === 'merge_conflict' ? '保留两者' : '忽略'}</Button>
                  )}
                </div>
              </div>
            </SegmentedItem>
          ))}
        </SegmentedList>
      )}
      {pending && (
        <div className="inbox-snackbar" role="status">
          <span>{busy ? '正在提交决定…' : pending.choice === 'accept' ? '即将采纳这项建议' : '即将保留原状'}</span>
          {!busy && <button className="inbox-snackbar-undo" type="button" onClick={clear}>撤销</button>}
        </div>
      )}
    </div>
  );
}

export function InboxSheet({ open, onClose, inbox, onNavigate }: { open: boolean; onClose: () => void; inbox: InboxSnapshot; onNavigate?: ((href: string) => void) | undefined }) {
  return (
    <SideSheet open={open} onClose={onClose} title="待你决定" subtitle="仅显示需要你确认的事项" mobileMode="bottom-sheet">
      <InboxContent inbox={inbox} onNavigate={(href) => { onClose(); onNavigate?.(href); }} />
    </SideSheet>
  );
}

export function InboxPage({ inbox }: { inbox: InboxSnapshot }) {
  return (
    <section className="inbox-page" aria-label="待你决定">
      <header className="inbox-head"><h1>待你决定</h1><p>仅显示需要你拿主意的事项，处理完后自动清净。</p></header>
      <InboxContent inbox={inbox} />
    </section>
  );
}
